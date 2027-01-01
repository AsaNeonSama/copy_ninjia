/**
 * 刷屏禁言主线程辅助：基于已预取合并身份缓存条目判定防刷屏永久豁免，并为已通过门禁校验的
 * 超级群真人发送者构造无状态候选消息投递给 Worker（见 workers/antiRaid/floodControl.ts）。
 */

import { SUPER_ADMIN_USER_ID } from "../config/bot";
import { SUPER_ADMIN_WHITELIST_PERMISSIONS } from "../consts/whitelist";
import type { FloodCandidateMessage } from "../types/antiRaid/protocol";
import type { IdentityPolicyCacheEntry } from "../types/identityStorage";
import type { User } from "grammy/types";

/**
 * 基于调用方在同一条消息上已读好的合并身份缓存条目判定防刷屏永久豁免（不再重复查 LRU）；
 * 超级管理员按身份直授，临时广告免检不授予防刷屏豁免。
 *
 * @param userId 发送者的 Telegram 用户 ID
 * @param entry 调用方已从合并身份缓存读取到的条目（冷缺失为 `undefined`）
 * @returns 持有防刷屏豁免权限时返回 true，否则返回 false
 */
export function canBypassFloodControlFromEntry(
  userId: number,
  entry: Readonly<IdentityPolicyCacheEntry> | undefined
): boolean {
  if (userId === SUPER_ADMIN_USER_ID) {
    return SUPER_ADMIN_WHITELIST_PERMISSIONS.isCanBypassFloodControl;
  }
  return entry?.whitelist?.permissions.isCanBypassFloodControl === true;
}

/**
 * 为已通过门禁校验的超级群真人发送者直接构造刷屏计数候选消息（零中间包装对象分配）。
 *
 * @param chatId 超级群 ID
 * @param sender 消息的真实用户发送者对象
 * @param now 当前 update 的统一观测时间戳（毫秒）
 * @returns 投递给 Anti-Raid Worker 的刷屏计数候选消息
 */
export function createFloodCandidate(
  chatId: number,
  sender: User,
  now: number
): FloodCandidateMessage {
  return {
    type: "floodCandidate",
    chatId,
    userId: sender.id,
    observedAt: now,
    name: sender.username ? `@${sender.username}` : sender.first_name,
  };
}
