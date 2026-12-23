/**
 * 文本生成结果的失败归因与正文收尾判定。
 */

import type { AiTextResult } from "../../../../types/aiChat/provider";

/** 各实现包共用的请求失败归因档位。 */
export type AiRequestFailureKind =
  | "request"
  | "rejected"
  | "response"
  | "refused"
  | "unsupported"
  | "misconfigured";

/**
 * 将单次请求失败映射为 AiTextResult：
 * `response` 允许重采样；`refused` 标记拒答且不重采样；非媒体能力或 `rejected`（客户端参数错误）直接返回无 `mediaFailure` 的不可重试失败；
 * 媒体能力下将 `unsupported`、`misconfigured` 与 `request`（瞬时端点故障）映射为对应的 `mediaFailure`。
 * @param failureKind 供应商请求失败归因档位。
 * @param capability 发起请求的模型能力分类。
 * @returns 带有重试与媒体故障标记的 AI 文本失败结果。
 */
export function classifyAiTextFailure(
  failureKind: AiRequestFailureKind,
  capability: "summary" | "media" | "text"
): AiTextResult {
  if (failureKind === "response") return { ok: false, retryable: true };
  if (failureKind === "refused") return { ok: false, retryable: false, refused: true };
  if (capability !== "media" || failureKind === "rejected") return { ok: false, retryable: false };
  if (failureKind === "unsupported") return { ok: false, retryable: false, mediaFailure: "unsupported" };
  if (failureKind === "misconfigured") return { ok: false, retryable: false, mediaFailure: "misconfigured" };
  return { ok: false, retryable: false, mediaFailure: "transient" };
}

/**
 * 将清洗后的文本收敛为 AiTextResult：非空为成功，空串视为可重采样失败。
 * @param normalizedText 经过规范化清洗后的输出文本。
 * @returns 非空时返回成功结果，空字符串时返回可重采样失败结果。
 */
export function finalizeAiTextResult(normalizedText: string): AiTextResult {
  return normalizedText.length > 0
    ? { ok: true, text: normalizedText }
    : { ok: false, retryable: true };
}

/** 各供应商文本请求结果收敛入口 `settleAiProviderTextResult` 的统一参数。 */
export interface SettleAiProviderTextResultOptions<
  Result extends { readonly ok: true } | { readonly ok: false; readonly failureKind: AiRequestFailureKind }
> {
  /** 供应商原始传输结果。 */
  readonly result: Result;
  /** 本次请求对应的能力分类。 */
  readonly capability: "summary" | "media" | "text";
  /** 从成功响应中提取原始文本的函数。 */
  readonly extractText: (result: Extract<Result, { readonly ok: true }>) => string;
  /** 对提取文本做清洗规范化的函数。 */
  readonly normalize: (text: string) => string;
  /** 可选外部取消信号。 */
  readonly signal?: AbortSignal;
}

/**
 * 统一将各 AI 供应商的原始文本/JSON/视觉请求结果收敛为 `AiTextResult`（处理取消、失败归因与文本规范化）。
 * @param options 供应商原始结果、能力分类、文本提取函数、规范化函数与取消信号。
 * @returns 统一的 `AiTextResult`。
 */
export function settleAiProviderTextResult<
  Result extends { readonly ok: true } | { readonly ok: false; readonly failureKind: AiRequestFailureKind }
>({
  result,
  capability,
  extractText,
  normalize,
  signal,
}: SettleAiProviderTextResultOptions<Result>): AiTextResult {
  if (signal?.aborted === true) return { ok: false, retryable: false };
  if (!result.ok) return classifyAiTextFailure(result.failureKind, capability);
  return finalizeAiTextResult(
    normalize(extractText(result as Extract<Result, { readonly ok: true }>))
  );
}
