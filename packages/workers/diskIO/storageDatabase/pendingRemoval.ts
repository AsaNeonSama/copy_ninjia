/**
 * 黑名单待踢 outbox（`pending_blocked_removals`）在共享 SQLite 事务缓冲中的写入、行数上限与黑名单引用校验（Disk I/O Worker 侧）。
 */
import type { PendingRemovalWrite, RemovalRowTargets } from "../../../types/identityStorage";
import {
  BLOCKLIST_REMOVAL_HYDRATION_PAGE_SIZE,
  BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES,
} from "../../../consts/antiRaid/blocklist";
import { IDENTITY_DATABASE_PATH } from "../../../consts/paths";
import {
  pendingBlocklistWrites,
  pendingRemovalWrites,
  removalRowTargets,
  storageFlushHold,
  storagePendingBudgets,
} from "../../../cache/workers/diskIO/storageDatabase";
import { storageWriteCost } from "../../../libs/storageWriteBudget";
import { decodePendingBlockedRemovalData } from "../../../database/codec/identity";
import { readStorageDatabasePendingRemovalPage } from "../../../database/interact/inspection";
import type { PendingBlockedRemoval } from "../../../types/blocklist";
import type { BlocklistRemovalWriteDiskMessage } from "../../../types/diskIO/messages";
import type { IdentityPersistenceReply } from "../../../types/diskIO/replies";
import type {
  StorageDatabase,
  StoredPendingRemovalStartupRow,
} from "../../../types/storageDatabase";
import { assertPositiveRevision, requireStorageDatabase, storageSource } from "./context";
import { flushIfStorageFull } from "./flush";
import {
  hasAnyEffectiveBlocklistIdentity,
  hasEffectiveBlocklistIdentity,
} from "./identityPolicy";

/**
 * 解码待踢任务行并校验 removalId 一致性与黑名单引用有效性（镜像重放暂挂期间延后有效黑名单引用检查至解除暂挂统一复核）。
 * @param removalId 待踢任务行主键
 * @param data 序列化的待踢任务载荷
 * @param source 错误定位上下文标识
 * @returns 校验通过的目标集合摘要
 */
function acceptedRemovalTargets(removalId: number, data: string, source: string): RemovalRowTargets {
  const pending: PendingBlockedRemoval = decodePendingBlockedRemovalData(data, source);
  if (pending.params.removalId !== removalId) {
    throw new Error(`Pending removal row ${removalId} does not match params.removalId.`);
  }
  if (pending.params.probeMembership) {
    if (!storageFlushHold.current && !hasAnyEffectiveBlocklistIdentity()) {
      throw new Error(
        `Pending removal row ${removalId} requires at least one effective blocklist entry.`
      );
    }
    return { probeMembership: true, userIds: [] };
  }
  if (
    !storageFlushHold.current &&
    pending.params.userIds.some((id: number): boolean => !hasEffectiveBlocklistIdentity(id))
  ) {
    throw new Error(
      `Pending removal row ${removalId} contains an identity absent from the effective blocklist.`
    );
  }
  return { probeMembership: false, userIds: pending.params.userIds };
}

/**
 * 镜像重放解除暂挂时按磁盘与待提交最终视图统一复核全部活动待踢行对有效黑名单的引用：
 * 补扫行要求有效黑名单非空，指名行要求全部冻结身份仍在有效黑名单中；复用 `identityPolicy` 有效视图避免重复扫描。
 */
export function assertPendingBlocklistRemovalReferences(): void {
  if (
    (pendingBlocklistWrites.size === 0 && pendingRemovalWrites.size === 0) ||
    removalRowTargets.size === 0
  ) {
    return;
  }
  let hasAnyBlocklist: boolean | null = null;
  const verifiedBlocklistIds: Set<number> = new Set();
  for (const [removalId, targets] of removalRowTargets) {
    if (targets.probeMembership) {
      hasAnyBlocklist ??= hasAnyEffectiveBlocklistIdentity();
      if (!hasAnyBlocklist) {
        throw new Error(
          `Pending removal row ${removalId} requires at least one effective blocklist entry.`
        );
      }
      continue;
    }
    for (const id of targets.userIds) {
      if (verifiedBlocklistIds.has(id)) continue;
      if (!hasEffectiveBlocklistIdentity(id)) {
        throw new Error(
          `Pending removal row ${removalId} contains an identity absent from the effective blocklist.`
        );
      }
      verifiedBlocklistIds.add(id);
    }
  }
}

/** 从 SQLite `pending_blocked_removals` 重新灌入 `removalRowTargets`，用于解除暂挂复核失败后与磁盘保持一致。 */
export function rebuildRemovalRowTargetsFromDatabase(): void {
  const database: StorageDatabase = requireStorageDatabase();
  const rebuilt: Map<number, RemovalRowTargets> = new Map();
  let afterRemovalId: number | null = null;
  while (true) {
    const page: readonly StoredPendingRemovalStartupRow[] =
      readStorageDatabasePendingRemovalPage(database, afterRemovalId);
    for (const row of page) {
      const source: string = storageSource("pending_blocked_removals", row.removalId);
      if (row.storageClass !== "blob" || row.data === null) {
        throw new Error(`${source}: expected a BLOB containing strict SQLite JSONB.`);
      }
      const pending: PendingBlockedRemoval = decodePendingBlockedRemovalData(row.data, source);
      rebuilt.set(
        row.removalId,
        pending.params.probeMembership
          ? { probeMembership: true, userIds: [] }
          : { probeMembership: false, userIds: pending.params.userIds }
      );
    }
    if (page.length < BLOCKLIST_REMOVAL_HYDRATION_PAGE_SIZE) break;
    const last: StoredPendingRemovalStartupRow | undefined = page.at(-1);
    if (last === undefined) break;
    afterRemovalId = last.removalId;
  }
  removalRowTargets.clear();
  for (const [removalId, targets] of rebuilt) {
    removalRowTargets.set(removalId, targets);
  }
}

/**
 * 校验并接收待踢 outbox 写入或删除，同步更新 removalRowTargets 并排入事务缓冲。
 * @param message 待踢任务写入或删除消息
 * @param reply 持久化回执发送回调
 */
export function handleBlocklistRemovalWrite(
  message: BlocklistRemovalWriteDiskMessage,
  reply: IdentityPersistenceReply
): void {
  const source: string = storageSource("pending_blocked_removals", message.removalId);
  if (!Number.isSafeInteger(message.removalId) || message.removalId < 1) {
    throw new Error(`${source}: removal_id must be a positive safe integer.`);
  }
  assertPositiveRevision(message.revision, source);
  const current: PendingRemovalWrite | undefined = pendingRemovalWrites.get(message.removalId);
  if (current !== undefined && current.revision >= message.revision) return;
  const targets: RemovalRowTargets | null = message.data === null
    ? null
    : acceptedRemovalTargets(message.removalId, message.data, source);
  if (
    targets !== null &&
    !removalRowTargets.has(message.removalId) &&
    removalRowTargets.size >= BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES
  ) {
    throw new Error(
      `${IDENTITY_DATABASE_PATH}:pending_blocked_removals: ` +
      `expected at most ${BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES} rows.`
    );
  }
  storagePendingBudgets.blocklistRemovalOutbox.reserve(
    current === undefined ? 1 : 0,
    storageWriteCost(message.data) - (current === undefined ? 0 : storageWriteCost(current.data))
  );
  pendingRemovalWrites.set(message.removalId, { data: message.data, revision: message.revision });
  if (targets === null) removalRowTargets.delete(message.removalId);
  else removalRowTargets.set(message.removalId, targets);
  flushIfStorageFull(reply);
}
