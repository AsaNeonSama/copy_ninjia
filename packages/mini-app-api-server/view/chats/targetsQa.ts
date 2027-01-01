/**
 * Mini App 群问答对（QA）清单读取与增删变更子模块。
 */

import { chatQaEntries } from "../../../cache/main/qa";
import { answerRejectionOf, questionRejectionOf } from "../../../commands/qa/fieldRules";
import {
  ChatQaCapacityError,
  removeChatQa,
  setChatQa,
} from "../../../infra/qaStore";
import type {
  MiniAppChatQaItem,
  MiniAppChatTargetsMutationRequest,
} from "../../../types/miniApp/chats";
import type { QaFieldRejection } from "../../../types/qa";
import type { ChatTargetMutationOutcome } from "./targetInput";

/**
 * 将问答字段校验拒绝原因映射为 Mini App 服务端回执编码。
 * @param rejection `questionRejectionOf` 或 `answerRejectionOf` 返回的拒绝原因。
 * @returns Mini App 问答字段拒绝回执编码。
 */
function qaRejectionMessageOf(rejection: QaFieldRejection): string {
  switch (rejection) {
    case "questionTooLong":
      return "QA_QUESTION_TOO_LONG";
    case "answerTooLong":
      return "QA_ANSWER_TOO_LONG";
    case "questionHasCommand":
      return "QA_COMMAND_IN_QUESTION";
    case "answerHasCommand":
      return "QA_COMMAND_IN_ANSWER";
  }
}

/**
 * 读取指定群当前内存缓存中的问答对列表。
 * @param chatId 目标群 ID。
 * @returns 只读问答对数组。
 */
export function listChatQaItems(chatId: number): readonly MiniAppChatQaItem[] {
  const rawQaMap: ReadonlyMap<string, string> | undefined = chatQaEntries.get(chatId);
  const qaItems: MiniAppChatQaItem[] = [];
  if (rawQaMap !== undefined) {
    for (const [q, a] of rawQaMap) {
      qaItems.push({ q, a });
    }
  }
  return qaItems;
}

/**
 * 新增或替换一条问答对；字段规则与群内 `/qa set` 表单共用。
 * @param chatId 目标群 ID。
 * @param request 变更请求（读取 `q`、`a`）。
 * @returns 轻量变更结果。
 */
export function setQaPair(
  chatId: number,
  request: Readonly<MiniAppChatTargetsMutationRequest>
): Readonly<ChatTargetMutationOutcome> {
  const q: string = (request.q ?? "").trim();
  const a: string = (request.a ?? "").trim();
  if (q.length === 0 || a.length === 0) {
    return { kind: "result", ok: false, message: "QA_EMPTY_FIELDS" };
  }
  const rejection: QaFieldRejection | null =
    questionRejectionOf(q) ?? answerRejectionOf(a);
  if (rejection !== null) {
    return { kind: "result", ok: false, message: qaRejectionMessageOf(rejection) };
  }
  try {
    const outcome: "created" | "replaced" = setChatQa(chatId, q, a);
    return {
      kind: "result",
      ok: true,
      message: outcome === "replaced" ? "QA_UPDATED" : "QA_ADDED",
    };
  } catch (error: unknown) {
    if (error instanceof ChatQaCapacityError) {
      return { kind: "result", ok: false, message: "QA_LIMIT_REACHED" };
    }
    return { kind: "result", ok: false, message: "QA_STORAGE_FAILED" };
  }
}

/**
 * 删除一条问答对。
 * @param chatId 目标群 ID。
 * @param request 变更请求（读取 `q`）。
 * @returns 轻量变更结果。
 */
export function removeQaPair(
  chatId: number,
  request: Readonly<MiniAppChatTargetsMutationRequest>
): Readonly<ChatTargetMutationOutcome> {
  const q: string = (request.q ?? "").trim();
  if (q.length === 0) {
    return { kind: "result", ok: false, message: "QA_EMPTY_FIELDS" };
  }
  try {
    const removed: boolean = removeChatQa(chatId, q);
    return {
      kind: "result",
      ok: true,
      message: removed ? "QA_REMOVED" : "QA_NOT_FOUND",
    };
  } catch (_error: unknown) {
    return { kind: "result", ok: false, message: "QA_STORAGE_FAILED" };
  }
}
