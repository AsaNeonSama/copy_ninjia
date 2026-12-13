import type { VerificationExpelReason } from "../states/verification";

/** 验证持久化快照的各 phase 共享字段。 */
export interface VerificationSnapshotBase {
  chatId: number;
  userId: number;
  /** 当前 Anti-Raid Worker 代际；主线程据此拒绝旧实例的迟到事件。 */
  generation: number;
  /** 同一代际、同一 key 内单调递增的状态修订号。 */
  revision: number;
  label: string;
  isBot: boolean;
  /** 入群公告 id；只清理机器人/Telegram 制造的验证痕迹，不删除成员发言。 */
  announcementMessageId?: number;
  /** 最近 JOIN_WINDOW_MS 内的待验证成员消息时间戳。 */
  trackedMessageTimes: readonly number[];
  invitedBy?: number;
  reminderMessageId?: number;
  replyReminderMessageId?: number;
  replyReminderRequested: boolean;
  welcomeAnchorMessageId?: number;
  reminderSuperseded: boolean;
  joinedAt: number;
  expiresAt: number;
}

/** 正在等待按钮或超时的可恢复验证快照。 */
export interface PendingVerificationSnapshot extends VerificationSnapshotBase {
  phase: "pending";
  requestedAt?: never;
  countedJoinAt?: never;
  terminalInviterId?: never;
  expelReason?: never;
  successNoticeSent?: never;
  failureNoticeSent?: never;
  unconfirmedNoticeSent?: never;
  removalConfirmed?: never;
}

/** 私密模式即时踢人尚未结算的可恢复快照。 */
export interface KickPendingVerificationSnapshot
  extends VerificationSnapshotBase {
  phase: "kickPending";
  /** 该次物理入群的动作代际时间戳。 */
  requestedAt: number;
  /** 仅在该次入群实际计入刷群窗口时存在。 */
  countedJoinAt?: number;
  terminalInviterId?: never;
  expelReason?: never;
  successNoticeSent?: never;
  failureNoticeSent?: never;
  unconfirmedNoticeSent?: never;
  removalConfirmed?: never;
}

/** 已落盘后等待拉人者最终核查的可恢复终态。 */
export interface CheckingInviterVerificationSnapshot
  extends VerificationSnapshotBase {
  phase: "checkingInviter";
  requestedAt?: never;
  countedJoinAt?: never;
  /** checkingInviter 终态的最终核查对象。 */
  terminalInviterId: number;
  expelReason?: never;
  successNoticeSent?: never;
  failureNoticeSent?: never;
  unconfirmedNoticeSent?: never;
  removalConfirmed?: never;
}

/** 已落盘后等待踢人/清理结算的可恢复终态。 */
export interface ExpellingVerificationSnapshot
  extends VerificationSnapshotBase {
  phase: "expelling";
  requestedAt?: never;
  countedJoinAt?: never;
  terminalInviterId?: never;
  /** expelling 终态的处置原因。 */
  expelReason: VerificationExpelReason;
  /** 成功处置播报已发送；仅 expelling 终态可携带。 */
  successNoticeSent?: true;
  /** 「踢不动」告警已发送；仅 expelling 终态可携带（见 ExpellingState）。 */
  failureNoticeSent?: true;
  /** 「没能确认成员是否仍在群里或群类型」告警已发送；仅 expelling 终态可携带。 */
  unconfirmedNoticeSent?: true;
  /** 踢人已确认成功、成功播报还欠着；仅 expelling 终态可携带（见 ExpellingState）。 */
  removalConfirmed?: true;
}

/**
 * pending 验证的纯数据快照。主线程持有镜像、Disk I/O Worker 按日落盘；
 * 计时器、Promise 和 API 在途状态由业务 Worker 按 expiresAt 重建。类型只约束终态专属字段；
 * 基础字段（`trackedMessageTimes`、`invitedBy`、`replyReminderRequested` 等）跨 phase 的一致性由
 * `workers/diskIO/verificationCodec.ts`（`hasConsistentPendingFacts`）运行时校验。
 */
export type VerificationSnapshot =
  | PendingVerificationSnapshot
  | KickPendingVerificationSnapshot
  | CheckingInviterVerificationSnapshot
  | ExpellingVerificationSnapshot;

/** 本进程因预算耗尽或许可无法确认而延后、且仍保留磁盘快照的验证最小索引。 */
export interface DeferredVerificationRecord {
  chatId: number;
  userId: number;
  /** 当前 Anti-Raid Worker 代际；主线程据此拒绝旧实例的迟到事件。 */
  generation: number;
  /** 延后时最后一份已持久化快照的 revision。 */
  revision: number;
}

/**
 * 踢出终态一轮的成员处置结果：踢出成功、目标已不在群、成员或群类型未能确认、请求失败，或等待期间
 * 状态已被替换（stale，调用方直接放弃本轮）。
 */
export type ExpelRemovalOutcome =
  | "kicked"
  | "absent"
  | "unconfirmed"
  | "kindUnknown"
  | "failed"
  | "stale";

/** 踢出终态一轮的验证消息清理结果：去重后的消息数、未删掉的条数，以及是否被拒绝删除。 */
export interface VerificationCleanupResult {
  readonly total: number;
  readonly missed: number;
  readonly permissionDenied: boolean;
}

/** 入群验证算术题的运算符；题面与运算语义见 workers/antiRaid/verificationChallenge.ts。 */
export type VerificationChallengeOperator = "+" | "-" | "×" | "÷";

/**
 * 一道入群验证算术题：题面、正确答案与按钮选项。构造后只读；挂在 Worker 验证运行态条目上
 * （见 types/antiRaid/internal.ts 的 VerificationEntry.challenge），不进入状态机或持久化快照。
 */
export interface VerificationChallenge {
  /** 不含问号的题面，如 `7 × 8`。 */
  readonly question: string;
  /** 正确答案，非负整数。 */
  readonly answer: number;
  /** 按钮选项，按展示顺序排列；共 VERIFICATION_CHALLENGE_OPTION_COUNT 个互不相同的非负整数，恰好一个等于 answer。 */
  readonly options: readonly number[];
}
