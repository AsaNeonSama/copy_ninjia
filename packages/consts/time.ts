import type { LocalDayRelation } from "../types/time";

/** 东京天气工具的 IANA 时区名，与所查询的东京地理位置一致。所属模块：时间。 */
export const TOKYO_TIME_ZONE: string = "Asia/Tokyo";

/** 一秒的毫秒数：秒与毫秒互换的单位。所属模块：时间。 */
export const SECOND_MS: number = 1_000;

/** 一分钟的毫秒数：分钟级时长常量与「毫秒 → 分钟」展示换算的单位。所属模块：时间。 */
export const MINUTE_MS: number = 60 * SECOND_MS;

/** 一小时的毫秒数。所属模块：时间。 */
export const HOUR_MS: number = 60 * MINUTE_MS;

/**
 * 标准公历日的毫秒数：公历日序与 UTC 日期算术的日长，以及按日计的时长常量单位；
 * 不代表配置时区每个自然日的实际长度。所属模块：时间。
 */
export const DAY_MS: number = 24 * HOUR_MS;

/** Bun/JSC Date 与 Temporal 接受的最大 epoch 毫秒；持久化时间列与按日判定共用。所属模块：时间。 */
export const MAX_EPOCH_MILLISECONDS: number = 8_640_000_000_000_000;

/** 启动校验使用的每日 cron 表达式，仅解析、不注册任务。所属模块：时区配置。 */
export const TIME_ZONE_VALIDATION_CRON: string = "0 0 * * *";

/**
 * 日期与时间串格式化接受的最小 epoch 毫秒：公元 1000-01-01T00:00Z 之后留一天时区余量，
 * 保证 getDateKey/formatLocalTime/formatLogTimestamp 的年份恒为四位。所属模块：时间。
 */
export const FORMAT_MIN_TIMESTAMP_MS: number = -30_610_224_000_000 + DAY_MS;

/**
 * 日期与时间串格式化接受的最大 epoch 毫秒：公元 9999-12-31T23:59:59.999Z 之前留一天时区余量，
 * 与 FORMAT_MIN_TIMESTAMP_MS 一起限定四位年份。所属模块：时间。
 */
export const FORMAT_MAX_TIMESTAMP_MS: number = 253_402_300_799_999 - DAY_MS;

/** `resolveLocalDayRelation`：当前时刻与基准计数时刻处于同一配置时区自然日。所属模块：时间与临时广告免检状态机。 */
export const LOCAL_DAY_RELATION_SAME: LocalDayRelation = 0;

/** `resolveLocalDayRelation`：当前时刻所在自然日早于基准计数时刻（墙钟回拨或未来记录）。所属模块：时间与临时广告免检状态机。 */
export const LOCAL_DAY_RELATION_PAST: LocalDayRelation = 1;

/** `resolveLocalDayRelation`：当前时刻处于基准计数时刻的次日，且基准自然日已达标。所属模块：时间与临时广告免检状态机。 */
export const LOCAL_DAY_RELATION_NEXT_QUALIFIED: LocalDayRelation = 2;

/** `resolveLocalDayRelation`：已跨日断档或上一自然日未达标。所属模块：时间与临时广告免检状态机。 */
export const LOCAL_DAY_RELATION_EXPIRED: LocalDayRelation = 3;
