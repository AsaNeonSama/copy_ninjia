import { NO_VERIFICATION_EFFECTS } from "../../consts/antiRaid/verification";
import type {
  ExpelNoticeKind,
  ExpellingState,
  KickRequestEvent,
  PendingState,
  TimeoutInviterVerdictEvent,
  VerificationEffect,
  VerificationState,
  VerificationTokenAllocator,
  VerificationTransition,
} from "../../types/states/verification";
import {
  isTerminalVerificationPhase,
  isTerminalVerificationState,
} from "../verificationPhase";
import { exemptOf, expellingOf, kickedOf, remindersOf } from "./shared";

/**
 * 处理拉人者终核结果，管理员豁免，否则切换到可重放处置终态。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @param event 拉人者管理员资格核查结论事件。
 * @param allocateTokenId 分配新状态执行令牌的回调函数。
 * @returns 豁免转入 exempt 或转入 expelling 终态的转移结果。
 */
export function handleTimeoutInviterVerdict(
  state: VerificationState | undefined,
  event: TimeoutInviterVerdictEvent,
  allocateTokenId: VerificationTokenAllocator
): VerificationTransition {
  if (state?.kind !== "checkingInviter") return { next: state, effects: NO_VERIFICATION_EFFECTS };
  if (!event.inviterIsAdmin) {
    return {
      next: expellingOf({
        tokenId: allocateTokenId(),
        reason: "timeout",
        snapshot: state.snapshot,
      }),
      effects: NO_VERIFICATION_EFFECTS,
    };
  }
  const effects: VerificationEffect[] = [
    remindersOf(state.snapshot),
    { kind: "retractJoinCount", joinedAt: state.snapshot.joinedAt },
  ];
  return {
    next: exemptOf(allocateTokenId(), state.snapshot.label, state.snapshot.isBot),
    effects,
  };
}

/**
 * 落盘回执到达后打开终态本地执行门；成功播报已发出的 expelling 直接收尾清除，重复回执保持幂等。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @returns 附带踢人、复核拉人者、驱逐副作用或收尾清除的状态转移结果。
 */
export function handleTerminalPersisted(
  state: VerificationState | undefined
): VerificationTransition {
  if (state?.kind === "kickPending") {
    if (state.effectStarted === true) return { next: state, effects: NO_VERIFICATION_EFFECTS };
    const effects: VerificationEffect[] = [];
    if (state.announcementMessageId !== undefined) {
      effects.push({ kind: "deleteMessage", messageId: state.announcementMessageId });
    }
    effects.push({ kind: "kickMember" });
    return { next: { ...state, effectStarted: true }, effects };
  }
  if (state?.kind === "checkingInviter") {
    if (state.executionStarted === true) return { next: state, effects: NO_VERIFICATION_EFFECTS };
    return {
      next: { ...state, executionStarted: true },
      effects: [{
        kind: "recheckInviter",
        inviterId: state.inviterId,
        snapshot: state.snapshot,
      }],
    };
  }
  if (state?.kind === "expelling") {
    if (state.successNoticeSent === true) return { next: undefined, effects: NO_VERIFICATION_EFFECTS };
    if (state.executionStarted === true) return { next: state, effects: NO_VERIFICATION_EFFECTS };
    return {
      next: { ...state, executionStarted: true },
      effects: [{
        kind: "expel",
        reason: state.reason,
        snapshot: state.snapshot,
      }],
    };
  }
  return { next: state, effects: NO_VERIFICATION_EFFECTS };
}

/**
 * 本进程执行预算耗尽或当前执行许可无法确认时卸载终态，保留最后一份磁盘快照。
 *
 * 该转移不表示处置成功：解释器据 retainPersistedSnapshot 跳过 tombstone，下一次
 * 完整进程启动仍从持久化记录恢复。非终态收到迟到事件时保持原状态。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @returns 终态时卸载内存状态并携带 retainPersistedSnapshot 的转移结果。
 */
export function handleTerminalAttemptBudgetExhausted(
  state: VerificationState | undefined
): VerificationTransition {
  if (!isTerminalVerificationPhase(state?.kind)) {
    return { next: state, effects: NO_VERIFICATION_EFFECTS };
  }
  return {
    next: undefined,
    effects: NO_VERIFICATION_EFFECTS,
    retainPersistedSnapshot: true,
  };
}

/**
 * 处置成功后只允许当前 expelling 终态退出。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @returns expelling 终态下收敛为 undefined 的转移结果。
 */
export function handleExpelSettled(
  state: VerificationState | undefined
): VerificationTransition {
  if (state?.kind === "expelling") return { next: undefined, effects: NO_VERIFICATION_EFFECTS };
  return { next: state, effects: NO_VERIFICATION_EFFECTS };
}

/**
 * 驱逐播报发出后置位对应标记；只作用于当前 expelling 终态，目标标记首次置位时返回同 `tokenId` 新对象并重发快照，已置位时保持幂等。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @param notice 已发出的驱逐播报种类（success / failure / unconfirmed）。
 * @returns 首次更新播报标志时携带 snapshotChanged 的转移结果。
 */
export function handleExpelNoticeSent(
  state: VerificationState | undefined,
  notice: ExpelNoticeKind
): VerificationTransition {
  if (state?.kind !== "expelling") return { next: state, effects: NO_VERIFICATION_EFFECTS };
  let next: ExpellingState;
  if (notice === "success") {
    if (state.successNoticeSent === true) return { next: state, effects: NO_VERIFICATION_EFFECTS };
    next = { ...state, successNoticeSent: true };
  } else if (notice === "failure") {
    if (state.failureNoticeSent === true) return { next: state, effects: NO_VERIFICATION_EFFECTS };
    next = { ...state, failureNoticeSent: true };
  } else {
    if (state.unconfirmedNoticeSent === true) return { next: state, effects: NO_VERIFICATION_EFFECTS };
    next = { ...state, unconfirmedNoticeSent: true };
  }
  return { next, effects: NO_VERIFICATION_EFFECTS, snapshotChanged: true };
}

/**
 * 成员移出已确认但成功播报尚未发出时置位 `removalConfirmed`。
 * 仅作用于当前 `expelling` 终态；已置位时不重复触发快照写入。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @returns 首次确认移出时携带 snapshotChanged 的转移结果。
 */
export function handleRemovalConfirmed(
  state: VerificationState | undefined
): VerificationTransition {
  if (state?.kind !== "expelling" || state.removalConfirmed === true) {
    return { next: state, effects: NO_VERIFICATION_EFFECTS };
  }
  return {
    next: { ...state, removalConfirmed: true },
    effects: NO_VERIFICATION_EFFECTS,
    snapshotChanged: true,
  };
}

/**
 * 私密模式踢人失败后的重试只对尚未执行的原令牌生效。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @returns 满足重试条件时附带 kickMember 副作用的转移结果。
 */
export function handleKickRetry(
  state: VerificationState | undefined
): VerificationTransition {
  if (
    state?.kind !== "kickPending" ||
    state.executionStarted === true ||
    state.effectStarted === true
  ) {
    return { next: state, effects: NO_VERIFICATION_EFFECTS };
  }
  return {
    next: { ...state, effectStarted: true },
    effects: [{ kind: "kickMember" }],
  };
}

/**
 * 更新私密模式踢人请求的本地执行门（仅当 `state.kind === "kickPending"` 且 `state.tokenId === event.attemptTokenId` 时生效）：
 * - `kickRequestSent`：请求即将发出，置位 `executionStarted`，后续到达的豁免不再撤销本次踢人（见 `./join.ts` 的 `joinExempt`）；
 * - `kickRequestFailed`：请求失败且尚未结算，复位 `executionStarted` 以允许权威豁免替换状态令牌，`effectStarted` 保持置位。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @param event 踢人请求发出或失败事件载荷。
 * @returns 更新 executionStarted 后的状态转移结果。
 */
export function handleKickRequest(
  state: VerificationState | undefined,
  event: KickRequestEvent
): VerificationTransition {
  if (state?.kind !== "kickPending" || state.tokenId !== event.attemptTokenId) {
    return { next: state, effects: NO_VERIFICATION_EFFECTS };
  }
  const executionStarted: boolean = event.type === "kickRequestSent";
  if (state.executionStarted === executionStarted) {
    return { next: state, effects: NO_VERIFICATION_EFFECTS };
  }
  return {
    next: { ...state, executionStarted },
    effects: NO_VERIFICATION_EFFECTS,
  };
}

/**
 * 本轮终态动作未结算且即将排期退避重试时，复位 Worker 本地执行门（`effectStarted` / `executionStarted`），
 * 使后续 `kickRetry` 或 `terminalPersisted` 可再次派发动作，并允许权威豁免替换状态令牌。
 * 仅对发起本轮尝试的同一终态 `tokenId` 生效；本地执行门不进入持久化快照。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @param attemptTokenId 发起本轮终态尝试时的状态执行令牌编号。
 * @returns 复位本地执行门后的状态转移结果。
 */
export function handleTerminalAttemptUnsettled(
  state: VerificationState | undefined,
  attemptTokenId: number
): VerificationTransition {
  if (!isTerminalVerificationState(state) || state.tokenId !== attemptTokenId) {
    return { next: state, effects: NO_VERIFICATION_EFFECTS };
  }
  if (state.kind === "kickPending") {
    if (!state.effectStarted && !state.executionStarted) {
      return { next: state, effects: NO_VERIFICATION_EFFECTS };
    }
    return {
      next: { ...state, effectStarted: false, executionStarted: false },
      effects: NO_VERIFICATION_EFFECTS,
    };
  }
  if (!state.executionStarted) {
    return { next: state, effects: NO_VERIFICATION_EFFECTS };
  }
  return {
    next: { ...state, executionStarted: false },
    effects: NO_VERIFICATION_EFFECTS,
  };
}

/**
 * 私密模式踢人请求结算后进入双路投递去重窗口。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @param now 踢人结算完成的时间戳（毫秒）。
 * @param allocateTokenId 分配新状态执行令牌的回调函数。
 * @returns 从 kickPending 切换至 kicked 去重占位的状态转移结果。
 */
export function handleKickSettled(
  state: VerificationState | undefined,
  now: number,
  allocateTokenId: VerificationTokenAllocator
): VerificationTransition {
  if (state?.kind !== "kickPending") return { next: state, effects: NO_VERIFICATION_EFFECTS };
  return {
    next: kickedOf({
      tokenId: allocateTokenId(),
      label: state.label,
      isBot: state.isBot,
      kickedAt: now,
    }),
    effects: NO_VERIFICATION_EFFECTS,
  };
}

/**
 * 只清除短期去重占位，不影响真实验证或可恢复终态。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @returns exempt 或 kicked 状态下清除为 undefined 的状态转移结果。
 */
export function handleDedupeExpired(
  state: VerificationState | undefined
): VerificationTransition {
  if (state?.kind === "exempt" || state?.kind === "kicked") {
    return { next: undefined, effects: NO_VERIFICATION_EFFECTS };
  }
  return { next: state, effects: NO_VERIFICATION_EFFECTS };
}

/**
 * `/antiraid disable` 关闭入群守卫时，将单个成员的验证记录收敛回 ABSENT，
 * 并对 pending、checkingInviter、expelling 发出删除验证提醒的副作用。
 * 解释器随后为已落盘记录发布 tombstone（见 verificationRuntime.ts 的 dispatchVerification）。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @returns 收敛至 undefined 的状态转移结果及清理验证提醒副作用。
 */
export function handleGuardDisabled(
  state: VerificationState | undefined
): VerificationTransition {
  if (state?.kind === "pending") {
    return { next: undefined, effects: [remindersOf(state)] };
  }
  if (state?.kind === "checkingInviter" || state?.kind === "expelling") {
    return { next: undefined, effects: [remindersOf(state.snapshot)] };
  }
  return { next: undefined, effects: NO_VERIFICATION_EFFECTS };
}

/**
 * 组装外部关闭会话时待清理的验证提醒与入群公告删除副作用。
 * @param source 持有提醒与入群公告消息 ID 的待验证状态或终态快照。
 * @returns 待执行的清理副作用列表。
 */
function closeSessionEffects(
  source: Pick<PendingState, "reminderMessageId" | "replyReminderMessageId" | "announcementMessageId">
): VerificationEffect[] {
  const effects: VerificationEffect[] = [remindersOf(source)];
  if (source.announcementMessageId !== undefined) {
    effects.push({ kind: "deleteMessage", messageId: source.announcementMessageId });
  }
  return effects;
}

/**
 * 外部处置（如广告检测命中并移出/封禁）请求关闭单个成员在本群的入群守卫会话：
 * 任意状态均收敛回 ABSENT，并清理验证提醒与已记录的入群公告消息，不再执行踢人、播报或撤回入群计数。
 * 解释器随后为已落盘记录发布 tombstone（见 verificationRuntime.ts 的 dispatchVerification）。
 * @param state 当前成员的验证状态，未记录时为 undefined。
 * @returns 收敛至 undefined 的状态转移结果及清理验证提醒与入群公告的副作用。
 */
export function handleCloseSession(
  state: VerificationState | undefined
): VerificationTransition {
  if (state?.kind === "pending") {
    return { next: undefined, effects: closeSessionEffects(state) };
  }
  if (state?.kind === "checkingInviter" || state?.kind === "expelling") {
    return { next: undefined, effects: closeSessionEffects(state.snapshot) };
  }
  if (state?.kind === "kickPending" && state.announcementMessageId !== undefined) {
    return {
      next: undefined,
      effects: [{ kind: "deleteMessage", messageId: state.announcementMessageId }],
    };
  }
  return { next: undefined, effects: NO_VERIFICATION_EFFECTS };
}
