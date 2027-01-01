/**
 * Google Gemini 协议（generateContent、Interactions、Decisions）的响应用量适配器。
 */

import { isNonNegativeSafeInteger } from "../../libs/inputValidation";
import { isPlainRecord } from "../../libs/record";
import { reportAiCacheUsage, reportAiSearchUsage, warnAiUsageUnavailable } from "./core";
import type { AiCacheCapability } from "../../types/aiCache";
import type { GenerateContentResponseUsageMetadata, Interactions } from "@google/genai";

/**
 * 校验并累加 Gemini 提示词与工具入参 token；任一值非法时返回 NaN，否则 promptTokenCount 缺省时返回 undefined。
 * @param prompt 提示词 token 数（含缓存命中部分）。
 * @param toolUse 工具执行结果回灌给模型的输入 token 数。
 * @returns 累加后的输入 token 总数；prompt 未提供且 toolUse 合法时返回 undefined，任一值非法时返回 NaN。
 */
function geminiInputTokens(prompt: unknown, toolUse: unknown): number | undefined {
  if (toolUse !== undefined && !isNonNegativeSafeInteger(toolUse)) return Number.NaN;
  if (prompt === undefined) return undefined;
  if (!isNonNegativeSafeInteger(prompt)) return Number.NaN;
  return prompt + (toolUse ?? 0);
}

/**
 * 校验并累加正文与思考 token；两者均缺省时返回 undefined，任一非法时返回 NaN。
 * @param output 候选正文输出 token 数。
 * @param thoughts 思考过程 token 数。
 * @returns 累加后的输出 token 总数；均未提供时返回 undefined，任一值非法时返回 NaN。
 */
function geminiOutputTokens(output: unknown, thoughts: unknown): number | undefined {
  if (output === undefined && thoughts === undefined) return undefined;
  if (output !== undefined && !isNonNegativeSafeInteger(output)) return Number.NaN;
  if (thoughts !== undefined && !isNonNegativeSafeInteger(thoughts)) return Number.NaN;
  return (output ?? 0) + (thoughts ?? 0);
}

/** reportGeminiUsage 的入参。 */
export interface GeminiUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** Gemini generateContent 响应中的 usageMetadata 对象。 */
  readonly usage: GenerateContentResponseUsageMetadata | undefined;
  /** 同一响应的实际检索次数；缺省表示无检索。 */
  readonly searchCalls?: number;
}

/**
 * 上报 Gemini generateContent 响应用量（输入合并 promptTokenCount 与 toolUsePromptTokenCount，未返回 cachedContentTokenCount 时按零命中计入）。
 * @param params Gemini generateContent 响应的用量上报参数。
 */
export function reportGeminiUsage({ capability, model, usage, searchCalls = 0 }: GeminiUsageReport): void {
  if (usage === undefined) {
    warnAiUsageUnavailable(capability, "google", "missing");
    reportAiSearchUsage({ capability, provider: "google", model, searchCalls });
    return;
  }
  if (!isPlainRecord(usage) || usage.cachedContentTokenCount === null) {
    warnAiUsageUnavailable(capability, "google", "invalid");
    reportAiSearchUsage({ capability, provider: "google", model, searchCalls });
    return;
  }
  reportAiCacheUsage({
    capability,
    provider: "google",
    model,
    inputTokens: geminiInputTokens(usage.promptTokenCount, usage.toolUsePromptTokenCount),
    cachedInputTokens: usage.cachedContentTokenCount ?? 0,
    outputTokens: geminiOutputTokens(usage.candidatesTokenCount, usage.thoughtsTokenCount),
    searchCalls,
  });
}

/** reportGeminiInteractionUsage 的入参。 */
export interface GeminiInteractionUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** Gemini Interactions 响应中的 usage 对象。 */
  readonly usage: Interactions.Usage | undefined;
}

/**
 * 上报 Gemini Interactions 响应用量。
 * @param params Gemini Interactions 响应的用量上报参数。
 */
export function reportGeminiInteractionUsage({ capability, model, usage }: GeminiInteractionUsageReport): void {
  if (usage !== undefined && !isPlainRecord(usage)) {
    warnAiUsageUnavailable(capability, "google", "invalid");
    return;
  }
  reportAiCacheUsage({
    capability,
    provider: "google",
    model,
    inputTokens: usage?.total_input_tokens,
    cachedInputTokens: usage?.total_cached_tokens,
    outputTokens: geminiOutputTokens(usage?.total_output_tokens, usage?.total_thought_tokens),
  });
}

/** reportGeminiDecisionUsage 的入参。 */
export interface GeminiDecisionUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** Gemini Decisions 响应中的 usage 对象。 */
  readonly usage: Interactions.Usage | undefined;
}

/**
 * 上报 Gemini Decisions 响应用量；Decisions API 不生成文本输出，响应省略 `total_output_tokens` 与 `total_thought_tokens` 时输出按 0 计入，未提供缓存命中数时保持未知。
 * @param params Gemini Decisions 响应的用量上报参数。
 */
export function reportGeminiDecisionUsage({ capability, model, usage }: GeminiDecisionUsageReport): void {
  if (usage !== undefined && !isPlainRecord(usage)) {
    warnAiUsageUnavailable(capability, "google", "invalid");
    return;
  }
  const outputTokens: number | undefined = usage === undefined
    ? undefined
    : usage.total_output_tokens === undefined && usage.total_thought_tokens === undefined
      ? 0
      : geminiOutputTokens(usage.total_output_tokens, usage.total_thought_tokens);
  reportAiCacheUsage({
    capability,
    provider: "google",
    model,
    inputTokens: usage?.total_input_tokens,
    cachedInputTokens: usage?.total_cached_tokens,
    outputTokens,
  });
}
