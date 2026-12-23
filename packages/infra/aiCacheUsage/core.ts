/**
 * AI 用量上报核心：token 计数字段校验、告警去重以及向本线程用量出口（cache/perThread/aiCacheUsage.ts）投递。
 */

import { aiCacheUsageSink, aiUsageWarningKeys } from "../../cache/perThread/aiCacheUsage";
import { isNonNegativeSafeInteger } from "../../libs/inputValidation";
import { logger } from "../logger";
import type { AiCacheCapability, AiCacheUsage, AiUsageUnavailableReason, AiUsageWarningKey } from "../../types/aiCache";
import type { AgentProvider } from "../../types/config";

/** reportAiCacheUsage 的入参；token 数按供应商原样传入，由本函数校验。 */
export interface AiCacheUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 供应商标识。 */
  readonly provider: AgentProvider;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** 供应商返回的总输入 token 数。 */
  readonly inputTokens: unknown;
  /** 命中缓存的输入 token；undefined 表示供应商未提供缓存用量。 */
  readonly cachedInputTokens: unknown;
  /** 写入缓存的输入 token；缺省或 undefined 表示供应商未提供缓存写入用量。 */
  readonly cacheWriteInputTokens?: unknown;
  /** 供应商返回的总输出 token 数。 */
  readonly outputTokens: unknown;
  /** 同一响应的实际检索次数；缺省表示无检索。 */
  readonly searchCalls?: number;
}

/**
 * 判定值是否为合法的非负安全整数 token 计数。
 * @param value 待校验的候选值。
 * @returns 为非负安全整数时返回 true，否则返回 false。
 */
export function isTokenCount(value: unknown): value is number {
  return isNonNegativeSafeInteger(value);
}

/**
 * 安装或卸载本线程的用量上报出口并重置告警去重集合。
 * @param sink 接收已校验用量记录的回调；传入 null 时卸载当前出口。
 */
export function installAiCacheUsageSink(sink: ((usage: AiCacheUsage) => void) | null): void {
  aiCacheUsageSink.current = sink;
  aiUsageWarningKeys.clear();
}

/**
 * 按能力、供应商与原因去重记录一次用量不可用告警。
 * @param capability 调用所属的 AI 能力域。
 * @param provider 供应商标识。
 * @param reason 用量不可用的分类原因。
 */
export function warnAiUsageUnavailable(
  capability: AiCacheCapability,
  provider: AgentProvider,
  reason: AiUsageUnavailableReason
): void {
  const key: AiUsageWarningKey = `${capability}/${provider}/${reason}`;
  if (aiUsageWarningKeys.has(key)) return;
  aiUsageWarningKeys.add(key);
  logger.warn("AI token usage unavailable.", { capability, provider, reason });
}

/**
 * 将已校验的用量记录投递给本线程出口；出口缺失或抛错时记录对应告警。
 * @param usage 已通过校验的用量事件。
 */
function deliverAiUsage(usage: AiCacheUsage): void {
  const sink: ((usage: AiCacheUsage) => void) | null = aiCacheUsageSink.current;
  if (sink === null) {
    warnAiUsageUnavailable(usage.capability, usage.provider, "sink");
    return;
  }
  try {
    sink(usage);
  } catch (error: unknown) {
    void error;
    warnAiUsageUnavailable(usage.capability, usage.provider, "transport");
  }
}

/**
 * 校验并上报单次请求的 token 与检索用量。
 * @param params 待校验的原始 token 与检索用量字段。
 */
export function reportAiCacheUsage({
  capability,
  provider,
  model,
  inputTokens,
  cachedInputTokens,
  cacheWriteInputTokens,
  outputTokens,
  searchCalls = 0,
}: AiCacheUsageReport): void {
  if (!isTokenCount(searchCalls)) warnAiUsageUnavailable(capability, provider, "invalid");
  const searches: number | undefined = isTokenCount(searchCalls) && searchCalls > 0 ? searchCalls : undefined;
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens)) {
    warnAiUsageUnavailable(capability, provider,
      inputTokens === undefined || outputTokens === undefined ? "missing" : "invalid");
    if (searches !== undefined) reportAiSearchUsage({ capability, provider, model, searchCalls: searches });
    return;
  }
  let cached: number | null = null;
  if (cachedInputTokens !== undefined) {
    if (!isTokenCount(cachedInputTokens) || cachedInputTokens > inputTokens) {
      warnAiUsageUnavailable(capability, provider, "invalid");
      if (searches !== undefined) reportAiSearchUsage({ capability, provider, model, searchCalls: searches });
      return;
    }
    cached = cachedInputTokens;
  }
  if (cacheWriteInputTokens !== undefined &&
    (!isTokenCount(cacheWriteInputTokens) || cacheWriteInputTokens > inputTokens - (cached ?? 0))) {
    warnAiUsageUnavailable(capability, provider, "invalid");
    if (searches !== undefined) reportAiSearchUsage({ capability, provider, model, searchCalls: searches });
    return;
  }
  deliverAiUsage({
    kind: "tokens",
    timestamp: Date.now(),
    capability,
    provider,
    model,
    inputTokens,
    cachedInputTokens: cached,
    cacheWriteInputTokens,
    outputTokens,
    searchCalls: searches,
  });
}

/** reportAiCostUsage 的入参。 */
export interface AiCostUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 供应商标识。 */
  readonly provider: AgentProvider;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** 本次请求的费用（单位为 USD tick）。 */
  readonly costInUsdTicks: unknown;
}

/**
 * 校验并上报单次按费用计量的请求。
 * @param params 待校验的按费用计量上报参数。
 */
export function reportAiCostUsage({ capability, provider, model, costInUsdTicks }: AiCostUsageReport): void {
  if (!isTokenCount(costInUsdTicks)) {
    warnAiUsageUnavailable(capability, provider, costInUsdTicks === undefined ? "missing" : "invalid");
    return;
  }
  deliverAiUsage({
    kind: "cost",
    timestamp: Date.now(),
    capability,
    provider,
    model,
    costInUsdTicks,
  });
}

/** reportAiSearchUsage 的入参。 */
export interface AiSearchUsageReport {
  /** 调用所属的 AI 能力域。 */
  readonly capability: AiCacheCapability;
  /** 供应商标识。 */
  readonly provider: AgentProvider;
  /** 本次请求实际使用的模型名。 */
  readonly model: string;
  /** 本次请求实际执行的联网检索次数。 */
  readonly searchCalls: number;
}

/**
 * 无有效 token 时单独校验并上报检索次数；零次忽略。
 * @param params 待校验的联网检索次数上报参数。
 */
export function reportAiSearchUsage({ capability, provider, model, searchCalls }: AiSearchUsageReport): void {
  if (!isTokenCount(searchCalls)) {
    warnAiUsageUnavailable(capability, provider, "invalid");
    return;
  }
  if (searchCalls === 0) return;
  deliverAiUsage({
    kind: "search",
    timestamp: Date.now(),
    capability,
    provider,
    model,
    searchCalls,
  });
}
