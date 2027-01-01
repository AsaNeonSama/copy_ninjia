import { IDENTITY_META_KEYS, WHITELIST_DATA_KEYS, BLOCKLIST_DATA_KEYS } from "../../consts/storageSchema";
import {
  BLOCKLIST_PARTICIPANT_INVALID_LIMIT,
  BLOCKLIST_REMOVAL_ENTRY_KEYS,
  BLOCKLIST_REMOVAL_FAILURE_TYPES,
  BLOCKLIST_REMOVAL_PARAM_KEYS,
} from "../../consts/antiRaid/blocklist";
import { WHITELIST_PERMISSION_KEYS } from "../../consts/whitelist";
import { assertLocalTimestamp, invalidInput, parseJsonInput } from "../../libs/inputValidation";
import { hasExactKeys, hasOnlyKeys, isPlainRecord } from "../../libs/record";
import { isTelegramGroupChatId } from "../../libs/telegramId";
import type {
  BlocklistRemovalFailure,
  PendingBlockedRemoval,
  PendingBlockedRemovalParams,
} from "../../types/blocklist";
import type {
  BlocklistEntryData,
  TelegramIdentityMetadata,
  WhitelistEntryData,
  WhitelistPermissionKey,
  WhitelistPermissions,
} from "../../types/identityPolicy";

/**
 * 严格校验 SQLite 主键可直接表示 Telegram 用户或频道 ID。
 * @param id 待校验的身份 ID。
 * @param source 来源标识，用于构造致命错误诊断。
 */
export function assertTelegramIdentityId(id: number, source: string): void {
  if (!Number.isSafeInteger(id) || id === 0) {
    return invalidInput(source, "$.id", "a non-zero safe integer Telegram identity ID");
  }
}

/**
 * 严格解析身份 metadata；白名单与黑名单 decoder 共用。
 * @param value 待校验的 `meta` 字段值。
 * @param source 来源标识，用于构造致命错误诊断。
 * @param path 字段 JSONPath，用于构造致命错误诊断。
 * @returns 已通过校验的 Telegram 身份元数据对象。
 */
function parseIdentityMetadata(
  value: unknown,
  source: string,
  path: string
): Readonly<TelegramIdentityMetadata> {
  if (!isPlainRecord(value) || !hasExactKeys(value, IDENTITY_META_KEYS)) {
    return invalidInput(source, path, "an object with firstName, lastName, and username strings");
  }
  const firstName: unknown = value.firstName;
  if (typeof firstName !== "string") {
    return invalidInput(source, `${path}.firstName`, "a string");
  }
  const lastName: unknown = value.lastName;
  if (typeof lastName !== "string") {
    return invalidInput(source, `${path}.lastName`, "a string");
  }
  const username: unknown = value.username;
  if (typeof username !== "string") {
    return invalidInput(source, `${path}.username`, "a string");
  }
  return {
    firstName,
    lastName,
    username,
  };
}

/**
 * 校验并返回白名单权限对象中的单个布尔字段；类型非布尔时抛出精确字段路径错误。
 * @param value 已确认为普通记录的权限对象。
 * @param key 白名单权限键名。
 * @param source 来源标识，用于构造致命错误诊断。
 * @returns 校验通过的布尔权限值。
 */
function requireBooleanPermission(
  value: Record<string, unknown>,
  key: WhitelistPermissionKey,
  source: string
): boolean {
  const permission: unknown = value[key];
  if (typeof permission !== "boolean") {
    return invalidInput(source, `$.permissions.${key}`, "a boolean");
  }
  return permission;
}

/**
 * 严格解析白名单条目的布尔权限对象，按与 `WHITELIST_PERMISSION_KEYS` 一致的固定字面量键序构造返回对象。
 * @param value 待校验的 `permissions` 字段值。
 * @param source 来源标识，用于构造致命错误诊断。
 * @returns 已通过校验的白名单权限对象。
 */
function parseStoredPermissions(
  value: unknown,
  source: string
): Readonly<WhitelistPermissions> {
  if (!isPlainRecord(value) || !hasExactKeys(value, WHITELIST_PERMISSION_KEYS)) {
    return invalidInput(source, "$.permissions", "the complete supported boolean permission object");
  }
  return {
    isCanMute: requireBooleanPermission(value, "isCanMute", source),
    isCanUnMute: requireBooleanPermission(value, "isCanUnMute", source),
    isCanGag: requireBooleanPermission(value, "isCanGag", source),
    isCanViewBotStatus: requireBooleanPermission(value, "isCanViewBotStatus", source),
    isCanBlock: requireBooleanPermission(value, "isCanBlock", source),
    isCanUnBlock: requireBooleanPermission(value, "isCanUnBlock", source),
    isCanWhiteOther: requireBooleanPermission(value, "isCanWhiteOther", source),
    isCanSwitchMood: requireBooleanPermission(value, "isCanSwitchMood", source),
    isCanBypassAdDetection: requireBooleanPermission(value, "isCanBypassAdDetection", source),
    isCanBypassFloodControl: requireBooleanPermission(value, "isCanBypassFloodControl", source),
    isCanControllAIPermission: requireBooleanPermission(value, "isCanControllAIPermission", source),
    isCanClearContext: requireBooleanPermission(value, "isCanClearContext", source),
    isCanControllAdDetectPermission: requireBooleanPermission(value, "isCanControllAdDetectPermission", source),
    isCanControllFloodControlPermission: requireBooleanPermission(value, "isCanControllFloodControlPermission", source),
    isCanControllTranslatePermission: requireBooleanPermission(value, "isCanControllTranslatePermission", source),
    isCanControllAntiRaidPermission: requireBooleanPermission(value, "isCanControllAntiRaidPermission", source),
    isCanControllQaPermission: requireBooleanPermission(value, "isCanControllQaPermission", source),
    isCanAddHImage: requireBooleanPermission(value, "isCanAddHImage", source),
  };
}

/**
 * 校验已解析或内存中的白名单条目对象（`decodeWhitelistEntryData` 与 `encodeWhitelistEntryData` 共用，防止双份校验漂移）。
 * @param value 待校验的白名单条目对象。
 * @param source 来源标识，用于构造致命错误诊断。
 * @returns 已通过校验的白名单条目数据。
 */
function validateWhitelistEntryRecord(
  value: unknown,
  source: string
): Readonly<WhitelistEntryData> {
  if (!isPlainRecord(value) || !hasExactKeys(value, WHITELIST_DATA_KEYS)) {
    return invalidInput(source, "$", "an object with permissions and meta");
  }
  return {
    permissions: parseStoredPermissions(value.permissions, source),
    meta: parseIdentityMetadata(value.meta, source, "$.meta"),
  };
}

/**
 * 严格解码 permission_list.policy；存在但非法的字段不会被默认值掩盖。
 * @param text 数据库列读出的 JSON 文本。
 * @param source 来源标识，用于构造致命错误诊断。
 * @returns 已通过校验的白名单条目数据。
 */
export function decodeWhitelistEntryData(
  text: string,
  source: string
): Readonly<WhitelistEntryData> {
  return validateWhitelistEntryRecord(parseJsonInput(text, source), source);
}

/**
 * 校验已解析或内存中的黑名单条目对象（`decodeBlocklistEntryData` 与 `encodeBlocklistEntryData` 共用）。
 * 显式值为 `undefined` 的可选字段 `participantInvalidCount` 按缺省处理，返回标准化干净对象以防访问器在序列化时变异。
 * @param value 待校验的黑名单条目对象。
 * @param source 来源标识，用于构造致命错误诊断。
 * @returns 已通过校验的标准化黑名单条目数据。
 */
function validateBlocklistEntryRecord(
  value: unknown,
  source: string
): Readonly<BlocklistEntryData> {
  if (
    !isPlainRecord(value) ||
    !hasOnlyKeys(value, BLOCKLIST_DATA_KEYS) ||
    !Object.hasOwn(value, "blockedAt") ||
    !Object.hasOwn(value, "meta")
  ) {
    return invalidInput(source, "$", "an object with blockedAt, meta, and optional participantInvalidCount");
  }
  const blockedAt: unknown = value.blockedAt;
  const rawMeta: unknown = value.meta;
  if (blockedAt === undefined || rawMeta === undefined) {
    return invalidInput(source, "$", "an object with blockedAt, meta, and optional participantInvalidCount");
  }
  assertLocalTimestamp(blockedAt, source, "$.blockedAt");
  const meta: Readonly<TelegramIdentityMetadata> =
    parseIdentityMetadata(rawMeta, source, "$.meta");
  const participantInvalidCount: unknown = value.participantInvalidCount;
  if (participantInvalidCount === undefined) {
    return { blockedAt, meta };
  }
  if (
    typeof participantInvalidCount !== "number" ||
    !Number.isSafeInteger(participantInvalidCount) ||
    participantInvalidCount < 1 ||
    participantInvalidCount >= BLOCKLIST_PARTICIPANT_INVALID_LIMIT
  ) {
    return invalidInput(
      source,
      "$.participantInvalidCount",
      `an integer from 1 to ${BLOCKLIST_PARTICIPANT_INVALID_LIMIT - 1}`
    );
  }
  return {
    blockedAt,
    meta,
    participantInvalidCount,
  };
}

/**
 * 严格解码 blocklist_entries.data。
 * @param text 数据库列读出的 JSON 文本。
 * @param source 来源标识，用于构造致命错误诊断。
 * @returns 已通过校验的黑名单条目数据。
 */
export function decodeBlocklistEntryData(
  text: string,
  source: string
): Readonly<BlocklistEntryData> {
  return validateBlocklistEntryRecord(parseJsonInput(text, source), source);
}

/**
 * 判断未知值是否为受支持的待踢任务失败原因枚举。
 * @param value 待判定的值。
 * @returns 属于 `BlocklistRemovalFailure` 时返回 true。
 */
function isFailureType(value: unknown): value is BlocklistRemovalFailure {
  return typeof value === "string" &&
    BLOCKLIST_REMOVAL_FAILURE_TYPES.includes(value as BlocklistRemovalFailure);
}

/**
 * 解码并校验待踢任务的参数载荷；显式值为 `undefined` 的可选字段按缺省处理，逐项单次读取以防访问器变异。
 * @param value 待校验的 `params` 字段值。
 * @param source 来源标识，用于构造致命错误诊断。
 * @returns 已通过校验的标准化待踢任务参数。
 */
function validatePendingParams(
  value: unknown,
  source: string
): PendingBlockedRemovalParams {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, BLOCKLIST_REMOVAL_PARAM_KEYS)) {
    return invalidInput(source, "$.params", "the current pending removal parameter shape");
  }
  const chatId: unknown = value.chatId;
  if (!isTelegramGroupChatId(chatId)) {
    return invalidInput(
      source,
      "$.params.chatId",
      "a negative safe integer Telegram group or channel ID"
    );
  }
  const removalId: unknown = value.removalId;
  if (typeof removalId !== "number" || !Number.isSafeInteger(removalId) || removalId < 1) {
    return invalidInput(source, "$.params.removalId", "a positive safe integer");
  }
  const probeMembership: unknown = value.probeMembership;
  if (typeof probeMembership !== "boolean") {
    return invalidInput(source, "$.params.probeMembership", "a boolean");
  }
  const rawUserIds: unknown = value.userIds;
  const rawJoinedAt: unknown = value.joinedAt;
  const rawAnnouncementMessageId: unknown = value.announcementMessageId;
  if (probeMembership) {
    if (
      rawUserIds !== undefined ||
      rawJoinedAt !== undefined ||
      rawAnnouncementMessageId !== undefined
    ) {
      return invalidInput(source, "$.params", "a sweep without frozen member fields");
    }
    return { chatId, probeMembership: true, removalId };
  }
  if (!Array.isArray(rawUserIds) || rawUserIds.length === 0) {
    return invalidInput(source, "$.params.userIds", "a non-empty array of unique non-zero safe integers");
  }
  const count: number = rawUserIds.length;
  const userIds: number[] = new Array<number>(count);
  for (let index: number = 0; index < count; index++) {
    const id: unknown = rawUserIds[index];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id === 0) {
      return invalidInput(source, "$.params.userIds", "a non-empty array of unique non-zero safe integers");
    }
    userIds[index] = id;
  }
  if (count === 2) {
    if (userIds[0] === userIds[1]) {
      return invalidInput(source, "$.params.userIds", "unique identity IDs");
    }
  } else if (count > 2 && new Set<number>(userIds).size !== count) {
    return invalidInput(source, "$.params.userIds", "unique identity IDs");
  }
  if (
    rawJoinedAt !== undefined &&
    (typeof rawJoinedAt !== "number" || !Number.isSafeInteger(rawJoinedAt) || rawJoinedAt < 0)
  ) {
    return invalidInput(source, "$.params.joinedAt", "a non-negative safe integer");
  }
  if (
    rawAnnouncementMessageId !== undefined &&
    (typeof rawAnnouncementMessageId !== "number" ||
      !Number.isSafeInteger(rawAnnouncementMessageId) ||
      rawAnnouncementMessageId < 1)
  ) {
    return invalidInput(source, "$.params.announcementMessageId", "a positive safe integer");
  }
  if (rawJoinedAt === undefined && rawAnnouncementMessageId === undefined) {
    return {
      chatId,
      probeMembership: false,
      userIds,
      removalId,
    };
  }
  if (rawAnnouncementMessageId === undefined) {
    return {
      chatId,
      probeMembership: false,
      userIds,
      removalId,
      joinedAt: rawJoinedAt,
    };
  }
  if (rawJoinedAt === undefined) {
    return {
      chatId,
      probeMembership: false,
      userIds,
      removalId,
      announcementMessageId: rawAnnouncementMessageId,
    };
  }
  return {
    chatId,
    probeMembership: false,
    userIds,
    removalId,
    joinedAt: rawJoinedAt,
    announcementMessageId: rawAnnouncementMessageId,
  };
}

/**
 * 校验已解析或内存中的待踢任务记录（`decodePendingBlockedRemovalData` 与 `encodePendingBlockedRemovalData` 共用）。
 * 逐项单次读取并返回标准化干净对象，避免校验后再次序列化时触发访问器变异。
 * @param value 待校验的待踢任务对象。
 * @param source 来源标识，用于构造致命错误诊断。
 * @returns 已通过校验的标准化待踢任务记录。
 */
function validatePendingBlockedRemovalRecord(
  value: unknown,
  source: string
): PendingBlockedRemoval {
  if (!isPlainRecord(value) || !hasExactKeys(value, BLOCKLIST_REMOVAL_ENTRY_KEYS)) {
    return invalidInput(source, "$", "the current pending removal entry shape");
  }
  const rawParams: unknown = value.params;
  const createdAt: unknown = value.createdAt;
  const attempts: unknown = value.attempts;
  const lastFailure: unknown = value.lastFailure;
  if (
    rawParams === undefined ||
    createdAt === undefined ||
    attempts === undefined ||
    lastFailure === undefined
  ) {
    return invalidInput(source, "$", "the current pending removal entry shape");
  }
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    return invalidInput(source, "$.createdAt", "a non-negative safe integer");
  }
  if (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0) {
    return invalidInput(source, "$.attempts", "a non-negative safe integer");
  }
  if (lastFailure !== null && !isFailureType(lastFailure)) {
    return invalidInput(source, "$.lastFailure", "null or a supported failure type");
  }
  return {
    params: validatePendingParams(rawParams, source),
    createdAt,
    attempts,
    lastFailure,
  };
}

/**
 * 严格解码 `pending_blocked_removals.data` JSON 文本。
 * @param text 数据库列读出的 JSON 文本。
 * @param source 来源标识，用于构造致命错误诊断。
 * @returns 已通过校验的待踢任务记录。
 */
export function decodePendingBlockedRemovalData(
  text: string,
  source: string
): PendingBlockedRemoval {
  return validatePendingBlockedRemovalRecord(parseJsonInput(text, source), source);
}

/**
 * 将白名单条目在内存中经 `validateWhitelistEntryRecord` 直接校验后单次 `JSON.stringify` 编码为 JSON 文本。
 * @param value 待编码的白名单条目数据。
 * @returns 校验通过并单次序列化的 JSON 字符串。
 */
export function encodeWhitelistEntryData(value: Readonly<WhitelistEntryData>): string {
  return JSON.stringify(validateWhitelistEntryRecord(value, "whitelist entry"));
}

/**
 * 将黑名单条目在内存中经 `validateBlocklistEntryRecord` 直接校验后单次 `JSON.stringify` 编码为 JSON 文本。
 * @param value 待编码的黑名单条目数据。
 * @returns 校验通过并单次序列化的 JSON 字符串。
 */
export function encodeBlocklistEntryData(value: Readonly<BlocklistEntryData>): string {
  return JSON.stringify(validateBlocklistEntryRecord(value, "blocklist entry"));
}

/**
 * 将待踢任务条目在内存中经 `validatePendingBlockedRemovalRecord` 直接校验后单次 `JSON.stringify` 编码为 JSON 文本。
 * @param value 待编码的待踢任务记录。
 * @param source 来源标识，用于校验失败时的错误诊断。
 * @returns 校验通过并单次序列化的 JSON 字符串。
 */
export function encodePendingBlockedRemovalData(
  value: PendingBlockedRemoval,
  source: string = "pending blocked removal"
): string {
  return JSON.stringify(validatePendingBlockedRemovalRecord(value, source));
}
