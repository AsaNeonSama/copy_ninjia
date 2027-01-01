/**
 * 群问答（`chat_qa`）在共享 SQLite 事务缓冲中的写入、单群条数上限复核与重放暂挂配合（Disk I/O Worker 侧）。
 */
import {
  knownQaByChat,
  storagePendingBudgets,
  pendingChatQaEntryCount,
  pendingChatQaWrites,
  storageFlushHold,
} from "../../../cache/workers/diskIO/storageDatabase";
import { storageWriteCost } from "../../../libs/storageWriteBudget";
import { EMPTY_COMMITTED_CHAT_QA_QUESTIONS } from "../../../consts/diskIO/business";
import { IDENTITY_DATABASE_PATH } from "../../../consts/paths";
import { CHAT_QA_MAX_PER_CHAT } from "../../../consts/qa";
import { assertChatQaQuestion, decodeChatQaData } from "../../../database/codec/chatQa";
import { assertTelegramChatId } from "../../../database/codec/chatState";
import { readStoredChatQaQuestions } from "../../../database/interact/chatQa";
import type {
  ChatQaWriteDiskMessage,
} from "../../../types/diskIO/messages";
import type {
  IdentityPersistenceReply,
} from "../../../types/diskIO/replies";
import type { PendingChatQaWrite } from "../../../types/identityStorage";
import type { StoredChatQaRow } from "../../../types/storageDatabase";
import {
  assertPositiveRevision,
  countEffectiveKeysAfterUpsert,
  overlayEffectiveKeys,
  requireStorageDatabaseReader,
  storageSource,
} from "./context";
import { flushIfStorageFull } from "./flush";

/**
 * 返回指定群已提交到 SQLite 的问题集合（commit-only 缓存，首次访问按主键索引查询懒加载；
 * 冷群在磁盘上为空时不向 `knownQaByChat` 插入空 `Set`，直接返回共享只读空集合）。
 * @param chatId 目标群 ID。
 * @returns 已提交问答问题集合。
 */
function committedChatQaQuestions(chatId: number): ReadonlySet<string> {
  const cached: Set<string> | undefined = knownQaByChat.get(chatId);
  if (cached !== undefined) return cached;
  const rows: readonly Pick<StoredChatQaRow, "q">[] = readStoredChatQaQuestions(
    requireStorageDatabaseReader(),
    chatId
  );
  if (rows.length === 0) return EMPTY_COMMITTED_CHAT_QA_QUESTIONS;
  const committed: Set<string> = new Set<string>();
  for (const row of rows) committed.add(row.q);
  knownQaByChat.set(chatId, committed);
  return committed;
}

/**
 * 校验指定群的有效问答条数不超过单群条数上限。
 * @param effectiveCount 叠加未提交变更后的有效问答条数。
 */
function assertChatQaCapacityCount(effectiveCount: number): void {
  if (effectiveCount > CHAT_QA_MAX_PER_CHAT) {
    throw new Error(
      `${IDENTITY_DATABASE_PATH}:chat_qa must contain at most ` +
      `${CHAT_QA_MAX_PER_CHAT} entries per chat; remove one before adding another.`
    );
  }
}

/** 镜像重放结束时统一复核所有存在待提交问答变更的群条数上限。 */
export function assertPendingChatQaCapacity(): void {
  for (const [chatId, pending] of pendingChatQaWrites) {
    assertChatQaCapacityCount(
      overlayEffectiveKeys(committedChatQaQuestions(chatId), pending).size
    );
  }
}

/**
 * 校验并接收一条群问答写入，验证单群条数上限（镜像重放暂挂期间延后至重放结束统一复核）后排入事务缓冲。
 * @param message 群问答写入或删除请求消息。
 * @param reply 向主线程发送持久化回执的出口。
 */
export function handleChatQaWrite(
  message: ChatQaWriteDiskMessage,
  reply: IdentityPersistenceReply
): void {
  const rowSource: string = storageSource("chat_qa", message.chatId);
  assertTelegramChatId(message.chatId, rowSource);
  assertChatQaQuestion(message.q, rowSource);
  assertPositiveRevision(message.revision, rowSource);
  if (message.data !== null) decodeChatQaData(message.data, rowSource);

  const questions: Map<string, PendingChatQaWrite> =
    pendingChatQaWrites.get(message.chatId) ?? new Map<string, PendingChatQaWrite>();
  const current: PendingChatQaWrite | undefined = questions.get(message.q);
  if (current !== undefined && current.revision >= message.revision) return;

  if (!storageFlushHold.current && message.data !== null) {
    assertChatQaCapacityCount(
      countEffectiveKeysAfterUpsert(committedChatQaQuestions(message.chatId), pendingChatQaWrites.get(message.chatId), message.q)
    );
  }

  storagePendingBudgets.chatQa.reserve(current === undefined ? 1 : 0, storageWriteCost(message.data, message.q) - (current === undefined ? 0 : storageWriteCost(current.data, message.q)));
  questions.set(message.q, { data: message.data, revision: message.revision });
  if (current === undefined) pendingChatQaEntryCount.current++;
  pendingChatQaWrites.set(message.chatId, questions);
  flushIfStorageFull(reply);
}
