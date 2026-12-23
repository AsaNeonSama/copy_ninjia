import { exhaustiveList } from "./exhaustiveList";
import type { LogLevel } from "../types/diskIO/messages";

/**
 * 统一日志门面与 `log_level` 配置支持的全部日志级别（按严重度递增）；
 * 通过 `exhaustiveList` 与 `LogLevel` 保持穷举一致。所属模块：config/botInput.ts、infra/logger.ts。
 */
export const LOG_LEVELS: readonly LogLevel[] = exhaustiveList<LogLevel>()([
  "info",
  "operation",
  "warn",
  "error",
]);

/**
 * `config/static/bot.json` 省略 `log_level` 时以及进程/Worker 启动前默认生效的日志级别阈值；
 * 所属模块：config/botInput.ts、cache/perThread/logger.ts。
 */
export const DEFAULT_LOG_LEVEL: LogLevel = "operation";

/** 各日志级别对应的数值优先级，用于与当前 `log_level` 阈值做 `>=` 比较；所属模块：infra/logger.ts。 */
export const LOG_LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  info: 0,
  operation: 1,
  warn: 2,
  error: 3,
};

/** 各日志级别映射到原生 `console` 输出方法名的查表；所属模块：infra/logger.ts。 */
export const CONSOLE_METHOD_BY_LOG_LEVEL: Readonly<Record<LogLevel, "info" | "warn" | "error">> = {
  info: "info",
  operation: "info",
  warn: "warn",
  error: "error",
};

/** 各日志级别输出到原生 `console` 时前置的级别标签前缀；所属模块：infra/logger.ts。 */
export const CONSOLE_PREFIX_BY_LOG_LEVEL: Readonly<Record<LogLevel, string>> = {
  info: "[INFO]",
  operation: "[OPERATION]",
  warn: "[WARN]",
  error: "[ERROR]",
};

/** logger 无法安全读取或序列化某个值时使用的静态占位符；不得调用故障对象的方法生成兜底。 */
export const LOGGER_UNSERIALIZABLE_VALUE: string = "[unserializable value]";

/**
 * JSON 日志与嵌入文本按字段名脱敏的全部全小写敏感字段清单（包含 HTTP 常见凭据头）。
 * 两种日志格式共用此清单；所属模块：infra/logger/redaction.ts。
 */
export const LOGGER_SENSITIVE_FIELD_NAMES: readonly string[] = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-goog-api-key",
  "x-mini-app-session",
  "x-mini-app-session-key",
  "x-telegram-init-data",
  "api-key",
  "apikey",
  "api_key",
  "token",
  "access-token",
  "access_token",
  "accesstoken",
  "refresh-token",
  "refresh_token",
  "refreshtoken",
  "session-key",
  "session_key",
  "sessionkey",
  "session-token",
  "session_token",
  "sessiontoken",
  "init_data",
  "initdata",
  "totp_code",
  "totpcode",
  "private-key",
  "private_key",
  "privatekey",
  "client-secret",
  "client_secret",
  "clientsecret",
  "password",
  "passwd",
  "secret",
];

/** LOGGER_SENSITIVE_FIELD_NAMES 中最短敏感字段名的字符长度（模块加载时由清单求得），用于字段名长度预检；所属模块：infra/logger/redaction.ts。 */
export const LOGGER_SENSITIVE_FIELD_MIN_LENGTH: number = Math.min(
  ...LOGGER_SENSITIVE_FIELD_NAMES.map((name: string): number => name.length)
);

/** LOGGER_SENSITIVE_FIELD_NAMES 中最长敏感字段名的字符长度（模块加载时由清单求得），用于字段名长度预检；所属模块：infra/logger/redaction.ts。 */
export const LOGGER_SENSITIVE_FIELD_MAX_LENGTH: number = Math.max(
  ...LOGGER_SENSITIVE_FIELD_NAMES.map((name: string): number => name.length)
);

/** 由统一敏感字段清单构建的只读查找集合；所属模块：infra/logger/redaction.ts。 */
export const LOGGER_SENSITIVE_FIELD_NAME_SET: ReadonlySet<string> = new Set(LOGGER_SENSITIVE_FIELD_NAMES);

/** 日志字符串中的 HTTP(S) URL 边界；统一移除查询串、fragment 与 userinfo，所属模块：infra/logger/redaction.ts。 */
export const LOGGER_HTTP_URL_PATTERN: Readonly<RegExp> = /https?:\/\/[^\s"<>]+/giu;

/**
 * 日志序列化展开嵌套 Error（`cause`、`AggregateError.errors`、值为 Error 的自有可枚举字段）
 * 的最大层数；顶层 Error 为第 0 层，更深的 Error 以 LOGGER_NESTED_ERROR_DEPTH_EXCEEDED_VALUE
 * 代替。所属模块：infra/logger/serialization.ts。
 */
export const LOGGER_NESTED_ERROR_MAX_DEPTH: number = 5;

/** 嵌套 Error 超过 LOGGER_NESTED_ERROR_MAX_DEPTH 时的静态占位符；所属模块：infra/logger/serialization.ts。 */
export const LOGGER_NESTED_ERROR_DEPTH_EXCEEDED_VALUE: string = "[nested error depth exceeded]";

/** 嵌套 Error 指回自身展开链上某个祖先时的静态占位符；所属模块：infra/logger/serialization.ts。 */
export const LOGGER_CIRCULAR_ERROR_VALUE: string = "[circular error reference]";

/**
 * 线程内值级脱敏名单的容量上限：当前生效的 Telegram token 与各 agent 能力的 api_key，
 * 加上 config/dynamic/ 热重载替换下来的旧凭据；超出时丢弃最早退役的旧凭据。当前凭据恒排在
 * 旧凭据之前且不受上限截断。所属模块：infra/logger/serialization.ts。
 */
export const LOGGER_MAX_REDACTED_SECRETS: number = 128;

/** logger 单次 emit 最多展开的 Error 数，所有参数与嵌套分支共享预算。 */
export const LOGGER_MAX_ERROR_NODES: number = 64;

/** logger 单次 emit 最多读取的参数、Error 属性及 AggregateError 数组元素总数。 */
export const LOGGER_MAX_SERIALIZED_ITEMS: number = 256;

/** logger 单次 emit 的参数 JSON 最大 UTF-8 字节数，包含截断标记与数组结构。 */
export const LOGGER_MAX_SERIALIZED_BYTES: number = 64 * 1_024;

/** logger 超出展开或输出预算时的静态占位符，不包含被截断内容。 */
export const LOGGER_SERIALIZATION_LIMIT_VALUE: string = "[log serialization limit exceeded]";

/** 业务 Worker 单次转发给主线程的最大日志条数；所属模块：cache/perThread/logger.ts、infra/logger/forwarding.ts。 */
export const LOGGER_FORWARD_BATCH_MAX_MESSAGES: number = 32;

/** 每个业务 Worker 的已启用级别日志（`>= log_level`）转发 FIFO 最大消息数；越界只累计标量摘要，所属模块：cache/perThread/logger.ts。 */
export const LOGGER_FORWARD_MAX_PENDING_MESSAGES: number = 1_024;

/** 每个业务 Worker 的已启用级别日志（`>= log_level`）转发 FIFO 最大 JSON 序列化载荷字节数；所属模块：cache/perThread/logger.ts。 */
export const LOGGER_FORWARD_MAX_SERIALIZED_BYTES: number = 2 * 1_024 * 1_024;
