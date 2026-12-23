/** AI 用量文件的严格解码与汇总；字符串字段去掉首尾空白，空值与非法计数拒绝。运行时和停机脚本共用，不访问线程缓存。 */

import {
  AI_CACHE_CAPABILITIES,
  AI_CACHE_COST_ROW_FIELDS,
  AI_CACHE_GROUP_KEY_PATTERN,
  AI_CACHE_HIT_RATE_DIGITS,
  AI_CACHE_ROW_FIELDS,
  AI_CACHE_ROW_KEY_PATTERN,
  AI_CACHE_SEARCH_ROW_FIELDS,
  AI_CACHE_SUMMARY_ALLOWED_FIELDS,
  AI_CACHE_SUMMARY_FIELDS,
  AI_CACHE_SUMMARY_KEY,
  AI_CACHE_TOKEN_ROW_ALLOWED_FIELDS,
  AI_CACHE_TOTALS_ALLOWED_FIELDS,
  AI_CACHE_TOTALS_FIELDS,
} from "../../consts/diskIO/aiCache";
import { isAgentProvider } from "../../consts/agent";
import { isNonNegativeSafeInteger } from "../../libs/inputValidation";
import { hasExactKeys, hasOnlyKeys, isPlainRecord } from "../../libs/record";
import { isCanonicalDateKey } from "../../libs/time";
import type { AiCacheCapability, AiCacheDocument, AiCacheRow, AiCacheSummary, AiCacheTotals } from "../../types/aiCache";
import { AppendOnlyFileFormatError } from "./appendOnlyDayFile";

/** 可变累加合计；可选计数在计入首条对应记录前为 undefined。 */
interface MutableTotals {
  /** 累计请求次数。 */
  requests: number;
  /** 累计归一化总输入 token 数。 */
  inputTokens: number;
  /** 累计 SDK 原始上报输入 token 数。 */
  reportedInputTokens: number;
  /** 累计命中缓存的输入 token 数。 */
  cachedInputTokens: number;
  /** 累计写入缓存的输入 token 数（有缓存写入记录时才出现）。 */
  cacheWriteInputTokens: number | undefined;
  /** 累计输出 token 数。 */
  outputTokens: number;
  /** 累计美元微刻度费用（有费用记录时才出现）。 */
  costInUsdTicks: number | undefined;
  /** 累计联网搜索工具调用次数（有搜索记录时才出现）。 */
  searchCalls: number | undefined;
}

/**
 * 抛出带文件路径与原因说明的追加文件格式错误。
 * @param path 校验失败的统计文件路径。
 * @param reason 具体字段与期望形态的错误原因。
 */
function invalid(path: string, reason: string): never {
  throw new AppendOnlyFileFormatError(path, reason);
}

/**
 * 解码并严格校验单条 AI 用量记录（搜索次数、费用或 token 明细）。
 * @param path 统计文件路径（用于构造错误消息）。
 * @param index 条目在顶层对象中的 0 起始序号。
 * @param value 待校验的原始条目值。
 * @returns 规范化并校验通过的 AI 用量行记录。
 */
function decodeRow(path: string, index: number, value: unknown): AiCacheRow {
  if (!isPlainRecord(value)) return invalid(path, `contains an invalid usage record at entry[${index}]; expected a usage object.`);
  const capability: string = typeof value.capability === "string" ? value.capability.trim() : "";
  const provider: string = typeof value.provider === "string" ? value.provider.trim() : "";
  const model: string = typeof value.model === "string" ? value.model.trim() : "";
  if (
    !AI_CACHE_CAPABILITIES.has(capability) ||
    !isAgentProvider(provider) ||
    model.length === 0
  ) {
    return invalid(path, `contains an invalid usage record at entry[${index}]; expected a supported capability/provider and non-empty model.`);
  }
  if (hasExactKeys(value, AI_CACHE_SEARCH_ROW_FIELDS)) {
    if (!isNonNegativeSafeInteger(value.searchCalls) || value.searchCalls === 0) {
      return invalid(path, `contains an invalid usage record at entry[${index}].searchCalls; expected a positive safe integer.`);
    }
    return {
      capability: capability as AiCacheCapability,
      provider,
      model,
      searchCalls: value.searchCalls,
    };
  }
  if (hasExactKeys(value, AI_CACHE_COST_ROW_FIELDS)) {
    if (!isNonNegativeSafeInteger(value.costInUsdTicks)) return invalid(path, `contains an invalid usage record at entry[${index}].costInUsdTicks; expected a non-negative safe integer.`);
    return {
      capability: capability as AiCacheCapability,
      provider,
      model,
      costInUsdTicks: value.costInUsdTicks,
    };
  }
  if (
    !AI_CACHE_ROW_FIELDS.every((field: string): boolean => Object.hasOwn(value, field)) ||
    !hasOnlyKeys(value, AI_CACHE_TOKEN_ROW_ALLOWED_FIELDS) ||
    (Object.hasOwn(value, "searchCalls") && (!isNonNegativeSafeInteger(value.searchCalls) || value.searchCalls === 0)) ||
    !isNonNegativeSafeInteger(value.inputTokens) ||
    (value.cachedInputTokens !== null &&
      (!isNonNegativeSafeInteger(value.cachedInputTokens) || value.cachedInputTokens > value.inputTokens)) ||
    (Object.hasOwn(value, "cacheWriteInputTokens") &&
      (!isNonNegativeSafeInteger(value.cacheWriteInputTokens) ||
        value.cacheWriteInputTokens > value.inputTokens - (value.cachedInputTokens ?? 0))) ||
    !isNonNegativeSafeInteger(value.outputTokens)
  ) {
    return invalid(path, `contains an invalid usage record at entry[${index}]; expected non-negative safe-integer token counts, cachedInputTokens null or at most inputTokens, optional cacheWriteInputTokens at most inputTokens minus cachedInputTokens, and optional positive searchCalls.`);
  }
  return {
    capability: capability as AiCacheCapability,
    provider,
    model,
    inputTokens: value.inputTokens,
    cachedInputTokens: value.cachedInputTokens,
    cacheWriteInputTokens: value.cacheWriteInputTokens as number | undefined,
    outputTokens: value.outputTokens,
    searchCalls: value.searchCalls as number | undefined,
  };
}

/**
 * 计算缓存输入占上报输入的命中率（按 AI_CACHE_HIT_RATE_DIGITS 舍入）；无上报输入时返回 null。
 * @param cachedInputTokens 命中缓存的输入 token 总数。
 * @param reportedInputTokens 上报了缓存状态的请求输入 token 总数。
 * @returns 舍入后的缓存命中率；`reportedInputTokens` 为 0 时返回 null。
 */
function hitRate(cachedInputTokens: number, reportedInputTokens: number): number | null {
  if (reportedInputTokens === 0) return null;
  const scale: number = 10 ** AI_CACHE_HIT_RATE_DIGITS;
  return Math.round(cachedInputTokens / reportedInputTokens * scale) / scale;
}

/**
 * 检查必填字段齐全且仅包含允许的字段集合。
 * @param value 待校验的合计对象。
 * @param required 必须全部存在的字段名列表。
 * @param allowed 允许出现的全部字段名列表。
 * @returns 字段集合完全合法时返回 true，否则返回 false。
 */
function hasTotalsKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  allowed: readonly string[]
): boolean {
  for (const key of required) {
    if (!Object.hasOwn(value, key)) return false;
  }
  return hasOnlyKeys(value, allowed);
}

/**
 * 解码一份合计记录并校验各计数器上界与命中率。
 * @param path 统计文件路径（用于构造错误消息）。
 * @param value 待解码的合计对象候选值。
 * @param field 当前合计对象在文档中的字段路径标识。
 * @returns 校验通过的只读合计数据。
 */
function decodeTotals(path: string, value: unknown, field: string): AiCacheTotals {
  const summaryEntry: boolean = field === AI_CACHE_SUMMARY_KEY;
  const keys: readonly string[] = summaryEntry ? AI_CACHE_SUMMARY_FIELDS : AI_CACHE_TOTALS_FIELDS;
  const allowed: readonly string[] = summaryEntry ? AI_CACHE_SUMMARY_ALLOWED_FIELDS : AI_CACHE_TOTALS_ALLOWED_FIELDS;
  if (
    !isPlainRecord(value) ||
    !hasTotalsKeys(value, keys, allowed) ||
    (value.costInUsdTicks !== undefined && !isNonNegativeSafeInteger(value.costInUsdTicks)) ||
    (value.searchCalls !== undefined && !isNonNegativeSafeInteger(value.searchCalls)) ||
    !isNonNegativeSafeInteger(value.requests) ||
    !isNonNegativeSafeInteger(value.inputTokens) ||
    !isNonNegativeSafeInteger(value.reportedInputTokens) ||
    !isNonNegativeSafeInteger(value.cachedInputTokens) ||
    !isNonNegativeSafeInteger(value.outputTokens) ||
    value.reportedInputTokens > value.inputTokens ||
    value.cachedInputTokens > value.reportedInputTokens ||
    (value.cacheWriteInputTokens !== undefined &&
      (!isNonNegativeSafeInteger(value.cacheWriteInputTokens) ||
        value.cacheWriteInputTokens > value.inputTokens - value.cachedInputTokens)) ||
    value.cacheHitRate !== hitRate(value.cachedInputTokens, value.reportedInputTokens)
  ) {
    return invalid(path, `contains invalid totals at ${field}. Expected non-negative safe-integer counters, cachedInputTokens <= reportedInputTokens <= inputTokens, optional cacheWriteInputTokens <= inputTokens - cachedInputTokens, and the calculated cacheHitRate.`);
  }
  return {
    requests: value.requests,
    inputTokens: value.inputTokens,
    reportedInputTokens: value.reportedInputTokens,
    cachedInputTokens: value.cachedInputTokens,
    cacheWriteInputTokens: value.cacheWriteInputTokens,
    outputTokens: value.outputTokens,
    cacheHitRate: hitRate(value.cachedInputTokens, value.reportedInputTokens),
    costInUsdTicks: value.costInUsdTicks,
    searchCalls: value.searchCalls,
  };
}

/**
 * 校验模型分组键是否符合 `<capability>/<provider>/<model>` 规范。
 * @param group 待校验的模型分组键字符串。
 * @returns 符合分组键格式且能力与非空模型名合法时返回 true，否则返回 false。
 */
function isGroupKey(group: string): boolean {
  const match: RegExpExecArray | null = AI_CACHE_GROUP_KEY_PATTERN.exec(group);
  return match !== null && AI_CACHE_CAPABILITIES.has(match[1]!) && match[3]!.trim().length > 0;
}

/**
 * 解码并校验顶层 `summary` 汇总对象及其 `byModel` 分组累加一致性。
 * @param path 统计文件路径（用于构造错误消息）。
 * @param value 待解码的 `summary` 字段原始值。
 * @returns 校验通过的每日汇总对象。
 */
function decodeSummary(path: string, value: unknown): AiCacheSummary {
  if (!isPlainRecord(value)) return invalid(path, `contains an invalid ${AI_CACHE_SUMMARY_KEY}; expected a summary object.`);
  const day: string = typeof value.day === "string" ? value.day.trim() : "";
  if (!isCanonicalDateKey(day)) {
    return invalid(path, `contains an invalid ${AI_CACHE_SUMMARY_KEY}.day. Expected a valid YYYY-MM-DD calendar date.`);
  }
  if (!isPlainRecord(value.byModel)) return invalid(path, `contains an invalid ${AI_CACHE_SUMMARY_KEY}.byModel. Expected an object of model totals.`);
  const byModel: Record<string, AiCacheTotals> = Object.create(null) as Record<string, AiCacheTotals>;
  const grouped: MutableTotals = emptyTotals();
  let index: number = 0;
  for (const [group, totals] of Object.entries(value.byModel)) {
    if (!isGroupKey(group)) return invalid(path, `contains an invalid ${AI_CACHE_SUMMARY_KEY}.byModel key at entry[${index}]; expected <capability>/<provider>/<model> with a supported capability/provider and non-empty model.`);
    const decoded: AiCacheTotals = decodeTotals(path, totals, `${AI_CACHE_SUMMARY_KEY}.byModel[${index}]`);
    byModel[group] = decoded;
    addTotals(grouped, decoded);
    index++;
  }
  const overall: AiCacheTotals = decodeTotals(path, value, AI_CACHE_SUMMARY_KEY);
  const combined: AiCacheTotals = finishTotals(grouped);
  for (const field of AI_CACHE_TOTALS_ALLOWED_FIELDS) {
    if (value[field] !== combined[field as keyof AiCacheTotals]) {
      return invalid(path, `contains totals inconsistent with ${AI_CACHE_SUMMARY_KEY}.byModel at ${AI_CACHE_SUMMARY_KEY}.${field}.`);
    }
  }
  return {
    day,
    ...overall,
    byModel,
  };
}

/**
 * 严格解码当前用量文件；不读写文件，不接触线程缓存。
 * @param path 统计文件路径（用于构造错误消息）。
 * @param parsed JSON.parse 产出的顶层未知值。
 * @returns 包含可选 `summary` 与按时间键有序的 `rows` 映射的文档结构。
 */
export function decodeAiCacheDocument(path: string, parsed: unknown): AiCacheDocument {
  if (!isPlainRecord(parsed)) return invalid(path, "must contain a top-level JSON object.");
  let summary: AiCacheSummary | null = null;
  const rows: Map<string, AiCacheRow> = new Map();
  let index: number = 0;
  for (const key in parsed) {
    if (!Object.hasOwn(parsed, key)) continue;
    const value: unknown = parsed[key];
    if (key === AI_CACHE_SUMMARY_KEY) {
      if (index !== 0) invalid(path, `must put ${AI_CACHE_SUMMARY_KEY} first.`);
      summary = decodeSummary(path, value);
    } else if (AI_CACHE_ROW_KEY_PATTERN.test(key) && isCanonicalDateKey(key.slice(0, 10))) {
      rows.set(key, decodeRow(path, index, value));
    } else {
      invalid(path, `entry[${index}] key must be ${AI_CACHE_SUMMARY_KEY} or a valid local YYYY-MM-DD HH:mm:ss.SSS timestamp followed by a UUID.`);
    }
    index++;
  }
  return { summary, rows };
}

/**
 * 创建全零初始状态的可变累加合计对象。
 * @returns 计数器归零、可选指标为 undefined 的可变合计。
 */
function emptyTotals(): MutableTotals {
  return {
    requests: 0,
    inputTokens: 0,
    reportedInputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: undefined,
    outputTokens: 0,
    costInUsdTicks: undefined,
    searchCalls: undefined,
  };
}

/**
 * 将单条记录计入可变合计。
 * @param totals 待原地累加的可变合计对象。
 * @param row 单条已校验的 AI 用量明细记录。
 */
function addRow(totals: MutableTotals, row: AiCacheRow): void {
  if ("searchCalls" in row && row.searchCalls !== undefined) totals.searchCalls = (totals.searchCalls ?? 0) + row.searchCalls;
  if (!("inputTokens" in row) && !("costInUsdTicks" in row)) return;
  totals.requests += 1;
  if ("costInUsdTicks" in row) {
    totals.costInUsdTicks = (totals.costInUsdTicks ?? 0) + row.costInUsdTicks;
    return;
  }
  totals.inputTokens += row.inputTokens;
  totals.outputTokens += row.outputTokens;
  if (row.cacheWriteInputTokens !== undefined) {
    totals.cacheWriteInputTokens = (totals.cacheWriteInputTokens ?? 0) + row.cacheWriteInputTokens;
  }
  if (row.cachedInputTokens === null) return;
  totals.reportedInputTokens += row.inputTokens;
  totals.cachedInputTokens += row.cachedInputTokens;
}

/**
 * 将另一份合计的各项计数器累加到目标可变合计中。
 * @param totals 待原地累加的目标可变合计对象。
 * @param other 已结算的来源合计对象。
 */
function addTotals(totals: MutableTotals, other: AiCacheTotals): void {
  totals.requests += other.requests;
  totals.inputTokens += other.inputTokens;
  totals.reportedInputTokens += other.reportedInputTokens;
  totals.cachedInputTokens += other.cachedInputTokens;
  totals.outputTokens += other.outputTokens;
  if (other.cacheWriteInputTokens !== undefined) {
    totals.cacheWriteInputTokens = (totals.cacheWriteInputTokens ?? 0) + other.cacheWriteInputTokens;
  }
  if (other.costInUsdTicks !== undefined) {
    totals.costInUsdTicks = (totals.costInUsdTicks ?? 0) + other.costInUsdTicks;
  }
  if (other.searchCalls !== undefined) {
    totals.searchCalls = (totals.searchCalls ?? 0) + other.searchCalls;
  }
}

/**
 * 结算可变累加合计并计算缓存命中率。
 * @param totals 已完成累加的可变合计对象。
 * @returns 附带计算后 `cacheHitRate` 的不可变合计结果。
 */
function finishTotals(totals: MutableTotals): AiCacheTotals {
  return {
    requests: totals.requests,
    inputTokens: totals.inputTokens,
    reportedInputTokens: totals.reportedInputTokens,
    cachedInputTokens: totals.cachedInputTokens,
    cacheWriteInputTokens: totals.cacheWriteInputTokens,
    outputTokens: totals.outputTokens,
    cacheHitRate: hitRate(totals.cachedInputTokens, totals.reportedInputTokens),
    costInUsdTicks: totals.costInUsdTicks,
    searchCalls: totals.searchCalls,
  };
}

/**
 * 将指定日期的记录与已有汇总合并，生成按 `<capability>/<provider>/<model>` 排序的当日汇总。
 * @param day 汇总对应的 `YYYY-MM-DD` 日期键。
 * @param rows 归属该日期的明细记录列表。
 * @param previous 同日已有的汇总对象；无同日旧汇总时为 null。
 * @returns 合并后的当日完整汇总对象。
 */
export function buildAiCacheSummary(
  day: string,
  rows: readonly AiCacheRow[],
  previous: AiCacheSummary | null
): AiCacheSummary {
  const overall: MutableTotals = emptyTotals();
  const groups: Map<string, MutableTotals> = new Map();
  if (previous !== null) {
    for (const [group, totals] of Object.entries(previous.byModel)) {
      const merged: MutableTotals = emptyTotals();
      addTotals(merged, totals);
      groups.set(group, merged);
    }
  }
  for (const row of rows) {
    const group: string = `${row.capability}/${row.provider}/${row.model}`;
    let totals: MutableTotals | undefined = groups.get(group);
    if (totals === undefined) {
      totals = emptyTotals();
      groups.set(group, totals);
    }
    addRow(totals, row);
  }
  const byModel: Record<string, AiCacheTotals> = {};
  for (const group of [...groups.keys()].sort()) {
    const totals: AiCacheTotals = finishTotals(groups.get(group)!);
    byModel[group] = totals;
    addTotals(overall, totals);
  }
  return { day, ...finishTotals(overall), byModel };
}
