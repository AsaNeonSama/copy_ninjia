/**
 * OpenAI 协议（Responses、Chat Completions、Decisions）的响应用量适配器与缓存细分字段解析辅助。
 */

import { isPlainRecord } from "../../libs/record";
import { reportAiCacheUsage, reportAiSearchUsage, warnAiUsageUnavailable } from "./core";
import type { AiCacheCapability } from "../../types/aiCache";
import type OpenAI from "openai";

/**
 * 判定 OpenAI 兼容响应的 `*_tokens_details` 是否为缺省、`null` 或非数组对象。
 * @param value 待校验的细分详情字段值。
 * @returns 为 `undefined`、`null` 或非数组对象时返回 true，否则返回 false。
 */
export function isNullableTokenDetails(value: unknown): value is Readonly<Record<string, unknown>> | null | undefined {
  return value === undefined || value === null || isPlainRecord(value);
}

/**
 * 提取 OpenAI 响应中的缓存命中 token（优先读取 details.cached_tokens，回退读取顶层 prompt_cache_hit_tokens）。
 * @param usage 已通过 plain record 校验的顶层 usage 对象。
 * @param details 已校验的输入或提示词 token 细分详情对象。
 * @returns 原始缓存命中 token 字段值；未提供时返回 undefined。
 */
function openAiCachedTokens(
  usage: Readonly<Record<string, unknown>> | undefined,
  details: Readonly<Record<string, unknown>> | undefined
): unknown {
  if (usage === undefined) return undefined;
  const cached: unknown = details?.cached_tokens;
  if (cached !== undefined) return cached;
  return usage.prompt_cache_hit_tokens;
}

/**
 * 提取 OpenAI 响应 details 中的缓存写入 token（cache_write_tokens）。
 * @param details 已校验的输入或提示词 token 细分详情对象。
 * @returns 原始缓存写入 token 字段值；未提供时返回 undefined。
 */
function openAiCacheWriteTokens(details: Readonly<Record<string, unknown>> | undefined): unknown {
  return details?.cache_write_tokens;
}

/** reportOpenAiResponsesUsage 的入参。 */
export interface OpenAiResponsesUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** OpenAI Responses 响应中的 usage 对象。 */
  readonly usage: OpenAI.Responses.ResponseUsage | undefined;
  /** 同一响应的实际检索次数。 */
  readonly searchCalls: number;
}

/**
 * 上报 OpenAI Responses 响应用量；`input_tokens_details` 为 `null` 或缺省时按未提供处理并回退读取 `prompt_cache_hit_tokens`，
 * `usage` 或 `input_tokens_details` 非法时记录 `invalid` 告警并保留 `searchCalls` 上报。
 * @param params OpenAI Responses 响应的用量上报参数。
 */
export function reportOpenAiResponsesUsage({ capability, model, usage, searchCalls }: OpenAiResponsesUsageReport): void {
  if (usage !== undefined && !isPlainRecord(usage)) {
    warnAiUsageUnavailable(capability, "openai", "invalid");
    reportAiSearchUsage({ capability, provider: "openai", model, searchCalls });
    return;
  }
  const rawDetails: unknown = usage?.input_tokens_details;
  if (!isNullableTokenDetails(rawDetails)) {
    warnAiUsageUnavailable(capability, "openai", "invalid");
    reportAiSearchUsage({ capability, provider: "openai", model, searchCalls });
    return;
  }
  const details: Readonly<Record<string, unknown>> | undefined = rawDetails ?? undefined;
  reportAiCacheUsage({
    capability,
    provider: "openai",
    model,
    inputTokens: usage?.input_tokens,
    cachedInputTokens: openAiCachedTokens(usage, details),
    cacheWriteInputTokens: openAiCacheWriteTokens(details),
    outputTokens: usage?.output_tokens,
    searchCalls,
  });
}

/** reportOpenAiChatUsage 的入参。 */
export interface OpenAiChatUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** OpenAI Chat Completions 响应中的 usage 对象。 */
  readonly usage: OpenAI.CompletionUsage | undefined;
}

/**
 * 上报 OpenAI Chat Completions 响应用量；`prompt_tokens_details` 为 `null` 或缺省时按未提供处理并回退读取 `prompt_cache_hit_tokens`，
 * `usage` 或 `prompt_tokens_details` 非法时记录 `invalid` 告警并跳过。
 * @param params OpenAI Chat Completions 响应的用量上报参数。
 */
export function reportOpenAiChatUsage({ capability, model, usage }: OpenAiChatUsageReport): void {
  if (usage !== undefined && !isPlainRecord(usage)) {
    warnAiUsageUnavailable(capability, "openai", "invalid");
    return;
  }
  const rawDetails: unknown = usage?.prompt_tokens_details;
  if (!isNullableTokenDetails(rawDetails)) {
    warnAiUsageUnavailable(capability, "openai", "invalid");
    return;
  }
  const details: Readonly<Record<string, unknown>> | undefined = rawDetails ?? undefined;
  reportAiCacheUsage({
    capability,
    provider: "openai",
    model,
    inputTokens: usage?.prompt_tokens,
    cachedInputTokens: openAiCachedTokens(usage, details),
    cacheWriteInputTokens: openAiCacheWriteTokens(details),
    outputTokens: usage?.completion_tokens,
  });
}

/** reportOpenAiDecisionUsage 的入参。 */
export interface OpenAiDecisionUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** OpenAI Decisions 响应中的 usage 对象。 */
  readonly usage: OpenAI.Decisions.Decision.Usage | undefined;
}

/**
 * 上报 OpenAI Decisions 响应用量；Decisions API 省略 `output_tokens` 时按 0 计入，
 * 并提取 `input_tokens_details` 中的 `cached_tokens` 与 `cache_write_tokens`。
 * @param params OpenAI Decisions 响应的用量上报参数。
 */
export function reportOpenAiDecisionUsage({ capability, model, usage }: OpenAiDecisionUsageReport): void {
  if (usage !== undefined && !isPlainRecord(usage)) {
    warnAiUsageUnavailable(capability, "openai", "invalid");
    return;
  }
  const rawDetails: unknown = usage?.input_tokens_details;
  if (rawDetails !== undefined && !isPlainRecord(rawDetails)) {
    warnAiUsageUnavailable(capability, "openai", "invalid");
    return;
  }
  const details: Readonly<Record<string, unknown>> | undefined = rawDetails;
  const rawOutputTokens: unknown = usage?.output_tokens;
  const outputTokens: unknown = usage === undefined
    ? undefined
    : rawOutputTokens === undefined
      ? 0
      : rawOutputTokens;
  reportAiCacheUsage({
    capability,
    provider: "openai",
    model,
    inputTokens: usage?.input_tokens,
    cachedInputTokens: openAiCachedTokens(usage, details),
    cacheWriteInputTokens: openAiCacheWriteTokens(details),
    outputTokens,
  });
}
