/**
 * Mini App 群追着删目标（`/delete_message`）展示项构造与增删变更子模块。
 */

import {
  addDeleteMessageTargetId,
  removeDeleteMessageTargetId,
} from "../../../commands/deleteMessage/targets";
import type {
  AddDeleteMessageTargetOutcome,
  RemoveDeleteMessageTargetOutcome,
} from "../../../commands/deleteMessage/targets";
import { SUPER_ADMIN_USER_ID } from "../../../config/bot";
import { botChatPermissionsIn } from "../../../infra/botAdmin";
import { persistChatState } from "../../../infra/chatStateStorage";
import { identityMetadataFromCachedUser } from "../../../infra/identityStorage";
import type { CachedUser, ChatState } from "../../../types/chatState";
import type { TelegramIdentityMetadata } from "../../../types/identityPolicy";
import type {
  MiniAppChatDeleteTargetItem,
  MiniAppChatTargetsMutationRequest,
} from "../../../types/miniApp/chats";
import type { BotChatPermissions } from "../../../types/telegram";
import { resolveIdTarget } from "../../../users/senderIdentity";
import {
  cleanIdentityUsername,
  formatIdentityDisplayName,
} from "../identities/metadata";
import {
  initializedChatState,
  removalTargetId,
  resolveTargetInput,
  verifyTargetUserInChat,
} from "./targetInput";
import type {
  ChatTargetMutationOutcome,
  ResolvedTargetInput,
} from "./targetInput";

/**
 * 将群内单个数字身份 ID 格式化为追着删目标展示项。
 * @param targetId 目标用户（正整数）或频道（负整数）ID。
 * @returns 只读追着删目标项。
 */
export function buildDeleteTargetItem(
  targetId: number
): Readonly<MiniAppChatDeleteTargetItem> {
  const cached: CachedUser = resolveIdTarget(targetId);
  const meta: TelegramIdentityMetadata = identityMetadataFromCachedUser(cached);
  const displayName: string = formatIdentityDisplayName(targetId, meta);
  const cleanUsername: string = cleanIdentityUsername(meta.username);
  return {
    id: targetId,
    isChannel: targetId < 0 || cached.isChannel === true,
    displayName,
    ...(cleanUsername.length > 0 ? { username: cleanUsername } : {}),
  };
}

/**
 * 新增一个追着删目标：拦截超级管理员与缺少删消息权限的情形，异步核验在群并复核群仍开启 `/init` 后去重写入（上限 `DELETE_MESSAGE_CHAT_TARGET_MAX`）。
 * @param chatId 目标群 ID。
 * @param request 变更请求（读取 `target`）。
 * @returns 轻量变更结果。
 */
export async function addDeleteMessageTarget(
  chatId: number,
  request: Readonly<MiniAppChatTargetsMutationRequest>
): Promise<Readonly<ChatTargetMutationOutcome>> {
  const resolved: ResolvedTargetInput = resolveTargetInput(chatId, request.target);
  if (!resolved.ok) {
    return { kind: "result", ok: false, message: resolved.message };
  }
  if (resolved.user.id === SUPER_ADMIN_USER_ID) {
    return {
      kind: "result",
      ok: false,
      message: "DELETE_TARGET_SUPER_ADMIN_FORBIDDEN",
    };
  }
  const permissions: Readonly<BotChatPermissions> | undefined =
    await botChatPermissionsIn(chatId);
  if (permissions?.canDeleteMessages !== true) {
    return {
      kind: "result",
      ok: false,
      message: "DELETE_TARGET_MISSING_BOT_PERMISSION",
    };
  }
  const verified: ResolvedTargetInput = await verifyTargetUserInChat(
    chatId,
    resolved.user
  );
  if (!verified.ok) {
    return { kind: "result", ok: false, message: verified.message };
  }
  const latestState: ChatState | undefined = initializedChatState(chatId);
  if (latestState === undefined) {
    return { kind: "chatNotFound" };
  }
  const addition: AddDeleteMessageTargetOutcome = addDeleteMessageTargetId(
    latestState.deleteMessageTargets,
    verified.user.id
  );
  if (!addition.ok) {
    return addition.reason === "exists"
      ? { kind: "result", ok: true, message: "DELETE_TARGET_ALREADY_EXISTS" }
      : { kind: "result", ok: false, message: "DELETE_TARGET_LIMIT_REACHED" };
  }
  latestState.deleteMessageTargets = addition.next;
  await persistChatState(chatId, "delete_message target added via Mini App");
  return { kind: "result", ok: true, message: "DELETE_TARGET_ADDED" };
}

/**
 * 移除一个追着删目标。
 * @param chatId 目标群 ID。
 * @param state 入口已确认启用 `/init` 的群状态。
 * @param request 变更请求（读取 `id`）。
 * @returns 轻量变更结果。
 */
export async function removeDeleteMessageTarget(
  chatId: number,
  state: ChatState,
  request: Readonly<MiniAppChatTargetsMutationRequest>
): Promise<Readonly<ChatTargetMutationOutcome>> {
  const targetId: number | undefined = removalTargetId(request.id);
  if (targetId === undefined) {
    return { kind: "result", ok: false, message: "TARGET_INVALID" };
  }
  const removal: RemoveDeleteMessageTargetOutcome = removeDeleteMessageTargetId(
    state.deleteMessageTargets,
    targetId
  );
  if (!removal.ok) {
    return { kind: "result", ok: true, message: "DELETE_TARGET_NOT_FOUND" };
  }
  state.deleteMessageTargets = removal.next;
  await persistChatState(chatId, "delete_message target removed via Mini App");
  return { kind: "result", ok: true, message: "DELETE_TARGET_REMOVED" };
}
