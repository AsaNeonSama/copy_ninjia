/** owner: workers/antiRaid。群真人管理员角色缓存（非匿名邀请/审批集合与全部真人管理员本人保护集合，packages/workers/antiRaid/adminCache.ts）。 */

import type { ChatAdminCache, ChatAdminRoleSets } from "../../../types/antiRaid/internal";
import type { ChatAdminRole } from "../../../types/antiRaid/protocol";
import { ADMIN_CACHE_TTL_MS, ANTI_RAID_CHAT_CACHE_MAX } from "../../../consts/antiRaid/cache";
import { sweepExpiredSnapshots } from "../../../libs/boundedMap";
import { FifoMap } from "../../../libs/fifoMap";

/** `cacheChatAdminRoles` 写入单群管理员角色分组快照的参数。 */
export interface CacheChatAdminRolesParams {
  /** 群聊 ID。 */
  readonly chatId: number;
  /** 非匿名真人管理员/群主 ID 集合（邀请免验证与验证代点审批资格）。 */
  readonly inviterExemptAdminIds: Set<number>;
  /** 全部真人管理员/群主 ID 集合（含匿名真人管理员，用于广告检测与防刷屏本人保护）。 */
  readonly humanAdminIds: Set<number>;
  /** 拉取完成的毫秒时间戳，默认取 `Date.now()`。 */
  readonly fetchedAt?: number;
}

/**
 * chatId -> 真人管理员角色快照（`inviterExemptAdminIds` 与 `humanAdminIds`，排除机器人）。
 * 填充：首次判定拉取全群管理员时写入，后续由 adminsChanged 消息按三态角色增量更新。
 * 清理：读取或 sweepAdminCache 按 ADMIN_CACHE_TTL_MS 淘汰过期项，clearChatAdminCache 按群删除，resetAdminCache 清空。
 * 重建：Worker 崩溃重启后从空表开始，下次判定时重新拉取；无条目表示未知而非非管理员。
 * 容量：FifoMap 限制为 ANTI_RAID_CHAT_CACHE_MAX，满载时淘汰最早写入的群。
 */
export const chatAdmins: FifoMap<number, ChatAdminCache> = new FifoMap(ANTI_RAID_CHAT_CACHE_MAX);

/**
 * chatId -> 在途的全量管理员拉取 Promise（经 libs/keyedTask.ts 的 getOrCreateKeyedTask 去重）。
 * 填充：发起拉取时登记；清理：请求结算、clearChatAdminCache 或 resetAdminCache 时删除；重建：Worker 重启后为空；容量：不超过受管群数。
 */
export const adminFetches: Map<number, Promise<ChatAdminRoleSets>> = new Map();

/**
 * chatId -> (userId -> ChatAdminRole)，暂存全量拉取在途期间到达的三态角色增量变更。
 * 填充：bufferAdminChangeDuringFetch 在拉取在途时写入；清理：takePendingAdminChanges 取走重放、clearChatAdminCache 或 resetAdminCache 时删除；重建：Worker 重启后为空；容量：仅存在于在途拉取的群。
 */
export const pendingAdminChangesDuringFetch: Map<number, Map<number, ChatAdminRole>> = new Map();

/**
 * 写入指定群的完整真人管理员角色快照（区分非匿名邀请/审批管理员与全部真人管理员）。
 *
 * @param params 群聊 ID、两个管理员 ID 集合与拉取完成时间戳
 */
export function cacheChatAdminRoles({
  chatId,
  inviterExemptAdminIds,
  humanAdminIds,
  fetchedAt = Date.now(),
}: CacheChatAdminRolesParams): void {
  chatAdmins.set(chatId, { inviterExemptAdminIds, humanAdminIds, fetchedAt });
}

/**
 * 写入指定群的非匿名真人管理员快照（同时镜像到本人保护集合；供只持有非匿名管理员集合的调用方与基准夹具使用）。
 *
 * @param chatId 群聊 ID
 * @param adminIds 非匿名真人管理员用户 ID 集合
 * @param fetchedAt 拉取完成的毫秒时间戳
 */
export function cacheAdminIds(chatId: number, adminIds: Set<number>, fetchedAt: number = Date.now()): void {
  chatAdmins.set(chatId, {
    inviterExemptAdminIds: adminIds,
    humanAdminIds: new Set(adminIds),
    fetchedAt,
  });
}

/**
 * 在全量拉取在途期间暂存成员的三态管理员角色增量变更。
 *
 * @param chatId 群聊 ID
 * @param userId 变更成员的用户 ID
 * @param role 变更后的三态管理员角色
 */
export function bufferAdminChangeDuringFetch(
  chatId: number,
  userId: number,
  role: ChatAdminRole
): void {
  if (!adminFetches.has(chatId)) return;
  let pending: Map<number, ChatAdminRole> | undefined = pendingAdminChangesDuringFetch.get(chatId);
  if (!pending) {
    pending = new Map();
    pendingAdminChangesDuringFetch.set(chatId, pending);
  }
  pending.set(userId, role);
}

/**
 * 取出并删除指定群在全量拉取期间暂存的角色变更。
 *
 * @param chatId 群聊 ID
 * @returns 暂存的成员角色变更表；无暂存变更时返回 `undefined`
 */
export function takePendingAdminChanges(chatId: number): Map<number, ChatAdminRole> | undefined {
  const pending: Map<number, ChatAdminRole> | undefined = pendingAdminChangesDuringFetch.get(chatId);
  pendingAdminChangesDuringFetch.delete(chatId);
  return pending;
}

/**
 * 淘汰已过期的管理员快照，保留仍在拉取中的群快照。
 *
 * @param now 当前毫秒时间戳
 * @returns 本次淘汰的过期群快照数
 */
export function sweepAdminCache(now: number = Date.now()): number {
  return sweepExpiredSnapshots({
    snapshots: chatAdmins,
    inFlight: adminFetches,
    ttlMs: ADMIN_CACHE_TTL_MS,
    now,
  });
}

/**
 * 清除指定群的管理员快照、在途拉取槽位与暂存增量。
 *
 * @param chatId 群聊 ID
 */
export function clearChatAdminCache(chatId: number): void {
  chatAdmins.delete(chatId);
  adminFetches.delete(chatId);
  pendingAdminChangesDuringFetch.delete(chatId);
}

/** 清空全部管理员快照、在途拉取与暂存增量。 */
export function resetAdminCache(): void {
  chatAdmins.clear();
  adminFetches.clear();
  pendingAdminChangesDuringFetch.clear();
}
