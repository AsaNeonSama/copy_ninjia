/** 广告检测流水线的跨线程协议与 Worker 内部纯数据形状。 */
import type { Chat, Message, User } from "grammy/types";
import type { TelegramIdentityMetadata } from "../identityPolicy";
import type { IdentityPolicyCacheEntry } from "../identityStorage";
import type { AdDetectMediaKind } from "./adDetectClassification";

export type * from "./adDetectClassification";

/**
 * 同一条群消息的广告累计与候选构建共用事实；构造后保持固定 shape。只为通过
 * antiRaid/adCandidate.ts 的 adDetectionSenderId 前置判定的消息构造。
 */
export interface AdDetectionMessageContext {
  /** 当前处理的 Telegram 群聊消息。 */
  readonly message: Message;
  /** 当前运行机器人的 Telegram 用户 ID。 */
  readonly botId: number;
  /** 本次 update 统一读取的观测时间戳（毫秒）。 */
  readonly now: number;
  /** adDetectionSenderId 判出的展示身份 id（频道马甲优先，否则 from.id）。 */
  readonly senderId: number;
  /** 消息的可见频道身份（见 users/visibleSender.ts）；普通用户发言为 undefined。 */
  readonly senderChat: Chat | undefined;
  /**
   * 可选的同条消息已预取合并身份缓存条目（由 `ingress/message.ts` 单次 LRU 读取后透传，避免重复查缓存）：
   * 省略（`undefined`）表示尚未查询，由下游自行查表；`null` 表示已查表且冷缺失。
   */
  readonly policyEntry?: IdentityPolicyCacheEntry | null;
  /** 可选的由临时免检记账阶段一并产出的最终有效身份状态，供后续 `buildAdCandidate` 直接复用。 */
  resolvedSenderStatus?: "allowed" | "blocked" | "none";
}

/** 参与判定、同时写进命中样本的上下文。两项都可能缺席。 */
export interface AdSampleContext {
  /** 这条消息里被引用的那一段（message.quote）；没有时为 undefined，键恒写。 */
  quote: string | undefined;
  /** 这条消息回复的那条原消息的正文；没有时为 undefined，键恒写。 */
  replyTo: string | undefined;
}

/**
 * 主线程 -> Worker：一条待广告判定的群消息。只有本群开了 /ad_detect enable、
 * 机器人是本群管理员、且发送者不是自己人时才投递（见 antiRaid/adCandidate.ts）。
 * Worker 侧按发送者归并成消息串排队送检，见 workers/antiRaid/adDetect/queue.ts。
 *
 * 字段全部必填、缺省显式 undefined，除 linkUrls、customEmojiIds 外只含原始值；发送者元数据与引用
 * 上下文平铺成独立字段，Worker 侧按需重新组装。
 */
export interface AdCandidateMessage {
  type: "adCandidate";
  chatId: number;
  /** 用户 id；频道马甲发言时是该频道的负数 id。 */
  senderId: number;
  messageId: number;
  /**
   * 主线程观测到这条 update 的时刻，本条消息在 Worker 侧的全部时间判定都用它。
   *
   * 由主线程按 update 唯一的那次时钟读取填入（见 infra/updateContext.ts 的
   * updateNow），Worker 不为每条候选再读墙钟。它是主线程收到这条消息的时刻，
   * 不是 Worker 从 mailbox 取到它的时刻。
   */
  observedAt: number;
  /** 已清洗成单行的正文（文本或图片说明）。 */
  text: string;
  /**
   * Telegram 展示元数据（口径同 TelegramIdentityMetadata）；用户的 firstName、lastName
   * 同时参与当次广告检测。
   */
  firstName: string;
  lastName: string;
  username: string;
  /** 发送者是频道马甲（sender_chat）而非真人。 */
  isChannel: boolean;
  /** 当前消息是手工转发；其 text/caption 归属于 forward_origin，而非转发者本人。 */
  isForwarded: boolean;
  /** 发送者此刻是否已经在永久黑名单里。 */
  blocked: boolean;
  /** 发送者此刻是否仍在入群验证窗口内。 */
  justJoined: boolean;
  /** 正文里不可见的 text_link 落地页 URL；没有时为 undefined。 */
  linkUrls: string[] | undefined;
  /** 消息携带的贴纸所属贴纸包 short name（message.sticker?.set_name）；无贴纸或未归属贴纸包时为 undefined。 */
  stickerSetName: string | undefined;
  /** 贴纸用于视觉下载的静态本体或缩略图 file_id；无可用素材时为 undefined。 */
  readonly stickerFileId: string | undefined;
  /** 贴纸自身的稳定去重键 `file_unique_id`；无可用素材时为 undefined。 */
  readonly stickerFileUniqueId: string | undefined;
  /** 普通图片或图片文件用于视觉下载的 file_id；无图片素材时为 undefined。 */
  readonly imageFileId: string | undefined;
  /** 普通图片或图片文件的稳定去重键 `file_unique_id`；无图片素材时为 undefined。 */
  readonly imageFileUniqueId: string | undefined;
  /** 消息或图注实体中的自定义表情 ID 去重列表（custom_emoji 实体）；没有时为 undefined。 */
  customEmojiIds: string[] | undefined;
  /**
   * 被引用段与被回复原文（口径同 AdSampleContext 的 quote 与 replyTo）；与 text 一起
   * 参与判定并留进命中样本，缺席时为 undefined。
   */
  sampleQuote: string | undefined;
  sampleReplyTo: string | undefined;
}

/** 构建入群成员显示名称广告检测候选所需的上下文参数。 */
export interface AdJoinCandidateContext {
  /** 目标群聊对象（私聊直接跳过）。 */
  readonly chat: Chat;
  /** 新入群的 Telegram 用户对象。 */
  readonly user: User;
  /** 本机器人的 Telegram 用户 ID。 */
  readonly botId: number;
  /** 本次 update 统一读取的观测时间戳（毫秒）。 */
  readonly now: number;
  /** 若由 `new_chat_members` 服务消息触发，携带该入群公告消息 ID；`chat_member` 更新触发时为 undefined。 */
  readonly announcementMessageId?: number;
  /** 若由 `chat_member` 更新确证该成员入群即具有群管理员/群主身份时置为 true。 */
  readonly isExemptAdmin?: boolean;
}

/**
 * 主线程 -> Worker：新成员入群时的显示名称广告检测候选（与入群守卫并发独立投递）。
 * 仅送检 `firstName` 与 `lastName`；若由 `new_chat_members` 触发则一并附带入群公告消息 ID 供命中时删除。
 */
export interface AdJoinCandidateMessage {
  readonly type: "adJoinCandidate";
  readonly chatId: number;
  readonly senderId: number;
  /** 主线程观测到本次入群 update 的时刻（见 infra/updateContext.ts 的 updateNow）。 */
  readonly observedAt: number;
  /** 入群用户的原始 first_name，缺失时为空串。 */
  readonly firstName: string;
  /** 入群用户的原始 last_name，缺失时为空串。 */
  readonly lastName: string;
  /** 入群用户的原始 username（不带 `@`），缺失时为空串；仅用于命中元数据与展示标签，不参与广告内容判定。 */
  readonly username: string;
  /** `new_chat_members` 入群系统公告消息 ID；由 `chat_member` 更新触发时为 undefined。 */
  readonly announcementMessageId: number | undefined;
}

/**
 * 主线程 -> Worker：`chat_member` 已确证某新入群成员（含机器人管理员）以群管理员/群主身份入群。
 * 用于在 `chat_member` 与 `new_chat_members` 双路乱序到达时清除或抑制同次入群的显示名称广告检测，
 * 绝不授予机器人发言级管理员豁免。
 */
export interface AdJoinAdminExemptMessage {
  readonly type: "adJoinAdminExempt";
  readonly chatId: number;
  readonly senderId: number;
  /** 主线程观测到本次 `chat_member` 入群更新的时刻（见 infra/updateContext.ts 的 updateNow）。 */
  readonly observedAt: number;
}

/**
 * 主线程 -> Worker：开启广告检测的群中某成员离开了群聊；Worker 仅清除该成员本群的入群名称去重与
 * 入群管理员豁免记录（保留未检普通发言，不向关闭中的入群验证发送 `left` 事件）。
 */
export interface AdMemberLeftMessage {
  readonly type: "adMemberLeft";
  readonly chatId: number;
  readonly userId: number;
}

/**
 * 主线程 -> Worker：丢掉这个群尚未送检的广告判定队列。 */
export interface ClearAdDetectMessage {
  type: "clearAdDetect";
  chatId: number;
}

/**
 * 主线程 -> Worker：某身份进入永久白名单或刚获得临时广告免检时，清除该身份在各群
 * 尚未结算的广告检测队列、消息束、引用警告状态与处置抑制记录。
 */
export interface ClearIdentityAdDetectMessage {
  type: "clearIdentityAdDetect";
  identityId: number;
}

/**
 * 主线程 -> Worker：主线程拒绝广告处置或非全局封禁处置结算后，释放指定群与发送者的处置抑制记录。
 */
export interface ReleaseAdDetectDedupMessage {
  type: "releaseAdDetectDedup";
  chatId: number;
  senderId: number;
}

/** 命中样本中单条消息的类型（含纯入群名称检测条目 `"join_name"`）。 */
export type AdSampleMessageType = "text" | "join_name" | AdDetectMediaKind;

/** 命中样本里的一条消息：消息类型、实际送检文本（无送检文本时省略）、贴纸包名及单独保留的引用上下文。 */
export interface AdSampleMessage extends AdSampleContext {
  /** 涉事群消息或入群公告的 Telegram `message_id`；仅由 `chat_member` 触发的无公告入群名称样本为 undefined。 */
  messageId?: number;
  /** 消息类型（`"text"`、`"join_name"`、`"photo"`、`"sticker"` 或 `"custom_emoji"`）。 */
  type: AdSampleMessageType;
  /**
   * 送检时的文本内容（当次用户姓名、已截断正文/图注与 text_link 落地页），与模型读到的完全一致；
   * 无送检文本时为 undefined（落盘序列化时省略）。
   */
  text?: string;
  /** 贴纸消息所属贴纸包 short name；非贴纸或无所属包时为 undefined（落盘序列化时省略）。 */
  stickerSetName?: string;
}

/** Worker -> 主线程：发送者被判成广告，请主线程复核开关与受保护身份后执行删消息并按 ad_detect.json 的处罚设置处置。 */
export interface AdDetectedEvent {
  type: "adDetected";
  chatId: number;
  senderId: number;
  isChannel: boolean;
  /**
   * 本次命中是否由入群成员显示名称触发：为 `true` 时主线程复核 `ad_detect.json` 处罚配置时若配置为 `mute`，
   * 改为本群只踢不封（`kick`），其余 `kick` 系列配置照常沿用。
   */
  readonly triggeredByJoinName?: boolean;
  /** 处置播报里的展示标签，Worker 按 meta 与本进程氛围算好。 */
  label: string;
  meta: Readonly<TelegramIdentityMetadata>;
  /** 命中原因摘要（贴纸包或自定义表情包黑名单命中说明，或模型给出的简短理由），只进日志、播报与命中样本；不参与控制流。 */
  reason: string;
  /** 本次判定依据的完整消息串。 */
  messages: readonly AdSampleMessage[];
  /** Worker 汇总的待删除涉事消息 ID（送检条目 ∪ 当前束内条目 ∪ 淘汰待删 ID）；仅主线程裁决通过后执行删除。 */
  readonly deleteMessageIds: readonly number[];
  /** 模型明确归因为广告的贴纸包 short name 列表（供主线程自动写入 SQLite `ad_pack_blacklists`）。 */
  readonly adStickerPacks?: readonly string[];
  /** 模型明确归因为广告的自定义表情包 short name 列表（供主线程自动写入 SQLite `ad_pack_blacklists`）。 */
  readonly adEmojiPacks?: readonly string[];
}

/** 一条参与广告判定的消息或入群名称条目。 */
export interface AdCandidateEntry extends AdSampleContext {
  /** Telegram `message_id`；来自 `chat_member` 无入群公告的入群名称条目为 undefined。 */
  messageId: number | undefined;
  /** 本串内单调递增的序号，判定进度按它记账（见 AdMessageBundle.checkedSeq）。 */
  seq: number;
  /** 当次用户姓名与已限长的正文、落地页、引用上下文；参与整串送检预算。 */
  text: string;
  /** 本条发送者姓名与经过限长/链接拼接的正文（不含 quote/replyTo），供警告结算重算引文去重。 */
  readonly senderText: string;
  /** 当前发送者本人的姓名与正文；转发消息只保留转发者姓名，用于直接广告归因。 */
  directText: string;
  /** 当前消息是否为手工转发；键恒写。 */
  readonly isForwarded: boolean;
  /** 当前条目是否为新成员入群显示名称候选（而非群内发言消息）；键恒写。 */
  readonly isJoinName: boolean;
  /**
   * 主线程观测时刻（入队时的 now，缺省即 AdCandidateMessage.observedAt）；用于回收
   * 去重窗口外已经消费过的上下文与冻结引用广告警告窗口；处置抑制另用 Worker 单调时钟。
   */
  receivedAt: number;
  /**
   * 本条到达时是否处于已经公开的引用广告警告窗口；该事实在入队时冻结，不用之后的
   * 处理墙钟重新推断。
   */
  withinReferencedWarning: boolean;
  /** 本条消息携带的贴纸所属贴纸包 short name；用于贴纸黑名单快路径检测，没有时为 undefined，键恒写。 */
  stickerSetName: string | undefined;
  /** 贴纸用于视觉下载的静态本体或缩略图 file_id；没有时为 undefined，键恒写。 */
  readonly stickerFileId: string | undefined;
  /** 贴纸自身的稳定去重键 `file_unique_id`；没有时为 undefined，键恒写。 */
  readonly stickerFileUniqueId: string | undefined;
  /** 普通图片或图片文件用于视觉下载的 file_id；没有时为 undefined，键恒写。 */
  readonly imageFileId: string | undefined;
  /** 普通图片或图片文件的稳定去重键 `file_unique_id`；没有时为 undefined，键恒写。 */
  readonly imageFileUniqueId: string | undefined;
  /** 本条消息携带的自定义表情 ID 去重列表；用于自定义表情包黑名单快路径与多模态视觉检测（workers/antiRaid/adDetect/media.ts），没有时为 undefined，键恒写。 */
  customEmojiIds: readonly string[] | undefined;
}

/** 因束内容量上限挤出的未送检消息待删记录，携带序号与接收时刻供 `notAd` 精确结算与过旧溢出清理。 */
export interface AdPendingDeleteEntry {
  /** 被挤出消息的 Telegram `message_id`。 */
  readonly messageId: number;
  /** 被挤出消息在束内的单调序号，用于区分本次已裁决范围与在途新突发消息。 */
  readonly seq: number;
  /** 主线程观测到的接收毫秒时间戳，用于按 `AD_DETECT_JUDGED_RETENTION_WINDOW_MS` 清理过旧预选溢出。 */
  readonly receivedAt: number;
}

/** 同一发送者消息束内最近一次已入队入群显示名称的双路去重追踪状态。 */
export interface AdJoinNameTracking {
  /** 本次入群创建的入群名称条目在消息束内的单调序号。 */
  readonly entrySeq: number;
  /** 本次入群已观测到的 `new_chat_members` 入群公告消息 ID；尚未观测到时为 `undefined`。 */
  seenAnnouncementId: number | undefined;
  /** 本次入群对应的送检显示名称（`formatAdSenderName` 结果）。 */
  readonly name: string;
  /** 本次入群首次入队时的观测毫秒时间戳，用于已判条目超出保留窗口后的过期清理。 */
  readonly observedAt: number;
}

/** 某个发言者在一个群里累积的待检消息串（队列里只排它的键）。 */
export interface AdMessageBundle {
  /**
   * 本串的 `chatId:senderId` 键（verificationKey），建串时算一次；队列、在途、处置抑制与
   * 引用警告几张表都以它为键，同一发送者的后续消息直接取用、不重新拼键。
   */
  readonly key: string;
  chatId: number;
  /** 用户 id；频道马甲发言时是该频道的负数 id。 */
  senderId: number;
  /**
   * 随候选冻结并在昵称变化时更新：命中后随 `AdDetectedEvent.meta` 回传主线程（当 `ad_detect.json`
   * 处罚配置为跨群拉黑 `kick.block=true, block_scope="global"` 时写入永久黑名单），同时供处置播报现算展示标签
   * （见 workers/antiRaid/adDetect/disposal.ts 的 adSenderLabel）。
   */
  meta: Readonly<TelegramIdentityMetadata>;
  /**
   * 送检姓名（workers/antiRaid/adDetect/queueState.ts 的 formatAdSenderName），建串时算出，
   * meta 的姓或名变化时随之重算；频道马甲恒为空串。
   */
  senderName: string;
  /** 发送者是频道马甲（sender_chat）而非真人。 */
  isChannel: boolean;
  /**
   * 这一串里是否有任何一条是「刚进群、还没通过验证」时发出的；取并集，不取最后一条。
   */
  justJoined: boolean;
  entries: AdCandidateEntry[];
  /**
   * 被单 key 条数上限挤出 entries、却从来没送过判定的消息待删记录；命中后并入处置的删除集合
   * （见 workers/antiRaid/adDetect/disposal.ts），`notAd` 时仅按 `seq <= checkedToSeq` 精确结算。
   * 容量见 AD_DETECT_MAX_PENDING_DELETE_IDS。
   */
  pendingDeleteIds: AdPendingDeleteEntry[];
  /**
   * 这一串已经因为待删列表撑满而丢过 id；该行错误日志每个发送者最多记一次。建串时为 false。
   */
  pendingDeleteOverflowed: boolean;
  /**
   * 这一串已经因为单 key 条数上限挤掉过从没判定过的正文；该行错误日志每个发送者最多
   * 记一次。建串时为 false。
   */
  uncheckedEvicted: boolean;
  /** 下一条消息要用的序号；只增不减，上下文裁剪不回退它。 */
  nextSeq: number;
  /**
   * 已送检过的最大序号；只有序号比它大的消息才重新入队。按序号记账，不按 entries 的
   * 数组下标。
   */
  checkedSeq: number;
  /**
   * 最近一次已入队入群显示名称的双路去重追踪状态；尚未收到入群候选、已确认离群或超出保留窗口时为 `undefined`。
   */
  joinNameTracking?: AdJoinNameTracking;
  /**
   * 本消息束因 `adJoinAdminExempt` 被豁免的最高入群名称条目序号；未触发入群管理员豁免时为 `0`。
   */
  joinAdminExemptedSeq?: number;
}

/** 一次广告判定的结果；请求失败时调用方拿到 null，不做任何处置。 */
export interface AdVerdict {
  isAd: boolean;
  reason: string;
  /** 模型明确归因为广告的贴纸包 short name 列表（已按本轮候选集过滤）。 */
  readonly adStickerPacks?: readonly string[];
  /** 模型明确归因为广告的自定义表情包 short name 列表（已按本轮候选集过滤）。 */
  readonly adEmojiPacks?: readonly string[];
}

/** Worker -> 主线程：广告分类命中（贴纸/自定义表情包黑名单命中或模型判定为广告，含直接广告与仅引用命中）；用于清空连续合格日累计。 */
export interface AdVerdictTrueEvent {
  type: "adVerdictTrue";
  chatId: number;
  senderId: number;
}

/** 广告判定流水线向主线程发布的完整事件。 */
export type AdDetectionEvent = AdVerdictTrueEvent | AdDetectedEvent;

/** 一次广告消息串送检的取舍结果。 */
export interface AdBundleSelection {
  /** 本次真正交给模型的条目，按时间先后排列（已判上下文在前，未判内容在后）。 */
  entries: AdCandidateEntry[];
  /** 本次判到的最新未判条目序号；整串都已判过时等于 bundle.checkedSeq。 */
  checkedToSeq: number;
}
