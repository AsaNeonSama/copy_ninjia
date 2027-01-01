import { expect, test } from "bun:test";
import { AGENT_AI_CHAT_REQUIRED_CAPABILITIES, AGENT_API_KEY_PLACEHOLDERS, AGENT_CAPABILITY_NAMES } from "../../packages/consts/agent";
import { IMAGE_ASPECT_RATIO_INPUT_PATTERN } from "../../packages/consts/aiChat/imageGeneration";
import { GEMINI_SAFETY_SETTINGS, GEMINI_SERVER_TOOL_CONFIG } from "../../packages/consts/aiChat/gemini";
import * as Media from "../../packages/consts/aiChat/media";
import { EMPTY_OUTPUT_ITEMS, OPENAI_FLEXIBLE_IMAGE_SIZE_BY_ASPECT_RATIO, OPENAI_STANDARD_IMAGE_SIZE_BY_ASPECT_RATIO, OPENAI_WEB_SEARCH_TOOL } from "../../packages/consts/aiChat/openai";
import { REPLY_CONTEXT_SECTION_TEXT } from "../../packages/consts/aiChat/prompts/memory";
import { VOICE_LANGUAGE_PROMPTS } from "../../packages/consts/aiChat/prompts/tools";
import { SELF_ACTION_TAG_PATTERNS } from "../../packages/consts/aiChat/prompts/transcript";
import { WEB_DIGEST_LANGUAGE_NAMES } from "../../packages/consts/aiChat/prompts/webDigest";
import {
  QUEUE_REJECTED_REPLY_TURN,
  QUEUE_REJECTED_SPEECH_ATTEMPT,
  QUEUE_REJECTED_TEXT_RESULT,
  QUEUE_REJECTED_WEB_SEARCH_RESULT,
} from "../../packages/consts/aiChat/provider";
import { REPLY_CODE_FENCE_PATTERN } from "../../packages/consts/aiChat/replyText";
import { EMPTY_STICKER_MENU } from "../../packages/consts/aiChat/stickers";
import { EMPTY_FUNCTION_CALLS, SEND_MESSAGE_PARAMETERS_SCHEMA } from "../../packages/consts/aiChat/tools";
import { TTS_BOT_LANGUAGES } from "../../packages/consts/aiChat/voiceMessage";
import { AI_WORKER_JOB_ABORTED, AI_WORKER_JOB_TIMED_OUT, AI_WORKER_JOB_UNAVAILABLE } from "../../packages/consts/aiChat/workerJob";
import {
  AD_BLOCK_SCOPES,
  AD_DETECT_CONFIG_KEYS,
  AD_DETECT_DECISIONS_FULL_PATH_PATTERN,
  AD_DETECT_DECISIONS_VERSION_PATH_PATTERN,
  AD_DETECT_IMAGE_DOCUMENT_MIME_TYPES,
  AD_DETECT_OPENAI_DECISIONS_PATH_PATTERN,
  AD_PUNISHMENT_BAN_CHAT,
  AD_PUNISHMENT_BLOCK_GLOBAL,
  AD_PUNISHMENT_DELETE_ONLY,
  AD_PUNISHMENT_KEYS,
  AD_PUNISHMENT_KICK,
  AD_PUNISHMENT_KICK_KEYS,
  AD_PUNISHMENT_MUTE_KEYS,
  EMPTY_AD_CANDIDATE_ENTRIES,
  EMPTY_RESOLVED_AD_BUNDLE_MEDIA,
  MISSING_CUSTOM_EMOJI_META,
} from "../../packages/consts/antiRaid/adDetect/limits";
import {
  AD_DETECT_DECISION_AD_CRITERIA,
  AD_DETECT_DECISION_CATEGORIES,
  AD_DETECT_DECISION_EMOJI_PACK_CRITERIA,
  AD_DETECT_DECISION_STICKER_PACK_CRITERIA,
  AD_DETECT_JSON_SCHEMA,
  AD_DETECT_OPENAI_DECISION_CATEGORY_CHOICES,
  AD_DETECT_PACK_JSON_SCHEMA,
} from "../../packages/consts/antiRaid/adDetect/prompts";
import { NO_LOCKDOWN_EFFECTS } from "../../packages/consts/antiRaid/lockdown";
import { CHANNEL_COMMENT_JOIN_EXEMPTION, IDENTITY_JOIN_EXEMPTION, NO_JOIN_EXEMPTION, NO_VERIFICATION_EFFECTS, VERIFICATION_CLEANUP_SETTLED } from "../../packages/consts/antiRaid/verification";
import { ATMOSPHERE_TEXTS } from "../../packages/consts/atmosphere";
import * as PlainCommands from "../../packages/consts/atmosphere/plain/commands";
import * as PlainDeleteMessage from "../../packages/consts/atmosphere/plain/deleteMessage";
import * as PlainGag from "../../packages/consts/atmosphere/plain/gag";
import * as PlainHImage from "../../packages/consts/atmosphere/plain/hImage";
import * as PlainInfo from "../../packages/consts/atmosphere/plain/info";
import * as PlainLuck from "../../packages/consts/atmosphere/plain/luck";
import * as PlainNotices from "../../packages/consts/atmosphere/plain/notices";
import * as PlainQa from "../../packages/consts/atmosphere/plain/qa";
import * as PlainTranslate from "../../packages/consts/atmosphere/plain/translate";
import * as PlainWed from "../../packages/consts/atmosphere/plain/wed";
import * as PlainWhitelist from "../../packages/consts/atmosphere/plain/whitelist";
import { AD_DETECT_TOGGLE_TEXTS, AI_CHAT_TOGGLE_TEXTS, BLOCK_TARGET_TEXTS, BOT_COMMANDS, COPY_TARGET_TEXTS, FLOOD_CONTROL_TOGGLE_TEXTS, INIT_TOGGLE_TEXTS, MUTE_TARGET_TEXTS, NYA_COPY_TARGET_TEXTS, REVERSE_COPY_TARGET_TEXTS, STEAL_ICON_TARGET_TEXTS, UNBLOCK_TARGET_TEXTS, UNMUTE_TARGET_TEXTS } from "../../packages/consts/atmosphere/teasing/commands";
import { GAG_INLINE_RESULT_TEXTS, GAG_TARGET_TEXTS, UNGAG_TARGET_TEXTS } from "../../packages/consts/atmosphere/teasing/gag";
import { H_IMAGE_TEXTS } from "../../packages/consts/atmosphere/teasing/hImage";
import { TRANSLATE_TARGET_TEXTS, TRANSLATE_TOGGLE_TEXTS } from "../../packages/consts/atmosphere/teasing/translate";
import { PERMISSION_COMMAND_TEXTS, WHITE_COMMAND_TEXTS } from "../../packages/consts/atmosphere/teasing/whitelist";
import { BOTH_MENTION_FACTS, BOT_MENTION_FACTS, NO_MENTION_FACTS, OTHER_MENTION_FACTS, RANDOM_ECHO_MODES } from "../../packages/consts/auto";
import { BOT_ATMOSPHERES } from "../../packages/consts/bot";
import { BOT_CHAT_PERMISSION_LABELS } from "../../packages/consts/botAdmin";
import { BOT_STATUS_FEATURE_LABELS } from "../../packages/consts/botStatus";
import { CHAT_FEATURE_SWITCHES } from "../../packages/consts/chatFeatureSwitch";
import { CHAT_TEARDOWN_ORDER } from "../../packages/consts/chatTeardown";
import { AGENT_BASE_URL_POLICY, HTTP_OR_HTTPS_CONFIG_URL_POLICY, HTTPS_CONFIG_URL_POLICY, MINI_APP_URL_POLICY } from "../../packages/consts/configUrl";
import { AI_CACHE_SUMMARY_ALLOWED_FIELDS, AI_CACHE_TOKEN_ROW_ALLOWED_FIELDS, AI_CACHE_TOTALS_ALLOWED_FIELDS } from "../../packages/consts/diskIO/aiCache";
import { DISK_IO_REQUEST_REJECTED, DISK_IO_REQUEST_TIMED_OUT, DISK_IO_RESPAWN_PRIORITIES } from "../../packages/consts/diskIO/common";
import { GAG_MIN_OPERATION_TIERS, GAG_REPLACEMENT_CHARACTERS } from "../../packages/consts/gag";
import { AD_PACK_BLACKLIST_KINDS, STORAGE_MIGRATION_LINEAGE } from "../../packages/consts/identityStorage";
import { RANDOM_IMAGE_EXTENSIONS } from "../../packages/consts/imageGallery";
import { CONSOLE_METHOD_BY_LOG_LEVEL, CONSOLE_PREFIX_BY_LOG_LEVEL, LOG_LEVEL_PRIORITY, LOG_LEVELS, LOGGER_HTTP_URL_PATTERN, LOGGER_SENSITIVE_FIELD_NAMES } from "../../packages/consts/logger";
import { LUCK_TIERS } from "../../packages/consts/luckChallenge";
import {
  MINI_APP_AD_BLACKLIST_KINDS,
  MINI_APP_API_AUTH_POLICY,
  MINI_APP_CHAT_TARGETS_MUTATION_ACTIONS,
  MINI_APP_FEATURE_KEYS,
  MINI_APP_GALLERY_DOWNLOAD_AUTH_POLICY,
  MINI_APP_INIT_DATA_AUTH_POLICY,
  MINI_APP_PICKER_SUBJECT_KINDS,
  MINI_APP_PICKER_TARGET_LISTS,
  MINI_APP_PROTECTED_ASSET_AUTH_POLICY,
  MINI_APP_TRANSLATE_LANGUAGES,
} from "../../packages/consts/miniApp";
import { MINI_APP_AD_BLACKLIST_STICKERSET_INVALID_PATTERN } from "../../packages/consts/miniApp/features";
import { MINI_APP_DYNAMIC_CONFIG_FILES, MINI_APP_SERVICE_RESTART_COMMAND, MINI_APP_STATIC_CONFIG_FILES } from "../../packages/consts/miniAppConfig";
import { MINI_APP_CONFIG_SAVE_AUTH_POLICY, MINI_APP_GALLERY_FILE_AUTH_POLICY, MINI_APP_GALLERY_UPLOAD_AUTH_POLICY } from "../../packages/consts/miniAppCrypto";
import { QR_ALIGNMENT_CENTERS_V4_TO_V8, QR_L_DATA_CODEWORDS_PER_BLOCK, QR_L_EC_CODEWORDS_PER_BLOCK, QR_L_MAX_BYTES, QR_L_NUM_BLOCKS, QR_L_VERSIONS, QR_PAD_BYTES } from "../../packages/consts/miniAppTotp";
import { HOT_PATH_GC_CPU_BUDGETS } from "../../packages/consts/performance";
import { QA_ANSWER_LABELS, QA_QUESTION_LABELS } from "../../packages/consts/qa";
import { RELEASE_BUNDLED_PATHS, RELEASE_PLATFORMS, RELEASE_REQUIRED_FILES, RELEASE_VERSION_PATTERN } from "../../packages/consts/release";
import { CHAT_STATE_KEYS } from "../../packages/consts/storageSchema";
import { DISABLED_LINK_PREVIEW, EMPTY_MESSAGE_ENTITIES, MUTED_CHAT_PERMISSIONS, TELEGRAM_PERMISSION_DENIED_DESCRIPTION_PATTERN } from "../../packages/consts/telegram";
import { TOOL_DECLARATIONS, WEB_SEARCH_TOOL_DECLARATION } from "../../packages/consts/tools";
import { TRANSLATE_LANGUAGE_CODES, TRANSLATE_LANGUAGE_LABELS } from "../../packages/consts/translate";
import { DEFAULT_ASSET_CONFIG } from "../../packages/consts/ui/assets";
import { WEATHER_CODE_DESCRIPTIONS } from "../../packages/consts/weather";
import { WEB_DIGEST_JSON_SCHEMA, WEB_DIGEST_LANGUAGES, WEB_DIGEST_RESEARCH_URL_PATTERN, WEB_DIGEST_RESEARCH_URL_TRAILING_PUNCTUATION_PATTERN, WEB_DIGEST_SOURCE_LABELS } from "../../packages/consts/webDigest";
import { DEFAULT_WHITELIST_PERMISSIONS, NON_WHITELIST_PERMISSIONS, SUPER_ADMIN_WHITELIST_PERMISSIONS, TEMPORARY_AD_BYPASS_PERMISSIONS, WHITELIST_PERMISSION_KEY_BY_LOWERCASE } from "../../packages/consts/whitelist";
import { getChatState } from "../../packages/infra/chatStateStorage";
import { DEFAULT_CHAT_STATE } from "../../packages/libs/chatState";
import {
  MINI_APP_ACCESS_DENIED_ERROR_CODES,
  MINI_APP_AD_BLACKLIST_KINDS as FRONTEND_MINI_APP_AD_BLACKLIST_KINDS,
  MINI_APP_AD_BLACKLIST_MUTATION_CODES,
  MINI_APP_AD_BLACKLIST_PAGE_SIZE_OPTIONS,
  MINI_APP_AD_BLACKLIST_PREVIEW_SKELETON_INDICES,
  MINI_APP_BATCH_KICK_PRESET_HOURS,
  MINI_APP_CHATS_PAGE_SIZE_OPTIONS,
  MINI_APP_CHAT_TARGET_KINDS as FRONTEND_MINI_APP_CHAT_TARGET_KINDS,
  MINI_APP_FEATURE_KEYS as FRONTEND_MINI_APP_FEATURE_KEYS,
  MINI_APP_FLIP_BOUNDARY_CLASS_NAMES,
  MINI_APP_FLIP_BOUNDARY_TAG_NAMES,
  MINI_APP_FLIP_COLLAPSE_EASING_POINTS,
  MINI_APP_FLIP_FADE_INNER_GRID_CLASS_NAMES,
  MINI_APP_FLIP_TRIGGER_CLASS_NAMES,
  MINI_APP_FOLLOW_SCROLL_ABORT_EVENTS,
  MINI_APP_GALLERY_PAGE_SIZE_OPTIONS,
  MINI_APP_IDENTITY_ADD_MODES,
  MINI_APP_IDENTITY_PAGE_SIZE_OPTIONS,
  MINI_APP_LANGUAGES,
  MINI_APP_MESSAGES_PAGE_SIZE_OPTIONS,
  MINI_APP_SESSION_REAUTH_ERROR_CODES,
  MINI_APP_STATUS_SKELETON_CAPABILITY_INDICES,
  MINI_APP_STATUS_SKELETON_MEMORY_INDICES,
  MINI_APP_TAB_KEYS,
  MINI_APP_TARGETS_SKELETON_ROW_INDICES,
  MINI_APP_TELEGRAM_PACK_TG_LINK_PATTERN,
  MINI_APP_TELEGRAM_PACK_WEB_LINK_PATTERN,
  MINI_APP_THEME_MODES,
  MINI_APP_TRANSLATE_LANGUAGES as FRONTEND_MINI_APP_TRANSLATE_LANGUAGES,
  STICKER_PACK_NAME_PATTERN as FRONTEND_STICKER_PACK_NAME_PATTERN,
} from "../../packages/mini-app-frontend/consts/miniApp";
import { STATUS_QUAD_CHECK_BOX_HEIGHTS_PX, STATUS_QUAD_CHECK_BOX_WIDTHS_PX } from "../../packages/mini-app-frontend/consts/statusMosaic";
import { WHITELIST_PERMISSION_KEYS as FRONTEND_WHITELIST_PERMISSION_KEYS } from "../../packages/mini-app-frontend/consts/whitelist";
import type { PreparedReplyAction, ReplyActionChains, ReplyToolset } from "../../packages/types/aiChat/replies";
import type {
  AdDetectAgentConfig,
  AdDetectConfig,
  AgentDeploymentConfig,
  AssetConfig,
  BotConfig,
  GoogleServiceAccountKey,
  MoodConfig,
  StickerConfig,
} from "../../packages/types/config";
import type { CronConfig, CronTask } from "../../packages/types/cron";
import type { MiniAppBunRouteTable } from "../../packages/types/miniApp/server";

/**
 * 共享常量表的编译期不可变性测试。
 *
 * `bun run check:conventions`（scripts/conventions/constImmutability.ts）检查导出常量容器本身为只读类型，
 * 并要求元素含对象的常量表在本文件中有对应的 `@ts-expect-error` 改写断言。
 * `@ts-expect-error` 只压制类型报错，底下那行若被调用仍会执行；编译期断言放在不调用的函数中，
 * 以 `void assert*Readonly;` 保持引用而不修改共享表。
 */

function assertReleaseAndLogConstantsReadonly(): void {
  // @ts-expect-error 发行平台表禁止调用方增删。
  RELEASE_PLATFORMS.push("mock-platform");
  // @ts-expect-error 发行包随带源码资产路径表禁止调用方增删。
  RELEASE_BUNDLED_PATHS.push("mock-bundled");
  // @ts-expect-error 必需入口表禁止调用方增删。
  RELEASE_REQUIRED_FILES.push("mock-entry");
  // @ts-expect-error 版本表达式的游标禁止调用方改写。
  RELEASE_VERSION_PATTERN.lastIndex = 1;
  // @ts-expect-error 日志 URL 表达式的游标禁止调用方改写。
  LOGGER_HTTP_URL_PATTERN.lastIndex = 1;
  // @ts-expect-error 日志敏感字段名表禁止调用方增删。
  LOGGER_SENSITIVE_FIELD_NAMES.push("mock-field");
  // @ts-expect-error 日志级别枚举表禁止调用方增删。
  LOG_LEVELS.push("info");
  // @ts-expect-error 日志级别优先级映射表禁止调用方改写。
  LOG_LEVEL_PRIORITY.info = 99;
  // @ts-expect-error 日志级别对应 console 方法映射表禁止调用方改写。
  CONSOLE_METHOD_BY_LOG_LEVEL.operation = "warn";
  // @ts-expect-error 日志级别输出到原生 console 的标签前缀映射表禁止调用方改写。
  CONSOLE_PREFIX_BY_LOG_LEVEL.operation = "[OP]";
  // @ts-expect-error AI 用量 token 行允许字段表禁止调用方增删。
  AI_CACHE_TOKEN_ROW_ALLOWED_FIELDS.push("mockField");
  // @ts-expect-error AI 用量合计允许字段表禁止调用方增删。
  AI_CACHE_TOTALS_ALLOWED_FIELDS.push("mockField");
  // @ts-expect-error AI 用量汇总允许字段表禁止调用方增删。
  AI_CACHE_SUMMARY_ALLOWED_FIELDS.push("mockField");
}
void assertReleaseAndLogConstantsReadonly;

function assertAiPromptAndToolConstantsReadonly(): void {
  // @ts-expect-error 回复上下文的分段文案禁止调用方改写（深层只读）。
  REPLY_CONTEXT_SECTION_TEXT.referenceMemory.header = "mock";
  // @ts-expect-error 自我动作标签正则数组元素游标禁止调用方改写。
  SELF_ACTION_TAG_PATTERNS[0]!.lastIndex = 1;
  // @ts-expect-error Gemini 服务端工具配置禁止调用方改写。
  GEMINI_SERVER_TOOL_CONFIG.includeServerSideToolInvocations = true;
  // @ts-expect-error OpenAI 服务端联网检索工具单例禁止调用方改写。
  OPENAI_WEB_SEARCH_TOOL.type = "function";
  // @ts-expect-error send_message 静态参数 schema 禁止调用方改写。
  SEND_MESSAGE_PARAMETERS_SCHEMA.type = "array";
  // @ts-expect-error 围栏正则的游标禁止调用方改写。
  REPLY_CODE_FENCE_PATTERN.lastIndex = 1;
  // @ts-expect-error 生图宽高比正则的游标禁止调用方改写。
  IMAGE_ASPECT_RATIO_INPUT_PATTERN.lastIndex = 1;
  // @ts-expect-error 配额拒绝回复轮次结果禁止调用方改写。
  QUEUE_REJECTED_REPLY_TURN.ok = true;
  // @ts-expect-error 配额拒绝回复轮次的空函数调用列表禁止调用方追加。
  QUEUE_REJECTED_REPLY_TURN.functionCalls.push({ name: "x", argumentsJson: "{}" });
  // @ts-expect-error 配额拒绝文本生成结果禁止调用方改写。
  QUEUE_REJECTED_TEXT_RESULT.ok = true;
  // @ts-expect-error 配额拒绝语音合成结果禁止调用方改写。
  QUEUE_REJECTED_SPEECH_ATTEMPT.ok = true;
  // @ts-expect-error 配额拒绝联网检索结果禁止调用方改写。
  QUEUE_REJECTED_WEB_SEARCH_RESULT.ok = true;
}
void assertAiPromptAndToolConstantsReadonly;

function assertDiskIORequestOutcomesReadonly(): void {
  // @ts-expect-error 共用的超时结局禁止调用方改写。
  DISK_IO_REQUEST_TIMED_OUT.ok = true;
  // @ts-expect-error 共用的拒收结局禁止调用方改写。
  DISK_IO_REQUEST_REJECTED.ok = true;
}
void assertDiskIORequestOutcomesReadonly;

function assertAiWorkerJobFailuresReadonly(): void {
  // @ts-expect-error 共用的不可用结局禁止调用方改写。
  AI_WORKER_JOB_UNAVAILABLE.reason = "aborted";
  // @ts-expect-error 共用的取消结局禁止调用方改写。
  AI_WORKER_JOB_ABORTED.reason = "timed out";
  // @ts-expect-error 共用的超时结局禁止调用方改写。
  AI_WORKER_JOB_TIMED_OUT.ok = true;
}
void assertAiWorkerJobFailuresReadonly;

function assertAdPunishmentActionsReadonly(): void {
  // @ts-expect-error 全局封禁处罚动作禁止调用方改写。
  AD_PUNISHMENT_BLOCK_GLOBAL.kind = "kick";
  // @ts-expect-error 仅删消息处罚动作禁止调用方改写。
  AD_PUNISHMENT_DELETE_ONLY.kind = "kick";
  // @ts-expect-error 本群封禁处罚动作禁止调用方改写。
  AD_PUNISHMENT_BAN_CHAT.kind = "kick";
  // @ts-expect-error 移出本群处罚动作禁止调用方改写。
  AD_PUNISHMENT_KICK.kind = "banChat";
}
void assertAdPunishmentActionsReadonly;

/** 回复工具集、已接纳动作与调用链 owner 是构造后只读的句柄。 */
function assertReplyToolHandlesReadonly(
  toolset: ReplyToolset,
  action: PreparedReplyAction,
  chains: ReplyActionChains
): void {
  // @ts-expect-error 工具声明在整轮内不可替换。
  toolset.functions = [];
  // @ts-expect-error 接纳边界由工具集构造时固定。
  toolset.executeOutcome = (): never => {
    throw new Error("immutable");
  };
  // @ts-expect-error 排空入口不可替换。
  toolset.settle = async (): Promise<void> => {};
  // @ts-expect-error 乐观回执在接纳后不可改写。
  action.result = "";
  // @ts-expect-error 已接纳链的执行函数不可改写。
  action.run = async (): Promise<string> => "";
  // @ts-expect-error 调用链 owner 的入口不可替换。
  chains.start = (): void => {};
  // @ts-expect-error 调用链追踪入口不可替换。
  chains.track = (): void => {};
}
void assertReplyToolHandlesReadonly;

function assertVoiceLanguagePromptsReadonly(): void {
  // @ts-expect-error 调用方不能替换某种台词语言的整份文案。
  VOICE_LANGUAGE_PROMPTS.ja = VOICE_LANGUAGE_PROMPTS.en;
  // @ts-expect-error 单份文案的工具说明不可修改。
  VOICE_LANGUAGE_PROMPTS.zh.sendVoiceInstruction = "changed";
  // @ts-expect-error 行动段文案不可修改。
  VOICE_LANGUAGE_PROMPTS.en.replyActionInstruction = "changed";
  // @ts-expect-error 朗读语言要求不可修改。
  VOICE_LANGUAGE_PROMPTS.ja.speechLanguageStyle = "changed";
  // @ts-expect-error 台词语言闭集禁止调用方增删。
  TTS_BOT_LANGUAGES.push("ja");
}
void assertVoiceLanguagePromptsReadonly;

function assertAtmosphereReadonly(): void {
  // @ts-expect-error 调用方不能替换风格表。
  ATMOSPHERE_TEXTS.plain = ATMOSPHERE_TEXTS.teasing;
  // @ts-expect-error 普通版菜单元素不可修改。
  ATMOSPHERE_TEXTS.plain.BOT_COMMANDS[0]!.description = "changed";
  // @ts-expect-error 默认版菜单容器不可扩容。
  ATMOSPHERE_TEXTS.teasing.BOT_COMMANDS.push({ command: "extra", description: "changed" });
  // @ts-expect-error 文案格式化函数不可替换。
  ATMOSPHERE_TEXTS.plain.NOTICE_TEXTS.copyAlreadyRunning = (): string => "changed";
  // @ts-expect-error 权限说明表不可修改。
  ATMOSPHERE_TEXTS.plain.WHITELIST_PERMISSION_HELP.isCanMute = "changed";
  // @ts-expect-error 清理上下文权限说明不可修改。
  ATMOSPHERE_TEXTS.plain.WHITELIST_PERMISSION_HELP.isCanClearContext = "changed";
  // @ts-expect-error 嵌套目标提示不可修改。
  ATMOSPHERE_TEXTS.plain.PERMISSION_COMMAND_TEXTS.target.selfTarget = "changed";
  // @ts-expect-error 运势固定评语不可修改。
  ATMOSPHERE_TEXTS.plain.LUCK_TIER_COMMENTS.大吉 = "changed";
  // @ts-expect-error 默认运势固定评语不可修改。
  ATMOSPHERE_TEXTS.teasing.LUCK_TIER_COMMENTS.大吉 = "changed";
  // @ts-expect-error 普通版广告包黑名单命令文案不可修改。
  ATMOSPHERE_TEXTS.plain.AD_DETECT_BLACKLIST_TEXTS.usage = "changed";
  // @ts-expect-error 默认版广告包黑名单命令格式化函数不可替换。
  ATMOSPHERE_TEXTS.teasing.AD_DETECT_BLACKLIST_TEXTS.listEmpty = (): string => "changed";
  // @ts-expect-error 普通版 BOT_COMMANDS 不可增删。
  PlainCommands.BOT_COMMANDS.push({ command: "extra", description: "changed" });
  // @ts-expect-error 普通版 BOT_COMMANDS 元素字段不可改写。
  PlainCommands.BOT_COMMANDS[0]!.description = "changed";
  // @ts-expect-error 普通版 AI_CHAT_TOGGLE_TEXTS 只读。
  PlainCommands.AI_CHAT_TOGGLE_TEXTS.enabled = "changed";
  // @ts-expect-error 普通版 AD_DETECT_TOGGLE_TEXTS 只读。
  PlainCommands.AD_DETECT_TOGGLE_TEXTS.alreadyEnabled = "changed";
  // @ts-expect-error 普通版 AD_DETECT_BLACKLIST_TEXTS 只读。
  PlainCommands.AD_DETECT_BLACKLIST_TEXTS.usage = "changed";
  // @ts-expect-error 普通版 FLOOD_CONTROL_TOGGLE_TEXTS 只读。
  PlainCommands.FLOOD_CONTROL_TOGGLE_TEXTS.alreadyDisabled = "changed";
  // @ts-expect-error 普通版 ANTI_RAID_TOGGLE_TEXTS 只读。
  PlainCommands.ANTI_RAID_TOGGLE_TEXTS.usage = "changed";
  // @ts-expect-error 普通版 INIT_TOGGLE_TEXTS 只读。
  PlainCommands.INIT_TOGGLE_TEXTS.enabled = "changed";
  // @ts-expect-error 普通版 BLOCK_TARGET_TEXTS 只读。
  PlainCommands.BLOCK_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 UNBLOCK_TARGET_TEXTS 只读。
  PlainCommands.UNBLOCK_TARGET_TEXTS.selfTarget = "changed";
  // @ts-expect-error 普通版 MUTE_TARGET_TEXTS 只读。
  PlainCommands.MUTE_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 UNMUTE_TARGET_TEXTS 只读。
  PlainCommands.UNMUTE_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 COPY_TARGET_TEXTS 只读。
  PlainCommands.COPY_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 REVERSE_COPY_TARGET_TEXTS 只读。
  PlainCommands.REVERSE_COPY_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 NYA_COPY_TARGET_TEXTS 只读。
  PlainCommands.NYA_COPY_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 STEAL_ICON_TARGET_TEXTS 只读。
  PlainCommands.STEAL_ICON_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 DELETE_MESSAGE_TARGET_TEXTS 只读。
  PlainDeleteMessage.DELETE_MESSAGE_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 DELETE_MESSAGE_STOP_TARGET_TEXTS 只读。
  PlainDeleteMessage.DELETE_MESSAGE_STOP_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 GAG_INLINE_RESULT_TEXTS 只读。
  PlainGag.GAG_INLINE_RESULT_TEXTS.channelTitle = "changed";
  // @ts-expect-error 普通版 GAG_TARGET_TEXTS 只读。
  PlainGag.GAG_TARGET_TEXTS.selfTarget = "changed";
  // @ts-expect-error 普通版 UNGAG_TARGET_TEXTS 只读。
  PlainGag.UNGAG_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 H_IMAGE_TEXTS 只读。
  PlainHImage.H_IMAGE_TEXTS.usage = "changed";
  // @ts-expect-error 普通版 INFO_TEXTS 只读。
  PlainInfo.INFO_TEXTS.unknownUser = "changed";
  // @ts-expect-error 普通版 INFO_TARGET_TEXTS 只读。
  PlainInfo.INFO_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 LUCK_TIER_COMMENTS 只读。
  PlainLuck.LUCK_TIER_COMMENTS.大吉 = "changed";
  // @ts-expect-error 普通版 NOTICE_TEXTS 只读。
  PlainNotices.NOTICE_TEXTS.copyAlreadyRunning = (): string => "changed";
  // @ts-expect-error 普通版 QA_COMMAND_TEXTS 只读。
  PlainQa.QA_COMMAND_TEXTS.emptyList = "changed";
  // @ts-expect-error 普通版 TRANSLATE_TOGGLE_TEXTS 只读。
  PlainTranslate.TRANSLATE_TOGGLE_TEXTS.usage = "changed";
  // @ts-expect-error 普通版 TRANSLATE_TARGET_TEXTS 只读。
  PlainTranslate.TRANSLATE_TARGET_TEXTS.missingTarget = "changed";
  // @ts-expect-error 普通版 WED_BUTTON_TEXTS 只读。
  PlainWed.WED_BUTTON_TEXTS.accept = "changed";
  // @ts-expect-error 普通版 WED_TEXTS 只读。
  PlainWed.WED_TEXTS.selfTarget = "changed";
  // @ts-expect-error 普通版 WHITELIST_PERMISSION_HELP 只读。
  PlainWhitelist.WHITELIST_PERMISSION_HELP.isCanMute = "changed";
  // @ts-expect-error 普通版 PERMISSION_COMMAND_TEXTS 只读。
  PlainWhitelist.PERMISSION_COMMAND_TEXTS.usage = "changed";
  // @ts-expect-error 普通版 PERMISSION_COMMAND_TEXTS.target 嵌套对象只读。
  PlainWhitelist.PERMISSION_COMMAND_TEXTS.target.selfTarget = "changed";
  // @ts-expect-error 普通版 WHITE_COMMAND_TEXTS 只读。
  PlainWhitelist.WHITE_COMMAND_TEXTS.usage = "changed";
  // @ts-expect-error 普通版 WHITE_COMMAND_TEXTS.target 嵌套对象只读。
  PlainWhitelist.WHITE_COMMAND_TEXTS.target.missingTarget = "changed";
}
void assertAtmosphereReadonly;

function assertConfigUrlPoliciesReadonly(): void {
  // @ts-expect-error AI base_url URL 策略容器与协议列表必须在编译期保持只读。
  AGENT_BASE_URL_POLICY.allowLoopbackHttp = false;
  // @ts-expect-error allowedProtocols 只读数组不允许就地追加。
  AGENT_BASE_URL_POLICY.allowedProtocols.push("http:");
  // @ts-expect-error Mini App 入口 URL 策略容器与协议列表必须在编译期保持只读。
  MINI_APP_URL_POLICY.rejectQuery = false;
  // @ts-expect-error allowedProtocols 只读数组不允许就地追加。
  MINI_APP_URL_POLICY.allowedProtocols.push("http:");
  // @ts-expect-error 仅 https URL 策略容器与协议列表必须在编译期保持只读。
  HTTPS_CONFIG_URL_POLICY.rejectUserInfo = true;
  // @ts-expect-error allowedProtocols 只读数组不允许就地追加。
  HTTPS_CONFIG_URL_POLICY.allowedProtocols.push("http:");
  // @ts-expect-error http(s) URL 策略容器与协议列表必须在编译期保持只读。
  HTTP_OR_HTTPS_CONFIG_URL_POLICY.rejectFragment = true;
  // @ts-expect-error allowedProtocols 只读数组不允许就地追加。
  HTTP_OR_HTTPS_CONFIG_URL_POLICY.allowedProtocols.push("https:");
}
void assertConfigUrlPoliciesReadonly;

function assertGcCpuBudgetsReadonly(): void {
  // @ts-expect-error CPU 分档表不允许调用方增删规则。
  HOT_PATH_GC_CPU_BUDGETS.push({ minCpuCount: 1, maxPausePercent: 100 });
  // @ts-expect-error 每档 GC 暂停预算在编译期只读。
  HOT_PATH_GC_CPU_BUDGETS[0]!.maxPausePercent = 100;
  // @ts-expect-error 每档 CPU 下界在编译期只读。
  HOT_PATH_GC_CPU_BUDGETS[0]!.minCpuCount = 1;
}
void assertGcCpuBudgetsReadonly;

function assertTranslateConstantsReadonly(): void {
  // @ts-expect-error 翻译方向代码表由常量模块持有。
  TRANSLATE_LANGUAGE_CODES.en = "en";
  // @ts-expect-error 翻译方向显示表不得由调用方改写。
  TRANSLATE_LANGUAGE_LABELS.cn = "中文";
  // @ts-expect-error 乌克兰语代码不得由调用方改写。
  TRANSLATE_LANGUAGE_CODES.uk = "ua";
  // @ts-expect-error 俄语显示标签不得由调用方改写。
  TRANSLATE_LANGUAGE_LABELS.ru = "changed";
  // @ts-expect-error 翻译命令目标提示只读。
  TRANSLATE_TARGET_TEXTS.missingTarget = "changed";
}
void assertTranslateConstantsReadonly;

function assertWedRecoveryPriorityReadonly(): void {
  // @ts-expect-error 恢复顺序常量不得由调用方改写。
  DISK_IO_RESPAWN_PRIORITIES.WED_MEMBERS = 0;
}
void assertWedRecoveryPriorityReadonly;

function assertConstantTablesReadonly(): void {
  // @ts-expect-error Agent 示例占位凭据表由配置严格解析共享，不允许追加。
  AGENT_API_KEY_PLACEHOLDERS.push("replace-with-extra-api-key");
  // @ts-expect-error 只读数组不允许就地追加
  AGENT_CAPABILITY_NAMES.push("video");
  // @ts-expect-error 只读数组不允许按下标改写
  AGENT_AI_CHAT_REQUIRED_CAPABILITIES[0] = "image";
  // @ts-expect-error 只读数组不允许就地追加
  BOT_COMMANDS.push({ command: "x", description: "x" });
  // @ts-expect-error 只读数组不允许按下标改写
  RANDOM_ECHO_MODES[0] = "nya";
  // @ts-expect-error 只读数组不允许排序（原地改动）
  LUCK_TIERS.sort();
  // @ts-expect-error gag 替换候选跨所有 inline 查询共享，不允许追加
  GAG_REPLACEMENT_CHARACTERS.push("篡改");
  // @ts-expect-error gag 操作保底档位不允许追加
  GAG_MIN_OPERATION_TIERS.push([99, 99]);
  // @ts-expect-error 问答字段标签是投递消息的唯一判据，追加一个就等于放宽认领口径
  QA_QUESTION_LABELS.push("篡改:");
  // @ts-expect-error 同上；答案标签同样跨每条投递消息共享
  QA_ANSWER_LABELS.push("篡改:");
  // @ts-expect-error 共享空实体表被每条无代码块的问答直答复用，追加会污染所有调用方
  EMPTY_MESSAGE_ENTITIES.push({ type: "bold", offset: 0, length: 1 });
  // @ts-expect-error 共享空实体表元素字段只读
  EMPTY_MESSAGE_ENTITIES[0]!.length = 1;
  // @ts-expect-error teardown 派发顺序是承重的（同步段顺序 + 穷尽 owner），不允许追加
  CHAT_TEARDOWN_ORDER.push("copy");
  // @ts-expect-error 同上，也不允许按下标换掉某个 owner
  CHAT_TEARDOWN_ORDER[0] = "qa";
}
void assertConstantTablesReadonly;

function assertFixedPayloadsAndEmptyListsReadonly(): void {
  // @ts-expect-error 模态关闭结果必须只读。
  Media.MEDIA_CLOSED_RESULT.ok = false;
  // @ts-expect-error 退避结果必须只读。
  Media.MEDIA_BACKOFF_RESULT.ok = false;
  // @ts-expect-error 拒绝结果必须只读。
  Media.MEDIA_TASK_REJECTED_RESULT.ok = false;
  // @ts-expect-error 取消结果必须只读。
  Media.MEDIA_CANCELLED_RESULT.ok = false;
  // @ts-expect-error 模态初始状态由两种模态共享，必须只读。
  Media.INITIAL_MEDIA_INPUT_STATE.support = "supported";
  // @ts-expect-error 禁用链接预览的共享载荷必须只读。
  DISABLED_LINK_PREVIEW.is_disabled = true;
  // @ts-expect-error Telegram 权限拒绝描述匹配表达式的游标禁止调用方改写。
  TELEGRAM_PERMISSION_DENIED_DESCRIPTION_PATTERN.lastIndex = 1;
  // @ts-expect-error 广告候选的共享空列表不得追加。
  EMPTY_AD_CANDIDATE_ENTRIES.push({});
  // @ts-expect-error 自定义表情负缓存共享单例禁止调用方改写。
  MISSING_CUSTOM_EMOJI_META.setName = "pack";
  // @ts-expect-error 多模态广告检测空解析结果共享单例禁止调用方改写。
  EMPTY_RESOLVED_AD_BUNDLE_MEDIA.hasUncheckedAttachments = true;
  // @ts-expect-error 多模态广告检测空切片的附件数组禁止调用方追加。
  EMPTY_RESOLVED_AD_BUNDLE_MEDIA.combined.attachments.push({} as never);
  // @ts-expect-error 多模态广告检测附件内层 VisionImage 字段只读。
  EMPTY_RESOLVED_AD_BUNDLE_MEDIA.combined.attachments[0]!.image.mime = "image/jpeg";
  // @ts-expect-error OpenAI 输出的共享空列表不得追加。
  EMPTY_OUTPUT_ITEMS.push({});
  // @ts-expect-error 各供应商共用的无工具调用空列表不得追加。
  EMPTY_FUNCTION_CALLS.push({});
  // @ts-expect-error 贴纸共享空菜单不得追加。
  EMPTY_STICKER_MENU.push({});
  // @ts-expect-error 验证状态机共享的空效果表不得追加。
  NO_VERIFICATION_EFFECTS.push({ kind: "sendReminder", label: "x", isBot: false });
  // @ts-expect-error 验证状态机共享空效果表元素字段只读。
  NO_VERIFICATION_EFFECTS[0]!.kind = "kickMember";
  // @ts-expect-error 私密模式状态机共享的空效果表不得追加。
  NO_LOCKDOWN_EFFECTS.push({ kind: "persistState" });
  // @ts-expect-error 私密模式状态机共享空效果表元素字段只读。
  NO_LOCKDOWN_EFFECTS[0]!.kind = "persistState";
  // @ts-expect-error 模态支持度状态机共享的空效果表不得追加。
  Media.NO_MEDIA_INPUT_EFFECTS.push({ kind: "logMisconfiguredMediaEndpoint", capability: "media" });
}
void assertFixedPayloadsAndEmptyListsReadonly;

function assertObjectElementFieldsReadonly(): void {
  // @ts-expect-error BotCommand 元素经 Readonly<> 包裹，字段只读
  BOT_COMMANDS[0]!.command = "hijacked";
  // @ts-expect-error LuckTier 自身字段即为 readonly
  LUCK_TIERS[0]!.weight = 999;
  // @ts-expect-error LuckTier.fortunePercentRange 是只读元组
  LUCK_TIERS[0]!.fortunePercentRange[0] = 0;
  // @ts-expect-error gag 档位里的上界与保底数同样是只读元组
  GAG_MIN_OPERATION_TIERS[0]![0] = 99;
  // @ts-expect-error SafetySetting 元素经 Readonly<> 包裹，字段只读
  GEMINI_SAFETY_SETTINGS[0]!.threshold = undefined;
}
void assertObjectElementFieldsReadonly;

function assertRecordConstantsReadonly(): void {
  // @ts-expect-error OpenAI 任意画幅尺寸表不允许覆盖既有比例
  OPENAI_FLEXIBLE_IMAGE_SIZE_BY_ASPECT_RATIO["1:1"] = "1536x1536";
  // @ts-expect-error OpenAI 标准画幅尺寸表同样只读
  OPENAI_STANDARD_IMAGE_SIZE_BY_ASPECT_RATIO["1:1"] = "1536x1536";
  // @ts-expect-error Readonly<ChatPermissions> 的字段只读
  MUTED_CHAT_PERMISSIONS.can_send_messages = true;
  // @ts-expect-error Readonly<Record<number, string>> 不允许新增/覆盖键
  WEATHER_CODE_DESCRIPTIONS[0] = "篡改";
  // @ts-expect-error 权限中文名表被 /bot_status 回执与缺权限提示共用，改坏它等于
  // 对着所有群报错一个权限位的含义。
  BOT_CHAT_PERMISSION_LABELS.canDeleteMessages = "篡改";
  // @ts-expect-error 群功能开关中文名表被 /bot_status 功能块使用，不允许调用方改写。
  BOT_STATUS_FEATURE_LABELS.isInitEnabled = "篡改";
  // @ts-expect-error 群功能开关描述表被开关命令与 Mini App 共用，不允许整项替换。
  CHAT_FEATURE_SWITCHES.aiChat = CHAT_FEATURE_SWITCHES.translation;
  // @ts-expect-error 描述项字段只读；改写落盘原因串会让两条入口的诊断不再同源。
  CHAT_FEATURE_SWITCHES.antiRaid.persistReason = "篡改";
  // @ts-expect-error Readonly<WhitelistPermissions> 的字段只读；这份默认值被
  // setWhitelistMembership 逐条展开复用，写坏它等于改掉此后所有新增成员的缺省权限。
  DEFAULT_WHITELIST_PERMISSIONS.isCanBlock = true;
  // @ts-expect-error 新增白名单授权默认值同样只能在编译期读取。
  DEFAULT_WHITELIST_PERMISSIONS.isCanWhiteOther = true;
  // @ts-expect-error Readonly<WhitelistPermissions> 的字段只读；这一份是
  // getEffectiveWhitelistPermissions 直接交给调用方的超级管理员视图，写坏它
  // 就是当场把超级管理员降权。
  SUPER_ADMIN_WHITELIST_PERMISSIONS.isCanBlock = false;
  // @ts-expect-error 非白名单 query 复用这份逐项 false 视图，不允许调用方改写。
  NON_WHITELIST_PERMISSIONS.isCanBlock = true;
  // @ts-expect-error 临时广告免检共享这份仅广告豁免视图，不允许调用方扩权。
  TEMPORARY_AD_BYPASS_PERMISSIONS.isCanMute = true;
  // @ts-expect-error 权限键规范化索引是跨命令调用共享的只读查表，不允许增删。
  WHITELIST_PERMISSION_KEY_BY_LOWERCASE.set("x", "isCanMute");
  // 逐场景纳秒软上报阈值不是代码常量：它随运行时重测而变，存放在仓库根 performance-result.json 里，
  // 只读性由 test/perf/hotPathGateResult.test.ts 在解析结果上断言。
}
void assertRecordConstantsReadonly;

/**
 * 开关命令文案表是跨调用方共享的单例：resolveSuperAdminToggleArg 与 toggleReplyText 各读一次。
 * ToggleCommandTexts 的字段本身声明为 readonly，这里逐张确认那层只读在常量声明处没有被放宽。
 */
function assertWhitelistCommandTextsReadonly(): void {
  // @ts-expect-error PermissionCommandTexts.usage 只读
  PERMISSION_COMMAND_TEXTS.usage = "篡改";
  // @ts-expect-error PermissionCommandTexts.superAdminTarget 只读
  PERMISSION_COMMAND_TEXTS.superAdminTarget = "篡改";
  // @ts-expect-error CommandTargetMessages.selfTarget 只读；嵌套一层同样锁死
  PERMISSION_COMMAND_TEXTS.target.selfTarget = "篡改";
  // @ts-expect-error WhiteCommandTexts.usage 只读
  WHITE_COMMAND_TEXTS.usage = "篡改";
  // @ts-expect-error WhiteCommandTexts.alreadyEnabled 只读
  WHITE_COMMAND_TEXTS.alreadyEnabled = (): string => "篡改";
  // @ts-expect-error CommandTargetMessages.missingTarget 只读
  WHITE_COMMAND_TEXTS.target.missingTarget = "篡改";
}
void assertWhitelistCommandTextsReadonly;

function assertRandomImageAndHImageConstantsReadonly(): void {
  // @ts-expect-error RANDOM_IMAGE_EXTENSIONS 是 ReadonlyMap，没有 set
  RANDOM_IMAGE_EXTENSIONS.set(".gif", "image/png");
  // @ts-expect-error H_IMAGE_TEXTS.usage 只读
  H_IMAGE_TEXTS.usage = "篡改";
  // @ts-expect-error H_IMAGE_TEXTS.tooLarge 只读
  H_IMAGE_TEXTS.tooLarge = (): string => "篡改";
}
void assertRandomImageAndHImageConstantsReadonly;

function assertCommandTargetTextsReadonly(): void {
  // @ts-expect-error CommandTargetMessages.missingTarget 只读
  BLOCK_TARGET_TEXTS.missingTarget = "篡改";
  // @ts-expect-error CommandTargetMessages.selfTarget 只读
  UNBLOCK_TARGET_TEXTS.selfTarget = "篡改";
  // @ts-expect-error CommandTargetMessages.invalidUsername 只读
  MUTE_TARGET_TEXTS.invalidUsername = (): string => "篡改";
  // @ts-expect-error CommandTargetMessages.unknownUsername 只读
  UNMUTE_TARGET_TEXTS.unknownUsername = (): string => "篡改";
  // @ts-expect-error CommandTargetMessages.conflictingTarget 只读
  COPY_TARGET_TEXTS.conflictingTarget = (): string => "篡改";
  // @ts-expect-error CommandTargetMessages.missingTarget 只读
  REVERSE_COPY_TARGET_TEXTS.missingTarget = "篡改";
  // @ts-expect-error CommandTargetMessages.selfTarget 只读
  NYA_COPY_TARGET_TEXTS.selfTarget = "篡改";
  // @ts-expect-error CommandTargetMessages.unknownUsername 只读
  TRANSLATE_TARGET_TEXTS.unknownUsername = (): string => "篡改";
  // @ts-expect-error CommandTargetMessages.missingTarget 只读
  STEAL_ICON_TARGET_TEXTS.missingTarget = "篡改";
  // @ts-expect-error gag 的目标文案表同样跨调用共享，不允许改写
  GAG_TARGET_TEXTS.selfTarget = "篡改";
  // @ts-expect-error ungag 的目标文案表同样跨调用共享，不允许改写
  UNGAG_TARGET_TEXTS.missingTarget = "篡改";
  // @ts-expect-error gag inline 结果文案表同样跨调用共享，不允许改写
  GAG_INLINE_RESULT_TEXTS.channelTitle = "篡改";
}
void assertCommandTargetTextsReadonly;

function assertToggleCommandTextsReadonly(): void {
  // @ts-expect-error ToggleCommandTexts.enabled 只读
  AI_CHAT_TOGGLE_TEXTS.enabled = "篡改";
  // @ts-expect-error ToggleCommandTexts.alreadyEnabled 只读
  AD_DETECT_TOGGLE_TEXTS.alreadyEnabled = "篡改";
  // @ts-expect-error ToggleCommandTexts.alreadyDisabled 只读
  FLOOD_CONTROL_TOGGLE_TEXTS.alreadyDisabled = "篡改";
  // @ts-expect-error ToggleCommandTexts.usage 只读
  TRANSLATE_TOGGLE_TEXTS.usage = "篡改";
  // @ts-expect-error ToggleCommandTexts.rejection 只读
  INIT_TOGGLE_TEXTS.rejection = (): string => "篡改";
}
void assertToggleCommandTextsReadonly;

/**
 * 这张表是 `getChatState` 在「这个群还没有任何状态」时交出去的全进程共享对象。
 * 除了常量声明本身，访问器的返回类型也要锁住：`readonly` 不参与 TS 的可赋值性判定，
 * 返回类型写回可变的 `ChatState` 时，第二条断言会因「预期的错误没有发生」让 typecheck 报 TS2578。
 */
function assertDefaultChatStateReadonly(): void {
  // @ts-expect-error Readonly<ChatState> 的字段只读
  DEFAULT_CHAT_STATE.isInitEnabled = true;
  // @ts-expect-error getChatState 返回 Readonly<ChatState>，不得经它改状态
  getChatState(-1).botPermissions = undefined;
  const permissions = getChatState(-1).botPermissions;
  if (permissions === undefined) return;
  // @ts-expect-error 权限快照构造后逐位只读，只允许主线程整体替换 State 字段
  permissions.canDeleteMessages = true;
}
void assertDefaultChatStateReadonly;

function assertMentionFactsReadonly(): void {
  // @ts-expect-error 未提及任何人时共享的提及事实不可修改。
  NO_MENTION_FACTS.isMentioned = true;
  // @ts-expect-error 只提及机器人时共享的提及事实不可修改。
  BOT_MENTION_FACTS.hasOtherMention = true;
  // @ts-expect-error 只提及他人时共享的提及事实不可修改。
  OTHER_MENTION_FACTS.isMentioned = true;
  // @ts-expect-error 同时提及时共享的提及事实不可修改。
  BOTH_MENTION_FACTS.hasOtherMention = false;
}
void assertMentionFactsReadonly;

function assertJoinExemptionsReadonly(): void {
  // @ts-expect-error 没有豁免来源时共享的入群豁免结论不可修改。
  NO_JOIN_EXEMPTION.exempt = true;
  // @ts-expect-error 身份豁免时共享的入群豁免结论不可修改。
  IDENTITY_JOIN_EXEMPTION.viaChannelComment = true;
  // @ts-expect-error 评论区豁免时共享的入群豁免结论不可修改。
  CHANNEL_COMMENT_JOIN_EXEMPTION.exempt = false;
  // @ts-expect-error 清理已结清的共享结果不可修改。
  VERIFICATION_CLEANUP_SETTLED.missed = 1;
}
void assertJoinExemptionsReadonly;

function assertBotAtmospheresReadonly(): void {
  // @ts-expect-error 部署枚举到通知风格的映射不能由调用方改写。
  BOT_ATMOSPHERES.normal = "teasing";
}
void assertBotAtmospheresReadonly;

function assertDefaultAssetConfigReadonly(): void {
  // @ts-expect-error 内置素材缺省快照也是 holder 初值，调用方不能改写。
  DEFAULT_ASSET_CONFIG.gagThumbnailUrl = "https://changed.example/g.png";
  // @ts-expect-error 默认头像来源同样只读，不能就地改成别的来源。
  DEFAULT_ASSET_CONFIG.botDefaultAvatar.kind = "path";
}
void assertDefaultAssetConfigReadonly;

function assertToolDeclarationsReadonly(): void {
  // @ts-expect-error 静态查询工具清单不能由调用方增删。
  TOOL_DECLARATIONS.push(TOOL_DECLARATIONS[0]!);
  // @ts-expect-error 工具声明的字段同样只读，不能就地改名。
  TOOL_DECLARATIONS[0]!.name = "changed";
  // @ts-expect-error AI 工具参数 JSON Schema 禁止调用方改写。
  TOOL_DECLARATIONS[0]!.parametersJsonSchema.type = "string";
  // @ts-expect-error 检索工具声明不可修改。
  WEB_SEARCH_TOOL_DECLARATION.name = "changed";
  // @ts-expect-error Google 搜索工具参数 JSON Schema 禁止调用方改写。
  WEB_SEARCH_TOOL_DECLARATION.parametersJsonSchema.type = "string";
}
void assertToolDeclarationsReadonly;

function assertWebDigestConstantsReadonly(): void {
  // @ts-expect-error 组稿 JSON Schema 不可修改。
  WEB_DIGEST_JSON_SCHEMA.type = "array";
  // @ts-expect-error 组稿 JSON Schema 嵌套字段与 required 列表不可修改。
  WEB_DIGEST_JSON_SCHEMA.properties.sections.items.properties.items.items.properties.title.type = "number";
  // @ts-expect-error 组稿 JSON Schema 嵌套 required 列表不可追加。
  WEB_DIGEST_JSON_SCHEMA.properties.sections.items.properties.items.items.required.push("extra");
  // @ts-expect-error 组稿 JSON Schema 顶层 required 列表不可追加。
  WEB_DIGEST_JSON_SCHEMA.required.push("extra");
  // @ts-expect-error 摘要语言清单不可增删。
  WEB_DIGEST_LANGUAGES.push("fr");
  // @ts-expect-error 来源标签表不可修改。
  WEB_DIGEST_SOURCE_LABELS.zh = "changed";
  // @ts-expect-error 正文链接表达式的游标不可修改。
  WEB_DIGEST_RESEARCH_URL_PATTERN.lastIndex = 1;
  // @ts-expect-error 链接句读表达式的游标不可修改。
  WEB_DIGEST_RESEARCH_URL_TRAILING_PUNCTUATION_PATTERN.lastIndex = 1;
  // @ts-expect-error 语言称呼表不可修改。
  WEB_DIGEST_LANGUAGE_NAMES.en = "changed";
}
void assertWebDigestConstantsReadonly;

function assertAdDetectSchemaReadonly(): void {
  // @ts-expect-error 广告检测 Schema 的字段形态不可修改。
  AD_DETECT_JSON_SCHEMA.properties.ad.type = "boolean";
  // @ts-expect-error 广告检测 Schema 的必填字段清单不可扩容。
  AD_DETECT_JSON_SCHEMA.required.push("extra");
  // @ts-expect-error 带贴纸/表情包归因的广告检测 Schema 嵌套字段形态不可修改。
  AD_DETECT_PACK_JSON_SCHEMA.properties.ad_sticker_packs.items.type = "string";
  // @ts-expect-error 带贴纸/表情包归因的广告检测 Schema 必填字段清单不可扩容。
  AD_DETECT_PACK_JSON_SCHEMA.required.push("extra");
  // @ts-expect-error 广告检测图片文件 MIME 白名单不允许调用方增删。
  AD_DETECT_IMAGE_DOCUMENT_MIME_TYPES.add("image/bmp");
  // @ts-expect-error Google Decisions 整体判定标准对象禁止调用方改写。
  AD_DETECT_DECISION_AD_CRITERIA.true_description = "changed";
  // @ts-expect-error Google Decisions 广告分类闭集字典禁止调用方改写。
  AD_DETECT_DECISION_CATEGORIES.not_ad = "changed";
  // @ts-expect-error Google Decisions 贴纸包归因标准对象禁止调用方改写。
  AD_DETECT_DECISION_STICKER_PACK_CRITERIA.false_description = "changed";
  // @ts-expect-error Google Decisions 表情包归因标准对象禁止调用方改写。
  AD_DETECT_DECISION_EMOJI_PACK_CRITERIA.true_description = "changed";
  // @ts-expect-error Google Decisions 完整路径正则游标禁止调用方改写。
  AD_DETECT_DECISIONS_FULL_PATH_PATTERN.lastIndex = 1;
  // @ts-expect-error Google Decisions 版本路径正则游标禁止调用方改写。
  AD_DETECT_DECISIONS_VERSION_PATH_PATTERN.lastIndex = 1;
  // @ts-expect-error OpenAI Decisions 路径正则游标禁止调用方改写。
  AD_DETECT_OPENAI_DECISIONS_PATH_PATTERN.lastIndex = 1;
  // @ts-expect-error OpenAI Decisions 广告分类选项列表禁止调用方增删。
  AD_DETECT_OPENAI_DECISION_CATEGORY_CHOICES.push({ value: "extra", description: "extra" });
  // @ts-expect-error OpenAI Decisions 广告分类选项条目字段禁止调用方改写。
  AD_DETECT_OPENAI_DECISION_CATEGORY_CHOICES[0]!.description = "changed";
  // @ts-expect-error ad_detect.json 顶层字段闭集不允许调用方增删。
  AD_DETECT_CONFIG_KEYS.push("extra");
  // @ts-expect-error punishment 字段闭集不允许调用方增删。
  AD_PUNISHMENT_KEYS.push("extra");
  // @ts-expect-error punishment.mute 字段闭集不允许调用方增删。
  AD_PUNISHMENT_MUTE_KEYS.push("extra");
  // @ts-expect-error punishment.kick 字段闭集不允许调用方增删。
  AD_PUNISHMENT_KICK_KEYS.push("extra");
  // @ts-expect-error 封禁范围取值表不允许调用方增删。
  AD_BLOCK_SCOPES.push("chat");
}
void assertAdDetectSchemaReadonly;

function assertStorageMigrationLineageReadonly(): void {
  // @ts-expect-error 迁移谱系表禁止调用方增删。
  STORAGE_MIGRATION_LINEAGE.push({ createdAt: 1, hash: "mock" });
  // @ts-expect-error 谱系条目禁止调用方改写。
  STORAGE_MIGRATION_LINEAGE[0]!.hash = "mock";
  // @ts-expect-error 广告包黑名单种类闭集禁止调用方增删。
  AD_PACK_BLACKLIST_KINDS.push("sticker");
}
void assertStorageMigrationLineageReadonly;

function assertMiniAppConstantsReadonly(): void {
  // @ts-expect-error Mini App 功能开关键闭集禁止调用方增删。
  MINI_APP_FEATURE_KEYS.push("init");
  // @ts-expect-error Mini App 仅 initData 鉴权策略禁止调用方改写。
  MINI_APP_INIT_DATA_AUTH_POLICY.requireSession = true;
  // @ts-expect-error Mini App 受保护资源鉴权策略禁止调用方改写。
  MINI_APP_PROTECTED_ASSET_AUTH_POLICY.requireSession = false;
  // @ts-expect-error Mini App 业务 API 鉴权策略禁止调用方改写。
  MINI_APP_API_AUTH_POLICY.requireSession = false;
  // @ts-expect-error Mini App 图库下载鉴权策略禁止调用方改写。
  MINI_APP_GALLERY_DOWNLOAD_AUTH_POLICY.encryptResponse = true;
  // @ts-expect-error Mini App 图库预览读取鉴权策略禁止调用方改写。
  MINI_APP_GALLERY_FILE_AUTH_POLICY.encryptResponse = true;
  // @ts-expect-error Mini App 图库上传鉴权策略禁止调用方改写。
  MINI_APP_GALLERY_UPLOAD_AUTH_POLICY.encryptRequest = false;
  // @ts-expect-error Mini App 配置保存鉴权策略禁止调用方改写。
  MINI_APP_CONFIG_SAVE_AUTH_POLICY.encryptResponse = false;
  // @ts-expect-error Mini App 动态配置文件名闭集禁止调用方增删。
  MINI_APP_DYNAMIC_CONFIG_FILES.push("mood.json");
  // @ts-expect-error Mini App 静态配置文件名闭集禁止调用方增删。
  MINI_APP_STATIC_CONFIG_FILES.push("bot.json");
  // @ts-expect-error Mini App 服务重启命令参数列表禁止调用方增删。
  MINI_APP_SERVICE_RESTART_COMMAND.push("--force");
  // @ts-expect-error 前端功能开关键闭集禁止调用方增删。
  FRONTEND_MINI_APP_FEATURE_KEYS.push("init");
  // @ts-expect-error Mini App 触发重认证的错误码集合禁止调用方增删。
  MINI_APP_SESSION_REAUTH_ERROR_CODES.add("EXTRA");
  // @ts-expect-error Mini App 触发门禁拒绝的错误码集合禁止调用方增删。
  MINI_APP_ACCESS_DENIED_ERROR_CODES.add("EXTRA");
  // @ts-expect-error 前端白名单权限键全集禁止调用方增删。
  FRONTEND_WHITELIST_PERMISSION_KEYS.push("isCanMute");
  // @ts-expect-error Mini App 选择器目标名单闭集禁止调用方增删。
  MINI_APP_PICKER_TARGET_LISTS.push("whitelist");
  // @ts-expect-error Mini App 选择器身份类型闭集禁止调用方增删。
  MINI_APP_PICKER_SUBJECT_KINDS.push("users");
  // @ts-expect-error Mini App 支持语言闭集禁止调用方增删。
  MINI_APP_LANGUAGES.push("zh");
  // @ts-expect-error Mini App 主题模式闭集禁止调用方增删。
  MINI_APP_THEME_MODES.push("dark");
  // @ts-expect-error Mini App 添加名单方式闭集禁止调用方增删。
  MINI_APP_IDENTITY_ADD_MODES.push("id");
  // @ts-expect-error Mini App 侧边栏菜单项闭集禁止调用方增删。
  MINI_APP_TAB_KEYS.push("status");
  // @ts-expect-error 发言记录分页档位列表禁止调用方增删。
  MINI_APP_MESSAGES_PAGE_SIZE_OPTIONS.push(50);
  // @ts-expect-error 受管群分页档位列表禁止调用方增删。
  MINI_APP_CHATS_PAGE_SIZE_OPTIONS.push(50);
  // @ts-expect-error 受管群批量清理快捷小时数预设列表禁止调用方增删。
  MINI_APP_BATCH_KICK_PRESET_HOURS.push(48);
  // @ts-expect-error 前端群内目标类别闭集禁止调用方增删。
  FRONTEND_MINI_APP_CHAT_TARGET_KINDS.push("qa");
  // @ts-expect-error Mini App 追着翻语言闭集禁止调用方增删。
  MINI_APP_TRANSLATE_LANGUAGES.push("ja");
  // @ts-expect-error 前端追着翻语言闭集禁止调用方增删。
  FRONTEND_MINI_APP_TRANSLATE_LANGUAGES.push("ja");
  // @ts-expect-error Mini App 群内目标变更动作闭集禁止调用方增删。
  MINI_APP_CHAT_TARGETS_MUTATION_ACTIONS.push("setQa");
  // @ts-expect-error 群内目标弹窗数据条目骨架行序号表禁止调用方增删。
  MINI_APP_TARGETS_SKELETON_ROW_INDICES.push(3);
  // @ts-expect-error 折叠动画缓动控制点元组禁止调用方改写。
  MINI_APP_FLIP_COLLAPSE_EASING_POINTS[0] = 0.5;
  // @ts-expect-error 折叠遍历边界标签集合禁止调用方增删。
  MINI_APP_FLIP_BOUNDARY_TAG_NAMES.push("DIV");
  // @ts-expect-error 折叠遍历边界类名集合禁止调用方增删。
  MINI_APP_FLIP_BOUNDARY_CLASS_NAMES.push("extra");
  // @ts-expect-error 配对触发器回退类名集合禁止调用方增删。
  MINI_APP_FLIP_TRIGGER_CLASS_NAMES.push("extra");
  // @ts-expect-error 默认开启内层透明度渐变的折叠类名集合禁止调用方增删。
  MINI_APP_FLIP_FADE_INNER_GRID_CLASS_NAMES.push("extra");
  // @ts-expect-error 程序跟滚中断事件名列表禁止调用方增删。
  MINI_APP_FOLLOW_SCROLL_ABORT_EVENTS.push("keydown");
  // @ts-expect-error 实时状态骨架能力行序号表禁止调用方增删。
  MINI_APP_STATUS_SKELETON_CAPABILITY_INDICES.push(6);
  // @ts-expect-error 实时状态骨架内存卡片序号表禁止调用方增删。
  MINI_APP_STATUS_SKELETON_MEMORY_INDICES.push(3);
  // @ts-expect-error 四象限拼块参考盒宽度表禁止调用方增删。
  STATUS_QUAD_CHECK_BOX_WIDTHS_PX.push(512);
  // @ts-expect-error 四象限拼块参考盒高度表禁止调用方增删。
  STATUS_QUAD_CHECK_BOX_HEIGHTS_PX.push(256);
  // @ts-expect-error 名单分页档位列表禁止调用方增删。
  MINI_APP_IDENTITY_PAGE_SIZE_OPTIONS.push(50);
  // @ts-expect-error 图库分页档位列表禁止调用方增删。
  MINI_APP_GALLERY_PAGE_SIZE_OPTIONS.push(50);
  // @ts-expect-error Mini App 广告包黑名单种类闭集禁止调用方增删。
  MINI_APP_AD_BLACKLIST_KINDS.push("sticker");
  // @ts-expect-error 前端广告包黑名单种类闭集禁止调用方增删。
  FRONTEND_MINI_APP_AD_BLACKLIST_KINDS.push("emoji");
  // @ts-expect-error 前端广告包黑名单分页档位列表禁止调用方增删。
  MINI_APP_AD_BLACKLIST_PAGE_SIZE_OPTIONS.push(100);
  // @ts-expect-error 前端广告包黑名单变更结果码闭集禁止调用方增删。
  MINI_APP_AD_BLACKLIST_MUTATION_CODES.push("AD_BLACKLIST_ADDED");
  // @ts-expect-error 内容黑名单页内预览加载更多骨架序号表禁止调用方增删。
  MINI_APP_AD_BLACKLIST_PREVIEW_SKELETON_INDICES.push(16);
  // @ts-expect-error 服务端贴纸包不存在错误匹配正则游标禁止调用方改写。
  MINI_APP_AD_BLACKLIST_STICKERSET_INVALID_PATTERN.lastIndex = 1;
  // @ts-expect-error 前端贴纸与表情包名正则游标禁止调用方改写。
  FRONTEND_STICKER_PACK_NAME_PATTERN.lastIndex = 1;
  // @ts-expect-error 前端 Telegram 网页分享链接匹配正则游标禁止调用方改写。
  MINI_APP_TELEGRAM_PACK_WEB_LINK_PATTERN.lastIndex = 1;
  // @ts-expect-error 前端 Telegram 原生深链匹配正则游标禁止调用方改写。
  MINI_APP_TELEGRAM_PACK_TG_LINK_PATTERN.lastIndex = 1;
  // @ts-expect-error QR 版本列表禁止调用方增删。
  QR_L_VERSIONS.push(9);
  // @ts-expect-error QR 最大容量列表禁止调用方增删。
  QR_L_MAX_BYTES.push(999);
  // @ts-expect-error QR 分块数列表禁止调用方增删。
  QR_L_NUM_BLOCKS.push(4);
  // @ts-expect-error QR 每块数据码字列表禁止调用方增删。
  QR_L_DATA_CODEWORDS_PER_BLOCK.push(100);
  // @ts-expect-error QR 每块纠错码字列表禁止调用方增删。
  QR_L_EC_CODEWORDS_PER_BLOCK.push(30);
  // @ts-expect-error QR 校正图形坐标表外层与内层均禁止调用方改写。
  QR_ALIGNMENT_CENTERS_V4_TO_V8[0]!.push(99);
  // @ts-expect-error QR 填充字节表禁止调用方增删。
  QR_PAD_BYTES.push(0);
}
void assertMiniAppConstantsReadonly;

/** `routes/` 各领域路由表片段是模块级共享常量，路径键与各路径下的 HTTP 方法表都不可改写。 */
function assertMiniAppBunRouteTableReadonly(routes: MiniAppBunRouteTable): void {
  // @ts-expect-error 路由表片段禁止调用方增删或替换路径。
  routes["/api/status"] = {};
  // @ts-expect-error 路径下的 HTTP 方法表禁止调用方替换处理器。
  routes["/api/status"]!.GET = async (): Promise<Response> => new Response(null);
}
void assertMiniAppBunRouteTableReadonly;

function assertDeploymentConfigReadonly(
  botConfig: BotConfig,
  cronConfig: CronConfig,
  cronTask: CronTask
): void {
  // @ts-expect-error BotConfig 的 miniApp 字段与内层配置禁止调用方改写。
  botConfig.miniApp = undefined;
  // @ts-expect-error BotMiniAppConfig 密码字段禁止调用方改写。
  botConfig.miniApp!.password = "mock";
  // @ts-expect-error CronConfig 定时任务列表禁止调用方增删。
  cronConfig.push(cronTask);
  // @ts-expect-error CronTask 调度字段禁止调用方改写。
  cronTask.cron = "0 0 * * *";
}
void assertDeploymentConfigReadonly;

function assertAdAndAgentDeploymentConfigReadonly(
  adDetectConfig: AdDetectConfig,
  agentConfig: AgentDeploymentConfig,
  adDetectAgentConfig: AdDetectAgentConfig
): void {
  // @ts-expect-error AdDetectConfig 的处罚配置禁止调用方改写。
  adDetectConfig.punishment = { kind: "mute", durationMs: null };
  // @ts-expect-error AdDetectConfig 的参考样本列表禁止调用方增删。
  adDetectConfig.samples.push("mock");
  // @ts-expect-error AgentDeploymentConfig 的能力槽位禁止调用方替换。
  agentConfig.text = agentConfig.summary;
  // @ts-expect-error AgentDeploymentConfig 下层能力模型字段禁止调用方改写。
  agentConfig.text.model = "mock";
  // @ts-expect-error AdDetectAgentConfig 的模型字段禁止调用方改写。
  adDetectAgentConfig.model = "mock";
}
void assertAdAndAgentDeploymentConfigReadonly;

function assertAssetAndContentDeploymentConfigReadonly(
  assetConfig: AssetConfig,
  serviceAccountKey: GoogleServiceAccountKey,
  content: { readonly mood: MoodConfig; readonly sticker: StickerConfig }
): void {
  // @ts-expect-error AssetConfig 的外部素材字段禁止调用方改写。
  assetConfig.gagThumbnailUrl = "https://changed.example/g.png";
  // @ts-expect-error AssetConfig 的默认头像来源字段禁止调用方改写。
  assetConfig.botDefaultAvatar.kind = "path";
  // @ts-expect-error GoogleServiceAccountKey 的账号字段禁止调用方改写。
  serviceAccountKey.client_email = "mock@example.com";
  // @ts-expect-error MoodConfig 的心情列表禁止调用方增删。
  content.mood.moods.push(content.mood.moods[0]!);
  // @ts-expect-error MoodOption 的字段禁止调用方改写。
  content.mood.moods[0]!.name = "mock";
  // @ts-expect-error StickerConfig 的贴纸包列表禁止调用方增删。
  content.sticker.packs.push("mock");
}
void assertAssetAndContentDeploymentConfigReadonly;

test("编译期不可变性测试中共享常量表仍可正常读取", () => {
  expect(BOT_COMMANDS.length).toBeGreaterThan(0);
  expect(PlainCommands.BOT_COMMANDS.length).toBe(BOT_COMMANDS.length);
  expect(CHAT_STATE_KEYS.length).toBeGreaterThan(0);
  expect(DEFAULT_CHAT_STATE.isInitEnabled).toBeFalse();
});
