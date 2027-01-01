import { lstat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { isErrno } from "./errno";
import { daysInGregorianMonth } from "./gregorianCalendar";

/**
 * 不可信部署输入的安全错误。消息只包含来源、字段路径和期望形态，不携带
 * 实际值或底层异常。
 */
export class InputValidationError extends Error {
  constructor(sourcePath: string, fieldPath: string, expected: string) {
    super(`${sourcePath}: ${fieldPath} must be ${expected}.`);
    this.name = "InputValidationError";
  }
}

/**
 * 抛出统一的安全输入错误；返回 never 便于解码分支直接收窄类型。
 * @param sourcePath 输入文件或数据来源标识。
 * @param fieldPath 校验失败的字段路径。
 * @param expected 字段期望形态的英文描述。
 */
export function invalidInput(
  sourcePath: string,
  fieldPath: string,
  expected: string
): never {
  throw new InputValidationError(sourcePath, fieldPath, expected);
}

/** 解码字段所在的输入来源与对象路径；原语报错时拼成 `<path>.<key>`。 */
export interface InputFieldContext {
  /** 输入文件或数据来源路径。 */
  readonly source: string;
  /** 当前对象在根文档中的字段路径。 */
  readonly path: string;
}

/**
 * 以字段上下文的来源与路径抛出统一的安全输入错误；返回 never 便于解码分支直接收窄类型。
 * @param context 字段的来源文件与 JSONPath 上下文。
 * @param expected 字段期望形态的英文描述。
 */
export function invalidInputAt(
  context: InputFieldContext,
  expected: string
): never {
  return invalidInput(context.source, context.path, expected);
}

/**
 * 派生子字段的输入校验上下文（`<context.path>.<key>`）。
 * @param context 父级对象的输入来源与字段路径上下文。
 * @param key 子属性名称。
 * @returns 指向子属性的新输入字段上下文。
 */
export function childInputFieldContext(
  context: InputFieldContext,
  key: string
): InputFieldContext {
  return { source: context.source, path: `${context.path}.${key}` };
}

/**
 * 判定未知值是否为非负安全整数（供 token 计数、时间戳等严格领域解码共用）。
 * @param value 待校验的候选值。
 * @returns 为非负安全整数时返回 `true`，否则返回 `false`。
 */
export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 解码必填非空字符串：返回去掉首尾空白后的值；不是字符串或去掉后为空即拒绝。
 * @param value 待校验的原始字段值。
 * @param fieldPath 字段在文档中的路径。
 * @param sourcePath 输入文件或数据来源路径。
 * @returns 去掉首尾空白后的非空字符串。
 */
export function requiredString(value: unknown, fieldPath: string, sourcePath: string): string {
  const text: string = typeof value === "string" ? value.trim() : "";
  if (text.length === 0) return invalidInput(sourcePath, fieldPath, "a non-empty string");
  return text;
}

/**
 * 读取对象上的可选布尔字段：缺省为 undefined，存在但不是布尔即拒绝。
 * @param value 包含目标字段的只读记录对象。
 * @param key 待读取的属性键名。
 * @param context 输入来源与父对象字段路径上下文。
 * @returns 布尔字段值；字段缺省时返回 undefined。
 */
export function optionalBooleanField(
  value: Readonly<Record<string, unknown>>,
  key: string,
  { source, path }: InputFieldContext
): boolean | undefined {
  const field: unknown = value[key];
  if (field === undefined) return undefined;
  if (typeof field !== "boolean") return invalidInput(source, `${path}.${key}`, "a boolean");
  return field;
}

/**
 * 读取对象上的可选字符串字段：缺省为 undefined，存在但不是字符串即拒绝；字符串原样返回，
 * 空字符串与首尾空白均保留。
 * @param value 包含目标字段的只读记录对象。
 * @param key 待读取的属性键名。
 * @param context 输入来源与父对象字段路径上下文。
 * @returns 原样保留的字符串字段值；字段缺省时返回 undefined。
 */
export function optionalStringField(
  value: Readonly<Record<string, unknown>>,
  key: string,
  { source, path }: InputFieldContext
): string | undefined {
  const field: unknown = value[key];
  if (field === undefined) return undefined;
  if (typeof field !== "string") return invalidInput(source, `${path}.${key}`, "a string");
  return field;
}

/**
 * 读取对象上的可选毫秒时间戳：缺省为 undefined，存在时必须是非负安全整数。
 * @param value 包含目标字段的只读记录对象。
 * @param key 待读取的属性键名。
 * @param context 输入来源与父对象字段路径上下文。
 * @returns 非负安全整数毫秒时间戳；字段缺省时返回 undefined。
 */
export function optionalTimestampField(
  value: Readonly<Record<string, unknown>>,
  key: string,
  { source, path }: InputFieldContext
): number | undefined {
  const field: unknown = value[key];
  if (field === undefined) return undefined;
  if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 0) {
    return invalidInput(source, `${path}.${key}`, "a non-negative safe integer timestamp");
  }
  return field;
}

/**
 * 从字符串指定偏移读取两位 ASCII 十进制数字；任一位不是 `0`–`9` 时返回 `-1`。
 * @param value 源字符串。
 * @param offset 起始 UTF-16 下标。
 * @returns `0`–`99` 的整数，或非 ASCII 数字时的 `-1`。
 */
function parseTwoAsciiDigits(value: string, offset: number): number {
  const tens: number = value.charCodeAt(offset) - 48;
  const ones: number = value.charCodeAt(offset + 1) - 48;
  if ((tens >>> 0) > 9 || (ones >>> 0) > 9) return -1;
  return tens * 10 + ones;
}

/**
 * 从字符串指定偏移读取四位 ASCII 十进制数字；任一位不是 `0`–`9` 时返回 `-1`。
 * @param value 源字符串。
 * @param offset 起始 UTF-16 下标。
 * @returns `0`–`9999` 的整数，或非 ASCII 数字时的 `-1`。
 */
function parseFourAsciiDigits(value: string, offset: number): number {
  const d0: number = value.charCodeAt(offset) - 48;
  const d1: number = value.charCodeAt(offset + 1) - 48;
  const d2: number = value.charCodeAt(offset + 2) - 48;
  const d3: number = value.charCodeAt(offset + 3) - 48;
  if ((d0 >>> 0) > 9 || (d1 >>> 0) > 9 || (d2 >>> 0) > 9 || (d3 >>> 0) > 9) return -1;
  return d0 * 1_000 + d1 * 100 + d2 * 10 + d3;
}

/**
 * 判断未知值是否为格式严格且公历日期时间合法的本地时间戳（`YYYY/MM/DD HH:mm:ss`）。
 * 按纯 ASCII 码元解析定长日期时间段并结合公历闰年规则校验，拒绝 `2026/02/29`、`2026/13/45`、`24:00:00` 等非法值。
 * @param value 待校验的未知字段值。
 * @returns 合法时返回 `true` 并将参数收窄为字符串，否则返回 `false`。
 */
export function isValidLocalTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length !== 19 ||
    value.charCodeAt(4) !== 0x2f /* "/" */ ||
    value.charCodeAt(7) !== 0x2f /* "/" */ ||
    value.charCodeAt(10) !== 0x20 /* " " */ ||
    value.charCodeAt(13) !== 0x3a /* ":" */ ||
    value.charCodeAt(16) !== 0x3a /* ":" */
  ) {
    return false;
  }
  const year: number = parseFourAsciiDigits(value, 0);
  const month: number = parseTwoAsciiDigits(value, 5);
  const day: number = parseTwoAsciiDigits(value, 8);
  const hour: number = parseTwoAsciiDigits(value, 11);
  const minute: number = parseTwoAsciiDigits(value, 14);
  const second: number = parseTwoAsciiDigits(value, 17);
  return (
    year >= 0 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInGregorianMonth(year, month) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59
  );
}

/**
 * 断言字段值为格式严格且公历日期时间合法的本地时间戳（`YYYY/MM/DD HH:mm:ss`）。
 *
 * 按纯 ASCII 码元解析定长日期时间段并结合公历闰年规则校验，拒绝 `2026/02/29`、`2026/13/45`、`24:00:00` 等不存在的公历日期时间。
 * @param value 待校验的未知字段值。
 * @param source 输入来源标识。
 * @param field 字段路径。
 * @returns 无返回值；合法时将参数收窄为字符串，非法时抛出 `InputValidationError`。
 */
export function assertLocalTimestamp(
  value: unknown,
  source: string,
  field: string
): asserts value is string {
  if (!isValidLocalTimestamp(value)) {
    invalidInput(source, field, "a valid local calendar time in YYYY/MM/DD HH:mm:ss format");
  }
}

const STRICT_UTF8_DECODER: TextDecoder = new TextDecoder("utf-8", {
  fatal: true,
});

/**
 * Bun 原生读取部署/持久化内容，并拒绝普通 Blob.text 会替换掉的非法 UTF-8。
 * @param sourcePath 待读取的文件路径。
 * @returns 严格按 UTF-8 解码后的完整文本内容。
 */
export async function readUtf8TextInput(sourcePath: string): Promise<string> {
  const bytes: Uint8Array = await Bun.file(sourcePath).bytes();
  return STRICT_UTF8_DECODER.decode(bytes);
}

/**
 * 叶子路径本身是否不存在，以 `lstat` 报 ENOENT 为准（`BunFile.stat()` 跟随软链接，
 * 悬空链接同样报 ENOENT）。
 *
 * @param path 待检查的文件系统路径。
 * @returns 叶子路径本身不存在时返回 `true`。
 */
export async function isMissingLeaf(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error: unknown) {
    return isErrno(error, "ENOENT");
  }
}

/**
 * 可选持久化状态文件的严格读取边界：叶子路径本身必须是普通文件，内容必须是严格 UTF-8。
 *
 * 类型经 `lstat` 判定，不跟随软链接：软链接（含指向普通文件的链接与悬空链接）、目录、其它非普通文件以及
 * EACCES/ELOOP/ENOTDIR 等访问失败一律是已配置但非法，按 AGENTS.md 的「不为用户行为兜底」拒绝启动；
 * 只有 `lstat` 报 ENOENT 才按缺失处理。lstat 成功之后的读取或解码失败也不降级为缺失。
 *
 * 错误统一收敛为 InputValidationError，只带文件路径、字段路径和期望形态，不回显
 * 底层异常与状态内容（见 docs/cn/04-invariants.md 的严格解析约束）。
 *
 * @param path 状态文件路径。
 * @returns 文件文本；叶子路径真正缺失时为 null。
 */
export async function readOptionalRegularTextInput(path: string): Promise<string | null> {
  let stats: Stats;
  try {
    stats = await lstat(path);
  } catch (error: unknown) {
    if (isErrno(error, "ENOENT")) return null;
    return invalidInput(path, "$", "an accessible regular file");
  }
  if (!stats.isFile()) return invalidInput(path, "$", "a regular file, not a symbolic link");
  try {
    return await readUtf8TextInput(path);
  } catch {
    return invalidInput(path, "$", "a regular file readable as strictly valid UTF-8 text");
  }
}

/**
 * 读取并解析一份 JSON 部署输入。读取失败与语法错误都收敛为安全诊断，不把
 * 操作系统路径细节、原始 JSON 片段或解析异常回显到日志。
 * @param sourcePath 待读取并解析的 JSON 文件路径。
 * @returns JSON.parse 解析得到的未知值。
 */
export async function readJsonInput(sourcePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readUtf8TextInput(sourcePath)) as unknown;
  } catch {
    return invalidInput(sourcePath, "$", "a readable valid JSON document");
  }
}

/**
 * 解析已经读入的 JSON 状态文本；语法错误不得携带原文片段逸出。
 * @param content 已读入内存的 JSON 文本。
 * @param sourcePath 输入来源标识，用于构造安全诊断错误。
 * @returns JSON.parse 解析得到的未知值。
 */
export function parseJsonInput(content: string, sourcePath: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return invalidInput(sourcePath, "$", "valid JSON");
  }
}
