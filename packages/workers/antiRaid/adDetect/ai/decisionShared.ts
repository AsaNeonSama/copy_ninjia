/**
 * Google 与 OpenAI Decisions API 广告检测传输共用的纯解析、判定路由与理由格式化辅助函数（不接触缓存与 SDK）。
 */

import { AD_DETECT_REASON_MAX_CHARS } from "../../../../consts/antiRaid/adDetect/limits";
import { collectValidStickerPackNames } from "../../../../libs/stickerPackNames";
import { sanitizeInline, truncateInline } from "../../../../libs/text";
import type { AdDetectAgentConfig } from "../../../../types/config";

/**
 * 将模型返回的广告包归因列表与本轮候选集合求交集，并按 `STICKER_PACK_NAME_PATTERN` 校验后去重。
 * @param packs 模型返回的原始包名列表。
 * @param candidates 本轮允许归因的候选包名列表。
 * @returns 命中候选集合且去重后的非空包名列表；无有效条目时返回 `undefined`。
 */
export function filterAllowedAdDetectPackNames(
  packs: readonly string[] | undefined,
  candidates: readonly string[]
): readonly string[] | undefined {
  if (packs === undefined || packs.length === 0 || candidates.length === 0) return undefined;
  const matched: string[] = collectValidStickerPackNames(packs, {
    allowed: new Set<string>(candidates),
  });
  return matched.length > 0 ? matched : undefined;
}

/**
 * 判断当前 `ad_detect` 配置是否启用了 Decisions API（`google` 或 `openai` 且 `useDecision: true`）。
 * @param config 当前生效的广告检测能力配置；未配置时为 `null`。
 * @returns 启用 Decisions API 时返回 `true`。
 */
export function isAdDetectDecisionEnabled(
  config: AdDetectAgentConfig | null
): config is Extract<AdDetectAgentConfig, { readonly useDecision: boolean }> {
  return (
    config !== null &&
    (config.provider === "google" || config.provider === "openai") &&
    config.useDecision
  );
}

/**
 * 过滤并按首次出现顺序去重字符串列表（仅保留去空白后非空的字符串）。
 * 供 Google / OpenAI Decisions 候选包规范化与 `workers/antiRaid/adDetect/classifier.ts` 判定响应解析共用。
 * @param value 待解析的原始字段值或候选列表。
 * @returns 非空且去重后的字符串数组；不存在有效条目时返回 undefined。
 */
export function parseAdDetectPackNameList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen: Set<string> = new Set<string>();
  const packs: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed: string = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    packs.push(trimmed);
  }
  return packs.length > 0 ? packs : undefined;
}

/**
 * 校验 Decisions API 返回的单个概率值是否落在 `[0, 1]` 闭区间内且为有限数字。
 * @param score 待校验的原始概率字段值。
 * @returns 校验通过的有限概率值；类型或范围非法时返回 null。
 */
export function validDecisionProbability(score: unknown): number | null {
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
    return null;
  }
  return score === 0 ? 0 : score;
}

/**
 * 按统一口径格式化 Decisions API 的单行有界判定理由；
 * 模型省略类别或清洗后为空时，按广告结论回退为 `"ad"` / `"not_ad"`。
 * @param adProbability 已通过范围校验的整体广告概率。
 * @param rawCategory 模型返回的原始类别标签；缺省或非法时传 `undefined`。
 * @param isAd 整体广告判定是否达到阈值。
 * @returns 截断至 `AD_DETECT_REASON_MAX_CHARS` 的单行判定理由。
 */
export function formatDecisionReason(
  adProbability: number,
  rawCategory: string | undefined,
  isAd: boolean
): string {
  const cleanedCategory: string = rawCategory !== undefined ? sanitizeInline(rawCategory) : "";
  const category: string = cleanedCategory.length > 0 ? cleanedCategory : (isAd ? "ad" : "not_ad");
  return truncateInline(
    `decision(${adProbability.toFixed(2)}): ${category}`,
    AD_DETECT_REASON_MAX_CHARS
  );
}
