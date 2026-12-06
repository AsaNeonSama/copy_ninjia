/**
 * AI 记忆与贴纸目录当前持久化 schema 的无状态严格 decoder。
 * Disk I/O 启动恢复和 AI Worker 协议 hydrate 共用本模块。
 */

import { AI_MEMORY_NON_SPACE_WHITESPACE_PATTERN, BOT_IMAGE_ORIGINS, BUFFERED_REPLY_REFERENCE_KEYS, BUFFERED_MESSAGE_KEYS, AI_MEMORY_SNAPSHOT_KEYS, PENDING_BOT_IMAGE_KEYS } from "../consts/aiChat/persistence";
import {
  AI_MEMORY_HYDRATE_BUFFER_MAX,
  MAX_SUMMARY_ROUNDS,
  REPLY_REFERENCE_MAX_CHARS,
} from "../consts/aiChat/memory";
import { assertLocalTimestamp, invalidInput, parseJsonInput } from "./inputValidation";
import { hasExactKeys, hasOnlyKeys, isPlainRecord } from "./record";
import type {
  AiMemorySnapshot,
  BotImageOrigin,
  BufferedMessage,
} from "../types/aiChat/memory";
import type {
  StickerCatalogEntry,
  StickerCatalogSnapshot,
} from "../types/stickers/catalog";

/** 字段校验失败时相对于所属对象的字段名与期望形态描述。 */
interface FieldValidationFailure {
  /** 相对于所属对象的字段名。 */
  readonly field: string;
  /** 字段期望形态的英文描述。 */
  readonly expected: string;
}

/**
 * 判断字段值是否为仅包含普通空格作为空白符的单行字符串。
 * @param value 待校验的未知字段值。
 * @returns 为合法单行字符串时返回 `true`。
 */
function isValidInline(value: unknown): value is string {
  return typeof value === "string" && !AI_MEMORY_NON_SPACE_WHITESPACE_PATTERN.test(value);
}

/**
 * 构造单行字符串字段的校验失败描述。
 * @param field 相对于所属对象的字段名。
 * @returns 该字段的单行字符串期望形态失败描述。
 */
function inlineFailure(field: string): FieldValidationFailure {
  return { field, expected: "a single-line string containing only ordinary spaces as whitespace" };
}

/**
 * 以所属对象路径与相对字段名拼出完整字段路径并抛出致命格式错误；只在校验失败分支调用。
 * @param source 输入来源标识。
 * @param objectPath 所属对象的字段路径。
 * @param failure 相对字段名与期望形态描述。
 * @returns 不返回；总是抛出致命格式错误。
 */
function failField(source: string, objectPath: string, failure: FieldValidationFailure): never {
  return invalidInput(source, `${objectPath}.${failure.field}`, failure.expected);
}

/**
 * 校验缓冲消息或回复引用中的发言者与单行正文公共字段；仅在校验失败时返回相对字段名与期望形态。
 * @param value 已确认为普通对象的记录。
 * @returns 校验通过时返回 `null`，否则返回首个失败字段及期望形态。
 */
function checkSpeaker(value: Record<string, unknown>): FieldValidationFailure | null {
  if (typeof value.id !== "number" || !Number.isSafeInteger(value.id) || value.id === 0) {
    return { field: "id", expected: "a nonzero safe integer" };
  }
  if (typeof value.messageId !== "number" || !Number.isSafeInteger(value.messageId) || value.messageId <= 0) {
    return { field: "messageId", expected: "a positive safe integer" };
  }
  if (!isValidInline(value.firstName)) return inlineFailure("firstName");
  if (!isValidInline(value.lastName)) return inlineFailure("lastName");
  if (value.username !== undefined && !isValidInline(value.username)) return inlineFailure("username");
  if (value.forwardedFrom !== undefined && !isValidInline(value.forwardedFrom)) return inlineFailure("forwardedFrom");
  if (!isValidInline(value.text)) return inlineFailure("text");
  if (value.text.length === 0) return { field: "text", expected: "a non-empty single-line string" };
  return null;
}

/**
 * 校验缓冲消息中的回复引用对象；仅在失败分支拼接 `$.buffer[index].replyTo...` 字段路径。
 * @param value 待校验的未知值。
 * @param source 输入来源标识。
 * @param index 所属缓冲消息在 `buffer` 数组中的下标。
 */
function validateReplyReference(value: unknown, source: string, index: number): void {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, BUFFERED_REPLY_REFERENCE_KEYS)) {
    invalidInput(source, `$.buffer[${index}].replyTo`, "the current buffered reply reference object");
  }
  const speakerError: FieldValidationFailure | null = checkSpeaker(value);
  if (speakerError !== null) failField(source, `$.buffer[${index}].replyTo`, speakerError);
  if ((value.text as string).length > REPLY_REFERENCE_MAX_CHARS) {
    invalidInput(
      source,
      `$.buffer[${index}].replyTo.text`,
      `at most ${REPLY_REFERENCE_MAX_CHARS} UTF-16 code units`
    );
  }
  if (value.quote !== undefined) {
    if (!isValidInline(value.quote)) failField(source, `$.buffer[${index}].replyTo`, inlineFailure("quote"));
    if (value.quote.length > REPLY_REFERENCE_MAX_CHARS) {
      invalidInput(
        source,
        `$.buffer[${index}].replyTo.quote`,
        `at most ${REPLY_REFERENCE_MAX_CHARS} UTF-16 code units`
      );
    }
  }
}

/**
 * 校验缓冲消息中的待回填机器人图片元数据对象；仅在失败分支拼接字段路径。
 * @param value 待校验的未知值。
 * @param source 输入来源标识。
 * @param index 所属缓冲消息在 `buffer` 数组中的下标。
 */
function validatePendingBotImage(value: unknown, source: string, index: number): void {
  if (
    !isPlainRecord(value) ||
    !hasExactKeys(value, PENDING_BOT_IMAGE_KEYS) ||
    !BOT_IMAGE_ORIGINS.includes(value.origin as BotImageOrigin)
  ) {
    invalidInput(
      source,
      `$.buffer[${index}].pendingImage`,
      `an object with origin (${BOT_IMAGE_ORIGINS.join(" | ")}) and caption`
    );
  }
  if (!isValidInline(value.caption)) {
    failField(source, `$.buffer[${index}].pendingImage`, inlineFailure("caption"));
  }
}

/**
 * 校验单条 AI 记忆缓冲消息对象及本地日历时间格式；仅在失败分支构造字段路径字符串。
 * @param value 待校验的未知数组元素。
 * @param source 输入来源标识。
 * @param index 数组元素下标。
 */
function validateBufferedMessage(value: unknown, source: string, index: number): void {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, BUFFERED_MESSAGE_KEYS)) {
    invalidInput(source, `$.buffer[${index}]`, "the current buffered message object");
  }
  const speakerError: FieldValidationFailure | null = checkSpeaker(value);
  if (speakerError !== null) failField(source, `$.buffer[${index}]`, speakerError);
  if (value.replyTo !== undefined) validateReplyReference(value.replyTo, source, index);
  if (value.pendingImage !== undefined) validatePendingBotImage(value.pendingImage, source, index);
  try {
    assertLocalTimestamp(value.at, source, "");
  } catch {
    assertLocalTimestamp(value.at, source, `$.buffer[${index}].at`);
  }
}

/**
 * 解码已经解析的当前 version=1 AI 记忆快照；非法输入只报告来源与期望。
 * @param parsed JSON.parse 产出的未知根值。
 * @param source 输入来源标识。
 * @returns 严格校验通过的 AI 记忆快照对象。
 */
function decodeAiMemorySnapshot(
  parsed: unknown,
  source: string
): AiMemorySnapshot {
  if (!isPlainRecord(parsed)) {
    return invalidInput(
      source,
      "$",
      "the current version=1 AI memory schema within configured capacities"
    );
  }
  const raw: Record<string, unknown> = parsed;
  if (
    !hasExactKeys(raw, AI_MEMORY_SNAPSHOT_KEYS) ||
    raw.version !== 1 ||
    !Array.isArray(raw.buffer) ||
    raw.buffer.length > AI_MEMORY_HYDRATE_BUFFER_MAX ||
    !Array.isArray(raw.summaries) ||
    !raw.summaries.every((summary: unknown): summary is string => typeof summary === "string") ||
    raw.summaries.length > MAX_SUMMARY_ROUNDS ||
    (raw.pendingSummary !== null && typeof raw.pendingSummary !== "string") ||
    typeof raw.savedAt !== "number" ||
    !Number.isSafeInteger(raw.savedAt) ||
    raw.savedAt < 0
  ) {
    return invalidInput(
      source,
      "$",
      "the current version=1 AI memory schema within configured capacities"
    );
  }
  for (let index: number = 0; index < raw.buffer.length; index++) {
    validateBufferedMessage(raw.buffer[index], source, index);
  }
  const buffer: BufferedMessage[] = raw.buffer as BufferedMessage[];
  const summaries: string[] = raw.summaries;
  const pendingSummary: string | null = raw.pendingSummary;
  const savedAt: number = raw.savedAt;
  return { version: 1, buffer, summaries, pendingSummary, savedAt };
}

/**
 * 解析并严格解码一份协议中的 AI 记忆 JSON 文本。
 * @param content 待解析的 AI 记忆 JSON 字符串。
 * @param source 输入来源标识。
 * @returns 严格校验通过的 AI 记忆快照对象。
 */
export function parseAiMemorySnapshot(
  content: string,
  source: string
): AiMemorySnapshot {
  return decodeAiMemorySnapshot(parseJsonInput(content, source), source);
}

/**
 * 判断未知值是否为合法的贴纸目录单条记录。
 * @param value 待检查的未知属性值。
 * @returns 仅含字符串类型 `emoji` 与 `description` 字段时返回 true，否则返回 false。
 */
function isStickerCatalogEntry(value: unknown): value is StickerCatalogEntry {
  return isPlainRecord(value) &&
    hasExactKeys(value, ["emoji", "description"]) &&
    typeof value.emoji === "string" &&
    typeof value.description === "string";
}

/**
 * 解码已经解析的当前 version=1 贴纸目录，并保留 __proto__ 等合法自有键。
 * @param parsed JSON.parse 产出的未知根值。
 * @param source 输入来源标识。
 * @returns 严格校验通过的贴纸目录快照对象。
 */
export function decodeStickerCatalogSnapshot(
  parsed: unknown,
  source: string
): StickerCatalogSnapshot {
  if (
    !isPlainRecord(parsed) ||
    !hasExactKeys(parsed, ["version", "entries", "summary", "savedAt"]) ||
    parsed.version !== 1 ||
    !isPlainRecord(parsed.entries) ||
    (parsed.summary !== null && typeof parsed.summary !== "string") ||
    typeof parsed.savedAt !== "number" ||
    !Number.isSafeInteger(parsed.savedAt) ||
    parsed.savedAt < 0
  ) {
    return invalidInput(source, "$", "the current version=1 sticker catalog schema");
  }
  const entries: Record<string, StickerCatalogEntry> =
    Object.create(null) as Record<string, StickerCatalogEntry>;
  for (const [fileUniqueId, value] of Object.entries(parsed.entries)) {
    if (!isStickerCatalogEntry(value)) {
      return invalidInput(source, "$.entries.*", "an emoji and description string object");
    }
    entries[fileUniqueId] = value;
  }
  const summary: string | null = parsed.summary;
  const savedAt: number = parsed.savedAt;
  return { version: 1, entries, summary, savedAt };
}

/**
 * 解析并严格解码一份协议中的贴纸目录 JSON 文本。
 * @param content 待解析的贴纸目录 JSON 字符串。
 * @param source 输入来源标识。
 * @returns 严格校验通过的贴纸目录快照对象。
 */
export function parseStickerCatalogSnapshot(
  content: string,
  source: string
): StickerCatalogSnapshot {
  return decodeStickerCatalogSnapshot(parseJsonInput(content, source), source);
}
