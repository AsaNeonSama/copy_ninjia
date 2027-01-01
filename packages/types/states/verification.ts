/**
 * 入群验证状态机的契约：状态、事件、效果与转移结果。
 *
 * 状态对象的缺省字段一律写成必填的 `T | undefined`，不用 `field?:`：每个构造点一次写全，
 * 同一个 kind 的对象形状恒定（见 docs/cn/04-invariants.md，口径同
 * types/aiChat/speaker.ts 与 workers/aiChat/bufferedMessage.ts），构造顺序由声明顺序固定。
 * 各 kind 的构造统一收在 states/verification/shared.ts（pendingOf、exemptOf、
 * kickPendingOf、kickedOf、checkingInviterOf、expellingOf），adopt 重建与状态机新建共用
 * 同一份。所有状态变体均为只读 Copy-on-Write 对象，以单调递增的 `tokenId`
 * 标识一次验证代际（同代更新保持 `tokenId` 不变，换代分配新 `tokenId`）。值为 undefined 的字段在
 * `JSON.stringify` 时照常省略。
 *
 * 事件与 VerificationTransition 同样为只读短命对象，但允许使用可选字段，不要求固定键全集。
 */

/** 分配单调递增入群验证状态执行令牌（`tokenId`）的回调函数；由 Worker 缓存持有计数器，状态机按需调用。 */
export type VerificationTokenAllocator = () => number;

/** 早于入群更新到达、被暂存下来的评论区留言。 */
interface RecentComment {
  readonly messageId: number;
}

/** 正在等待点击验证按钮的成员。 */
export interface PendingState {
  readonly kind: "pending";
  /** 单调递增的执行令牌，标识当前验证状态代际；同代 CoW 更新保持不变。 */
  readonly tokenId: number;
  readonly label: string;
  readonly isBot: boolean;
  /**
   * 入群公告的消息 id（机器人自己制造的那条痕迹）。
   */
  readonly announcementMessageId: number | undefined;
  /** 最近 JOIN_WINDOW_MS 内由该成员发送的消息时间。 */
  readonly trackedMessageTimes: readonly number[];
  /** 被他人拉入群时的拉人者 ID；超时前要做最终管理员核查。 */
  readonly invitedBy: number | undefined;
  readonly reminderMessageId: number | undefined;
  readonly replyReminderMessageId: number | undefined;
  /**
   * 成员首次发言后登记的回复锚点消息 ID；非 undefined 时等价于已请求回复式提醒且原始提醒已被取代
   * （落盘快照中的 `replyReminderRequested` 与 `reminderSuperseded` 由 `verificationSnapshot.ts` 据此派生）。
   */
  readonly welcomeAnchorMessageId: number | undefined;
  /** 创建记录的入群时刻，也是刷群窗口中待精确撤销的时间戳。 */
  readonly joinedAt: number;
  /** 验证结束的绝对毫秒时刻；恢复时据此重建剩余时间。 */
  readonly expiresAt: number;
}

/** 已豁免的短期去重占位。 */
export interface ExemptState {
  readonly kind: "exempt";
  /** 单调递增的执行令牌，标识当前验证状态代际。 */
  readonly tokenId: number;
  readonly label: string;
  readonly isBot: boolean;
}

/** 私密模式踢人尚未发出或仍在途；状态替换会使未发出的动作失效。 */
export interface KickPendingState {
  readonly kind: "kickPending";
  /** 单调递增的执行令牌，标识当前验证状态代际；同代本地执行门更新保持不变。 */
  readonly tokenId: number;
  readonly label: string;
  readonly isBot: boolean;
  /** 与 announcementMessageId 一起区分同一次入群的重复投递与真正重新入群（见 states/verification/join.ts 的 isKickRejoin）。 */
  readonly requestedAt: number;
  /**
   * 本次入群计入刷群统计时用的那个时间戳；没计过数时为 undefined。
   *
   * 只有 joinCreatesNewRecord 为真的那次入群才由调用方 recordJoin；撤销只使用本字段，
   * 不使用 requestedAt，按值删除队列里第一个相等的时间戳（见 packages/libs/timestampDeque.ts
   * 的 removeValue）。
   */
  readonly countedJoinAt: number | undefined;
  /** 入群公告 id；首次动作须在落盘回执后先清理该痕迹再踢人。携带同号公告的投递恒按同一次入群去重。 */
  readonly announcementMessageId: number | undefined;
  /**
   * 本轮踢人尝试已开始（kickMember 已派发、尚未结算或排上重试）。Worker 本地幂等门，不持久化，
   * 重建后允许安全重放；只经状态机转移返回的新状态改写：terminalPersisted 与 kickRetry 置位，terminalAttemptUnsettled 复位。
   */
  readonly effectStarted: boolean;
  /**
   * Telegram 踢人请求已同步发出，之后到达的豁免已无法撤销这次调用。Worker 本地，不持久化；只经状态机
   * 转移返回的新状态改写：kickRequestSent 置位，kickRequestFailed 与 terminalAttemptUnsettled 复位。
   */
  readonly executionStarted: boolean;
}

/** 私密模式踢人请求已经结算后的短期去重占位。 */
export interface KickedState {
  readonly kind: "kicked";
  /** 单调递增的执行令牌，标识当前验证状态代际。 */
  readonly tokenId: number;
  readonly label: string;
  readonly isBot: boolean;
  /** 用于区分同一次入群的双路投递与真正重新入群。 */
  readonly kickedAt: number;
}

/** 供终核与最终清理使用的不可变语义快照。 */
export interface ExpelSnapshot {
  readonly label: string;
  readonly isBot: boolean;
  /** 入群公告 id；只清理机器人/Telegram 制造的验证痕迹，不删除成员发言。 */
  readonly announcementMessageId: number | undefined;
  readonly reminderMessageId: number | undefined;
  readonly replyReminderMessageId: number | undefined;
  readonly joinedAt: number;
  readonly expiresAt: number;
}

/** 已持久化后才可执行拉人者终核；Worker/进程重建会继续本阶段。 */
export interface CheckingInviterState {
  readonly kind: "checkingInviter";
  /** 单调递增的执行令牌，标识当前验证状态代际；同代本地执行门更新保持不变。 */
  readonly tokenId: number;
  readonly inviterId: number;
  readonly snapshot: ExpelSnapshot;
  /**
   * 本轮终核已开始。Worker 本地幂等门，不持久化，构造与重建时为 false，Worker 重建后允许安全重放；
   * 只经状态机转移返回的新状态改写：terminalPersisted 置位，terminalAttemptUnsettled 复位。
   */
  readonly executionStarted: boolean;
}

/**
 * expelling 终态的处置原因：`timeout` 验证超时，`flood` 待验证期刷屏，`wrongAnswer` 本人选错算术题答案。
 * 随快照持久化为 `expelReason`（见 types/antiRaid/verification.ts）。
 */
export type VerificationExpelReason = "timeout" | "flood" | "wrongAnswer";

/** 已持久化后才可执行验证痕迹清理/踢人；这些 API 均按幂等方式重放。 */
export interface ExpellingState {
  readonly kind: "expelling";
  /** 单调递增的执行令牌，标识当前验证状态代际；同代播报记账与本地执行门更新保持不变。 */
  readonly tokenId: number;
  readonly reason: VerificationExpelReason;
  readonly snapshot: ExpelSnapshot;
  /**
   * 本轮处置已开始；flood 终态开始执行后不再接受评论区豁免。Worker 本地幂等门，不持久化，构造与
   * 重建时为 false，Worker 重建后允许安全重放；只经状态机转移返回的新状态改写：terminalPersisted 置位，
   * terminalAttemptUnsettled 复位。
   */
  readonly executionStarted: boolean;
  /**
   * 因缺少 can_restrict_members 权限未能踢出成员的告警已发送。
   *
   * 与 unconfirmedNoticeSent 各自独立记录，两条告警互不占用名额。随快照持久化，
   * Worker 重生/进程重启后不重发；发出去的那条消息本身走统一临时发送边界，到期自删
   * （见 workers/antiRaid/verificationEffects/terminal.ts 调用 infra/telegram/workerClient.ts 的 sendTemporaryMessageFromMain）。
   */
  readonly failureNoticeSent: true | undefined;
  /** 「没能确认成员是否仍在群里或群类型」告警已发送；语义同 failureNoticeSent。 */
  readonly unconfirmedNoticeSent: true | undefined;
  /**
   * 成功播报已经发出并进入持久化快照。落盘确认后可直接结束终态，Worker
   * 重建不再重放踢人、删消息和成功播报。
   */
  readonly successNoticeSent: true | undefined;
  /**
   * 踢人请求已被 Telegram 确认成功，但那条成功播报还没发出去。
   *
   * 随快照持久化，只在播报发送失败时写（正常一轮里踢人与播报同轮结算）。
   * 下一轮据此把成员探测得到的「不在群里」认作本机器人踢人成功，继续发送成功播报。
   */
  readonly removalConfirmed: true | undefined;
}

/** pending 超时、刷屏或答错之后的两段处置终态；都持有冻结的 ExpelSnapshot。 */
export type VerificationExpelState = CheckingInviterState | ExpellingState;
/**
 * 落盘回执到达后才执行动作的终态：私密模式秒踢与两段处置终态。与 states/verificationPhase.ts 的
 * isTerminalVerificationPhase 判定同一组 kind。
 */
export type VerificationTerminalState = KickPendingState | VerificationExpelState;
/** 入群验证状态机单个（群, 用户）条目的状态联合。 */
export type VerificationState =
  | PendingState
  | ExemptState
  | KickedState
  | VerificationTerminalState;

/**
 * 一次入群的豁免结论（states/verification/join.ts 的 resolveJoinExemption）；各组合各有
 * 一份共享只读常量（consts/antiRaid/verification.ts），调用方只读字段。
 */
export interface JoinExemption {
  readonly exempt: boolean;
  readonly viaChannelComment: boolean;
}

/** 新成员入群（chat_member 权威更新或入群服务消息）触发的验证状态机事件。 */
export interface JoinEvent {
  readonly type: "join";
  readonly memberId: number;
  readonly label: string;
  readonly isBot: boolean;
  readonly announcementMessageId?: number;
  /** undefined 或 memberId 表示自主入群，否则是拉人者。 */
  readonly actorId?: number;
  readonly identityExempt: boolean;
  readonly actorSyncExempt: boolean;
  /** 管理员缓存是否未过期；决定是否还需异步核查。 */
  readonly adminCacheFresh: boolean;
  /** 必须在 recordJoin 可能触发锁定之后读取。 */
  readonly lockdownActive: boolean;
  readonly recentComment?: RecentComment;
  readonly now: number;
}

/** 待验证成员在群内发出一条被追踪发言时触发的状态机事件。 */
export interface TrackedMessageEvent {
  readonly type: "trackedMessage";
  readonly messageId: number;
  readonly inCommentThread: boolean;
  readonly now: number;
}

/** 冷缓存 getChat 回来后，对精确状态 token 投递的权威评论区确认。 */
export interface ConfirmedThreadCommentEvent {
  readonly type: "confirmedThreadComment";
  readonly messageId: number;
  /** 只允许撤回由本 owner 覆盖消息同步触发、且尚未开始执行的 flood 终态。 */
  readonly allowFloodTerminalExemption: boolean;
}

/**
 * 本人作答按钮所选数值与 Worker 运行态缓存题目的比对结论：`correct` 答对，`wrong` 答错，
 * `missing` 本条验证当前没有缓存题目（Worker 重建或同代重放后运行态条目已重建）。
 */
export type VerificationAnswerVerdict = "correct" | "wrong" | "missing";

/** 验证按钮点击事件两种按钮共有的字段。 */
interface VerificationCallbackEventBase {
  readonly type: "callback";
  readonly callbackQueryId: string;
  /** 点击者就是待验证成员本人（由可信的 callback_query.from.id 算出）。 */
  readonly isSelf: boolean;
  /**
   * 点击者是否为本群非匿名管理员（唯一的代点资格）。
   * `undefined` 表示身份没查出来，状态机只应答「稍后再试」，不改记录。
   */
  readonly fromCanApprove: boolean | undefined;
  readonly fromLabel: string;
}

/** 本人作答按钮（算术题选项）的点击，只认本人。 */
export interface SelfAnswerCallbackEvent extends VerificationCallbackEventBase {
  readonly action: "self";
  /** 按钮所在消息 ID；只认 pending 当前登记的提醒消息，Telegram 未给出消息时为 undefined。 */
  readonly messageId: number | undefined;
  /** 所选数值与 Worker 运行态缓存题目的比对结论。 */
  readonly answerVerdict: VerificationAnswerVerdict;
}

/** 「通过」按钮的点击，只认代点资格。 */
export interface ApproveCallbackEvent extends VerificationCallbackEventBase {
  readonly action: "approve";
}

/** 验证按钮点击；`action` 区分本人作答与「通过」两类按钮。 */
export type VerificationCallbackEvent = SelfAnswerCallbackEvent | ApproveCallbackEvent;

/** 入群验证倒计时到期事件。 */
export interface VerifyTimeoutEvent {
  readonly type: "verifyTimeout";
  readonly now: number;
}

/** 超时或刷屏进入 checkingInviter 后，拉人者是否为群管理员的终核结论事件。 */
export interface TimeoutInviterVerdictEvent {
  readonly type: "timeoutInviterVerdict";
  readonly inviterIsAdmin: boolean;
}

/** 私密模式踢人请求即将同步发出（kickRequestSent），或已返回但没有结算（kickRequestFailed）。 */
export interface KickRequestEvent {
  readonly type: "kickRequestSent" | "kickRequestFailed";
  /** 发起这次踢人时捕获的执行令牌（`tokenId`）；条目已换代或不再处于 `kickPending` 时转移不生效。 */
  readonly attemptTokenId: number;
}

/** 本轮终态动作没有结算、解释器即将按退避排一次重试。 */
interface TerminalAttemptUnsettledEvent {
  readonly type: "terminalAttemptUnsettled";
  /** 发起这一轮尝试时捕获的执行令牌（`tokenId`）；条目已换代或不再处于终态时转移不生效。 */
  readonly attemptTokenId: number;
}

/** 入群验证按钮提示消息（首次提示或回复提示）在 Telegram 成功落地后的回执事件。 */
export interface ReminderLandedEvent {
  readonly type: "reminderLanded";
  readonly reminderKind: "original" | "reply";
  readonly messageId: number;
  readonly now: number;
}

/** 驱逐播报的三类：成功处置、缺权限踢出失败、成员状态未确认；各对应 ExpellingState 的一个持久标记。 */
export type ExpelNoticeKind = "success" | "failure" | "unconfirmed";

/** 驱动入群验证状态机（packages/states/verification.ts）转移的输入事件联合。 */
export type VerificationEvent =
  | JoinEvent
  | { readonly type: "left" }
  /**
   * 本群的入群守卫被 `/antiraid disable` 关闭（见 commands/antiRaid.ts）。
   *
   * 与 `left` 的区别：`left` 是单个成员离群、其验证作废；本事件是功能关闭，
   * 每一种状态都立即终止并清理运行态（含已落盘待执行的各终态），不再执行踢人。
   */
  | { readonly type: "guardDisabled" }
  /**
   * 外部处置（如广告检测命中并执行移出/封禁）请求立即关闭该成员在本群的入群守卫会话：
   * 任意状态均收敛回 ABSENT，删除验证提醒与已记录的入群公告，不再执行入群守卫踢人、播报或撤回入群计数。
   */
  | { readonly type: "closeSession" }
  | TrackedMessageEvent
  | ConfirmedThreadCommentEvent
  | VerificationCallbackEvent
  | { readonly type: "adminCheckResolved" }
  | VerifyTimeoutEvent
  | { readonly type: "terminalPersisted" }
  /** 本进程执行预算耗尽或当前执行许可无法确认；保留磁盘快照并延后至进程重启。 */
  | { readonly type: "terminalAttemptBudgetExhausted" }
  | TimeoutInviterVerdictEvent
  | { readonly type: "expelSettled" }
  /** 驱逐播报已发出：expelling 终态置位 notice 对应的标记并发布快照，其余状态不变。 */
  | { readonly type: "expelNoticeSent"; readonly notice: ExpelNoticeKind }
  /** 踢人已确认成功、成功播报未发出：expelling 终态记下 removalConfirmed 并发布快照，其余状态不变。 */
  | { readonly type: "removalConfirmed" }
  | { readonly type: "kickRetry" }
  | KickRequestEvent
  | TerminalAttemptUnsettledEvent
  | { readonly type: "kickSettled"; readonly now: number }
  | ReminderLandedEvent
  | { readonly type: "dedupeExpired" };

/** 状态机只描述意图；antiRaid Worker 按顺序解释这些副作用。 */
export type VerificationEffect =
  | { readonly kind: "deleteMessage"; readonly messageId: number }
  | { readonly kind: "kickMember" }
  | { readonly kind: "sendReminder"; readonly label: string; readonly isBot: boolean }
  | { readonly kind: "sendReplyReminder"; readonly label: string; readonly isBot: boolean; readonly targetMessageId: number }
  | { readonly kind: "sendWelcome"; readonly variant: "verified" | "approved" | "vouchedBot" | "channelComment"; readonly targetLabel: string; readonly fromLabel?: string; readonly anchorMessageId?: number }
  | { readonly kind: "answerCallback"; readonly callbackQueryId: string; readonly reply: "ok" | "invalid" | "notYourButton" | "useSelfButton" | "notApprover" | "approverUnknown" | "staleReminder" | "wrongAnswer" | "challengeRefreshed" }
  | { readonly kind: "deleteReminders"; readonly reminderMessageId?: number; readonly replyReminderMessageId?: number }
  | { readonly kind: "startAdminCheck"; readonly actorId: number }
  | { readonly kind: "logUncancelableKickExemption"; readonly label: string }
  | { readonly kind: "retractJoinCount"; readonly joinedAt: number }
  | { readonly kind: "recheckInviter"; readonly inviterId: number; readonly snapshot: ExpelSnapshot }
  | { readonly kind: "expel"; readonly reason: VerificationExpelReason; readonly snapshot: ExpelSnapshot };

/** 入群验证状态机单步转移的输出：下一状态、待执行副作用及快照/计时器重排标记。 */
export interface VerificationTransition {
  /** undefined = 删除；与输入相同 `tokenId` = 同代 CoW 更新或保持不变；新 `tokenId` = 状态换代。 */
  readonly next: VerificationState | undefined;
  /** 只读：无副作用时是共享的 NO_VERIFICATION_EFFECTS（consts/antiRaid/verification.ts）。 */
  readonly effects: readonly VerificationEffect[];
  /** 同 `tokenId` 的 pending、kickPending 或 expelling 状态字段变化、需要重发持久化快照时置 true。 */
  readonly snapshotChanged?: boolean;
  /** 同 `tokenId` 的 pending 状态 `expiresAt` 变化时通知解释器重建验证 timer。 */
  readonly rescheduleTimer?: boolean;
  /** 删除 Worker 运行态但保留最后一份持久化快照，不发布 tombstone。 */
  readonly retainPersistedSnapshot?: boolean;
  /** 本次转移由新一次物理入群创建了全新验证会话（`joinCreate`）时置 true，供解释器分配新 `sessionId`。 */
  readonly startedNewSession?: boolean;
}
