import type { ChatPermissions } from "grammy/types";
import type { LockdownPhase } from "../chatState";
import type { TimestampDeque } from "../../libs/timestampDeque";
import type { LockdownMachineEvent, LockdownState } from "../states/lockdown";

import type {
  VerificationEvent,
  VerificationState,
} from "../states/verification";
import type { VerificationChallenge } from "./verification";

/** 私密模式 API 与计时器回投状态机的同步入口。 */
export type LockdownDispatcher = (chatId: number, event: LockdownMachineEvent) => void;

/** Worker 侧验证运行时各职责模块回投纯状态机事件的统一入口。 */
export type VerificationDispatcher = (
  chatId: number,
  userId: number,
  event: VerificationEvent
) => void;

/** 一次 lockdown 权限意图的稳定身份；供紧急恢复判断迟到结果是否仍属当前轮次。 */
export interface LockdownIntentFingerprint {
  phase: LockdownPhase;
  intentId: number;
}

/**
 * 主线程判断 lockdown 落盘回执是否覆盖当前恢复语义的指纹。
 *
 * announced 一轮最多从 false 变为 true 一次，且决定能否发送解锁公告，必须被
 * 落盘确认覆盖；expiresAt 不参与身份判定。
 */
export interface PersistedLockdownFingerprint extends LockdownIntentFingerprint {
  announced: boolean;
}

/** Worker 永久不可用后，单群主线程权限恢复链的运行态。 */
export interface EmergencyLockdownRecovery {
  fingerprint: LockdownIntentFingerprint;
  originalPermissions: ChatPermissions;
  retryTimer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
}

/** 一条私密模式状态机条目：纯状态 + 独立的到期与失败重试计时器。 */
export interface LockdownEntry {
  state: LockdownState;
  restoreTimer: ReturnType<typeof setTimeout> | undefined;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** ACTIVE 的绝对恢复截止时间；与 restoreTimer 同步更新。 */
  restoreAt: number | undefined;
  /**
   * 解除权限连续因权限被拒失败的次数，条目构造时为 0；其它结局清零。只调节本地日志级别
   * 与重试节奏（见 RESTORE_PERMANENT_FAILURE_LOG_LIMIT），不进入状态机或持久化快照；
   * 条目删除即消失，Worker 重建后从头计数。
   */
  restorePermanentFailures: number;
}

/**
 * 一条验证状态机条目：纯状态 + 解释器持有的活动计时器与本地重试记账。
 *
 * 条目与状态 `tokenId` 同生同灭：同 `tokenId` 的 Copy-on-Write 更新仅覆写 `entry.state` 并保留
 * 计时器、算术题与重试记账；`tokenId` 变化时整条换新（见 verificationRuntime.ts 的
 * dispatchVerification 与 adoptVerifications），下面的本地记账随之从初始值起。
 */
export interface VerificationEntry {
  state: VerificationState;
  timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * 终态处置（踢人/删消息）已安排的重试次数，条目构造时为 0，每次排程加一（见
   * workers/antiRaid/verificationEffects/retry.ts）；只调节本地重试节奏，不进入状态机
   * 或持久化快照。记录不因重试耗尽被删除；条目删除即消失，Worker 重建后从头计数。
   */
  terminalRetries: number;
  /**
   * expelling 终态的机器人验证消息已全部清理完毕。Worker 本地幂等门，不进入状态机或持久化快照；
   * 条目构造时为 false，只由 workers/antiRaid/verificationEffects/terminal.ts 的 expelMember 在
   * 仍匹配当前 `tokenId` 时置位，其余 kind 恒为 false。置位后同一 `tokenId` 的后续重试直接跳过
   * deleteVerificationMessages；确证没有封禁权限时，「不再发请求」的短路也以它与
   * failureNoticeSent 同时成立为前提：清理未结清时不短路。
   */
  cleanupSettled: boolean;
  /**
   * pending 真人成员本次验证的算术题。Worker 本地缓存，不进入状态机或持久化快照；条目构造时为
   * undefined，由 workers/antiRaid/verificationReminders.ts 在首次登记提醒投递时生成，同一 pending
   * `tokenId` 的原始提醒、回复式提醒与重发共用这一道题。有效期即本条目的存活期：`tokenId` 换代或
   * 条目删除时随之失效，不另设计时器；Worker 重建后为 undefined，本人作答时按 `missing` 换题重发。
   */
  challenge: VerificationChallenge | undefined;
}

/** 反刷群 Worker 的入群滑动计数窗口。 */
export interface JoinWindow {
  /**
   * 窗口内最近的入群时刻，按时间升序；容量固定为 JOIN_WINDOW_CAPACITY。
   * 达到硬顶后覆盖最早一项，并由 overflowThrough 保留保守饱和语义。
   */
  timestamps: TimestampDeque;
  /**
   * 最近一个被硬顶覆盖的时间戳。它仍在窗口内时，即使后续异步撤销无法确认
   * 被覆盖项的身份，也按已经越过阈值处理；过期或墙钟回拨后恢复精确计数。
   */
  overflowThrough: number | undefined;
  /** 最近一次入群到达后，整个条目最早可以删除的墙钟时刻。 */
  expiresAt: number;
  /** 每群唯一的静默清理 timer；到点发现仍活跃时按 expiresAt 续排。 */
  resetTimeout: ReturnType<typeof setTimeout> | undefined;
}

/** 刷屏禁言 Worker 的单成员发言滑动窗口。 */
export interface FloodWindowEntry {
  /** 所属群与成员；LRU 尾部淘汰时用数值键 O(1) 删除分层索引。 */
  readonly chatId: number;
  readonly userId: number;
  /**
   * 窗口内的发言时刻，按时间升序。到期项在每次发言时就地修剪；达到阈值触发
   * 禁言后整条清空，队列长度恒不超过 FLOOD_MESSAGE_LIMIT。
   *
   * 满载触发 LRU 淘汰时，新创建的 FloodWindowEntry 会清空并复用被驱逐条目的
   * TimestampDeque 实例（条目对象本身保持新建）；脱离索引的旧条目不再读取此字段。
   */
  timestamps: TimestampDeque;
  /** 上一次观测到的发言时刻；用于乐观抑制起算与空闲清扫。 */
  lastObservedAt: number;
  /**
   * 在此之前到达的消息一律不计数（ms 绝对时刻，0 表示不抑制）。
   *
   * 判定命中的那一刻就地置位，不等禁言落地；落地之后它等于禁言结束时刻。
   *
   * 判定结论确定的情形（禁言成功、目标是管理员、机器人没有限制成员权限）保留这次
   * 抑制；瞬时失败（管理员身份没查出来、禁言请求本身失败）回滚成 0，下一个填满的
   * 窗口重试。
   */
  suppressedUntil: number;
  /** LRU 中比本条更新的条目；最新条目为 null。 */
  lruNewer: FloodWindowEntry | null;
  /** LRU 中比本条更旧的条目；最旧条目为 null。 */
  lruOlder: FloodWindowEntry | null;
}

/** 刷屏窗口缓存的全局容量与 LRU 两端，和分层索引同步更新。 */
export interface FloodWindowCacheState {
  /** 当前“群 + 成员”条目总数，不是群数。 */
  entryCount: number;
  /** 最近访问的条目。 */
  newest: FloodWindowEntry | null;
  /** 最久未访问的条目。 */
  oldest: FloodWindowEntry | null;
}

/** 某群是否有关联频道的 TTL 缓存条目。 */
export interface LinkedChannelCache {
  hasLinked: boolean;
  fetchedAt: number;
}

/** 某群的真人管理员角色分组快照：区分非匿名真人管理员（邀请/审批）与全部真人管理员（本人保护）。 */
export interface ChatAdminRoleSets {
  /** 非匿名真人管理员/群主 ID 集合（具备邀请免验证与验证代点「通过」资格）。 */
  readonly inviterExemptAdminIds: Set<number>;
  /** 全部真人管理员/群主 ID 集合（含匿名真人管理员；享有广告检测与防刷屏本人保护，排除机器人）。 */
  readonly humanAdminIds: Set<number>;
}

/** 某群的真人管理员 TTL 缓存条目（含邀请/审批集合与本人保护集合）。 */
export interface ChatAdminCache extends ChatAdminRoleSets {
  fetchedAt: number;
}

/** 评论先于入群事件到达时暂存的最近消息。 */
export interface RecentChannelComment {
  messageId: number;
  observedAt: number;
}

/** 冷缓存楼中楼消息等待关联频道确认时、每名成员唯一且可更新的在途 owner。 */
export interface ThreadCommentConfirmation {
  messageId: number;
  observedAt: number;
  /** 登记或绑定 join 时捕获的状态执行令牌（`tokenId`）；尚未建立验证记录时为 undefined。 */
  expectedTokenId: number | undefined;
  boundToJoin: boolean;
  /** 本 owner 覆盖的消息是否把同一 pending 同步推进到了 flood 终态。 */
  allowFloodTerminalExemption: boolean;
}

/** 验证提醒的发送形态。 */
export type ReminderKind = "original" | "reply";

/** 每名待验证成员唯一的提醒投递 owner。 */
export interface ReminderDelivery {
  key: string;
  chatId: number;
  userId: number;
  kind: ReminderKind;
  label: string;
  isBot: boolean;
  replyToMessageId: number | undefined;
  /** 发起投递时捕获的 pending 执行令牌（`tokenId`）；退避重试时据此从 `verificationEntries` 重读实时 `expiresAt`。 */
  expectedTokenId: number;
  /** 本次投递渲染的算术题，取自登记时的 VerificationEntry.challenge；机器人成员为 undefined。 */
  challenge: VerificationChallenge | undefined;
  attempts: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  inFlight: boolean;
}
