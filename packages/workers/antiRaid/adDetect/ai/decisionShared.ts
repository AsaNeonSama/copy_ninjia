/**
 * Google 与 OpenAI Decisions API 广告检测传输共用的纯解析、判定路由与理由格式化辅助函数（不接触缓存与 SDK）。
 */

import {
  AD_DETECT_DECISION_AD_THRESHOLD,
  AD_DETECT_DECISION_PACK_THRESHOLD,
  AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_KEY_PREFIX,
  AD_DETECT_REASON_MAX_CHARS,
} from "../../../../consts/antiRaid/adDetect/limits";
import { collectValidStickerPackNames } from "../../../../libs/stickerPackNames";
import { sanitizeInline, truncateInline } from "../../../../libs/text";
import type { AdVerdict } from "../../../../types/antiRaid/adDetect";
import type { AdDetectAgentConfig } from "../../../../types/config";

/** 从 Decisions API 响应组装 `AdVerdict` 的共用参数（Google 与 OpenAI 传输共用）。 */
export interface BuildDecisionVerdictParams {
  /** 已通过范围校验的整体广告概率。 */
  readonly adProbability: number;
  /** 模型返回的原始类别标签；缺省、拒答或类型不符时传 `undefined`。 */
  readonly rawCategory: string | undefined;
  /** 去重后的候选贴纸包列表。 */
  readonly stickerPacks: readonly string[];
  /** 去重后的候选自定义表情包列表。 */
  readonly emojiPacks: readonly string[];
  /** 按问题名（`sticker_pack_<index>` 或 `emoji_pack_<index>`）读取单包合法概率；不可信或拒答时返回 `null`。 */
  readonly readPackProbability: (questionName: string) => number | null;
}

/**
 * 为给定的静态规则与示例前缀生成稳定的 OpenAI Decisions API `prompt_cache_key`
 * （固定 61 字符，满足协议 64 字符上限）。
 *
 * @param instructions 放入 `developer` 消息的静态广告判定规则与示例文本。
 * @returns 带固定命名空间前缀的 `prompt_cache_key`。
 */
export function openAiDecisionPromptCacheKey(instructions: string): string {
  const digest: string = Bun.SHA256.hash(instructions, "base64url");
  return `${AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_KEY_PREFIX}:${digest}`;
}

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

/**
 * 从 Decisions API 的 `category` 回答中提取合法字符串选项；缺省、拒答或非字符串时返回 `undefined`。
 *
 * @param answer 响应中 `category` 对应的回答对象。
 * @returns 字符串形式的类别选项，或 `undefined`。
 */
export function extractDecisionCategoryChoice(
  answer: { readonly type?: string; readonly choice?: unknown } | undefined
): string | undefined {
  return answer?.type === "choice" && typeof answer.choice === "string"
    ? answer.choice
    : undefined;
}

/**
 * 按问题键前缀与候选包列表筛选概率达到 `AD_DETECT_DECISION_PACK_THRESHOLD` 的归因包名列表。
 *
 * @param prefix 问题键前缀（`sticker_pack_` 或 `emoji_pack_`）。
 * @param candidates 与问题下标一一对应的候选包名列表。
 * @param readPackProbability 按完整问题名读取合法概率的回调。
 * @returns 达标包名列表；无达标包时返回 `undefined`。
 */
function selectMatchedDecisionPacks(
  prefix: "sticker_pack_" | "emoji_pack_",
  candidates: readonly string[],
  readPackProbability: (questionName: string) => number | null
): readonly string[] | undefined {
  if (candidates.length === 0) return undefined;
  const matched: string[] = [];
  for (let index: number = 0; index < candidates.length; index++) {
    const score: number | null = readPackProbability(`${prefix}${index}`);
    if (score !== null && score >= AD_DETECT_DECISION_PACK_THRESHOLD) {
      matched.push(candidates[index]!);
    }
  }
  return matched.length > 0 ? matched : undefined;
}

/**
 * 按统一阈值与理由格式组装 Google / OpenAI Decisions API 的最终 `AdVerdict`：
 * 整体概率未达 `AD_DETECT_DECISION_AD_THRESHOLD` 时返回非广告结论并剥离所有包归因；
 * 达到阈值时按 `AD_DETECT_DECISION_PACK_THRESHOLD` 收集贴纸包与自定义表情包归因。
 *
 * @param params 整体广告概率、原始类别、候选包列表与单包概率读取回调。
 * @returns 组装完成的广告判定结果。
 */
export function buildDecisionVerdict({
  adProbability,
  rawCategory,
  stickerPacks,
  emojiPacks,
  readPackProbability,
}: BuildDecisionVerdictParams): AdVerdict {
  const isAd: boolean = adProbability >= AD_DETECT_DECISION_AD_THRESHOLD;
  const reason: string = formatDecisionReason(adProbability, rawCategory, isAd);
  if (!isAd) {
    return { isAd: false, reason };
  }
  const adStickerPacks: readonly string[] | undefined = selectMatchedDecisionPacks(
    "sticker_pack_",
    stickerPacks,
    readPackProbability
  );
  const adEmojiPacks: readonly string[] | undefined = selectMatchedDecisionPacks(
    "emoji_pack_",
    emojiPacks,
    readPackProbability
  );
  return {
    isAd: true,
    reason,
    ...(adStickerPacks !== undefined ? { adStickerPacks } : {}),
    ...(adEmojiPacks !== undefined ? { adEmojiPacks } : {}),
  };
}
