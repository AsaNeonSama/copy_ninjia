/**
 * 受管群状态（`chat_states`）在共享 SQLite 事务缓冲中的写入、受管群数上限及唯一代理发送目标约束校验（Disk I/O Worker 侧）。
 */
import {
  knownChatStateIds,
  storagePendingBudgets,
  pendingChatStateWrites,
  storageFlushHold,
} from "../../../cache/workers/diskIO/storageDatabase";
import { storageWriteCost } from "../../../libs/storageWriteBudget";
import { IDENTITY_DATABASE_PATH } from "../../../consts/paths";
import { STATE_MANAGED_CHAT_LIMIT } from "../../../consts/storage";
import {
  assertTelegramChatId,
  decodeChatStateData,
} from "../../../database/codec/chatState";
import {
  readStoredChatStateIds,
  readStoredChatStates,
} from "../../../database/interact/chatState";
import type {
  ChatStateWriteDiskMessage,
} from "../../../types/diskIO/messages";
import type {
  IdentityPersistenceReply,
} from "../../../types/diskIO/replies";
import type { ChatState } from "../../../types/chatState";
import type { PendingChatStateWrite } from "../../../types/identityStorage";
import type { StoredChatStateRow } from "../../../types/storageDatabase";
import {
  assertPositiveRevision,
  requireStorageDatabase,
  requireStorageDatabaseReader,
  storageSource,
} from "./context";
import { flushIfStorageFull } from "./flush";

/**
 * 返回已提交到 SQLite 的群主键集合（commit-only 缓存，首次访问按预编译语句懒加载）。
 * @returns 已提交受管群 ID 集合。
 */
function committedChatStateIds(): Set<number> {
  let committed: Set<number> | null = knownChatStateIds.current;
  if (committed === null) {
    const rows: readonly Pick<StoredChatStateRow, "chatId">[] =
      readStoredChatStateIds(requireStorageDatabaseReader());
    committed = new Set<number>();
    for (const row of rows) committed.add(row.chatId);
    knownChatStateIds.current = committed;
  }
  return committed;
}

/**
 * 读取已提交群主键（复用 commit-only 缓存）并叠加待提交变更（含新增与 `data === null` 墓碑），返回有效群 ID 集合。
 * @returns 叠加未提交事务缓冲后的有效受管群 ID 集合。
 */
function effectiveChatStateIds(): Set<number> {
  const chatIds: Set<number> = new Set<number>(committedChatStateIds());
  for (const [chatId, pending] of pendingChatStateWrites) {
    if (pending.data === null) chatIds.delete(chatId);
    else chatIds.add(chatId);
  }
  return chatIds;
}

/**
 * 结合 commit-only 缓存与待提交缓冲（含 `data === null` 墓碑）以 O(1)+O(pending) 计算写入 `chatId` 后的有效受管群数，
 * 避免对每次非删除写入重建完整 `Set`。
 * @param incomingChatId 本次待写入（`data !== null`）的目标群 ID。
 * @returns 写入后的有效受管群总数。
 */
function effectiveManagedChatCountAfterUpsert(incomingChatId: number): number {
  const committed: Set<number> = committedChatStateIds();
  let count: number = committed.size;
  let incomingAlreadyEffective: boolean = committed.has(incomingChatId);
  for (const [chatId, pending] of pendingChatStateWrites) {
    const inCommitted: boolean = committed.has(chatId);
    if (pending.data === null) {
      if (inCommitted) count -= 1;
      if (chatId === incomingChatId) incomingAlreadyEffective = false;
    } else {
      if (!inCommitted) count += 1;
      if (chatId === incomingChatId) incomingAlreadyEffective = true;
    }
  }
  return incomingAlreadyEffective ? count : count + 1;
}

/**
 * 读取已提交群状态并叠加待提交变更，返回有效群状态映射。
 * @returns 叠加未提交事务缓冲后的 `chatId -> ChatState` 映射。
 */
function effectiveChatStateData(): Map<number, ChatState> {
  const rows: readonly StoredChatStateRow[] = readStoredChatStates(requireStorageDatabase());
  const values: Map<number, ChatState> = new Map();
  for (const row of rows) values.set(row.chatId, decodeChatStateData(row.data, storageSource("chat_states", row.chatId), row.chatId));
  for (const [chatId, pending] of pendingChatStateWrites) {
    if (pending.data === null) values.delete(chatId);
    else values.set(chatId, decodeChatStateData(pending.data, storageSource("chat_states", chatId), chatId));
  }
  return values;
}

/**
 * 校验有效群总数不超过 STATE_MANAGED_CHAT_LIMIT。
 * @param effectiveCount 叠加未提交变更后的有效受管群总数。
 */
function assertManagedChatLimitCount(effectiveCount: number): void {
  if (effectiveCount > STATE_MANAGED_CHAT_LIMIT) {
    throw new Error(
      `${IDENTITY_DATABASE_PATH}:chat_states must contain at most ` +
      `${STATE_MANAGED_CHAT_LIMIT} chats; delete chats that are no longer managed before adding another chat.`
    );
  }
}

/** 镜像重放结束时统一复核待提交群状态的群数上限与唯一代理目标约束。 */
export function assertPendingChatStateInvariants(): void {
  if (pendingChatStateWrites.size === 0) return;
  assertManagedChatLimitCount(effectiveChatStateIds().size);
  let hasProxySend: boolean = false;
  for (const data of effectiveChatStateData().values()) {
    if (data.isProxySendEnabled !== true) continue;
    if (hasProxySend) {
      throw new Error(
        `${IDENTITY_DATABASE_PATH}:chat_states must contain at most one active proxy send target.`
      );
    }
    hasProxySend = true;
  }
}

/**
 * 校验并接收群状态写入，验证群数上限与唯一代理目标约束（镜像重放暂挂期间延后至重放结束统一复核）后排入事务缓冲。
 * @param message 群状态写入或删除请求消息。
 * @param reply 向主线程发送持久化回执的出口。
 */
export function handleChatStateWrite(
  message: ChatStateWriteDiskMessage,
  reply: IdentityPersistenceReply
): void {
  const rowSource: string = storageSource("chat_states", message.chatId);
  assertTelegramChatId(message.chatId, rowSource);
  assertPositiveRevision(message.revision, rowSource);
  const incoming: ChatState | null = message.data === null
    ? null
    : decodeChatStateData(message.data, rowSource, message.chatId);
  const current: PendingChatStateWrite | undefined = pendingChatStateWrites.get(
    message.chatId
  );
  if (current !== undefined && current.revision >= message.revision) return;

  if (!storageFlushHold.current) {
    if (message.data !== null) {
      assertManagedChatLimitCount(effectiveManagedChatCountAfterUpsert(message.chatId));
    }
    if (incoming?.isProxySendEnabled === true) {
      for (const [chatId, data] of effectiveChatStateData()) {
        if (chatId === message.chatId) continue;
        if (
          data.isProxySendEnabled === true
        ) {
          throw new Error(
            `${IDENTITY_DATABASE_PATH}:chat_states must contain at most one active proxy send target.`
          );
        }
      }
    }
  }
  storagePendingBudgets.chatState.reserve(current === undefined ? 1 : 0, storageWriteCost(message.data) - (current === undefined ? 0 : storageWriteCost(current.data)));
  pendingChatStateWrites.set(message.chatId, {
    data: message.data,
    revision: message.revision,
  });
  flushIfStorageFull(reply);
}
