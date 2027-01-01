/**
 * 入群验证终态处置的进程级尝试许可与延后闩锁管理：防止 Worker 反复崩溃重建时无限重试同一终态踢除/解禁，
 * 在终态快照落盘确认后将超预算条目移入延后表（见 docs/cn/04-invariants.md）。
 */
import { antiRaidRuntimeState } from "../cache/main/antiRaid/proxy";
import {
  activeVerificationSnapshots,
  deferredVerificationRecords,
  deleteActiveVerificationSnapshot,
  hasPendingVerificationClosureForActive,
  pendingVerificationClosures,
  pendingVerificationDeferrals,
  pendingVerificationDeletes,
  persistedVerificationRevisions,
  terminalVerificationAttempts,
  verificationCapacityFatalState,
} from "../cache/main/antiRaid/verificationMirror";
import { VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS } from "../consts/antiRaid/verification";
import { postDiskIO } from "../infra/diskIO";
import { verificationKey, verificationKeyPrefix } from "../libs/verificationKey";
import type {
  DeferredVerificationRecord,
  VerificationSnapshot,
} from "../types/antiRaid/verification";
import type {
  VerificationAttemptPermitRequest,
  VerificationAttemptPermitResult,
} from "../types/antiRaid/protocol";
import type { VerificationDeferredEvent } from
  "../types/antiRaid/events";
import { isTerminalVerificationPhase } from "../states/verificationPhase";

/**
 * 主线程原子批准一轮终态执行；批准发生即计数，Worker 崩溃也不退还。
 *
 * @param request Worker 发起的终态验证尝试许可请求
 * @returns 终态验证尝试许可裁决结果（`granted`、`exhausted` 或 `stale`）及当前累计次数
 */
export function grantVerificationAttempt(
  request: VerificationAttemptPermitRequest
): VerificationAttemptPermitResult {
  const currentAttempt: number = terminalVerificationAttempts.get(request.key) ?? 0;
  if (request.generation !== antiRaidRuntimeState.generation) {
    return { status: "stale", attempt: currentAttempt };
  }
  if (
    deferredVerificationRecords.has(request.key) ||
    pendingVerificationDeferrals.has(request.key)
  ) {
    return { status: "exhausted", attempt: currentAttempt };
  }
  const snapshot: VerificationSnapshot | undefined =
    activeVerificationSnapshots.get(request.key);
  if (
    snapshot === undefined ||
    !isTerminalVerificationPhase(snapshot.phase) ||
    snapshot.generation !== request.generation ||
    snapshot.revision !== request.revision
  ) {
    return { status: "stale", attempt: currentAttempt };
  }
  if (hasPendingVerificationClosureForActive(request.key)) {
    return { status: "stale", attempt: currentAttempt };
  }
  if (currentAttempt >= VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS) {
    return { status: "exhausted", attempt: currentAttempt };
  }
  const attempt: number = currentAttempt + 1;
  terminalVerificationAttempts.set(request.key, attempt);
  return { status: "granted", attempt };
}

/**
 * 接收 Worker 的精确延后事件：预算耗尽或许可无法确认时移出活动镜像，不写 tombstone。
 *
 * @param event Worker 上报的验证终态延后事件
 * @returns 事件代际与修订号匹配当前活动终态镜像并已接纳时返回 true，否则返回 false
 */
export function acceptVerificationDeferred(
  event: VerificationDeferredEvent
): boolean {
  const record: DeferredVerificationRecord = event.record;
  if (record.generation !== antiRaidRuntimeState.generation) return false;
  const key: string = verificationKey(record.chatId, record.userId);
  const current: VerificationSnapshot | undefined =
    activeVerificationSnapshots.get(key);
  if (
    current === undefined ||
    !isTerminalVerificationPhase(current.phase) ||
    current.generation !== record.generation ||
    current.revision !== record.revision
  ) {
    return false;
  }
  if (hasPendingVerificationClosureForActive(key)) {
    // 外部关闭意图已绑定到同一会话：Worker 在收到 closeVerificationSession 前先发出了延后，
    // 主线程直接将本条转为删除墓碑，避免延后闩锁重新覆盖关闭意图。
    deleteDeferredVerificationEntry(key, record);
    return true;
  }
  terminalVerificationAttempts.set(
    key,
    VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS
  );
  const persisted: { generation: number; revision: number } | undefined =
    persistedVerificationRevisions.get(key);
  if (
    persisted?.generation === record.generation &&
    persisted.revision === record.revision
  ) {
    finalizeVerificationDeferral(key, record);
  } else {
    pendingVerificationDeferrals.set(key, { ...record });
  }
  return true;
}

/**
 * 在终态快照已确证落盘后移除活动镜像并登记延后记录。
 *
 * @param key `chatId:userId` 复合验证键
 * @param record 延后验证记录
 */
function finalizeVerificationDeferral(
  key: string,
  record: DeferredVerificationRecord
): void {
  deleteActiveVerificationSnapshot(key);
  persistedVerificationRevisions.delete(key);
  pendingVerificationDeletes.delete(key);
  pendingVerificationDeferrals.delete(key);
  deferredVerificationRecords.set(key, { ...record });
}

/**
 * 最新 revision 落盘后才丢弃完整活动镜像（DiskIO 重建以活动镜像为重放源）。
 *
 * @param key `chatId:userId` 复合验证键
 * @param generation 已落盘的 Worker 代际编号
 * @param revision 已落盘的验证快照修订号
 * @returns 命中待结算延后记录并完成收尾时返回 true，否则返回 false
 */
export function settlePersistedVerificationDeferral(
  key: string,
  generation: number,
  revision: number
): boolean {
  const pending: DeferredVerificationRecord | undefined =
    pendingVerificationDeferrals.get(key);
  const current: VerificationSnapshot | undefined =
    activeVerificationSnapshots.get(key);
  if (
    pending?.generation !== generation ||
    pending.revision !== revision ||
    current?.generation !== generation ||
    current.revision !== revision
  ) {
    return false;
  }
  finalizeVerificationDeferral(key, pending);
  return true;
}

/**
 * Anti-Raid Worker 重建时把延后闩锁提升到新代际，供新 isolate 精确接管。
 *
 * @param generation 新启动的 Anti-Raid Worker 代际编号
 */
export function advanceDeferredVerificationGeneration(generation: number): void {
  for (const [key, record] of deferredVerificationRecords) {
    deferredVerificationRecords.set(key, { ...record, generation });
  }
  for (const [key, record] of pendingVerificationDeferrals) {
    pendingVerificationDeferrals.set(key, { ...record, generation });
  }
}

/**
 * 删除单条延后验证记录并连同两张延后表与各镜像里的同键条目一并清理，同时投递删除 tombstone。
 *
 * @param key `chatId:userId` 复合验证键
 * @param record 待清理的延后验证记录
 */
function deleteDeferredVerificationEntry(
  key: string,
  record: DeferredVerificationRecord
): void {
  const revision: number = record.revision + 1;
  const deletion: DeferredVerificationRecord = {
    chatId: record.chatId,
    userId: record.userId,
    generation: antiRaidRuntimeState.generation,
    revision,
  };
  deferredVerificationRecords.delete(key);
  pendingVerificationDeferrals.delete(key);
  deleteActiveVerificationSnapshot(key);
  terminalVerificationAttempts.delete(key);
  persistedVerificationRevisions.delete(key);
  pendingVerificationDeletes.set(key, deletion);
  postDiskIO({ type: "verificationDelete", ...deletion });
}

/**
 * 扫描一张延后验证表中属于该群的键，连同两张延后表与各镜像里的同键条目一起删除，并投递删除 tombstone。
 *
 * @param records 待扫描的延后验证表（deferredVerificationRecords 或 pendingVerificationDeferrals）
 * @param prefix 群聊验证键前缀（`<chatId>:`）
 * @returns 本次删除并投递 tombstone 的记录条数
 */
function deleteDeferredVerificationEntriesForChat(
  records: ReadonlyMap<string, DeferredVerificationRecord>,
  prefix: string
): number {
  let deleted: number = 0;
  for (const [key, record] of records) {
    if (!key.startsWith(prefix)) continue;
    deleteDeferredVerificationEntry(key, record);
    deleted++;
  }
  return deleted;
}

/**
 * 外部处置（如广告检测命中并移出/封禁）关闭单成员验证会话时，清理主线程中该成员可能持有的延后记录并落 tombstone。
 *
 * @param chatId 群聊 ID
 * @param userId 目标成员用户 ID
 * @returns 存在对应延后记录并已投递删除 tombstone 时返回 true，否则返回 false
 */
export function deleteDeferredVerificationForMember(
  chatId: number,
  userId: number
): boolean {
  const key: string = verificationKey(chatId, userId);
  const record: DeferredVerificationRecord | undefined =
    deferredVerificationRecords.get(key) ?? pendingVerificationDeferrals.get(key);
  if (record === undefined) return false;
  deleteDeferredVerificationEntry(key, record);
  return true;
}

/**
 * 显式关闭守卫或群 teardown 时删除延后记录，并落 tombstone（取消是权威意图）。
 *
 * @param chatId 群聊 ID
 * @returns 本次清理并投递删除 tombstone 的延后记录条数
 */
export function deleteDeferredVerificationsForChat(chatId: number): number {
  const prefix: string = verificationKeyPrefix(chatId);
  return (
    deleteDeferredVerificationEntriesForChat(deferredVerificationRecords, prefix) +
    deleteDeferredVerificationEntriesForChat(pendingVerificationDeferrals, prefix)
  );
}

/** 完整进程启动/终止边界清空所有非持久化预算、延后索引与待关闭意图。 */
export function resetVerificationAttemptRuntime(): void {
  terminalVerificationAttempts.clear();
  deferredVerificationRecords.clear();
  pendingVerificationDeferrals.clear();
  pendingVerificationClosures.clear();
  verificationCapacityFatalState.current = false;
}
