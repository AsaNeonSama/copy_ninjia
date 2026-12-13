/**
 * 部署配置的共享类型：各部署文件的解析结果、热重载的读取与变更记录，以及配置可用性
 * 判定（判定本身见 packages/config/readiness.ts，缓存 holder 见
 * packages/cache/perThread/config.ts）。
 */

import type { BotAtmosphere } from "./atmosphere";
import type { CronConfig } from "./cron";
import type { LogLevel } from "./diskIO/messages";
import type { MoodOption } from "./aiChat/mood";
import type { RandomImageDirectoryInspection } from "./imageGallery";

/** stickers.json 的严格结构。 */
export interface StickerConfig {
  readonly packs: readonly string[];
}

/** mood.json 的严格结构。 */
export interface MoodConfig {
  readonly moods: readonly MoodOption[];
}

/**
 * 移出处罚的封禁范围（部署字段 `punishment.kick.block_scope`）：
 * - `chat`：只在触发群以 `banChatMember` 封禁，不写入机器人的永久黑名单；
 * - `global`：写入永久黑名单，并在全部受管群封禁（与 `/block` 同一份名单）。
 */
export type AdBlockScope = "chat" | "global";

/** 禁言处罚（部署字段 `punishment.mute`）：在触发群禁言。 */
export interface AdMutePunishment {
  readonly kind: "mute";
  /** 禁言时长（毫秒，整分钟）；null 表示永久禁言。 */
  readonly durationMs: number | null;
}

/** 移出处罚（部署字段 `punishment.kick`）：把发送者移出触发群。 */
export interface AdKickPunishment {
  readonly kind: "kick";
  /** 移出后的封禁范围；null 表示只踢不封，可再次入群。 */
  readonly blockScope: AdBlockScope | null;
}

/** ad_detect.json 的 `punishment` 解析结果：`mute` 与 `kick` 二者恰好其一。 */
export type AdDetectPunishment = AdMutePunishment | AdKickPunishment;

/**
 * 广告检测的部署配置（config/dynamic/ad_detect.json）：
 * - `punishment`：判定为广告后的处罚设置，由 antiRaid/adDetect.ts 在主线程处置时读取；
 * - `samples`：判定口径参考示例，由 workers/antiRaid/adDetect/classifier.ts 拼入提示词。
 */
export interface AdDetectConfig {
  /** 判定为广告（含黑名单命中）后的处罚设置。 */
  readonly punishment: AdDetectPunishment;
  /** 广告分类判定用的正例参考样本列表（单行规范化、去重）。 */
  readonly samples: readonly string[];
}

/** `config/static/bot.json` 中可选的 Mini App HTTP 服务与入口配置；存在时 `url`、`port`、`password` 必填，`host` 可选并缺省归一化为 `MINI_APP_DEFAULT_HOST`。 */
export interface BotMiniAppConfig {
  /** Telegram WebApp 打开的 HTTPS 入口地址（必填）。 */
  readonly url: string;
  /** 本地 HTTP 服务绑定的监听地址（可选，缺省归一化为 `MINI_APP_DEFAULT_HOST` 即 `"127.0.0.1"`）。 */
  readonly host: string;
  /** 本地 HTTP 服务绑定的监听端口（`1..65535` 整数，必填）。 */
  readonly port: number;
  /** 打开 Mini App 控制台首屏必须验证的访问密码（必填非空字符串）。 */
  readonly password: string;
}

/** Bot 身份、超级管理员身份、默认通知风格、时区、日志级别与可选 Mini App 的进程级部署配置。 */
export interface BotConfig {
  /** BotFather 发放的 Bot API token。 */
  readonly botToken: string;
  /** 唯一超级管理员的正安全整数 Telegram 用户 ID。 */
  readonly superAdminUserId: number;
  /** 显式通知风格；缺省时由启动总闸按是否部署自定义人设选择。 */
  readonly atmosphere?: BotAtmosphere;
  /** 默认 IANA 时区，用于报时、日界与未单独指定时区的任务。 */
  readonly timeZone: string;
  /** 最低输出与持久化日志级别阈值。 */
  readonly logLevel: LogLevel;
  /** 可选的 Mini App HTTP 服务与入口配置；缺省表示不启用 Mini App。 */
  readonly miniApp?: Readonly<BotMiniAppConfig>;
}

/** Google 翻译 SDK 实际消费的服务账号字段；官方密钥的其它元数据由 SDK 保留。 */
export interface GoogleServiceAccountKey {
  readonly type?: "service_account";
  readonly client_email: string;
  readonly private_key: string;
  readonly private_key_id?: string;
  readonly project_id?: string;
  readonly quota_project_id?: string;
  readonly universe_domain?: string;
}

/** Google GenAI SDK 承载的广告检测能力配置；可选启用 Google Decisions API。 */
export interface GoogleAdDetectAgentConfig extends GoogleAgentCapabilityConfig {
  /**
   * 部署字段 `use_decision`：为 `true` 时广告检测走 Google Decisions API（`decisions.create`），
   * 缺省或为 `false` 时走普通 `generateContent` 文本/多模态模型。
   */
  readonly useDecision: boolean;
}

/** OpenAI SDK（含兼容端点）承载的广告检测能力配置；可选启用 OpenAI Decisions API。 */
export interface OpenAiAdDetectAgentConfig extends OpenAiAgentCapabilityConfig {
  /**
   * 部署字段 `use_decision`：为 `true` 时广告检测走 OpenAI Decisions API（`decisions.create`，如 `gpt-6-luna`），
   * 缺省或为 `false` 时走普通 Chat Completions JSON 模式。
   */
  readonly useDecision: boolean;
}

/**
 * ad_detect 能力配置。与其他能力一样显式选择 provider（AgentProvider）；端点缺省
 * 时跟随对应 SDK 的官方地址，兼容端点必须在该能力自己的 base_url 显式声明。
 * `google` 与 `openai` 协议额外支持可选布尔字段 `use_decision`（缺省为 `false`）。
 *
 * 与 AI agent 配置同住 config/dynamic/agent.json，运行时按消费方分段加载：广告检测
 * Worker 只接收本段，AI Worker 只接收 AI 对话能力段。分段边界见 config/agent.ts。
 */
export type AdDetectAgentConfig =
  | GoogleAdDetectAgentConfig
  | OpenAiAdDetectAgentConfig
  | AnthropicAgentCapabilityConfig;

/**
 * OpenAI 兼容生图的线协议，对应请求体能力边界：`openai` 表示 OpenAI
 * 任意尺寸协议，`openai-standard` 表示 GPT Image 全系共同支持的标准尺寸，
 * `xai` 表示 xAI JSON/画幅协议。同一个代理端点也必须显式选择；新增不兼容
 * 的 images 请求形状时，须在这里和 workers/aiChat/openai/image.ts 的穷举分派同步增加一档。
 */
export type OpenAiImageProtocol = "openai" | "openai-standard" | "xai";

/**
 * agent 能力可选的 SDK 协议。anthropic 不支持 image 与 tts，那两项在配置解析时
 * 拒绝它（分别见 config/agentCapability.ts 与 config/agentTts.ts）。
 */
export type AgentProvider = "google" | "openai" | "anthropic";

/**
 * agent 配置中的能力名（与 agent.json 的键一致）；每项分别选择 provider、模型与端点。
 * `web_search` 在 AgentDeploymentConfig 上对应 `webSearch` 字段（见 config/agent.ts 的
 * agentCapabilityConfig）。
 */
export type AgentCapability = "text" | "summary" | "media" | "image" | "tts" | "web_search";

/**
 * 配置类型为通用能力配置（AgentCapabilityConfig）的能力：对话核心能力 `text`、`summary`、
 * `media` 与独立检索 `web_search`；按名取配置见 config/agent.ts 的 requireAgentCapabilityConfig。
 */
export type AgentGeneralCapability = Extract<AgentCapability, "text" | "summary" | "media" | "web_search">;

/** Google GenAI SDK 承载的一项能力配置。 */
export interface GoogleAgentCapabilityConfig {
  readonly provider: "google";
  readonly apiKey: string;
  /** 留空表示使用 GEMINI_API_BASE_URL（见 consts/aiChat/gemini.ts）。 */
  readonly baseUrl: string | undefined;
  readonly model: string;
}

/** OpenAI SDK（含 OpenAI 兼容端点）承载的一项能力配置。 */
export interface OpenAiAgentCapabilityConfig {
  readonly provider: "openai";
  readonly apiKey: string;
  /** 留空表示使用 OPENAI_API_BASE_URL（见 consts/aiChat/openai.ts）。 */
  readonly baseUrl: string | undefined;
  readonly model: string;
}

/** Anthropic SDK（Messages API）承载的一项能力配置。 */
export interface AnthropicAgentCapabilityConfig {
  readonly provider: "anthropic";
  readonly apiKey: string;
  /** 留空表示使用 ANTHROPIC_API_BASE_URL（见 consts/aiChat/anthropic.ts）。 */
  readonly baseUrl: string | undefined;
  readonly model: string;
  /**
   * 部署字段 fallback_model：model 拒答（`stop_reason: "refusal"`）时，SDK 的 betaRefusalFallbackMiddleware
   * 用这一模型、同一凭据与端点重发同一请求，拒答带回的回退额度令牌按 `best_effort` 兑换（回退模型不在 model 的
   * `allowed_fallback_models` 内等兑换失败时照常计价）。与 model 不同；留空表示不回退，拒答直接按失败交回。
   */
  readonly fallbackModel: string | undefined;
}

/** 不涉及生图请求体差异的通用能力配置。 */
export type AgentCapabilityConfig =
  | GoogleAgentCapabilityConfig
  | OpenAiAgentCapabilityConfig
  | AnthropicAgentCapabilityConfig;

/** 独立联网检索能力；函数调用次数按每轮回复计数，与供应商内部执行的检索次数分开。 */
export type AgentWebSearchCapabilityConfig = AgentCapabilityConfig & {
  /** 部署字段 max_calls_per_use；每轮回复最多调用 web_search 函数的次数。 */
  readonly maxCallsPerUse: number;
};

/** Google 生图配置；Google SDK 自己定义请求体，imageProtocol 恒为 undefined。 */
export interface GoogleAgentImageCapabilityConfig extends GoogleAgentCapabilityConfig {
  readonly imageProtocol: undefined;
  /**
   * 部署字段 `max_reference_images`：一次生图最多交给模型的参考图张数，为不超过
   * IMAGE_GENERATION_MAX_REFERENCE_IMAGES 的正整数，缺省为 IMAGE_GENERATION_DEFAULT_REFERENCE_IMAGES
   * （见 config/agentCapability.ts 的 parseImageCapability）。
   */
  readonly maxReferenceImages: number;
}

/** OpenAI 兼容生图配置；协议必须显式给出。 */
export interface OpenAiAgentImageCapabilityConfig extends OpenAiAgentCapabilityConfig {
  readonly imageProtocol: OpenAiImageProtocol;
  /** 部署字段 `max_reference_images`，口径同 GoogleAgentImageCapabilityConfig.maxReferenceImages。 */
  readonly maxReferenceImages: number;
}

/**
 * OpenAI 协议下语音合成的线协议，同 OpenAiImageProtocol 对应请求体能力边界：`openai` 表示
 * OpenAI audio/speech（官方 SDK，含兼容端点），`xai` 表示 xAI `POST /tts`（fetch，无模型名与
 * 风格指令字段）。新增时须在这里和 workers/aiChat/openai/speech.ts 的穷举分派同步增加一档。
 */
export type OpenAiSpeechProtocol = "openai" | "xai";

/**
 * `agent.tts.bot_language` 的取值闭集：AI 语音台词所用的语言。
 * 每个取值在 consts/aiChat/prompts/tools.ts 的 VOICE_LANGUAGE_PROMPTS 里各有一份语音相关提示词。
 */
export type TtsBotLanguage = "en" | "zh" | "ja";

/** 各语音合成配置共有的音色、台词语言与每日额度。 */
interface AgentTtsVoiceQuota {
  /**
   * 原样交给实现包的音色：Google 为预置音色名或 AI Studio Voice design 生成的 `voice_` 音色 ID
   * （归属 api_key 所在项目，过期后须重新生成并替换），OpenAI 为 audio/speech 的
   * voice，xAI 为 `voice_id`。
   */
  readonly voice: string;
  /**
   * 部署字段 bot_language：AI 回复按它从 VOICE_LANGUAGE_PROMPTS 取 send_voice、send_message 与
   * 「行动与停止」段的语音相关文案；缺省时为 TTS_DEFAULT_BOT_LANGUAGE。prompt/voice_tool.md 存在时
   * send_voice 的工具说明改用其正文，其余文案仍按本字段选取。只作用于模型可见提示词，不随合成请求发送。
   */
  readonly botLanguage: TtsBotLanguage;
  /** 每个窗口拆分给 AI 与预留额度的总预算，正整数；缺省时为 TTS_DEFAULT_DAILY_LIMIT。 */
  readonly dailyLimit: number;
  /**
   * `/send` 与 cron 共用的独立额度，为小于 dailyLimit 的非负整数；AI 独立使用 dailyLimit - dailyReserveQuota，
   * 两边互不借用。daily_reserve_quota 缺省时为 TTS_DEFAULT_DAILY_RESERVE_QUOTA。
   */
  readonly dailyReserveQuota: number;
}

/** Google 语音合成配置（Interactions API）；不接受 speech_protocol 与 language。 */
export interface GoogleAgentTtsCapabilityConfig extends GoogleAgentCapabilityConfig, AgentTtsVoiceQuota {
  readonly speechProtocol: undefined;
  /** 基础朗读风格；部署字段 style 缺省时使用 TTS_DEFAULT_STYLE。 */
  readonly style: string;
  readonly language: undefined;
}

/** OpenAI audio/speech 协议的语音合成配置；风格经 `instructions` 发送。 */
export interface OpenAiAgentTtsCapabilityConfig extends OpenAiAgentCapabilityConfig, AgentTtsVoiceQuota {
  readonly speechProtocol: "openai";
  /** 基础朗读风格；部署字段 style 缺省时使用 TTS_DEFAULT_STYLE。 */
  readonly style: string;
  readonly language: undefined;
}

/**
 * xAI `POST /tts` 协议的语音合成配置。端点没有模型名与风格指令字段，部署配置出现 model 或
 * style 即拒绝，因此两项恒为 undefined。
 */
export interface XAiAgentTtsCapabilityConfig extends AgentTtsVoiceQuota {
  readonly provider: "openai";
  readonly apiKey: string;
  /** 留空表示走 xAI 官方端点 XAI_API_BASE_URL。 */
  readonly baseUrl: string | undefined;
  readonly model: undefined;
  readonly speechProtocol: "xai";
  readonly style: undefined;
  /** BCP-47 语言代码或自动识别标识；部署字段 language 缺省时为 XAI_SPEECH_DEFAULT_LANGUAGE。 */
  readonly language: string;
}

/** 语音合成能力配置；字段集固定，各协议不适用的字段恒为 undefined。 */
export type AgentTtsCapabilityConfig =
  | GoogleAgentTtsCapabilityConfig
  | OpenAiAgentTtsCapabilityConfig
  | XAiAgentTtsCapabilityConfig;

/** 生图能力配置。 */
export type AgentImageCapabilityConfig =
  | GoogleAgentImageCapabilityConfig
  | OpenAiAgentImageCapabilityConfig;

/** agent 段任一能力的配置；按能力名取用（config/agent.ts 的 agentCapabilityConfig）时的类型。 */
export type AgentDeploymentCapabilityConfig =
  | AgentCapabilityConfig
  | AgentImageCapabilityConfig
  | AgentTtsCapabilityConfig
  | AgentWebSearchCapabilityConfig;

/** 某一 provider 名下的能力配置；各实现包按能力构造 SDK 客户端时使用（workers/aiChat/capabilityClient.ts）。 */
export type ProviderCapabilityConfig<TProvider extends AgentProvider> =
  Extract<AgentDeploymentCapabilityConfig, { readonly provider: TProvider }>;

/**
 * config/dynamic/agent.json 的 agent 段；对话核心能力 `text`、`summary`、`media` 必填且各自独立路由。
 * `text` 是带工具往返的群聊回复，`summary` 是无状态纯文本摘要，`media` 是视觉
 * 描述与语音转写，`image` 是生图，`tts` 是语音合成，`webSearch`（部署字段 `web_search`）
 * 是回复与 cron 摘要共用的联网检索执行器。
 */
export interface AgentDeploymentConfig {
  readonly text: AgentCapabilityConfig;
  readonly summary: AgentCapabilityConfig;
  readonly media: AgentCapabilityConfig;
  /** 缺省不影响 AI 对话，只是不注册生图工具。 */
  readonly image?: AgentImageCapabilityConfig;
  /** 缺省表示不提供语音工具；实现不支持时同样不会注册对应工具。 */
  readonly tts?: AgentTtsCapabilityConfig;
  /**
   * 部署字段 `web_search`。配置时回复改挂本地函数工具 `web_search`，由这一项的模型执行
   * 带内建检索的单轮请求；调用上限来自 maxCallsPerUse。缺省时回复挂 text 模型自己的内建检索。
   */
  readonly webSearch?: AgentWebSearchCapabilityConfig;
}

/**
 * 整份 config/dynamic/agent.json 严格解析后的两段快照；null 表示该段在文件里缺省
 * （文件本身缺省时两段都是 null）。分段边界见 config/agent.ts。
 */
export interface AgentConfigSnapshots {
  readonly adDetect: AdDetectAgentConfig | null;
  readonly agent: AgentDeploymentConfig | null;
}

/**
 * 一份可热重载部署文件的一次读取：文件真正不存在、严格解析通过，或带安全诊断
 * 的失败（诊断口径同 InputValidationError，只含文件路径、字段路径与期望形态）。
 */
export type HotConfigRead<T> =
  | { readonly kind: "absent" }
  | { readonly kind: "loaded"; readonly value: T }
  | { readonly kind: "invalid"; readonly reason: string };

/**
 * 机器人默认头像的来源：本进程下载的 http(s) 直链，或已按运行时数据根解析成绝对路径的本机文件
 * （复原见 infra/telegram/avatar/restore.ts）。
 */
export type DefaultAvatarSource =
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "path"; readonly path: string };

/**
 * config/dynamic/assets.json 解析并补齐缺省后的外部素材配置（解析见 packages/config/assets.ts）。
 * 各项相互独立；文件或字段缺省时取 consts/ui/assets.ts 的内置常量。
 */
export interface AssetConfig {
  /** 随机图片（`/h_image`）来源目录的绝对路径；相对写法已按运行时数据根解析。 */
  readonly randomHImageDirectory: string;
  /** 「未卜先知」内联结果的缩略图直链。 */
  readonly fortuneThumbnailUrl: string;
  /** 「概率论」内联结果的缩略图直链。 */
  readonly probabilityThumbnailUrl: string;
  /** gag 发言内联结果的缩略图直链。 */
  readonly gagThumbnailUrl: string;
  /** `/icon reset`、`/copy stop` 复原机器人默认头像时读取的直链或本机文件。 */
  readonly botDefaultAvatar: DefaultAvatarSource;
}

/** config/reload.ts 对可热重载部署文件的一轮读取。 */
export interface HotDeploymentConfigReads {
  /** dynamic/ 内非白名单目录项或目录读取失败的拒绝诊断；非空时整轮热重载直接拒绝。 */
  readonly layoutRejections: readonly string[];
  /** assets.json；随机图片目录变化时在读取阶段仅做只读巡检，不创建目录或写缓存，失败记为 invalid。 */
  readonly assets: HotConfigRead<AssetConfig>;
  /** 随机图片目录相对当前快照发生变化时由读取阶段产出的只读目录巡检结果；未变化或被拒时为 `null`。 */
  readonly randomImageDirectoryInspection: Readonly<RandomImageDirectoryInspection> | null;
  readonly adDetectConfig: HotConfigRead<AdDetectConfig>;
  readonly agent: HotConfigRead<AgentConfigSnapshots>;
  readonly mood: HotConfigRead<MoodConfig>;
  readonly stickers: HotConfigRead<StickerConfig>;
  readonly cron: HotConfigRead<CronConfig>;
}

/**
 * 一轮热重载实际替换的主线程快照、生效与删除的文件，以及被拒绝变更的诊断。
 * 各布尔字段为 true 表示对应 holder 已整体替换，包括因文件或段被删除而换成 null。
 */
export interface HotDeploymentConfigChanges {
  /** assets.json 的素材快照已替换；文件被删除时换回内置缺省。 */
  readonly assets: boolean;
  /** agent.json 的 ad_detect 段快照已替换。 */
  readonly adDetect: boolean;
  /** agent.json 的 AI 对话能力段快照已替换。 */
  readonly aiAgent: boolean;
  readonly adDetectConfig: boolean;
  readonly mood: boolean;
  readonly stickers: boolean;
  /** cron.json 的任务表已替换。 */
  readonly cron: boolean;
  /** 仍然存在、且至少替换了一份快照的文件路径。 */
  readonly reloadedPaths: readonly string[];
  /** 本轮被删除、对应快照已清空的文件路径。 */
  readonly removedPaths: readonly string[];
  /** 被拒绝变更的英文诊断；对应 holder 保留上一份已校验快照。 */
  readonly rejections: readonly string[];
}

/** 一份坏掉的部署文件：文件名给人看，诊断给日志看。 */
export interface ConfigFailure {
  /** 相对项目根的路径，如 `config/dynamic/stickers.json`；直接出现在命令的拒绝文案里。 */
  readonly file: string;
  /** 解析器/文件系统给出的英文诊断，只进日志。 */
  readonly reason: string;
}

/** 某个功能所需的全部部署配置是否可用。 */
export type ConfigReadiness =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: ConfigFailure };

/** 判定结论的单例缓存 holder；成功与失败都缓存，见 config/readiness.ts 头注。 */
export interface ConfigReadinessCache {
  current: ConfigReadiness | null;
}

/** 部署配置 URL 校验允许的协议。 */
export type ConfigUrlProtocol = "http:" | "https:";

/** `config/dynamic/*.json` 单例配置快照的可变容器（见 config/snapshotHolder.ts 的 ensureConfigSnapshot）。 */
export interface ConfigSnapshotHolder<T> {
  /** 当前线程持有的已校验配置快照；缺省或文件删除时为 null。 */
  current: T | null;
}

/** 部署配置 URL 形态校验策略（见 consts/configUrl.ts 与 config/urlPolicy.ts）。 */
export interface ConfigUrlPolicy {
  /** 允许的协议白名单。 */
  readonly allowedProtocols: readonly ConfigUrlProtocol[];
  /** 为 true 且协议未命中 allowedProtocols 时，仍放行 LOOPBACK_HOSTS 上的 `http:` 地址。 */
  readonly allowLoopbackHttp: boolean;
  /** 为 true 时拒绝携带用户名或密码的 URL。 */
  readonly rejectUserInfo: boolean;
  /** 为 true 时拒绝携带 `#fragment` 的 URL。 */
  readonly rejectFragment: boolean;
  /** 为 true 时拒绝携带 `?query` 查询串的 URL。 */
  readonly rejectQuery: boolean;
}
