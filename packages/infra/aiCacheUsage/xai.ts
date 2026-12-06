/**
 * xAI 协议（token 计数或 USD tick 费用计量）的响应用量适配器。
 */

import { isPlainRecord } from "../../libs/record";
import { reportAiCacheUsage, reportAiCostUsage, warnAiUsageUnavailable } from "./core";
import { isNullableTokenDetails } from "./openai";
import type { AiCacheCapability } from "../../types/aiCache";

/** reportXAiUsage 的入参。 */
export interface XAiUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** xAI 响应携带的原始 usage 字段。 */
  readonly usage: unknown;
}

/**
 * 上报 xAI 响应的用量：优先按 input_tokens/output_tokens 计入 token，两者均缺省时按 cost_in_usd_ticks 计入费用；
 * `input_tokens_details` 为 `null` 或缺省时按未提供处理，其他非对象结构按 `invalid` 拒绝。
 * @param params xAI 响应的用量上报参数。
 */
export function reportXAiUsage({ capability, model, usage }: XAiUsageReport): void {
  if (usage !== undefined && !isPlainRecord(usage)) {
    warnAiUsageUnavailable(capability, "openai", "invalid");
    return;
  }
  const inputTokens: unknown = usage?.input_tokens ?? undefined;
  const outputTokens: unknown = usage?.output_tokens ?? undefined;
  if (inputTokens !== undefined || outputTokens !== undefined) {
    const rawDetails: unknown = usage?.input_tokens_details;
    if (!isNullableTokenDetails(rawDetails)) {
      warnAiUsageUnavailable(capability, "openai", "invalid");
      return;
    }
    reportAiCacheUsage({
      capability,
      provider: "openai",
      model,
      inputTokens,
      cachedInputTokens: rawDetails?.cached_tokens,
      outputTokens,
    });
    return;
  }
  reportAiCostUsage({ capability, provider: "openai", model, costInUsdTicks: usage?.cost_in_usd_ticks });
}
