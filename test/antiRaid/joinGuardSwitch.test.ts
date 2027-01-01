import type { FlushResult } from "../../packages/types/lifecycle";
import { diskIOStub } from "../helpers/diskIOMock";
import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { loggerStub } from "../helpers/loggerMock";
import type { Message } from "grammy/types";
import type { AntiRaidWorkerMessage } from "../../packages/types/antiRaid/protocol";
import type { AdDetectionMessageContext } from
  "../../packages/types/antiRaid/adDetect";
import type { DiskBusinessMessage, AdSampleDiskMessage, AiCacheUsageDiskMessage } from "../../packages/types/diskIO";
import { identityFieldView } from "../helpers/identityCacheView";
import type { IdentityFieldView } from "../helpers/identityCacheView";

const whitelistField: IdentityFieldView<"whitelist"> = identityFieldView("whitelist");
const blocklistField: IdentityFieldView<"blocklist"> = identityFieldView("blocklist");

/**
 * `/antiraid` 开关在主线程投递侧的边界（见 antiRaid/updateIngress.ts）。
 *
 * 关掉的只有入群验证与防冲群私密模式这一条链路；同样跑在 Anti-Raid Worker 里的
 * 黑名单秒踢、广告检测、防刷屏计数，以及 `/batch_kick` 依赖的入群日志不受这道
 * 开关影响。
 */

/** 测试观察业务写入与诊断消息。 */
type TestDiskMessage = DiskBusinessMessage | AdSampleDiskMessage | AiCacheUsageDiskMessage;

const workerPosts: AntiRaidWorkerMessage[] = [];
const diskPosts: TestDiskMessage[] = [];
const answeredCallbacks: { callbackQueryId: string; text?: string }[] = [];
const temporaryAdBypassActivityMessages: Message[] = [];
const temporaryAdBypassActivityTimes: number[] = [];
/** 逐用例可改的群状态；缺省是「已接管、已开防刷屏、未开入群守卫」。 */
const chatState: Record<string, boolean> = {};
const unmanagedChatIds: Set<number> = new Set<number>();

mock.module("../../packages/infra/logger", () => ({
  logger: loggerStub(),
}));
mock.module("../../packages/infra/storage/stateStore", () => ({
  flushStateToDisk: async (): Promise<FlushResult> => "flushed",
}));
mock.module("../../packages/infra/chatStateStorage", () => ({
  clearChatStateField: (): boolean => false,
  disableChatStateSwitch: (): boolean => false,
  getChatState: (chatId: number) => unmanagedChatIds.has(chatId)
    ? { ...chatState, isInitEnabled: false }
    : chatState,
  getChatStateCache: () => new Map(),
  getOrCreateChatState: () => ({}),
  persistChatState: async (): Promise<void> => {},
  saveChatStateInBackground: (): void => {},
}));
const realMessages = await import("../../packages/infra/telegram/actions/messages");
const realMessageLifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");
mock.module("../../packages/infra/telegram/actions/messages", () => ({
  ...realMessages,
  answerCallbackQuery: async (params: { callbackQueryId: string; text?: string }): Promise<boolean> => {
    answeredCallbacks.push(params);
    return true;
  },
  sendMessage: async (): Promise<number | undefined> => undefined,
}));
mock.module("../../packages/infra/telegram/actions/messageLifecycle", () => ({
  ...realMessageLifecycle,
  deleteMessageAfter: (): void => {},
  deleteMessageWithOutcome: async (): Promise<"deleted"> => "deleted",
}));
mock.module("../../packages/infra/telegram/client", () => ({
  installTelegramApi: (): void => {},
  logApiError: (): void => {},
  telegramApi: { kind: "guard-api" },
}));
/**
 * 机器人在本群的管理员判定：`undefined` 逼 ingress 退回一次现查
 * （resolveBotAdminStatus），其余值走同步快路径。默认是已确证的管理员。
 */
const botAdminStatus: { cached: boolean | undefined; resolved: boolean } = { cached: true, resolved: true };
/** 收到别人的 chat_member 更新时按群记下「机器人此刻是管理员」。 */
const markBotAdminObserved = mock(async (_chatId: number): Promise<void> => {});
mock.module("../../packages/infra/botAdmin", () => ({
  resolveBotAdminStatus: async (): Promise<boolean> => botAdminStatus.resolved,
  // ingress 的同步快路径读它；未确证时返回 undefined 才会退回上面那次现查。
  cachedBotAdminStatus: (): boolean | undefined => botAdminStatus.cached,
  markBotAdminObserved,
  botChatPermissionsIn: async (): Promise<undefined> => undefined,
  registerBotPermissionObserver: (): void => {},
  botCanDeleteMessagesIn: (): true => true,
  botCanRestrictMembersIn: (): true => true,
}));
mock.module("../../packages/infra/supervisedWorker", () => ({
  superviseWorker: () => ({
    init(): void {},
    post: (message: AntiRaidWorkerMessage): boolean => {
      workerPosts.push(message);
      return true;
    },
    terminate: async (): Promise<void> => {},
  }),
}));
mock.module("../../packages/infra/diskIO", () => (diskIOStub({
  flushDiskIO: async (): Promise<FlushResult> => "flushed",
  flushDiskIODomain: async (): Promise<{ result: FlushResult }> => ({ result: "flushed" }),
  onDiskIORespawn: (): void => {},
  postDiskIO: (message: TestDiskMessage): boolean => {
    diskPosts.push(message);
    return true;
  },
  postDiskIODiagnostic: (message: TestDiskMessage): boolean => {
    diskPosts.push(message);
    return true;
  },
})));
mock.module("../../packages/antiRaid/temporaryAdBypass", () => ({
  recordEligibleTemporaryAdBypassActivity(
    options: AdDetectionMessageContext
  ): boolean {
    temporaryAdBypassActivityMessages.push(options.message);
    temporaryAdBypassActivityTimes.push(options.now);
    return true;
  },
}));

const {
  handleAntiRaidMessageIngress: handleAntiRaidMessageIngressWithState,
  handleChatMemberUpdate,
  handleVerificationCallback,
} = await import("../../packages/antiRaid");
const { getChatState } = await import("../../packages/infra/chatStateStorage");

/** 与前置链一致：按消息所在群读一次群状态快照，再交给入群守卫 ingress。 */
function handleAntiRaidMessageIngress(message: Message, botId: number): boolean | Promise<boolean> {
  return handleAntiRaidMessageIngressWithState(message, botId, getChatState(message.chat.id));
}

const { runWithUpdateAbortSignal, updateNow } = await import("../../packages/infra/updateContext");
const { chatIsSupergroupById } = await import("../../packages/cache/main/antiRaid/chatKind");
const { replayChatKinds } = await import("../../packages/antiRaid/workerBridge/replay");
const { STATE_MANAGED_CHAT_LIMIT } = await import("../../packages/consts/storage");
const { clearActiveVerificationSnapshots } = await import("../../packages/cache/main/antiRaid/verificationMirror");
const { DEFAULT_WHITELIST_PERMISSIONS } = await import("../../packages/consts/whitelist");

/** 一条「从不在群里变成群成员」的 chat_member 更新。 */
function joinUpdate(userId: number): never {
  return {
    chatMember: {
      chat: { id: -1001, type: "supergroup" },
      from: { id: 5, is_bot: false, first_name: "Inviter" },
      old_chat_member: { status: "left", user: { id: userId, is_bot: false, first_name: "Zako" } },
      new_chat_member: { status: "member", user: { id: userId, is_bot: false, first_name: "Zako" } },
      date: 1,
    },
    me: { id: 999 },
  } as never;
}

/** 一条「非匿名管理员被降回普通成员」的 chat_member 更新。 */
function demoteUpdate(userId: number): never {
  return {
    chatMember: {
      chat: { id: -1001, type: "supergroup" },
      from: { id: 5, is_bot: false, first_name: "Owner" },
      old_chat_member: {
        status: "administrator",
        is_anonymous: false,
        user: { id: userId, is_bot: false, first_name: "ExAdmin" },
      },
      new_chat_member: { status: "member", user: { id: userId, is_bot: false, first_name: "ExAdmin" } },
      date: 3,
    },
    me: { id: 999 },
  } as never;
}

/** 一条「群成员变成已离开」的 chat_member 更新。 */
function leaveUpdate(userId: number): never {
  return {
    chatMember: {
      chat: { id: -1001, type: "supergroup" },
      from: { id: userId, is_bot: false, first_name: "Zako" },
      old_chat_member: { status: "member", user: { id: userId, is_bot: false, first_name: "Zako" } },
      new_chat_member: { status: "left", user: { id: userId, is_bot: false, first_name: "Zako" } },
      date: 2,
    },
    me: { id: 999 },
  } as never;
}

function typesOf(): string[] {
  return workerPosts.map((message): string => message.type);
}

beforeEach(() => {
  workerPosts.length = 0;
  markBotAdminObserved.mockClear();
  diskPosts.length = 0;
  answeredCallbacks.length = 0;
  temporaryAdBypassActivityMessages.length = 0;
  temporaryAdBypassActivityTimes.length = 0;
  blocklistField.clear();
  whitelistField.clear();
  clearActiveVerificationSnapshots();
  chatIsSupergroupById.clear();
  unmanagedChatIds.clear();
  for (const key of Object.keys(chatState)) delete chatState[key];
  chatState.isInitEnabled = true;
  chatState.isFloodControlEnabled = true;
  botAdminStatus.cached = true;
  botAdminStatus.resolved = true;
});

describe("入群守卫开关（主线程投递侧）", () => {
  test("别人的 chat_member 更新先记下机器人在本群是管理员，机器人自身的更新不记", async () => {
    await handleChatMemberUpdate(joinUpdate(42));
    expect(markBotAdminObserved.mock.calls).toEqual([[-1001]]);

    markBotAdminObserved.mockClear();
    await handleChatMemberUpdate(joinUpdate(999));
    expect(markBotAdminObserved).not.toHaveBeenCalled();
  });

  test("关着时不投 join/left", async () => {
    await handleChatMemberUpdate(joinUpdate(42));
    await handleChatMemberUpdate(leaveUpdate(42));

    expect(typesOf()).not.toContain("join");
    expect(typesOf()).not.toContain("left");
  });

  test("关着时邀请者豁免变更照投：这条不受开关管", async () => {
    // applyAdminChange 只改管理员缓存（workers/antiRaid/adminCache.ts），不碰状态机。
    await handleChatMemberUpdate(demoteUpdate(7));

    expect(workerPosts).toContainEqual(expect.objectContaining({
      type: "adminsChanged",
      chatId: -1001,
      userId: 7,
      role: "none",
    }));
  });

  test("机器人升降管理员不投邀请者豁免变更：机器人按普通成员处理", async () => {
    const promote = demoteUpdate(8) as unknown as {
      chatMember: {
        old_chat_member: { status: string; user: { is_bot: boolean } };
        new_chat_member: { status: string; is_anonymous?: boolean; user: { is_bot: boolean } };
      };
    };
    promote.chatMember.old_chat_member = { status: "member", user: { ...promote.chatMember.old_chat_member.user, is_bot: true } };
    promote.chatMember.new_chat_member = {
      status: "administrator",
      is_anonymous: false,
      user: { ...promote.chatMember.new_chat_member.user, is_bot: true },
    };

    await handleChatMemberUpdate(promote as never);

    expect(workerPosts).not.toContainEqual(expect.objectContaining({ type: "adminsChanged" }));
  });

  test("匿名真人管理员升降级同样投递 adminsChanged", async () => {
    await handleChatMemberUpdate({
      chatMember: {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 5, is_bot: false, first_name: "Owner" },
        old_chat_member: { status: "member", user: { id: 70, is_bot: false, first_name: "AnonAdmin" } },
        new_chat_member: {
          status: "administrator",
          is_anonymous: true,
          user: { id: 70, is_bot: false, first_name: "AnonAdmin" },
        },
        date: 1,
      },
      me: { id: 999 },
    } as never);

    expect(workerPosts).toContainEqual({
      type: "adminsChanged",
      chatId: -1001,
      userId: 70,
      role: "anonymousHumanAdmin",
    });
  });

  test("广告单开而入群守卫关闭时，离群仅投 adMemberLeft 且不投验证 left", async () => {
    chatState.isAdDetectEnabled = true;
    chatState.isAntiRaidEnabled = false;

    await handleChatMemberUpdate(leaveUpdate(42));
    expect(typesOf()).not.toContain("left");
    expect(workerPosts).toContainEqual({
      type: "adMemberLeft",
      chatId: -1001,
      userId: 42,
    });

    workerPosts.length = 0;
    const syncResult: boolean | Promise<boolean> = handleAntiRaidMessageIngress({
      chat: { id: -1001, type: "supergroup" },
      message_id: 90,
      date: 1,
      left_chat_member: { id: 43, is_bot: false, first_name: "Leaver" },
    } as never, 999);
    expect(syncResult).toBeFalse();
    expect(typesOf()).not.toContain("left");
    expect(workerPosts).toContainEqual({
      type: "adMemberLeft",
      chatId: -1001,
      userId: 43,
    });
  });

  test("双开关同开时管理员（含机器人管理员）入群发送 adJoinAdminExempt，且离群同时投递 left 与 adMemberLeft", async () => {
    chatState.isAdDetectEnabled = true;
    chatState.isAntiRaidEnabled = true;

    // 机器人管理员入群：不发 adminsChanged，不发 adJoinCandidate，但发送 join(exempt:true) 与 adJoinAdminExempt
    await handleChatMemberUpdate({
      chatMember: {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 5, is_bot: false, first_name: "Owner" },
        old_chat_member: { status: "left", user: { id: 54, is_bot: true, first_name: "管理机器人" } },
        new_chat_member: { status: "administrator", user: { id: 54, is_bot: true, first_name: "管理机器人" } },
        date: 1,
      },
      me: { id: 999 },
    } as never);
    expect(workerPosts).not.toContainEqual(expect.objectContaining({ type: "adminsChanged" }));
    expect(workerPosts).not.toContainEqual(expect.objectContaining({ type: "adJoinCandidate" }));
    expect(workerPosts).toContainEqual(expect.objectContaining({
      type: "adJoinAdminExempt",
      chatId: -1001,
      senderId: 54,
    }));
    expect(workerPosts).toContainEqual(expect.objectContaining({
      type: "join",
      chatId: -1001,
      exempt: true,
    }));

    // 匿名真人管理员切为非匿名管理员，再降为普通成员：每次三态角色跃迁均投递 adminsChanged
    workerPosts.length = 0;
    await handleChatMemberUpdate({
      chatMember: {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 5, is_bot: false, first_name: "Owner" },
        old_chat_member: { status: "administrator", is_anonymous: true, user: { id: 71, is_bot: false, first_name: "Anon" } },
        new_chat_member: { status: "administrator", is_anonymous: false, user: { id: 71, is_bot: false, first_name: "Anon" } },
        date: 2,
      },
      me: { id: 999 },
    } as never);
    expect(workerPosts).toContainEqual({
      type: "adminsChanged",
      chatId: -1001,
      userId: 71,
      role: "inviterExemptAdmin",
    });

    // 双开关同开时离群：同时投递 left 与 adMemberLeft
    workerPosts.length = 0;
    await handleChatMemberUpdate(leaveUpdate(42));
    expect(workerPosts).toContainEqual({ type: "left", chatId: -1001, userId: 42 });
    expect(workerPosts).toContainEqual({ type: "adMemberLeft", chatId: -1001, userId: 42 });

    workerPosts.length = 0;
    const result: boolean = await handleAntiRaidMessageIngress({
      chat: { id: -1001, type: "supergroup" },
      message_id: 91,
      date: 3,
      left_chat_member: { id: 43, is_bot: false, first_name: "Leaver" },
    } as never, 999);
    expect(result).toBeFalse();
    expect(workerPosts).toContainEqual({ type: "left", chatId: -1001, userId: 43 });
    expect(workerPosts).toContainEqual({ type: "adMemberLeft", chatId: -1001, userId: 43 });
  });

  test("开着时照常投 join/left", async () => {
    chatState.isAntiRaidEnabled = true;

    await handleChatMemberUpdate(joinUpdate(42));
    await handleChatMemberUpdate(leaveUpdate(42));

    expect(typesOf()).toContain("join");
    expect(typesOf()).toContain("left");
  });

  test("关着时入群日志照记：那是 /batch_kick 的依据，不归这道开关管", async () => {
    await handleChatMemberUpdate(joinUpdate(42));

    expect(diskPosts).toContainEqual(expect.objectContaining({
      type: "joinLog",
      chatId: -1001,
      userId: 42,
    }));
  });

  test("关着时黑名单照样秒踢，但这次入群不计进反刷群窗口", async () => {
    blocklistField.set(42, {
      blockedAt: "2026/08/06 00:00:00",
      meta: { firstName: "Zako", lastName: "", username: "" },
    });

    await handleChatMemberUpdate(joinUpdate(42));

    const removal: AntiRaidWorkerMessage | undefined =
      workerPosts.find((message): boolean => message.type === "removeBlockedMembers");
    expect(removal).toBeDefined();
    // 守卫关着时不记入私密模式滑动窗口，joinedAt 为 undefined。
    expect(removal).toMatchObject({ chatId: -1001, userIds: [42], joinedAt: undefined });
    expect(typesOf()).not.toContain("join");
  });

  test("关着时不投验证用的 message，刷屏计数照投", async () => {
    await handleAntiRaidMessageIngress({
      chat: { id: -1001, type: "supergroup" },
      message_id: 9,
      from: { id: 42, is_bot: false, first_name: "Zako" },
      message_thread_id: 3,
      text: "hi",
    } as never, 999);

    expect(typesOf()).not.toContain("message");
    expect(typesOf()).toContain("floodCandidate");
  });

  test("稳定态普通群消息同步返回 false，不为每条群消息分配 Promise", () => {
    // 管理员身份已确证（cachedBotAdminStatus 命中）、无黑名单频道身份、非服务
    // 消息、待验证镜像为空时，整条判定同步返回（对应 app/registerHandlers.ts
    // 的 claimOrContinue 快路径）。
    const started: boolean | Promise<boolean> = handleAntiRaidMessageIngress({
      chat: { id: -1001, type: "supergroup" },
      message_id: 11,
      from: { id: 42, is_bot: false, first_name: "Zako" },
      text: "普通群消息",
    } as never, 999);

    expect(started).toBe(false);
    // 同步返回不等于跳过投递：刷屏计数照样在同一次调用里投出去。
    expect(typesOf()).toContain("floodCandidate");
  });

  test("只有用户内容消息进入临时广告免检累计，平台服务事件全部跳过", () => {
    chatState.isAdDetectEnabled = true;
    const contentMessages: readonly Partial<Message>[] = [
      { text: "text" },
      { photo: [] },
      { sticker: {} as never },
      { paid_media: {} as never },
      { checklist: {} as never },
    ];
    const serviceMessages: readonly Partial<Message>[] = [
      { pinned_message: {} as never },
      { new_chat_title: "新标题" },
      { forum_topic_created: {} as never },
      { video_chat_started: {} as never },
      { successful_payment: {} as never },
      { giveaway: {} as never },
    ];
    let messageId: number = 100;
    for (const content of contentMessages) {
      handleAntiRaidMessageIngress({
        chat: { id: -1001, type: "supergroup" },
        message_id: messageId++,
        date: 1,
        from: { id: 42, is_bot: false, first_name: "Zako" },
        ...content,
      } as Message, 999);
    }
    for (const service of serviceMessages) {
      handleAntiRaidMessageIngress({
        chat: { id: -1001, type: "supergroup" },
        message_id: messageId++,
        date: 1,
        from: { id: 42, is_bot: false, first_name: "Zako" },
        ...service,
      } as Message, 999);
    }

    expect(temporaryAdBypassActivityMessages).toHaveLength(contentMessages.length);
    expect(temporaryAdBypassActivityMessages.map(
      (message: Message): number => message.message_id
    )).toEqual([100, 101, 102, 103, 104]);
  });

  test("同一条 update 只读一次墙钟，累计上下文与刷屏投递共用那一个时刻", async () => {
    chatState.isAdDetectEnabled = true;
    const now: number = 1_800_000_000_000;
    const nowSpy: ReturnType<typeof spyOn> = spyOn(Date, "now")
      .mockReturnValue(now);
    try {
      // bot.handleUpdate 跑在这个作用域内（见 app/updateRunner.ts），广告判定
      // 上下文与刷屏候选共用 updateNow 同一次读取。
      await runWithUpdateAbortSignal(
        new AbortController().signal,
        async (): Promise<void> => {
          await handleAntiRaidMessageIngress({
            chat: { id: -1001, type: "supergroup" },
            message_id: 200,
            date: 1,
            from: { id: 42, is_bot: false, first_name: "Zako" },
            text: "普通群消息",
          } as Message, 999);
        }
      );
      expect(nowSpy).toHaveBeenCalledTimes(1);
      expect(temporaryAdBypassActivityTimes).toEqual([now]);
      const flood: AntiRaidWorkerMessage | undefined = workerPosts.find(
        (message: AntiRaidWorkerMessage): boolean => message.type === "floodCandidate"
      );
      expect(flood).toEqual({
        type: "floodCandidate",
        chatId: -1001,
        userId: 42,
        observedAt: now,
        name: "Zako",
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  test("刷屏关闭或普通群跳过候选，仍为后续流水线保留本条时刻", async () => {
    const now: number = 1_800_000_000_001;
    const nowSpy: ReturnType<typeof spyOn> = spyOn(Date, "now").mockReturnValue(now);
    try {
      for (const scenario of [
        { chatType: "supergroup", floodEnabled: false, expectedCandidate: false },
        { chatType: "group", floodEnabled: true, expectedCandidate: false },
        { chatType: "supergroup", floodEnabled: true, expectedCandidate: true },
      ] as const) {
        workerPosts.length = 0;
        chatState.isFloodControlEnabled = scenario.floodEnabled;
        await runWithUpdateAbortSignal(new AbortController().signal, async (): Promise<void> => {
          await handleAntiRaidMessageIngress({
            chat: { id: -1001, type: scenario.chatType },
            message_id: 201,
            date: 1,
            from: { id: 42, is_bot: false, first_name: "Zako" },
            text: "普通群消息",
          } as Message, 999);
          expect(updateNow()).toBe(now);
        });
        expect(typesOf().includes("floodCandidate")).toBe(scenario.expectedCandidate);
      }
      expect(nowSpy).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test("关着时入群公告照样被吞掉：服务消息本来就不该进复读/AI 流水线", async () => {
    const handled: boolean = await handleAntiRaidMessageIngress({
      chat: { id: -1001, type: "supergroup" },
      message_id: 10,
      from: { id: 5, is_bot: false, first_name: "Inviter" },
      new_chat_members: [{ id: 42, is_bot: false, first_name: "Zako" }],
    } as never, 999);

    expect(handled).toBeTrue();
    expect(typesOf()).not.toContain("join");
  });

  test("关着时旧按钮当场应答，不投给 Worker", async () => {
    await handleVerificationCallback({
      callbackQuery: {
        id: "cb-1",
        data: "verify:42:7",
        from: { id: 7, is_bot: false, first_name: "Clicker" },
        message: { chat: { id: -1001 } },
      },
    } as never);

    expect(answeredCallbacks).toHaveLength(1);
    expect(answeredCallbacks[0]?.callbackQueryId).toBe("cb-1");
    expect(typesOf()).not.toContain("callback");
  });

  test("开着时作答按钮连同所选数值与按钮消息 ID 投给 Worker", async () => {
    chatState.isAntiRaidEnabled = true;

    await handleVerificationCallback({
      callbackQuery: {
        id: "cb-2",
        data: "verify:42:0",
        from: { id: 7, is_bot: false, first_name: "Clicker" },
        message: { chat: { id: -1001 }, message_id: 77 },
      },
    } as never);

    expect(typesOf()).toContain("callback");
    expect(workerPosts).toContainEqual(expect.objectContaining({
      type: "callback",
      action: "self",
      targetUserId: 42,
      answer: 0,
      messageId: 77,
    }));
  });

  test("作答按钮缺选项、选项非规范十进制或「通过」多带一段时当场应答无效，不投给 Worker", async () => {
    chatState.isAntiRaidEnabled = true;

    const malformed: readonly string[] = ["verify:42", "verify:42:", "verify:42:07", "verify:42:-1", "verify:42:1000", "verify:x:3", "approve:42:3"];
    for (const [index, data] of malformed.entries()) {
      await handleVerificationCallback({
        callbackQuery: {
          id: `bad-${index}`,
          data,
          from: { id: 7, is_bot: false, first_name: "Clicker" },
          message: { chat: { id: -1001 }, message_id: 77 },
        },
      } as never);
    }

    expect(answeredCallbacks.map((call): string => call.callbackQueryId)).toEqual(malformed.map((_data, index): string => `bad-${index}`));
    expect(typesOf()).not.toContain("callback");
  });

  test("开启广告检测时，chat_member 与 new_chat_members 与入群守卫并行投递入群名称候选", async () => {
    chatState.isAdDetectEnabled = true;
    chatState.isAntiRaidEnabled = true;

    await handleChatMemberUpdate({
      chatMember: {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 5, is_bot: false, first_name: "Inviter" },
        old_chat_member: { status: "left", user: { id: 42, is_bot: false, first_name: "日入过千", last_name: "加V", username: "spam42" } },
        new_chat_member: { status: "member", user: { id: 42, is_bot: false, first_name: "日入过千", last_name: "加V", username: "spam42" } },
        date: 1,
      },
      me: { id: 999 },
    } as never);

    expect(workerPosts).toContainEqual(expect.objectContaining({
      type: "join",
      chatId: -1001,
      member: expect.objectContaining({ id: 42 }),
    }));
    expect(workerPosts).toContainEqual(expect.objectContaining({
      type: "adJoinCandidate",
      chatId: -1001,
      senderId: 42,
      firstName: "日入过千",
      lastName: "加V",
      username: "spam42",
      announcementMessageId: undefined,
    }));

    workerPosts.length = 0;
    chatState.isAntiRaidEnabled = false;
    const handled: boolean | Promise<boolean> = handleAntiRaidMessageIngress({
      chat: { id: -1001, type: "supergroup" },
      message_id: 88,
      from: { id: 5, is_bot: false, first_name: "Inviter" },
      new_chat_members: [
        { id: 43, is_bot: false, first_name: "兼职日结", last_name: "", username: "job43" },
        { id: 44, is_bot: false, first_name: "   ", last_name: "", username: "ad_username_only" },
      ],
    } as never, 999);
    // 入群守卫关闭且成员未命中黑名单时，同步返回 true 并仅对非空显示名投递 adJoinCandidate。
    expect(handled).toBeTrue();
    expect(workerPosts).toContainEqual(expect.objectContaining({
      type: "adJoinCandidate",
      chatId: -1001,
      senderId: 43,
      firstName: "兼职日结",
      lastName: "",
      username: "job43",
      announcementMessageId: 88,
    }));
    expect(workerPosts.some(
      (message: AntiRaidWorkerMessage): boolean =>
        message.type === "adJoinCandidate" && message.senderId === 44
    )).toBeFalse();
  });

  test("入群名称广告候选跳过黑名单成员、群管理员（含机器人管理员）与受白名单保护身份，但照常检普通机器人成员", async () => {
    chatState.isAdDetectEnabled = true;
    chatState.isAntiRaidEnabled = false;
    blocklistField.set(51, {
      blockedAt: "2026/08/06 00:00:00",
      meta: { firstName: "Blocked", lastName: "", username: "" },
    });
    whitelistField.set(52, {
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: "Vip", lastName: "", username: "" },
    });

    await handleChatMemberUpdate(joinUpdate(51));
    await handleChatMemberUpdate(joinUpdate(52));
    // 人类管理员入群豁免。
    await handleChatMemberUpdate({
      chatMember: {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 5, is_bot: false, first_name: "Owner" },
        old_chat_member: { status: "left", user: { id: 53, is_bot: false, first_name: "广告名管理" } },
        new_chat_member: { status: "administrator", user: { id: 53, is_bot: false, first_name: "广告名管理" } },
        date: 1,
      },
      me: { id: 999 },
    } as never);
    // 机器人管理员同样豁免，避免误拉黑群管理机器人。
    await handleChatMemberUpdate({
      chatMember: {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 5, is_bot: false, first_name: "Owner" },
        old_chat_member: { status: "left", user: { id: 54, is_bot: true, first_name: "管理机器人" } },
        new_chat_member: { status: "administrator", user: { id: 54, is_bot: true, first_name: "管理机器人" } },
        date: 1,
      },
      me: { id: 999 },
    } as never);
    // 以普通成员身份入群的机器人照常送检。
    await handleChatMemberUpdate({
      chatMember: {
        chat: { id: -1001, type: "supergroup" },
        from: { id: 5, is_bot: false, first_name: "Member" },
        old_chat_member: { status: "left", user: { id: 55, is_bot: true, first_name: "广告机器人" } },
        new_chat_member: { status: "member", user: { id: 55, is_bot: true, first_name: "广告机器人" } },
        date: 1,
      },
      me: { id: 999 },
    } as never);

    expect(
      workerPosts
        .filter((message: AntiRaidWorkerMessage): boolean => message.type === "adJoinCandidate")
        .map((message: AntiRaidWorkerMessage): number =>
          message.type === "adJoinCandidate" ? message.senderId : -1
        )
    ).toEqual([55]);
  });

  test("「通过」按钮按前缀投成 approve，其它前缀的回调不认领", async () => {
    chatState.isAntiRaidEnabled = true;

    await handleVerificationCallback({
      callbackQuery: {
        id: "cb-3",
        data: "approve:42",
        from: { id: 900, is_bot: false, first_name: "Admin" },
        message: { chat: { id: -1001 } },
      },
    } as never);
    await handleVerificationCallback({
      callbackQuery: {
        id: "cb-4",
        data: "qa_page:1",
        from: { id: 900, is_bot: false, first_name: "Admin" },
        message: { chat: { id: -1001 } },
      },
    } as never);

    expect(workerPosts.filter((message): boolean => message.type === "callback")).toEqual([
      expect.objectContaining({ type: "callback", action: "approve", targetUserId: 42, callbackQueryId: "cb-3" }),
    ]);
    expect(workerPosts.find((message): boolean => message.type === "callback")).not.toHaveProperty("answer");
    expect(answeredCallbacks).toHaveLength(0);
  });
});

describe("机器人不是本群管理员时的投递门禁", () => {
  /** 一条普通群消息；new_chat_members 为真时是入群公告。 */
  function groupMessage(overrides: Record<string, unknown> = {}): never {
    return {
      message_id: 11,
      date: 1,
      chat: { id: -1001, type: "supergroup" },
      from: { id: 42, is_bot: false, first_name: "Zako" },
      text: "喵",
      ...overrides,
    } as never;
  }

  test("容量已满时拒绝的 /init 群不占群类型镜像，Worker 重建只重放受管群", async () => {
    botAdminStatus.cached = false;
    for (let index: number = 0; index < STATE_MANAGED_CHAT_LIMIT; index += 1) {
      await handleAntiRaidMessageIngress(groupMessage({
        chat: { id: -1000 - index, type: "supergroup" },
      }), 999);
    }
    for (let index: number = 0; index < 100; index += 1) {
      const chatId: number = -2000 - index;
      unmanagedChatIds.add(chatId);
      await handleAntiRaidMessageIngress(groupMessage({
        chat: { id: chatId, type: "supergroup" },
        text: "/init enable",
      }), 999);
    }

    expect(chatIsSupergroupById.size).toBe(STATE_MANAGED_CHAT_LIMIT);
    const replayed: AntiRaidWorkerMessage[] = [];
    expect(replayChatKinds((message: AntiRaidWorkerMessage): boolean => {
      replayed.push(message);
      return true;
    })).toBeTrue();
    expect(replayed).toHaveLength(STATE_MANAGED_CHAT_LIMIT);
    expect(replayed.some((message: AntiRaidWorkerMessage): boolean => message.type === "chatKind" && message.chatId === -2000)).toBeFalse();
  });

  test("已接管普通群升级后按新类型更新镜像", async () => {
    botAdminStatus.cached = false;
    await handleAntiRaidMessageIngress(groupMessage({ chat: { id: -1001, type: "group" } }), 999);
    await handleAntiRaidMessageIngress(groupMessage(), 999);

    expect(chatIsSupergroupById.get(-1001)).toBeTrue();
    expect(workerPosts.filter((message: AntiRaidWorkerMessage): boolean => message.type === "chatKind")).toEqual([
      { type: "chatKind", chatId: -1001, isSupergroup: false },
      { type: "chatKind", chatId: -1001, isSupergroup: true },
    ]);
  });

  test("已确证不是管理员时一条都不投，入群公告仍被吞掉", async () => {
    botAdminStatus.cached = false;
    chatState.isAntiRaidEnabled = true;

    const announcement: boolean = await handleAntiRaidMessageIngress(
      groupMessage({ new_chat_members: [{ id: 43, is_bot: false, first_name: "New" }] }),
      999
    );
    const ordinary: boolean = await handleAntiRaidMessageIngress(groupMessage(), 999);

    expect(announcement).toBeTrue();
    expect(ordinary).toBeFalse();
    // 群类型镜像刻意排在管理员门禁之前，其余一条都不投。
    expect(typesOf()).toEqual(["chatKind"]);
  });

  test("未确证时退回一次现查，现查说不是管理员同样不投", async () => {
    botAdminStatus.cached = undefined;
    botAdminStatus.resolved = false;
    chatState.isAntiRaidEnabled = true;

    const announcement: boolean = await handleAntiRaidMessageIngress(
      groupMessage({ new_chat_members: [{ id: 43, is_bot: false, first_name: "New" }] }),
      999
    );

    expect(announcement).toBeTrue();
    expect(typesOf()).toEqual(["chatKind"]);
  });

  test("未确证但现查说是管理员时照常走投递段", async () => {
    botAdminStatus.cached = undefined;
    botAdminStatus.resolved = true;
    chatState.isAntiRaidEnabled = true;

    await handleAntiRaidMessageIngress(
      groupMessage({ new_chat_members: [{ id: 43, is_bot: false, first_name: "New" }] }),
      999
    );

    expect(typesOf()).toContain("join");
  });

  test("私聊消息不进这条链路", async () => {
    expect(await handleAntiRaidMessageIngress(
      groupMessage({ chat: { id: 42, type: "private" } }),
      999
    )).toBeFalse();
    expect(typesOf()).toEqual([]);
  });
});

describe("验证按钮的非法目标", () => {
  async function click(data: string, id: string): Promise<void> {
    await handleVerificationCallback({
      callbackQuery: {
        id,
        data,
        from: { id: 7, is_bot: false, first_name: "Clicker" },
        message: { chat: { id: -1001 } },
      },
    } as never);
  }

  // 目标用户 ID 段覆盖 NaN / 0 / 负数，以及裸 `Number()` 会放行但本 bot 从不生成的非规范写法：
  // 指数、十六进制、前导空白、小数点、正号（见 libs/telegramId.ts 的 parseUserIdArgument）。
  test.each([
    "verify:abc:3", "verify::3", "verify:0:3", "verify:-5:3", "approve:abc",
    "verify:1e3:3", "verify:0x10:3", "verify: 12:3", "verify:12.0:3", "verify:+5:3",
  ])(
    "%s 当场以「非法目标」应答，不投给 Worker",
    async (data: string) => {
      chatState.isAntiRaidEnabled = true;

      await click(data, "cb-invalid");

      expect(answeredCallbacks).toHaveLength(1);
      expect(answeredCallbacks[0]?.callbackQueryId).toBe("cb-invalid");
      expect(typesOf()).not.toContain("callback");
    }
  );
});
