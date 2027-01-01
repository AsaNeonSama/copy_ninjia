/**
 * 各群真人管理员缓存：按需全量拉取、TTL 缓存，并在拉取在途期间重放三态角色增量变更。
 * 区分两类权限集合（机器人一律不进入缓存）：
 * - `inviterExemptAdminIds`：仅非匿名真人管理员/群主（具备邀请免验证与验证代点「通过」资格）；
 * - `humanAdminIds`：全部真人管理员/群主（含匿名真人管理员；享有广告检测与防刷屏本人保护）。
 */
import { telegramApi } from "../../infra/telegram";
import { logger } from "../../infra/logger";
import { ADMIN_CACHE_TTL_MS } from "../../consts/antiRaid/cache";
import {
  bufferAdminChangeDuringFetch,
  cacheChatAdminRoles,
  chatAdmins,
  adminFetches,
  pendingAdminChangesDuringFetch,
  takePendingAdminChanges,
} from "../../cache/workers/antiRaid/admins";
import type { ChatAdminCache, ChatAdminRoleSets } from "../../types/antiRaid/internal";
import type { ChatAdminRole } from "../../types/antiRaid/protocol";
import type { ChatMemberAdministrator, ChatMemberOwner } from "grammy/types";
import { trackAntiRaidTask } from "./taskTracker";
import { isRecordedWithin } from "../../libs/clockWindow";
import { getOrCreateKeyedTask } from "../../libs/keyedTask";

/**
 * 将单条三态管理员角色变更应用到目标角色分组集合（全量拉取、在途增量重放与实时更新共用）。
 *
 * @param roles 目标角色分组集合。
 * @param userId 目标成员用户 ID。
 * @param role 变更后的三态管理员角色。
 */
function applyAdminRoleToSets(
  roles: ChatAdminRoleSets,
  userId: number,
  role: ChatAdminRole
): void {
  if (role === "inviterExemptAdmin") {
    roles.humanAdminIds.add(userId);
    roles.inviterExemptAdminIds.add(userId);
    return;
  }
  if (role === "anonymousHumanAdmin") {
    roles.humanAdminIds.add(userId);
    roles.inviterExemptAdminIds.delete(userId);
    return;
  }
  roles.humanAdminIds.delete(userId);
  roles.inviterExemptAdminIds.delete(userId);
}

/**
 * 读取未过期的单群管理员角色缓存；缺失或过期时返回 undefined。
 *
 * @param chatId 群组 ID。
 * @param now 当前毫秒时间戳。
 * @returns 未过期的管理员缓存条目；未缓存或已过期时返回 undefined。
 */
function freshChatAdminCache(chatId: number, now: number): ChatAdminCache | undefined {
  const cached: ChatAdminCache | undefined = chatAdmins.get(chatId);
  if (!cached || !isRecordedWithin(cached.fetchedAt, now, ADMIN_CACHE_TTL_MS)) return undefined;
  return cached;
}

/**
 * 未过期的某群非匿名真人管理员 ID 集合（邀请免验证与验证代点审批口径）；缺失或过期时返回 undefined。
 *
 * @param chatId 群组 ID。
 * @param now 当前毫秒时间戳，默认取 `Date.now()`。
 * @returns 未过期的非匿名真人管理员 ID 集合；未缓存或已过期时返回 undefined。
 */
export function freshAdminIds(chatId: number, now: number = Date.now()): Set<number> | undefined {
  return freshChatAdminCache(chatId, now)?.inviterExemptAdminIds;
}

/**
 * 未过期的某群全部真人管理员 ID 集合（含匿名真人管理员，广告检测与防刷屏本人保护口径）；缺失或过期时返回 undefined。
 *
 * @param chatId 群组 ID。
 * @param now 当前毫秒时间戳，默认取 `Date.now()`。
 * @returns 未过期的全部真人管理员 ID 集合；未缓存或已过期时返回 undefined。
 */
export function freshHumanAdminIds(chatId: number, now: number = Date.now()): Set<number> | undefined {
  return freshChatAdminCache(chatId, now)?.humanAdminIds;
}

/**
 * 全量拉取某群管理员列表并拆分为非匿名邀请/审批集合与全部真人管理员集合（同群并发请求去重复用）。
 *
 * @param chatId 群组 ID。
 * @returns 拉取并合并在途增量后的双集合角色快照。
 */
export function fetchChatAdminRoles(chatId: number): Promise<ChatAdminRoleSets> {
  const inFlight: Promise<ChatAdminRoleSets> = getOrCreateKeyedTask(
    adminFetches,
    chatId,
    (): Promise<ChatAdminRoleSets> =>
      telegramApi
        .getChatAdministrators(chatId)
        .then((admins: (ChatMemberOwner | ChatMemberAdministrator)[]): ChatAdminRoleSets => {
          const roles: ChatAdminRoleSets = {
            inviterExemptAdminIds: new Set<number>(),
            humanAdminIds: new Set<number>(),
          };
          for (const admin of admins) {
            if (admin.user.is_bot === true) continue;
            const role: ChatAdminRole = admin.is_anonymous === true
              ? "anonymousHumanAdmin"
              : "inviterExemptAdmin";
            applyAdminRoleToSets(roles, admin.user.id, role);
          }
          // 槽位已被移除或替换时只把结果交给等待者，不写回缓存。
          if (adminFetches.get(chatId) !== inFlight) return roles;
          const pending: Map<number, ChatAdminRole> | undefined = takePendingAdminChanges(chatId);
          if (pending) {
            for (const [userId, role] of pending) {
              applyAdminRoleToSets(roles, userId, role);
            }
          }
          cacheChatAdminRoles({
            chatId,
            inviterExemptAdminIds: roles.inviterExemptAdminIds,
            humanAdminIds: roles.humanAdminIds,
          });
          return roles;
        })
        .catch((error: unknown): never => {
          if (adminFetches.get(chatId) === inFlight) pendingAdminChangesDuringFetch.delete(chatId);
          throw error;
        })
  );
  return trackAntiRaidTask({ task: inFlight });
}

/**
 * 全量拉取某群非匿名真人管理员并写入缓存（同群并发请求去重复用；邀请豁免与验证审批口径）。
 *
 * @param chatId 群组 ID。
 * @returns 拉取并合并在途增量后的非匿名真人管理员 ID 集合。
 */
export function fetchAdminIds(chatId: number): Promise<Set<number>> {
  return fetchChatAdminRoles(chatId).then(
    (roles: ChatAdminRoleSets): Set<number> => roles.inviterExemptAdminIds
  );
}

/**
 * 核查目标此刻是否为本群非匿名真人管理员（邀请免验证与验证代点审批口径）：优先读有效缓存，未命中再拉取全量列表。
 *
 * @param chatId 群组 ID。
 * @param userId 目标用户 ID。
 * @param context 失败日志使用的英文处置名。
 * @returns true=确认是非匿名真人管理员；false=确认不是；undefined=查询失败。
 */
export async function isChatAdmin(
  chatId: number,
  userId: number,
  context: string
): Promise<boolean | undefined> {
  const cached: Set<number> | undefined = freshAdminIds(chatId);
  if (cached !== undefined) return cached.has(userId);
  try {
    return (await fetchChatAdminRoles(chatId)).inviterExemptAdminIds.has(userId);
  } catch (error: unknown) {
    logger.error("Failed to check admin exemption:", { chatId, userId, context }, error);
    return undefined;
  }
}

/**
 * 核查目标此刻是否为本群真人管理员（含匿名真人管理员，排除机器人；广告检测与防刷屏本人保护口径）：
 * 优先读有效缓存，未命中再拉取全量列表。
 *
 * @param chatId 群组 ID。
 * @param userId 目标用户 ID。
 * @param context 失败日志使用的英文处置名。
 * @returns true=确认是真人管理员；false=确认不是；undefined=查询失败。
 */
export async function isChatHumanAdmin(
  chatId: number,
  userId: number,
  context: string
): Promise<boolean | undefined> {
  const cached: Set<number> | undefined = freshHumanAdminIds(chatId);
  if (cached !== undefined) return cached.has(userId);
  try {
    return (await fetchChatAdminRoles(chatId)).humanAdminIds.has(userId);
  } catch (error: unknown) {
    logger.error("Failed to check admin exemption:", { chatId, userId, context }, error);
    return undefined;
  }
}

/**
 * 应用一条真人管理员三态角色变更；拉取在途时同步记入增量缓冲。
 *
 * @param chatId 群组 ID。
 * @param userId 发生管理员身份变化的用户 ID。
 * @param role 变化后的三态管理员角色。
 */
export function applyAdminChange(chatId: number, userId: number, role: ChatAdminRole): void {
  bufferAdminChangeDuringFetch(chatId, userId, role);
  const cached: ChatAdminCache | undefined = chatAdmins.get(chatId);
  if (!cached) return;
  applyAdminRoleToSets(cached, userId, role);
}
