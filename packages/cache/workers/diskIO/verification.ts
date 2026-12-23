/** owner: workers/diskIO。入群验证按日追加文件落盘状态（packages/workers/diskIO/verificationWrites.ts）。 */

import { VERIFICATION_RECORD_CAPACITY } from "../../../consts/antiRaid/verification";
import { LruCache } from "../../../libs/lruCache";
import type { VerificationSnapshot } from
  "../../../types/antiRaid/verification";
import type { VerificationFileChange } from "../../../types/diskIO/messages";
import type { VerificationPersistedReply } from "../../../types/diskIO/replies";
import type {
  DayFileState,
  VerificationDeletionVersion,
  VerificationFlushTarget,
} from "../../../types/diskIO/storage";

/**
 * 待验证记录的活跃镜像表（`"chatId:userId"` -> `VerificationSnapshot`）：
 * - 填充：Worker 启动时由 `inspectVerificationDay` 与 `adoptVerificationDay` 从当天及最新旧日文件合并灌入，
 *   运行期由 `handleVerificationUpsert` 增量更新；
 * - 清理与容量：`handleVerificationDelete` 单条删除，跨日轮换按最新旧日重建，`resetVerificationPersistenceCache` 时清空；
 *   容量上限为 `VERIFICATION_RECORD_CAPACITY`（满额拒收新记录且不淘汰现有记录），Worker 重建后从磁盘文件重建。
 */
export const verificationWorkerCache: Map<string, VerificationSnapshot> = new Map();
/**
 * 待刷盘的验证记录增量变更表（`"chatId:userId"` -> `VerificationFileChange`）：
 * 合并窗口（`FLUSH_INTERVAL_MS` 或满 `FLUSH_MAX_ENTRIES` 键）内收到变更时合并写入，flush 完成后按 revision 删除；
 * 容量上限为 `VERIFICATION_RECORD_CAPACITY`，Worker 重建后由主线程重投未确认 revision。
 */
export const verificationPendingChanges: Map<string, VerificationFileChange> = new Map();
/**
 * 仍只含磁盘恢复快照的验证键。由 `adoptVerificationDay` 在 Worker 启动和重建时填充，
 * 收到同代消息确认版本或接纳写入时移除，重置验证缓存时清空。容量不超过活跃镜像的 `VERIFICATION_RECORD_CAPACITY`。
 */
export const verificationRecoveredKeys: Set<string> = new Set();
/**
 * 本代 Worker 接纳的验证删除版本。接纳删除时写入，接纳同键新记录时移除，重置或重建时清空；
 * 仅保留最近使用的 `VERIFICATION_RECORD_CAPACITY` 个删除版本，待刷变更由独立表保留。
 */
export const verificationDeletionVersions: LruCache<string, VerificationDeletionVersion> =
  new LruCache<string, VerificationDeletionVersion>(VERIFICATION_RECORD_CAPACITY);

/**
 * 当日验证追加文件游标与已追加条数/字节计数：
 * 打开或追加写入时更新，收敛重写、跨日、恢复或 `resetVerificationPersistenceCache` 时重置；
 * 单例固定字段，Worker 重建后从初始值开始。
 */
export const verificationFileState: {
  current: DayFileState | null;
  appendedEntries: number;
  appendedBytes: number;
} = {
  current: null,
  appendedEntries: 0,
  appendedBytes: 0,
};
/** 普通验证增量变更的合并刷盘 timer 单例：首次待刷变更进入时创建，flush 或 `resetVerificationPersistenceCache` 时清除；Worker 重建后从 `null` 开始。 */
export const verificationFlushTimer: { timer: ReturnType<typeof setTimeout> | null } = { timer: null };
/**
 * 单次 `operationBatch` 内关键验证写入的合并刷盘状态（`withVerificationBatchFlush`）：
 * 批次开始时写入 `active: true` 并累积 `target`，批次结束回执前统一 flush 并重置；单例固定字段，Worker 重建后从初始值开始。
 */
export const verificationBatchFlush: { active: boolean; target: VerificationFlushTarget | null } = {
  active: false,
  target: null,
};
/** 午夜跨日轮换失败后的重试 timer 单例：轮换失败时创建，重试成功、重新维护或 `resetVerificationPersistenceCache` 时清除；Worker 重建后从 `null` 开始。 */
export const verificationRolloverRetryTimer: {
  timer: ReturnType<typeof setTimeout> | null;
} = { timer: null };

/**
 * 最近一次普通验证增量定时落盘使用的回执出口与目录目标单例（供稳定具名回调复用，确保 `dueTimedDiskIOOperations` Set 去重生效）：
 * 排期定时刷盘时覆盖写入，由 `resetVerificationPersistenceCache` 清空为 `null`；Worker 重建后从 `null` 开始。
 */
export const verificationScheduledFlushTarget: {
  current: {
    readonly reply: (reply: VerificationPersistedReply) => void;
    readonly dir: string;
  } | null;
} = { current: null };

/**
 * 最近一次待验证跨日轮换重试使用的回执出口与目录目标单例（供稳定具名回调复用，确保 `dueTimedDiskIOOperations` Set 去重生效）：
 * 轮换失败排期重试时覆盖写入，由 `resetVerificationPersistenceCache` 清空为 `null`；Worker 重建后从 `null` 开始。
 */
export const verificationScheduledRolloverTarget: {
  current: {
    readonly reply: (reply: VerificationPersistedReply) => void;
    readonly dir: string;
  } | null;
} = { current: null };

/**
 * 跨日整理或收敛时最新旧日文件的连续解码失败路径与次数：
 * 同一文件连续解码失败时递增、切换文件时覆盖为单次计数，解码成功、隔离改名或 `resetVerificationPersistenceCache` 时清零；
 * 单例固定字段，Worker 重建后从初始值开始。
 */
export const verificationPriorDayDecodeFailures: { path: string | null; count: number } = {
  path: null,
  count: 0,
};

const verificationWriteRejected: { current: boolean } = { current: false };

/** 记录本轮发生过待验证写入拒收。 */
export function noteVerificationWriteRejected(): void {
  verificationWriteRejected.current = true;
}

/**
 * 取走并清除待验证写入拒收标记。
 *
 * @returns 本轮是否发生过待验证写入拒收
 */
export function takeVerificationWriteRejection(): boolean {
  const rejected: boolean = verificationWriteRejected.current;
  verificationWriteRejected.current = false;
  return rejected;
}

/** 取消验证刷盘与轮换重试 timer，并清空活跃镜像、恢复键、待刷增量、删除版本、文件游标、解码失败计数、批内合并状态与延迟回调目标。 */
export function resetVerificationPersistenceCache(): void {
  if (verificationFlushTimer.timer !== null) clearTimeout(verificationFlushTimer.timer);
  if (verificationRolloverRetryTimer.timer !== null) {
    clearTimeout(verificationRolloverRetryTimer.timer);
  }
  verificationFlushTimer.timer = null;
  verificationRolloverRetryTimer.timer = null;
  verificationWorkerCache.clear();
  verificationPendingChanges.clear();
  verificationRecoveredKeys.clear();
  verificationDeletionVersions.clear();
  verificationFileState.current = null;
  verificationFileState.appendedEntries = 0;
  verificationFileState.appendedBytes = 0;
  verificationPriorDayDecodeFailures.path = null;
  verificationPriorDayDecodeFailures.count = 0;
  verificationWriteRejected.current = false;
  verificationBatchFlush.active = false;
  verificationBatchFlush.target = null;
  verificationScheduledFlushTarget.current = null;
  verificationScheduledRolloverTarget.current = null;
}
