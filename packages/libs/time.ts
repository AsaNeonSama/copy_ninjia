import {
  DAY_MS,
  FORMAT_MAX_TIMESTAMP_MS,
  FORMAT_MIN_TIMESTAMP_MS,
  LOCAL_DAY_RELATION_EXPIRED,
  LOCAL_DAY_RELATION_NEXT_QUALIFIED,
  LOCAL_DAY_RELATION_PAST,
  LOCAL_DAY_RELATION_SAME,
  MAX_EPOCH_MILLISECONDS,
} from "../consts/time";
import { getTimeZone, getTimeZoneState } from "../config/time";
import { daysInGregorianMonth } from "./gregorianCalendar";
import type { CurrentTimeResult, LocalDayIndices, LocalDayRelation, TimeZoneState } from "../types/time";

/**
 * 秒数向上取整的中文时长文案；用于倒计时与时限提示。
 * @param ms 毫秒数。
 * @returns 中文分秒时长文案。
 */
export function formatMinSec(ms: number): string {
  const totalSeconds: number = Math.ceil(ms / 1000);
  const minutes: number = Math.floor(totalSeconds / 60);
  const seconds: number = totalSeconds % 60;
  if (minutes === 0) return `${seconds}秒`;
  if (seconds === 0) return `${minutes}分钟`;
  return `${minutes}分${seconds}秒`;
}

/**
 * 严格判断 YYYY-MM-DD 是否为合法的公历日期，拒绝非法月份、非 ASCII 数字与不存在的公历日。
 * @param value 待校验的日期字符串。
 * @returns 符合规范 YYYY-MM-DD 公历日期时返回 `true`。
 */
export function isCanonicalDateKey(value: string): boolean {
  if (value.length !== 10 || value.charCodeAt(4) !== 0x2d /* "-" */ || value.charCodeAt(7) !== 0x2d /* "-" */) {
    return false;
  }
  const y0: number = value.charCodeAt(0) - 48;
  const y1: number = value.charCodeAt(1) - 48;
  const y2: number = value.charCodeAt(2) - 48;
  const y3: number = value.charCodeAt(3) - 48;
  const m0: number = value.charCodeAt(5) - 48;
  const m1: number = value.charCodeAt(6) - 48;
  const d0: number = value.charCodeAt(8) - 48;
  const d1: number = value.charCodeAt(9) - 48;
  if (
    (y0 >>> 0) > 9 ||
    (y1 >>> 0) > 9 ||
    (y2 >>> 0) > 9 ||
    (y3 >>> 0) > 9 ||
    (m0 >>> 0) > 9 ||
    (m1 >>> 0) > 9 ||
    (d0 >>> 0) > 9 ||
    (d1 >>> 0) > 9
  ) {
    return false;
  }
  const year: number = y0 * 1_000 + y1 * 100 + y2 * 10 + y3;
  const month: number = m0 * 10 + m1;
  const day: number = d0 * 10 + d1;
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInGregorianMonth(year, month);
}

/**
 * 规范 YYYY-MM-DD 日期键按公历日前后平移 deltaDays。日期串映射到 UTC 后按 DAY_MS 计算，
 * 与配置时区的实际日长无关。规范日期键可直接按字典序比较先后。
 * @param day 规范 YYYY-MM-DD 日期键。
 * @param deltaDays 平移天数（正数向后，负数向前）。
 * @returns 平移后的规范 YYYY-MM-DD 日期键。
 */
export function shiftDateKey(day: string, deltaDays: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

/**
 * 毫秒时间戳对应的配置时区日历；时区规则与夏令时由 Bun/JSC 原生 Temporal 处理。
 * 只服务偏移区段未命中时的重建与 getDayStartTimestamp，不在每次日历运算里调用。
 * @param timestampMs Unix 毫秒时间戳。
 * @param timeZone IANA 时区名称。
 * @returns 配置时区的 `Temporal.ZonedDateTime` 实例。
 */
function localDateTime(timestampMs: number, timeZone: string): Temporal.ZonedDateTime {
  return Temporal.Instant.fromEpochMilliseconds(timestampMs).toZonedDateTimeISO(timeZone);
}

/**
 * 按日判定只接受非负、安全整数且处于原生时间 API 有效范围内的 epoch 毫秒。
 * @param timestampMs 待校验的 Unix 毫秒时间戳。
 */
function validateDayTimestamp(timestampMs: number): void {
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || timestampMs > MAX_EPOCH_MILLISECONDS) {
    throw new RangeError("Day timestamp must be a non-negative safe integer within the Temporal range.");
  }
}

/**
 * getLocalHour 只做整数运算，接受原生时间 API 范围内的整数 epoch 毫秒（可为负）。
 * @param timestampMs 待校验的 Unix 毫秒时间戳。
 */
function validateCalendarTimestamp(timestampMs: number): void {
  if (!Number.isInteger(timestampMs) || timestampMs < -MAX_EPOCH_MILLISECONDS || timestampMs > MAX_EPOCH_MILLISECONDS) {
    throw new RangeError("Calendar timestamp must be an integer within the Temporal range.");
  }
}

/**
 * 文本格式化函数只接受 FORMAT_MIN_TIMESTAMP_MS 到 FORMAT_MAX_TIMESTAMP_MS 之间的整数 epoch 毫秒。
 * @param timestampMs 待校验的 Unix 毫秒时间戳。
 */
function validateFormatTimestamp(timestampMs: number): void {
  if (!Number.isInteger(timestampMs) || timestampMs < FORMAT_MIN_TIMESTAMP_MS || timestampMs > FORMAT_MAX_TIMESTAMP_MS) {
    throw new RangeError("Formatted timestamp must be an integer within years 1000 to 9999.");
  }
}

/**
 * 在缓存偏移区段未命中时调用 Temporal 计算并刷新当前线程的 UTC 偏移区段缓存。
 * @param state 当前线程的时区状态快照。
 * @param timestampMs Unix 毫秒时间戳。
 * @returns 配置时区在该时刻的 UTC 偏移毫秒数。
 */
function computeOffsetMsForState(state: TimeZoneState, timestampMs: number): number {
  const local: Temporal.ZonedDateTime = localDateTime(timestampMs, state.timeZone);
  const previous: Temporal.ZonedDateTime | null = local.getTimeZoneTransition("previous");
  const next: Temporal.ZonedDateTime | null = local.getTimeZoneTransition("next");
  // previous 是严格早于该时刻的最近转换点；紧随其后的转换点（没有 previous 时取该时区的首个
  // 转换点）若恰好落在该时刻，区段自该时刻起，否则自 previous 起。
  const startedHere: Temporal.ZonedDateTime | null =
    (previous ?? localDateTime(-MAX_EPOCH_MILLISECONDS, state.timeZone)).getTimeZoneTransition("next");
  state.offsetMs = local.offsetNanoseconds / 1_000_000;
  state.offsetStartMs = startedHere !== null && startedHere.epochMilliseconds <= timestampMs
    ? startedHere.epochMilliseconds
    : previous === null ? Number.NEGATIVE_INFINITY : previous.epochMilliseconds;
  state.offsetEndMs = next === null ? Number.POSITIVE_INFINITY : next.epochMilliseconds;
  return state.offsetMs;
}

/**
 * 在已读取的本线程时区状态上查找该时刻的 UTC 偏移（毫秒）。偏移在相邻两次时区规则转换之间恒定：
 * 命中本线程缓存的区段时只做两次比较；未命中时由 Temporal 取该时刻的偏移与前后转换点并替换区段。
 * 固定偏移时区的区段无界，夏令时时区的区段以转换点为界，日历运算因此不必逐次进入 Temporal。
 * @param state 当前线程的时区状态快照。
 * @param timestampMs Unix 毫秒时间戳。
 * @returns 配置时区在该时刻的 UTC 偏移毫秒数。
 */
function localOffsetMsForState(state: TimeZoneState, timestampMs: number): number {
  if (timestampMs >= state.offsetStartMs && timestampMs < state.offsetEndMs) return state.offsetMs;
  return computeOffsetMsForState(state, timestampMs);
}

/**
 * 配置时区在该时刻的 UTC 偏移（毫秒）。
 * @param timestampMs Unix 毫秒时间戳。
 * @returns 配置时区在该时刻的 UTC 偏移毫秒数。
 */
function localOffsetMs(timestampMs: number): number {
  return localOffsetMsForState(getTimeZoneState(), timestampMs);
}

/** 两位十进制零填充串定表；只服务本文件的固定宽度时间串，模块加载时建一次。 */
const TWO_DIGIT_STRINGS: readonly string[] = ((): readonly string[] => {
  const table: string[] = new Array<string>(100);
  for (let value: number = 0; value < 100; value += 1) {
    table[value] = value < 10 ? `0${value}` : `${value}`;
  }
  return table;
})();

/**
 * 自 1970-01-01 起的本地日序号（1970 之前为负）→ `YYYY{separator}MM{separator}DD`。
 * Howard Hinnant 的 civil_from_days：纯整数运算，不建 Date 也不进 ICU。以 3 月为年首
 * （shiftedMonth 0=3 月 … 11=2 月），闰日落在年末，月份换回 1~12 时 1、2 月归入下一年。
 * era 与 shiftedDays 在 1970 之前可为负，用 Math.floor；其余商的被除数非负，用 `| 0` 截断。
 * @param days 自 1970-01-01 起的本地日序号。
 * @param separator 年月日之间的分隔符。
 * @returns 格式化后的年月日字符串。
 */
function formatCivilDate(days: number, separator: string): string {
  const shiftedDays: number = days + 719_468;
  const era: number = Math.floor(shiftedDays / 146_097);
  const dayOfEra: number = shiftedDays - era * 146_097;
  const yearOfEra: number =
    ((dayOfEra - ((dayOfEra / 1_460) | 0) + ((dayOfEra / 36_524) | 0) -
      ((dayOfEra / 146_096) | 0)) / 365) | 0;
  const dayOfYear: number = dayOfEra -
    (365 * yearOfEra + ((yearOfEra / 4) | 0) - ((yearOfEra / 100) | 0));
  const shiftedMonth: number = ((5 * dayOfYear + 2) / 153) | 0;
  const day: number = dayOfYear - (((153 * shiftedMonth + 2) / 5) | 0) + 1;
  const month: number = shiftedMonth < 10 ? shiftedMonth + 3 : shiftedMonth - 9;
  const year: number = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  // 月、日由上面的算术封在 1~31 内，`!` 只收窄 noUncheckedIndexedAccess 的 undefined。
  return `${year}${separator}${TWO_DIGIT_STRINGS[month]!}${separator}${TWO_DIGIT_STRINGS[day]!}`;
}

/**
 * 当日已过的秒数 → `HH:mm:ss`。
 * @param secondOfDay 当日已过的秒数（0~86399）。
 * @returns `HH:mm:ss` 格式的时间字符串。
 */
function formatSecondOfDay(secondOfDay: number): string {
  return `${TWO_DIGIT_STRINGS[(secondOfDay / 3_600) | 0]!}:` +
    `${TWO_DIGIT_STRINGS[((secondOfDay / 60) | 0) % 60]!}:${TWO_DIGIT_STRINGS[secondOfDay % 60]!}`;
}

/**
 * 配置时区的自然日序号；相邻公历日期相差一，与两日间的实际时长无关。
 * @param timestampMs Unix 毫秒时间戳。
 * @returns 配置时区的自然日序号。
 */
export function getDayIndex(timestampMs: number): number {
  validateDayTimestamp(timestampMs);
  return Math.floor((timestampMs + localOffsetMs(timestampMs)) / DAY_MS);
}

/**
 * 当 `now` 与 `countedAt` 未同时命中当前偏移区段缓存时的冷路径：分别按各自真实区段计算自然日序号。
 * @param now 当前判定时刻的 Unix 毫秒时间戳（已通过校验）。
 * @param countedAt 基准计数时刻的 Unix 毫秒时间戳（已通过校验）。
 * @param qualifiedAt 可选达标时刻的 Unix 毫秒时间戳；尚未达标时为 `null`。
 * @returns 对应的三个配置时区自然日序号。
 */
function resolveLocalDayIndicesSlow(
  now: number,
  countedAt: number,
  qualifiedAt: number | null
): LocalDayIndices {
  if (qualifiedAt !== null && qualifiedAt !== countedAt) validateDayTimestamp(qualifiedAt);
  const state: TimeZoneState = getTimeZoneState();
  const offsetNow: number = localOffsetMsForState(state, now);
  const currentDay: number = Math.floor((now + offsetNow) / DAY_MS);
  const countedDay: number = Math.floor((countedAt + localOffsetMsForState(state, countedAt)) / DAY_MS);
  const qualifiedDay: number | null = qualifiedAt === null
    ? null
    : qualifiedAt === countedAt
      ? countedDay
      : Math.floor((qualifiedAt + localOffsetMsForState(state, qualifiedAt)) / DAY_MS);
  return { currentDay, countedDay, qualifiedDay };
}

/**
 * 一次读取本线程时区状态，校验并计算 `(now, countedAt, qualifiedAt)` 对应的配置时区自然日序号：
 * 同一 UTC 偏移区段内复用区段缓存，且 `qualifiedAt === countedAt` 时直接复用 `countedDay`。
 * @param now 当前判定时刻的 Unix 毫秒时间戳。
 * @param countedAt 基准计数时刻的 Unix 毫秒时间戳。
 * @param qualifiedAt 可选达标时刻的 Unix 毫秒时间戳；尚未达标时为 `null`。
 * @returns 对应的三个配置时区自然日序号。
 */
export function resolveLocalDayIndices(
  now: number,
  countedAt: number,
  qualifiedAt: number | null
): LocalDayIndices {
  validateDayTimestamp(now);
  validateDayTimestamp(countedAt);
  const state: TimeZoneState = getTimeZoneState();
  const start: number = state.offsetStartMs;
  const end: number = state.offsetEndMs;
  if (now < start || now >= end || countedAt < start || countedAt >= end) {
    return resolveLocalDayIndicesSlow(now, countedAt, qualifiedAt);
  }
  const offset: number = state.offsetMs;
  const currentDay: number = Math.floor((now + offset) / DAY_MS);
  const countedDay: number = Math.floor((countedAt + offset) / DAY_MS);
  if (qualifiedAt === null) return { currentDay, countedDay, qualifiedDay: null };
  if (qualifiedAt === countedAt) return { currentDay, countedDay, qualifiedDay: countedDay };
  validateDayTimestamp(qualifiedAt);
  const offsetQualified: number = qualifiedAt >= start && qualifiedAt < end
    ? offset
    : computeOffsetMsForState(state, qualifiedAt);
  return { currentDay, countedDay, qualifiedDay: Math.floor((qualifiedAt + offsetQualified) / DAY_MS) };
}

/**
 * `resolveLocalDayRelation` 跨 UTC 偏移区段时的冷路径：按各自真实区段计算并直接归约为 SMI 自然日关系。
 * @param now 当前判定时刻的 Unix 毫秒时间戳（已通过校验）。
 * @param countedAt 基准计数时刻的 Unix 毫秒时间戳（已通过校验）。
 * @param qualifiedAt 可选达标时刻的 Unix 毫秒时间戳；尚未达标时为 `null`。
 * @returns 零分配 SMI 自然日关系枚举值。
 */
function resolveLocalDayRelationSlow(
  now: number,
  countedAt: number,
  qualifiedAt: number | null
): LocalDayRelation {
  const state: TimeZoneState = getTimeZoneState();
  const currentDay: number = Math.floor((now + localOffsetMsForState(state, now)) / DAY_MS);
  const countedDay: number = Math.floor((countedAt + localOffsetMsForState(state, countedAt)) / DAY_MS);
  if (currentDay === countedDay) return LOCAL_DAY_RELATION_SAME;
  if (currentDay < countedDay) return LOCAL_DAY_RELATION_PAST;
  if (currentDay === countedDay + 1 && qualifiedAt !== null) {
    if (qualifiedAt === countedAt) return LOCAL_DAY_RELATION_NEXT_QUALIFIED;
    const qualifiedDay: number = Math.floor((qualifiedAt + localOffsetMsForState(state, qualifiedAt)) / DAY_MS);
    if (qualifiedDay === countedDay) return LOCAL_DAY_RELATION_NEXT_QUALIFIED;
  }
  return LOCAL_DAY_RELATION_EXPIRED;
}

/**
 * 一次读取本线程时区状态，将 `(now, countedAt, qualifiedAt)` 直接归约为零分配 SMI 自然日关系枚举，
 * 避免热路径分配临时 `LocalDayIndices` 对象。语义与 `resolveLocalDayIndices` + 状态机日界判定完全等价。
 * @param now 当前判定时刻的 Unix 毫秒时间戳。
 * @param countedAt 基准计数时刻的 Unix 毫秒时间戳。
 * @param qualifiedAt 可选达标时刻的 Unix 毫秒时间戳；尚未达标时为 `null`。
 * @returns 零分配 SMI 自然日关系枚举值。
 */
export function resolveLocalDayRelation(
  now: number,
  countedAt: number,
  qualifiedAt: number | null
): LocalDayRelation {
  validateDayTimestamp(now);
  validateDayTimestamp(countedAt);
  if (qualifiedAt !== null && qualifiedAt !== countedAt) {
    validateDayTimestamp(qualifiedAt);
  }
  const state: TimeZoneState = getTimeZoneState();
  const start: number = state.offsetStartMs;
  const end: number = state.offsetEndMs;
  if (now < start || now >= end || countedAt < start || countedAt >= end) {
    return resolveLocalDayRelationSlow(now, countedAt, qualifiedAt);
  }
  const offset: number = state.offsetMs;
  const currentDay: number = Math.floor((now + offset) / DAY_MS);
  const countedDay: number = Math.floor((countedAt + offset) / DAY_MS);
  if (currentDay === countedDay) return LOCAL_DAY_RELATION_SAME;
  if (currentDay < countedDay) return LOCAL_DAY_RELATION_PAST;
  if (currentDay === countedDay + 1 && qualifiedAt !== null) {
    if (qualifiedAt === countedAt) return LOCAL_DAY_RELATION_NEXT_QUALIFIED;
    const offsetQualified: number = qualifiedAt >= start && qualifiedAt < end
      ? offset
      : computeOffsetMsForState(state, qualifiedAt);
    if (Math.floor((qualifiedAt + offsetQualified) / DAY_MS) === countedDay) {
      return LOCAL_DAY_RELATION_NEXT_QUALIFIED;
    }
  }
  return LOCAL_DAY_RELATION_EXPIRED;
}

/**
 * 所在配置时区自然日的首个真实时刻；按时区规则处理零点偏移与夏令时。
 * @param timestampMs Unix 毫秒时间戳。
 * @returns 当日配置时区零点的 Unix 毫秒时间戳。
 */
export function getDayStartTimestamp(timestampMs: number): number {
  validateDayTimestamp(timestampMs);
  return localDateTime(timestampMs, getTimeZone()).startOfDay().epochMilliseconds;
}

/**
 * 配置时区日期串 YYYY-MM-DD；日志、运势、广告样本与验证恢复共用此日界。
 * @param timestampMs Unix 毫秒时间戳，默认当前时刻。
 * @returns 配置时区的 YYYY-MM-DD 日期字符串。
 */
export function getDateKey(timestampMs: number = Date.now()): string {
  validateFormatTimestamp(timestampMs);
  return formatCivilDate(Math.floor((timestampMs + localOffsetMs(timestampMs)) / DAY_MS), "-");
}

/**
 * 配置时区的 YYYY/MM/DD HH:mm:ss；记录时格式化，供 AI 转录与持久化条目使用。
 * 按本线程 TimeZoneState 的 localSecond / localTimeText 做单槽秒级复用，跨秒未跨日时再复用 dateDay / datePrefix。
 * @param timestampMs Unix 毫秒时间戳。
 * @returns `YYYY/MM/DD HH:mm:ss` 格式的本地时间字符串。
 */
export function formatLocalTime(timestampMs: number): string {
  validateFormatTimestamp(timestampMs);
  const state: TimeZoneState = getTimeZoneState();
  const shifted: number = timestampMs + localOffsetMsForState(state, timestampMs);
  const localSecond: number = Math.floor(shifted / 1_000);
  if (state.localSecond === localSecond) return state.localTimeText;
  const days: number = Math.floor(localSecond / 86_400);
  if (state.dateDay !== days) {
    state.datePrefix = `${formatCivilDate(days, "/")} `;
    state.dateDay = days;
  }
  const formatted: string = `${state.datePrefix}${formatSecondOfDay(localSecond - days * 86_400)}`;
  state.localSecond = localSecond;
  state.localTimeText = formatted;
  return formatted;
}

/**
 * 配置时区的 YYYY-MM-DD HH:mm:ss.SSS；用于落盘日志条目的 key 前缀。
 * 日期段按本线程 TimeZoneState 的 logDateDay / logDatePrefix 单槽复用，只在日序号变化时重算。
 * @param timestampMs Unix 毫秒时间戳。
 * @returns `YYYY-MM-DD HH:mm:ss.SSS` 格式的日志时间戳字符串。
 */
export function formatLogTimestamp(timestampMs: number): string {
  validateFormatTimestamp(timestampMs);
  const state: TimeZoneState = getTimeZoneState();
  const shifted: number = timestampMs + localOffsetMsForState(state, timestampMs);
  const days: number = Math.floor(shifted / DAY_MS);
  if (state.logDateDay !== days) {
    state.logDatePrefix = `${formatCivilDate(days, "-")} `;
    state.logDateDay = days;
  }
  const millisecondOfDay: number = shifted - days * DAY_MS;
  const millisecond: number = millisecondOfDay % 1_000;
  const millisecondText: string = millisecond < 10
    ? `00${millisecond}`
    : millisecond < 100 ? `0${millisecond}` : `${millisecond}`;
  return `${state.logDatePrefix}${formatSecondOfDay((millisecondOfDay / 1_000) | 0)}.${millisecondText}`;
}

/**
 * 配置时区的整点小时数；供心情系统按时段分档。
 * @param timestampMs Unix 毫秒时间戳，默认当前时刻。
 * @returns 配置时区的整点小时数（0~23）。
 */
export function getLocalHour(timestampMs: number = Date.now()): number {
  validateCalendarTimestamp(timestampMs);
  return Math.floor(((timestampMs + localOffsetMs(timestampMs)) % DAY_MS + DAY_MS) % DAY_MS / 3_600_000);
}

/**
 * 取当前时刻并用本线程配置时区格式化；AI 回复、冷历史压缩与联网检索共用。
 * 动态时间只拼入 user 内容或检索 query；提示词顺序见 docs/cn/04-invariants.md。
 * @returns 当前时刻的 ISO 串、时区名与完整格式化串。
 */
export function getCurrentTime(): CurrentTimeResult {
  const now: Date = new Date();
  const state: TimeZoneState = getTimeZoneState();
  return {
    iso: now.toISOString(),
    timezone: state.timeZone,
    formatted: state.fullTimeFormatter.format(now),
  };
}
