/**
 * 模型请求用量的校验与上报门面：统一重导出核心上报与各供应商适配器，
 * 具体实现拆在 `aiCacheUsage/` 叶子中并投递至本线程用量出口（cache/perThread/aiCacheUsage.ts）。
 */

export {
  installAiCacheUsageSink,
  reportAiCacheUsage,
  reportAiCostUsage,
  reportAiSearchUsage,
  warnAiUsageUnavailable,
} from "./aiCacheUsage/core";
export type {
  AiCacheUsageReport,
  AiCostUsageReport,
  AiSearchUsageReport,
} from "./aiCacheUsage/core";
export {
  reportOpenAiChatUsage,
  reportOpenAiDecisionUsage,
  reportOpenAiResponsesUsage,
} from "./aiCacheUsage/openai";
export type {
  OpenAiChatUsageReport,
  OpenAiDecisionUsageReport,
  OpenAiResponsesUsageReport,
} from "./aiCacheUsage/openai";
export { reportXAiUsage } from "./aiCacheUsage/xai";
export type { XAiUsageReport } from "./aiCacheUsage/xai";
export { reportAnthropicUsage } from "./aiCacheUsage/anthropic";
export type { AnthropicUsageReport } from "./aiCacheUsage/anthropic";
export {
  reportGeminiDecisionUsage,
  reportGeminiInteractionUsage,
  reportGeminiUsage,
} from "./aiCacheUsage/gemini";
export type {
  GeminiDecisionUsageReport,
  GeminiInteractionUsageReport,
  GeminiUsageReport,
} from "./aiCacheUsage/gemini";
