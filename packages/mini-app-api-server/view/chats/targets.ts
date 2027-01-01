/**
 * Mini App 群目标管理汇总入口：整合群问答、追着删与追着翻视图查询及变更分发。
 */

import { DELETE_MESSAGE_CHAT_TARGET_MAX } from "../../../consts/deleteMessage";
import {
  CHAT_QA_ANSWER_MAX_CHARS,
  CHAT_QA_MAX_PER_CHAT,
  CHAT_QA_QUESTION_MAX_CHARS,
} from "../../../consts/qa";
import { TRANSLATE_CHAT_USER_LIMIT } from "../../../consts/translate";
import { getChatState } from "../../../infra/chatStateStorage";
import type { ChatState } from "../../../types/chatState";
import type {
  MiniAppChatDeleteTargetItem,
  MiniAppChatDetail,
  MiniAppChatTargetsMutationRequest,
  MiniAppChatTargetsMutationResult,
  MiniAppChatTargetsView,
  MiniAppChatTranslateTargetItem,
} from "../../../types/miniApp/chats";
import { getManagedChatDetail } from "./query";
import { initializedChatState } from "./targetInput";
import type { ChatTargetMutationOutcome } from "./targetInput";
import {
  addDeleteMessageTarget,
  buildDeleteTargetItem,
  removeDeleteMessageTarget,
} from "./targetsDelete";
import { listChatQaItems, removeQaPair, setQaPair } from "./targetsQa";
import {
  addTranslateTarget,
  buildTranslateTargetItem,
  removeTranslateTarget,
} from "./targetsTranslate";

/**
 * 读取指定已 `/init` 群的问答对、追着删目标与追着翻目标完整清单。
 * @param chatId 目标群 ID。
 * @returns 群已启用 `/init` 时返回目标管理视图，否则返回 `null`。
 */
export function getManagedChatTargets(
  chatId: number
): Readonly<MiniAppChatTargetsView> | null {
  const state: Readonly<ChatState> = getChatState(chatId);
  if (!state.isInitEnabled) return null;

  const deleteMessageTargets: readonly Readonly<MiniAppChatDeleteTargetItem>[] = (
    state.deleteMessageTargets ?? []
  ).map(buildDeleteTargetItem);
  const translateTargets: readonly Readonly<MiniAppChatTranslateTargetItem>[] = (
    state.translate ?? []
  ).map(buildTranslateTargetItem);

  return {
    chatId,
    qaItems: listChatQaItems(chatId),
    qaMax: CHAT_QA_MAX_PER_CHAT,
    qaQuestionMaxChars: CHAT_QA_QUESTION_MAX_CHARS,
    qaAnswerMaxChars: CHAT_QA_ANSWER_MAX_CHARS,
    deleteMessageTargets,
    deleteMessageMax: DELETE_MESSAGE_CHAT_TARGET_MAX,
    translateTargets,
    translateMax: TRANSLATE_CHAT_USER_LIMIT,
    isTranslationEnabled: state.isTranslationEnabled,
  };
}

/** `mutateManagedChatTargets` 的可选行为选项。 */
export interface MutateManagedChatTargetsOptions {
  /** 是否在回执中附带完整群详情（含 24 小时入群日志统计）；默认为 `true`，批量 picker 导入可设 `false` 跳过冗余日志扫描。 */
  readonly includeDetail?: boolean;
}

/** `buildMutationResult` 构造目标变更返回载荷的内部参数。 */
interface BuildMutationResultParams {
  /** 目标群 ID。 */
  readonly chatId: number;
  /** 是否执行成功。 */
  readonly ok: boolean;
  /** 服务端回执编码。 */
  readonly message: string;
  /** 是否附带完整群详情（默认 `true`）。 */
  readonly includeDetail?: boolean;
}

/**
 * 构造目标管理变更后的统一返回载荷（按 `includeDetail` 决定是否附带完整群详情，始终附带目标管理视图）。
 * @param params 群 ID、成功标志、回执码与是否附带群详情选项。
 * @returns 完整变更结果。
 */
async function buildMutationResult({
  chatId,
  ok,
  message,
  includeDetail = true,
}: BuildMutationResultParams): Promise<Readonly<MiniAppChatTargetsMutationResult>> {
  const detail: Readonly<MiniAppChatDetail> | null = includeDetail
    ? await getManagedChatDetail(chatId)
    : null;
  const targets: Readonly<MiniAppChatTargetsView> | null = getManagedChatTargets(chatId);
  return {
    ok,
    message,
    targets,
    detail,
  };
}

/**
 * 群未 `/init`（或在等待期间被关闭）时的变更结果，不附视图。
 * @returns 不附视图的 `CHAT_NOT_FOUND` 结果。
 */
function chatNotFound(): Readonly<MiniAppChatTargetsMutationResult> {
  return { ok: false, message: "CHAT_NOT_FOUND", targets: null, detail: null };
}

/**
 * 在指定已 `/init` 群内执行问答对、追着删目标或追着翻目标的新增/修改/删除操作。
 * @param chatId 目标群 ID。
 * @param request 变更动作及对应字段。
 * @param options 可选行为选项（例如 picker 批量导入可设 `includeDetail: false` 跳过 24h 入群日志查询）。
 * @returns 变更执行结果（含 `targets` 与按需附带的 `detail` 快照）。
 */
export async function mutateManagedChatTargets(
  chatId: number,
  request: Readonly<MiniAppChatTargetsMutationRequest>,
  options?: Readonly<MutateManagedChatTargetsOptions>
): Promise<Readonly<MiniAppChatTargetsMutationResult>> {
  const state: ChatState | undefined = initializedChatState(chatId);
  if (state === undefined) return chatNotFound();
  const includeDetail: boolean = options?.includeDetail !== false;
  let outcome: Readonly<ChatTargetMutationOutcome>;
  switch (request.action) {
    case "setQa":
      outcome = setQaPair(chatId, request);
      break;
    case "removeQa":
      outcome = removeQaPair(chatId, request);
      break;
    case "addDeleteTarget":
      outcome = await addDeleteMessageTarget(chatId, request);
      break;
    case "removeDeleteTarget":
      outcome = await removeDeleteMessageTarget(chatId, state, request);
      break;
    case "addTranslateTarget":
      outcome = await addTranslateTarget(chatId, state, request);
      break;
    case "removeTranslateTarget":
      outcome = await removeTranslateTarget(chatId, state, request);
      break;
  }
  if (outcome.kind === "chatNotFound") {
    return chatNotFound();
  }
  return buildMutationResult({
    chatId,
    ok: outcome.ok,
    message: outcome.message,
    includeDetail,
  });
}
