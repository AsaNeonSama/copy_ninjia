/** 日志参数的线程内严格序列化与凭据脱敏；不负责输出或跨线程传输。 */

import {
  adDetectAgentConfigCache,
  agentDeploymentConfigCache,
  botConfigCache,
} from "../../cache/perThread/config";
import { loggerSecretsMemo } from "../../cache/perThread/logger";
import {
  LOGGER_CIRCULAR_ERROR_VALUE,
  LOGGER_MAX_ERROR_NODES,
  LOGGER_MAX_REDACTED_SECRETS,
  LOGGER_MAX_SERIALIZED_BYTES,
  LOGGER_MAX_SERIALIZED_ITEMS,
  LOGGER_NESTED_ERROR_DEPTH_EXCEEDED_VALUE,
  LOGGER_NESTED_ERROR_MAX_DEPTH,
  LOGGER_SERIALIZATION_LIMIT_VALUE,
  LOGGER_UNSERIALIZABLE_VALUE,
} from "../../consts/logger";
import {
  createLogRedactionReplacer,
  redactSensitiveFieldsInText,
  safeStringify,
} from "./redaction";
import { redactSecretsInText } from "../../libs/redaction";
import { jsonSerializedBytes, jsonTextSerializedBytes } from "../../libs/jsonBytes";
import type { AdDetectAgentConfig, AgentDeploymentConfig, BotConfig } from "../../types/config";
import type { LogRedactionSecrets, LoggerSecretsSnapshot } from "../../types/logger";

/** 单条日志已脱敏参数列表及其精确 JSON 序列化 UTF-8 字节数（含外层 `[]` 与逗号）。 */
export interface SerializedLogArgsResult {
  /** 已脱敏且断开原对象引用的参数数组。 */
  readonly args: unknown[];
  /** `JSON.stringify(args)` 的精确 UTF-8 字节数。 */
  readonly argsBytes: number;
}

/** 截断占位符 `LOGGER_SERIALIZATION_LIMIT_VALUE` 的 JSON UTF-8 字节数（模块加载时算一次）。 */
const LOGGER_SERIALIZATION_LIMIT_BYTES: number = jsonSerializedBytes(
  LOGGER_SERIALIZATION_LIMIT_VALUE
);

/** 一次 emit 内共享的展开预算，调用结束即丢弃，不保存到线程缓存。 */
interface SerializationBudget {
  errors: number;
  items: number;
  /** 最近一次 `serializeArg` / `serializeArgSafely` 已知的精确 UTF-8 JSON 字节数；未知时为 `-1`。 */
  lastArgBytes: number;
  readonly secrets: LogRedactionSecrets;
}

/** 单条日志扣除数组括号、最后一个逗号与截断占位符后的初始剩余字节预算（模块加载时算一次）。 */
const LOGGER_SERIALIZED_INITIAL_REMAINING_BYTES: number =
  LOGGER_MAX_SERIALIZED_BYTES - LOGGER_SERIALIZATION_LIMIT_BYTES - 3;

/** `LOGGER_UNSERIALIZABLE_VALUE` 的 JSON 序列化 UTF-8 字节数（模块加载时算一次）。 */
const LOGGER_UNSERIALIZABLE_BYTES: number = jsonSerializedBytes(LOGGER_UNSERIALIZABLE_VALUE);

/**
 * 本次调用要脱敏的敏感值，每条日志取一次。Telegram 与 agent loader 把成功结果
 * 放在线程内 holder，logger 只读取已有快照，不触发同步文件 I/O。
 *
 * 文本凭据、JSON 转义片段与遍历回调按三个 holder 的对象身份记忆化（三个 holder 见
 * cache/perThread/config.ts，记忆见 cache/perThread/logger.ts 的 loggerSecretsMemo）。
 * 配置身份未变时复用只读快照；身份变化（热重载替换快照）
 * 时，上一份名单里不再生效的旧凭据排在当前凭据之后继续脱敏。总量受
 * LOGGER_MAX_REDACTED_SECRETS 限制，封顶时丢弃最早退役的。
 *
 * @returns 当前线程生效的日志脱敏凭据快照（含原文列表、JSON 转义列表与 replacer 回调）。
 */
function currentSecrets(): LogRedactionSecrets {
  const telegram: BotConfig | null = botConfigCache.current;
  const adDetect: AdDetectAgentConfig | null = adDetectAgentConfigCache.current;
  const agent: AgentDeploymentConfig | null = agentDeploymentConfigCache.current;
  const previous: LoggerSecretsSnapshot | null = loggerSecretsMemo.current;
  if (
    previous?.telegram === telegram &&
    previous.adDetect === adDetect && previous.agent === agent
  ) return previous;

  const secrets: string[] = [];
  const telegramToken: string | undefined = telegram?.botToken;
  if (telegramToken !== undefined) secrets.push(telegramToken);
  const miniAppPassword: string | undefined = telegram?.miniApp?.password;
  if (miniAppPassword !== undefined) secrets.push(miniAppPassword);
  if (adDetect !== null) secrets.push(adDetect.apiKey);
  if (agent !== null) {
    secrets.push(agent.text.apiKey, agent.summary.apiKey, agent.media.apiKey);
    if (agent.image !== undefined) secrets.push(agent.image.apiKey);
    if (agent.tts !== undefined) secrets.push(agent.tts.apiKey);
    if (agent.webSearch !== undefined) secrets.push(agent.webSearch.apiKey);
  }
  if (previous !== null) {
    for (const secret of previous.text) {
      if (secrets.length >= LOGGER_MAX_REDACTED_SECRETS) break;
      if (!secrets.includes(secret)) secrets.push(secret);
    }
  }
  const jsonSecrets: string[] = [];
  let minJsonSecretLength: number = Number.POSITIVE_INFINITY;
  for (const secret of secrets) {
    const escaped: string = JSON.stringify(secret).slice(1, -1);
    jsonSecrets.push(escaped);
    if (escaped.length < minJsonSecretLength) {
      minJsonSecretLength = escaped.length;
    }
  }
  const snapshot: LoggerSecretsSnapshot = {
    text: secrets,
    json: jsonSecrets,
    minJsonSecretLength,
    replacer: createLogRedactionReplacer(secrets),
    telegram,
    adDetect,
    agent,
  };
  loggerSecretsMemo.current = snapshot;
  return snapshot;
}

/**
 * 把已经过字面凭据替换的 JSON 文本解析为断开引用的 JS 值；文本已被替换破坏合法性时按原文保留。
 *
 * @param redacted 经 `redactSecretsInText` 处理后的 JSON 片段。
 * @returns 解析出的 JSON 值或退化文本。
 */
function parseRedactedJson(redacted: string): unknown {
  try {
    return JSON.parse(redacted);
  } catch {
    return redacted;
  }
}

/**
 * 把 JSON 形态为纯 ASCII 原语字面量（`null`、`true`、`false` 或有限数字）的日志参数做脱敏并记录精确字节数；
 * 最短 JSON 凭据长度大于字面量长度时直接免扫描返回。
 *
 * @param value 已规范化（不含 `-0`）的原始值。
 * @param text 该值的标准 ASCII JSON 字面量文本。
 * @param budget 本次日志调用共享的展开预算与脱敏凭据。
 * @returns 已脱敏且可安全 JSON 序列化的值。
 */
function serializePrimitiveLiteral(
  value: null | boolean | number,
  text: string,
  budget: SerializationBudget
): unknown {
  const secrets: LogRedactionSecrets = budget.secrets;
  if (secrets.minJsonSecretLength > text.length) {
    budget.lastArgBytes = text.length;
    return value;
  }
  const redacted: string = redactSecretsInText(text, secrets.json);
  if (redacted === text) {
    budget.lastArgBytes = text.length;
    return value;
  }
  return parseRedactedJson(redacted);
}

/**
 * 把任意日志参数转成可 JSON 序列化的值。Error（含 GrammyError 等子类）
 * 由 serializeError 展开。字段名与字符串值由 JSON 序列化回调脱敏，
 * 已登记凭据同时在整份 JSON 文本内替换，覆盖对象键与跨 JSON 边界的匹配。
 *
 * @param arg 单个待序列化并脱敏的原始日志参数。
 * @param budget 本次日志调用共享的节点/条目展开预算与脱敏凭据。
 * @returns 已完成脱敏且可安全 JSON 序列化的值。
 */
function serializeArg(arg: unknown, budget: SerializationBudget): unknown {
  const secrets: LogRedactionSecrets = budget.secrets;
  if (typeof arg === "string") {
    return redactSensitiveFieldsInText(redactSecretsInText(arg, secrets.text));
  }
  if (
    arg === null ||
    arg === undefined ||
    typeof arg === "symbol" ||
    (typeof arg === "function" && !("toJSON" in arg))
  ) {
    return serializePrimitiveLiteral(null, "null", budget);
  }
  if (typeof arg === "boolean") {
    return serializePrimitiveLiteral(arg, arg ? "true" : "false", budget);
  }
  if (typeof arg === "number") {
    if (!Number.isFinite(arg)) {
      return serializePrimitiveLiteral(null, "null", budget);
    }
    const normalized: number = arg === 0 ? 0 : arg;
    return serializePrimitiveLiteral(normalized, String(normalized), budget);
  }

  const error: Error | null = asError(arg);
  const serializable: unknown = error !== null
    ? serializeError(error, null, budget)
    : arg;

  const rawJson: string = safeStringify(serializable, secrets.replacer);
  const redacted: string = redactSecretsInText(rawJson, secrets.json);
  // 脱敏是对整份 JSON 文本做字面替换，结果可能不是合法 JSON；解析失败时按带引号回退串重新计字节。
  try {
    const parsed: unknown = JSON.parse(redacted);
    if (redacted === rawJson) {
      budget.lastArgBytes = jsonTextSerializedBytes(redacted);
    }
    return parsed;
  } catch {
    return redacted;
  }
}

/**
 * `instanceof` 也可能触发 Proxy trap；失败时交给普通不可序列化对象路径。
 *
 * @param value 待判断是否为 `Error` 实例的任意值。
 * @returns 为 `Error` 实例且未抛出异常时返回该 `Error`，否则返回 `null`。
 */
function asError(value: unknown): Error | null {
  try {
    return value instanceof Error ? value : null;
  } catch {
    return null;
  }
}

/**
 * Error 的核心字段也允许被子类或 Proxy 改成访问器；读取失败只降级该字段。
 *
 * @param error 待读取属性的 `Error` 实例。
 * @param key 待读取的核心字符串字段名（`"name"`、`"message"` 或 `"stack"`）。
 * @param fallback 属性非字符串或读取抛出异常时的回退值。
 * @returns 读取到的字符串字段值或 `fallback`。
 */
function readErrorString(
  error: Error,
  key: "name" | "message" | "stack",
  fallback: string | undefined
): string | undefined {
  try {
    const value: unknown = error[key];
    return typeof value === "string" ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * `instanceof AggregateError` 同样可能触发 Proxy trap；失败时按普通 Error 处理。
 *
 * @param error 待检查的 `Error` 实例。
 * @returns 确认为 `AggregateError` 实例时返回 `true`，否则返回 `false`。
 */
function isAggregateError(error: Error): boolean {
  try {
    return error instanceof AggregateError;
  } catch {
    return false;
  }
}

/** 正在展开的 `Error` 祖先链节点，用于深度上限判定与循环引用识别。 */
interface ErrorExpansionFrame {
  readonly error: Error;
  readonly parent: ErrorExpansionFrame | null;
  readonly depth: number;
}

/**
 * 把一个 Error 展开为 name/message/stack 加 ownErrorProperties 的结果。
 * `parent` 是它的展开链父节点，顶层 Error 传 null。
 *
 * @param error 待展开的 `Error` 实例。
 * @param parent 外层 `Error` 展开栈帧；顶层 `Error` 为 `null`。
 * @param budget 本次日志调用共享的展开预算与脱敏凭据。
 * @returns 展开后的普通对象字典；预算耗尽时返回截断占位字符串。
 */
function serializeError(
  error: Error,
  parent: ErrorExpansionFrame | null,
  budget: SerializationBudget
): Record<string, unknown> | string {
  if (budget.errors === 0) return LOGGER_SERIALIZATION_LIMIT_VALUE;
  budget.errors--;
  return {
    name: readErrorString(error, "name", "Error"),
    message: readErrorString(error, "message", LOGGER_UNSERIALIZABLE_VALUE),
    stack: readErrorString(error, "stack", undefined),
    ...ownErrorProperties(error, parent, budget),
  };
}

/**
 * Error 自有的可枚举属性（GrammyError.payload、Bun fetch 的 code/path 等），外加
 * 不可枚举的 `cause` 与 AggregateError 的 `errors`。只读取数据描述符，不执行 getter。
 * 值为 Error 的字段、`cause` 与 `errors` 数组中的 Error 元素经 serializeNestedError
 * 递归展开；其余值逐个属性独立降级，某个值不可序列化（循环引用、BigInt）时只让它
 * 自己退化成字符串，不连累整条记录；降级结果作为该属性的值保存，不展开进对象。
 *
 * 累加对象用 `Object.create(null)`（无原型），键名 `__proto__` 作为普通字段保留。
 *
 * @param error 待提取自有属性的 `Error` 实例。
 * @param parent 外层 `Error` 展开栈帧；顶层 `Error` 为 `null`。
 * @param budget 本次日志调用共享的展开预算与脱敏凭据。
 * @returns 包含已序列化自有属性的无原型字典对象。
 */
function ownErrorProperties(
  error: Error,
  parent: ErrorExpansionFrame | null,
  budget: SerializationBudget
): Record<string, unknown> {
  const own: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = Object.getOwnPropertyDescriptors(error);
  } catch {
    return own;
  }
  const aggregate: boolean = isAggregateError(error);
  let frame: ErrorExpansionFrame | null = null;
  for (const [key, descriptor] of Object.entries(descriptors)) {
    const aggregateErrors: boolean = aggregate && key === "errors";
    if (!descriptor.enumerable && key !== "cause" && !aggregateErrors) continue;
    if (budget.items === 0) {
      own[key] = LOGGER_SERIALIZATION_LIMIT_VALUE;
      break;
    }
    budget.items--;
    if (!("value" in descriptor)) {
      own[key] = LOGGER_UNSERIALIZABLE_VALUE;
      continue;
    }
    const value: unknown = descriptor.value;
    if (value === undefined) continue;
    if (value === null || typeof value === "boolean" || typeof value === "string") {
      own[key] = value;
      continue;
    }
    if (typeof value === "number") {
      own[key] = Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
      continue;
    }
    const nested: Error | null = asError(value);
    if (nested === null && !aggregateErrors) {
      own[key] = JSON.parse(safeStringify(value, budget.secrets.replacer));
      continue;
    }
    frame ??= {
      error,
      parent,
      depth: parent === null ? 0 : parent.depth + 1,
    };
    own[key] = nested !== null
      ? serializeNestedError(nested, frame, budget)
      : serializeAggregateErrors(value, frame, budget);
  }
  return own;
}

/**
 * 展开 `owner` 的一个嵌套 Error。超过 LOGGER_NESTED_ERROR_MAX_DEPTH，或它已经在
 * 展开链上（循环引用）时返回静态占位符。
 *
 * @param nested 待展开的嵌套 `Error` 实例。
 * @param owner 持有该嵌套 `Error` 的外层展开栈帧。
 * @param budget 本次日志调用共享的展开预算与脱敏凭据。
 * @returns 展开后的嵌套错误对象，或深度越界/循环引用静态占位符。
 */
function serializeNestedError(nested: Error, owner: ErrorExpansionFrame, budget: SerializationBudget): unknown {
  if (owner.depth >= LOGGER_NESTED_ERROR_MAX_DEPTH) {
    return LOGGER_NESTED_ERROR_DEPTH_EXCEEDED_VALUE;
  }
  for (
    let ancestor: ErrorExpansionFrame | null = owner;
    ancestor !== null;
    ancestor = ancestor.parent
  ) {
    if (ancestor.error === nested) return LOGGER_CIRCULAR_ERROR_VALUE;
  }
  return serializeError(nested, owner, budget);
}

/**
 * AggregateError 的 `errors`：数组按下标逐个读取数据描述符，Error 元素递归展开，
 * 其余元素按 JSON 语义降级（空洞与 undefined 为 null，访问器为占位符）；
 * 非数组值按普通字段处理。读取失败只降级这一个字段。
 *
 * @param value `AggregateError.errors` 字段的原始值。
 * @param owner 当前 `AggregateError` 的展开栈帧。
 * @param budget 本次日志调用共享的展开预算与脱敏凭据。
 * @returns 逐元素安全展开后的数组或降级值。
 */
function serializeAggregateErrors(value: unknown, owner: ErrorExpansionFrame, budget: SerializationBudget): unknown {
  try {
    if (!Array.isArray(value)) return JSON.parse(safeStringify(value, budget.secrets.replacer));
    const length: number = value.length;
    const serialized: unknown[] = [];
    for (let index: number = 0; index < length; index++) {
      if (budget.items === 0) {
        serialized.push(LOGGER_SERIALIZATION_LIMIT_VALUE);
        break;
      }
      budget.items--;
      const descriptor: PropertyDescriptor | undefined =
        Object.getOwnPropertyDescriptor(value, index);
      if (descriptor === undefined) {
        serialized[index] = null;
        continue;
      }
      if (!("value" in descriptor)) {
        serialized[index] = LOGGER_UNSERIALIZABLE_VALUE;
        continue;
      }
      const element: unknown = descriptor.value;
      const nested: Error | null = asError(element);
      serialized[index] = nested !== null
        ? serializeNestedError(nested, owner, budget)
        : JSON.parse(safeStringify(element, budget.secrets.replacer));
    }
    return serialized;
  } catch {
    return LOGGER_UNSERIALIZABLE_VALUE;
  }
}

/**
 * 单个参数的任何意外失败只降级该参数。
 *
 * @param arg 单个待序列化的日志参数。
 * @param budget 本次日志调用共享的展开预算与脱敏凭据。
 * @returns 序列化并脱敏后的值；发生异常时返回 `LOGGER_UNSERIALIZABLE_VALUE`。
 */
function serializeArgSafely(
  arg: unknown,
  budget: SerializationBudget
): unknown {
  try {
    return serializeArg(arg, budget);
  } catch {
    budget.lastArgBytes = LOGGER_UNSERIALIZABLE_BYTES;
    return LOGGER_UNSERIALIZABLE_VALUE;
  }
}

/**
 * 每次 emit 共用配置快照与展开预算，同时返回已脱敏参数列表及其精确 JSON UTF-8 字节数，
 * 供主线程诊断通道与 Worker 日志转发直接复用字节统计而免除二次 `JSON.stringify`。
 *
 * @param args 传给日志接口的原始参数列表。
 * @returns 已脱敏参数数组及对应的 `JSON.stringify(args)` 精确 UTF-8 字节数。
 */
export function serializeLogArgsWithBytes(args: readonly unknown[]): SerializedLogArgsResult {
  const secrets: LogRedactionSecrets = currentSecrets();
  const budget: SerializationBudget = {
    errors: LOGGER_MAX_ERROR_NODES,
    items: LOGGER_MAX_SERIALIZED_ITEMS,
    lastArgBytes: -1,
    secrets,
  };
  const serialized: unknown[] = [];
  // 为数组括号、最后一个逗号和截断标记预留空间。
  let remainingBytes: number = LOGGER_SERIALIZED_INITIAL_REMAINING_BYTES;
  // 空数组 `[]` 为 2 字节；首项贡献 `argBytes`，后续每项贡献 `,` + `argBytes`。
  let argsBytes: number = 2;
  for (const arg of args) {
    if (budget.items === 0) {
      argsBytes += (serialized.length === 0 ? 0 : 1) + LOGGER_SERIALIZATION_LIMIT_BYTES;
      serialized.push(LOGGER_SERIALIZATION_LIMIT_VALUE);
      break;
    }
    budget.items--;
    budget.lastArgBytes = -1;
    const value: unknown = serializeArgSafely(arg, budget);
    const argBytes: number =
      budget.lastArgBytes >= 0 ? budget.lastArgBytes : jsonSerializedBytes(value);
    const bytes: number = argBytes + 1;
    if (bytes > remainingBytes) {
      argsBytes += (serialized.length === 0 ? 0 : 1) + LOGGER_SERIALIZATION_LIMIT_BYTES;
      serialized.push(LOGGER_SERIALIZATION_LIMIT_VALUE);
      break;
    }
    argsBytes += (serialized.length === 0 ? 0 : 1) + argBytes;
    serialized.push(value);
    remainingBytes -= bytes;
  }
  return { args: serialized, argsBytes };
}

/**
 * 每次 emit 共用配置快照与展开预算，输出只包含已脱敏值及显式截断标记。
 *
 * @param args 传给日志接口的原始参数列表。
 * @returns 经严格脱敏、错误展开与字节/条目预算截断后的可序列化参数数组。
 */
export function serializeLogArgs(args: readonly unknown[]): unknown[] {
  return serializeLogArgsWithBytes(args).args;
}
