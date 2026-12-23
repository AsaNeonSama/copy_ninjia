/** `/gag` 与 `/ungag` 的容量预约、提示收尾与停机排空状态机。 */

import { describe, expect, jest, test } from "bun:test";
import {
  GAG_CLEANUP_RETRY_DELAYS_MS,
  GAG_DEFAULT_DURATION_MINUTES,
  GAG_INLINE_QUERY_PREFIX,
  GAG_SESSION_MAX,
} from "../../packages/consts/gag";
import { GAG_TARGET_TEXTS, UNGAG_TARGET_TEXTS } from "../../packages/consts/atmosphere/teasing/gag";
import {
  GAG_TARGET_TEXTS as PLAIN_GAG_TARGET_TEXTS,
  UNGAG_TARGET_TEXTS as PLAIN_UNGAG_TARGET_TEXTS,
} from "../../packages/consts/atmosphere/plain/gag";
import { GAG_USAGE_TEXT } from "../../packages/consts/atmosphere/teasing/commandUsage";
import { ATMOSPHERE_TEXTS } from "../../packages/consts/atmosphere";
import { botAtmosphereState } from "../../packages/cache/main/atmosphere";
import { gagRuntimeAccepting } from "../../packages/cache/main/gag";
import { expectTemplateRendered } from "../helpers/templateText";

/** 本文件每个用例起步的雌小鬼语气群提示文案表。 */
const NOTICES = ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS;
import type { CachedUser } from "../../packages/types/chatState";
import type { GagSession } from "../../packages/types/gag";
import { settleTestBatch } from "../helpers/common";
import {
  activeGagSessionCount,
  addSession,
  commandContext,
  createSession,
  deleteEphemeralMessageWithOutcome,
  deleteMessageWithOutcome,
  gagBackgroundTasks,
  gagSessionCount,
  gagSessionsByChat,
  lastCommandText,
  lastEphemeralText,
  lastStateText,
  normalMessage,
  probeChatMembership,
  resolveCommandTarget,
  sendCommandMessage,
  sendEphemeralMessage,
  sendMessage,
  sessionFor,
  settleGagBackgroundTasks,
  installGagTestHooks,
  gagTestSwitches,
} from "../helpers/gagHarness";
import type {
  EphemeralDeletionParams,
  EphemeralMessageParams,
  TextMessageParams,
} from "../helpers/gagHarness";

const gag = await import("../../packages/commands/gag");
const {
  commitGagNotices,
  drainGagRuntime,
  expireGag,
  failGagNotice,
  initGagRuntime,
  requestGagCleanupRetry,
  resetGagSessionsForTest,
  teardownGagInChat,
} = await import("../../packages/commands/gag/runtime");
const {
  currentUpdateAbortSignal,
  runWithUpdateAbortSignal,
} = await import("../../packages/infra/updateContext");

installGagTestHooks();

/** 让第一条 /gag 停在成员查询上；返回放行函数。 */
async function holdFirstMembershipProbe(
  first: () => Promise<void>
): Promise<{ readonly release: () => void; readonly settled: Promise<void> }> {
  const gate: PromiseWithResolvers<boolean | undefined> = Promise.withResolvers<boolean | undefined>();
  probeChatMembership.mockImplementationOnce(
    (_chatId: number, _userId: number): Promise<boolean | undefined> => gate.promise
  );
  const settled: Promise<void> = first();
  for (let turn: number = 0; turn < 100 && probeChatMembership.mock.calls.length === 0; turn++) {
    await Promise.resolve();
  }
  expect(probeChatMembership).toHaveBeenCalledTimes(1);
  return { release: (): void => gate.resolve(true), settled };
}

describe("/gag 与 /ungag 状态机", () => {
  /**
   * 三条命令拒绝分支：走到它们时命令都还没解析出目标，断言口径统一是
   * 「回一条固定文案 + 不进入目标解析」，且都经 sendCommandMessage 这一个
   * 统一边界（带延迟删除，见 docs/cn/04-invariants.md）。
   */
  test("私聊里用 /gag 只回一条提示，不解析目标", async () => {
    await gag.handleGagCommand(commandContext({ chatType: "private" }));

    expect(resolveCommandTarget).not.toHaveBeenCalled();
    expect(sendCommandMessage).toHaveBeenCalledTimes(1);
    expect(lastCommandText()).toBe(NOTICES.gagGroupOnly);
  });

  test("参数解析不出来时回用法提示，不解析目标", async () => {
    // 既没有 @目标 也没有回复：parseGagCommand 给不出结果。
    await gag.handleGagCommand(commandContext({ match: "" }));

    expect(sendCommandMessage).toHaveBeenCalledTimes(1);
    expect(lastCommandText()).toBe(GAG_USAGE_TEXT);
    expect(gagSessionCount()).toBe(0);
  });

  test("论坛话题里没有显式回复时按非回复模式解析，首项仍是目标", async () => {
    const ctx = commandContext({
      match: "123456789 10",
      replyToMessage: {
        message_id: 3,
        date: 0,
        chat: { id: -1001, type: "supergroup", title: "测试群" },
        from: { id: 555, is_bot: false, first_name: "Topic Creator" },
        is_topic_message: true,
        message_thread_id: 3,
        forum_topic_created: { name: "话题", icon_color: 0x6fb9f0 },
      },
    }) as unknown as { msg: Record<string, unknown> };
    ctx.msg.is_topic_message = true;
    ctx.msg.message_thread_id = 3;

    await gag.handleGagCommand(ctx as never);

    expect(sendCommandMessage.mock.calls.map((call): unknown => (call[0] as { text: string }).text))
      .not.toContain(GAG_USAGE_TEXT);
    expect(resolveCommandTarget).toHaveBeenCalledTimes(1);
    expect(resolveCommandTarget.mock.calls[0]?.[0]).toMatchObject({ rawArgument: "123456789" });
  });

  test("用具名过长撑爆 inline 消息时拒绝，不预约会话", async () => {
    // 目标解析得出来、权限也够，只有渲染上限本身拦住：单条 inline 应答的预算是
    // TELEGRAM_MESSAGE_MAX_CHARS - GAG_INLINE_QUERY_MAX_CHARS × (1 + GAG_FILLER_MAX_CHARS)，
    // 全部留给「（透过<用具>）」这个前缀；用具名长度取值远超该预算。
    await gag.handleGagCommand(commandContext({ match: `@alice 5 ${"用".repeat(1_100)}` }));

    expect(sendCommandMessage).toHaveBeenCalledTimes(1);
    expect(lastCommandText()).toBe(NOTICES.gagToolTooLong);
    expect(gagSessionCount()).toBe(0);
  });

  test("没有 isCanGag 时 /gag 与 /ungag 各回一条拒绝，回复命令消息且不解析目标", async () => {
    gagTestSwitches.permissionAllowed = false;
    await gag.handleGagCommand(commandContext());
    await gag.handleUngagCommand(commandContext());

    expect(resolveCommandTarget).not.toHaveBeenCalled();
    expect(sendCommandMessage.mock.calls.map((call): unknown => call[0])).toEqual([
      { chatId: -1001, text: ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.gagRejected("Admin", "gag"), replyToMessageId: 10 },
      { chatId: -1001, text: ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.gagRejected("Admin", "ungag"), replyToMessageId: 10 },
    ]);
  });

  test("权限和删除权限逐层 fail closed", async () => {
    gagTestSwitches.permissionAllowed = false;
    await gag.handleGagCommand(commandContext());
    expect(resolveCommandTarget).not.toHaveBeenCalled();

    gagTestSwitches.permissionAllowed = true;
    gagTestSwitches.canDeleteMessages = false;
    await gag.handleGagCommand(commandContext());
    expect(resolveCommandTarget).not.toHaveBeenCalled();
    expect(sendCommandMessage).toHaveBeenCalledTimes(2);
  });

  /**
   * 删除权限门禁按快照三态说原因：是管理员只缺「删除消息」时点名那一位，确证
   * 不是管理员才说不是管理员，查不到时只说没查清。
   */
  test("机器人是管理员但缺删除权限时点名「删除消息」，不说成不是管理员", async () => {
    gagTestSwitches.canDeleteMessages = false;
    await gag.handleGagCommand(commandContext());

    expect(resolveCommandTarget).not.toHaveBeenCalled();
    expect(lastCommandText()).toContain("是管理员，可没被勾上「删除消息」权限");
    expect(lastCommandText()).not.toContain("不是管理员");
  });

  test("机器人确证不是管理员时才说不是管理员，并点名要补的权限", async () => {
    gagTestSwitches.botIsAdministrator = false;
    await gag.handleUngagCommand(commandContext());

    expect(resolveCommandTarget).not.toHaveBeenCalled();
    expect(lastCommandText()).toContain("/ungag");
    expectTemplateRendered(lastCommandText(), NOTICES.botNotAdministrator);
    expect(lastCommandText()).toContain("「删除消息」");
  });

  test("机器人权限查不到时只说没查清，不猜不是管理员", async () => {
    gagTestSwitches.botPermissionsKnown = false;
    await gag.handleGagCommand(commandContext());

    expect(resolveCommandTarget).not.toHaveBeenCalled();
    expect(lastCommandText()).toContain(NOTICES.botPermissionUnknown);
    expect(lastCommandText()).not.toContain("管理员");
  });

  test("普通用户先收到群内无按钮状态，再收到目标专属入口，全部成功后才激活", async () => {
    await gag.handleGagCommand(commandContext({ match: "@alice 5" }));

    const session: GagSession | undefined = sessionFor(-1001);
    expect(session?.targetId).toBe(7);
    expect(session?.targetProfileUrl).toBe("https://t.me/alice?profile");
    expect(session?.phase).toBe("active");
    expect(session?.expiresAt).toBe(1_300_000);
    expect(session?.publicNoticeMessageId).toBe(56);
    expect(session?.speakNoticeMessageId).toBe(57);
    expect(session?.timer).not.toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendEphemeralMessage).toHaveBeenCalledTimes(1);
    expect(sendCommandMessage).not.toHaveBeenCalled();
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
      chatId: -1001,
      replyToMessageId: 10,
    });
    expect(sendMessage.mock.calls[0]?.[0]).not.toHaveProperty("keyboard");
    expect(lastStateText()).toContain("已经戴上");
    expect(lastStateText()).not.toContain("发言入口");
    expect(sendEphemeralMessage.mock.calls[0]?.[0]).toMatchObject({
      chatId: -1001,
      receiverUserId: 7,
    });
    expect(sendEphemeralMessage.mock.calls[0]?.[0]).not
      .toHaveProperty("callbackQueryId");
    const sessionButton = sendEphemeralMessage.mock.calls[0]?.[0]?.keyboard
      ?.inline_keyboard[0]?.[0];
    expect(sessionButton).toMatchObject({
      text: ATMOSPHERE_TEXTS.teasing.GAG_INLINE_SPEAK_BUTTON_TEXT,
      switch_inline_query_current_chat: `${GAG_INLINE_QUERY_PREFIX}7 `,
    });
    expect(sessionButton).not.toHaveProperty("callback_data");
    // 交出去的是 GAG_TARGET_TEXTS 本身：解析失败的各条文案由解析器渲染并经 sendCommandMessage 发出（覆盖见 test/commands/targetResolution.test.ts）。
    expect(resolveCommandTarget.mock.calls[0]?.[0]).toMatchObject({
      botUserId: 999,
      messages: GAG_TARGET_TEXTS,
    });
    expectTemplateRendered(lastEphemeralText(), NOTICES.gagSpeakNotice);
  });

  test("在论坛话题里下命令时，群内状态落在该话题，发言入口记下同一话题", async () => {
    const ctx = commandContext({ match: "@alice 5" }) as unknown as { msg: Record<string, unknown> };
    ctx.msg.is_topic_message = true;
    ctx.msg.message_thread_id = 3;

    await gag.handleGagCommand(ctx as never);

    expect(sessionFor(-1001)?.speakNoticeThreadId).toBe(3);
    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({ chatId: -1001, messageThreadId: 3 });
  });

  test("普通通知风格的 /gag 与 /ungag 把普通版目标文案交给解析器", async () => {
    botAtmosphereState.current = "plain";

    await gag.handleGagCommand(commandContext({ match: "@alice 5" }));
    expect(resolveCommandTarget.mock.calls[0]?.[0]).toMatchObject({
      messages: PLAIN_GAG_TARGET_TEXTS,
    });

    resolveCommandTarget.mockClear();
    await gag.handleUngagCommand(commandContext({ match: "@alice" }));
    expect(resolveCommandTarget.mock.calls[0]?.[0]).toMatchObject({
      messages: PLAIN_UNGAG_TARGET_TEXTS,
    });
  });

  test("回复目标只写用具时使用默认 5 分钟，并把空目标交给回复解析", async () => {
    await gag.handleGagCommand(commandContext({
      match: "丝带",
      replyToMessage: normalMessage(),
    }));

    const session: GagSession | undefined = sessionFor(-1001);
    expect(session?.durationMinutes).toBe(GAG_DEFAULT_DURATION_MINUTES);
    expect(session?.tool).toBe("丝带");
    expect(resolveCommandTarget.mock.calls[0]?.[0]).toMatchObject({ rawArgument: "" });
  });

  test("群内状态发送失败释放预约，且不再发送目标入口", async () => {
    sendMessage.mockImplementationOnce(async (_params: TextMessageParams): Promise<undefined> => undefined);
    await gag.handleGagCommand(commandContext());
    expect(gagSessionsByChat.has(-1001)).toBeFalse();
    expect(sendEphemeralMessage).not.toHaveBeenCalled();
  });

  test("目标入口发送失败时删除已发出的群内状态并释放预约", async () => {
    sendEphemeralMessage.mockImplementationOnce(async (_params: EphemeralMessageParams): Promise<undefined> => undefined);
    await gag.handleGagCommand(commandContext());
    expect(gagSessionsByChat.has(-1001)).toBeFalse();
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 56);
  });

  test("同群可管教多个目标，但同目标不重复，全局最多 5 个", async () => {
    addSession(createSession());
    resolveCommandTarget.mockImplementationOnce(async (_params: unknown): Promise<CachedUser> => ({
      id: 8,
      first_name: "Bob",
    }));
    await gag.handleGagCommand(commandContext({ match: "8" }));
    expect(gagSessionsByChat.get(-1001)).toHaveLength(2);

    sendCommandMessage.mockClear();
    probeChatMembership.mockClear();
    await gag.handleGagCommand(commandContext());
    expect(gagSessionsByChat.get(-1001)).toHaveLength(2);
    expect(probeChatMembership).not.toHaveBeenCalled();
    expect(sendEphemeralMessage).toHaveBeenCalledTimes(1);
    expect(lastCommandText()).toContain("已经被管教");

    resetGagSessionsForTest();
    sendCommandMessage.mockClear();
    for (let index: number = 0; index < GAG_SESSION_MAX; index++) {
      const chatId: number = -10_000 - index;
      addSession(createSession({ chatId }));
    }
    await gag.handleGagCommand(commandContext({ chatId: -999 }));
    expect(gagSessionCount()).toBe(GAG_SESSION_MAX);
    expect(activeGagSessionCount()).toBe(GAG_SESSION_MAX);
    expect(lastCommandText()).toContain(String(GAG_SESSION_MAX));
  });

  test("目标不豁免白名单身份，但必须是当前群成员", async () => {
    resolveCommandTarget.mockImplementationOnce(async (_params: unknown): Promise<CachedUser> => ({
      id: 100,
      first_name: "Admin",
    }));
    await gag.handleGagCommand(commandContext());
    expect(sendEphemeralMessage).toHaveBeenCalledTimes(1);

    resetGagSessionsForTest();
    probeChatMembership.mockImplementationOnce(async (_chatId: number, _userId: number): Promise<boolean> => false);
    await gag.handleGagCommand(commandContext());
    expect(sendEphemeralMessage).toHaveBeenCalledTimes(1);
    expect(lastCommandText()).toContain("不在这个群");

    sendCommandMessage.mockClear();
    probeChatMembership.mockImplementationOnce(async (_chatId: number, _userId: number): Promise<undefined> => undefined);
    await gag.handleGagCommand(commandContext());
    expect(sendEphemeralMessage).toHaveBeenCalledTimes(1);
    expectTemplateRendered(lastCommandText(), NOTICES.gagMembershipUnknown);
  });

  test("频道身份可通过回复、@username 或负数 id 被 gag，且不误用用户成员查询；入口发送失败则释放预约", async () => {
    resolveCommandTarget.mockImplementationOnce(async (
      params: unknown
    ): Promise<CachedUser> => {
      expect(params).toMatchObject({ acceptChatId: true });
      return { id: -1002233445566, isChannel: true, title: "测试频道" };
    });
    await gag.handleGagCommand(commandContext({ match: "-1002233445566" }));

    expect(probeChatMembership).not.toHaveBeenCalled();
    const channelSession: GagSession | undefined =
      sessionFor(-1001, -1002233445566);
    expect(channelSession?.targetId).toBe(-1002233445566);
    expect(channelSession?.targetProfileUrl).toBe("https://t.me/c/2233445566/1");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]?.[0]?.keyboard?.inline_keyboard[0]?.[0])
      .toMatchObject({
        text: ATMOSPHERE_TEXTS.teasing.GAG_INLINE_SPEAK_BUTTON_TEXT,
        switch_inline_query_current_chat: `${GAG_INLINE_QUERY_PREFIX}-1002233445566 `,
      });
    expect(lastStateText()).toContain(NOTICES.gagChannelEntry);

    resetGagSessionsForTest();
    resolveCommandTarget.mockResolvedValueOnce({ id: -1002233445566, isChannel: true, title: "测试频道" });
    sendMessage.mockResolvedValueOnce(undefined);
    await gag.handleGagCommand(commandContext({ match: "-1002233445566" }));
    expect(gagSessionsByChat.has(-1001)).toBeFalse();
  });

  test("/ungag 按 @ 目标删除开始提示、释放状态并发送统一 30 秒回执", async () => {
    const session: GagSession = createSession();
    addSession(session);
    resolveCommandTarget.mockClear();
    await gag.handleUngagCommand(commandContext({ match: "@alice" }));

    expect(gagSessionsByChat.has(session.chatId)).toBeFalse();
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledWith({
      chatId: -1001,
      receiverUserId: 7,
      ephemeralMessageId: 55,
    });
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 54);
    expect(resolveCommandTarget).toHaveBeenCalledWith(expect.objectContaining({
      acceptChatId: true,
      acceptUserId: true,
      rawArgument: "@alice",
      messages: UNGAG_TARGET_TEXTS,
    }));
    expect(sendCommandMessage).toHaveBeenCalledTimes(1);
    expect(lastCommandText()).toContain("提前解除");
  });

  test("/ungag 解除回执整键省略 messageThreadId 以落在命令话题，到期解除仍落在发言入口话题", async () => {
    const ungagSession: GagSession = createSession({ speakNoticeThreadId: 200 });
    addSession(ungagSession);
    await gag.handleUngagCommand(commandContext({ match: "@alice" }));

    expect(sendCommandMessage).toHaveBeenCalledTimes(1);
    const ungagParams: TextMessageParams = sendCommandMessage.mock.calls[0]![0];
    expect("messageThreadId" in ungagParams).toBeFalse();

    sendCommandMessage.mockClear();
    const timeoutSession: GagSession = createSession({
      targetId: 8,
      speakNoticeThreadId: 200,
    });
    addSession(timeoutSession);
    expireGag(timeoutSession);
    await settleGagBackgroundTasks();

    expect(sendCommandMessage).toHaveBeenCalledTimes(1);
    const timeoutParams: TextMessageParams = sendCommandMessage.mock.calls[0]![0];
    expect("messageThreadId" in timeoutParams).toBeTrue();
    expect(timeoutParams.messageThreadId).toBe(200);
  });

  test("/ungag 必须定向目标，并支持回复、@ 和正负 id", async () => {
    resolveCommandTarget.mockImplementationOnce(async (_params: unknown): Promise<undefined> => undefined);
    await gag.handleUngagCommand(commandContext({ match: "" }));
    expect(sendCommandMessage).not.toHaveBeenCalled();

    for (const rawArgument of ["@alice", "7", "-1002233445566"]) {
      sendCommandMessage.mockClear();
      await gag.handleUngagCommand(commandContext({ match: rawArgument }));
      expect(lastCommandText()).toContain("根本没被");
    }
    sendCommandMessage.mockClear();
    await gag.handleUngagCommand(commandContext({
      match: "",
      replyToMessage: normalMessage(),
    }));
    expect(resolveCommandTarget.mock.calls.at(-1)?.[0]).toMatchObject({
      rawArgument: "",
      message: expect.objectContaining({ reply_to_message: expect.anything() }),
    });
    expect(lastCommandText()).toContain("根本没被");
  });

  test("teardown 静默删除提示，不发送解除回执", async () => {
    const session: GagSession = createSession();
    const second: GagSession = createSession({
      targetId: -1002233445566,
      speakNoticeMessageId: 66,
    });
    addSession(session);
    addSession(second);
    await teardownGagInChat(session.chatId, "explicitDisable");
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledWith({
      chatId: -1001,
      receiverUserId: 7,
      ephemeralMessageId: 55,
    });
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 54);
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 66);
    expect(sendCommandMessage).not.toHaveBeenCalled();
    expect(gagSessionsByChat.has(session.chatId)).toBeFalse();
  });

  test("teardown 同时删掉当前、待替换与已退役的发言入口提示", async () => {
    const session: GagSession = createSession({
      speakNoticeMessageId: 55,
      pendingSpeakNoticeMessageId: 56,
      retiredSpeakNoticeMessageId: 57,
    });
    addSession(session);
    await teardownGagInChat(session.chatId, "explicitDisable");
    const deletedEphemeralIds: number[] = deleteEphemeralMessageWithOutcome.mock.calls.map(
      (call: unknown[]): number => (call[0] as EphemeralDeletionParams).ephemeralMessageId
    );
    expect(deletedEphemeralIds).toEqual([55, 56, 57]);
    expect(session.retiredSpeakNoticeMessageId).toBe(0);
    expect(gagSessionsByChat.has(session.chatId)).toBeFalse();
  });

  test("已退役的入口与当前入口是同一条时只删一次，退役槽位直接清零", async () => {
    const session: GagSession = createSession({
      speakNoticeMessageId: 55,
      retiredSpeakNoticeMessageId: 55,
    });
    addSession(session);
    await teardownGagInChat(session.chatId, "explicitDisable");
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledTimes(1);
    expect(session.retiredSpeakNoticeMessageId).toBe(0);
  });

  test("已退役入口删除失败时保留 ending owner 与退役槽位，后续重试成功才释放", async () => {
    deleteEphemeralMessageWithOutcome
      .mockImplementationOnce(async (): Promise<string> => "deleted")
      .mockImplementationOnce(async (): Promise<string> => "failed");
    const session: GagSession = createSession({
      speakNoticeMessageId: 55,
      retiredSpeakNoticeMessageId: 57,
    });
    addSession(session);

    await teardownGagInChat(session.chatId, "explicitDisable");
    expect(sessionFor(session.chatId)).toBe(session);
    expect(session.retiredSpeakNoticeMessageId).toBe(57);

    await teardownGagInChat(session.chatId, "explicitDisable");
    expect(session.retiredSpeakNoticeMessageId).toBe(0);
    expect(gagSessionsByChat.has(session.chatId)).toBeFalse();
  });

  test("提示删除失败时保留 ending owner，/ungag 旁路与定时重试直至成功才释放", async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    try {
      deleteEphemeralMessageWithOutcome
        .mockImplementationOnce(async (): Promise<string> => "failed")
        .mockImplementationOnce(async (): Promise<string> => "failed");
      const session: GagSession = createSession();
      addSession(session);

      await teardownGagInChat(session.chatId, "explicitDisable");
      expect(sessionFor(session.chatId)).toBe(session);
      expect(session.phase).toBe("ending");
      expect(session.cleanupTimer).not.toBeNull();
      expect(sendCommandMessage).not.toHaveBeenCalled();

      await gag.handleUngagCommand(commandContext());
      await settleGagBackgroundTasks();
      expectTemplateRendered(lastCommandText(), NOTICES.ungagEnding);
      expect(sessionFor(session.chatId)).toBe(session);
      expect(session.cleanupTimer).not.toBeNull();
      expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledTimes(2);

      jest.advanceTimersByTime(GAG_CLEANUP_RETRY_DELAYS_MS[1]!);
      await settleGagBackgroundTasks();
      expect(gagSessionsByChat.has(session.chatId)).toBeFalse();
      expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  test("机器人离群时直接释放会话与 timer，不发删除请求，停机排空照常 flushed", async () => {
    const ending: GagSession = createSession();
    addSession(ending);
    deleteEphemeralMessageWithOutcome.mockImplementationOnce(async (): Promise<string> => "failed");
    await teardownGagInChat(ending.chatId, "lostAuthority");
    expect(sessionFor(ending.chatId)).toBe(ending);
    expect(ending.cleanupTimer).not.toBeNull();
    const active: GagSession = createSession({ targetId: -1002233445566 });
    active.timer = setTimeout((): void => {}, 60_000);
    addSession(active);
    deleteEphemeralMessageWithOutcome.mockClear();
    deleteMessageWithOutcome.mockClear();

    await teardownGagInChat(ending.chatId, "departed");

    expect(deleteEphemeralMessageWithOutcome).not.toHaveBeenCalled();
    expect(deleteMessageWithOutcome).not.toHaveBeenCalled();
    expect(sendCommandMessage).not.toHaveBeenCalled();
    expect(gagSessionsByChat.has(ending.chatId)).toBeFalse();
    expect(ending.cleanupTimer).toBeNull();
    expect(active.timer).toBeNull();
    await expect(drainGagRuntime(1_000)).resolves.toBe("flushed");
  });

  test("进程 drain 在 Telegram 总闸关闭前删除提示，并停止接纳新会话", async () => {
    const session: GagSession = createSession();
    addSession(session);

    await expect(drainGagRuntime(1_000)).resolves.toBe("flushed");
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledWith({
      chatId: -1001,
      receiverUserId: 7,
      ephemeralMessageId: 55,
    });
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 54);
    expect(gagSessionsByChat.size).toBe(0);

    sendEphemeralMessage.mockClear();
    await gag.handleGagCommand(commandContext());
    expect(sendEphemeralMessage).not.toHaveBeenCalled();

    initGagRuntime();
    await gag.handleGagCommand(commandContext());
    expect(sendEphemeralMessage).toHaveBeenCalledTimes(1);
  });

  test("drainGagRuntime 入口拒绝非法预算，零预算只静默新预约与刷新计时而不发起新的删除请求", async () => {
    expect(() => drainGagRuntime(-1)).toThrow("Gag drain timeout must be a non-negative finite number.");
    expect(() => drainGagRuntime(Number.NaN)).toThrow("non-negative finite");
    expect(() => drainGagRuntime(Number.POSITIVE_INFINITY)).toThrow("non-negative finite");
    expect(gagRuntimeAccepting.current).toBe(true);

    // 无会话且无后台任务时零预算仍静默并返回 flushed。
    await expect(drainGagRuntime(0)).resolves.toBe("flushed");
    expect(gagRuntimeAccepting.current).toBe(false);
    initGagRuntime();

    // 存在活跃会话时零预算只 quiesce，不调用 settleGagRuntime 发起 Telegram 删除请求。
    const session: GagSession = createSession();
    session.speakNoticeRefreshTimer = setTimeout((): void => {}, 60_000);
    addSession(session);

    await expect(drainGagRuntime(0)).resolves.toBe("timedOut");
    expect(gagRuntimeAccepting.current).toBe(false);
    expect(session.speakNoticeRefreshTimer).toBeNull();
    expect(deleteMessageWithOutcome).not.toHaveBeenCalled();
    expect(deleteEphemeralMessageWithOutcome).not.toHaveBeenCalled();
    expect(gagSessionsByChat.size).toBe(1);

    // 停机静默后不接纳新会话。
    await gag.handleGagCommand(commandContext());
    expect(sendMessage).not.toHaveBeenCalled();
    expect(sendEphemeralMessage).not.toHaveBeenCalled();
  });

  test("旧会话 Telegram 收尾未完成时保持 ending 占位，不让新 gag 穿插", async () => {
    let finishDelete: (() => void) | undefined;
    deleteEphemeralMessageWithOutcome.mockImplementationOnce((_params: EphemeralDeletionParams): Promise<string> =>
      new Promise<string>((resolve: (value: string) => void): void => {
        finishDelete = (): void => resolve("deleted");
      })
    );
    const session: GagSession = createSession();
    addSession(session);
    const teardown: Promise<void> = teardownGagInChat(session.chatId, "explicitDisable");
    await Promise.resolve();
    expect(sessionFor(session.chatId)?.phase).toBe("ending");

    await gag.handleGagCommand(commandContext());
    expect(sendEphemeralMessage).not.toHaveBeenCalled();
    expect(lastCommandText()).toContain("收尾");

    finishDelete!();
    await teardown;
    expect(gagSessionsByChat.has(session.chatId)).toBeFalse();
  });

  test("开始提示已删但解除回执仍在途时，ending 独占任务继续占住槽位", async () => {
    let finishReceipt: ((messageId: number) => void) | undefined;
    sendCommandMessage.mockImplementationOnce((_params: TextMessageParams): Promise<number> =>
      new Promise<number>((resolve: (messageId: number) => void): void => {
        finishReceipt = resolve;
      })
    );
    const session: GagSession = createSession();
    addSession(session);

    const ungag: Promise<void> = gag.handleUngagCommand(commandContext());
    for (let step: number = 0; step < 10 && finishReceipt === undefined; step++) {
      await Promise.resolve();
    }
    expect(finishReceipt).toBeDefined();
    expect(session.phase).toBe("ending");
    expect(session.endingTask).not.toBeNull();
    expect(sessionFor(session.chatId)).toBe(session);

    const teardown: Promise<void> = teardownGagInChat(session.chatId, "explicitDisable");
    await Promise.resolve();
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledTimes(1);
    expect(sessionFor(session.chatId)).toBe(session);

    finishReceipt!(56);
    await settleTestBatch([ungag, teardown]);
    expect(gagSessionsByChat.has(session.chatId)).toBeFalse();
  });

  test("teardown 在开始提示发送期间到达时不会复活会话，并撤掉迟到提示", async () => {
    let finishPublic: ((messageId: number) => void) | undefined;
    sendMessage.mockImplementationOnce((params: TextMessageParams): Promise<number> =>
      new Promise<number>((resolve: (messageId: number) => void): void => {
        finishPublic = (messageId: number): void => {
          params.onSent?.(messageId);
          resolve(messageId);
        };
      })
    );
    const startingPublic: Promise<void> = gag.handleGagCommand(commandContext());
    for (let step: number = 0; step < 6 && finishPublic === undefined; step++) {
      await Promise.resolve();
    }
    expect(finishPublic).toBeDefined();
    await teardownGagInChat(-1001, "explicitDisable");
    finishPublic!(56);
    await startingPublic;
    expect(gagSessionsByChat.has(-1001)).toBeFalse();
    expect(sendEphemeralMessage).not.toHaveBeenCalled();
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 56);

    deleteMessageWithOutcome.mockClear();
    let finishSend: ((messageId: number) => void) | undefined;
    // 与真实发送边界同一契约：远端返回 id 时先经 onSent 同步登记，再结算。
    sendEphemeralMessage.mockImplementationOnce((params: EphemeralMessageParams): Promise<number> =>
      new Promise<number>((resolve: (messageId: number) => void): void => {
        finishSend = (messageId: number): void => {
          params.onSent?.(messageId);
          resolve(messageId);
        };
      })
    );
    const starting: Promise<void> = gag.handleGagCommand(commandContext());
    for (let step: number = 0; step < 6 && finishSend === undefined; step++) {
      await Promise.resolve();
    }
    expect(finishSend).toBeDefined();
    expect(sessionFor(-1001)?.phase).toBe("starting");

    await teardownGagInChat(-1001, "explicitDisable");
    finishSend!(77);
    await starting;
    expect(gagSessionsByChat.has(-1001)).toBeFalse();
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 56);
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledWith({
      chatId: -1001,
      receiverUserId: 7,
      ephemeralMessageId: 77,
    });
  });

  test("回归：提示已发出后遭遇停机 abort，message id 不丢，排空仍能删掉它", async () => {
    // 模拟远端已收下提示、handler 还没走到提交那一行时 abort 落下：onSent 同步
    // 登记 id，随后 await 才以 AbortError 解开。
    sendEphemeralMessage.mockImplementationOnce(
      async (params: EphemeralMessageParams & { readonly onSent?: (messageId: number) => void }): Promise<number> => {
        params.onSent?.(91);
        throw new DOMException("Telegram update aborted during shutdown.", "AbortError");
      }
    );

    await expect(gag.handleGagCommand(commandContext()))
      .rejects.toThrow("Telegram update aborted during shutdown.");
    expect(gagSessionsByChat.size).toBe(0);
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 56);
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledWith({
      chatId: -1001,
      receiverUserId: 7,
      ephemeralMessageId: 91,
    });

    await expect(drainGagRuntime(1_000)).resolves.toBe("flushed");
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledWith({
      chatId: -1001,
      receiverUserId: 7,
      ephemeralMessageId: 91,
    });
    expect(gagSessionsByChat.size).toBe(0);
    initGagRuntime();
  });

  test("回归：目标入口没发出去就 abort 时删除公开状态并撤销预约", async () => {
    sendEphemeralMessage.mockImplementationOnce(async (): Promise<number> => {
      throw new DOMException("Telegram update aborted during shutdown.", "AbortError");
    });

    await expect(gag.handleGagCommand(commandContext()))
      .rejects.toThrow("Telegram update aborted during shutdown.");
    expect(gagSessionsByChat.size).toBe(0);
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 56);

    await expect(drainGagRuntime(1_000)).resolves.toBe("flushed");
    expect(deleteEphemeralMessageWithOutcome).not.toHaveBeenCalled();
    initGagRuntime();
  });
  /**
   * 目标解析与成员查询之后才同步预约：查询挂起期间别的命令可能已经占位或进入停机，
   * 放行后的预约结果如实回给发起人。
   */
  test("成员查询期间同目标已被另一条 /gag 管教：放行后回已在管教，只留一个会话", async () => {
    const held = await holdFirstMembershipProbe(() => gag.handleGagCommand(commandContext()));
    await gag.handleGagCommand(commandContext());
    const winner: GagSession | undefined = sessionFor(-1001);
    expect(winner).toBeDefined();
    sendCommandMessage.mockClear();

    held.release();
    await held.settled;

    expect(gagSessionsByChat.get(-1001)).toEqual([winner!]);
    expect(sendCommandMessage).toHaveBeenCalledTimes(1);
    expect(lastCommandText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.gagExists(winner!.targetLabel));
  });

  test("成员查询期间最后一个名额被占：放行后回容量已满，不新增会话", async () => {
    for (let index: number = 0; index < GAG_SESSION_MAX - 1; index++) {
      addSession(createSession({ chatId: -10_000 - index }));
    }
    resolveCommandTarget.mockImplementationOnce(async (_params: unknown): Promise<CachedUser> => ({
      id: 8,
      first_name: "Bob",
      username: "bob",
    }));
    const held = await holdFirstMembershipProbe(() => gag.handleGagCommand(commandContext()));
    await gag.handleGagCommand(commandContext());
    expect(gagSessionCount()).toBe(GAG_SESSION_MAX);
    sendCommandMessage.mockClear();

    held.release();
    await held.settled;

    expect(gagSessionCount()).toBe(GAG_SESSION_MAX);
    expect(sessionFor(-1001, 8)).toBeUndefined();
    expect(sendCommandMessage).toHaveBeenCalledTimes(1);
    expect(lastCommandText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.gagCapacity(GAG_SESSION_MAX));
  });

  test("成员查询期间进入停机：放行后静默放弃，不发任何消息也不建会话", async () => {
    const held = await holdFirstMembershipProbe(() => gag.handleGagCommand(commandContext()));
    gagRuntimeAccepting.current = false;

    held.release();
    await held.settled;

    expect(gagSessionCount()).toBe(0);
    expect(sendCommandMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(sendEphemeralMessage).not.toHaveBeenCalled();
  });

  test("gag 到期定时器、cleanup 重试定时器与旁路任务均脱离触发 update 作用域执行", async () => {
    jest.useFakeTimers();
    try {
      const controller: AbortController = new AbortController();
      const observedSignals: (AbortSignal | undefined)[] = [];
      deleteMessageWithOutcome.mockImplementation(async (): Promise<string> => {
        observedSignals.push(currentUpdateAbortSignal());
        return "deleted";
      });

      await runWithUpdateAbortSignal(controller.signal, (): Promise<void> =>
        gag.handleGagCommand(commandContext({ match: "@alice 5" }))
      );
      controller.abort();
      jest.advanceTimersByTime(5 * 60_000);
      await settleGagBackgroundTasks();
      expect(observedSignals).toEqual([undefined]);

      observedSignals.length = 0;
      const retrySession: GagSession = createSession({ phase: "ending" });
      addSession(retrySession);
      let failOnce: boolean = true;
      deleteMessageWithOutcome.mockImplementation(async (): Promise<string> => {
        observedSignals.push(currentUpdateAbortSignal());
        if (failOnce) {
          failOnce = false;
          return "failed";
        }
        return "deleted";
      });
      await runWithUpdateAbortSignal(controller.signal, async (): Promise<void> => {
        requestGagCleanupRetry(retrySession);
      });
      await settleGagBackgroundTasks();
      jest.advanceTimersByTime(GAG_CLEANUP_RETRY_DELAYS_MS[0]!);
      await settleGagBackgroundTasks();
      expect(observedSignals).toEqual([undefined, undefined]);

      observedSignals.length = 0;
      const expireSession: GagSession = createSession({ targetId: 8 });
      addSession(expireSession);
      await runWithUpdateAbortSignal(controller.signal, async (): Promise<void> => {
        expireGag(expireSession);
      });
      await settleGagBackgroundTasks();
      expect(observedSignals).toEqual([undefined]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("被取代会话的 failGagNotice 与 commitGagNotices 只删旧提示不误删新会话，ending 会话提交时立即重试清理", async () => {
    const active: GagSession = createSession({
      phase: "active",
      publicNoticeMessageId: 88,
      speakNoticeMessageId: 89,
    });
    addSession(active);

    // 1. 已被新会话取代的旧会话在发送失败收口时，仅清理自身已发提示并保留新会话。
    const supersededFailed: GagSession = createSession({
      phase: "starting",
      publicNoticeMessageId: 56,
      speakNoticeMessageId: 57,
    });
    supersededFailed.noticePending = true;
    await failGagNotice(supersededFailed);
    expect(supersededFailed.noticePending).toBeFalse();
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 56);
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledWith({
      chatId: -1001,
      receiverUserId: 7,
      ephemeralMessageId: 57,
    });
    expect(sessionFor(-1001, 7)).toBe(active);

    // 2. 已被取代的旧会话在发送完成提交时，同样只清理旧提示而不激活或覆盖新会话。
    deleteMessageWithOutcome.mockClear();
    deleteEphemeralMessageWithOutcome.mockClear();
    const supersededCommitted: GagSession = createSession({
      phase: "starting",
      publicNoticeMessageId: 66,
      speakNoticeMessageId: 67,
    });
    supersededCommitted.noticePending = true;
    await commitGagNotices(supersededCommitted);
    expect(supersededCommitted.noticePending).toBeFalse();
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 66);
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledWith({
      chatId: -1001,
      receiverUserId: 7,
      ephemeralMessageId: 67,
    });
    expect(sessionFor(-1001, 7)).toBe(active);

    // 3. 当前会话在提示在途期间已被 teardown 标记为 ending，提交时沿清理状态机立即收尾。
    deleteMessageWithOutcome.mockClear();
    deleteEphemeralMessageWithOutcome.mockClear();
    const endingSession: GagSession = createSession({
      targetId: 8,
      phase: "ending",
      publicNoticeMessageId: 76,
      speakNoticeMessageId: 77,
    });
    endingSession.noticePending = true;
    addSession(endingSession);
    await commitGagNotices(endingSession);
    expect(endingSession.noticePending).toBeFalse();
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 76);
    expect(deleteEphemeralMessageWithOutcome).toHaveBeenCalledWith({
      chatId: -1001,
      receiverUserId: 8,
      ephemeralMessageId: 77,
    });
    expect(sessionFor(-1001, 8)).toBeUndefined();
  });

  test("drainGagRuntime 遵守零预算短路、等待后台任务清理 ending 会话并兜住意外异常", async () => {
    const active: GagSession = createSession({
      phase: "active",
      publicNoticeMessageId: 56,
      speakNoticeMessageId: 0,
    });
    addSession(active);

    // 零预算仅 quiesce，不发起任何删除请求。
    await expect(drainGagRuntime(0)).resolves.toBe("timedOut");
    expect(gagRuntimeAccepting.current).toBeFalse();
    expect(deleteMessageWithOutcome).not.toHaveBeenCalled();

    // 清理过程意外抛错时，由 catch 分支收口为 "failed" 而不向停机链抛出未捕获拒绝。
    initGagRuntime();
    let shouldThrow: boolean = true;
    deleteMessageWithOutcome.mockImplementation(async (): Promise<string> => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error("unexpected delete throw during drain");
      }
      return "deleted";
    });
    await expect(drainGagRuntime(1_000)).resolves.toBe("failed");

    // 存在在途后台任务与 ending 会话时，先等待后台任务结算再逐个重试清理直至清空。
    initGagRuntime();
    const bgGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const bgTask: Promise<void> = bgGate.promise.finally((): void => {
      gagBackgroundTasks.delete(bgTask);
    });
    gagBackgroundTasks.add(bgTask);
    const ending: GagSession = createSession({
      targetId: 9,
      phase: "ending",
      publicNoticeMessageId: 96,
      speakNoticeMessageId: 0,
    });
    addSession(ending);
    bgGate.resolve();

    await expect(drainGagRuntime(1_000)).resolves.toBe("flushed");
    expect(gagSessionsByChat.size).toBe(0);
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 96);
    initGagRuntime();
  });
});
