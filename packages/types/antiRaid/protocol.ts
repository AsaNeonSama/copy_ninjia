import type { AdPackBlacklistKind } from "../adPackBlacklist";
import type { Atmosphere } from "../atmosphere";
import type { LogLevel } from "../diskIO/messages";
import type { ChatPermissions } from "grammy/types";
import type { RemoveBlockedMembersParams } from "../blocklist";
import type { LockdownPhase } from "../chatState";
import type { AdDetectAgentConfig, AdDetectConfig } from "../config";
import type { BotActionPermissions } from "../telegram";
import type { TelegramWorkerRequest } from "../telegramWorker";
import type {
  AdCandidateMessage,
  AdJoinAdminExemptMessage,
  AdJoinCandidateMessage,
  AdMemberLeftMessage,
  ClearAdDetectMessage,
  ClearIdentityAdDetectMessage,
  ReleaseAdDetectDedupMessage,
} from "./adDetect";
import type {
  DeferredVerificationRecord,
  VerificationSnapshot,
} from "./verification";

/** 主线程投递给入群守卫 Worker 的成员身份（生成展示标签所需的最小字段）。 */
export interface AntiRaidMember {
  id: number;
  username?: string;
  first_name?: string;
  /** 是不是机器人（本机器人自身不投递）。机器人入群只能由本群管理员代点「通过」。 */
  isBot?: boolean;
}

/** 主线程 -> Worker：一位新成员（真人或机器人，但不含本机器人自身）加入了群聊。 */
export interface NewMemberMessage {
  type: "join";
  chatId: number;
  member: AntiRaidMember;
  /** 若本次由 new_chat_members 服务消息触发，该消息的 ID（用于之后删除）。 */
  announcementMessageId?: number;
  /** 管理员/群主身份入群时免验证、免刷群统计和私密模式踢出。 */
  exempt?: boolean;
  /** 触发该入群事件的操作者 ID；是否为非匿名管理员由 Worker 侧缓存判定。 */
  actorId?: number;
}

/** 主线程 -> Worker：某成员离开了群聊（取消其待验证记录）。 */
interface MemberLeftMessage {
  type: "left";
  chatId: number;
  userId: number;
}

/**
 * 主线程 -> Worker：请求入群守卫立即关闭指定群与成员的验证会话（例如广告检测确认命中并执行移出/封禁时）。
 * Worker 同步将该成员的验证状态收敛回 ABSENT、清理待验证提醒消息与入群公告，取消在途提醒与评论确认并清除延后记录。
 */
interface CloseVerificationSessionMessage {
  readonly type: "closeVerificationSession";
  readonly chatId: number;
  readonly userId: number;
  /**
   * 发起关闭时主线程镜像对应的验证会话序号（不落盘）；存在时 Worker 仅关闭匹配该序号的会话，
   * 防止迟到关闭误删同成员重新入群的新会话。
   */
  readonly sessionId?: number;
}

/** 主线程 -> Worker：统一拆除某群的验证计时器，并恢复、保留或放弃 lockdown owner。 */
interface DeactivateChatMessage {
  type: "deactivateChat";
  chatId: number;
  /** 主动 `/init disable` 时清理验证按钮；失权/离群时不得发无权限请求。 */
  cleanupVerificationMessages: boolean;
  /**
   * 群已不存在（teardown 起因 `gone`）：私密模式不再恢复权限、不删公告，只撤掉 timer 并报 unlock，
   * 由主线程清掉记录（见 libs/chatTeardown.ts 的 abandonsLockdown）。
   */
  abandonLockdown: boolean;
}

/** 主线程 -> Worker：只拆入群守卫链路，保留广告检测与防刷屏等独立能力。 */
export interface DeactivateJoinGuardMessage {
  type: "deactivateJoinGuard";
  chatId: number;
}

/** 主线程 -> Worker：一条普通群消息的待验证成员追踪投影。 */
export interface TrackedChatMessage {
  type: "message";
  chatId: number;
  userId: number;
  messageId: number;
  /** 是否直接回复自动转发的频道帖。 */
  repliesToChannelPost?: boolean;
  /** 是否为带 message_thread_id 的线程内回复。 */
  isThreadReply?: boolean;
}

/** 入群验证按钮点击消息两类按钮共有的字段。 */
interface VerifyCallbackMessageBase {
  type: "callback";
  callbackQueryId: string;
  /** 按钮所在消息的聊天；缺失时 Worker 只应答不处理。 */
  chatId?: number;
  /** callback_data 里携带的待验证成员 userId。 */
  targetUserId: number;
  /** 实际点击按钮的用户；「通过」的管理员身份由 Worker 按本群管理员缓存判定。 */
  from: AntiRaidMember;
}

/** 本人作答按钮（`verify:` 前缀）的点击。 */
interface VerifySelfAnswerCallbackMessage extends VerifyCallbackMessageBase {
  action: "self";
  /** 按钮所在消息 ID；Telegram 未给出消息时为 undefined。 */
  messageId: number | undefined;
  /** callback_data 携带的选项数值。 */
  answer: number;
}

/** 「通过」按钮（`approve:` 前缀）的点击。 */
interface VerifyApproveCallbackMessage extends VerifyCallbackMessageBase {
  action: "approve";
}

/** 主线程 -> Worker：入群验证按钮被点击（callback_query）；`action` 由 callback_data 前缀解析。 */
export type VerifyCallbackMessage = VerifySelfAnswerCallbackMessage | VerifyApproveCallbackMessage;

/** adopt 重放里的一条私密模式记录（见 AdoptLockdownsMessage）。 */
export interface AdoptableLockdown {
  chatId: number;
  phase: LockdownPhase;
  intentId: number;
  originalPermissions: ChatPermissions;
  announced: boolean;
  /** 上一代留下的封锁公告消息 ID；接管方解除时按它删除，缺省即不删。 */
  announcementMessageId?: number;
  /** false 表示最终值仅存在于主线程群状态热读副本，必须继续等待 SQLite 的落盘回执。 */
  persisted: boolean;
  /** 距离应当恢复原始权限还剩多久。 */
  remainingMs: number;
}

/** 主线程 -> Worker：Worker 重建后接管主线程镜像里仍生效的私密模式。 */
export interface AdoptLockdownsMessage {
  type: "adopt";
  lockdowns: AdoptableLockdown[];
}

/** 主线程 -> Worker：重建接管前须优先关闭的旧验证会话意图（仅内存与 IPC 传递，不落盘）。 */
export interface PendingVerificationClosure {
  readonly chatId: number;
  readonly userId: number;
  /** 待关闭的验证会话序号；Worker 仅在接管快照对应同一序号时执行恢复前关闭。 */
  readonly sessionId: number;
}

/** 主线程 -> Worker：Worker 重建时接管尚未结束的验证。 */
export interface AdoptVerificationsMessage {
  type: "adoptVerifications";
  generation: number;
  verifications: VerificationSnapshot[];
  /**
   * 与 `verifications` 逐项对应的进程内验证会话序号（不落盘，索引 `i` 对应 `verifications[i]`）；
   * 缺省时由 Worker 按本地单调发号器补分配。
   */
  sessionIds?: readonly number[];
  /**
   * 需在启动计时器、补发提醒与续跑终态前优先关闭的旧会话意图；
   * 匹配到对应 `sessionId` 的快照直接走关闭清理并由 Worker 生成删除 revision。
   */
  pendingClosures?: readonly PendingVerificationClosure[];
  /** 本进程因预算耗尽或许可无法确认而延后的最小索引；同 key 新事件不得重建运行态。 */
  deferredVerifications?: DeferredVerificationRecord[];
  /** 进程启动恢复来自磁盘，可直接续跑终态；Worker 内重建则重新等待落盘回执。 */
  resumePersistedTerminals?: boolean;
}

/** Anti-Raid Worker -> 主线程：为一轮验证终态副作用申请进程级执行许可。 */
export interface VerificationAttemptPermitRequest {
  readonly operation: "verificationAttemptPermit";
  readonly key: string;
  readonly generation: number;
  readonly revision: number;
}

/** 主线程对验证终态执行许可的固定形态回执。 */
export interface VerificationAttemptPermitResult {
  readonly status: "granted" | "exhausted" | "stale";
  readonly attempt: number;
}

/** Anti-Raid Worker -> 主线程：按种类与候选包名列表核对是否命中广告包黑名单（先查主线程 768 LRU，冷缺失查 SQLite）。 */
interface MatchAdPackBlacklistRequest {
  readonly operation: "matchAdPackBlacklist";
  readonly kind: AdPackBlacklistKind;
  readonly packs: readonly string[];
}

/** Anti-Raid Worker 允许反向调用的主线程能力。 */
export type AntiRaidWorkerRequest =
  | TelegramWorkerRequest
  | VerificationAttemptPermitRequest
  | MatchAdPackBlacklistRequest;

/** 主线程 -> Worker：某条验证 revision 已进入当天文件，可执行终态副作用。 */
export interface VerificationPersistedMessage {
  type: "verificationPersisted";
  key: string;
  generation: number;
  revision: number;
}

/**
 * 群成员在 Anti-Raid 管理员缓存中的三态角色（机器人在发言与邀请口径下按 `"none"` 处理，不进入该表）：
 * - `"none"`：非人类管理员；
 * - `"anonymousHumanAdmin"`：匿名真人管理员（享有广告检测与防刷屏本人保护，不具备邀请豁免与验证代点审批资格）；
 * - `"inviterExemptAdmin"`：非匿名真人管理员/群主（同时享有本人保护与邀请豁免/验证代点审批资格）。
 */
export type ChatAdminRole = "none" | "anonymousHumanAdmin" | "inviterExemptAdmin";

/** 主线程 -> Worker：某真人成员的群管理员三态角色发生变化。 */
interface AdminsChangedMessage {
  type: "adminsChanged";
  chatId: number;
  userId: number;
  /** 变化后的管理员三态角色。 */
  role: ChatAdminRole;
}

/** 主线程收到 SQLite 精确事务 ACK 后，允许 Worker 执行对应权限副作用。 */
export interface LockdownPersistedMessage {
  type: "lockdownPersisted";
  chatId: number;
  phase: LockdownPhase;
  intentId: number;
}

/**
 * 主线程 -> Worker：这一轮 lockdown 意图确定写不进 SQLite。Worker 收到后按阶段
 * fail-safe 打开（见 states/lockdown/persistence.ts 的 handlePersistFailed），
 * 并进入重触发冷却。
 */
export interface LockdownPersistFailedMessage {
  type: "lockdownPersistFailed";
  chatId: number;
  phase: LockdownPhase;
  intentId: number;
}

/** 主线程 -> Worker：把冻结目标从本群移除。 */
export interface RemoveBlockedMembersMessage extends RemoveBlockedMembersParams {
  type: "removeBlockedMembers";
}

/** 主线程 -> Worker：一条参与刷屏计数的群消息。 */
export interface FloodCandidateMessage {
  type: "floodCandidate";
  chatId: number;
  userId: number;
  /**
   * 主线程观测到这条 update 的时刻，发言窗口按它计数。
   *
   * 口径与 AdCandidateMessage.observedAt 一致，取本条消息统一的「现在」，Worker 不逐条
   * 读取时钟。
   */
  observedAt: number;
  /**
   * 禁言通知里展示名的原文：有公开用户名时为 `@username`，否则为未清洗的 first_name。
   * Worker 只在真的禁言时经 sanitizeDisplayName 清洗，清洗后为空退化为本进程风格的
   * unknownUser（与 users/userLabel.ts 的 formatUserLabel 结果逐字一致）。
   */
  name: string;
}

/** 主线程 -> Worker：关闭防刷屏后清除该群全部发言窗口。 */
interface ClearFloodControlMessage {
  type: "clearFloodControl";
  chatId: number;
}

/** 主线程 -> Worker：机器人自己的破坏性动作权限投影发生变化。 */
interface BotPermissionsChangedMessage {
  type: "botPermissionsChanged";
  chatId: number;
  /** 省略表示未知，Worker 不得沿用旧值。 */
  permissions?: BotActionPermissions;
}

/** 主线程 -> Worker：某群是否为超级群。 */
interface ChatKindChangedMessage {
  type: "chatKind";
  chatId: number;
  isSupergroup: boolean;
}

/**
 * 主线程 -> Worker：主线程当前生效的广告检测能力配置与广告检测部署配置（ad_detect.json，仅含处罚设置与样本）。初始化、Worker
 * 重建与 config/dynamic/ 热重载替换这两份快照时各投递一次；`adDetectConfig` 为 `null` 时保留原配置 holder 不动，
 * 当 `adDetect` 或 `adDetectConfig` 为 `null` 时 Worker 清空残留待检队列与消息束。
 */
export interface AntiRaidAgentConfigMessage {
  type: "agentConfig";
  /** 主线程已校验的默认时区；每次投递取同一启动快照。 */
  readonly timeZone: string;
  /** 主线程已校验的日志级别阈值；每次投递取同一启动快照。 */
  readonly logLevel: LogLevel;
  /** 主线程启动总闸确定的本进程群通知风格；每次投递取同一启动快照。 */
  readonly atmosphere: Atmosphere;
  adDetect: AdDetectAgentConfig | null;
  adDetectConfig: AdDetectConfig | null;
}

/**
 * 主线程 -> Worker：同步贴纸包与自定义表情包黑名单的条数状态（供 Worker 在分类为空时零开销短路快路径）。
 * 启动、Worker 崩溃重建与主线程条数变化时各投递一次；仅更新计数，不传包名列表、不重置 AI 客户端与提示词缓存。
 */
export interface AdPackBlacklistSyncMessage {
  readonly type: "adPackBlacklistSync";
  /** 当前贴纸包黑名单总条数。 */
  readonly stickerCount: number;
  /** 当前自定义表情包黑名单总条数。 */
  readonly emojiCount: number;
}

/** 主线程 -> Worker：FIFO mailbox barrier；此前消息完成同步状态转移后回执。 */
interface AntiRaidBarrierMessage {
  type: "barrier";
  barrierId: number;
}

/** 主线程 -> Worker：等待此前启动的异步副作用全部结算后回执。 */
interface AntiRaidDrainMessage {
  type: "drain";
  drainId: number;
}

/** 主线程投递给 Anti-Raid Worker 的完整协议。 */
export type AntiRaidWorkerMessage =
  | AntiRaidAgentConfigMessage
  | AdPackBlacklistSyncMessage
  | NewMemberMessage
  | MemberLeftMessage
  | CloseVerificationSessionMessage
  | DeactivateChatMessage
  | DeactivateJoinGuardMessage
  | TrackedChatMessage
  | VerifyCallbackMessage
  | AdoptLockdownsMessage
  | AdoptVerificationsMessage
  | VerificationPersistedMessage
  | LockdownPersistedMessage
  | LockdownPersistFailedMessage
  | AdminsChangedMessage
  | RemoveBlockedMembersMessage
  | AdCandidateMessage
  | AdJoinCandidateMessage
  | AdJoinAdminExemptMessage
  | AdMemberLeftMessage
  | ClearAdDetectMessage
  | ClearIdentityAdDetectMessage
  | ReleaseAdDetectDedupMessage
  | FloodCandidateMessage
  | ClearFloodControlMessage
  | BotPermissionsChangedMessage
  | ChatKindChangedMessage
  | AntiRaidBarrierMessage
  | AntiRaidDrainMessage;
