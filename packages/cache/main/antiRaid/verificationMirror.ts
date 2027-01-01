/** owner: main。入群验证的主线程镜像与终态延后状态（packages/antiRaid/verificationMirror.ts 与
 * packages/antiRaid/verificationAttempts.ts）。 */

import { VERIFICATION_RECORD_CAPACITY } from "../../../consts/antiRaid/verification";
import { verificationKey } from "../../../libs/verificationKey";
import type { PendingVerificationClosure } from "../../../types/antiRaid/protocol";
import type {
  DeferredVerificationRecord,
  VerificationSnapshot,
} from "../../../types/antiRaid/verification";

/** activeVerificationSnapshots 的可变底层表；仅经下方写入函数修改。 */
const activeSnapshots: Map<string, VerificationSnapshot> = new Map();

/** activeVerificationSessionIds 的可变底层表；与 activeSnapshots 保持一一对应，仅经下方写入函数修改。 */
const activeSessionIds: Map<string, number> = new Map();

/**
 * 主线程验证镜像的兜底会话序号发号器（用于冷启动磁盘恢复及未携带 sessionId 的测试写入）。
 * 填充：冷启动 `replaceActiveVerificationMirror` 逐条分配或 `setActiveVerificationSnapshot` 补号时递增，
 * 接收 Worker 提供的更大 `sessionId` 时同步抬高；清理：`clearActiveVerificationSnapshots` 时归零；容量固定为单个数值 holder。
 */
const mainVerificationSessionIdCounter: { current: number } = { current: 0 };

/**
 * 主线程持有的活动快照验证会话序号只读镜像（`chatId:userId` -> 进程内单调 `sessionId`，不落盘）。
 *
 * 权威线程为 Anti-Raid Worker（冷启动磁盘恢复阶段由主线程先分配初始序号并在 `adoptVerifications` 抬高 Worker 发号器）。
 * 推送时机与模式：随 `setActiveVerificationSnapshot`、`deleteActiveVerificationSnapshot` 与 `clearActiveVerificationSnapshots`
 * 与 `activeVerificationSnapshots` 严格同步更新；无条目表示无活动验证会话，不沿用旧值。
 * 重放方：Anti-Raid Worker 重建时随 `AdoptVerificationsMessage.sessionIds` 全量重放。
 * 容量与 `activeVerificationSnapshots` 一致，上限为 VERIFICATION_RECORD_CAPACITY。
 */
export const activeVerificationSessionIds: ReadonlyMap<string, number> = activeSessionIds;

/**
 * 尚未收到 Worker 删除回执的待关闭验证会话意图（`chatId:userId` -> `{ chatId, userId, sessionId }`）。
 *
 * 填充：主线程调用 `closeVerificationSessionForMember` 且该键当前存在活动快照时，绑定该活动快照的 `sessionId` 写入
 * （不为无活动快照的键登记无界关闭意图）。
 * 清理：收到同键更新的 `sessionId` 快照、收到删除回执、延后记录被清理、群停管（`deactivateChat`/`deactivateJoinGuard`）、
 * 启动 hydrate 或 `terminateAntiRaid` 时删除或清空。
 * 重建与重放：Anti-Raid Worker 崩溃重建时随 `AdoptVerificationsMessage.pendingClosures` 一起重放，供 Worker 在启动计时器、
 * 提醒与终态任务前优先关闭旧会话。
 * 容量：严格为 `activeVerificationSnapshots` 的子集，硬上限为 VERIFICATION_RECORD_CAPACITY，满额不淘汰。
 */
export const pendingVerificationClosures: Map<string, PendingVerificationClosure> = new Map();

/**
 * 主线程持有的待验证纯数据只读镜像（key 为 verificationKey(chatId, userId)）。
 *
 * 权威线程为 Anti-Raid Worker（cache/workers/antiRaid/verification.ts）。
 * 推送时机与模式：启动时 hydratePendingVerifications 从 Disk I/O 恢复记录全量写入，此后由
 * Anti-Raid Worker 按 generation+revision 增量推送更新或删除。
 * 重放方：Anti-Raid Worker 崩溃重建时原地提升 generation 后全量重放给新 Worker；Disk I/O
 * Worker 崩溃重建时由 onDiskIORespawn 全量重放。
 * 清理：验证完成、离群、群 teardown 或转入延后索引时经 deleteActiveVerificationSnapshot 删除，
 * 启动 hydrate 时经 clearActiveVerificationSnapshots 清空。无条目表示无活动验证快照，不沿用旧值。
 * 容量上限为 VERIFICATION_RECORD_CAPACITY，满额拒收新记录并触发受监督重启，不设淘汰。
 */
export const activeVerificationSnapshots: ReadonlyMap<string, VerificationSnapshot> = activeSnapshots;

/** activeVerificationSnapshots 的按群二级索引（chatId -> userId 集合），随写入函数同步增删。 */
const activeUsersByChat: Map<number, Set<number>> = new Map();

/**
 * 写入或替换一条活动快照，并同步更新按群二级索引与进程内会话序号镜像。
 *
 * @param key 验证记录键（`chatId:userId`）
 * @param snapshot 待写入的活动验证快照
 * @param sessionId 该快照所属的进程内会话序号；缺省时保留该键既有会话序号，尚无记录时由主线程发号器分配
 */
export function setActiveVerificationSnapshot(
  key: string,
  snapshot: VerificationSnapshot,
  sessionId?: number
): void {
  activeSnapshots.set(key, snapshot);
  if (sessionId !== undefined) {
    activeSessionIds.set(key, sessionId);
    if (sessionId > mainVerificationSessionIdCounter.current) {
      mainVerificationSessionIdCounter.current = sessionId;
    }
  } else if (!activeSessionIds.has(key)) {
    mainVerificationSessionIdCounter.current += 1;
    activeSessionIds.set(key, mainVerificationSessionIdCounter.current);
  }
  let users: Set<number> | undefined = activeUsersByChat.get(snapshot.chatId);
  if (users === undefined) {
    users = new Set();
    activeUsersByChat.set(snapshot.chatId, users);
  }
  users.add(snapshot.userId);
}

/**
 * 删除一条活动快照及其按群二级索引、会话序号与绑定的待关闭意图。
 *
 * @param key 验证记录键（`chatId:userId`）
 */
export function deleteActiveVerificationSnapshot(key: string): void {
  const snapshot: VerificationSnapshot | undefined = activeSnapshots.get(key);
  activeSessionIds.delete(key);
  pendingVerificationClosures.delete(key);
  if (snapshot === undefined) return;
  activeSnapshots.delete(key);
  const users: Set<number> | undefined = activeUsersByChat.get(snapshot.chatId);
  if (users === undefined) return;
  users.delete(snapshot.userId);
  if (users.size === 0) activeUsersByChat.delete(snapshot.chatId);
}

/** 清空全部活动快照、按群二级索引、会话序号与待关闭意图。 */
export function clearActiveVerificationSnapshots(): void {
  activeSnapshots.clear();
  activeSessionIds.clear();
  activeUsersByChat.clear();
  pendingVerificationClosures.clear();
  mainVerificationSessionIdCounter.current = 0;
}

/**
 * 为当前存在活动快照的成员登记一条绑定到该活动快照 `sessionId` 的待关闭意图；
 * 无匹配活动快照或已达 `VERIFICATION_RECORD_CAPACITY` 上限时拒绝登记。
 *
 * @param chatId 群聊 ID
 * @param userId 成员用户 ID
 * @param sessionId 活动快照的进程内会话序号
 * @returns 已登记待关闭意图时返回 true，否则返回 false
 */
export function recordPendingVerificationClosure(
  chatId: number,
  userId: number,
  sessionId: number
): boolean {
  const key: string = verificationKey(chatId, userId);
  if (!activeSnapshots.has(key) || activeSessionIds.get(key) !== sessionId) return false;
  if (!pendingVerificationClosures.has(key) && pendingVerificationClosures.size >= VERIFICATION_RECORD_CAPACITY) {
    return false;
  }
  pendingVerificationClosures.set(key, { chatId, userId, sessionId });
  return true;
}

/**
 * 判断指定验证键当前是否存在与活动快照 `sessionId` 精确匹配的待关闭意图。
 *
 * @param key 验证记录键（`chatId:userId`）
 * @returns 活动快照存在且待关闭意图绑定同一会话序号时返回 true，否则返回 false
 */
export function hasPendingVerificationClosureForActive(key: string): boolean {
  const closure: PendingVerificationClosure | undefined = pendingVerificationClosures.get(key);
  if (closure === undefined) return false;
  return activeSnapshots.has(key) && activeSessionIds.get(key) === closure.sessionId;
}

/**
 * 清理指定群下的全部待关闭验证会话意图（用于群停管或关闭入群守卫）。
 *
 * @param chatId 群聊 ID
 */
export function deletePendingVerificationClosuresForChat(chatId: number): void {
  for (const [key, closure] of pendingVerificationClosures) {
    if (closure.chatId === chatId) pendingVerificationClosures.delete(key);
  }
}

/**
 * 查询 userId 是否在 chatId 群的活动验证镜像中。
 *
 * @param chatId 群聊 ID
 * @param userId 成员用户 ID
 * @returns 该成员当前是否处于活动入群验证中
 */
export function isActiveVerificationUser(chatId: number, userId: number): boolean {
  if (activeUsersByChat.size === 0) return false;
  return activeUsersByChat.get(chatId)?.has(userId) === true;
}

/**
 * 读取 chatId 群活动验证镜像按群二级索引的只读视图（无条目表示该群当前没有活动验证快照）。
 *
 * @param chatId 群聊 ID
 * @returns 该群当前处于活动入群验证的用户 ID 只读集合；无活动记录时返回 undefined
 */
export function getActiveVerificationUsers(
  chatId: number
): ReadonlySet<number> | undefined {
  return activeUsersByChat.get(chatId);
}

/**
 * 各活动验证 key 已收到 Disk I/O 落盘回执的最新 `{ generation, revision }`。
 * 填充：启动 hydrate 与收到 verificationPersisted 回执时更新。
 * 清理：key 从 activeVerificationSnapshots 删除且收到删除回执时移除，启动 hydrate 时整表重建。
 * 容量与 activeVerificationSnapshots 同阶，不设淘汰。
 */
export const persistedVerificationRevisions: Map<string, { generation: number; revision: number }> = new Map();

/**
 * 已从活动镜像删除、尚待 Disk I/O 落盘回执的验证删除墓碑。
 * 填充：acceptVerificationDelete 接收 Worker 墓碑、deleteDeferredVerificationsForChat 删除延后记录时
 * 写入并投递删除。清理：收到匹配的删除落盘回执（verificationPersisted 且 deleted）、同 key 更新
 * revision 的活动快照被接收、转入延后索引或启动 hydrate 时移除；Disk I/O Worker 重建时全量重放。
 * 容量受待验证记录上限约束，不设淘汰。
 */
export const pendingVerificationDeletes: Map<string, {
  chatId: number;
  userId: number;
  generation: number;
  revision: number;
}> = new Map();

/**
 * 各验证 key 在本进程内的终态执行尝试次数。
 * 填充：grantVerificationAttempt 许可执行时递增，acceptVerificationDeferred 转入延后时置为
 * VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS。清理：验证正常删除或启动 hydrate 时移除。
 * 跨 Anti-Raid Worker 代际保留，进程重启后从空表开始；容量不超过活动与延后验证 key 总数。
 */
export const terminalVerificationAttempts: Map<string, number> = new Map();

/**
 * 终态执行预算耗尽或无法继续执行后从活动镜像移出的延后验证索引。
 *
 * 权威线程为主线程；Worker 上报 defer 且最后快照已落盘时写入，离群、守卫关闭或群 teardown
 * 写入删除墓碑后移除。重放方：Anti-Raid Worker 重建时全量重放给新 isolate；进程重启后从空表开始，
 * 磁盘记录重新进入活动镜像。无条目表示无已生效的延后闩锁，不沿用旧值。容量不超过 VERIFICATION_RECORD_CAPACITY。
 */
export const deferredVerificationRecords: Map<string, DeferredVerificationRecord> =
  new Map();

/**
 * 已请求延后、但最后一份快照尚未收到 Disk I/O 落盘回执的暂存表。
 * 填充：Worker 上报 defer 且对应 revision 尚未落盘时写入（期间完整快照仍留在 activeVerificationSnapshots）。
 * 清理：收到匹配落盘回执后移入 deferredVerificationRecords，或显式删除 / 启动 hydrate 时移除；
 * Disk I/O Worker 重建时随 activeVerificationSnapshots 重放并在收到回执后收敛，进程重启后从空表开始。
 * 容量不超过在途验证写入数。
 */
export const pendingVerificationDeferrals: Map<string, DeferredVerificationRecord> =
  new Map();

/**
 * 验证记录容量越界 fatal 边沿标记；首次越界写入 true，启动 hydrate 与 terminate 时重置为 false。
 * 容量恒为一个布尔值，不淘汰，Worker 崩溃不影响，进程重启后从 false 开始。
 */
export const verificationCapacityFatalState: { current: boolean } = {
  current: false,
};
