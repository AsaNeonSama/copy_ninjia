/**
 * 入群验证纯状态机构造与公共辅助函数。
 *
 * 现行不变量：每个状态变体携带单调递增的 `tokenId` 作为运行态条目保活与异步取消令牌；
 * 同代 Copy-on-Write 更新保留同一 `tokenId`，状态换代或退出回 ABSENT 时分配新 `tokenId` 或返回 `undefined` 使旧令牌失效。
 */
import type {
  CheckingInviterState,
  ExemptState,
  ExpelSnapshot,
  ExpellingState,
  KickedState,
  KickPendingState,
  PendingState,
  VerificationEffect,
  VerificationTransition,
} from "../../types/states/verification";

/**
 * 构造 exempt 去重占位状态。
 * @param tokenId 单调递增的执行令牌编号。
 * @param label 成员显示标签。
 * @param isBot 成员是否为机器人账号。
 * @returns 豁免去重占位状态。
 */
export function exemptOf(tokenId: number, label: string, isBot: boolean): ExemptState {
  return { kind: "exempt", tokenId, label, isBot };
}

/** pendingOf 的入参；缺失的可选引用字段统一显式设为 undefined 以保持固定对象形状。 */
export interface PendingParams {
  /** 单调递增的执行令牌编号。 */
  readonly tokenId: number;
  /** 成员显示标签。 */
  readonly label: string;
  /** 成员是否为机器人账号。 */
  readonly isBot: boolean;
  /** 入群公告消息 ID，无公告时为 undefined。 */
  readonly announcementMessageId: number | undefined;
  /** 最近 JOIN_WINDOW_MS 内由该成员发送的消息时间列表。 */
  readonly trackedMessageTimes: readonly number[];
  /** 拉人者用户 ID，自主入群或未知时为 undefined。 */
  readonly invitedBy: number | undefined;
  /** 首次验证提醒消息 ID，未落地时为 undefined。 */
  readonly reminderMessageId?: number | undefined;
  /** 回复式验证提醒消息 ID，未落地时为 undefined。 */
  readonly replyReminderMessageId?: number | undefined;
  /** 成员首次发言后登记的回复锚点消息 ID，未登记时为 undefined。 */
  readonly welcomeAnchorMessageId?: number | undefined;
  /** 创建记录的入群时刻（毫秒）。 */
  readonly joinedAt: number;
  /** 验证结束的绝对毫秒时刻。 */
  readonly expiresAt: number;
}

/**
 * 构造 pending 待验证状态；所有可选字段按固定顺序显式写入，保持单态对象形状。
 * @param params 构造 pending 状态所需的令牌、成员、消息跟踪与时间参数。
 * @returns 初始化完成的 PendingState。
 */
export function pendingOf({
  tokenId,
  label,
  isBot,
  announcementMessageId,
  trackedMessageTimes,
  invitedBy,
  reminderMessageId = undefined,
  replyReminderMessageId = undefined,
  welcomeAnchorMessageId = undefined,
  joinedAt,
  expiresAt,
}: PendingParams): PendingState {
  return {
    kind: "pending",
    tokenId,
    label,
    isBot,
    announcementMessageId,
    trackedMessageTimes,
    invitedBy,
    reminderMessageId,
    replyReminderMessageId,
    welcomeAnchorMessageId,
    joinedAt,
    expiresAt,
  };
}

/** kickPendingOf 的入参；Worker 本地幂等标志在构造时固定初始化为 false。 */
export interface KickPendingParams {
  /** 单调递增的执行令牌编号。 */
  readonly tokenId: number;
  /** 成员显示标签。 */
  readonly label: string;
  /** 成员是否为机器人账号。 */
  readonly isBot: boolean;
  /** 发起踢人请求的时间戳（毫秒）。 */
  readonly requestedAt: number;
  /** 计入入群速率滑窗的时间戳（毫秒），未计入时为 undefined。 */
  readonly countedJoinAt: number | undefined;
  /** 入群系统消息 ID，无消息时为 undefined。 */
  readonly announcementMessageId: number | undefined;
}

/**
 * 构造 kickPending 终态；effectStarted 与 executionStarted 初始化为 false。
 * @param params 构造 kickPending 终态所需的令牌、成员与时间参数。
 * @returns 初始化完成的 KickPendingState。
 */
export function kickPendingOf({
  tokenId,
  label,
  isBot,
  requestedAt,
  countedJoinAt,
  announcementMessageId,
}: KickPendingParams): KickPendingState {
  return {
    kind: "kickPending",
    tokenId,
    label,
    isBot,
    requestedAt,
    countedJoinAt,
    announcementMessageId,
    effectStarted: false,
    executionStarted: false,
  };
}

/** kickedOf 的入参。 */
export interface KickedParams {
  /** 单调递增的执行令牌编号。 */
  readonly tokenId: number;
  /** 成员显示标签。 */
  readonly label: string;
  /** 成员是否为机器人账号。 */
  readonly isBot: boolean;
  /** 踢人结算完成的时间戳（毫秒）。 */
  readonly kickedAt: number;
}

/**
 * 构造私密模式踢人结算后的 kicked 去重占位状态。
 * @param params 构造 kicked 去重占位所需的令牌、成员与结算时刻参数。
 * @returns 踢出完成后的去重占位状态。
 */
export function kickedOf({
  tokenId,
  label,
  isBot,
  kickedAt,
}: KickedParams): KickedState {
  return { kind: "kicked", tokenId, label, isBot, kickedAt };
}

/** 落盘快照携带的终态播报记账；新建终态时各项均为 undefined。 */
export interface PersistedExpelNotices {
  /** 移出失败告警是否已发送。 */
  readonly failureNoticeSent?: true;
  /** 移出结果未确认提示是否已发送。 */
  readonly unconfirmedNoticeSent?: true;
  /** 移出成功播报是否已发送。 */
  readonly successNoticeSent?: true;
  /** 成员移出状态是否已确认。 */
  readonly removalConfirmed?: true;
}

/**
 * 构造 checkingInviter 终态，executionStarted 初始化为 false。
 * @param tokenId 单调递增的执行令牌编号。
 * @param inviterId 邀请该成员入群的用户 ID。
 * @param snapshot 终态处置所需的成员与消息快照。
 * @returns 初始化完成的 CheckingInviterState。
 */
export function checkingInviterOf(
  tokenId: number,
  inviterId: number,
  snapshot: ExpelSnapshot
): CheckingInviterState {
  return {
    kind: "checkingInviter",
    tokenId,
    inviterId,
    snapshot,
    executionStarted: false,
  };
}

/** expellingOf 的入参。 */
export interface ExpellingParams {
  /** 单调递增的执行令牌编号。 */
  readonly tokenId: number;
  /** 触发驱逐处置的原因（timeout、flood 或 wrongAnswer）。 */
  readonly reason: ExpellingState["reason"];
  /** 终态处置所需的成员与消息快照。 */
  readonly snapshot: ExpelSnapshot;
  /** 落盘快照中已记录的播报与确认标志。 */
  readonly persisted?: PersistedExpelNotices;
}

/**
 * 构造 expelling 终态；executionStarted 初始化为 false，播报记账从落盘快照恢复。
 * @param params 构造 expelling 终态所需的令牌、原因、快照与持久化记账参数。
 * @returns 初始化完成的 ExpellingState。
 */
export function expellingOf({
  tokenId,
  reason,
  snapshot,
  persisted,
}: ExpellingParams): ExpellingState {
  return {
    kind: "expelling",
    tokenId,
    reason,
    snapshot,
    executionStarted: false,
    failureNoticeSent: persisted?.failureNoticeSent,
    unconfirmedNoticeSent: persisted?.unconfirmedNoticeSent,
    successNoticeSent: persisted?.successNoticeSent,
    removalConfirmed: persisted?.removalConfirmed,
  };
}

/** snapshotOf 的输入来源：内存中的待验证记录或落盘快照。 */
type ExpelSnapshotSource =
  Pick<ExpelSnapshot, "label" | "isBot" | "joinedAt" | "expiresAt"> &
  Partial<Pick<ExpelSnapshot, "announcementMessageId" | "reminderMessageId" | "replyReminderMessageId">>;

/**
 * 提取终态处置所需的最小语义快照。
 * @param source 待验证状态或落盘快照数据。
 * @returns 供终态处置使用的 ExpelSnapshot。
 */
export function snapshotOf(source: ExpelSnapshotSource): ExpelSnapshot {
  return {
    label: source.label,
    isBot: source.isBot,
    announcementMessageId: source.announcementMessageId,
    reminderMessageId: source.reminderMessageId,
    replyReminderMessageId: source.replyReminderMessageId,
    joinedAt: source.joinedAt,
    expiresAt: source.expiresAt,
  };
}

/** 评论区豁免的来源：待验证记录或 flood 终态的快照。 */
type ChannelCommentSource =
  Pick<ExpelSnapshot, "label" | "isBot" | "joinedAt" | "reminderMessageId" | "replyReminderMessageId">;

/**
 * 构造频道评论区活动确证后的豁免转移：进入 exempt 占位，删除验证提醒、撤回入群计数，
 * 并以评论消息为锚发送欢迎消息。
 * @param source 待验证记录或 flood 终态快照。
 * @param messageId 触发评论区豁免的消息 ID（作为欢迎消息锚点）。
 * @param tokenId 分配给新 exempt 状态的单调执行令牌编号。
 * @returns 包含 exempt 状态及清理、撤回计数、发送欢迎副作用的转移结果。
 */
export function channelCommentExemption(
  source: ChannelCommentSource,
  messageId: number,
  tokenId: number
): VerificationTransition {
  return {
    next: exemptOf(tokenId, source.label, source.isBot),
    effects: [
      remindersOf(source),
      { kind: "retractJoinCount", joinedAt: source.joinedAt },
      {
        kind: "sendWelcome",
        variant: "channelComment",
        targetLabel: source.label,
        anchorMessageId: messageId,
      },
    ],
  };
}

/**
 * 构造清理验证提醒消息的副作用。
 * @param source 持有原始提醒或回复提醒消息 ID 的状态或快照。
 * @returns deleteReminders 副作用对象。
 */
export function remindersOf(
  source: Pick<PendingState, "reminderMessageId" | "replyReminderMessageId">
): VerificationEffect {
  return {
    kind: "deleteReminders",
    reminderMessageId: source.reminderMessageId,
    replyReminderMessageId: source.replyReminderMessageId,
  };
}

/**
 * 按 pending 当前提醒形态构造补发提醒的副作用：已登记回复锚点（回复式提醒）时回复到锚点消息，
 * 否则发原始独立提醒。
 * @param state 待补发提醒的待验证状态。
 * @returns sendReplyReminder 或 sendReminder 副作用对象。
 */
export function reminderResendOf(state: PendingState): VerificationEffect {
  const anchorMessageId: number | undefined = state.welcomeAnchorMessageId;
  return anchorMessageId !== undefined
    ? { kind: "sendReplyReminder", label: state.label, isBot: state.isBot, targetMessageId: anchorMessageId }
    : { kind: "sendReminder", label: state.label, isBot: state.isBot };
}

/**
 * 返回同代 Copy-on-Write 更新后的 pending 状态并标记 snapshotChanged，由调用方发布持久化快照。
 * @param state 更新后的待验证状态（保留原 `tokenId`）。
 * @param effects 本次状态转移产出的副作用列表。
 * @param rescheduleTimer 是否需要重设验证超时计时器，默认 false。
 * @returns 携带 snapshotChanged（及可选 rescheduleTimer）的转移结果。
 */
export function pendingUpdated(
  state: PendingState,
  effects: readonly VerificationEffect[],
  rescheduleTimer: boolean = false
): VerificationTransition {
  if (rescheduleTimer) {
    return {
      next: state,
      effects,
      snapshotChanged: true,
      rescheduleTimer: true,
    };
  }
  return { next: state, effects, snapshotChanged: true };
}
