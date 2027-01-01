import { diskIOStub } from "../helpers/diskIOMock";
import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { VerificationSnapshot } from "../../packages/types/antiRaid/verification";
import type { DiskBusinessMessage } from "../../packages/types/diskIO/messages";

const diskPosts: DiskBusinessMessage[] = [];

mock.module("../../packages/infra/diskIO", () => (diskIOStub({
  postDiskIO(message: DiskBusinessMessage): boolean {
    diskPosts.push(message);
    return true;
  },
})));

const {
  acceptVerificationUpsert,
} = await import("../../packages/antiRaid/verificationMirror");
const {
  acceptVerificationDeferred,
  advanceDeferredVerificationGeneration,
  deleteDeferredVerificationForMember,
  deleteDeferredVerificationsForChat,
  grantVerificationAttempt,
  resetVerificationAttemptRuntime,
  settlePersistedVerificationDeferral,
} = await import("../../packages/antiRaid/verificationAttempts");
const { antiRaidRuntimeState } = await import(
  "../../packages/cache/main/antiRaid/proxy"
);
const {
  activeVerificationSnapshots,
  clearActiveVerificationSnapshots,
  deferredVerificationRecords,
  pendingVerificationDeferrals,
  pendingVerificationDeletes,
  persistedVerificationRevisions,
  recordPendingVerificationClosure,
  setActiveVerificationSnapshot,
  terminalVerificationAttempts,
} = await import("../../packages/cache/main/antiRaid/verificationMirror");
const { VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS } = await import(
  "../../packages/consts/antiRaid/verification"
);

const KEY: string = "-1001:42";

function terminalRecord(generation: number, revision: number): VerificationSnapshot {
  return {
    chatId: -1001,
    userId: 42,
    generation,
    revision,
    phase: "expelling",
    label: "待处置成员",
    isBot: false,
    trackedMessageTimes: [],
    replyReminderRequested: false,
    reminderSuperseded: true,
    joinedAt: 1_000,
    expiresAt: 2_000,
    expelReason: "timeout",
  };
}

beforeEach(() => {
  diskPosts.length = 0;
  clearActiveVerificationSnapshots();
  pendingVerificationDeletes.clear();
  persistedVerificationRevisions.clear();
  resetVerificationAttemptRuntime();
  antiRaidRuntimeState.generation = 1;
});

describe("verification terminal process budget", () => {
  test("许可先计数且跨 Worker 代际保留，第 16 次不再批准", () => {
    setActiveVerificationSnapshot(KEY, terminalRecord(1, 3));

    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 0,
      revision: 3,
    })).toEqual({ status: "stale", attempt: 0 });

    for (
      let attempt: number = 1;
      attempt <= VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS;
      attempt++
    ) {
      expect(grantVerificationAttempt({
        operation: "verificationAttemptPermit",
        key: KEY,
        generation: 1,
        revision: 3,
      })).toEqual({ status: "granted", attempt });
    }
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 3,
    })).toEqual({
      status: "exhausted",
      attempt: VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS,
    });
  });

  test("最新 revision 未落盘前保留完整镜像，精确回执后才转最小延后索引", () => {
    setActiveVerificationSnapshot(KEY, terminalRecord(1, 3));
    persistedVerificationRevisions.set(KEY, { generation: 1, revision: 2 });
    terminalVerificationAttempts.set(
      KEY,
      VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS
    );

    expect(acceptVerificationDeferred({
      type: "verificationDeferred",
      record: { chatId: -1001, userId: 42, generation: 1, revision: 3 },
    })).toBeTrue();
    expect(activeVerificationSnapshots.get(KEY)?.revision).toBe(3);
    expect(pendingVerificationDeferrals.get(KEY)?.revision).toBe(3);
    expect(deferredVerificationRecords.has(KEY)).toBeFalse();
    expect(diskPosts).toEqual([]);

    expect(settlePersistedVerificationDeferral(KEY, 1, 2)).toBeFalse();
    expect(settlePersistedVerificationDeferral(KEY, 1, 3)).toBeTrue();
    expect(activeVerificationSnapshots.has(KEY)).toBeFalse();
    expect(pendingVerificationDeferrals.has(KEY)).toBeFalse();
    expect(deferredVerificationRecords.get(KEY)).toEqual({
      chatId: -1001,
      userId: 42,
      generation: 1,
      revision: 3,
    });
    expect(diskPosts).toEqual([]);
  });

  test("延后闩锁随 Worker 代际提升，显式关闭时才写 tombstone", () => {
    setActiveVerificationSnapshot(KEY, terminalRecord(1, 3));
    persistedVerificationRevisions.set(KEY, { generation: 1, revision: 3 });
    expect(acceptVerificationDeferred({
      type: "verificationDeferred",
      record: { chatId: -1001, userId: 42, generation: 1, revision: 3 },
    })).toBeTrue();

    antiRaidRuntimeState.generation = 2;
    advanceDeferredVerificationGeneration(2);
    expect(deferredVerificationRecords.get(KEY)?.generation).toBe(2);
    expect(deleteDeferredVerificationsForChat(-1001)).toBe(1);
    expect(deferredVerificationRecords.has(KEY)).toBeFalse();
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();
    expect(diskPosts).toEqual([{
      type: "verificationDelete",
      chatId: -1001,
      userId: 42,
      generation: 2,
      revision: 4,
    }]);
  });

  test("终态许可与延后接纳对缺失快照、非终态、修订号不匹配及已延后记录保持拒绝且不改计数", () => {
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 3,
    })).toEqual({ status: "stale", attempt: 0 });
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();

    setActiveVerificationSnapshot(KEY, {
      chatId: -1001,
      userId: 42,
      generation: 1,
      revision: 3,
      phase: "pending",
      label: "待验证成员",
      isBot: false,
      trackedMessageTimes: [],
      replyReminderRequested: false,
      reminderSuperseded: false,
      joinedAt: 1_000,
      expiresAt: 2_000,
    });
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 3,
    })).toEqual({ status: "stale", attempt: 0 });
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();

    setActiveVerificationSnapshot(KEY, terminalRecord(1, 3));
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 2,
    })).toEqual({ status: "stale", attempt: 0 });
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();

    expect(acceptVerificationDeferred({
      type: "verificationDeferred",
      record: { chatId: -1001, userId: 42, generation: 1, revision: 2 },
    })).toBeFalse();
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();

    deferredVerificationRecords.set(KEY, {
      chatId: -1001,
      userId: 42,
      generation: 1,
      revision: 3,
    });
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 3,
    })).toEqual({ status: "exhausted", attempt: 0 });
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();
  });

  test("按成员删除延后记录只影响目标成员并落 tombstone，不影响同群其他成员", () => {
    const otherKey: string = "-1001:43";
    deferredVerificationRecords.set(KEY, {
      chatId: -1001,
      userId: 42,
      generation: 1,
      revision: 5,
    });
    deferredVerificationRecords.set(otherKey, {
      chatId: -1001,
      userId: 43,
      generation: 1,
      revision: 2,
    });

    expect(deleteDeferredVerificationForMember(-1001, 999)).toBeFalse();
    expect(deleteDeferredVerificationForMember(-1001, 42)).toBeTrue();
    expect(deferredVerificationRecords.has(KEY)).toBeFalse();
    expect(deferredVerificationRecords.has(otherKey)).toBeTrue();
    expect(diskPosts).toEqual([{
      type: "verificationDelete",
      chatId: -1001,
      userId: 42,
      generation: 1,
      revision: 6,
    }]);

    // 也覆盖尚未落盘确认的 pendingVerificationDeferrals。
    diskPosts.length = 0;
    const pendingKey: string = "-1001:44";
    setActiveVerificationSnapshot(pendingKey, { ...terminalRecord(1, 7), userId: 44 });
    pendingVerificationDeferrals.set(pendingKey, {
      chatId: -1001,
      userId: 44,
      generation: 1,
      revision: 7,
    });
    expect(deleteDeferredVerificationForMember(-1001, 44)).toBeTrue();
    expect(pendingVerificationDeferrals.has(pendingKey)).toBeFalse();
    expect(activeVerificationSnapshots.has(pendingKey)).toBeFalse();
    expect(diskPosts).toEqual([{
      type: "verificationDelete",
      chatId: -1001,
      userId: 44,
      generation: 1,
      revision: 8,
    }]);
  });

  test("旧会话耗尽终态预算后，新一次入群（即便同毫秒 joinedAt）重置预算且首次许可为第 1 次", () => {
    const oldExpelling: VerificationSnapshot = terminalRecord(1, 3);
    if (oldExpelling.phase !== "expelling") throw new Error("expected expelling snapshot");
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: oldExpelling,
      sessionId: 10,
    })).toBeTrue();

    for (
      let attempt: number = 1;
      attempt <= VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS;
      attempt++
    ) {
      expect(grantVerificationAttempt({
        operation: "verificationAttemptPermit",
        key: KEY,
        generation: 1,
        revision: 3,
      })).toEqual({ status: "granted", attempt });
    }
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 3,
    })).toEqual({
      status: "exhausted",
      attempt: VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS,
    });

    // 同会话更新（sessionId 相同）必须保留已消耗预算。
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: { ...oldExpelling, revision: 4, removalConfirmed: true },
      sessionId: 10,
    })).toBeTrue();
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 4,
    })).toEqual({
      status: "exhausted",
      attempt: VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS,
    });

    // 新一次物理入群（sessionId 换代，即便 joinedAt 完全相同）经过 pending 再进 expelling：重置预算。
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: {
        chatId: -1001,
        userId: 42,
        generation: 1,
        revision: 5,
        phase: "pending",
        label: "待处置成员",
        isBot: false,
        trackedMessageTimes: [],
        replyReminderRequested: false,
        reminderSuperseded: false,
        joinedAt: oldExpelling.joinedAt,
        expiresAt: oldExpelling.expiresAt,
      },
      sessionId: 11,
    })).toBeTrue();
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();

    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: { ...oldExpelling, revision: 6 },
      sessionId: 11,
    })).toBeTrue();
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 6,
    })).toEqual({ status: "granted", attempt: 1 });
  });

  test("经 checkingInviter 与直接进入 kickPending 的重新入群同样重置预算，Worker 重生同 sessionId 与陈旧 upsert 保留预算", () => {
    const oldExpelling: VerificationSnapshot = terminalRecord(1, 3);
    if (oldExpelling.phase !== "expelling") throw new Error("expected expelling snapshot");
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: oldExpelling,
      sessionId: 20,
    })).toBeTrue();
    for (
      let attempt: number = 1;
      attempt <= VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS;
      attempt++
    ) {
      grantVerificationAttempt({
        operation: "verificationAttemptPermit",
        key: KEY,
        generation: 1,
        revision: 3,
      });
    }

    // 1) 陈旧或低 revision 的 upsert 被拒收，不得清空预算。
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: { ...oldExpelling, revision: 2 },
      sessionId: 21,
    })).toBeFalse();
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: { ...oldExpelling, generation: 0, revision: 99 },
      sessionId: 21,
    })).toBeFalse();
    expect(terminalVerificationAttempts.get(KEY)).toBe(VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS);

    // 2) Worker 重生同 sessionId（generation 递增、sessionId 不变）必须保留已消耗预算。
    antiRaidRuntimeState.generation = 2;
    setActiveVerificationSnapshot(KEY, { ...oldExpelling, generation: 2, revision: 3 }, 20);
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: { ...oldExpelling, generation: 2, revision: 4, removalConfirmed: true },
      sessionId: 20,
    })).toBeTrue();
    expect(terminalVerificationAttempts.get(KEY)).toBe(VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS);
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 2,
      revision: 4,
    })).toEqual({
      status: "exhausted",
      attempt: VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS,
    });

    // 3) 新会话以 checkingInviter 进入：sessionId 换代立即清空预算。
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: {
        chatId: -1001,
        userId: 42,
        generation: 2,
        revision: 5,
        phase: "checkingInviter",
        label: "待处置成员",
        isBot: true,
        trackedMessageTimes: [],
        replyReminderRequested: false,
        reminderSuperseded: true,
        joinedAt: 1_000,
        expiresAt: 2_000,
        invitedBy: 9001,
        terminalInviterId: 9001,
      },
      sessionId: 21,
    })).toBeTrue();
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 2,
      revision: 5,
    })).toEqual({ status: "granted", attempt: 1 });

    // 再次耗尽后，新会话直接进入 kickPending（超过私密模式重入宽限期分配新 sessionId）：再次重置预算。
    terminalVerificationAttempts.set(KEY, VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS);
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: {
        chatId: -1001,
        userId: 42,
        generation: 2,
        revision: 6,
        phase: "kickPending",
        label: "待处置成员",
        isBot: false,
        trackedMessageTimes: [],
        replyReminderRequested: false,
        reminderSuperseded: true,
        joinedAt: 10_000,
        expiresAt: 10_000,
        requestedAt: 10_000,
      },
      sessionId: 22,
    })).toBeTrue();
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 2,
      revision: 6,
    })).toEqual({ status: "granted", attempt: 1 });
  });

  test("活动会话已登记待关闭意图时，grantVerificationAttempt 返回 stale 且不递增尝试次数；换代新会话后恢复批准", () => {
    setActiveVerificationSnapshot(KEY, terminalRecord(1, 3), 30);
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 3,
    })).toEqual({ status: "granted", attempt: 1 });

    expect(recordPendingVerificationClosure(-1001, 42, 30)).toBeTrue();
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 3,
    })).toEqual({ status: "stale", attempt: 1 });
    expect(terminalVerificationAttempts.get(KEY)).toBe(1);

    // 即使在尚未消耗任何尝试次数时登记待关闭意图，同样返回 stale 且不写入计数表。
    terminalVerificationAttempts.delete(KEY);
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 3,
    })).toEqual({ status: "stale", attempt: 0 });
    expect(terminalVerificationAttempts.has(KEY)).toBeFalse();

    // 新会话（sessionId 换代）覆盖后，旧待关闭意图不再匹配，许可恢复正常发放。
    expect(acceptVerificationUpsert({
      type: "verificationUpsert",
      record: terminalRecord(1, 4),
      sessionId: 31,
    })).toBeTrue();
    expect(grantVerificationAttempt({
      operation: "verificationAttemptPermit",
      key: KEY,
      generation: 1,
      revision: 4,
    })).toEqual({ status: "granted", attempt: 1 });
  });
});
