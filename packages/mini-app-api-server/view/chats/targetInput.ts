/**
 * Mini App 群目标管理的目标输入解析与在群核验（追着删、追着翻共用）。
 */

import type { ChatFullInfo } from "grammy/types";
import { telegramApiState } from "../../../cache/perThread/telegramApi";
import { getChatStateCache } from "../../../infra/chatStateStorage";
import { readPresentChatUser } from "../../../infra/telegram/actions/membership";
import { probeTelegramChatInfoSilent } from "../../../infra/telegram/actions/miniApp";
import { bot } from "../../../infra/telegram/mainClient";
import { parseChatIdArgument, parseUserIdArgument } from "../../../libs/telegramId";
import type { CachedUser, ChatState } from "../../../types/chatState";
import type { ChatMemberPresence } from "../../../types/telegram";
import {
  resolveIdTarget,
  updateCachedIdentity,
} from "../../../users/senderIdentity";
import { channelIdentity, userIdentity } from "../../../users/visibleSender";
import { currentBotUserId } from "../identities/metadata";

/** 群目标子模块执行单次变更后的轻量结果（由入口统一拼装视图与群详情）。 */
export type ChatTargetMutationOutcome =
  | { readonly kind: "chatNotFound" }
  | {
    readonly kind: "result";
    readonly ok: boolean;
    readonly message: string;
  };

/**
 * 读取仍处于 `/init` 的群状态；跨过 await 的分支在写入前用它重新确认群仍受管。
 * @param chatId 目标群 ID。
 * @returns 群仍启用 `/init` 时返回其可变状态，否则返回 `undefined`。
 */
export function initializedChatState(chatId: number): ChatState | undefined {
  const state: ChatState | undefined = getChatStateCache().get(chatId);
  return state?.isInitEnabled === true ? state : undefined;
}

/**
 * 校验移除类请求的目标数字 ID：非零安全整数（用户为正、频道为负）。
 * @param id 请求里的目标 ID。
 * @returns 合法时返回该 ID，否则返回 `undefined`。
 */
export function removalTargetId(id: number | undefined): number | undefined {
  return typeof id === "number" && Number.isSafeInteger(id) && id !== 0
    ? id
    : undefined;
}

/** 目标输入解析结果。 */
export type ResolvedTargetInput =
  | { readonly ok: true; readonly user: CachedUser }
  | { readonly ok: false; readonly message: string };

/**
 * 将前端传入的目标参数（正整数用户 ID 或 `-100...` 频道负整数 ID）解析为 `CachedUser`，并执行自指与当前群自身身份拦截。
 * @param chatId 当前操作的群 ID。
 * @param rawTarget 前端提交的原始目标字符串。
 * @returns 解析成功的目标身份或失败提示键。
 */
export function resolveTargetInput(chatId: number, rawTarget: string | undefined): ResolvedTargetInput {
  const trimmed: string = (rawTarget ?? "").trim();
  if (trimmed.length === 0) {
    return { ok: false, message: "TARGET_REQUIRED" };
  }

  const numericId: number | undefined =
    parseUserIdArgument(trimmed) ??
    (trimmed.startsWith("-100") && parseUserIdArgument(trimmed.slice(4)) !== undefined
      ? parseChatIdArgument(trimmed)
      : undefined);
  if (numericId === undefined) {
    return { ok: false, message: "TARGET_INVALID" };
  }
  const targetUser: CachedUser = resolveIdTarget(numericId);

  const botUserId: number | undefined = currentBotUserId();
  if (botUserId !== undefined && targetUser.id === botUserId) {
    return { ok: false, message: "TARGET_SELF_FORBIDDEN" };
  }
  if (targetUser.id === chatId) {
    return { ok: false, message: "TARGET_CURRENT_CHAT_FORBIDDEN" };
  }
  return { ok: true, user: targetUser };
}

/**
 * 在 Telegram API 已就绪时核验目标身份并同步最新资料到 Bot 主线程发送者缓存：
 * - 正整数用户 ID：探测其是否在目标群内，确认不在群时返回 `TARGET_NOT_IN_CHAT`，在群时用最新成员资料刷新缓存；
 * - 负数或频道身份：不做群成员探测，仅在缺少标题与用户名时静默调用 `getChat` 补齐频道资料；
 * - API 未初始化时直接放行原身份。
 * @param chatId 目标群 ID。
 * @param targetUser 初步解析出的目标身份。
 * @returns 确认不在群时返回失败结果；其余情况返回目标身份（查得新资料时为更新后的身份）。
 */
export async function verifyTargetUserInChat(
  chatId: number,
  targetUser: CachedUser
): Promise<ResolvedTargetInput> {
  if (telegramApiState.current === null && !bot.isInited()) {
    return { ok: true, user: targetUser };
  }
  if (targetUser.id <= 0 || targetUser.isChannel === true) {
    if (targetUser.title === undefined && targetUser.username === undefined) {
      const chatInfo: ChatFullInfo | undefined =
        await probeTelegramChatInfoSilent(targetUser.id);
      if (chatInfo !== undefined) {
        const liveChannel: CachedUser = channelIdentity(chatInfo);
        updateCachedIdentity(liveChannel);
        return { ok: true, user: liveChannel };
      }
    }
    return { ok: true, user: targetUser };
  }
  const presence: ChatMemberPresence = await readPresentChatUser({
    chatId,
    userId: targetUser.id,
  });
  if (presence.kind === "absent") {
    return { ok: false, message: "TARGET_NOT_IN_CHAT" };
  }
  if (presence.kind === "present") {
    const liveUser: CachedUser = userIdentity(presence.user);
    updateCachedIdentity(liveUser);
    return { ok: true, user: liveUser };
  }
  return { ok: true, user: targetUser };
}
