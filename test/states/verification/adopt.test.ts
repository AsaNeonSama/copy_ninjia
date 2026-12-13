import { describe, expect, test } from "bun:test";
import { JOIN_WINDOW_MS } from "../../../packages/consts/antiRaid/lockdown";
import { adoptVerificationState } from "../../../packages/states/verification/adopt";
import { createTokenAllocator } from "../../helpers/verificationStateFixtures";
import type {
  CheckingInviterVerificationSnapshot,
  ExpellingVerificationSnapshot,
  KickPendingVerificationSnapshot,
  PendingVerificationSnapshot,
  VerificationSnapshotBase,
} from "../../../packages/types/antiRaid/verification";
import type { VerificationState } from "../../../packages/types/states/verification";

const NOW: number = 20_000_000;

/** 只含必填字段的快照底座：可选的消息 id 与拉人者全部缺省。 */
function minimalBase(): VerificationSnapshotBase {
  return {
    chatId: -1001,
    userId: 7,
    generation: 2,
    revision: 9,
    label: "杂鱼C",
    isBot: true,
    trackedMessageTimes: [],
    replyReminderRequested: false,
    reminderSuperseded: false,
    joinedAt: NOW - 30_000,
    expiresAt: NOW + 90_000,
  };
}

/** 可选字段全部写上的快照底座。 */
function fullBase(): VerificationSnapshotBase {
  return {
    ...minimalBase(),
    announcementMessageId: 601,
    invitedBy: 77,
    reminderMessageId: 602,
    replyReminderMessageId: 603,
    welcomeAnchorMessageId: 604,
  };
}

/** 落盘元数据只属于快照，不进内存状态。 */
const SNAPSHOT_ONLY_KEYS: readonly string[] = ["chatId", "userId", "generation", "revision", "phase"];

function expectNoSnapshotMetadata(state: VerificationState): void {
  for (const key of SNAPSHOT_ONLY_KEYS) expect(Object.keys(state)).not.toContain(key);
}

describe("adoptVerificationState：pending", () => {
  test("缺省的可选字段重建为 undefined，全字段快照逐字带回且键集合一致", () => {
    const allocateTokenId = createTokenAllocator();
    const minimal: VerificationState = adoptVerificationState({ ...minimalBase(), phase: "pending" }, NOW, allocateTokenId);
    const full: VerificationState = adoptVerificationState({ ...fullBase(), phase: "pending" }, NOW, allocateTokenId);

    expect(minimal).toEqual({
      kind: "pending",
      tokenId: 1,
      label: "杂鱼C",
      isBot: true,
      announcementMessageId: undefined,
      trackedMessageTimes: [],
      invitedBy: undefined,
      reminderMessageId: undefined,
      replyReminderMessageId: undefined,
      welcomeAnchorMessageId: undefined,
      joinedAt: NOW - 30_000,
      expiresAt: NOW + 90_000,
    });
    expect(full).toEqual({
      kind: "pending",
      tokenId: 2,
      label: "杂鱼C",
      isBot: true,
      announcementMessageId: 601,
      trackedMessageTimes: [],
      invitedBy: 77,
      reminderMessageId: 602,
      replyReminderMessageId: 603,
      welcomeAnchorMessageId: 604,
      joinedAt: NOW - 30_000,
      expiresAt: NOW + 90_000,
    });
    expect(Object.keys(minimal)).toEqual(Object.keys(full));
    expectNoSnapshotMetadata(full);
  });

  test("发言窗口按 (now - JOIN_WINDOW_MS, now] 精确裁剪并返回新数组，落盘快照里的数组不被修改", () => {
    const times: number[] = [
      NOW - JOIN_WINDOW_MS - 1,
      NOW - JOIN_WINDOW_MS,
      NOW - JOIN_WINDOW_MS + 1,
      NOW,
      NOW + 1,
    ];
    const record: PendingVerificationSnapshot = { ...minimalBase(), phase: "pending", trackedMessageTimes: times };

    const state: VerificationState = adoptVerificationState(record, NOW, createTokenAllocator());

    const tracked: readonly number[] | undefined = state.kind === "pending" ? state.trackedMessageTimes : undefined;
    expect(tracked).toEqual([NOW - JOIN_WINDOW_MS + 1, NOW]);
    expect(tracked).not.toBe(times);
    expect(record.trackedMessageTimes).toEqual([
      NOW - JOIN_WINDOW_MS - 1,
      NOW - JOIN_WINDOW_MS,
      NOW - JOIN_WINDOW_MS + 1,
      NOW,
      NOW + 1,
    ]);
  });

  test("窗口内一条都不剩时得到空数组", () => {
    const record: PendingVerificationSnapshot = {
      ...minimalBase(),
      phase: "pending",
      trackedMessageTimes: [NOW - 2 * JOIN_WINDOW_MS, NOW - JOIN_WINDOW_MS, NOW + 1],
    };

    const state: VerificationState = adoptVerificationState(record, NOW, createTokenAllocator());

    expect(state.kind === "pending" ? state.trackedMessageTimes : undefined).toEqual([]);
  });
});

describe("adoptVerificationState：终态", () => {
  test("kickPending 只取自己的字段，发言窗口、拉人者与提醒 id 都不带入", () => {
    const record: KickPendingVerificationSnapshot = {
      ...fullBase(),
      phase: "kickPending",
      trackedMessageTimes: [NOW - 1],
      requestedAt: NOW - 100,
    };

    const state: VerificationState = adoptVerificationState(record, NOW, createTokenAllocator());

    expect(state).toEqual({
      kind: "kickPending",
      tokenId: 1,
      label: "杂鱼C",
      isBot: true,
      requestedAt: NOW - 100,
      countedJoinAt: undefined,
      announcementMessageId: 601,
      effectStarted: false,
      executionStarted: false,
    });
    expectNoSnapshotMetadata(state);
  });

  test("kickPending 带回计数时间戳且缺省公告与计数时间戳时键集合不变", () => {
    const allocateTokenId = createTokenAllocator();
    const minimal: VerificationState = adoptVerificationState({ ...minimalBase(), phase: "kickPending", requestedAt: NOW }, NOW, allocateTokenId);
    const full: VerificationState = adoptVerificationState(
      { ...fullBase(), phase: "kickPending", requestedAt: NOW, countedJoinAt: NOW - 1 },
      NOW,
      allocateTokenId
    );

    expect(minimal.kind === "kickPending" ? minimal.announcementMessageId : "missing").toBeUndefined();
    expect(full).toEqual({
      kind: "kickPending",
      tokenId: 2,
      label: "杂鱼C",
      isBot: true,
      requestedAt: NOW,
      countedJoinAt: NOW - 1,
      announcementMessageId: 601,
      effectStarted: false,
      executionStarted: false,
    });
    expect(Object.keys(minimal)).toEqual(Object.keys(full));
  });

  test("checkingInviter 带回全字段快照，缺省消息 id 时对应项为 undefined 且键集合不变", () => {
    const allocateTokenId = createTokenAllocator();
    const minimalRecord: CheckingInviterVerificationSnapshot = { ...minimalBase(), phase: "checkingInviter", terminalInviterId: 88 };
    const fullRecord: CheckingInviterVerificationSnapshot = { ...fullBase(), phase: "checkingInviter", terminalInviterId: 88 };

    const minimal: VerificationState = adoptVerificationState(minimalRecord, NOW, allocateTokenId);
    const full: VerificationState = adoptVerificationState(fullRecord, NOW, allocateTokenId);

    expect(minimal).toEqual({
      kind: "checkingInviter",
      tokenId: 1,
      inviterId: 88,
      snapshot: {
        label: "杂鱼C",
        isBot: true,
        announcementMessageId: undefined,
        reminderMessageId: undefined,
        replyReminderMessageId: undefined,
        joinedAt: NOW - 30_000,
        expiresAt: NOW + 90_000,
      },
      executionStarted: false,
    });
    expect(full).toEqual({
      kind: "checkingInviter",
      tokenId: 2,
      inviterId: 88,
      snapshot: {
        label: "杂鱼C",
        isBot: true,
        announcementMessageId: 601,
        reminderMessageId: 602,
        replyReminderMessageId: 603,
        joinedAt: NOW - 30_000,
        expiresAt: NOW + 90_000,
      },
      executionStarted: false,
    });
    expect(Object.keys(minimal)).toEqual(Object.keys(full));
    expect(full.kind === "checkingInviter" ? Object.keys(full.snapshot) : [])
      .toEqual(minimal.kind === "checkingInviter" ? Object.keys(minimal.snapshot) : ["missing"]);
  });

  test("expelling 只带回落盘里出现的播报记账，单独或组合出现的布尔标记原样保留", () => {
    const allocateTokenId = createTokenAllocator();
    const record: ExpellingVerificationSnapshot = {
      ...fullBase(),
      phase: "expelling",
      expelReason: "timeout",
      failureNoticeSent: true,
    };

    const state: VerificationState = adoptVerificationState(record, NOW, allocateTokenId);

    expect(state).toEqual({
      kind: "expelling",
      tokenId: 1,
      reason: "timeout",
      snapshot: {
        label: "杂鱼C",
        isBot: true,
        announcementMessageId: 601,
        reminderMessageId: 602,
        replyReminderMessageId: 603,
        joinedAt: NOW - 30_000,
        expiresAt: NOW + 90_000,
      },
      executionStarted: false,
      failureNoticeSent: true,
      unconfirmedNoticeSent: undefined,
      successNoticeSent: undefined,
      removalConfirmed: undefined,
    });
    expectNoSnapshotMetadata(state);

    const floodState: VerificationState = adoptVerificationState(
      {
        ...fullBase(),
        phase: "expelling",
        expelReason: "flood",
        unconfirmedNoticeSent: true,
        successNoticeSent: true,
        removalConfirmed: true,
      },
      NOW,
      allocateTokenId
    );
    expect(floodState).toEqual({
      kind: "expelling",
      tokenId: 2,
      reason: "flood",
      snapshot: {
        label: "杂鱼C",
        isBot: true,
        announcementMessageId: 601,
        reminderMessageId: 602,
        replyReminderMessageId: 603,
        joinedAt: NOW - 30_000,
        expiresAt: NOW + 90_000,
      },
      executionStarted: false,
      failureNoticeSent: undefined,
      unconfirmedNoticeSent: true,
      successNoticeSent: true,
      removalConfirmed: true,
    });
  });

  test("expelling 无播报记账时四项全为 undefined，且有无播报记账时键集合一致", () => {
    const allocateTokenId = createTokenAllocator();
    const bare: VerificationState = adoptVerificationState({ ...minimalBase(), phase: "expelling", expelReason: "flood" }, NOW, allocateTokenId);
    const noted: VerificationState = adoptVerificationState(
      {
        ...fullBase(),
        phase: "expelling",
        expelReason: "flood",
        failureNoticeSent: true,
        unconfirmedNoticeSent: true,
        successNoticeSent: true,
        removalConfirmed: true,
      },
      NOW,
      allocateTokenId
    );

    expect(bare.kind === "expelling" ? bare.failureNoticeSent : "missing").toBeUndefined();
    expect(bare.kind === "expelling" ? bare.unconfirmedNoticeSent : "missing").toBeUndefined();
    expect(bare.kind === "expelling" ? bare.successNoticeSent : "missing").toBeUndefined();
    expect(bare.kind === "expelling" ? bare.removalConfirmed : "missing").toBeUndefined();
    expect(Object.keys(bare)).toEqual(Object.keys(noted));
  });
});
