import {
  CHANNEL_COMMENT_JOIN_EXEMPTION,
  IDENTITY_JOIN_EXEMPTION,
  KICKED_REJOIN_GRACE_MS,
  NO_JOIN_EXEMPTION,
  NO_VERIFICATION_EFFECTS,
  VERIFICATION_TIMEOUT_MS,
} from "../../consts/antiRaid/verification";
import { isRecordedWithin } from "../../libs/clockWindow";
import type {
  JoinEvent,
  JoinExemption,
  PendingState,
  VerificationEffect,
  VerificationExpelState,
  VerificationState,
  VerificationTokenAllocator,
  VerificationTransition,
} from "../../types/states/verification";
import { exemptOf, kickPendingOf, pendingOf, pendingUpdated, remindersOf } from "./shared";

/**
 * 汇总一次入群的全部豁免来源。关联频道评论区的直属评论和楼中楼回复均视为
 * 已参与讨论，不计入刷群统计。
 * @param event 入群事件载荷。
 * @returns 汇总后的入群豁免判定结果。
 */
function resolveJoinExemption(event: JoinEvent): JoinExemption {
  if (event.identityExempt || event.actorSyncExempt) return IDENTITY_JOIN_EXEMPTION;
  if (event.recentComment !== undefined) return CHANNEL_COMMENT_JOIN_EXEMPTION;
  return NO_JOIN_EXEMPTION;
}

/**
 * 判断本次投递是否为秒踢记录之后的真正重新入群：距记录时刻超过 KICKED_REJOIN_GRACE_MS（墙钟回拨按窗口已结束处理），
 * 且不是携带同一条入群公告的重复投递（同号公告恒属同一次物理入群）。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @param event 入群事件载荷。
 * @returns 属于超出双路投递误差的重新入群时返回 true，否则返回 false。
 */
function isKickRejoin(
  state: VerificationState | undefined,
  event: JoinEvent
): boolean {
  if (state?.kind === "kickPending") {
    return !isRecordedWithin(state.requestedAt, event.now, KICKED_REJOIN_GRACE_MS) &&
      (event.announcementMessageId === undefined ||
        state.announcementMessageId !== event.announcementMessageId);
  }
  return state?.kind === "kicked" &&
    !isRecordedWithin(state.kickedAt, event.now, KICKED_REJOIN_GRACE_MS);
}

/**
 * 判定本次入群是否新建验证记录并计入刷群统计；秒踢记录之后的重新入群与无记录同等计入。
 * 调用方先据此决定是否调用 recordJoin，再读取 lockdownActive 并分派转移。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @param event 入群事件载荷。
 * @returns 需要新建验证记录并计入入群速率时返回 true，否则返回 false。
 */
export function joinCreatesNewRecord(
  state: VerificationState | undefined,
  event: JoinEvent
): boolean {
  return (
    state === undefined ||
    state.kind === "checkingInviter" ||
    state.kind === "expelling" ||
    isKickRejoin(state, event)
  ) && !resolveJoinExemption(event).exempt;
}

/** 除处置终态外、可被一次入群直接改写的记录状态（含尚未结算的秒踢）。 */
type JoinableState = Exclude<VerificationState, VerificationExpelState>;

/** joinExempt 的入参。 */
interface JoinExemptParams {
  /** 当前成员的可入群改写状态，未记录时为 undefined。 */
  readonly state: JoinableState | undefined;
  /** 入群事件载荷。 */
  readonly event: JoinEvent;
  /** 豁免是否来自关联频道评论区活动。 */
  readonly viaChannelComment: boolean;
  /** 分配新状态执行令牌的回调函数。 */
  readonly allocateTokenId: VerificationTokenAllocator;
}

/**
 * 处理豁免成立的入群：保留已有豁免占位、已发出请求的秒踢或宽限期内已完成的踢人；对宽限期外
 * 重新入群的已踢占位与尚未发出请求的秒踢新建豁免占位（未开始执行效果的旧秒踢删除旧公告，
 * 不撤回上一轮入群计数）；对同一次入群的未发出秒踢替换为豁免占位并按需撤回已计入的入群计数；
 * 对已开的验证窗口撤销计数并删提醒；豁免成立且来自关联频道评论区活动时另发欢迎消息。
 * @param params 豁免入群处理参数。
 * @returns 豁免后的状态转移结果及相应清理、撤回计数、诊断或欢迎副作用。
 */
function joinExempt({
  state,
  event,
  viaChannelComment,
  allocateTokenId,
}: JoinExemptParams): VerificationTransition {
  if (state?.kind === "exempt") return { next: state, effects: NO_VERIFICATION_EFFECTS };
  if (state?.kind === "kickPending" && state.executionStarted === true) {
    return {
      next: state,
      effects: [{ kind: "logUncancelableKickExemption", label: event.label }],
    };
  }
  const rejoin: boolean = isKickRejoin(state, event);
  if (state?.kind === "kicked" && !rejoin) {
    return {
      next: state,
      effects: [{ kind: "logUncancelableKickExemption", label: event.label }],
    };
  }
  const effects: VerificationEffect[] = [];
  if (state?.kind === "kickPending") {
    if (rejoin) {
      if (!state.effectStarted && state.announcementMessageId !== undefined) {
        effects.push({ kind: "deleteMessage", messageId: state.announcementMessageId });
      }
    } else if (state.countedJoinAt !== undefined) {
      effects.push({ kind: "retractJoinCount", joinedAt: state.countedJoinAt });
    }
  } else if (state?.kind === "pending") {
    effects.push(remindersOf(state));
    effects.push({ kind: "retractJoinCount", joinedAt: state.joinedAt });
  }
  if (viaChannelComment && event.recentComment !== undefined) {
    effects.push({
      kind: "sendWelcome",
      variant: "channelComment",
      targetLabel: event.label,
      anchorMessageId: event.recentComment.messageId,
    });
  }
  return {
    next: exemptOf(allocateTokenId(), event.label, event.isBot),
    effects: effects.length === 0 ? NO_VERIFICATION_EFFECTS : effects,
  };
}

/** joinDuplicateDelivery 的入参。 */
interface JoinDuplicateDeliveryParams {
  /** 当前成员已有的可入群改写状态。 */
  readonly state: JoinableState;
  /** 入群事件载荷。 */
  readonly event: JoinEvent;
  /** 由其他成员邀请入群时的拉人者 ID；自主入群或未知时为 undefined。 */
  readonly inviterId: number | undefined;
  /** 分配新状态执行令牌的回调函数。 */
  readonly allocateTokenId: VerificationTokenAllocator;
}

/**
 * 处理已有记录时到达的补充投递：按 Copy-on-Write 补齐公告与拉人者并保持原 `tokenId`，不重置计时器、不重发提醒。
 * 秒踢记录之后的重新入群（见 isKickRejoin）按新一次入群交给 joinCreate 分配新 `tokenId`，并删除尚未进入
 * 踢人动作的旧记录所持公告。
 * @param params 补充投递处理参数。
 * @returns 补充投递更新后或重新入群重建后的状态转移结果。
 */
function joinDuplicateDelivery({
  state,
  event,
  inviterId,
  allocateTokenId,
}: JoinDuplicateDeliveryParams): VerificationTransition {
  if (isKickRejoin(state, event)) {
    const created: VerificationTransition = joinCreate(event, inviterId, allocateTokenId);
    if (
      state.kind !== "kickPending" ||
      state.effectStarted ||
      state.announcementMessageId === undefined
    ) return created;
    return {
      ...created,
      effects: [{ kind: "deleteMessage", messageId: state.announcementMessageId }, ...created.effects],
    };
  }
  const effects: VerificationEffect[] = [];
  let nextAnnouncementMessageId: number | undefined =
    state.kind === "pending" ? state.announcementMessageId : undefined;
  let nextInvitedBy: number | undefined =
    state.kind === "pending" ? state.invitedBy : undefined;
  let snapshotChanged: boolean = false;
  if (event.announcementMessageId !== undefined) {
    if (
      state.kind === "kickPending" &&
      !state.effectStarted &&
      state.announcementMessageId === undefined
    ) {
      return {
        next: { ...state, announcementMessageId: event.announcementMessageId },
        effects: NO_VERIFICATION_EFFECTS,
        snapshotChanged: true,
      };
    }
    if (
      state.kind === "kicked" ||
      (state.kind === "kickPending" &&
        state.announcementMessageId !== event.announcementMessageId)
    ) {
      effects.push({ kind: "deleteMessage", messageId: event.announcementMessageId });
    } else if (state.kind === "pending" && state.announcementMessageId === undefined) {
      nextAnnouncementMessageId = event.announcementMessageId;
      snapshotChanged = true;
    } else if (
      state.kind === "pending" &&
      state.announcementMessageId !== event.announcementMessageId
    ) {
      effects.push({ kind: "deleteMessage", messageId: event.announcementMessageId });
    }
  }
  if (state.kind === "pending" && inviterId !== undefined) {
    if (state.invitedBy === undefined) {
      nextInvitedBy = inviterId;
      snapshotChanged = true;
    }
    if (!event.adminCacheFresh) {
      effects.push({ kind: "startAdminCheck", actorId: inviterId });
    }
  }
  if (state.kind === "pending" && snapshotChanged) {
    const next: PendingState = {
      ...state,
      announcementMessageId: nextAnnouncementMessageId,
      invitedBy: nextInvitedBy,
    };
    return pendingUpdated(next, effects.length === 0 ? NO_VERIFICATION_EFFECTS : effects);
  }
  return { next: state, effects: effects.length === 0 ? NO_VERIFICATION_EFFECTS : effects };
}

/**
 * 处理新一次物理入群：私密模式期间进入 kickPending，否则开启验证窗口并发送提醒。
 * @param event 入群事件载荷。
 * @param inviterId 由其他成员邀请入群时的拉人者 ID；自主入群或未知时为 undefined。
 * @param allocateTokenId 分配新状态执行令牌的回调函数。
 * @returns 新建的 kickPending 或 pending 状态转移结果。
 */
function joinCreate(
  event: JoinEvent,
  inviterId: number | undefined,
  allocateTokenId: VerificationTokenAllocator
): VerificationTransition {
  const tokenId: number = allocateTokenId();
  if (event.lockdownActive) {
    return {
      next: kickPendingOf({
        tokenId,
        label: event.label,
        isBot: event.isBot,
        requestedAt: event.now,
        countedJoinAt: event.now,
        announcementMessageId: event.announcementMessageId,
      }),
      effects: NO_VERIFICATION_EFFECTS,
      startedNewSession: true,
    };
  }
  const pending: PendingState = pendingOf({
    tokenId,
    label: event.label,
    isBot: event.isBot,
    announcementMessageId: event.announcementMessageId,
    trackedMessageTimes: [],
    invitedBy: inviterId,
    joinedAt: event.now,
    expiresAt: event.now + VERIFICATION_TIMEOUT_MS,
  });
  const effects: VerificationEffect[] = [];
  if (inviterId !== undefined && !event.adminCacheFresh) {
    effects.push({ kind: "startAdminCheck", actorId: inviterId });
  }
  effects.push({ kind: "sendReminder", label: event.label, isBot: event.isBot });
  return { next: pending, effects, startedNewSession: true };
}

/**
 * 处理入群投递、豁免、私密模式秒踢及验证窗口创建。单调 `tokenId` 作为解释器的执行令牌：
 * 同一次入群的补充投递按 Copy-on-Write 返回保持原 `tokenId` 的新状态对象；豁免替换秒踢、
 * 重新入群与替换终态时分配新 `tokenId`，使在途旧副作用在令牌复核时失效。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @param event 入群事件载荷。
 * @param allocateTokenId 分配新状态执行令牌的回调函数。
 * @returns 入群事件处理后的状态转移结果。
 */
export function handleJoin(
  state: VerificationState | undefined,
  event: JoinEvent,
  allocateTokenId: VerificationTokenAllocator
): VerificationTransition {
  if (state?.kind === "checkingInviter" || state?.kind === "expelling") {
    const replaced: VerificationTransition = handleJoin(undefined, event, allocateTokenId);
    return {
      ...replaced,
      effects: [remindersOf(state.snapshot), ...replaced.effects],
    };
  }
  const { exempt, viaChannelComment }: JoinExemption = resolveJoinExemption(event);
  const inviterId: number | undefined =
    event.actorId !== undefined && event.actorId !== event.memberId
      ? event.actorId
      : undefined;
  if (exempt) {
    return joinExempt({ state, event, viaChannelComment, allocateTokenId });
  }
  if (state !== undefined) {
    return joinDuplicateDelivery({ state, event, inviterId, allocateTokenId });
  }
  return joinCreate(event, inviterId, allocateTokenId);
}

/**
 * 处理成员离群：pending 状态清除记录并删除带按钮的验证提醒；checkingInviter / expelling
 * 终态保留至处置结算事件到达（见 verificationRuntime.ts 的 dispatchVerification）；
 * 其余状态清除记录。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @returns 离群事件处理后的状态转移结果。
 */
export function handleLeft(
  state: VerificationState | undefined
): VerificationTransition {
  if (state?.kind === "pending") {
    return { next: undefined, effects: [remindersOf(state)] };
  }
  if (state?.kind === "checkingInviter" || state?.kind === "expelling") {
    return { next: state, effects: NO_VERIFICATION_EFFECTS };
  }
  return { next: undefined, effects: NO_VERIFICATION_EFFECTS };
}
