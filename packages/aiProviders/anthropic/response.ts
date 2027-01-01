/**
 * Anthropic Messages 响应解析辅助：提取文本、函数调用、检索次数与来源、回退诊断及脱敏收尾详情。
 */

import type Anthropic from "@anthropic-ai/sdk";
import { EMPTY_FUNCTION_CALLS } from "../../consts/aiChat/tools";
import { finishDetailsJson } from "../finishDetails";
import type { AnthropicFallbackDetails } from "../../types/aiChat/anthropic";
import type { AiFunctionCall, AiWebSearchSource } from "../../types/aiChat/provider";

/**
 * 拼接响应中全部 `text` 块的正文。
 * @param message Anthropic Beta Messages 响应对象。
 * @returns 拼接后的完整文本内容；不含文本块时返回空字符串。
 */
export function messageText(message: Anthropic.Beta.BetaMessage): string {
  let text: string = "";
  for (const block of message.content) {
    if (block.type === "text") text += block.text;
  }
  return text;
}

/**
 * 提取响应中的自定义工具调用列表；无调用时返回 `EMPTY_FUNCTION_CALLS`。
 * @param message Anthropic Beta Messages 响应对象。
 * @returns 转换后的中立函数调用只读数组。
 */
export function toolUseCalls(message: Anthropic.Beta.BetaMessage): readonly AiFunctionCall[] {
  const calls: AiFunctionCall[] = [];
  for (const block of message.content) {
    if (block.type === "tool_use") calls.push({ id: block.id, name: block.name, argumentsJson: JSON.stringify(block.input) });
  }
  return calls.length === 0 ? EMPTY_FUNCTION_CALLS : calls;
}

/**
 * 统计响应中已执行的服务端联网检索次数：优先取 `usage.server_tool_use.web_search_requests`，
 * 缺失时统计成功的 `web_search_tool_result` 块数。
 * @param message Anthropic Beta Messages 响应对象。
 * @returns 本次响应计入的服务端联网检索次数。
 */
export function countAnthropicWebSearches(message: Anthropic.Beta.BetaMessage): number {
  const reported: number | undefined = message.usage?.server_tool_use?.web_search_requests;
  if (typeof reported === "number") return reported;
  let calls: number = 0;
  for (const block of message.content) {
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) calls++;
  }
  return calls;
}

/**
 * 提取响应中联网检索工具的错误码；无错误时返回 undefined。
 * @param message Anthropic Beta Messages 响应对象。
 * @returns 首个联网检索错误块的 `error_code`；未发生检索错误时返回 `undefined`。
 */
export function anthropicSearchError(message: Anthropic.Beta.BetaMessage): string | undefined {
  for (const block of message.content) {
    if (block.type === "web_search_tool_result" && !Array.isArray(block.content)) return block.content.error_code;
  }
  return undefined;
}

/**
 * 按出现顺序提取正文引用与检索结果块中的来源链接。
 * @param message Anthropic Beta Messages 响应对象。
 * @returns 汇总的联网检索来源只读列表。
 */
export function anthropicSearchSources(message: Anthropic.Beta.BetaMessage): readonly AiWebSearchSource[] {
  const sources: AiWebSearchSource[] = [];
  for (const block of message.content) {
    if (block.type !== "text") continue;
    for (const citation of block.citations ?? []) {
      if (citation.type === "web_search_result_location") sources.push({ title: citation.title ?? citation.url, url: citation.url });
    }
  }
  for (const block of message.content) {
    if (block.type !== "web_search_tool_result" || !Array.isArray(block.content)) continue;
    for (const result of block.content) sources.push({ title: result.title, url: result.url });
  }
  return sources;
}

/**
 * 提取响应中 `fallback` 块的结构化改道诊断信息；未发生改道时返回 undefined。
 * @param message Anthropic Beta Messages 响应对象。
 * @returns 包含原模型、目标模型、触发原因与回退额度状态的诊断对象；无 `fallback` 块时返回 `undefined`。
 */
export function anthropicFallbackDetails(message: Anthropic.Beta.BetaMessage): AnthropicFallbackDetails | undefined {
  for (const block of message.content) {
    if (block.type !== "fallback") continue;
    return {
      from: block.from.model,
      to: block.to.model,
      trigger: finishDetailsJson(block.trigger) ?? null,
      fallbackCredit: finishDetailsJson(message.usage?.fallback_credit) ?? null,
    };
  }
  return undefined;
}

type AnthropicStopDetailsResumption =
  | Anthropic.Beta.BetaStopDetailsResumption
  | Anthropic.Beta.BetaRefusalStopDetailsResumption;

/**
 * 提取并脱敏 `stop_details.resumption`：当 `resumption` 为包含 `token` 的对象时返回剥离 `token` 的浅拷贝，
 * 保留 `type` 与其他非敏感诊断字段且不修改原对象；其余情况返回 `undefined`。
 * @param details Anthropic 收尾详情对象。
 * @returns 脱敏后的 `resumption` 浅拷贝；无需脱敏时返回 `undefined`。
 */
function redactStopDetailsResumption(
  details: Anthropic.Beta.BetaStopDetails
): Readonly<Record<string, unknown>> | undefined {
  if (!("resumption" in details)) return undefined;
  const resumption: AnthropicStopDetailsResumption | null | undefined = details.resumption;
  if (resumption === null || typeof resumption !== "object" || !("token" in resumption)) return undefined;
  return { ...resumption, token: undefined };
}

/**
 * 剥离 `fallback_credit_token` 与 `resumption.token` 后将 `stop_details` 序列化为 JSON 字符串，
 * 保留 `resumption.type` 及其他非敏感诊断字段，且不修改原响应对象。
 * @param message Anthropic Beta Messages 响应对象。
 * @returns 脱敏后的 `stop_details` JSON 字符串；无详情或序列化为空时返回 `undefined`。
 */
export function anthropicStopDetailsJson(message: Anthropic.Beta.BetaMessage): string | undefined {
  const details: Anthropic.Beta.BetaStopDetails | null | undefined = message.stop_details;
  if (details === null || details === undefined) return undefined;
  const hasCreditToken: boolean = "fallback_credit_token" in details;
  const redactedResumption: Readonly<Record<string, unknown>> | undefined = redactStopDetailsResumption(details);
  if (!hasCreditToken && redactedResumption === undefined) return finishDetailsJson(details);
  return finishDetailsJson({
    ...details,
    ...(hasCreditToken ? { fallback_credit_token: undefined } : undefined),
    ...(redactedResumption !== undefined ? { resumption: redactedResumption } : undefined),
  });
}
