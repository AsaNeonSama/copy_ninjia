/**
 * 入群验证状态机的「状态 × 事件」矩阵：每个状态 kind（expelling 按 reason 拆三行）
 * 对每个事件类型的 next 归类（基于 `tokenId` 同代/换代）与效果种类，并验证每次转移不原地改写输入状态。
 */

import { describe, expect, test } from "bun:test";
import { cartesianProduct } from "../../packages/libs/cartesianProduct";
import { joinCreatesNewRecord, transitionVerification } from "../../packages/states/verification";
import { checkingInviterOf, exemptOf, expellingOf, kickedOf, kickPendingOf } from "../../packages/states/verification/shared";
import { createTokenAllocator } from "../helpers/verificationStateFixtures";
import type {
  ExpelSnapshot,
  JoinEvent,
  VerificationEffect,
  VerificationEvent,
  VerificationState,
  VerificationTransition,
} from "../../packages/types/states/verification";
import { KICKED_REJOIN_GRACE_MS, VERIFICATION_TIMEOUT_MS } from "../../packages/consts/antiRaid/verification";

type VerificationRowLabel =
  | "absent"
  | "pending"
  | "exempt"
  | "kickPending"
  | "kicked"
  | "checkingInviter"
  | "expelling:timeout"
  | "expelling:flood"
  | "expelling:wrongAnswer";
/** 转移后的 next：删除记录、保持同 `tokenId`（含无变化与 CoW 更新），或换代新令牌的 kind。 */
type VerificationNextLabel = "absent" | "same" | VerificationState["kind"];
type VerificationCell = readonly [VerificationNextLabel, readonly VerificationEffect["kind"][]];

const INITIAL_TOKEN_ID: number = 1;
const STALE_TOKEN_ID: number = 9_999;
const JOINED_AT: number = 1_000;
/** 距入群 1 秒：在双路投递误差窗口内，也远未到提醒未送达的续期上限。 */
const NOW: number = 2_000;
const LABEL: string = "杂鱼A";

const SNAPSHOT: ExpelSnapshot = {
  label: LABEL,
  isBot: false,
  announcementMessageId: 10,
  reminderMessageId: 11,
  replyReminderMessageId: undefined,
  joinedAt: JOINED_AT,
  expiresAt: JOINED_AT + VERIFICATION_TIMEOUT_MS,
};

/** 每格现造一份状态（统一起始 tokenId）；pending 已有可见提醒，kickPending 尚未执行。 */
const VERIFICATION_ROWS: Readonly<Record<VerificationRowLabel, () => VerificationState | undefined>> = {
  absent: (): VerificationState | undefined => undefined,
  pending: (): VerificationState => ({
    kind: "pending",
    tokenId: INITIAL_TOKEN_ID,
    label: LABEL,
    isBot: false,
    announcementMessageId: 10,
    trackedMessageTimes: [],
    invitedBy: undefined,
    reminderMessageId: 11,
    replyReminderMessageId: undefined,
    welcomeAnchorMessageId: undefined,
    joinedAt: JOINED_AT,
    expiresAt: JOINED_AT + VERIFICATION_TIMEOUT_MS,
  }),
  exempt: (): VerificationState => ({ kind: "exempt", tokenId: INITIAL_TOKEN_ID, label: LABEL, isBot: false }),
  kickPending: (): VerificationState => ({
    kind: "kickPending",
    tokenId: INITIAL_TOKEN_ID,
    label: LABEL,
    isBot: false,
    requestedAt: JOINED_AT,
    countedJoinAt: JOINED_AT,
    announcementMessageId: 10,
    effectStarted: false,
    executionStarted: false,
  }),
  kicked: (): VerificationState => ({ kind: "kicked", tokenId: INITIAL_TOKEN_ID, label: LABEL, isBot: false, kickedAt: JOINED_AT }),
  checkingInviter: (): VerificationState => checkingInviterOf(INITIAL_TOKEN_ID, 7, SNAPSHOT),
  "expelling:timeout": (): VerificationState => expellingOf({ tokenId: INITIAL_TOKEN_ID, reason: "timeout", snapshot: SNAPSHOT }),
  "expelling:flood": (): VerificationState => expellingOf({ tokenId: INITIAL_TOKEN_ID, reason: "flood", snapshot: SNAPSHOT }),
  "expelling:wrongAnswer": (): VerificationState => expellingOf({ tokenId: INITIAL_TOKEN_ID, reason: "wrongAnswer", snapshot: SNAPSHOT }),
};

/** 每个事件类型一列；参数取最常见的形态（自主入群、本人在当前提醒上答对、非管理员拉人者）。 */
const VERIFICATION_COLUMNS: Readonly<Record<VerificationEvent["type"], () => VerificationEvent>> = {
  join: (): VerificationEvent => ({
    type: "join",
    memberId: 100,
    label: LABEL,
    isBot: false,
    identityExempt: false,
    actorSyncExempt: false,
    adminCacheFresh: true,
    lockdownActive: false,
    now: NOW,
  }),
  left: (): VerificationEvent => ({ type: "left" }),
  guardDisabled: (): VerificationEvent => ({ type: "guardDisabled" }),
  closeSession: (): VerificationEvent => ({ type: "closeSession" }),
  trackedMessage: (): VerificationEvent => ({
    type: "trackedMessage",
    messageId: 20,
    inCommentThread: false,
    now: NOW,
  }),
  confirmedThreadComment: (): VerificationEvent => ({
    type: "confirmedThreadComment",
    messageId: 21,
    allowFloodTerminalExemption: true,
  }),
  callback: (): VerificationEvent => ({
    type: "callback",
    callbackQueryId: "callback-1",
    isSelf: true,
    fromCanApprove: false,
    fromLabel: LABEL,
    messageId: 11,
    action: "self",
    answerVerdict: "correct",
  }),
  adminCheckResolved: (): VerificationEvent => ({ type: "adminCheckResolved" }),
  verifyTimeout: (): VerificationEvent => ({ type: "verifyTimeout", now: NOW }),
  terminalPersisted: (): VerificationEvent => ({ type: "terminalPersisted" }),
  terminalAttemptBudgetExhausted: (): VerificationEvent => ({ type: "terminalAttemptBudgetExhausted" }),
  timeoutInviterVerdict: (): VerificationEvent => ({ type: "timeoutInviterVerdict", inviterIsAdmin: false }),
  expelSettled: (): VerificationEvent => ({ type: "expelSettled" }),
  expelNoticeSent: (): VerificationEvent => ({ type: "expelNoticeSent", notice: "success" }),
  removalConfirmed: (): VerificationEvent => ({ type: "removalConfirmed" }),
  kickRetry: (): VerificationEvent => ({ type: "kickRetry" }),
  // 三个执行门事件带不匹配的 attemptTokenId，代表已换代的令牌：每一行都原样返回。
  kickRequestSent: (): VerificationEvent => ({ type: "kickRequestSent", attemptTokenId: STALE_TOKEN_ID }),
  kickRequestFailed: (): VerificationEvent => ({ type: "kickRequestFailed", attemptTokenId: STALE_TOKEN_ID }),
  terminalAttemptUnsettled: (): VerificationEvent => ({
    type: "terminalAttemptUnsettled",
    attemptTokenId: STALE_TOKEN_ID,
  }),
  kickSettled: (): VerificationEvent => ({ type: "kickSettled", now: NOW }),
  reminderLanded: (): VerificationEvent => ({
    type: "reminderLanded",
    reminderKind: "reply",
    messageId: 22,
    now: NOW,
  }),
  dedupeExpired: (): VerificationEvent => ({ type: "dedupeExpired" }),
};

const SAME: VerificationCell = ["same", []];
const GONE: VerificationCell = ["absent", []];
/** 本轮入群被新一次物理入群替换：先删旧记录的提醒，再按 ABSENT 重新开验证。 */
const REPLACED_BY_JOIN: VerificationCell = ["pending", ["deleteReminders", "sendReminder"]];

/** 除列出的格子外，其余事件一律按 `fallback` 处理。 */
function verificationRow(
  cells: Partial<Record<VerificationEvent["type"], VerificationCell>>,
  fallback: VerificationCell = SAME
): Record<VerificationEvent["type"], VerificationCell> {
  const row: Partial<Record<VerificationEvent["type"], VerificationCell>> = {};
  for (const column of Object.keys(VERIFICATION_COLUMNS) as VerificationEvent["type"][]) {
    row[column] = cells[column] ?? fallback;
  }
  return row as Record<VerificationEvent["type"], VerificationCell>;
}

const VERIFICATION_MATRIX: Readonly<Record<
  VerificationRowLabel,
  Readonly<Record<VerificationEvent["type"], VerificationCell>>
>> = {
  absent: verificationRow({
    join: ["pending", ["sendReminder"]],
    callback: ["absent", ["answerCallback"]],
    reminderLanded: ["absent", ["deleteMessage"]],
  }, GONE),
  pending: verificationRow({
    left: ["absent", ["deleteReminders"]],
    guardDisabled: ["absent", ["deleteReminders"]],
    closeSession: ["absent", ["deleteReminders", "deleteMessage"]],
    trackedMessage: ["same", ["sendReplyReminder", "deleteMessage"]],
    confirmedThreadComment: ["exempt", ["deleteReminders", "retractJoinCount", "sendWelcome"]],
    callback: ["absent", ["answerCallback", "deleteReminders", "sendWelcome"]],
    adminCheckResolved: ["exempt", ["deleteReminders", "retractJoinCount"]],
    verifyTimeout: ["expelling", []],
  }),
  exempt: verificationRow({
    left: GONE,
    guardDisabled: GONE,
    closeSession: GONE,
    callback: ["same", ["answerCallback"]],
    reminderLanded: ["same", ["deleteMessage"]],
    dedupeExpired: GONE,
  }),
  kickPending: verificationRow({
    left: GONE,
    guardDisabled: GONE,
    closeSession: ["absent", ["deleteMessage"]],
    confirmedThreadComment: ["exempt", ["retractJoinCount", "sendWelcome"]],
    callback: ["same", ["answerCallback"]],
    terminalPersisted: ["same", ["deleteMessage", "kickMember"]],
    terminalAttemptBudgetExhausted: GONE,
    kickRetry: ["same", ["kickMember"]],
    kickSettled: ["kicked", []],
    reminderLanded: ["same", ["deleteMessage"]],
  }),
  kicked: verificationRow({
    left: GONE,
    guardDisabled: GONE,
    closeSession: GONE,
    callback: ["same", ["answerCallback"]],
    reminderLanded: ["same", ["deleteMessage"]],
    dedupeExpired: GONE,
  }),
  checkingInviter: verificationRow({
    join: REPLACED_BY_JOIN,
    guardDisabled: ["absent", ["deleteReminders"]],
    closeSession: ["absent", ["deleteReminders", "deleteMessage"]],
    callback: ["same", ["answerCallback"]],
    terminalPersisted: ["same", ["recheckInviter"]],
    terminalAttemptBudgetExhausted: GONE,
    timeoutInviterVerdict: ["expelling", []],
    reminderLanded: ["same", ["deleteMessage"]],
  }),
  "expelling:timeout": verificationRow({
    join: REPLACED_BY_JOIN,
    guardDisabled: ["absent", ["deleteReminders"]],
    closeSession: ["absent", ["deleteReminders", "deleteMessage"]],
    callback: ["same", ["answerCallback"]],
    terminalPersisted: ["same", ["expel"]],
    terminalAttemptBudgetExhausted: GONE,
    expelSettled: GONE,
    reminderLanded: ["same", ["deleteMessage"]],
  }),
  "expelling:flood": verificationRow({
    join: REPLACED_BY_JOIN,
    guardDisabled: ["absent", ["deleteReminders"]],
    closeSession: ["absent", ["deleteReminders", "deleteMessage"]],
    confirmedThreadComment: ["exempt", ["deleteReminders", "retractJoinCount", "sendWelcome"]],
    callback: ["same", ["answerCallback"]],
    terminalPersisted: ["same", ["expel"]],
    terminalAttemptBudgetExhausted: GONE,
    expelSettled: GONE,
    reminderLanded: ["same", ["deleteMessage"]],
  }),
  "expelling:wrongAnswer": verificationRow({
    join: REPLACED_BY_JOIN,
    guardDisabled: ["absent", ["deleteReminders"]],
    closeSession: ["absent", ["deleteReminders", "deleteMessage"]],
    callback: ["same", ["answerCallback"]],
    terminalPersisted: ["same", ["expel"]],
    terminalAttemptBudgetExhausted: GONE,
    expelSettled: GONE,
    reminderLanded: ["same", ["deleteMessage"]],
  }),
};

function verificationNextLabel(
  before: VerificationState | undefined,
  next: VerificationState | undefined
): VerificationNextLabel {
  if (next === undefined) return "absent";
  if (before !== undefined && next.tokenId === before.tokenId) return "same";
  return next.kind;
}

describe("入群验证状态 × 事件矩阵", () => {
  for (const row of Object.keys(VERIFICATION_ROWS) as VerificationRowLabel[]) {
    test(`${row} 行：每个事件的 next 归类与效果种类`, () => {
      const actual: Partial<Record<VerificationEvent["type"], VerificationCell>> = {};
      for (const column of Object.keys(VERIFICATION_COLUMNS) as VerificationEvent["type"][]) {
        const before: VerificationState | undefined = VERIFICATION_ROWS[row]();
        const beforeSnapshot: VerificationState | undefined = structuredClone(before);
        const transition: VerificationTransition =
          transitionVerification(before, VERIFICATION_COLUMNS[column](), createTokenAllocator(INITIAL_TOKEN_ID + 1));
        expect(before).toEqual(beforeSnapshot);
        actual[column] = [
          verificationNextLabel(before, transition.next),
          transition.effects.map(
            (effect: VerificationEffect): VerificationEffect["kind"] => effect.kind
          ),
        ];
      }
      expect(actual).toEqual(VERIFICATION_MATRIX[row]);
    });
  }

  test("执行预算耗尽：只有三个终态被卸载并保留最后一份持久化快照，其余状态原样返回", () => {
    const retained: VerificationRowLabel[] = [];
    const allocateTokenId = createTokenAllocator(INITIAL_TOKEN_ID + 1);
    for (const row of Object.keys(VERIFICATION_ROWS) as VerificationRowLabel[]) {
      const before: VerificationState | undefined = VERIFICATION_ROWS[row]();
      const transition: VerificationTransition =
        transitionVerification(before, { type: "terminalAttemptBudgetExhausted" }, allocateTokenId);
      if (transition.retainPersistedSnapshot === true) {
        expect(transition.next).toBeUndefined();
        retained.push(row);
      } else {
        expect(transition.next).toBe(before);
      }
      expect(transition.effects).toEqual([]);
    }
    expect(retained).toEqual([
      "kickPending",
      "checkingInviter",
      "expelling:timeout",
      "expelling:flood",
      "expelling:wrongAnswer",
    ]);
  });

  test("处置完成只让 expelling 退出，并且不带 tombstone 豁免标记", () => {
    const allocateTokenId = createTokenAllocator(INITIAL_TOKEN_ID + 1);
    for (const row of ["expelling:timeout", "expelling:flood", "expelling:wrongAnswer"] as const) {
      const transition: VerificationTransition =
        transitionVerification(VERIFICATION_ROWS[row](), { type: "expelSettled" }, allocateTokenId);
      expect(transition).toEqual({ next: undefined, effects: [] });
    }
    const inviterCheck: VerificationState | undefined = VERIFICATION_ROWS.checkingInviter();
    expect(transitionVerification(inviterCheck, { type: "expelSettled" }, allocateTokenId))
      .toEqual({ next: inviterCheck, effects: [] });
  });

  test("joinCreatesNewRecord 与 handleJoin 在 5184 种入群参数组合下对拍一致", () => {
    const combinations = cartesianProduct({
      makeState: [
        VERIFICATION_ROWS.absent,
        VERIFICATION_ROWS.pending,
        (): VerificationState => exemptOf(INITIAL_TOKEN_ID, LABEL, false),
        VERIFICATION_ROWS.kickPending,
        (): VerificationState => ({
          ...kickPendingOf({
            tokenId: INITIAL_TOKEN_ID,
            label: LABEL,
            isBot: false,
            requestedAt: JOINED_AT,
            countedJoinAt: JOINED_AT,
            announcementMessageId: 10,
          }),
          effectStarted: true,
          executionStarted: true,
        }),
        (): VerificationState => kickedOf({ tokenId: INITIAL_TOKEN_ID, label: LABEL, isBot: false, kickedAt: JOINED_AT }),
        VERIFICATION_ROWS.checkingInviter,
        VERIFICATION_ROWS["expelling:timeout"],
        VERIFICATION_ROWS["expelling:flood"],
      ],
      identityExempt: [false, true],
      actorSyncExempt: [false, true],
      comment: [false, true],
      lockdownActive: [false, true],
      dt: [500, KICKED_REJOIN_GRACE_MS + 1],
      announcementMessageId: [undefined, 10, 99],
      actorId: [undefined, 100, 7],
      adminCacheFresh: [false, true],
    });
    expect(combinations).toHaveLength(5_184);
    for (const item of combinations) {
      const state: VerificationState | undefined = item.makeState();
      const event: JoinEvent = {
        type: "join",
        memberId: 100,
        label: LABEL,
        isBot: false,
        announcementMessageId: item.announcementMessageId,
        actorId: item.actorId,
        identityExempt: item.identityExempt,
        actorSyncExempt: item.actorSyncExempt,
        adminCacheFresh: item.adminCacheFresh,
        lockdownActive: item.lockdownActive,
        recentComment: item.comment ? { messageId: 3 } : undefined,
        now: JOINED_AT + item.dt,
      };
      const creates: boolean = joinCreatesNewRecord(state, event);
      const transition: VerificationTransition = transitionVerification(
        state,
        event,
        createTokenAllocator(INITIAL_TOKEN_ID + 1)
      );
      const createdNew: boolean =
        (transition.next?.kind === "pending" || transition.next?.kind === "kickPending") &&
        transition.next.tokenId !== state?.tokenId;
      expect(creates).toBe(createdNew);
    }
  });

  test("墙钟回拨时秒踢宽限窗口按已结束处理；同号入群公告仍去重", () => {
    const baseJoinEvent = {
      type: "join" as const,
      memberId: 100,
      label: LABEL,
      isBot: false,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: false,
      recentComment: undefined,
      now: 9_000,
    };

    const kickPending = kickPendingOf({
      tokenId: INITIAL_TOKEN_ID,
      label: LABEL,
      isBot: false,
      requestedAt: 10_000,
      countedJoinAt: 10_000,
      announcementMessageId: 10,
    });
    expect(joinCreatesNewRecord(kickPending, { ...baseJoinEvent, announcementMessageId: 99 })).toBeTrue();
    expect(joinCreatesNewRecord(kickPending, { ...baseJoinEvent, announcementMessageId: undefined })).toBeTrue();
    expect(joinCreatesNewRecord(kickPending, { ...baseJoinEvent, announcementMessageId: 10 })).toBeFalse();

    const kicked: VerificationState = kickedOf({ tokenId: INITIAL_TOKEN_ID, label: LABEL, isBot: false, kickedAt: 10_000 });
    expect(joinCreatesNewRecord(kicked, { ...baseJoinEvent, announcementMessageId: 99 })).toBeTrue();
  });

  test("豁免入群在 kicked 与 kickPending 各子状态、宽限窗与公告组合下的矩阵转移", () => {
    type KickRow = "kicked" | "kickPending:fresh" | "kickPending:effectStarted" | "kickPending:executionStarted";
    type Timing = "withinGrace" | "afterGrace" | "rollback";
    type ExemptionSource = "identity" | "actorSync" | "channelComment";

    const makeKickState: Readonly<Record<KickRow, () => VerificationState>> = {
      kicked: (): VerificationState => kickedOf({ tokenId: INITIAL_TOKEN_ID, label: LABEL, isBot: false, kickedAt: JOINED_AT }),
      "kickPending:fresh": (): VerificationState => kickPendingOf({
        tokenId: INITIAL_TOKEN_ID,
        label: LABEL,
        isBot: false,
        requestedAt: JOINED_AT,
        countedJoinAt: JOINED_AT,
        announcementMessageId: 10,
      }),
      "kickPending:effectStarted": (): VerificationState => ({
        ...kickPendingOf({
          tokenId: INITIAL_TOKEN_ID,
          label: LABEL,
          isBot: false,
          requestedAt: JOINED_AT,
          countedJoinAt: JOINED_AT,
          announcementMessageId: 10,
        }),
        effectStarted: true,
      }),
      "kickPending:executionStarted": (): VerificationState => ({
        ...kickPendingOf({
          tokenId: INITIAL_TOKEN_ID,
          label: LABEL,
          isBot: false,
          requestedAt: JOINED_AT,
          countedJoinAt: JOINED_AT,
          announcementMessageId: 10,
        }),
        effectStarted: true,
        executionStarted: true,
      }),
    };

    const timingNow: Readonly<Record<Timing, number>> = {
      withinGrace: JOINED_AT + KICKED_REJOIN_GRACE_MS,
      afterGrace: JOINED_AT + KICKED_REJOIN_GRACE_MS + 1,
      rollback: JOINED_AT - 1,
    };

    const combinations = cartesianProduct({
      row: [
        "kicked",
        "kickPending:fresh",
        "kickPending:effectStarted",
        "kickPending:executionStarted",
      ] as readonly KickRow[],
      timing: ["withinGrace", "afterGrace", "rollback"] as readonly Timing[],
      announcementMessageId: [undefined, 10, 99] as readonly (number | undefined)[],
      source: ["identity", "actorSync", "channelComment"] as readonly ExemptionSource[],
    });
    expect(combinations).toHaveLength(108);

    for (const item of combinations) {
      const before: VerificationState = makeKickState[item.row]();
      const event: JoinEvent = {
        type: "join",
        memberId: 100,
        label: LABEL,
        isBot: false,
        announcementMessageId: item.announcementMessageId,
        actorId: item.source === "actorSync" ? 7 : undefined,
        identityExempt: item.source === "identity",
        actorSyncExempt: item.source === "actorSync",
        adminCacheFresh: true,
        lockdownActive: true,
        recentComment: item.source === "channelComment" ? { messageId: 55 } : undefined,
        now: timingNow[item.timing],
      };

      expect(joinCreatesNewRecord(before, event)).toBeFalse();
      const transition: VerificationTransition = transitionVerification(
        before,
        event,
        createTokenAllocator(INITIAL_TOKEN_ID + 1)
      );
      const actual: VerificationCell = [
        verificationNextLabel(before, transition.next),
        transition.effects.map((effect: VerificationEffect): VerificationEffect["kind"] => effect.kind),
      ];

      let expected: VerificationCell;
      if (item.row === "kickPending:executionStarted") {
        expected = ["same", ["logUncancelableKickExemption"]];
      } else if (item.row === "kicked") {
        if (item.timing === "withinGrace") {
          expected = ["same", ["logUncancelableKickExemption"]];
        } else {
          expected = ["exempt", item.source === "channelComment" ? ["sendWelcome"] : []];
        }
      } else {
        const isRejoin: boolean = item.timing !== "withinGrace" && item.announcementMessageId !== 10;
        const effects: VerificationEffect["kind"][] = [];
        if (isRejoin) {
          if (item.row === "kickPending:fresh") effects.push("deleteMessage");
        } else {
          effects.push("retractJoinCount");
        }
        if (item.source === "channelComment") effects.push("sendWelcome");
        expected = ["exempt", effects];
      }

      expect(actual).toEqual(expected);
    }
  });
});
