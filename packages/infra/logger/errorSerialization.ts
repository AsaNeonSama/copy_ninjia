/** 日志序列化中的 Error（含 AggregateError 与嵌套 cause）安全展开。 */

import {
  LOGGER_CIRCULAR_ERROR_VALUE,
  LOGGER_NESTED_ERROR_DEPTH_EXCEEDED_VALUE,
  LOGGER_NESTED_ERROR_MAX_DEPTH,
  LOGGER_SERIALIZATION_LIMIT_VALUE,
  LOGGER_UNSERIALIZABLE_VALUE,
} from "../../consts/logger";
import { REDACTED_SECRET } from "../../consts/redaction";
import type { LogRedactionSecrets } from "../../types/logger";
import { isSensitiveLogField, safeStringify } from "./redaction";

/** 单次日志 emit 中由 `errorSerialization` 消耗的展开预算切片。 */
export interface ErrorSerializationBudget {
  errors: number;
  items: number;
  readonly secrets: LogRedactionSecrets;
}

/** 正在展开的 `Error` 祖先链节点，用于深度上限判定与循环引用识别。 */
export interface ErrorExpansionFrame {
  readonly error: Error;
  readonly parent: ErrorExpansionFrame | null;
  readonly depth: number;
}

/**
 * `instanceof` 也可能触发 Proxy trap；失败时交给普通不可序列化对象路径。
 *
 * @param value 待判断是否为 `Error` 实例的任意值。
 * @returns 为 `Error` 实例且未抛出异常时返回该 `Error`，否则返回 `null`。
 */
export function asError(value: unknown): Error | null {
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

/**
 * 对无 `toJSON`、无访问器的普通标量对象或原语数组执行浅拷贝以断开原对象引用；
 * 遇到嵌套对象、BigInt、函数、访问器或 Proxy 抛错时返回 `undefined`，由调用方回落至 `safeStringify` 路径。
 *
 * @param value 待克隆的 Error 附属属性值。
 * @returns 断开引用的浅拷贝副本；不满足浅拷贝条件时返回 `undefined`。
 */
function cloneSafeErrorPropertyValue(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    if ("toJSON" in value) return undefined;
    if (Array.isArray(value)) {
      const length: number = value.length;
      const result: unknown[] = new Array<unknown>(length);
      for (let index: number = 0; index < length; index++) {
        const descriptor: PropertyDescriptor | undefined =
          Object.getOwnPropertyDescriptor(value, index);
        if (descriptor === undefined) {
          result[index] = null;
          continue;
        }
        if (!("value" in descriptor)) return undefined;
        const item: unknown = descriptor.value;
        if (item === undefined || item === null) {
          result[index] = null;
        } else if (typeof item === "boolean" || typeof item === "string") {
          result[index] = item;
        } else if (typeof item === "number") {
          result[index] = Number.isFinite(item) ? (item === 0 ? 0 : item) : null;
        } else {
          return undefined;
        }
      }
      return result;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys: string[] = Object.keys(value);
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      const descriptor: PropertyDescriptor | undefined =
        Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) return undefined;
      const propValue: unknown = descriptor.value;
      if (propValue === undefined || typeof propValue === "symbol") {
        if (isSensitiveLogField(key)) result[key] = REDACTED_SECRET;
        continue;
      }
      if (
        propValue === null ||
        typeof propValue === "boolean" ||
        typeof propValue === "string"
      ) {
        result[key] = propValue;
      } else if (typeof propValue === "number") {
        result[key] = Number.isFinite(propValue) ? (propValue === 0 ? 0 : propValue) : null;
      } else {
        return undefined;
      }
    }
    return result;
  } catch {
    return undefined;
  }
}

/**
 * 隔离序列化 Error 单个非 Error 附属属性值：普通标量容器通过浅拷贝断开引用，
 * 其余复杂或不可序列化值经 `safeStringify` 独立退化，不连累整条 Error 记录。
 *
 * @param value 待安全展开的非 Error 属性值。
 * @param budget 本次日志调用共享的展开预算与脱敏凭据。
 * @returns 可交给外层 `serializeArg` 统一脱敏序列化的安全值。
 */
function isolateErrorPropertyValue(
  value: unknown,
  budget: ErrorSerializationBudget
): unknown {
  const cloned: unknown = cloneSafeErrorPropertyValue(value);
  if (cloned !== undefined) return cloned;
  return JSON.parse(safeStringify(value, budget.secrets.replacer));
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
export function serializeError(
  error: Error,
  parent: ErrorExpansionFrame | null,
  budget: ErrorSerializationBudget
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
  budget: ErrorSerializationBudget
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
      own[key] = isolateErrorPropertyValue(value, budget);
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
function serializeNestedError(
  nested: Error,
  owner: ErrorExpansionFrame,
  budget: ErrorSerializationBudget
): unknown {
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
function serializeAggregateErrors(
  value: unknown,
  owner: ErrorExpansionFrame,
  budget: ErrorSerializationBudget
): unknown {
  try {
    if (!Array.isArray(value)) return isolateErrorPropertyValue(value, budget);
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
      if (element === undefined || element === null) {
        serialized[index] = null;
        continue;
      }
      if (typeof element === "boolean" || typeof element === "string") {
        serialized[index] = element;
        continue;
      }
      if (typeof element === "number") {
        serialized[index] = Number.isFinite(element) ? (element === 0 ? 0 : element) : null;
        continue;
      }
      const nested: Error | null = asError(element);
      serialized[index] = nested !== null
        ? serializeNestedError(nested, owner, budget)
        : isolateErrorPropertyValue(element, budget);
    }
    return serialized;
  } catch {
    return LOGGER_UNSERIALIZABLE_VALUE;
  }
}
