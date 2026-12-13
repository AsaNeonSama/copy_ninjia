import { describe, expect, test } from "bun:test";
import { transitionVerification } from "../../packages/states/verification";
import { checkingInviterOf, expellingOf, snapshotOf } from "../../packages/states/verification/shared";
import type {
  ApproveCallbackEvent,
  SelfAnswerCallbackEvent,
  VerificationEffect,
  VerificationEvent,
  VerificationState,
  VerificationTransition,
} from "../../packages/types/states/verification";
import {
  VERIFICATION_REMINDER_UNDELIVERED_MAX_MS,
  VERIFICATION_TIMEOUT_MS,
} from "../../packages/consts/antiRaid/verification";
import { verificationSnapshot } from "../../packages/workers/antiRaid/verificationSnapshot";
import {
  decodeVerificationDay,
  storedVerificationSnapshot,
} from "../../packages/workers/diskIO/verificationCodec";
import {
  createTokenAllocator,
  effectKinds,
  joinEvent,
  kickedState,
  kickPendingState,
  pendingState,
} from "../helpers/verificationStateFixtures";

function step(
  state: VerificationState | undefined,
  event: VerificationEvent,
  startTokenId: number = 10
): VerificationTransition {
  return transitionVerification(state, event, createTokenAllocator(startTokenId));
}

describe("私密模式踢人结算", () => {
  test("KICK_PENDING 只有收到精确落盘回执后才按删公告、踢人的顺序执行", () => {
    const state = kickPendingState({ announcementMessageId: 7 });
    const started = step(state, { type: "terminalPersisted" });
    expect(started).toEqual({
      next: { ...state, effectStarted: true },
      effects: [
        { kind: "deleteMessage", messageId: 7 },
        { kind: "kickMember" },
      ],
    });
    expect(started.next?.tokenId).toBe(state.tokenId);
    expect(state.effectStarted).toBeFalse();
    expect(step(started.next, { type: "terminalPersisted" }).effects).toEqual([]);
  });

  test("只有当前 KICK_PENDING 才转为 KICKED 并从结算时刻开始去重", () => {
    const state = kickPendingState();
    const settled = step(state, { type: "kickSettled", now: 5_000 }, 2);
    expect(settled.next).toEqual({
      kind: "kicked",
      tokenId: 2,
      label: "杂鱼A",
      isBot: false,
      kickedAt: 5_000,
    });
    expect(settled.effects).toEqual([]);

    const replacement = pendingState();
    expect(
      step(replacement, { type: "kickSettled", now: 6_000 }).next
    ).toBe(replacement);
  });

  test("kickRetry 只为尚未执行的 KICK_PENDING 重新产生踢人效果", () => {
    const state = kickPendingState();
    const retried = step(state, { type: "kickRetry" });
    expect(retried).toEqual({
      next: { ...state, effectStarted: true },
      effects: [{ kind: "kickMember" }],
    });
    expect(retried.next?.tokenId).toBe(state.tokenId);
    expect(state.effectStarted).toBeFalse();

    // 上一轮踢人效果还在执行（效果门已开）时，重复的 kickRetry 不再产生第二次效果。
    expect(step(retried.next, { type: "kickRetry" })).toEqual({
      next: retried.next,
      effects: [],
    });

    const executing = { ...state, effectStarted: false, executionStarted: true };
    expect(step(executing, { type: "kickRetry" })).toEqual({
      next: executing,
      effects: [],
    });
    expect(
      step(pendingState(), { type: "kickRetry" }).effects
    ).toEqual([]);
  });

  test("踢人请求发出后豁免无法撤销；请求失败后豁免又能替换 token，本轮尝试仍占着效果门", () => {
    const initial = kickPendingState({ requestedAt: 12_345, countedJoinAt: 12_345 });
    const persisted = step(initial, { type: "terminalPersisted" }).next;
    if (persisted?.kind !== "kickPending") throw new Error("Expected kickPending");

    const sent = step(persisted, { type: "kickRequestSent", attemptTokenId: initial.tokenId });
    expect(sent).toEqual({
      next: { ...persisted, executionStarted: true },
      effects: [],
    });
    expect(sent.next?.tokenId).toBe(initial.tokenId);
    expect(step(sent.next, joinEvent({ identityExempt: true, now: 12_345 }))).toEqual({
      next: sent.next,
      effects: [{ kind: "logUncancelableKickExemption", label: "杂鱼A" }],
    });

    const failed = step(sent.next, { type: "kickRequestFailed", attemptTokenId: initial.tokenId });
    expect(failed).toEqual({
      next: { ...persisted, executionStarted: false },
      effects: [],
    });
    expect(failed.next?.tokenId).toBe(initial.tokenId);
    if (failed.next?.kind !== "kickPending") throw new Error("Expected kickPending");
    expect(failed.next.executionStarted).toBeFalse();
    expect(failed.next.effectStarted).toBeTrue();
    expect(step(failed.next, { type: "kickRetry" }).effects).toEqual([]);
    expect(step(failed.next, joinEvent({ identityExempt: true, now: 12_345 }), 20)).toEqual({
      next: { kind: "exempt", tokenId: 20, label: "杂鱼A", isBot: false },
      effects: [{ kind: "retractJoinCount", joinedAt: 12_345 }],
    });
  });

  test("terminalAttemptUnsettled 复位执行门，到点的重试事件能重新发出动作", () => {
    const kickPending = kickPendingState();
    const persistedKick = step(kickPending, { type: "terminalPersisted" }).next!;
    const sentKick = step(persistedKick, { type: "kickRequestSent", attemptTokenId: kickPending.tokenId }).next!;
    const unsettledKick = step(sentKick, { type: "terminalAttemptUnsettled", attemptTokenId: kickPending.tokenId });
    expect(unsettledKick).toEqual({
      next: { ...kickPending, effectStarted: false, executionStarted: false },
      effects: [],
    });
    expect(unsettledKick.next?.tokenId).toBe(kickPending.tokenId);
    expect(step(unsettledKick.next, { type: "kickRetry" }).effects).toEqual([{ kind: "kickMember" }]);

    const checking = checkingInviterOf(1, 7, snapshotOf(pendingState()));
    const startedChecking = step(checking, { type: "terminalPersisted" });
    expect(startedChecking.effects)
      .toEqual([{ kind: "recheckInviter", inviterId: 7, snapshot: checking.snapshot }]);
    expect(step(startedChecking.next, { type: "terminalPersisted" }).effects).toEqual([]);
    const resetChecking = step(startedChecking.next, {
      type: "terminalAttemptUnsettled",
      attemptTokenId: checking.tokenId,
    }).next!;
    if (resetChecking.kind !== "checkingInviter") throw new Error("Expected checkingInviter");
    expect(resetChecking.executionStarted).toBeFalse();
    expect(step(resetChecking, { type: "terminalPersisted" }).effects)
      .toEqual([{ kind: "recheckInviter", inviterId: 7, snapshot: checking.snapshot }]);

    // flood 终态退回未执行后，权威评论区确认重新可以撤回它。
    const flood = expellingOf({ tokenId: 1, reason: "flood", snapshot: snapshotOf(pendingState()) });
    const startedFlood = step(flood, { type: "terminalPersisted" }).next!;
    const comment = {
      type: "confirmedThreadComment",
      messageId: 46,
      allowFloodTerminalExemption: true,
    } as const;
    expect(step(startedFlood, comment).next).toBe(startedFlood);
    const resetFlood = step(startedFlood, {
      type: "terminalAttemptUnsettled",
      attemptTokenId: flood.tokenId,
    }).next!;
    expect(step(resetFlood, comment).next?.kind).toBe("exempt");
  });

  test("执行门事件只作用于发起尝试的那个 tokenId，已换代的 token 不改当前记录", () => {
    const stale = kickPendingState({ tokenId: 1 });
    const current = kickPendingState({ tokenId: 2, effectStarted: true, executionStarted: true });
    for (const type of ["kickRequestSent", "kickRequestFailed", "terminalAttemptUnsettled"] as const) {
      expect(step(current, { type, attemptTokenId: stale.tokenId }))
        .toEqual({ next: current, effects: [] });
      expect(step(undefined, { type, attemptTokenId: stale.tokenId }))
        .toEqual({ next: undefined, effects: [] });
    }
    expect(current.effectStarted).toBeTrue();
    expect(current.executionStarted).toBeTrue();

    const terminal = {
      ...expellingOf({ tokenId: 3, reason: "timeout", snapshot: snapshotOf(pendingState()) }),
      executionStarted: true,
    };
    const unchanged = step(terminal, {
      type: "terminalAttemptUnsettled",
      attemptTokenId: 4,
    });
    expect(unchanged.next).toBe(terminal);
    expect(terminal.executionStarted).toBeTrue();
  });
});

describe("callback", () => {
  const REMINDER_ID: number = 30;
  const REPLY_REMINDER_ID: number = 31;
  type SelfOverrides = Partial<Pick<SelfAnswerCallbackEvent, "isSelf" | "fromCanApprove" | "messageId" | "answerVerdict">>;
  type ApproveOverrides = Partial<Pick<ApproveCallbackEvent, "isSelf" | "fromCanApprove">>;
  /** 本人作答按钮事件；缺省为本人在原始提醒上答对。 */
  const selfAnswer = (overrides: SelfOverrides = {}): SelfAnswerCallbackEvent => ({
    type: "callback",
    callbackQueryId: "q1",
    isSelf: true,
    fromCanApprove: false,
    fromLabel: "点击者",
    messageId: REMINDER_ID,
    action: "self",
    answerVerdict: "correct",
    ...overrides,
  });
  /** 「通过」按钮事件；缺省为管理员代点。 */
  const approve = (overrides: ApproveOverrides = {}): ApproveCallbackEvent => ({
    type: "callback",
    callbackQueryId: "q1",
    isSelf: false,
    fromCanApprove: true,
    fromLabel: "点击者",
    action: "approve",
    ...overrides,
  });
  const answer = (
    reply: Extract<VerificationEffect, { kind: "answerCallback" }>["reply"]
  ) => [{ kind: "answerCallback" as const, callbackQueryId: "q1", reply }];

  test("本人在原始提醒上答对 → 通过：清记录 + 应答 + 删提醒 + 欢迎", () => {
    const state = pendingState({ reminderMessageId: REMINDER_ID, welcomeAnchorMessageId: 40 });
    const { next, effects } = step(state, selfAnswer());
    expect(next).toBeUndefined();
    expect(effects).toEqual([
      { kind: "answerCallback", callbackQueryId: "q1", reply: "ok" },
      { kind: "deleteReminders", reminderMessageId: REMINDER_ID, replyReminderMessageId: undefined },
      { kind: "sendWelcome", variant: "verified", targetLabel: "杂鱼A", fromLabel: "点击者", anchorMessageId: 40 },
    ]);
  });

  test("本人在回复式提醒上答对同样通过", () => {
    const state = pendingState({
      replyReminderMessageId: REPLY_REMINDER_ID,
      welcomeAnchorMessageId: 40,
    });
    const { next, effects } = step(state, selfAnswer({ messageId: REPLY_REMINDER_ID }));
    expect(next).toBeUndefined();
    expect(effectKinds(effects)).toEqual(["answerCallback", "deleteReminders", "sendWelcome"]);
  });

  test("别人点作答按钮 → 驳回，状态不动；管理员与答错结论也不例外", () => {
    const state = pendingState({ reminderMessageId: REMINDER_ID });
    for (const fromCanApprove of [false, true]) {
      for (const answerVerdict of ["correct", "wrong", "missing"] as const) {
        const { next, effects } = step(state, selfAnswer({ isSelf: false, fromCanApprove, answerVerdict }));
        expect(next).toBe(state);
        expect(effects).toEqual(answer("notYourButton"));
      }
    }
    expect(state.reminderMessageId).toBe(REMINDER_ID);
  });

  test("本人在不是当前登记提醒的消息上作答 → 只提示过期，答错也不踢", () => {
    const state = pendingState({ reminderMessageId: REMINDER_ID });
    for (const messageId of [99, undefined]) {
      for (const answerVerdict of ["correct", "wrong", "missing"] as const) {
        const { next, effects, snapshotChanged } = step(state, selfAnswer({ messageId, answerVerdict }));
        expect(next).toBe(state);
        expect(effects).toEqual(answer("staleReminder"));
        expect(snapshotChanged).toBeUndefined();
      }
    }
  });

  test("本人答错 → 转入 wrongAnswer 终态并应答，落盘回执后按该原因踢出", () => {
    const state = pendingState({ reminderMessageId: REMINDER_ID, announcementMessageId: 7, joinedAt: 5, expiresAt: 9 });
    const { next, effects } = step(state, selfAnswer({ answerVerdict: "wrong" }), 2);
    expect(next).toEqual(expellingOf({ tokenId: 2, reason: "wrongAnswer", snapshot: snapshotOf(state) }));
    expect(effects).toEqual(answer("wrongAnswer"));
    if (next?.kind !== "expelling") throw new Error("Expected expelling state");
    expect(step(next, { type: "terminalPersisted" }).effects).toEqual([
      { kind: "expel", reason: "wrongAnswer", snapshot: next.snapshot },
    ]);
  });

  test("Worker 没有缓存题目 → 删除现有提醒、清空登记并补发原始提醒（不改写输入状态）", () => {
    const state = pendingState({ reminderMessageId: REMINDER_ID });
    const result = step(state, selfAnswer({ answerVerdict: "missing" }));
    expect(result.next).not.toBe(state);
    expect(result.next?.tokenId).toBe(state.tokenId);
    expect(result.next).toEqual({
      ...state,
      reminderMessageId: undefined,
      replyReminderMessageId: undefined,
    });
    expect(result.effects).toEqual([
      { kind: "answerCallback", callbackQueryId: "q1", reply: "challengeRefreshed" },
      { kind: "deleteReminders", reminderMessageId: REMINDER_ID, replyReminderMessageId: undefined },
      { kind: "sendReminder", label: "杂鱼A", isBot: false },
    ]);
    expect(state.reminderMessageId).toBe(REMINDER_ID);
    expect(result.snapshotChanged).toBeTrue();
    expect(result.rescheduleTimer).toBeUndefined();
  });

  test("已是回复式提醒时没有缓存题目 → 补发回复式提醒到原锚点", () => {
    const state = pendingState({
      replyReminderMessageId: REPLY_REMINDER_ID,
      welcomeAnchorMessageId: 40,
    });
    const result = step(state, selfAnswer({ messageId: REPLY_REMINDER_ID, answerVerdict: "missing" }));
    expect(result.next?.tokenId).toBe(state.tokenId);
    expect(result.next).toEqual({
      ...state,
      reminderMessageId: undefined,
      replyReminderMessageId: undefined,
    });
    expect(result.effects).toEqual([
      { kind: "answerCallback", callbackQueryId: "q1", reply: "challengeRefreshed" },
      { kind: "deleteReminders", reminderMessageId: undefined, replyReminderMessageId: REPLY_REMINDER_ID },
      { kind: "sendReplyReminder", label: "杂鱼A", isBot: false, targetMessageId: 40 },
    ]);
    expect(state.replyReminderMessageId).toBe(REPLY_REMINDER_ID);
    expect(state.welcomeAnchorMessageId).toBe(40);
  });

  test("收到未声明的 answerVerdict 时显式抛错拒绝", () => {
    const state = pendingState({ reminderMessageId: REMINDER_ID });
    expect(() =>
      step(
        state,
        selfAnswer({ answerVerdict: "bogus" as unknown as "correct" })
      )
    ).toThrow("Unsupported verification answer verdict: bogus");
  });

  test("管理员点「通过」→ 以作保通过；真人与机器人各有欢迎语", () => {
    const human = pendingState({ reminderMessageId: REMINDER_ID, welcomeAnchorMessageId: 40 });
    const approvedHuman = step(human, approve());
    expect(approvedHuman.next).toBeUndefined();
    expect(approvedHuman.effects).toEqual([
      { kind: "answerCallback", callbackQueryId: "q1", reply: "ok" },
      { kind: "deleteReminders", reminderMessageId: REMINDER_ID, replyReminderMessageId: undefined },
      { kind: "sendWelcome", variant: "approved", targetLabel: "杂鱼A", fromLabel: "点击者", anchorMessageId: 40 },
    ]);

    const bot = pendingState({ isBot: true });
    const approvedBot = step(bot, approve());
    expect(approvedBot.next).toBeUndefined();
    expect(approvedBot.effects[2]).toMatchObject({ kind: "sendWelcome", variant: "vouchedBot" });
  });

  test("非管理员点「通过」→ 驳回，机器人目标也一样", () => {
    for (const state of [pendingState(), pendingState({ isBot: true })]) {
      const { next, effects } = step(state, approve({ fromCanApprove: false }));
      expect(next).toBe(state);
      expect(effects).toEqual(answer("notApprover"));
    }
  });

  test("本人点「通过」→ 提示改点作答按钮，即使本人有管理员身份", () => {
    const state = pendingState();
    for (const fromCanApprove of [false, true]) {
      const { next, effects } = step(state, approve({ isSelf: true, fromCanApprove }));
      expect(next).toBe(state);
      expect(effects).toEqual(answer("useSelfButton"));
    }
  });

  test("管理员身份没查出来 → 只应答稍后再试，记录不动", () => {
    const state = pendingState();
    const { next, effects } = step(state, approve({ fromCanApprove: undefined }));
    expect(next).toBe(state);
    expect(effects).toEqual(answer("approverUnknown"));
  });

  test("记录已不在（已通过/已踢/已豁免）→ 两类按钮都只应答失效", () => {
    for (const state of [undefined, { kind: "exempt", tokenId: 1, label: "杂鱼A", isBot: false } as VerificationState]) {
      for (const event of [selfAnswer(), approve()]) {
        const { next, effects } = step(state, event);
        expect(next).toBe(state);
        expect(effects).toEqual(answer("invalid"));
      }
    }
  });
});

describe("超时与拉人者终核", () => {
  test("提醒从未成功落地时不踢人，延长完整窗口并重发原始提醒（同 tokenId CoW）", () => {
    const state = pendingState({ expiresAt: 1_000 });
    const result = step(state, { type: "verifyTimeout", now: 2_000 });

    expect(result.next).not.toBe(state);
    expect(result.next?.tokenId).toBe(state.tokenId);
    expect(result.next).toEqual({ ...state, expiresAt: 2_000 + VERIFICATION_TIMEOUT_MS });
    expect(state.expiresAt).toBe(1_000);
    expect(result.effects).toEqual([{ kind: "sendReminder", label: "杂鱼A", isBot: false }]);
    expect(result.snapshotChanged).toBeTrue();
    expect(result.rescheduleTimer).toBeTrue();
  });

  test("已请求回复式提醒但未落地时，续窗后仍只补发回复式提醒", () => {
    const state = pendingState({
      welcomeAnchorMessageId: 88,
    });
    const result = step(state, { type: "verifyTimeout", now: 2_000 });

    expect(result.next?.tokenId).toBe(state.tokenId);
    expect(result.effects).toEqual([{ kind: "sendReplyReminder", label: "杂鱼A", isBot: false, targetMessageId: 88 }]);
    expect(result.next?.kind === "pending" ? result.next.expiresAt : undefined).toBe(2_000 + VERIFICATION_TIMEOUT_MS);
  });

  test("机器人成员已请求回复式提醒但未落地时，续窗后补发的回复式提醒携带 isBot: true", () => {
    const state = pendingState({
      isBot: true,
      welcomeAnchorMessageId: 89,
    });
    const result = step(state, { type: "verifyTimeout", now: 2_000 });

    expect(result.next?.tokenId).toBe(state.tokenId);
    expect(result.effects).toEqual([{ kind: "sendReplyReminder", label: "杂鱼A", isBot: true, targetMessageId: 89 }]);
    expect(result.next?.kind === "pending" ? result.next.expiresAt : undefined).toBe(2_000 + VERIFICATION_TIMEOUT_MS);
  });

  test("提醒一直发不出去时续期有尽头，超过总时长按普通超时结算", () => {
    const state = pendingState({ joinedAt: 1_000 });
    const boundary: number = 1_000 + VERIFICATION_REMINDER_UNDELIVERED_MAX_MS;
    const late: number = boundary + 1;

    const { next, effects } = step(state, { type: "verifyTimeout", now: late });
    expect(next).toMatchObject({ kind: "expelling", reason: "timeout" });
    expect(next?.tokenId).not.toBe(state.tokenId);
    expect(effects).toEqual([]);

    // 恰好落在总时长边界及以内时照常续期（同 tokenId）。
    const atBoundary = pendingState({ joinedAt: 1_000 });
    expect(step(atBoundary, { type: "verifyTimeout", now: boundary }).next?.tokenId).toBe(atBoundary.tokenId);

    const fresh = pendingState({ joinedAt: 1_000 });
    expect(step(fresh, { type: "verifyTimeout", now: boundary - 1 }).next?.tokenId).toBe(fresh.tokenId);
  });

  test("超时且非被拉入群 → 先持久化 expelling，再收尾踢人；成功播报落盘后收到 terminalPersisted 直接清除", () => {
    const state = pendingState({ reminderMessageId: 2 });
    const { next, effects } = step(state, { type: "verifyTimeout", now: 120_000 });
    expect(next).toMatchObject({ kind: "expelling", reason: "timeout", snapshot: { reminderMessageId: 2 } });
    expect(effects).toEqual([]);
    const persisted = step(next, { type: "terminalPersisted" });
    expect(effectKinds(persisted.effects)).toEqual(["expel"]);
    expect(persisted.next?.tokenId).toBe(next?.tokenId);
    expect(step(persisted.next, { type: "terminalPersisted" }).effects).toEqual([]);
    const firstNotice = step(persisted.next, { type: "expelNoticeSent", notice: "success" });
    expect(firstNotice.snapshotChanged).toBeTrue();
    const noticeSent = firstNotice.next;
    expect(noticeSent).toMatchObject({ kind: "expelling", tokenId: next?.tokenId, executionStarted: true, successNoticeSent: true });
    expect(step(noticeSent, { type: "expelNoticeSent", notice: "success" })).toEqual({
      next: noticeSent,
      effects: [],
    });
    expect(step(noticeSent, { type: "terminalPersisted" })).toEqual({
      next: undefined,
      effects: [],
    });
  });

  test("expelNoticeSent 对三类播报标志均保持幂等：重复投递不再置 snapshotChanged", () => {
    const snapshot = {
      label: "杂鱼A",
      isBot: false,
      announcementMessageId: undefined,
      reminderMessageId: undefined,
      replyReminderMessageId: undefined,
      joinedAt: 0,
      expiresAt: 120_000,
    };
    for (const notice of ["success", "failure", "unconfirmed"] as const) {
      const state = expellingOf({ tokenId: 1, reason: "timeout", snapshot });
      const first = step(state, { type: "expelNoticeSent", notice });
      expect(first.next).not.toBe(state);
      expect(first.next?.tokenId).toBe(state.tokenId);
      expect(first.effects).toEqual([]);
      expect(first.snapshotChanged).toBeTrue();

      const second = step(first.next, { type: "expelNoticeSent", notice });
      expect(second.next).toBe(first.next);
      expect(second.effects).toEqual([]);
      expect(second.snapshotChanged).toBeUndefined();
    }
  });

  test("超时且被拉入群 → 先持久化 checkingInviter，再做终核", () => {
    const state = pendingState({ invitedBy: 999, reminderMessageId: 30 });
    const { next, effects } = step(state, { type: "verifyTimeout", now: 120_000 });
    expect(next).toMatchObject({ kind: "checkingInviter", inviterId: 999 });
    expect(effects).toEqual([]);
    const started = step(next, { type: "terminalPersisted" });
    expect(started.effects[0]).toMatchObject({ kind: "recheckInviter", inviterId: 999 });
    expect(step(started.next, { type: "terminalPersisted" }).effects).toEqual([]);
  });

  test("终核：拉人者确是管理员 → 补豁免占位，只删提醒不踢人，且按精确时刻撤销此前记的那次刷群计数", () => {
    const snapshot = { label: "杂鱼A", isBot: false, announcementMessageId: undefined, reminderMessageId: 30, replyReminderMessageId: undefined, joinedAt: 54_321, expiresAt: 120_000 };
    const checking: VerificationState = checkingInviterOf(1, 999, snapshot);
    const { next, effects } = step(checking, { type: "timeoutInviterVerdict", inviterIsAdmin: true });
    expect(next?.kind).toBe("exempt");
    expect(next?.tokenId).not.toBe(checking.tokenId);
    expect(effects).toEqual([
      { kind: "deleteReminders", reminderMessageId: 30, replyReminderMessageId: undefined },
      { kind: "retractJoinCount", joinedAt: 54_321 },
    ]);
  });

  test("终核：等待期间已有新记录 → 不覆盖它", () => {
    const fresh = pendingState({ label: "重新进群的同一人" });
    const { next } = step(fresh, { type: "timeoutInviterVerdict", inviterIsAdmin: true });
    expect(next).toBe(fresh);
  });

  test("终核：拉人者不是管理员 → 先持久化 expelling，再收尾踢人", () => {
    const snapshot = { label: "杂鱼A", isBot: false, announcementMessageId: undefined, reminderMessageId: undefined, replyReminderMessageId: undefined, joinedAt: 0, expiresAt: 120_000 };
    const checking: VerificationState = checkingInviterOf(1, 999, snapshot);
    const { next, effects } = step(checking, { type: "timeoutInviterVerdict", inviterIsAdmin: false });
    expect(next).toMatchObject({ kind: "expelling", reason: "timeout", snapshot });
    expect(next?.tokenId).not.toBe(checking.tokenId);
    expect(effects).toEqual([]);
  });

  test("终核：拉人者不是管理员，但等待期间已有新记录 → 不踢、不覆盖它", () => {
    const fresh = pendingState({ label: "重新进群的同一人" });
    const { next, effects } = step(fresh, { type: "timeoutInviterVerdict", inviterIsAdmin: false });
    expect(next).toBe(fresh);
    expect(effectKinds(effects)).not.toContain("expel");
    expect(effects).toEqual([]);
  });
});

describe("异步核查通过 / 离群 / 提醒回填 / 去重到期", () => {
  test("adminCheckResolved → 转 EXEMPT + 删提醒 + 按精确时刻撤销此前记的那次刷群计数", () => {
    const state = pendingState({ reminderMessageId: 30, joinedAt: 99_999 });
    const { next, effects } = step(state, { type: "adminCheckResolved" });
    expect(next?.kind).toBe("exempt");
    expect(next?.tokenId).not.toBe(state.tokenId);
    expect(effects).toEqual([
      { kind: "deleteReminders", reminderMessageId: 30, replyReminderMessageId: undefined },
      { kind: "retractJoinCount", joinedAt: 99_999 },
    ]);
  });

  test("待验证中途离群 → 删记录 + 只删提醒（公告/发言不动）", () => {
    const state = pendingState({ reminderMessageId: 30 });
    const { next, effects } = step(state, { type: "left" });
    expect(next).toBeUndefined();
    expect(effects).toEqual([{ kind: "deleteReminders", reminderMessageId: 30, replyReminderMessageId: undefined }]);
  });

  test("占位记录离群 → 删记录，无可删提醒", () => {
    const { next, effects } = step(kickedState(), { type: "left" });
    expect(next).toBeUndefined();
    expect(effects).toEqual([]);
  });

  test("原始提醒落地回填", () => {
    const state = pendingState();
    const result = step(state, { type: "reminderLanded", reminderKind: "original", messageId: 30, now: 1_000 });
    expect(result.next?.tokenId).toBe(state.tokenId);
    expect(result.next).toEqual({
      ...state,
      reminderMessageId: 30,
      expiresAt: 1_000 + VERIFICATION_TIMEOUT_MS,
    });
    expect(state.reminderMessageId).toBeUndefined();
    expect(result.snapshotChanged).toBeTrue();
    expect(result.rescheduleTimer).toBeTrue();
  });

  test("原始提醒落地时已被取代 → 落地即自删", () => {
    const state = pendingState({ welcomeAnchorMessageId: 40 });
    const { next, effects } = step(state, { type: "reminderLanded", reminderKind: "original", messageId: 30, now: 1_000 });
    expect(next).toBe(state);
    expect(effects).toEqual([{ kind: "deleteMessage", messageId: 30 }]);
    expect(state.reminderMessageId).toBeUndefined();
  });

  test("回复式提醒落地回填不受取代标记影响", () => {
    const state = pendingState({ welcomeAnchorMessageId: 40 });
    const result = step(state, { type: "reminderLanded", reminderKind: "reply", messageId: 31, now: 1_000 });
    expect(result.next?.tokenId).toBe(state.tokenId);
    expect(result.next?.kind === "pending" ? result.next.replyReminderMessageId : undefined).toBe(31);
    expect(state.replyReminderMessageId).toBeUndefined();
    expect(result.snapshotChanged).toBeTrue();
    expect(result.rescheduleTimer).toBeTrue();
  });

  test("original/reply 提醒只回填各自显式 id，不创建混合消息列表", () => {
    for (const reminderKind of ["original", "reply"] as const) {
      const state = pendingState();

      const { next } = step(state, {
        type: "reminderLanded",
        reminderKind,
        messageId: 9_999,
        now: 1_000,
      });

      expect(next?.kind).toBe("pending");
      if (next?.kind !== "pending") throw new Error("Expected pending");
      expect("messageIds" in next).toBeFalse();
      expect(
        reminderKind === "original"
          ? next.reminderMessageId
          : next.replyReminderMessageId
      ).toBe(9_999);
    }
  });

  test("guardDisabled：PENDING 停止触发，并清理已经失效的验证按钮", () => {
    // 主动关闭后按钮不再有有效 owner，由这条状态机路径删除；入群公告和成员自己的消息不在 effect 里，关闭功能不清理群成员内容。
    const state = pendingState({ reminderMessageId: 11, replyReminderMessageId: 12 });

    const { next, effects } = step(state, { type: "guardDisabled" });

    expect(next).toBeUndefined();
    expect(effects).toEqual([{
      kind: "deleteReminders",
      reminderMessageId: 11,
      replyReminderMessageId: 12,
    }]);
  });

  test("guardDisabled：两段处置终态一并作废，不再踢人", () => {
    // 处置终态是「已经决定要踢、正等落盘回执」：开关关掉之后不踢人，返回 undefined 让解释器发 tombstone，重启也不复活。
    const snapshot = {
      label: "杂鱼A",
      isBot: false,
      announcementMessageId: undefined,
      reminderMessageId: 21,
      replyReminderMessageId: 22,
      joinedAt: 0,
      expiresAt: 120_000,
    };

    for (const state of [
      checkingInviterOf(1, 7, snapshot),
      expellingOf({ tokenId: 2, reason: "timeout", snapshot }),
    ]) {
      const { next, effects } = step(state, { type: "guardDisabled" });

      expect(next).toBeUndefined();
      expect(effects).toEqual([{
        kind: "deleteReminders",
        reminderMessageId: 21,
        replyReminderMessageId: 22,
      }]);
    }
  });

  test("回归：新入群取代终态记录时，先删掉旧记录留下的验证提醒", () => {
    // 旧记录被替换后，它的 expel 收尾因 tokenId 复核不过而整段跳过；替换发生时由这条转移路径直接发出 deleteReminders。
    const snapshot = {
      label: "杂鱼A",
      isBot: false,
      announcementMessageId: undefined,
      reminderMessageId: 21,
      replyReminderMessageId: 22,
      joinedAt: 0,
      expiresAt: 120_000,
    };

    for (const state of [
      checkingInviterOf(1, 7, snapshot),
      expellingOf({ tokenId: 2, reason: "timeout", snapshot }),
    ]) {
      const { next, effects } = step(state, joinEvent({ now: 500_000 }));

      expect(next?.kind).toBe("pending");
      expect(next?.tokenId).not.toBe(state.tokenId);
      expect(effects[0]).toEqual({
        kind: "deleteReminders",
        reminderMessageId: 21,
        replyReminderMessageId: 22,
      });
    }
  });

  test("guardDisabled：内存态与 ABSENT 都直接清空，不产生副作用", () => {
    for (const state of [
      undefined,
      { kind: "exempt", tokenId: 1, label: "杂鱼A", isBot: false } as const,
      kickedState(),
      kickPendingState(),
    ]) {
      const { next, effects } = step(state, { type: "guardDisabled" });

      expect(next).toBeUndefined();
      expect(effects).toEqual([]);
    }
  });

  test("去重窗口到期 → 占位清除；PENDING 不受影响", () => {
    expect(step({ kind: "exempt", tokenId: 1, label: "杂鱼A", isBot: false }, { type: "dedupeExpired" }).next).toBeUndefined();
    const state = pendingState();
    expect(step(state, { type: "dedupeExpired" }).next).toBe(state);
  });

  test("墙钟回拨超过验证时长时按窗口已结束处理，且 expiresAt 不低于 joinedAt 并通过落盘解码校验", () => {
    const joinedAt: number = 1_000_000;
    const rolledBackNow: number = joinedAt - VERIFICATION_TIMEOUT_MS - 5_000;

    // 1. 提醒未送达的 verifyTimeout：回拨按窗口已结束处理，直接离开 pending 而非写出 expiresAt < joinedAt。
    const undelivered = pendingState({
      joinedAt,
      expiresAt: joinedAt + VERIFICATION_TIMEOUT_MS,
      reminderMessageId: undefined,
      replyReminderMessageId: undefined,
    });
    const timedOut = step(undelivered, {
      type: "verifyTimeout",
      now: rolledBackNow,
    });
    expect(timedOut.next?.kind).toBe("expelling");
    if (timedOut.next?.kind === "expelling") {
      expect(timedOut.next.snapshot.expiresAt).toBeGreaterThanOrEqual(joinedAt);
      const encoded = {
        ...verificationSnapshot({
          chatId: -1001,
          userId: 42,
          state: timedOut.next,
          revision: 1,
        }),
        generation: 1,
      };
      const decoded = decodeVerificationDay(
        "rollback-verify-timeout",
        JSON.stringify({ "-1001:42": storedVerificationSnapshot(encoded) })
      );
      expect(decoded.get("-1001:42")).toEqual(encoded);
    }

    // 2. reminderLanded：回拨时 expiresAt 仍钳位到 >= joinedAt，解码不抛错。
    const waitingLanded = pendingState({
      joinedAt,
      expiresAt: joinedAt + VERIFICATION_TIMEOUT_MS,
      reminderMessageId: undefined,
      replyReminderMessageId: undefined,
    });
    const landed = step(waitingLanded, {
      type: "reminderLanded",
      reminderKind: "original",
      messageId: 77,
      now: rolledBackNow,
    });
    expect(landed.next?.kind).toBe("pending");
    if (landed.next?.kind === "pending") {
      expect(landed.next.expiresAt).toBeGreaterThanOrEqual(joinedAt);
      const encoded = {
        ...verificationSnapshot({
          chatId: -1001,
          userId: 42,
          state: landed.next,
          revision: 2,
        }),
        generation: 1,
      };
      const decoded = decodeVerificationDay(
        "rollback-reminder-landed",
        JSON.stringify({ "-1001:42": storedVerificationSnapshot(encoded) })
      );
      expect(decoded.get("-1001:42")).toEqual(encoded);
    }
  });
});
