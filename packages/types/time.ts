/**
 * 每个线程独立构造的默认时区、当前时间格式器、UTC 偏移区段缓存，以及按本地日/秒序号缓存的格式化结果。
 * 时区与格式器构造后不变；区段、日期前缀与秒级缓存各字段只由 libs/time.ts 在未命中时成对改写。
 */
export interface TimeZoneState {
  readonly timeZone: string;
  readonly fullTimeFormatter: Readonly<Intl.DateTimeFormat>;
  /** 当前缓存的 UTC 偏移区段 [offsetStartMs, offsetEndMs)；初值为空区段（start > end）。 */
  offsetStartMs: number;
  offsetEndMs: number;
  /** 区段内恒定的 UTC 偏移毫秒数。 */
  offsetMs: number;
  /**
   * formatLocalTime 最近一次格式化的本地日序号与对应的 `YYYY/MM/DD ` 前缀（含末尾空格），
   * 两字段成对写入；日序号不变时直接复用前缀。初值 dateDay 为 NaN，首次格式化必然重建。
   * 前缀只由日序号决定，adoptTimeZone 换时区时随整份状态一起重置。
   */
  dateDay: number;
  datePrefix: string;
  /**
   * formatLocalTime 最近一次格式化的偏移后本地秒序号（`Math.floor((timestampMs + offsetMs) / 1_000)`）
   * 与对应的完整 `YYYY/MM/DD HH:mm:ss` 字符串，两字段成对写入；本地秒序号不变时直接复用结果。
   * 初值 localSecond 为 NaN，首次格式化必然重建；adoptTimeZone 换时区时随整份状态一起重置。
   */
  localSecond: number;
  localTimeText: string;
  /**
   * formatLogTimestamp 最近一次格式化的本地日序号与对应的 `YYYY-MM-DD ` 前缀（含末尾空格），
   * 两字段成对写入；日序号不变时直接复用前缀。初值 logDateDay 为 NaN，首次格式化必然重建。
   * 前缀只由日序号决定，adoptTimeZone 换时区时随整份状态一起重置。
   */
  logDateDay: number;
  logDatePrefix: string;
}

/** 同一时区快照下按单次偏移查表算出的三个时间戳自然日序号（第三项可选）。 */
export interface LocalDayIndices {
  /** 当前判定时刻对应的配置时区自然日序号。 */
  readonly currentDay: number;
  /** 基准计数时刻对应的配置时区自然日序号。 */
  readonly countedDay: number;
  /** 可选达标时刻对应的配置时区自然日序号；对应时间戳为 `null` 时为 `null`。 */
  readonly qualifiedDay: number | null;
}

/**
 * `resolveLocalDayRelation` 返回的零分配 SMI 自然日关系枚举：
 * `0` 同日、`1` 当前日早于基准日、`2` 次日且基准日已达标、`3` 已失效/断档。
 */
export type LocalDayRelation = 0 | 1 | 2 | 3;

/** 供模型请求使用的同一时刻的 UTC 时间、配置时区名与本地化描述。 */
export interface CurrentTimeResult {
  readonly iso: string;
  readonly timezone: string;
  readonly formatted: string;
}
