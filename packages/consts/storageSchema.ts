/** 身份元数据持久化字段闭集，用于严格解析。 */
export const IDENTITY_META_KEYS: readonly string[] = [
  "firstName",
  "lastName",
  "username",
];

/** 白名单数据持久化字段闭集，用于严格解析。 */
export const WHITELIST_DATA_KEYS: readonly string[] = ["permissions", "meta"];

/** 黑名单数据持久化字段闭集，用于严格解析；`participantInvalidCount` 可缺省。 */
export const BLOCKLIST_DATA_KEYS: readonly string[] = [
  "blockedAt",
  "meta",
  "participantInvalidCount",
];

/** 群状态持久化字段闭集，用于拒绝未知字段。 */
export const CHAT_STATE_KEYS: readonly string[] = [
  "quietUntil",
  "lockdown",
  "isAIChatEnabled",
  "isTranslationEnabled",
  "isAdDetectEnabled",
  "isFloodControlEnabled",
  "isAntiRaidEnabled",
  "isInitEnabled",
  "botPermissions",
  "title",
  "isProxySendEnabled",
  "translate",
  "deleteMessageTargets",
];

/** 群状态里一条翻译会话的字段闭集（database/codec/chatState.ts 严格解析用）。 */
export const TRANSLATE_SESSION_KEYS: readonly string[] = ["translatedUser", "language"];

/** 持久化目标身份（复读目标、翻译目标）的字段闭集（libs/cachedUserCodec.ts 严格解析用）。 */
export const CACHED_USER_KEYS: readonly string[] = [
  "id",
  "username",
  "first_name",
  "last_name",
  "title",
  "isChannel",
];

/** 群锁定状态持久化字段闭集，用于构造只读集合视图 `LOCKDOWN_KEY_SET`。 */
const LOCKDOWN_KEYS: readonly string[] = [
  "phase",
  "intentId",
  "originalPermissions",
  "announced",
  "announcementMessageId",
  "expiresAt",
];

/** 群问答持久化字段闭集，用于严格解析。 */
export const CHAT_QA_DATA_KEYS: readonly string[] = ["a"];

/**
 * 群状态持久化字段闭集的只读集合视图，供 `hasOnlyKeys` O(1) 成员核对。
 * 不变量：与 `CHAT_STATE_KEYS` 元素完全一致；所属模块：`packages/database/codec/chatState.ts`。
 */
export const CHAT_STATE_KEY_SET: ReadonlySet<string> = new Set<string>(CHAT_STATE_KEYS);

/**
 * 持久化目标身份字段闭集的只读集合视图，供 `hasOnlyKeys` O(1) 成员核对。
 * 不变量：与 `CACHED_USER_KEYS` 元素完全一致；所属模块：`packages/libs/cachedUserCodec.ts`。
 */
export const CACHED_USER_KEY_SET: ReadonlySet<string> = new Set<string>(CACHED_USER_KEYS);

/**
 * 群锁定状态持久化字段闭集的只读集合视图，供 `hasOnlyKeys` O(1) 成员核对。
 * 不变量：与 `LOCKDOWN_KEYS` 元素完全一致；所属模块：`packages/database/codec/chatState.ts`。
 */
export const LOCKDOWN_KEY_SET: ReadonlySet<string> = new Set<string>(LOCKDOWN_KEYS);
