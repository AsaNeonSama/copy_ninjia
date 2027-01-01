/**
 * Anthropic Messages 协议的响应用量适配器。
 */

import { isNonNegativeSafeInteger } from "../../libs/inputValidation";
import { isPlainRecord } from "../../libs/record";
import { reportAiCacheUsage, reportAiSearchUsage, warnAiUsageUnavailable } from "./core";
import type { AiCacheCapability } from "../../types/aiCache";
import type Anthropic from "@anthropic-ai/sdk";

/** reportAnthropicUsage 的入参。 */
export interface AnthropicUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** Anthropic Messages 响应中的 usage 对象。 */
  readonly usage: Anthropic.Beta.BetaUsage | undefined;
  /** 同一响应的实际检索次数；缺省表示无检索。 */
  readonly searchCalls?: number;
}

/**
 * 上报 Anthropic Messages 响应用量，将 input_tokens、cache_creation_input_tokens 与 cache_read_input_tokens 折算为总输入与缓存分量。
 * @param params Anthropic Messages 响应的用量上报参数。
 */
export function reportAnthropicUsage({ capability, model, usage, searchCalls = 0 }: AnthropicUsageReport): void {
  if (usage !== undefined && !isPlainRecord(usage)) {
    warnAiUsageUnavailable(capability, "anthropic", "invalid");
    reportAiSearchUsage({ capability, provider: "anthropic", model, searchCalls });
    return;
  }
  const input: number | undefined = usage?.input_tokens;
  const creation: number | null | undefined = usage?.cache_creation_input_tokens;
  const read: number | null | undefined = usage?.cache_read_input_tokens;
  if ((input !== undefined && !isNonNegativeSafeInteger(input)) ||
    (creation !== undefined && creation !== null && !isNonNegativeSafeInteger(creation)) ||
    (read !== undefined && read !== null && !isNonNegativeSafeInteger(read))) {
    warnAiUsageUnavailable(capability, "anthropic", "invalid");
    reportAiSearchUsage({ capability, provider: "anthropic", model, searchCalls });
    return;
  }
  reportAiCacheUsage({
    capability,
    provider: "anthropic",
    model,
    inputTokens: typeof input === "number" ? input + (creation ?? 0) + (read ?? 0) : input,
    cachedInputTokens: read ?? undefined,
    cacheWriteInputTokens: creation ?? undefined,
    outputTokens: usage?.output_tokens,
    searchCalls,
  });
}
