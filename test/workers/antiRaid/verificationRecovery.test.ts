import { installTemporaryMessageWorkerMock } from "../../helpers/temporaryMessageWorkerMock";
installTemporaryMessageWorkerMock();
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import {
  VERIFICATION_REVISION_CAPACITY,
  VERIFICATION_RUNTIME_CAPACITY,
  VERIFICATION_TIMEOUT_MS,
} from "../../../packages/consts/antiRaid/verification";
import { loggerStub } from "../../helpers/loggerMock";
import { waitUntil } from "../../helpers/waitUntil";
import type { AntiRaidWorkerEvent, VerificationUpsertEvent } from "../../../packages/types/antiRaid/events";
import type { PendingVerificationSnapshot, VerificationSnapshot } from "../../../packages/types/antiRaid/verification";

let kicks: number = 0;
const deletedMessageIds: number[] = [];
let blockNextDelete: boolean = false;
let releaseBlockedDelete: (() => void) | undefined;
let blockNextPermit: boolean = false;
let releaseBlockedPermit: (() => void) | undefined;
const reminderResults: (number | undefined)[] = [];
const sentReplyToMessageIds: (number | undefined)[] = [];
let reminderAttempts: number = 0;
const originalSelfDescriptor: PropertyDescriptor | undefined =
  Object.getOwnPropertyDescriptor(globalThis, "self");
const workerEvents: AntiRaidWorkerEvent[] = [];
Object.defineProperty(globalThis, "self", {
  configurable: true,
  value: { postMessage: (event: AntiRaidWorkerEvent): void => { workerEvents.push(event); } },
});
afterAll((): void => {
  if (originalSelfDescriptor === undefined) Reflect.deleteProperty(globalThis, "self");
  else Object.defineProperty(globalThis, "self", originalSelfDescriptor);
});

/** 两个删除入口共用一份实现：终态清理走三态版，其余路径只看成败。 */
async function recordDelete(messageId: number): Promise<string> {
  deletedMessageIds.push(messageId);
  if (blockNextDelete) {
    blockNextDelete = false;
    await new Promise<void>((resolve) => { releaseBlockedDelete = resolve; });
  }
  return messageId === 10 ? "failed" : "deleted";
}

mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub(),
}));
mock.module("../../../packages/workers/antiRaid/mainThreadRequests", () => ({
  requestVerificationAttemptPermit: async (): Promise<{ status: "granted"; attempt: number }> => {
    if (blockNextPermit) {
      blockNextPermit = false;
      await new Promise<void>((resolve: () => void): void => {
        releaseBlockedPermit = resolve;
      });
    }
    return { status: "granted", attempt: 1 };
  },
}));
mock.module("../../../packages/infra/telegram", () => ({
  telegramApi: {
    getChat: async (): Promise<{ type: "supergroup" }> => ({ type: "supergroup" }),
  },
  sendMessage: async ({ replyToMessageId }: { readonly replyToMessageId?: number }): Promise<number | undefined> => {
    reminderAttempts++;
    sentReplyToMessageIds.push(replyToMessageId);
    // 队列为空按「发出去了」算；终态播报发不出去时不算结算（见 verificationEffects/terminal.ts 的 removalConfirmed）。
    // 要模拟发送失败的用例往队列里放一个 undefined。
    return reminderResults.length > 0 ? reminderResults.shift() : 700;
  },
  deleteMessage: async (_chatId: number, messageId: number): Promise<boolean> =>
    (await recordDelete(messageId)) === "deleted",
  deleteMessageWithOutcome: async (_chatId: number, messageId: number): Promise<string> => recordDelete(messageId),
  deleteMessageAfter(): void {},
  kickChatMemberWithOutcome: async (): Promise<"kicked"> => {
    kicks++;
    return "kicked";
  },
  probeChatMembership: async (): Promise<boolean> => true,
  answerCallbackQuery: async (): Promise<boolean> => true,
}));

const runtime = await import("../../../packages/workers/antiRaid/verificationRuntime");

/** 推进假时钟并冲刷由到期 timer 派生的微任务。 */
async function advanceFakeTimers(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  for (let index: number = 0; index < 10; index++) await Promise.resolve();
}
const {
  deferredVerificationRecords,
  reminderDeliveries,
  threadCommentConfirmations,
  verificationEntries,
  verificationRevisionCapacityFatalState,
  verificationRevisions,
  verificationRuntimeCapacityFatalState,
} = await import("../../../packages/cache/workers/antiRaid/verification");

function record(
  userId: number,
  expiresAt: number
): PendingVerificationSnapshot {
  return {
    chatId: -1001,
    userId,
    generation: 9,
    revision: 1,
    phase: "pending",
    label: "待验证成员",
    isBot: false,
    trackedMessageTimes: [],
    reminderMessageId: 10,
    replyReminderRequested: false,
    reminderSuperseded: false,
    joinedAt: Date.now() - 1_000,
    expiresAt,
  };
}

function settleLatestTerminal(userId: number): void {
  const event = workerEvents.findLast((candidate): candidate is VerificationUpsertEvent =>
    candidate.type === "verificationUpsert" && candidate.record.userId === userId && candidate.record.phase !== "pending"
  );
  if (!event) throw new Error(`missing terminal upsert for ${userId}`);
  runtime.handleVerificationPersisted({
    type: "verificationPersisted",
    key: `${event.record.chatId}:${event.record.userId}`,
    generation: event.record.generation,
    revision: event.record.revision,
  });
}

beforeEach(() => {
  runtime.stopVerificationRuntime();
  kicks = 0;
  deletedMessageIds.length = 0;
  blockNextDelete = false;
  releaseBlockedDelete = undefined;
  blockNextPermit = false;
  releaseBlockedPermit = undefined;
  reminderResults.length = 0;
  sentReplyToMessageIds.length = 0;
  reminderAttempts = 0;
  workerEvents.length = 0;
});

afterEach(async () => {
  releaseBlockedDelete?.();
  releaseBlockedPermit?.();
  await Bun.sleep(0);
  runtime.stopVerificationRuntime();
});

describe("Anti-Raid Worker verification recovery", () => {
  test("disableJoinGuardChat：删除已有提醒并终止其余处置", async () => {
    // 显式关闭时先删除仍带按钮的提醒，再作废超时踢出、终态处置和提醒补发。
    const pending: VerificationSnapshot = {
      ...record(42, Date.now() + 60_000),
      reminderMessageId: 11,
    };
    // 43 已经推进到终态（落盘完、等踢人）：关掉之后不踢人。
    const expiring: VerificationSnapshot = {
      ...record(43, Date.now() - 1),
      reminderMessageId: 12,
    };
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 1,
      verifications: [pending, expiring],
    });
    expect(verificationEntries.get("-1001:43")?.state.kind).toBe("expelling");
    deletedMessageIds.length = 0;
    workerEvents.length = 0;

    runtime.disableJoinGuardChat(-1001);
    await Bun.sleep(0);

    expect(verificationEntries.size).toBe(0);
    expect(deletedMessageIds).toEqual([11, 12]);
    expect(workerEvents.filter((event): boolean => event.type === "verificationDelete")).toHaveLength(2);
    expect(kicks).toBe(0);
    // 结算事件迟到时状态已经不在，不会再有后续动作。
    runtime.handleVerificationPersisted({
      type: "verificationPersisted",
      key: "-1001:43",
      generation: 1,
      revision: 2,
    });
    await Bun.sleep(0);
    expect(kicks).toBe(0);
  });

  test("deactivateVerificationChat：失去权限时只清状态，不调用 Telegram 删除 API", async () => {
    const pending: VerificationSnapshot = {
      ...record(46, Date.now() + 60_000),
      reminderMessageId: 13,
    };
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 1,
      verifications: [pending],
    });
    deletedMessageIds.length = 0;
    workerEvents.length = 0;

    runtime.deactivateVerificationChat(-1001);
    await Bun.sleep(0);

    expect(verificationEntries.size).toBe(0);
    expect(deletedMessageIds).toEqual([]);
    expect(workerEvents.filter((event): boolean => event.type === "verificationDelete")).toHaveLength(1);
  });

  test("别的群不受这次关闭影响", async () => {
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 1,
      verifications: [record(42, Date.now() + 60_000), { ...record(44, Date.now() + 60_000), chatId: -1002 }],
    });

    runtime.disableJoinGuardChat(-1001);
    await Bun.sleep(0);

    expect(verificationEntries.has("-1001:42")).toBeFalse();
    expect(verificationEntries.has("-1002:44")).toBeTrue();
  });

  test("adopt uses remaining expiry, replaces old timers, and handles expired records immediately", async () => {
    jest.useFakeTimers();
    const active: VerificationSnapshot = record(42, Date.now() + 100);
    try {
      runtime.adoptVerifications({ type: "adoptVerifications", generation: 1, verifications: [active] });
      const firstEntry = verificationEntries.get("-1001:42");
      runtime.adoptVerifications({ type: "adoptVerifications", generation: 1, verifications: [active] });
      expect(verificationEntries.get("-1001:42")).toBe(firstEntry);

      runtime.adoptVerifications({ type: "adoptVerifications", generation: 2, verifications: [active] });
      await advanceFakeTimers(30);
      expect(kicks).toBe(0);
      await advanceFakeTimers(100);
      expect(kicks).toBe(0);
    } finally {
      jest.useRealTimers();
    }
    settleLatestTerminal(42);
    await Bun.sleep(0);
    expect(kicks).toBe(1);
    // 踢完要等那条成功播报：它先写进新 revision，收到那一版的落盘回执才结算（见 verificationEffects/terminal.ts）；
    // 播报没发出去时终态不结算。
    settleLatestTerminal(42);
    await Bun.sleep(0);

    const expired: VerificationSnapshot = record(43, Date.now() - 1);
    runtime.adoptVerifications({ type: "adoptVerifications", generation: 3, verifications: [expired] });
    expect(verificationEntries.get("-1001:43")?.state.kind).toBe("expelling");
    settleLatestTerminal(43);
    await Bun.sleep(0);
    expect(kicks).toBe(2);
    settleLatestTerminal(43);
    await Bun.sleep(0);
    runtime.adoptVerifications({ type: "adoptVerifications", generation: 3, verifications: [expired] });
    await Bun.sleep(0);

    const verified: VerificationSnapshot = record(44, Date.now() + 10_000);
    const left: VerificationSnapshot = record(45, Date.now() + 10_000);
    runtime.adoptVerifications({ type: "adoptVerifications", generation: 4, verifications: [verified, left] });
    runtime.dispatchVerification(-1001, 44, {
      type: "callback",
      callbackQueryId: "callback-44",
      isSelf: true,
      fromCanApprove: false,
      fromLabel: "本人",
      messageId: 10,
      action: "self",
      answerVerdict: "correct",
    });
    runtime.dispatchVerification(-1001, 45, { type: "left" });
    await Bun.sleep(0);

    expect(kicks).toBe(2);
    expect(verificationEntries.has("-1001:44") || verificationEntries.has("-1001:45")).toBeFalse();
    expect(workerEvents.filter((event) => event.type === "verificationDelete").map((event) => ({
      generation: event.generation,
      revision: event.revision,
      userId: event.userId,
    }))).toEqual([
      // revision 比 44/45 多一格：处置终态在踢完之后为「成功播报已发出」再写一版快照，收到那一版的回执才结算。
      { generation: 2, revision: 4, userId: 42 },
      { generation: 3, revision: 4, userId: 43 },
      { generation: 4, revision: 2, userId: 44 },
      { generation: 4, revision: 2, userId: 45 },
    ]);
  });

  test("恢复部分完成的 expelling，并在同 userId 新一代入群后停止旧踢人", async () => {
    const baselineKicks: number = kicks;
    deletedMessageIds.length = 0;
    const { phase: _phase, ...pending } = record(50, Date.now());
    const terminal: VerificationSnapshot = {
      ...pending,
      generation: 5,
      phase: "expelling",
      expelReason: "timeout",
      replyReminderMessageId: 11,
    };
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 5,
      verifications: [terminal],
      resumePersistedTerminals: true,
    });
    await Bun.sleep(0);
    // 10 代表崩溃前已经删除过、恢复时 API 返回“目标不存在”；仍会继续清理 11 并踢人。
    expect(deletedMessageIds).toEqual([10, 11]);
    expect(kicks).toBe(baselineKicks + 1);

    const nextTerminal: VerificationSnapshot = {
      ...terminal,
      userId: 51,
      generation: 6,
      revision: 1,
    };
    blockNextDelete = true;
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 6,
      verifications: [nextTerminal],
      resumePersistedTerminals: true,
    });
    await Bun.sleep(0);
    const beforeRejoinKicks: number = kicks;
    runtime.dispatchVerification(-1001, 51, {
      type: "join",
      memberId: 51,
      label: "重新入群",
      isBot: false,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: false,
      now: Date.now() + 1,
    });
    expect(verificationEntries.get("-1001:51")?.state.kind).toBe("pending");
    releaseBlockedDelete!();
    await Bun.sleep(0);
    expect(kicks).toBe(beforeRejoinKicks);
  });

  test("同代更高 revision 覆盖时取消旧 timer，不按旧期限提前超时", async () => {
    const now: number = Date.now();
    const original: VerificationSnapshot = {
      ...record(60, now + 50),
      generation: 7,
      revision: 1,
    };
    const extended: VerificationSnapshot = {
      ...original,
      revision: 2,
      expiresAt: now + 10_000,
    };

    jest.useFakeTimers();
    try {
      runtime.adoptVerifications({ type: "adoptVerifications", generation: 7, verifications: [original] });
      const originalEntry = verificationEntries.get("-1001:60");
      runtime.adoptVerifications({ type: "adoptVerifications", generation: 7, verifications: [extended] });
      expect(verificationEntries.get("-1001:60")).not.toBe(originalEntry);

      await advanceFakeTimers(100);
      expect(verificationEntries.get("-1001:60")?.state.kind).toBe("pending");
    } finally {
      jest.useRealTimers();
    }

    // 清理延长后的计时器。
    runtime.adoptVerifications({ type: "adoptVerifications", generation: 8, verifications: [] });
  });

  test("恢复时未有已落地提醒会重发，首次失败后自动重试并从真正落地时重置窗口", async () => {
    const baselineAttempts: number = reminderAttempts;
    reminderResults.push(undefined, 701);
    const before: number = Date.now();
    const pendingWithoutReminder: VerificationSnapshot = {
      ...record(70, before + 10_000),
      generation: 9,
      reminderMessageId: undefined,
    };

    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 9,
      verifications: [pendingWithoutReminder],
    });
    await waitUntil((): boolean => reminderAttempts >= baselineAttempts + 1);
    expect(reminderAttempts).toBe(baselineAttempts + 1);
    expect(verificationEntries.get("-1001:70")?.state).toMatchObject({
      kind: "pending",
      reminderMessageId: undefined,
    });

    // 重试节拍是 VERIFICATION_REMINDER_RETRY_INITIAL_MS；等待「补发已经落地并回填了 messageId」这个终态。
    await waitUntil((): boolean => {
      const state = verificationEntries.get("-1001:70")?.state;
      return state?.kind === "pending" && state.reminderMessageId === 701;
    }, 3_000);
    const recovered = verificationEntries.get("-1001:70")?.state;
    expect(reminderAttempts).toBe(baselineAttempts + 2);
    expect(recovered).toMatchObject({ kind: "pending", reminderMessageId: 701 });
    expect(recovered?.kind === "pending" ? recovered.expiresAt : 0).toBeGreaterThanOrEqual(before + 90_000);

    runtime.adoptVerifications({ type: "adoptVerifications", generation: 10, verifications: [] });
  });

  test("恢复带回复锚点且尚未落地提醒的 pending 时发出回复式提醒；已有 replyReminderMessageId 时不再发送", async () => {
    reminderResults.push(702);
    const pendingNeedingReplyReminder: VerificationSnapshot = {
      ...record(71, Date.now() + 60_000),
      generation: 14,
      reminderMessageId: undefined,
      replyReminderRequested: true,
      welcomeAnchorMessageId: 555,
    };
    const pendingWithReplyReminder: VerificationSnapshot = {
      ...record(72, Date.now() + 60_000),
      generation: 14,
      reminderMessageId: undefined,
      replyReminderRequested: true,
      welcomeAnchorMessageId: 556,
      replyReminderMessageId: 703,
    };

    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 14,
      verifications: [pendingNeedingReplyReminder, pendingWithReplyReminder],
    });
    await waitUntil((): boolean => {
      const state = verificationEntries.get("-1001:71")?.state;
      return state?.kind === "pending" && state.replyReminderMessageId === 702;
    });

    expect(reminderAttempts).toBe(1);
    expect(sentReplyToMessageIds).toEqual([555]);
    expect(verificationEntries.get("-1001:72")?.state).toMatchObject({
      kind: "pending",
      replyReminderMessageId: 703,
    });

    runtime.adoptVerifications({ type: "adoptVerifications", generation: 15, verifications: [] });
  });

  test("提醒首次发送失败进入退避后，状态换代同步移除 reminderDeliveries 并取消重试 timer", async () => {
    jest.useFakeTimers();
    try {
      reminderResults.push(undefined, 704);
      const pendingWithoutReminder: VerificationSnapshot = {
        ...record(73, Date.now() + 60_000),
        generation: 16,
        reminderMessageId: undefined,
      };
      runtime.adoptVerifications({
        type: "adoptVerifications",
        generation: 16,
        verifications: [pendingWithoutReminder],
      });
      for (let index: number = 0; index < 10; index++) await Promise.resolve();
      expect(reminderAttempts).toBe(1);
      expect(reminderDeliveries.has("-1001:73")).toBeTrue();

      runtime.dispatchVerification(-1001, 73, { type: "left" });
      expect(reminderDeliveries.has("-1001:73")).toBeFalse();

      await advanceFakeTimers(10_000);
      expect(reminderAttempts).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("私密模式删公告期间到达的管理员豁免会失效旧踢人动作", async () => {
    const baselineKicks: number = kicks;
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 10,
      verifications: [],
    });
    blockNextDelete = true;
    runtime.dispatchVerification(-2001, 80, {
      type: "join",
      memberId: 80,
      label: "管理员",
      isBot: false,
      announcementMessageId: 80,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: true,
      now: 80_000,
    });
    settleLatestTerminal(80);
    await Bun.sleep(0);
    expect(verificationEntries.get("-2001:80")?.state.kind).toBe("kickPending");

    runtime.dispatchVerification(-2001, 80, {
      type: "join",
      memberId: 80,
      label: "管理员",
      isBot: false,
      identityExempt: true,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: true,
      now: 80_001,
    });
    expect(verificationEntries.get("-2001:80")?.state.kind).toBe("exempt");

    releaseBlockedDelete!();
    await Bun.sleep(0);
    expect(kicks).toBe(baselineKicks);
    runtime.deactivateVerificationChat(-2001);
  });

  test("进程恢复会重放已落盘但尚未结算的私密模式踢人", async () => {
    const baselineKicks: number = kicks;
    const snapshot: VerificationSnapshot = {
      chatId: -2010,
      userId: 90,
      generation: 13,
      revision: 2,
      phase: "kickPending",
      label: "重启前待踢成员",
      isBot: false,
      trackedMessageTimes: [],
      replyReminderRequested: false,
      reminderSuperseded: true,
      joinedAt: 90_000,
      expiresAt: 90_000,
      requestedAt: 90_000,
      countedJoinAt: 90_000,
    };

    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 13,
      verifications: [snapshot],
      resumePersistedTerminals: true,
    });
    await Bun.sleep(0);
    await Bun.sleep(0);

    expect(kicks).toBe(baselineKicks + 1);
    expect(verificationEntries.get("-2010:90")?.state.kind).toBe("kicked");
    expect(workerEvents.some((event: AntiRaidWorkerEvent): boolean =>
      event.type === "verificationDelete" && event.chatId === -2010 && event.userId === 90
    )).toBeTrue();
  });

  test("停管会失效仍在删除公告的私密模式踢人动作", async () => {
    const baselineKicks: number = kicks;
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 11,
      verifications: [],
    });
    blockNextDelete = true;
    runtime.dispatchVerification(-2002, 81, {
      type: "join",
      memberId: 81,
      label: "待踢成员",
      isBot: false,
      announcementMessageId: 81,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: true,
      now: 81_000,
    });
    settleLatestTerminal(81);
    await Bun.sleep(0);

    runtime.deactivateVerificationChat(-2002);
    releaseBlockedDelete!();
    await Bun.sleep(0);
    expect(kicks).toBe(baselineKicks);
    expect(verificationEntries.has("-2002:81")).toBeFalse();
  });

  test("同 userId 新一代记录会失效旧踢人动作，正常路径仍只踢一次", async () => {
    const baselineKicks: number = kicks;
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 12,
      verifications: [],
    });
    blockNextDelete = true;
    runtime.dispatchVerification(-2003, 82, {
      type: "join",
      memberId: 82,
      label: "旧一代",
      isBot: false,
      announcementMessageId: 82,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: true,
      now: 82_000,
    });
    settleLatestTerminal(82);
    await Bun.sleep(0);

    runtime.dispatchVerification(-2003, 82, { type: "left" });
    runtime.dispatchVerification(-2003, 82, {
      type: "join",
      memberId: 82,
      label: "新一代",
      isBot: false,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: false,
      // 这一路建的是 pending，解释器按 `expiresAt - Date.now()` 起验证计时器；
      // now 用真实时钟，记录在断言期间停在 pending。
      now: Date.now(),
    });
    releaseBlockedDelete!();
    await Bun.sleep(0);
    expect(kicks).toBe(baselineKicks);
    expect(verificationEntries.get("-2003:82")?.state.kind).toBe("pending");
    runtime.deactivateVerificationChat(-2003);

    runtime.dispatchVerification(-2004, 83, {
      type: "join",
      memberId: 83,
      label: "正常秒踢",
      isBot: false,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: true,
      now: 83_000,
    });
    settleLatestTerminal(83);
    await Bun.sleep(0);
    expect(kicks).toBe(baselineKicks + 1);
    expect(verificationEntries.get("-2004:83")?.state.kind).toBe("kicked");
    runtime.deactivateVerificationChat(-2004);
  });

  test("墙钟回拨导致 expiresAt 远高于 VERIFICATION_TIMEOUT_MS 时，超时定时器延迟夹紧到上限内", async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    try {
      const future: VerificationSnapshot = {
        ...record(60, 1_000_000 + VERIFICATION_TIMEOUT_MS * 3),
        joinedAt: 999_000,
      };
      runtime.adoptVerifications({
        type: "adoptVerifications",
        generation: 1,
        verifications: [future],
      });
      expect(verificationEntries.get("-1001:60")?.state.kind).toBe("pending");

      await advanceFakeTimers(VERIFICATION_TIMEOUT_MS);
      expect(verificationEntries.get("-1001:60")?.state.kind).toBe("expelling");
    } finally {
      jest.useRealTimers();
    }
  });

  test("同 tokenId CoW 更新原地覆写 entry.state，保留 challenge、reminderDelivery 与 timer", () => {
    runtime.adoptVerifications({ type: "adoptVerifications", generation: 1, verifications: [] });
    const now: number = Date.now();
    runtime.dispatchVerification(-1001, 61, {
      type: "join",
      memberId: 61,
      label: "杂鱼CoW",
      isBot: false,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: false,
      now,
    });
    const key: string = "-1001:61";
    const entry = verificationEntries.get(key)!;
    const initialState = entry.state;
    const initialTimer = entry.timer;
    const initialChallenge = entry.challenge;
    const initialDelivery = reminderDeliveries.get(key);
    expect(initialState.kind).toBe("pending");
    expect(initialChallenge).toBeDefined();
    expect(initialDelivery).toBeDefined();

    // 补充投递 announcementMessageId：同 tokenId CoW，不重建条目、不取消提醒、不重排 timer。
    runtime.dispatchVerification(-1001, 61, {
      type: "join",
      memberId: 61,
      label: "杂鱼CoW",
      isBot: false,
      announcementMessageId: 777,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: false,
      now: now + 100,
    });
    expect(verificationEntries.get(key)).toBe(entry);
    expect(entry.state).not.toBe(initialState);
    expect(entry.state.tokenId).toBe(initialState.tokenId);
    expect(entry.state.kind === "pending" ? entry.state.announcementMessageId : undefined).toBe(777);
    expect(entry.timer).toBe(initialTimer);
    expect(entry.challenge).toBe(initialChallenge);
    expect(reminderDeliveries.get(key)).toBe(initialDelivery);
  });

  test("本地执行门同 tokenId CoW 更新（terminalPersisted / kickRequest* / terminalAttemptUnsettled）不发布伪 verificationUpsert 也不推进 revision", () => {
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 1,
      verifications: [{
        chatId: -1001,
        userId: 62,
        generation: 1,
        revision: 3,
        phase: "kickPending",
        label: "杂鱼门",
        isBot: false,
        trackedMessageTimes: [],
        replyReminderRequested: false,
        reminderSuperseded: true,
        joinedAt: 1_000,
        expiresAt: 1_000,
        requestedAt: 1_000,
      }],
    });
    const key: string = "-1001:62";
    const entry = verificationEntries.get(key)!;
    const tokenId: number = entry.state.tokenId;
    entry.terminalRetries = 2;
    workerEvents.length = 0;

    runtime.dispatchVerification(-1001, 62, { type: "terminalPersisted" });
    runtime.dispatchVerification(-1001, 62, { type: "kickRequestSent", attemptTokenId: tokenId });
    runtime.dispatchVerification(-1001, 62, { type: "kickRequestFailed", attemptTokenId: tokenId });
    runtime.dispatchVerification(-1001, 62, { type: "terminalAttemptUnsettled", attemptTokenId: tokenId });

    expect(verificationEntries.get(key)).toBe(entry);
    expect(entry.state.tokenId).toBe(tokenId);
    expect(entry.terminalRetries).toBe(2);
    expect(verificationRevisions.get(key)?.revision).toBe(3);
    expect(workerEvents).toEqual([]);
  });

  test("adoptVerifications 恢复延后记录并拦截 revision / runtime 容量超限", () => {
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 1,
      verifications: [],
      deferredVerifications: [
        { chatId: -1001, userId: 71, generation: 99, revision: 1 },
        { chatId: -1001, userId: 72, generation: 1, revision: 2 },
      ],
    });
    expect(deferredVerificationRecords.has("-1001:71")).toBeFalse();
    expect(deferredVerificationRecords.get("-1001:72")).toEqual({
      chatId: -1001,
      userId: 72,
      generation: 1,
      revision: 2,
    });
    expect(verificationRevisions.get("-1001:72")?.revision).toBe(2);

    // 填满 verificationRevisions（不含已过期 retiredAt 墓碑），验证 deferredVerifications 超限即触发 fatal 并中止。
    for (let index: number = 0; verificationRevisions.size < VERIFICATION_REVISION_CAPACITY; index++) {
      verificationRevisions.set(`-9000:${index + 1}`, { revision: 1 });
    }
    workerEvents.length = 0;
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 1,
      verifications: [],
      deferredVerifications: [
        { chatId: -1001, userId: 73, generation: 1, revision: 1 },
      ],
    });
    expect(deferredVerificationRecords.has("-1001:73")).toBeFalse();
    expect(verificationRevisionCapacityFatalState.current).toBeTrue();
    expect(workerEvents.some((event: AntiRaidWorkerEvent): boolean =>
      event.type === "verificationRevisionCapacityExceeded"
    )).toBeTrue();

    // 同理验证 verifications 列表命中 revision 容量超限分支。
    verificationRevisionCapacityFatalState.current = false;
    workerEvents.length = 0;
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 1,
      verifications: [{ ...record(74, Date.now() + 60_000), generation: 1 }],
    });
    expect(verificationEntries.has("-1001:74")).toBeFalse();
    expect(verificationRevisionCapacityFatalState.current).toBeTrue();
    expect(workerEvents.some((event: AntiRaidWorkerEvent): boolean =>
      event.type === "verificationRevisionCapacityExceeded"
    )).toBeTrue();

    // 验证 verifications 列表命中 runtime 容量超限：先淘汰非持久去重项腾位，全为持久阶段时拒绝接管。
    runtime.adoptVerifications({ type: "adoptVerifications", generation: 2, verifications: [] });
    const pendingEntry = {
      state: {
        kind: "pending",
        tokenId: 1,
        label: "持久占位",
        isBot: false,
        announcementMessageId: undefined,
        trackedMessageTimes: [],
        invitedBy: undefined,
        reminderMessageId: undefined,
        replyReminderMessageId: undefined,
        welcomeAnchorMessageId: undefined,
        joinedAt: Date.now() - 1_000,
        expiresAt: Date.now() + 60_000,
      },
      timer: undefined,
      terminalRetries: 0,
      cleanupSettled: false,
      challenge: undefined,
    } as const;
    for (let index: number = 0; index < VERIFICATION_RUNTIME_CAPACITY - 1; index++) {
      verificationEntries.set(`-9100:${index + 1}`, { ...pendingEntry });
    }
    verificationEntries.set("-9100:dedupe", {
      state: {
        kind: "exempt",
        tokenId: 2,
        label: "可淘汰去重",
        isBot: false,
      },
      timer: undefined,
      terminalRetries: 0,
      cleanupSettled: false,
      challenge: undefined,
    });
    workerEvents.length = 0;
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 2,
      verifications: [
        { ...record(75, Date.now() + 60_000), generation: 2 },
        { ...record(76, Date.now() + 60_000), generation: 2 },
      ],
    });
    expect(verificationEntries.has("-9100:dedupe")).toBeFalse();
    expect(verificationEntries.has("-1001:75")).toBeTrue();
    expect(verificationEntries.has("-1001:76")).toBeFalse();
    expect(verificationRuntimeCapacityFatalState.current).toBeTrue();
    expect(workerEvents.some((event: AntiRaidWorkerEvent): boolean =>
      event.type === "verificationRuntimeCapacityExceeded"
    )).toBeTrue();
  });

  test("disableJoinGuardChat 将本群延后验证转为删除墓碑并清理本群楼中楼确认，不影响其它群", () => {
    runtime.adoptVerifications({
      type: "adoptVerifications",
      generation: 1,
      verifications: [],
      deferredVerifications: [
        { chatId: -1001, userId: 81, generation: 1, revision: 2 },
        { chatId: -1002, userId: 81, generation: 1, revision: 2 },
      ],
    });
    threadCommentConfirmations.set("-1001:88", {
      token: 1,
      chatId: -1001,
      userId: 88,
      replyToMessageId: 100,
    } as never);
    threadCommentConfirmations.set("-1002:88", {
      token: 2,
      chatId: -1002,
      userId: 88,
      replyToMessageId: 101,
    } as never);
    workerEvents.length = 0;

    runtime.disableJoinGuardChat(-1001);

    expect(threadCommentConfirmations.has("-1001:88")).toBeFalse();
    expect(threadCommentConfirmations.has("-1002:88")).toBeTrue();
    expect(deferredVerificationRecords.has("-1001:81")).toBeFalse();
    expect(deferredVerificationRecords.has("-1002:81")).toBeTrue();
    expect(workerEvents).toContainEqual({
      type: "verificationDelete",
      chatId: -1001,
      userId: 81,
      generation: 1,
      revision: 3,
    });
  });

  test("5.2 回归：kickPending 正在等待终态许可时收到带 announcementMessageId 的重复入群事件不推进 revision 也不死锁，仍删公告并完成踢人", async () => {
    const baselineKicks: number = kicks;
    runtime.adoptVerifications({ type: "adoptVerifications", generation: 1, verifications: [] });

    // 首次入群进入 kickPending（无 announcementMessageId）。
    runtime.dispatchVerification(-2050, 91, {
      type: "join",
      memberId: 91,
      label: "私密重投成员",
      isBot: false,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: true,
      now: 50_000,
    });
    const key: string = "-2050:91";
    expect(verificationEntries.get(key)?.state).toMatchObject({
      kind: "kickPending",
      effectStarted: false,
      announcementMessageId: undefined,
    });
    const revisionBeforePersist: number | undefined = verificationRevisions.get(key)?.revision;
    expect(revisionBeforePersist).toBe(1);

    // 落盘回执置位 effectStarted=true 并在 acquireTerminalAttempt 处挂起。
    blockNextPermit = true;
    settleLatestTerminal(91);
    await Bun.sleep(0);
    expect(verificationEntries.get(key)?.state).toMatchObject({
      kind: "kickPending",
      effectStarted: true,
    });
    workerEvents.length = 0;

    // 许可在途期间收到补充 announcementMessageId 的重复入群事件：
    // 不得递增 revision、不得发布新 upsert，只直接发出删公告副作用，避免与 isSameTransition 死锁。
    runtime.dispatchVerification(-2050, 91, {
      type: "join",
      memberId: 91,
      label: "私密重投成员",
      isBot: false,
      announcementMessageId: 910,
      identityExempt: false,
      actorSyncExempt: false,
      adminCacheFresh: true,
      lockdownActive: true,
      now: 50_100,
    });
    expect(verificationRevisions.get(key)?.revision).toBe(revisionBeforePersist);
    expect(workerEvents.some((event: AntiRaidWorkerEvent): boolean =>
      event.type === "verificationUpsert"
    )).toBeFalse();

    // 释放终态许可：isSameTransition 命中原 revision，踢人正常执行并结算，公告也被删除。
    releaseBlockedPermit!();
    await Bun.sleep(0);
    await Bun.sleep(0);

    expect(deletedMessageIds).toContain(910);
    expect(kicks).toBe(baselineKicks + 1);
    expect(verificationEntries.get(key)?.state.kind).toBe("kicked");
    expect(workerEvents.some((event: AntiRaidWorkerEvent): boolean =>
      event.type === "verificationDelete" && event.chatId === -2050 && event.userId === 91
    )).toBeTrue();
    runtime.deactivateVerificationChat(-2050);
  });
});
