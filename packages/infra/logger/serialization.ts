/** 日志参数的线程内严格序列化与凭据脱敏；不负责输出或跨线程传输。 */

import {
  adDetectAgentConfigCache,
  agentDeploymentConfigCache,
  botConfigCache,
} from "../../cache/perThread/config";
import { loggerSecretsMemo } from "../../cache/perThread/logger";
import {
  LOGGER_MAX_ERROR_NODES,
  LOGGER_MAX_REDACTED_SECRETS,
  LOGGER_MAX_SERIALIZED_BYTES,
  LOGGER_MAX_SERIALIZED_ITEMS,
  LOGGER_SERIALIZATION_LIMIT_VALUE,
  LOGGER_UNSERIALIZABLE_VALUE,
} from "../../consts/logger";
import { REDACTED_SECRET } from "../../consts/redaction";
import { jsonSerializedBytes, jsonTextSerializedBytes } from "../../libs/jsonBytes";
import { redactSecretsInText } from "../../libs/redaction";
import type { AdDetectAgentConfig, AgentDeploymentConfig, BotConfig } from "../../types/config";
import type { LogRedactionSecrets, LoggerSecretsSnapshot } from "../../types/logger";
import { asError, serializeError } from "./errorSerialization";
import type { ErrorSerializationBudget } from "./errorSerialization";
import {
  createLogRedactionReplacer,
  isSensitiveLogField,
  redactSensitiveFieldsInText,
  safeStringify,
} from "./redaction";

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

/** 单条日志扣除数组括号、最后一个逗号与截断占位符后的初始剩余字节预算（模块加载时算一次）。 */
const LOGGER_SERIALIZED_INITIAL_REMAINING_BYTES: number =
  LOGGER_MAX_SERIALIZED_BYTES - LOGGER_SERIALIZATION_LIMIT_BYTES - 3;

/** `LOGGER_UNSERIALIZABLE_VALUE` 的 JSON 序列化 UTF-8 字节数（模块加载时算一次）。 */
const LOGGER_UNSERIALIZABLE_BYTES: number = jsonSerializedBytes(LOGGER_UNSERIALIZABLE_VALUE);

/** `REDACTED_SECRET` 的 JSON 序列化 UTF-8 字节数（模块加载时算一次）。 */
const REDACTED_SECRET_JSON_BYTES: number = jsonSerializedBytes(REDACTED_SECRET);

/** 一次 emit 内共享的展开预算，调用结束即丢弃，不保存到线程缓存。 */
interface SerializationBudget extends ErrorSerializationBudget {
  /** 最近一次 `serializeArg` / `serializeArgSafely` 已知的精确 UTF-8 JSON 字节数；未知时为 `-1`。 */
  lastArgBytes: number;
}

/**
 * 字符串的 JSON 编码形态分类：
 * - `0`：纯可打印 ASCII 且不含 `"` 与 `\`（`JSON.stringify` 恒不转义，UTF-8 字节数恒为 `length + 2`）；
 * - `1`：含非 ASCII 字符但无控制字符、`"`、`\` 或孤立代理项（`JSON.stringify` 不引入转义序列）；
 * - `2`：含控制字符（`< 0x20`）、`"`、`\` 或代理项（存在转义或需按通用 JSON 文本路径处理）。
 */
type JsonStringClass = 0 | 1 | 2;

/**
 * 分类字符串的 JSON 转义与 ASCII 形态，供普通标量对象快路径复用以保证精确字节数与脱敏等价。
 *
 * @param text 待分类的字符串。
 * @returns 字符串的 JSON 编码形态分类（`0`、`1` 或 `2`）。
 */
function classifyJsonString(text: string): JsonStringClass {
  let hasNonAscii: boolean = false;
  for (let index: number = 0; index < text.length; index++) {
    const code: number = text.charCodeAt(index);
    if (code < 0x20 || code === 0x22 || code === 0x5c) return 2;
    if (code > 0x7f) {
      // 孤立或普通 UTF-16 代理项统一归 2，规避孤立代理项的 `\uXXXX` JSON 转义边界。
      if (code >= 0xd800 && code <= 0xdfff) return 2;
      hasNonAscii = true;
    }
  }
  return hasNonAscii ? 1 : 0;
}

/**
 * 判断单条 JSON 转义后的凭据是否可能跨 JSON 对象结构边界、转义边界或命中 `REDACTED_SECRET` 子串：
 * - 含 `{`、`}`、`"`、`,`、`\` 或以 `:` 开头时可能跨 JSON 边界或转义序列匹配，快路径必须退回慢路径；
 * - 凭据内部（非首字符）出现 `:` 且不含 `"`（如 Telegram Bot Token `<id>:<hash>`）时，由于对象结构冒号
 *   左侧恒为 `"`，数学上不可能跨结构边界匹配，快路径仍保持安全；
 * - 为 `REDACTED_SECRET` 子串时（如 `"REDACTED"`）整串脱敏会二次改写占位符，同样退回慢路径。
 *
 * @param escaped `JSON.stringify(secret).slice(1, -1)` 得到的转义凭据片段。
 * @returns 存在快路径不可等价处理的凭据特征时返回 `true`。
 */
function isFastPathUnsafeJsonSecret(escaped: string): boolean {
  if (escaped.length === 0 || escaped.charCodeAt(0) === 0x3a) return true;
  if (REDACTED_SECRET.includes(escaped)) return true;
  for (let index: number = 0; index < escaped.length; index++) {
    const code: number = escaped.charCodeAt(index);
    if (
      code === 0x7b ||
      code === 0x7d ||
      code === 0x22 ||
      code === 0x2c ||
      code === 0x5c
    ) {
      return true;
    }
  }
  return false;
}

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
  let minTextSecretLength: number = Number.POSITIVE_INFINITY;
  let minJsonSecretLength: number = Number.POSITIVE_INFINITY;
  let hasFastPathUnsafeSecret: boolean = false;
  for (const secret of secrets) {
    if (secret.length > 0 && secret.length < minTextSecretLength) {
      minTextSecretLength = secret.length;
    }
    const escaped: string = JSON.stringify(secret).slice(1, -1);
    jsonSecrets.push(escaped);
    if (escaped.length < minJsonSecretLength) {
      minJsonSecretLength = escaped.length;
    }
    if (!hasFastPathUnsafeSecret && isFastPathUnsafeJsonSecret(escaped)) {
      hasFastPathUnsafeSecret = true;
    }
  }
  const snapshot: LoggerSecretsSnapshot = {
    text: secrets,
    json: jsonSecrets,
    minTextSecretLength,
    minJsonSecretLength,
    hasFastPathUnsafeSecret,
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
 * 普通标量对象单趟脱敏与精确 UTF-8 字节核算快路径：
 * - 仅接受原型为 `Object.prototype` 或 `null`、不含 `toJSON`（含原型链）、全部自有可枚举属性均为数据描述符
 *   且字段值均为标量的对象；遇到任意嵌套对象、数组、函数、BigInt、访问器、`__proto__` 键或 Proxy 异常均返回
 *   `undefined` 交回慢路径；
 * - 凭据表存在结构/转义风险凭据，或任一原语字面量命中 `secrets.json`，或存在凭据时字符串含转义/代理项，
 *   均返回 `undefined` 交回慢路径保证逐字节与脱敏等价；
 * - 正常命中时就地累加精确 `budget.lastArgBytes`（键脱敏碰撞时置 `-1` 由调用方按结果重算）。
 *
 * @param arg 待检查并序列化的候选对象参数。
 * @param budget 本次日志调用共享的展开预算与脱敏凭据。
 * @returns 命中快路径时返回已脱敏且断开引用的新对象；不满足快路径条件时返回 `undefined`。
 */
function trySerializePlainScalarObject(
  arg: object,
  budget: SerializationBudget
): Record<string, unknown> | undefined {
  const secrets: LogRedactionSecrets = budget.secrets;
  if (secrets.hasFastPathUnsafeSecret) return undefined;

  let keys: string[];
  try {
    const proto: unknown = Object.getPrototypeOf(arg);
    if (proto !== Object.prototype && proto !== null) return undefined;
    if ((arg as { readonly toJSON?: unknown }).toJSON !== undefined) return undefined;
    keys = Object.keys(arg);
  } catch {
    return undefined;
  }

  const out: Record<string, unknown> = {};
  const hasSecrets: boolean = secrets.text.length > 0;
  const minTextSecretLength: number = secrets.minTextSecretLength;
  const minJsonSecretLength: number = secrets.minJsonSecretLength;
  let totalBytes: number = 2;
  let emittedCount: number = 0;
  let anyKeyRedacted: boolean = false;
  let hasKeyCollision: boolean = false;

  for (const key of keys) {
    if (key === "__proto__") return undefined;
    let descriptor: PropertyDescriptor | undefined;
    let rawValue: unknown;
    try {
      descriptor = Object.getOwnPropertyDescriptor(arg, key);
      if (descriptor === undefined || !("value" in descriptor)) return undefined;
      rawValue = descriptor.value;
    } catch {
      return undefined;
    }
    if (
      (typeof rawValue === "object" && rawValue !== null) ||
      typeof rawValue === "bigint" ||
      typeof rawValue === "function"
    ) {
      return undefined;
    }

    const sensitiveKey: boolean = isSensitiveLogField(key);
    if (!sensitiveKey && (rawValue === undefined || typeof rawValue === "symbol")) {
      continue;
    }

    const rawKeyClass: JsonStringClass = classifyJsonString(key);
    if (hasSecrets && rawKeyClass === 2) return undefined;
    const redactedKey: string =
      key.length >= minTextSecretLength ? redactSecretsInText(key, secrets.text) : key;
    if (redactedKey !== key) {
      if (redactedKey === "__proto__") return undefined;
      anyKeyRedacted = true;
    }
    if (anyKeyRedacted && Object.hasOwn(out, redactedKey)) {
      hasKeyCollision = true;
    }
    let keyBytes: number;
    if (redactedKey === key) {
      keyBytes = rawKeyClass === 0 ? key.length + 2 : jsonSerializedBytes(key);
    } else {
      const redactedKeyClass: JsonStringClass = classifyJsonString(redactedKey);
      keyBytes = redactedKeyClass === 0 ? redactedKey.length + 2 : jsonSerializedBytes(redactedKey);
    }

    let outValue: unknown;
    let valBytes: number;
    if (sensitiveKey) {
      outValue = REDACTED_SECRET;
      valBytes = REDACTED_SECRET_JSON_BYTES;
    } else if (typeof rawValue === "string") {
      const afterSecrets: string =
        rawValue.length >= minTextSecretLength
          ? redactSecretsInText(rawValue, secrets.text)
          : rawValue;
      let finalStr: string = redactSensitiveFieldsInText(afterSecrets);
      if (finalStr !== rawValue && finalStr.length >= minTextSecretLength) {
        finalStr = redactSecretsInText(finalStr, secrets.text);
      }
      const valClass: JsonStringClass = classifyJsonString(finalStr);
      if (hasSecrets && valClass === 2) return undefined;
      outValue = finalStr;
      valBytes = valClass === 0 ? finalStr.length + 2 : jsonSerializedBytes(finalStr);
    } else if (rawValue === null) {
      if (minJsonSecretLength <= 4 && redactSecretsInText("null", secrets.json) !== "null") {
        return undefined;
      }
      outValue = null;
      valBytes = 4;
    } else if (typeof rawValue === "boolean") {
      const literal: string = rawValue ? "true" : "false";
      if (
        minJsonSecretLength <= literal.length &&
        redactSecretsInText(literal, secrets.json) !== literal
      ) {
        return undefined;
      }
      outValue = rawValue;
      valBytes = literal.length;
    } else {
      const numericValue: number = rawValue as number;
      if (!Number.isFinite(numericValue)) {
        if (minJsonSecretLength <= 4 && redactSecretsInText("null", secrets.json) !== "null") {
          return undefined;
        }
        outValue = null;
        valBytes = 4;
      } else {
        const normalized: number = numericValue === 0 ? 0 : numericValue;
        const literal: string = String(normalized);
        if (
          minJsonSecretLength <= literal.length &&
          redactSecretsInText(literal, secrets.json) !== literal
        ) {
          return undefined;
        }
        outValue = normalized;
        valBytes = literal.length;
      }
    }

    out[redactedKey] = outValue;
    totalBytes += (emittedCount === 0 ? 0 : 1) + keyBytes + 1 + valBytes;
    emittedCount++;
  }

  budget.lastArgBytes = hasKeyCollision ? -1 : totalBytes;
  return out;
}

/**
 * 把任意日志参数转成可 JSON 序列化的值。普通标量对象优先走单趟快路径；Error（含 GrammyError 等子类）
 * 由 `errorSerialization.ts` 的 `serializeError` 展开。其余对象与复杂结构经 `safeStringify` +
 * 整份 JSON 文本脱敏兜底，覆盖跨 JSON 边界与特殊转义匹配。
 *
 * @param arg 单个待序列化并脱敏的原始日志参数。
 * @param budget 本次日志调用共享的节点/条目展开预算与脱敏凭据。
 * @returns 已完成脱敏且可安全 JSON 序列化的值。
 */
function serializeArg(arg: unknown, budget: SerializationBudget): unknown {
  const secrets: LogRedactionSecrets = budget.secrets;
  if (typeof arg === "string") {
    const afterSecrets: string =
      arg.length >= secrets.minTextSecretLength ? redactSecretsInText(arg, secrets.text) : arg;
    return redactSensitiveFieldsInText(afterSecrets);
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
  if (error === null && typeof arg === "object" && !Array.isArray(arg)) {
    const fastPlain: Record<string, unknown> | undefined =
      trySerializePlainScalarObject(arg, budget);
    if (fastPlain !== undefined) return fastPlain;
  }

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
 * 供主线程诊断通道与 Worker 日志转发直接消费字节统计。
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
