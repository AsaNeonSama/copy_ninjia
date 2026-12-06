import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { CachedUser } from "../../packages/types/chatState";
import { replyCommandNoticeVia } from "../helpers/common";

const sendMessage = mock(async (..._args: unknown[]): Promise<number | undefined> => 55);
let target: CachedUser | undefined;
const resolveCommandTarget = mock(async (..._args: unknown[]): Promise<CachedUser | undefined> => target);

mock.module("../../packages/infra/telegram", () => ({
  sendCommandMessage: sendMessage,
  replyCommandNotice: replyCommandNoticeVia(sendMessage),
}));
mock.module("../../packages/commands/targetResolution", () => ({ resolveCommandTarget }));

const { handleCjkActionCommand, parseCjkActionCommand, tryConsumeCjkActionRateLimit } =
  await import("../../packages/commands/cjkAction");
const {
  CJK_ACTION_COMMAND_PATTERN,
  CJK_ACTION_RATE_LIMIT_MAX_CALLS_PER_WINDOW,
  CJK_ACTION_RATE_LIMIT_WINDOW_MS,
  CJK_ACTION_WORD_MAX_LENGTH,
} = await import("../../packages/consts/commands");
const { ATMOSPHERE_TEXTS } = await import("../../packages/consts/atmosphere");
const { recentActionCallTimestamps } = await import("../../packages/cache/main/cjkAction");
const { beginSelfSentSend, endSelfSentSend, markSelfSent } = await import("../../packages/infra/selfSentTracker");
const {
  resetSelfSentTracker,
} = await import("../../packages/cache/perThread/selfSentTracker");
const { resolveUsernameTarget } = await import("../../packages/users/senderIdentity");
const { identityById, senderUsernameCache, userCache } = await import("../../packages/cache/main/senderIdentity");
const { handleCjkActionUsageCommand } = await import("../../packages/commands/cjkAction");
const { containsRenderableCommand } = await import("../../packages/libs/renderableCommand");
const { logger } = await import("../../packages/infra/logger");

const actor = { id: 100, first_name: "ネオン", last_name: "アサ", username: "neon_asa" };

function context(text: string, from: unknown = actor): any {
  return {
    chat: { id: -1001 },
    msg: { message_id: 10, text, from, chat: { id: -1001, type: "supergroup" } },
    me: { id: 999, username: "MyBot" },
  };
}

/** 命令能否进入 handler 由注册时的 hears 正则决定，测试里显式复现这道门。 */
function hears(text: string): boolean {
  return CJK_ACTION_COMMAND_PATTERN.test(text);
}

let nextCalls: number = 0;
const next = async (): Promise<void> => { nextCalls++; };

beforeEach(() => {
  target = { id: 7, first_name: "冷曦[Hiyase] 🏳️‍🌈", username: "hiyase" };
  nextCalls = 0;
  recentActionCallTimestamps.clear();
  // 自发消息登记是模块级状态且 TTL 很长，不清会渗到后续用例里。
  resetSelfSentTracker();
  userCache.clear();
  senderUsernameCache.clear();
  identityById.clear();
  sendMessage.mockClear();
  resolveCommandTarget.mockClear();
});

afterEach(() => {
  recentActionCallTimestamps.clear();
  resetSelfSentTracker();
  userCache.clear();
  senderUsernameCache.clear();
  identityById.clear();
});

describe("parseCjkActionCommand 与 hears 匹配", () => {
  test("1~3 个中文字才算动作命令，四字及以上、拼音、纯符号都不匹配", () => {
    for (const [text, expectedActionWord] of [
      ["/咬", "咬"],
      ["/摸 @alice", "摸"],
      ["/踢\n@alice", "踢"],
      ["/㐀", "㐀"],
      ["/豈", "豈"],
      ["/贴贴", "贴贴"],
      ["/摸摸 @alice", "摸摸"],
      ["/咬人", "咬人"],
      ["/摸摸头", "摸摸头"],
      ["/摸摸头 @alice", "摸摸头"],
      ["/贴贴贴", "贴贴贴"],
    ] as const) {
      expect(hears(text)).toBe(true);
      expect(parseCjkActionCommand(text)?.actionWord).toBe(expectedActionWord);
    }
    // 长度边界直接按 CJK_ACTION_WORD_MAX_LENGTH 校验。
    const atLimitWord: string = "咬".repeat(CJK_ACTION_WORD_MAX_LENGTH);
    expect(hears(`/${atLimitWord}`)).toBe(true);
    expect(parseCjkActionCommand(`/${atLimitWord}`)?.actionWord).toBe(atLimitWord);
    const overLimitText: string = `/${"咬".repeat(CJK_ACTION_WORD_MAX_LENGTH + 1)}`;
    // 超出上限会逐字回溯至 1 字，但仍接不上空白或行尾而失配。
    for (const text of [overLimitText, `${overLimitText} @alice`, "/咬人人人", "/copy", "/", "//咬", "咬", "/。", "/1", "/贴贴贴贴"]) {
      expect(hears(text)).toBe(false);
      expect(parseCjkActionCommand(text)).toBeUndefined();
    }
  });

  test("参数与 @BotUsername 后缀分别解析，多余空白被去掉", () => {
    expect(parseCjkActionCommand("/咬")).toEqual({
      actionWord: "咬",
      addressedBotUsername: undefined,
      rawArgument: "",
    });
    expect(parseCjkActionCommand("/咬   @alice  ")).toEqual({
      actionWord: "咬",
      addressedBotUsername: undefined,
      rawArgument: "@alice",
    });
    expect(parseCjkActionCommand("/咬@MyBot @alice")).toEqual({
      actionWord: "咬",
      addressedBotUsername: "MyBot",
      rawArgument: "@alice",
    });
    // 两字与三字动作词同样吃得下 @BotUsername 后缀与参数，动作词不会漏字。
    expect(parseCjkActionCommand("/贴贴@MyBot @alice")).toEqual({
      actionWord: "贴贴",
      addressedBotUsername: "MyBot",
      rawArgument: "@alice",
    });
    expect(parseCjkActionCommand("/摸摸头@MyBot @alice")).toEqual({
      actionWord: "摸摸头",
      addressedBotUsername: "MyBot",
      rawArgument: "@alice",
    });
    expect(parseCjkActionCommand(undefined)).toBeUndefined();
  });
});

describe("/<1~3 个中文字> 动作命令", () => {
  test("成功动作长期保留，并输出带双方 t.me 链接的「发起人 X了 目标!」", async () => {
    await handleCjkActionCommand(context("/咬"), next);

    expect(nextCalls).toBe(0);
    // first_name + last_name 拼接，目标名里的 emoji 按 UTF-16 计长度。
    const text: string = "ネオン アサ 咬了 冷曦[Hiyase] 🏳️‍🌈！";
    expect(sendMessage).toHaveBeenCalledWith({
      chatId: -1001,
      text,
      replyToMessageId: 10,
      entities: [
        { type: "text_link", offset: 0, length: 6, url: "https://t.me/neon_asa" },
        { type: "text_link", offset: 10, length: 17, url: "https://t.me/hiyase" },
      ],
      // 两个名字都挂 t.me 链接，关掉 Telegram 的自动预览卡片。
      disableLinkPreview: true,
      // 用户明确授权成功动作与 /permission help 同为群内长期留存例外。
      preserveInGroup: true,
    });
    // 实体精确覆盖两个名字。
    expect(text.slice(0, 6)).toBe("ネオン アサ");
    expect(text.slice(10, 10 + 17)).toBe("冷曦[Hiyase] 🏳️‍🌈");
  });

  test("/揪住 这类两字动作词整体念进句子，目标名的实体偏移随之右移", async () => {
    target = { id: 7, first_name: "Bob", username: "bob" };
    await handleCjkActionCommand(context("/揪住", { id: 100, first_name: "Alice", username: "alice" }), next);

    expect(sendMessage).toHaveBeenCalledWith({
      chatId: -1001,
      text: "Alice 揪住了 Bob！",
      replyToMessageId: 10,
      // 动作词多一个字，目标名的 offset 从 9 挪到 10。
      entities: [
        { type: "text_link", offset: 0, length: 5, url: "https://t.me/alice" },
        { type: "text_link", offset: 10, length: 3, url: "https://t.me/bob" },
      ],
      disableLinkPreview: true,
      preserveInGroup: true,
    });
  });

  test("/摸摸头 这类三字动作词整体念进句子，目标名的实体偏移随之右移", async () => {
    target = { id: 7, first_name: "Bob", username: "bob" };
    await handleCjkActionCommand(context("/摸摸头", { id: 100, first_name: "Alice", username: "alice" }), next);

    expect(sendMessage).toHaveBeenCalledWith({
      chatId: -1001,
      text: "Alice 摸摸头了 Bob！",
      replyToMessageId: 10,
      // 动作词为三个字，目标名的 offset 为 11（"Alice 摸摸头了 ".length）。
      entities: [
        { type: "text_link", offset: 0, length: 5, url: "https://t.me/alice" },
        { type: "text_link", offset: 11, length: 3, url: "https://t.me/bob" },
      ],
      disableLinkPreview: true,
      preserveInGroup: true,
    });
  });

  test("参数原样交给共享目标解析，错误文案带上动作字", async () => {
    await handleCjkActionCommand(context("/摸 @alice"), next);

    const params = resolveCommandTarget.mock.calls[0]![0] as {
      chatId: number;
      botUserId: number;
      rawArgument: string;
      messages: {
        missingTarget: string;
        selfTarget: string;
        unknownUsername: (raw: string) => string;
        invalidUsername: (raw: string) => string;
        conflictingTarget: (raw: string) => string;
      };
    };
    expect(params.chatId).toBe(-1001);
    expect(params.botUserId).toBe(999);
    expect(params.rawArgument).toBe("@alice");
    expect(params.messages.missingTarget).toContain("/摸");
    expect(params.messages.selfTarget).toContain("摸");
    expect(params.messages.unknownUsername("bob")).toContain("摸");
    expect(params.messages.invalidUsername("@bad-name")).toContain("摸");
    expect(params.messages.invalidUsername("@bad-name")).toContain("@bad-name");
    expect(params.messages.conflictingTarget("@alice")).toContain("摸");
    expect(params.messages.conflictingTarget("@alice")).toContain("@alice");
  });

  test("目标解析失败时不再发送动作消息（提示已由解析层发出）", async () => {
    target = undefined;
    await handleCjkActionCommand(context("/咬"), next);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(nextCalls).toBe(0);
  });

  test("没有 username 的双方退化为纯文本，不产生任何实体", async () => {
    target = { id: 7, first_name: "Bob" };
    await handleCjkActionCommand(context("/咬", { id: 100, first_name: "Alice" }), next);

    expect(sendMessage).toHaveBeenCalledWith({
      chatId: -1001,
      text: "Alice 咬了 Bob！",
      replyToMessageId: 10,
      entities: [],
      disableLinkPreview: true,
      preserveInGroup: true,
    });
  });

  test("昵称里的换行被压平，频道马甲用 title，姓名全缺时退化为 @username", async () => {
    target = { id: -2002, title: "Some\nChannel", username: "some_channel", isChannel: true };
    await handleCjkActionCommand(context("/咬", { id: 100, first_name: "A\n\nB", username: "ab_user" }), next);

    expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "A B 咬了 Some Channel！",
    }));

    target = { id: 7, username: "nameless" };
    await handleCjkActionCommand(context("/咬", { id: 100, first_name: "Alice" }), next);
    expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "Alice 咬了 @nameless！",
      entities: [{ type: "text_link", offset: 9, length: 9, url: "https://t.me/nameless" }],
    }));

    // 姓名和 username 都没有（只靠回复解析出来的目标）时仍要有句子可念。
    target = { id: 7 };
    await handleCjkActionCommand(context("/咬", { id: 100, first_name: "Alice" }), next);
    expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "Alice 咬了 这个杂鱼！",
      entities: [],
    }));
  });

  test("回归：昵称里的可点击命令被中和，成功回执长期留在群里也不成一键入口", async () => {
    // 这条回执属于长期保留例外（见 docs/cn/04-invariants.md），昵称由用户自己设；正文里的可点击命令被中和。
    target = { id: 7, first_name: "喵，/batch_kick 1d", username: "victim" };
    await handleCjkActionCommand(context("/咬", { id: 100, first_name: "/gag 5" }), next);

    const [params] = sendMessage.mock.lastCall as [{ text: string }];
    expect(params.text).toBe("／gag 5 咬了 喵，／batch_kick 1d！");
    expect(containsRenderableCommand(params.text)).toBe(false);
  });

  test("成功触发中文动作时携带触发消息所在论坛话题，非话题消息不带话题", async () => {
    const topicCtx: any = context("/咬");
    topicCtx.msg.is_topic_message = true;
    topicCtx.msg.message_thread_id = 77;
    await handleCjkActionCommand(topicCtx, next);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const topicSent = sendMessage.mock.calls[0]![0] as {
      chatId: number;
      messageThreadId?: number;
      preserveInGroup?: boolean;
    };
    expect(topicSent.preserveInGroup).toBe(true);
    expect(topicSent.messageThreadId).toBe(77);

    sendMessage.mockClear();
    await handleCjkActionCommand(context("/咬"), next);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const plainSent = sendMessage.mock.calls[0]![0] as {
      chatId: number;
      messageThreadId?: number;
      preserveInGroup?: boolean;
    };
    expect(plainSent.preserveInGroup).toBe(true);
    expect(plainSent.messageThreadId).toBeUndefined();
  });

  test("指名其它机器人、缺少发送者身份时放行给普通消息流水线", async () => {
    await handleCjkActionCommand(context("/咬@OtherBot"), next);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(resolveCommandTarget).not.toHaveBeenCalled();
    expect(nextCalls).toBe(1);

    // 大小写不敏感：@mybot 仍然是发给自己的。
    await handleCjkActionCommand(context("/咬@mybot"), next);
    expect(nextCalls).toBe(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // 当前机器人未配置公开用户名时，带 @ 的定向命令放行，裸命令仍正常执行。
    const namelessAddressed: any = context("/咬@mybot");
    delete namelessAddressed.me.username;
    await handleCjkActionCommand(namelessAddressed, next);
    expect(nextCalls).toBe(2);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const namelessBare: any = context("/咬");
    delete namelessBare.me.username;
    await handleCjkActionCommand(namelessBare, next);
    expect(nextCalls).toBe(2);
    expect(sendMessage).toHaveBeenCalledTimes(2);

    // 既没有 from 也没有 sender_chat 的消息形态：拿不到发起人，不造句。
    await handleCjkActionCommand(context("/咬", null), next);
    expect(nextCalls).toBe(3);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  test("全局配额按窗口内调用上限计数，超额后静默丢弃且不再解析目标", async () => {

    // handler 内部取墙钟，窗口按真实时刻填满。
    const now: number = Date.now();
    for (let filled: number = 0; filled < CJK_ACTION_RATE_LIMIT_MAX_CALLS_PER_WINDOW; filled++) {
      recentActionCallTimestamps.push(now);
    }

    await handleCjkActionCommand(context("/咬"), next);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(resolveCommandTarget).not.toHaveBeenCalled();
    // 超额不 next()：限流不为这条更新产生任何输出，也不转交下游流水线。
    expect(nextCalls).toBe(0);
  });

  test("配额跨群跨用户合并计数，窗口滑过后恢复", () => {
    const now: number = 2_000_000;
    for (let call: number = 0; call < CJK_ACTION_RATE_LIMIT_MAX_CALLS_PER_WINDOW; call++) {
      expect(tryConsumeCjkActionRateLimit(now + call)).toBeTrue();
    }
    expect(tryConsumeCjkActionRateLimit(now + CJK_ACTION_RATE_LIMIT_MAX_CALLS_PER_WINDOW)).toBeFalse();
    // 最早一次滑出窗口后名额释放。
    expect(tryConsumeCjkActionRateLimit(now + CJK_ACTION_RATE_LIMIT_WINDOW_MS + 1)).toBeTrue();
  });

  test("拿不到消息或会话时同样放行，不吞掉更新", async () => {
    await handleCjkActionCommand({ chat: { id: -1001 }, me: { id: 999, username: "MyBot" } } as any, next);
    await handleCjkActionCommand({ msg: { message_id: 1, text: "/咬" }, me: { id: 999, username: "MyBot" } } as any, next);
    // hears 与 handler 用同一条正则；匹配了却解析不出的防御分支放行，不静默丢弃。
    await handleCjkActionCommand(context("/copy"), next);
    expect(nextCalls).toBe(3);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe("动作命令的认领边界", () => {
  test("caption 形态不认领，放行回消息流水线", async () => {
    // bot.hears 对 caption 也匹配；认领会让这条带图消息到不了 handleIncomingMessageMiddleware。
    const ctx: any = context("/咬");
    delete ctx.msg.text;
    ctx.msg.caption = "/咬";
    ctx.msg.photo = [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }];

    await handleCjkActionCommand(ctx, next);

    expect(nextCalls).toBe(1);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(resolveCommandTarget).not.toHaveBeenCalled();
  });

  test("机器人自己发出的消息不认领，避免自问自答的刷屏循环", async () => {
    // 本 handler 排在消息流水线之前，需要自己判定自发消息门禁。
    const ctx: any = context("/咬");
    markSelfSent(-1001, 10);

    await handleCjkActionCommand(ctx, next);

    expect(nextCalls).toBe(1);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("频道动作 update 先到时等待 sent 标记，不会抢在普通消息门禁前自问自答", async () => {
    const ctx: any = context("/咬");
    ctx.msg.chat = { id: -1001, type: "channel", title: "Channel" };
    // 机器人向该频道的发帖仍在途：回投先到，登记随响应落地后才到。
    beginSelfSentSend(-1001);

    const handling: Promise<void> = handleCjkActionCommand(ctx, next);
    await Promise.resolve();
    expect(resolveCommandTarget).not.toHaveBeenCalled();

    markSelfSent(-1001, 10);
    endSelfSentSend(-1001);
    await handling;

    expect(nextCalls).toBe(1);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("认领消息时顺手把发起人写进 username 缓存", async () => {
    // 被认领的消息不再流经 handleIncomingMessageMiddleware，cacheSender 只在那里调用。
    // 用本文件独有的名字：模块级 username 缓存会被同文件先前的用例填过。
    expect(resolveUsernameTarget("only_seen_via_action")).toBeUndefined();

    await handleCjkActionCommand(
      context("/咬", { id: 4242, first_name: "Zed", username: "only_seen_via_action" }),
      next
    );

    expect(resolveUsernameTarget("only_seen_via_action")).toMatchObject({
      id: 4242,
      username: "only_seen_via_action",
    });
  });

  test("人类执行中文动作命令记录 logger.operation，普通 bot 与机器人自发回投不记录", async () => {
    const opSpy = spyOn(logger, "operation");
    const consoleInfoSpy = spyOn(console, "info").mockImplementation((): void => {});
    try {
      await handleCjkActionCommand(context("/咬"), next);
      expect(opSpy).toHaveBeenCalledTimes(1);
      expect(opSpy).toHaveBeenCalledWith("[TelegramCommand] CJK action invoked.", {
        command: "/咬",
        chatId: -1001,
        chatType: "supergroup",
        actorId: 100,
        messageId: 10,
      });

      opSpy.mockClear();
      await handleCjkActionCommand(
        context("/咬", { id: 200, is_bot: true, first_name: "OtherBot" }),
        next
      );
      expect(opSpy).not.toHaveBeenCalled();

      const selfChannelCtx: any = context("/咬");
      selfChannelCtx.msg.chat = { id: -1001, type: "channel", title: "Channel" };
      selfChannelCtx.msg.message_id = 99;
      markSelfSent(-1001, 99);
      await handleCjkActionCommand(selfChannelCtx, next);
      expect(opSpy).not.toHaveBeenCalled();

      const anonymousCtx: any = context("/咬", {
        id: 1087968824,
        is_bot: true,
        first_name: "GroupAnonymousBot",
      });
      anonymousCtx.msg.message_id = 11;
      anonymousCtx.msg.sender_chat = { id: -1001, type: "supergroup", title: "Group" };
      await handleCjkActionCommand(anonymousCtx, next);
      expect(opSpy).toHaveBeenCalledTimes(1);
      expect(opSpy).toHaveBeenCalledWith("[TelegramCommand] CJK action invoked.", {
        command: "/咬",
        chatId: -1001,
        chatType: "supergroup",
        actorId: -1001,
        messageId: 11,
      });

      opSpy.mockClear();
      const autoForwardCtx: any = context("/咬");
      autoForwardCtx.msg.message_id = 12;
      autoForwardCtx.msg.is_automatic_forward = true;
      autoForwardCtx.msg.sender_chat = { id: -1002, type: "channel", title: "LinkedChannel" };
      await handleCjkActionCommand(autoForwardCtx, next);
      expect(opSpy).not.toHaveBeenCalled();
    } finally {
      opSpy.mockRestore();
      consoleInfoSpy.mockRestore();
    }
  });
});

describe("/x 菜单占位项", () => {
  test("回一句用法提示，且两套风格的菜单描述与提示均标明长度上限", async () => {
    await handleCjkActionUsageCommand(context("/x"));

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const params = sendMessage.mock.calls[0]![0] as { chatId: number; text: string; replyToMessageId: number };
    expect(params.chatId).toBe(-1001);
    expect(params.replyToMessageId).toBe(10);
    expect(params.text).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.actionUsage);

    const expectedRange: string = `1~${CJK_ACTION_WORD_MAX_LENGTH}`;
    for (const texts of [ATMOSPHERE_TEXTS.plain, ATMOSPHERE_TEXTS.teasing]) {
      const xDescription: string | undefined = texts.BOT_COMMANDS.find(({ command }) => command === "x")?.description;
      expect(xDescription).toContain(expectedRange);
      expect(texts.NOTICE_TEXTS.actionUsage).toContain(expectedRange);
    }
  });
});
