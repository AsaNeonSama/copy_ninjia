import { afterEach, beforeEach, expect, test } from "bun:test";
import { verificationGeneration } from "../../../packages/cache/workers/antiRaid/verification";
import { verificationSnapshot } from "../../../packages/workers/antiRaid/verificationSnapshot";
import { decodeVerificationDay, storedVerificationSnapshot } from "../../../packages/workers/diskIO/verificationCodec";
import { checkingInviterOf, expellingOf } from "../../../packages/states/verification/shared";
import type { ExpelSnapshot, PendingState, VerificationState } from "../../../packages/types/states/verification";
import type { VerificationSnapshot } from "../../../packages/types/antiRaid/verification";

const source: ExpelSnapshot = {
  label: "待验证成员", isBot: false,
  joinedAt: 1_783_000_000_000, expiresAt: 1_783_000_180_000,
  announcementMessageId: 11, reminderMessageId: 12, replyReminderMessageId: 13,
};

beforeEach((): void => { verificationGeneration.current = 1; });
afterEach((): void => { verificationGeneration.current = 0; });

test("pending 快照直接引用状态里的时间戳，投递时的结构化克隆与之独立，并可经当前落盘格式恢复", (): void => {
  const state: PendingState = {
    ...source, kind: "pending", tokenId: 1, trackedMessageTimes: [source.joinedAt],
    invitedBy: 23, welcomeAnchorMessageId: 14,
  };
  const before: PendingState = structuredClone(state);
  const snapshot: VerificationSnapshot = verificationSnapshot({ chatId: -1001, userId: 42, state, revision: 7 });
  expect(state).toEqual(before);
  expect(snapshot).toMatchObject({
    phase: "pending", chatId: -1001, userId: 42, revision: 7,
    trackedMessageTimes: before.trackedMessageTimes, invitedBy: 23,
    welcomeAnchorMessageId: 14, replyReminderRequested: true, reminderSuperseded: true,
  });
  const unanchored: PendingState = { ...state, welcomeAnchorMessageId: undefined };
  expect(verificationSnapshot({ chatId: -1001, userId: 42, state: unanchored, revision: 8 })).toMatchObject({
    phase: "pending",
    welcomeAnchorMessageId: undefined,
    replyReminderRequested: false,
    reminderSuperseded: false,
  });
  // 快照只交给随即的 postMessage：同步完成的结构化克隆才是跨线程载荷，与原只读数组相互独立。
  expect(snapshot.trackedMessageTimes).toBe(state.trackedMessageTimes);
  const posted: VerificationSnapshot = structuredClone(snapshot);
  expect(posted.trackedMessageTimes).not.toBe(state.trackedMessageTimes);
  expect(posted.trackedMessageTimes).toEqual(before.trackedMessageTimes);
  expect(decodeVerificationDay("fixture", JSON.stringify({ "-1001:42": storedVerificationSnapshot(posted) })).get("-1001:42")).toEqual(posted);
});

test("终态快照保留各阶段字段且不会回写状态对象", (): void => {
  const states: readonly Exclude<VerificationState, { kind: "pending" | "exempt" | "kicked" }>[] = [
    { kind: "kickPending", tokenId: 1, label: "bot", isBot: true, requestedAt: source.joinedAt, countedJoinAt: source.joinedAt, announcementMessageId: undefined, effectStarted: true, executionStarted: false },
    checkingInviterOf(2, 23, source),
    expellingOf({ tokenId: 3, reason: "timeout", snapshot: source, persisted: { successNoticeSent: true, removalConfirmed: true } }),
    expellingOf({ tokenId: 4, reason: "flood", snapshot: source, persisted: { failureNoticeSent: true, unconfirmedNoticeSent: true } }),
  ];
  for (const state of states) {
    const before: typeof state = structuredClone(state);
    const snapshot: VerificationSnapshot = verificationSnapshot({ chatId: -1001, userId: 42, state, revision: 8 });
    expect(state).toEqual(before);
    expect(snapshot.phase).toBe(state.kind);
    expect(snapshot.trackedMessageTimes).toEqual([]);
    if (state.kind === "kickPending") expect(snapshot).toMatchObject({ requestedAt: state.requestedAt, countedJoinAt: state.countedJoinAt });
    else if (state.kind === "checkingInviter") expect(snapshot).toMatchObject({ terminalInviterId: state.inviterId });
    else expect(snapshot).toMatchObject({ expelReason: state.reason, successNoticeSent: state.successNoticeSent, failureNoticeSent: state.failureNoticeSent, unconfirmedNoticeSent: state.unconfirmedNoticeSent, removalConfirmed: state.removalConfirmed });
    expect(decodeVerificationDay("fixture", JSON.stringify({ "-1001:42": storedVerificationSnapshot(snapshot) })).get("-1001:42")).toEqual(snapshot);
  }
});

test("null 墓碑按规范验证键接纳，畸形墓碑键整份拒绝", (): void => {
  expect(decodeVerificationDay("fixture", JSON.stringify({ "-1001:42": null })).get("-1001:42")).toBeNull();
  for (const key of ["garbage", "-1001:0", "1001:42", "-1001:42.5", "-01001:42"]) {
    expect(() => decodeVerificationDay("fixture", JSON.stringify({ [key]: null })))
      .toThrow("fixture: $.<record> must be a current verification record or null tombstone.");
  }
});
