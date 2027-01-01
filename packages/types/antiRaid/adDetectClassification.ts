/** 广告检测多模态视觉素材、自定义表情元数据与模型分类请求/提示词类型定义。 */
import type { VisionImage } from "../media";

/** 参与多模态广告检测的图片附件来源类型。 */
export type AdDetectMediaKind = "photo" | "sticker" | "custom_emoji";

/** 广告检测请求携带的单张视觉附件及其归属包元信息。 */
export interface AdDetectMediaAttachment {
  /** 本次消息束内稳定的附件标识（用于提示词与媒体顺序对齐）。 */
  readonly id: string;
  /** 附件来源类型：普通图片/图片文件、贴纸或自定义表情。 */
  readonly kind: AdDetectMediaKind;
  /** 贴纸或自定义表情所属包的 short name；普通图片或无所属包时为 undefined。 */
  readonly packName: string | undefined;
  /** 已转为 JPEG/PNG 的视觉输入字节。 */
  readonly image: VisionImage;
}

/** 单次模型送检（整串或本人直发）携带的多模态视觉附件与合法包归因候选。 */
export interface AdBundleMediaSlice {
  /** 已下载并转为 JPEG/PNG 的视觉附件列表。 */
  readonly attachments: readonly AdDetectMediaAttachment[];
  /** 本切片附件中具备合法包名的贴纸包 short name 去重列表。 */
  readonly stickerPackCandidates: readonly string[];
  /** 本切片附件中具备合法包名的自定义表情包 short name 去重列表。 */
  readonly emojiPackCandidates: readonly string[];
}

/** 消息束多模态素材解析结果，同时包含整串、发送者本人直发两份切片及未检附件标记。 */
export interface ResolvedAdBundleMedia {
  /** 整串入选条目（含转发与引用）对应的多模态切片。 */
  readonly combined: AdBundleMediaSlice;
  /** 仅发送者本人直发条目（`!entry.isForwarded`）对应的多模态切片。 */
  readonly direct: AdBundleMediaSlice;
  /** 至少有一张成功加载并纳入累积字节预算的附件来自未检条目（`entry.seq > checkedSeq`）时为 `true`。 */
  readonly hasUncheckedAttachments: boolean;
}

/** 当前 `agent.ad_detect` 模型多模态图片输入能力探测状态。 */
export type AdDetectVisionSupportState = "unknown" | "supported" | "unsupported";

/** 自定义表情 ID 的缓存元数据：所属包名与可下载视觉素材标识。 */
export interface CachedCustomEmojiMeta {
  /** 自定义表情所属表情包 short name；未归属任何表情包时为 null。 */
  readonly setName: string | null;
  /** 可用于视觉下载的静态本体或缩略图 file_id；无可用静态图或缩略图时为 null。 */
  readonly visionFileId: string | null;
  /** 贴纸自身的稳定去重键 `file_unique_id`；不可用时为 null。 */
  readonly fileUniqueId: string | null;
}

/** 广告检测各供应商传输层的统一返回态。 */
export type AdDetectProviderResult =
  | { readonly status: "ok"; readonly body: string }
  | { readonly status: "visionUnsupported" }
  | { readonly status: "failed" };

/** 广告消息束分类入口（支持文本与多模态附件及包归因候选）的入参。 */
export interface ClassifyAdBundleOptions {
  /** 按行编号的待判定消息串（见 adDetect/bundle.ts）。 */
  readonly text: string;
  /** 发送者是否仍处于入群验证窗口内。 */
  readonly justJoined: boolean;
  /** 本次送检附带的视觉图片列表（照片、贴纸或自定义表情）。 */
  readonly attachments?: readonly AdDetectMediaAttachment[];
  /** 本次消息束中出现、需要模型显式归因的贴纸包 short name 候选列表。 */
  readonly stickerPackCandidates?: readonly string[];
  /** 本次消息束中出现、需要模型显式归因的自定义表情包 short name 候选列表。 */
  readonly emojiPackCandidates?: readonly string[];
}

/**
 * 广告检测向任一 provider 发送的中立结构化请求。模型与采样预算属于判定领域，
 * 传输实现只把这些语义映射到各自 SDK。
 */
export interface AdDetectJsonRequestParams {
  /** 模型名来自 config/dynamic/agent.json 的 agent.ad_detect。 */
  readonly model: string;
  /** 判定规则与部署示例段，不含系统事实；Gemini 路径的系统指令，Anthropic 路径带缓存断点的首个系统块。 */
  readonly instructions: string;
  /** 本次的系统事实一行；Gemini 路径把它作为 user 轮里排在 userContent 之前的独立 part，Anthropic 路径作为缓存断点之后的第二个系统块。 */
  readonly fact: string;
  /**
   * instructions、换行与 fact 拼成的完整系统提示词；OpenAI 兼容路径的 system 段。
   * OpenAI JSON 模式要求其中出现 json。
   */
  readonly systemPrompt: string;
  /** 本次待处理的用户内容；一律当数据，不承担指令语义。 */
  readonly userContent: string;
  /** 模型采样温度（仅 OpenAI 兼容传输写入请求体；Anthropic 与 Google 路径省略该字段并沿用各自默认采样行为）。 */
  readonly temperature: number;
  /** 单次响应允许生成的最大输出 token 数。 */
  readonly maxOutputTokens: number;
  /** 出现在错误日志里的调用名（英文）。 */
  readonly errorLabel: string;
  /** 可选的多模态视觉附件列表；缺省或为空时按纯文本请求发送。 */
  readonly attachments?: readonly AdDetectMediaAttachment[];
  /** 本次送检待归因的贴纸包 short name 候选列表。 */
  readonly stickerPackCandidates?: readonly string[];
  /** 本次送检待归因的自定义表情包 short name 候选列表。 */
  readonly emojiPackCandidates?: readonly string[];
}

/**
 * 广告检测向支持 Decisions API 的提供商（Google / OpenAI）发送的中立多问题判定请求。
 * 传输实现将规则与示例、入群事实、待判定正文、视觉附件与候选包映射到各自 SDK 的 `decisions.create`。
 */
export interface AdDetectDecisionParams {
  /** 模型名来自 `config/dynamic/agent.json` 的 `agent.ad_detect.model`。 */
  readonly model: string;
  /** 判定规则与部署示例段（不含生成式 JSON 格式要求）。 */
  readonly instructions: string;
  /** 本次的系统事实一行（入群验证状态）。 */
  readonly fact: string;
  /** 待判定的群聊消息串正文（可为空串，表示纯视觉消息）。 */
  readonly userContent: string;
  /** 可选的多模态视觉附件列表。 */
  readonly attachments?: readonly AdDetectMediaAttachment[];
  /** 本轮消息束中出现、需独立归因的贴纸包 short name 候选列表。 */
  readonly stickerPackCandidates?: readonly string[];
  /** 本轮消息束中出现、需独立归因的自定义表情包 short name 候选列表。 */
  readonly emojiPackCandidates?: readonly string[];
  /** 出现在错误日志里的调用名（英文）。 */
  readonly errorLabel: string;
  /**
   * 可选的预计算 OpenAI Decisions API `prompt_cache_key`（由 `classifier.ts` 随 `AdDetectPrompts` 缓存提供）；
   * 缺省时由 OpenAI 传输层按 `instructions` 现算，Google 传输层忽略。
   */
  readonly promptCacheKey?: string;
}

/**
 * 按当前广告检测配置（`config/dynamic/ad_detect.json`）中的示例拼好的判定提示词与 Decisions API 缓存键
 * （见 `cache/workers/antiRaid/adDetect.ts`）。
 * 生成式系统提示词共用同一份 `instructions` 前缀（`instructions` + 换行 + 系统事实）；
 * Decisions API 两档规则（纯文本 / 含视觉附件）与对应的 OpenAI `prompt_cache_key` 同随快照缓存并在重载时整体重建。
 */
export interface AdDetectPrompts {
  /** 判定规则与部署示例段，不含系统事实。 */
  readonly instructions: string;
  /** 发送者仍在入群验证窗口内时的完整系统提示词。 */
  readonly justJoinedSystemPrompt: string;
  /** 发送者不在入群验证窗口内时的完整系统提示词。 */
  readonly establishedSystemPrompt: string;
  /** Decisions API 纯文本判定的静态规则与部署示例段。 */
  readonly decisionTextInstructions: string;
  /** Decisions API 含视觉附件判定的静态规则与部署示例段。 */
  readonly decisionMediaInstructions: string;
  /** OpenAI Decisions API 纯文本判定对应的稳定 `prompt_cache_key`。 */
  readonly openAiDecisionTextPromptCacheKey: string;
  /** OpenAI Decisions API 含视觉附件判定对应的稳定 `prompt_cache_key`。 */
  readonly openAiDecisionMediaPromptCacheKey: string;
}
