/**
 * 入群守卫单成员会话关闭（`closeVerificationSession`）的 Worker 运行态验证：
 * - 验证中（含在途提醒投递）收到关闭请求后立即转回 ABSENT、发 tombstone、删已落地提醒与入群公告，迟到提醒落地后自删；
 * - 私密模式 `kickPending` 在途探测期间收到关闭请求后立即使执行令牌失效，中止后续踢人（避免解除刚下的封禁）并删入群公告；
 * - 同步清理 `threadCommentConfirmations` 与 `deferredVerificationRecords`，且不撤回入群滑动窗口计数。
 */

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { AntiRaidWorkerEvent } from "../../../packages/types/antiRaid/events";
import type { VerificationAttemptPermitResult } from "../../../packages/types/antiRaid/protocol";
import { loggerStub } from "../../helpers/loggerMock";
import { settleTestBatch } from "../../helpers/common";

const CHAT_ID: number = -1001;
const USER_ID: number = 42;
const KEY: string = `${CHAT_ID}:${USER_ID}`;

const postedEvents: AntiRaidWorkerEvent[] = [];
const deletedMessageIds: number[] = [];
let releaseReminderSend: ((messageId: number | undefined) => void) | undefined;
let releaseMembershipProbe: ((present: boolean | undefined) => void) | undefined;

const sendMessage = mock((_params: unknown): Promise<number | undefined> =>
  new Promise<number | undefined>((resolve: (value: number | undefined) => void): void => {
    releaseReminderSend = resolve;
  })
);
const deleteMessage = mock(async (_chatId: number, messageId: number): Promise<boolean> => {
  deletedMessageIds.push(messageId);
  return true;
});
const probeChatMembership = mock((): Promise<boolean | undefined> =>
  new Promise<boolean | undefined>((resolve: (value: boolean | undefined) => void): void => {
    releaseMembershipProbe = resolve;
  })
);
const kickChatMemberWithOutcome = mock(async (): Promise<"kicked"> => "kicked");
const requestVerificationAttemptPermit = mock(async (): Promise<VerificationAttemptPermitResult> => ({
  status: "granted",
  attempt: 1,
}));

const originalSelfDescriptor: PropertyDescriptor | undefined =
  Object.getOwnPropertyDescriptor(globalThis, "self");
Object.defineProperty(globalThis, "self", {
  configurable: true,
  value: {
    postMessage: (event: AntiRaidWorkerEvent): void => {
      postedEvents.push(event);
    },
  },
});
afterAll((): void => {
  if (originalSelfDescriptor === undefined) Reflect.deleteProperty(globalThis, "self");
  else Object.defineProperty(globalThis, "self", originalSelfDescriptor);
});

mock.module("../../../packages/infra/logger", () => ({ logger: loggerStub() }));
mock.module("../../../packages/infra/telegram", () => ({
  sendMessage,
  deleteMessage,
  deleteMessageWithOutcome: async (_chatId: number, messageId: number): Promise<"deleted"> => {
    deletedMessageIds.push(messageId);
    return "deleted";
  },
  probeChatMembership,
  kickChatMemberWithOutcome,
  telegramApi: { kind: "worker-api" },
}));
mock.module("../../../packages/workers/antiRaid/verificationAttemptPermit", () => ({
  requestVerificationAttemptPermit,
}));

const {
  adoptVerifications,
  closeVerificationSession,
  dispatchVerification,
  handleVerificationPersisted,
  stopVerificationRuntime,
} = await import("../../../packages/workers/antiRaid/verificationRuntime");
const { handleJoinEvent } = await import("../../../packages/workers/antiRaid/verificationEvents");
const { applyChatKindChange, resetWorkerChatKind } = await import("../../../packages/workers/antiRaid/chatKind");
const { stopLockdownRuntime } = await import("../../../packages/workers/antiRaid/lockdownRuntime");
const {
  deferredVerificationRecords,
  reminderDeliveries,
  threadCommentConfirmations,
  verificationEntries,
} = await import("../../../packages/cache/workers/antiRaid/verification");
const { joinWindows, lockdownEntries } = await import("../../../packages/cache/workers/antiRaid/lockdown");
const { antiRaidInFlightTasks } = await import("../../../packages/cache/workers/antiRaid/tasks");

async function settleTasks(): Promise<void> {
  while (antiRaidInFlightTasks.size > 0) await settleTestBatch([...antiRaidInFlightTasks]);
}

beforeEach((): void => {
  stopVerificationRuntime();
  stopLockdownRuntime();
  resetWorkerChatKind();
  postedEvents.length = 0;
  deletedMessageIds.length = 0;
  releaseReminderSend = undefined;
  releaseMembershipProbe = undefined;
  sendMessage.mockClear();
  deleteMessage.mockClear();
  probeChatMembership.mockClear();
  kickChatMemberWithOutcome.mockClear();
  requestVerificationAttemptPermit.mockClear();
  adoptVerifications({ type: "adoptVerifications", generation: 1, verifications: [] });
  applyChatKindChange(CHAT_ID, true);
});

describe("closeVerificationSession：广告处置关闭入群守卫单成员会话", (): void => {
  test("pending 含在途提醒时关闭会话：发 tombstone、删入群公告、迟到提醒自删，且不撤回入群计数", async (): Promise<void> => {
    handleJoinEvent({
      type: "join",
      chatId: CHAT_ID,
      member: { id: USER_ID, first_name: "日入过千" },
      announcementMessageId: 301,
    }, dispatchVerification);

    expect(verificationEntries.get(KEY)?.state.kind).toBe("pending");
    expect(reminderDeliveries.has(KEY)).toBeTrue();
    expect(joinWindows.get(CHAT_ID)?.timestamps.size).toBe(1);

    // 挂一条楼中楼评论确认，验证一并撤销。
    threadCommentConfirmations.set(KEY, {
      messageId: 401,
      observedAt: Date.now(),
      expectedTokenId: verificationEntries.get(KEY)?.state.tokenId,
      boundToJoin: true,
      allowFloodTerminalExemption: false,
    });

    closeVerificationSession(CHAT_ID, USER_ID);

    expect(verificationEntries.has(KEY)).toBeFalse();
    expect(reminderDeliveries.has(KEY)).toBeFalse();
    expect(threadCommentConfirmations.has(KEY)).toBeFalse();
    // 入群计数保持不撤回：广告号冲群仍计入防冲群滑动窗口。
    expect(joinWindows.get(CHAT_ID)?.timestamps.size).toBe(1);
    expect(postedEvents).toContainEqual({
      type: "verificationDelete",
      chatId: CHAT_ID,
      userId: USER_ID,
      generation: 1,
      revision: 2,
    });

    // 在途提醒消息迟到落地后应立即自删，不重建状态。
    releaseReminderSend!(501);
    await settleTasks();
    expect(deletedMessageIds).toEqual(expect.arrayContaining([301, 501]));
    expect(verificationEntries.has(KEY)).toBeFalse();
  });

  test("私密模式 kickPending 在途成员探测期间关闭会话：令牌失效中止踢人且不触发 unbanChatMember", async (): Promise<void> => {
    lockdownEntries.set(CHAT_ID, {
      state: {
        kind: "active",
        intentId: 1,
        originalPermissions: { can_invite_users: true },
        announced: true,
        announcementPending: false,
        announcementMessageId: 100,
      },
      restoreTimer: undefined,
      retryTimer: undefined,
      restoreAt: Date.now() + 60_000,
      restorePermanentFailures: 0,
    });

    handleJoinEvent({
      type: "join",
      chatId: CHAT_ID,
      member: { id: USER_ID, first_name: "广告号" },
      announcementMessageId: 302,
    }, dispatchVerification);
    expect(verificationEntries.get(KEY)?.state.kind).toBe("kickPending");

    // 落盘回执启动 kickPending 副作用，并在 probeChatMembership 处挂起。
    handleVerificationPersisted({
      type: "verificationPersisted",
      key: KEY,
      generation: 1,
      revision: 1,
    });
    await Bun.sleep(0);
    expect(probeChatMembership).toHaveBeenCalledTimes(1);

    // 广告处置此时下发关闭会话请求，使旧 tokenId 失效。
    closeVerificationSession(CHAT_ID, USER_ID);
    expect(verificationEntries.has(KEY)).toBeFalse();

    // 探测结果稍后返回「仍在群」，因令牌已换代，绝不再调用 kickChatMemberWithOutcome。
    releaseMembershipProbe!(true);
    await settleTasks();
    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(deletedMessageIds).toContain(302);
    expect(postedEvents).toContainEqual({
      type: "verificationDelete",
      chatId: CHAT_ID,
      userId: USER_ID,
      generation: 1,
      revision: 2,
    });
  });

  test("延后验证记录也会被 closeVerificationSession 清除并发布 tombstone", (): void => {
    deferredVerificationRecords.set(KEY, {
      chatId: CHAT_ID,
      userId: USER_ID,
      generation: 1,
      revision: 4,
    });

    closeVerificationSession(CHAT_ID, USER_ID);

    expect(deferredVerificationRecords.has(KEY)).toBeFalse();
    expect(postedEvents).toContainEqual({
      type: "verificationDelete",
      chatId: CHAT_ID,
      userId: USER_ID,
      generation: 1,
      revision: 5,
    });
  });
});
