/**
 * 群问答查询工具（`group_qa_query` 与 `group_qa_answer`）：就地懒解析 trigger 消息随附的
 * 本群问答 JSON（单轮内至多解析一次），不计入可见动作预算。
 */

import { GROUP_QA_ANSWER_TOOL, GROUP_QA_QUERY_TOOL } from "../../../../../consts/tools";
import { TOOL_STATUS_POINTER } from "../../../../../consts/aiChat/prompts/tools";
import { toolError } from "../../utils/toolResult";
import type { AiToolDefinition } from "../../../../../types/aiChat/provider";

/** 模型给 group_qa_answer 的入参形态。 */
interface GroupQaAnswerArguments {
  readonly question?: unknown;
}

/** 单轮回复共用的群问答工具执行器（懒解析并缓存一次 `chatQaJson`）。 */
export interface GroupQaToolsetExecutors {
  /** 执行 `group_qa_query` 列出问题清单。 */
  readonly query: () => string;
  /** 执行 `group_qa_answer` 按问题原文取回答案。 */
  readonly answer: (argumentsJson: string) => string;
}

/** 静态只读的 `group_qa_query` 与 `group_qa_answer` 工具声明列表。 */
export const GROUP_QA_TOOL_DEFINITIONS: readonly Readonly<AiToolDefinition>[] = [
  {
    name: GROUP_QA_QUERY_TOOL,
    description:
      "列出本群已登记的问答问题清单。当前这句话像是在问其中某一条时，先用这个工具" +
      "看清单，再判断语义是否足够接近；接近才调 group_qa_answer 取答案。" +
      `本群有没有登记问答，见 ${TOOL_STATUS_POINTER}；显示没有登记时不要调用。`,
    parametersJsonSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: GROUP_QA_ANSWER_TOOL,
    description:
      "按问题原文取回本群登记的答案。question 必须是 group_qa_query 列出的原文之一，" +
      "不能改写。拿到答案后照着它的意思回答，不要编造清单之外的内容。",
    parametersJsonSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "group_qa_query 列出的问题原文，逐字照抄。",
        },
      },
      required: ["question"],
    },
  },
];

/**
 * 解析 trigger 随附的问答对数组 JSON；缺省时返回空数组，形态不符时抛错。
 * @param chatQaJson 触发消息随附的本群问答对数组 JSON 字符串。
 * @returns 解析后的 `[question, answer]` 二元组只读列表。
 */
export function parseChatQaJson(chatQaJson: string | undefined): readonly (readonly [string, string])[] {
  if (chatQaJson === undefined) return [];
  const parsed: unknown = JSON.parse(chatQaJson);
  if (!Array.isArray(parsed)) throw new TypeError("chatQaJson must be an array of [question, answer] pairs.");
  const pairs: (readonly [string, string])[] = [];
  for (const pair of parsed as readonly unknown[]) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
      throw new TypeError("chatQaJson must be an array of [question, answer] pairs.");
    }
    pairs.push([pair[0], pair[1]]);
  }
  return pairs;
}

/**
 * 基于已解析的问答对列表生成问题清单 JSON。
 * @param pairs 已解析的问答对只读列表。
 * @returns 包含 `questions` 数组的 JSON 字符串。
 */
function formatGroupQaQueryResult(pairs: readonly (readonly [string, string])[]): string {
  const questions: string[] = [];
  for (const [question] of pairs) questions.push(question);
  return JSON.stringify({ questions });
}

/**
 * 基于已解析的问答对列表按问题原文精确匹配答案。
 * @param pairs 已解析的问答对只读列表。
 * @param argumentsJson 模型传入的工具参数 JSON 字符串。
 * @returns 包含匹配状态、问题原文与答案（命中时）的 JSON 字符串，或工具错误 JSON。
 */
function resolveGroupQaAnswerResult(
  pairs: readonly (readonly [string, string])[],
  argumentsJson: string
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return toolError("group_qa_answer arguments must be valid JSON");
  }
  const question: unknown = (parsed as GroupQaAnswerArguments | null)?.question;
  if (typeof question !== "string" || question.length === 0) {
    return toolError("group_qa_answer requires a non-empty question string");
  }
  let answer: string | undefined;
  for (const [registered, registeredAnswer] of pairs) {
    if (registered === question) {
      answer = registeredAnswer;
      break;
    }
  }
  if (answer === undefined) {
    return JSON.stringify({ found: false, question });
  }
  return JSON.stringify({ found: true, question, answer });
}

/**
 * 为单轮工具集构造带懒解析缓存的群问答执行器：同轮同时调用 `group_qa_query` 与 `group_qa_answer` 时仅解析一次 `chatQaJson`。
 * @param chatQaJson 触发消息随附的本群问答对数组 JSON 字符串。
 * @returns 共享懒解析缓存的群问答执行器对象。
 */
export function createGroupQaExecutors(chatQaJson: string | undefined): GroupQaToolsetExecutors {
  let cachedPairs: readonly (readonly [string, string])[] | undefined;
  const loadPairs = (): readonly (readonly [string, string])[] => {
    cachedPairs ??= parseChatQaJson(chatQaJson);
    return cachedPairs;
  };
  return {
    query: (): string => formatGroupQaQueryResult(loadPairs()),
    answer: (argumentsJson: string): string => resolveGroupQaAnswerResult(loadPairs(), argumentsJson),
  };
}

/**
 * 列出已登记的问题清单（不含答案）。
 * @param chatQaJson 触发消息随附的本群问答对数组 JSON 字符串。
 * @returns 包含 `questions` 数组的 JSON 字符串。
 */
export function executeGroupQaQuery(chatQaJson: string | undefined): string {
  return formatGroupQaQueryResult(parseChatQaJson(chatQaJson));
}

/**
 * 按问题原文精确匹配并返回登记的答案。
 * @param chatQaJson 触发消息随附的本群问答对数组 JSON 字符串。
 * @param argumentsJson 模型传入的工具参数 JSON 字符串。
 * @returns 包含匹配状态、问题原文与答案（命中时）的 JSON 字符串，或工具错误 JSON。
 */
export function executeGroupQaAnswer(
  chatQaJson: string | undefined,
  argumentsJson: string
): string {
  return resolveGroupQaAnswerResult(parseChatQaJson(chatQaJson), argumentsJson);
}
