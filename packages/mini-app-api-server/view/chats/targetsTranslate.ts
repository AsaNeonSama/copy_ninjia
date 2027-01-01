/**
 * Mini App 群追着翻目标（`/translate`）展示项构造与增删变更子模块。
 */

import { translateConfigReadiness } from "../../../config/readiness";
import { MINI_APP_TRANSLATE_LANGUAGES } from "../../../consts/miniApp/features";
import { TRANSLATE_CHAT_USER_LIMIT } from "../../../consts/translate";
import { persistChatState } from "../../../infra/chatStateStorage";
import { identityMetadataFromCachedUser } from "../../../infra/identityStorage";
import { setTranslateState, stopTranslation } from "../../../translate/state";
import type { CachedUser, ChatState } from "../../../types/chatState";
import type { TelegramIdentityMetadata } from "../../../types/identityPolicy";
import type {
  MiniAppChatTargetsMutationRequest,
  MiniAppChatTranslateTargetItem,
  MiniAppTranslateLanguage,
} from "../../../types/miniApp/chats";
import type { TranslateState } from "../../../types/translate";
import { resolveIdTarget } from "../../../users/senderIdentity";
import {
  cleanIdentityUsername,
  formatIdentityDisplayName,
  syncIdentityMetadataWithBotCache,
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
 * 将群内单条 `TranslateState` 格式化为追着翻目标展示项。
 * @param entry 持久化在 `ChatState.translate` 中的翻译目标记录。
 * @returns 只读追着翻目标项。
 */
export function buildTranslateTargetItem(
  entry: Readonly<TranslateState>
): Readonly<MiniAppChatTranslateTargetItem> {
  const targetId: number = entry.translatedUser.id;
  const latestCached: CachedUser = resolveIdTarget(targetId);
  const effectiveMeta: Readonly<TelegramIdentityMetadata> =
    syncIdentityMetadataWithBotCache(
      targetId,
      identityMetadataFromCachedUser(entry.translatedUser)
    );
  const displayName: string = formatIdentityDisplayName(targetId, effectiveMeta);
  const cleanUsername: string = cleanIdentityUsername(effectiveMeta.username);
  return {
    id: targetId,
    isChannel:
      targetId < 0 ||
      entry.translatedUser.isChannel === true ||
      latestCached.isChannel === true,
    displayName,
    ...(cleanUsername.length > 0 ? { username: cleanUsername } : {}),
    language: entry.language,
  };
}

/**
 * 新增或修改追着翻目标的目标语言：要求全局翻译能力就绪且本群已开启翻译，异步核验在群并复核开关后写入（上限 `TRANSLATE_CHAT_USER_LIMIT`）。
 * @param chatId 目标群 ID。
 * @param state 入口已确认启用 `/init` 的群状态。
 * @param request 变更请求（读取 `target`、`language`）。
 * @returns 轻量变更结果。
 */
export async function addTranslateTarget(
  chatId: number,
  state: ChatState,
  request: Readonly<MiniAppChatTargetsMutationRequest>
): Promise<Readonly<ChatTargetMutationOutcome>> {
  if (!translateConfigReadiness().ok) {
    return {
      kind: "result",
      ok: false,
      message: "TRANSLATE_CAPABILITY_UNAVAILABLE",
    };
  }
  if (!state.isTranslationEnabled) {
    return {
      kind: "result",
      ok: false,
      message: "TRANSLATE_FEATURE_DISABLED",
    };
  }
  const language: MiniAppTranslateLanguage | undefined = request.language;
  if (
    language === undefined ||
    !MINI_APP_TRANSLATE_LANGUAGES.includes(language)
  ) {
    return {
      kind: "result",
      ok: false,
      message: "TRANSLATE_LANGUAGE_INVALID",
    };
  }
  const resolved: ResolvedTargetInput = resolveTargetInput(chatId, request.target);
  if (!resolved.ok) {
    return { kind: "result", ok: false, message: resolved.message };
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
  if (!latestState.isTranslationEnabled) {
    return {
      kind: "result",
      ok: false,
      message: "TRANSLATE_FEATURE_DISABLED",
    };
  }
  const currentList: readonly TranslateState[] = latestState.translate ?? [];
  const existing: TranslateState | undefined = currentList.find(
    (item: TranslateState): boolean => item.translatedUser.id === verified.user.id
  );
  if (existing?.language === language) {
    return {
      kind: "result",
      ok: true,
      message: "TRANSLATE_TARGET_ALREADY_EXISTS",
    };
  }
  if (existing === undefined && currentList.length >= TRANSLATE_CHAT_USER_LIMIT) {
    return {
      kind: "result",
      ok: false,
      message: "TRANSLATE_TARGET_LIMIT_REACHED",
    };
  }
  setTranslateState(chatId, {
    translatedUser: verified.user,
    language,
  });
  await persistChatState(chatId, "translation target updated via Mini App");
  return {
    kind: "result",
    ok: true,
    message:
      existing !== undefined
        ? "TRANSLATE_TARGET_UPDATED"
        : "TRANSLATE_TARGET_ADDED",
  };
}

/**
 * 移除一个追着翻目标（与 `/translate stop` 指定目标同源）。
 * @param chatId 目标群 ID。
 * @param state 入口已确认启用 `/init` 的群状态。
 * @param request 变更请求（读取 `id`）。
 * @returns 轻量变更结果。
 */
export async function removeTranslateTarget(
  chatId: number,
  state: ChatState,
  request: Readonly<MiniAppChatTargetsMutationRequest>
): Promise<Readonly<ChatTargetMutationOutcome>> {
  const targetId: number | undefined = removalTargetId(request.id);
  if (targetId === undefined) {
    return { kind: "result", ok: false, message: "TARGET_INVALID" };
  }
  const hadTarget: boolean = (state.translate ?? []).some(
    (item: TranslateState): boolean => item.translatedUser.id === targetId
  );
  await stopTranslation(chatId, targetId);
  return {
    kind: "result",
    ok: true,
    message: hadTarget
      ? "TRANSLATE_TARGET_REMOVED"
      : "TRANSLATE_TARGET_NOT_FOUND",
  };
}
