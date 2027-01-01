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
const pendingReminderSends: ((messageId: number | undefined) => void)[] = [];
let releaseMembershipProbe: ((present: boolean | undefined) => void) | undefined;
let releaseAdminFetch: ((admins: { status: "administrator"; user: { id: number; is_bot: boolean } }[]) => void) | undefined;
let blockNextDeleteOutcome: boolean = false;
let releaseDeleteOutcome: ((outcome: "deleted") => void) | undefined;

const sendMessage = mock((_params: unknown): Promise<number | undefined> =>
  new Promise<number | undefined>((resolve: (value: number | undefined) => void): void => {
    releaseReminderSend = resolve;
    pendingReminderSends.push(resolve);
  })
);
const deleteMessage = mock(async (_chatId: number, messageId: number): Promise<boolean> => {
  deletedMessageIds.push(messageId);
  return true;
});
const deleteMessageWithOutcome = mock((_chatId: number, messageId: number): Promise<"deleted"> => {
  deletedMessageIds.push(messageId);
  if (blockNextDeleteOutcome) {
    blockNextDeleteOutcome = false;
    return new Promise<"deleted">((resolve: (value: "deleted") => void): void => {
      releaseDeleteOutcome = resolve;
    });
  }
  return Promise.resolve("deleted");
});
const getChatAdministrators = mock((): Promise<{ status: "administrator"; user: { id: number; is_bot: boolean } }[]> =>
  new Promise((resolve): void => {
    releaseAdminFetch = resolve;
  })
);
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
  deleteMessageWithOutcome,
  probeChatMembership,
  kickChatMemberWithOutcome,
  telegramApi: { kind: "worker-api", getChatAdministrators },
}));
mock.module("../../../packages/workers/antiRaid/mainThreadRequests", () => ({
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
  verificationSessionIds,
} = await import("../../../packages/cache/workers/antiRaid/verification");
const { adminFetches, chatAdmins, pendingAdminChangesDuringFetch } = await import("../../../packages/cache/workers/antiRaid/admins");
const { joinWindows, lockdownEntries } = await import("../../../packages/cache/workers/antiRaid/lockdown");
const { antiRaidInFlightTasks } = await import("../../../packages/cache/workers/antiRaid/tasks");

async function settleTasks(): Promise<void> {
  while (antiRaidInFlightTasks.size > 0) await settleTestBatch([...antiRaidInFlightTasks]);
}

beforeEach((): void => {
  stopVerificationRuntime();
  stopLockdownRuntime();
  resetWorkerChatKind();
  antiRaidInFlightTasks.clear();
  postedEvents.length = 0;
  deletedMessageIds.length = 0;
  releaseReminderSend = undefined;
  pendingReminderSends.length = 0;
  releaseMembershipProbe = undefined;
  releaseAdminFetch = undefined;
  blockNextDeleteOutcome = false;
  releaseDeleteOutcome = undefined;
  adminFetches.clear();
  chatAdmins.clear();
  pendingAdminChangesDuringFetch.clear();
  sendMessage.mockClear();
  deleteMessage.mockClear();
  deleteMessageWithOutcome.mockClear();
  getChatAdministrators.mockClear();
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

  test("checkingInviter 在途 getChatAdministrators 期间关闭会话：令牌失效，拉人者查询返回后不再恢复状态或踢人", async (): Promise<void> => {
    adoptVerifications({
      type: "adoptVerifications",
      generation: 1,
      verifications: [{
        chatId: CHAT_ID,
        userId: USER_ID,
        generation: 1,
        revision: 2,
        phase: "checkingInviter",
        label: "被拉入用户",
        isBot: false,
        trackedMessageTimes: [],
        announcementMessageId: 303,
        reminderMessageId: 503,
        replyReminderRequested: false,
        reminderSuperseded: true,
        joinedAt: Date.now() - 120_000,
        expiresAt: Date.now() - 1_000,
        invitedBy: 9001,
        terminalInviterId: 9001,
      }],
      sessionIds: [6],
    });
    expect(verificationEntries.get(KEY)?.state.kind).toBe("checkingInviter");

    // 落盘回执启动 recheckInviter 副作用并在 getChatAdministrators 处挂起。
    handleVerificationPersisted({
      type: "verificationPersisted",
      key: KEY,
      generation: 1,
      revision: 2,
    });
    await Bun.sleep(0);
    expect(getChatAdministrators).toHaveBeenCalledTimes(1);

    closeVerificationSession(CHAT_ID, USER_ID, 6);
    expect(verificationEntries.has(KEY)).toBeFalse();
    expect(postedEvents).toContainEqual({
      type: "verificationDelete",
      chatId: CHAT_ID,
      userId: USER_ID,
      generation: 1,
      revision: 3,
    });

    // 管理员列表稍后返回（拉人者不是管理员），因旧令牌已失效，不得新建 pending 或发起踢人。
    releaseAdminFetch!([]);
    await settleTasks();
    expect(verificationEntries.has(KEY)).toBeFalse();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(deletedMessageIds).toEqual(expect.arrayContaining([303, 503]));
  });

  test("expelling 在途删消息或成员探测期间关闭会话：令牌失效，中止后续踢人", async (): Promise<void> => {
    blockNextDeleteOutcome = true;
    adoptVerifications({
      type: "adoptVerifications",
      generation: 2,
      verifications: [{
        chatId: CHAT_ID,
        userId: USER_ID,
        generation: 2,
        revision: 3,
        phase: "expelling",
        label: "超时待踢",
        isBot: false,
        trackedMessageTimes: [],
        announcementMessageId: 304,
        reminderMessageId: 305,
        replyReminderRequested: false,
        reminderSuperseded: true,
        joinedAt: Date.now() - 120_000,
        expiresAt: Date.now() - 1_000,
        expelReason: "timeout",
      }],
      sessionIds: [7],
      resumePersistedTerminals: true,
    });
    await Bun.sleep(0);
    expect(verificationEntries.get(KEY)?.state.kind).toBe("expelling");
    expect(deleteMessageWithOutcome).toHaveBeenCalledTimes(1);

    closeVerificationSession(CHAT_ID, USER_ID, 7);
    expect(verificationEntries.has(KEY)).toBeFalse();
    expect(postedEvents).toContainEqual({
      type: "verificationDelete",
      chatId: CHAT_ID,
      userId: USER_ID,
      generation: 2,
      revision: 4,
    });

    // 解锁挂起的删消息，令牌失效后绝不继续探测成员或调用 kickChatMemberWithOutcome。
    releaseDeleteOutcome!("deleted");
    await settleTasks();
    expect(probeChatMembership).not.toHaveBeenCalled();
    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(deletedMessageIds).toEqual(expect.arrayContaining([304, 305]));
  });

  test("带过期 sessionId 的 closeVerificationSession 不误关新一次入群会话，匹配当前 sessionId 才关闭", async (): Promise<void> => {
    handleJoinEvent({
      type: "join",
      chatId: CHAT_ID,
      member: { id: USER_ID, first_name: "首次入群" },
      announcementMessageId: 310,
    }, dispatchVerification);
    const firstSessionId: number | undefined = verificationSessionIds.get(KEY);
    expect(firstSessionId).toBeDefined();

    // 成员离群后再次入群，生成新 sessionId。
    dispatchVerification(CHAT_ID, USER_ID, { type: "left" });
    handleJoinEvent({
      type: "join",
      chatId: CHAT_ID,
      member: { id: USER_ID, first_name: "再次入群" },
      announcementMessageId: 311,
    }, dispatchVerification);
    const secondSessionId: number | undefined = verificationSessionIds.get(KEY);
    expect(secondSessionId).toBeDefined();
    expect(secondSessionId).not.toBe(firstSessionId);
    postedEvents.length = 0;

    // 旧 sessionId 关闭请求必须被忽略，当前会话保持存活。
    closeVerificationSession(CHAT_ID, USER_ID, firstSessionId);
    expect(verificationEntries.get(KEY)?.state.kind).toBe("pending");
    expect(verificationSessionIds.get(KEY)).toBe(secondSessionId);
    expect(postedEvents).toEqual([]);

    // 携带当前 sessionId 才真正关闭会话。
    closeVerificationSession(CHAT_ID, USER_ID, secondSessionId);
    expect(verificationEntries.has(KEY)).toBeFalse();
    expect(verificationSessionIds.has(KEY)).toBeFalse();
    expect(postedEvents.some((event: AntiRaidWorkerEvent): boolean =>
      event.type === "verificationDelete" && event.userId === USER_ID
    )).toBeTrue();

    while (pendingReminderSends.length > 0) {
      pendingReminderSends.shift()!(511);
    }
    await settleTasks();
  });

  test("adoptVerifications 接管前优先消费匹配的 pendingClosures：不发提醒、不启终态踢人，不匹配项照常接管", async (): Promise<void> => {
    const now: number = Date.now();
    adoptVerifications({
      type: "adoptVerifications",
      generation: 3,
      verifications: [
        // 1) 已过期的 pending + 匹配 pendingClosure：接管前关闭，绝不转入 expelling/踢人。
        {
          chatId: CHAT_ID,
          userId: 101,
          generation: 3,
          revision: 2,
          phase: "pending",
          label: "已过期待关",
          isBot: false,
          trackedMessageTimes: [],
          announcementMessageId: 410,
          reminderMessageId: 411,
          replyReminderRequested: false,
          reminderSuperseded: false,
          joinedAt: now - 120_000,
          expiresAt: now - 1_000,
        },
        // 2) 未发提醒的 pending + 匹配 pendingClosure：接管前关闭，绝不补发提醒。
        {
          chatId: CHAT_ID,
          userId: 102,
          generation: 3,
          revision: 4,
          phase: "pending",
          label: "未提醒待关",
          isBot: false,
          trackedMessageTimes: [],
          announcementMessageId: 412,
          replyReminderRequested: false,
          reminderSuperseded: false,
          joinedAt: now - 1_000,
          expiresAt: now + 60_000,
        },
        // 3) 终态 kickPending + 匹配 pendingClosure：即便 resumePersistedTerminals=true 也绝不踢人。
        {
          chatId: CHAT_ID,
          userId: 103,
          generation: 3,
          revision: 5,
          phase: "kickPending",
          label: "终态待关",
          isBot: false,
          trackedMessageTimes: [],
          announcementMessageId: 413,
          replyReminderRequested: false,
          reminderSuperseded: true,
          joinedAt: now - 1_000,
          expiresAt: now - 1_000,
          requestedAt: now - 1_000,
        },
        // 4) sessionId 不匹配的 pending：忽略陈旧 closure，照常接管。
        {
          chatId: CHAT_ID,
          userId: 104,
          generation: 3,
          revision: 1,
          phase: "pending",
          label: "新会话保留",
          isBot: false,
          trackedMessageTimes: [],
          reminderMessageId: 414,
          replyReminderRequested: false,
          reminderSuperseded: false,
          joinedAt: now - 1_000,
          expiresAt: now + 60_000,
        },
      ],
      sessionIds: [21, 22, 23, 25],
      pendingClosures: [
        { chatId: CHAT_ID, userId: 101, sessionId: 21 },
        { chatId: CHAT_ID, userId: 102, sessionId: 22 },
        { chatId: CHAT_ID, userId: 103, sessionId: 23 },
        { chatId: CHAT_ID, userId: 104, sessionId: 24 },
      ],
      resumePersistedTerminals: true,
    });
    await settleTasks();

    expect(verificationEntries.has(`${CHAT_ID}:101`)).toBeFalse();
    expect(verificationEntries.has(`${CHAT_ID}:102`)).toBeFalse();
    expect(verificationEntries.has(`${CHAT_ID}:103`)).toBeFalse();
    expect(verificationEntries.get(`${CHAT_ID}:104`)?.state.kind).toBe("pending");
    expect(verificationSessionIds.get(`${CHAT_ID}:104`)).toBe(25);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(probeChatMembership).not.toHaveBeenCalled();
    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(deletedMessageIds).toEqual(expect.arrayContaining([410, 411, 412, 413]));
    expect(deletedMessageIds).not.toContain(414);
    expect(postedEvents).toEqual([
      { type: "verificationDelete", chatId: CHAT_ID, userId: 101, generation: 3, revision: 3 },
      { type: "verificationDelete", chatId: CHAT_ID, userId: 102, generation: 3, revision: 5 },
      { type: "verificationDelete", chatId: CHAT_ID, userId: 103, generation: 3, revision: 6 },
    ]);

    // 新入群的 sessionId 必须严格高于接管与待关闭中的最大 sessionId（25）。
    handleJoinEvent({
      type: "join",
      chatId: CHAT_ID,
      member: { id: 105, first_name: "新成员" },
    }, dispatchVerification);
    expect(verificationSessionIds.get(`${CHAT_ID}:105`)).toBeGreaterThan(25);
    releaseReminderSend!(512);
    await settleTasks();
  });
});
