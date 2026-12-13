/**
 * 在真实 grammY Bot 上安装注册链并通过 handleUpdate 分发夹具更新，核对
 * handler 顺序、过滤范围和认领后的终止行为。handler 本体只记录调用，
 * 注册、过滤和链调度均使用生产实现。
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { loggerStub } from "../helpers/loggerMock";
import { CJK_ACTION_WORD_MAX_LENGTH } from "../../packages/consts/commands";
import { QA_QUERY_PAGE_CALLBACK_PREFIX } from "../../packages/consts/qa";
import { markSelfSent } from "../../packages/infra/selfSentTracker";
import type { Bot, Context } from "grammy";

/** 本次 update 命中的 handler 名，按调用顺序。 */
const calls: string[] = [];
/** 统一命令入口从 grammY 收到的参数，保留子命令和目标原文。 */
const commandArguments: { handler: string; argument: string }[] = [];
/**
 * `/wed` 与看板翻页的 mock 是否直接返回布尔。
 * 缺省返回 Promise，覆盖分发函数等待后再决定的路径。
 */
let callbackClaimsAreSync: boolean = false;
/** 为 true 时 confirmLuckDraw 返回异步 Promise，覆盖链首等待异步回执后再继续分发的路径。 */
let confirmLuckDrawAsync: boolean = false;
/** 各条 ingress 与按钮认领是否认领本条 update；每个用例自行设置。 */
const claims: {
  antiRaid: boolean;
  deleteMessage: boolean;
  gag: boolean;
  qa: boolean;
  qaBoard: boolean;
  wed: boolean;
} = {
  antiRaid: false,
  deleteMessage: false,
  gag: false,
  qa: false,
  qaBoard: false,
  wed: false,
};
/** hears 交给中文动作命令 handler 的 `ctx.match`，按调用顺序。 */
const cjkMatches: (string | undefined)[][] = [];
/** 两道前置网关的判定；缺省全放行。 */
const gates: { init: boolean; privateCommand: boolean; privateProxy: boolean } = {
  init: true,
  privateCommand: true,
  privateProxy: false,
};

function record(name: string): (ctx?: Context) => Promise<void> {
  return (ctx?: Context): Promise<void> => {
    calls.push(name);
    if (ctx !== undefined && typeof ctx.match === "string") {
      commandArguments.push({ handler: name, argument: ctx.match });
    }
    return Promise.resolve();
  };
}

/** 命令名 -> 该命令应当命中的 handler 导出名。 */
const COMMAND_HANDLERS: Readonly<Record<string, string>> = {
  permission: "handlePermissionCommand",
  white: "handleWhiteCommand",
  copy: "handleCopyCommand",
  translate: "handleTranslateCommand",
  icon: "handleIconCommand",
  wed: "dispatchWedCommand",
  h_image: "handleHImageCommand",
  info: "handleInfoCommand",
  block: "handleBlockCommand",
  batch_kick: "handleBatchKickCommand",
  ai_chat: "handleAiChatCommand",
  clear_context: "handleClearContextCommand",
  ad_detect: "handleAdDetectCommand",
  flood_control: "handleFloodControlCommand",
  antiraid: "handleAntiRaidCommand",
  bot_status: "handleBotStatusCommand",
  mood: "handleMoodCommand",
  init: "handleInitCommand",
  quiet: "handleQuietCommand",
  unquiet: "handleUnquietCommand",
  mute: "handleMuteCommand",
  unmute: "handleUnmuteCommand",
  gag: "handleGagCommand",
  ungag: "handleUngagCommand",
  delete_message: "handleDeleteMessageCommand",
  send: "handleSendCommand",
  qa: "handleQaCommand",
  x: "handleCjkActionUsageCommand",
};

const commandsModule: Record<string, unknown> = {
  confirmLuckDraw: (): Promise<void> | undefined => {
    if (!confirmLuckDrawAsync) return undefined;
    return Promise.resolve().then((): void => {
      calls.push("confirmLuckDraw");
    });
  },
  // 中文动作命令按原文 hears；不认领时由 handler 自己 next()，这里照搬那条语义。
  handleCjkActionCommand: (ctx: Context, next: () => Promise<void>): Promise<void> => {
    calls.push("handleCjkActionCommand");
    cjkMatches.push(Array.isArray(ctx.match) ? [...ctx.match] : []);
    return next();
  },
  // 删除目标 ingress 同步返回布尔，不分配 Promise。
  handleDeleteMessageIngress: (): boolean => {
    calls.push("handleDeleteMessageIngress");
    return claims.deleteMessage;
  },
  handleGagMessageIngress: (): Promise<boolean> => {
    calls.push("handleGagMessageIngress");
    return Promise.resolve(claims.gag);
  },
  handleQaMessageIngress: (): Promise<boolean> => {
    calls.push("handleQaMessageIngress");
    return Promise.resolve(claims.qa);
  },
  dispatchWedCallback: (): boolean | Promise<boolean> => {
    calls.push("dispatchWedCallback");
    return callbackClaimsAreSync ? claims.wed : Promise.resolve(claims.wed);
  },
  handleQaBoardCallback: (): boolean | Promise<boolean> => {
    calls.push("handleQaBoardCallback");
    return callbackClaimsAreSync ? claims.qaBoard : Promise.resolve(claims.qaBoard);
  },
  handleInlineQuery: record("handleInlineQuery"),
  handleLuckChosenInlineResult: record("handleLuckChosenInlineResult"),
};
for (const handlerName of new Set(Object.values(COMMAND_HANDLERS))) {
  commandsModule[handlerName] = record(handlerName);
}

mock.module("../../packages/commands", () => commandsModule);
mock.module("../../packages/mini-app-api-server/picker/sharedMessage", () => ({
  handleMiniAppSharedMessage: (): Promise<boolean> => {
    calls.push("handleMiniAppSharedMessage");
    return Promise.resolve(true);
  },
}));
mock.module("../../packages/auto", () => ({
  handleIncomingMessageMiddleware: (): undefined => {
    calls.push("handleIncomingMessageMiddleware");
    return undefined;
  },
  handleReaction: record("handleReaction"),
}));
mock.module("../../packages/antiRaid", () => ({
  handleChatMemberUpdate: record("handleChatMemberUpdate"),
  handleAntiRaidMessageIngress: (): Promise<boolean> => {
    calls.push("handleAntiRaidMessageIngress");
    return Promise.resolve(claims.antiRaid);
  },
  handleVerificationCallback: record("handleVerificationCallback"),
}));
/** 迁移收尾收到的参数，按调用顺序。 */
const departures: (readonly [number, string])[] = [];
mock.module("../../packages/infra/botAdmin", () => ({
  handleMyChatMemberUpdate: record("handleMyChatMemberUpdate"),
  completeChatDeparture: (chatId: number, reason: string): Promise<void> => {
    calls.push("completeChatDeparture");
    departures.push([chatId, reason]);
    return Promise.resolve();
  },
}));
/** 拦截并校验各命令触发的 `logger.operation` 审计调用。 */
const loggerOperation = mock((..._args: unknown[]): void => {});
mock.module("../../packages/infra/logger", () => ({
  logger: loggerStub({ operation: loggerOperation }),
}));
mock.module("../../packages/infra/identityStorage", () => ({
  isIdentityPolicyCached: (): boolean => true,
  prefetchIdentityPolicies: (): Promise<boolean> => Promise.resolve(true),
}));
mock.module("../../packages/infra/updateGate", () => ({
  shouldPassInitGate: (): boolean => gates.init,
  shouldPassPrivateCommandGate: (): boolean => gates.privateCommand,
  shouldRoutePrivateProxyMessage: (): boolean => gates.privateProxy,
}));
mock.module("../../packages/users/messageOrigin", () => ({
  messageOriginIdentityId: (): undefined => undefined,
}));

const { Bot: RealBot } = await import("grammy");
const { registerHandlers } = await import("../../packages/app/registerHandlers");
const { wedMemberFlushState, wedMemberStates, resetWedMemberStates } = await import("../../packages/cache/main/wedMembers");
const { getOrCreateChatState } = await import("../../packages/infra/chatStateStorage");

const BOT_ID: number = 4242;
const BOT_USERNAME: string = "tensai_bot";
const CHAT = { id: -1001234567890, type: "supergroup", title: "dispatch" } as const;
const CHANNEL = { id: -1009876543210, type: "channel", title: "dispatch channel" } as const;
const FROM = { id: 42, is_bot: false, first_name: "Stable" } as const;

const bot: Bot = new RealBot("1:AAA", {
  botInfo: {
    id: BOT_ID,
    is_bot: true,
    first_name: "Tensai",
    username: BOT_USERNAME,
    can_join_groups: true,
    can_read_all_group_messages: true,
    supports_guest_queries: false,
    supports_inline_queries: true,
    needs_inline_query_location: false,
    can_connect_to_business: false,
    has_main_web_app: false,
    has_topics_enabled: false,
    allows_users_to_create_topics: false,
    has_topic_sidebar: false,
    can_manage_bots: false,
    supports_join_request_queries: false,
  },
});
registerHandlers(bot);

let nextUpdateId: number = 1;

/** 群消息 update；`entities` 由调用方决定，命令用例自己给 bot_command。 */
function groupMessage(text: string, entities?: readonly unknown[]): unknown {
  nextUpdateId += 1;
  return {
    update_id: nextUpdateId,
    message: {
      message_id: nextUpdateId,
      date: 1,
      chat: CHAT,
      from: FROM,
      text,
      ...(entities === undefined ? {} : { entities }),
    },
  };
}

/** 把 `/name…` 渲染成带 offset 0 的 bot_command 实体，与 Telegram 一致。 */
function commandMessage(text: string): unknown {
  const length: number = text.split(" ")[0]!.length;
  return groupMessage(text, [{ type: "bot_command", offset: 0, length }]);
}

async function dispatch(update: unknown): Promise<readonly string[]> {
  calls.length = 0;
  departures.length = 0;
  commandArguments.length = 0;
  cjkMatches.length = 0;
  loggerOperation.mockClear();
  await bot.handleUpdate(update as Parameters<Bot["handleUpdate"]>[0]);
  return [...calls];
}

beforeEach((): void => {
  resetWedMemberStates();
  getOrCreateChatState(CHAT.id).isInitEnabled = true;
  loggerOperation.mockClear();
  confirmLuckDrawAsync = false;
  claims.antiRaid = false;
  claims.deleteMessage = false;
  claims.gag = false;
  claims.qa = false;
  claims.qaBoard = false;
  claims.wed = false;
  callbackClaimsAreSync = false;
  gates.init = true;
  gates.privateCommand = true;
  gates.privateProxy = false;
});

describe("registerHandlers 分发", () => {
  test.each([
    ["copy", "", "handleCopyCommand"],
    ["copy", "stop", "handleCopyCommand"],
    ["copy", "reverse @alice", "handleCopyCommand"],
    ["copy", "nya", "handleCopyCommand"],
    ["qa", "set", "handleQaCommand"],
    ["qa", "query 问题 含空格", "handleQaCommand"],
    ["qa", "remove 第一行\n第二行", "handleQaCommand"],
    ["mood", "query", "handleMoodCommand"],
    ["mood", "switch", "handleMoodCommand"],
    ["icon", "steal @alice", "handleIconCommand"],
    ["icon", "reset", "handleIconCommand"],
  ])("/%s %s 与定向命令均保留完整参数", async (command, argument, handler) => {
    for (const suffix of ["", `@${BOT_USERNAME}`]) {
      const observed: readonly string[] = await dispatch(commandMessage(`/${command}${suffix} ${argument}`));
      expect(observed).toContain(handler);
      expect(observed).not.toContain("handleIncomingMessageMiddleware");
      expect(commandArguments).toContainEqual({ handler, argument });
    }
  });

  test.each(["r_copy", "nya_copy", "stop_copy", "set_qa", "query_qa", "remove_qa", "query_mood", "switch_mood", "steal_icon", "reset_icon"])("/%s 不触发统一命令处理器", async (command) => {
    const observed: readonly string[] = await dispatch(commandMessage(`/${command}`));
    for (const handler of ["handleCopyCommand", "handleQaCommand", "handleMoodCommand", "handleIconCommand"]) {
      expect(observed).not.toContain(handler);
    }
  });

  test("全部命令经 :entities:bot_command 子链落到各自 handler，且不再进消息兜底", async () => {
    for (const [command, handler] of Object.entries(COMMAND_HANDLERS)) {
      const observed: readonly string[] = await dispatch(commandMessage(`/${command}`));
      // 命令消息同样先过各 ingress：待验证成员发的命令计入刷屏窗口、删除目标与被 gag 的命令消息不继续，`/qa set` 表单投递先被认领。
      expect(observed).toEqual([
        "handleAntiRaidMessageIngress",
        "handleDeleteMessageIngress",
        "handleGagMessageIngress",
        "handleQaMessageIngress",
        handler,
      ]);
      expect(observed).not.toContain("handleIncomingMessageMiddleware");
    }
  });

  test("带 @ 后缀的命令仍命中同一 handler，指向别的 bot 时不认领", async () => {
    expect(await dispatch(commandMessage(`/permission@${BOT_USERNAME}`)))
      .toContain("handlePermissionCommand");
    const other: readonly string[] = await dispatch(commandMessage("/permission@other_bot"));
    expect(other).not.toContain("handlePermissionCommand");
    // 不是发给本 bot 的命令按普通消息继续流转。
    expect(other).toContain("handleIncomingMessageMiddleware");
  });

  test("bot_command 实体不在 offset 0 时不算命令，落回消息兜底", async () => {
    const observed: readonly string[] = await dispatch(
      groupMessage("看 /permission", [{ type: "bot_command", offset: 2, length: 11 }])
    );
    expect(observed).not.toContain("handlePermissionCommand");
    expect(observed).toContain("handleIncomingMessageMiddleware");
    expect(loggerOperation).not.toHaveBeenCalled();
  });

  test("ASCII 命令对人类与匿名/频道马甲记录 logger.operation，普通群消息与普通 bot 不记录且不泄露命令参数", async () => {
    const secretArg = "sensitive-command-argument-xyz";
    for (const command of Object.keys(COMMAND_HANDLERS)) {
      await dispatch(commandMessage(`/${command} ${secretArg}`));
      expect(loggerOperation).toHaveBeenCalledTimes(1);
      expect(loggerOperation).toHaveBeenCalledWith(
        "[TelegramCommand] Slash command invoked.",
        {
          command: `/${command}`,
          chatId: CHAT.id,
          chatType: CHAT.type,
          actorId: FROM.id,
          messageId: nextUpdateId,
        }
      );
      expect(JSON.stringify(loggerOperation.mock.calls[0])).not.toContain(secretArg);
    }

    const plainObserved: readonly string[] = await dispatch(groupMessage("hello group"));
    expect(plainObserved).toContain("handleIncomingMessageMiddleware");
    expect(loggerOperation).not.toHaveBeenCalled();

    nextUpdateId += 1;
    await dispatch({
      update_id: nextUpdateId,
      message: {
        message_id: nextUpdateId,
        date: 1,
        chat: CHAT,
        from: { id: 888, is_bot: true, first_name: "OtherBot" },
        text: "/info",
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
      },
    });
    expect(loggerOperation).not.toHaveBeenCalled();

    nextUpdateId += 1;
    const anonymousMsgId: number = nextUpdateId;
    await dispatch({
      update_id: nextUpdateId,
      message: {
        message_id: anonymousMsgId,
        date: 1,
        chat: CHAT,
        from: { id: 1087968824, is_bot: true, first_name: "GroupAnonymousBot" },
        sender_chat: { id: CHAT.id, type: "supergroup", title: CHAT.title },
        text: "/info",
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
      },
    });
    expect(loggerOperation).toHaveBeenCalledTimes(1);
    expect(loggerOperation).toHaveBeenCalledWith(
      "[TelegramCommand] Slash command invoked.",
      {
        command: "/info",
        chatId: CHAT.id,
        chatType: CHAT.type,
        actorId: CHAT.id,
        messageId: anonymousMsgId,
      }
    );

    loggerOperation.mockClear();
    nextUpdateId += 1;
    await dispatch({
      update_id: nextUpdateId,
      message: {
        message_id: nextUpdateId,
        date: 1,
        chat: CHAT,
        sender_chat: CHANNEL,
        is_automatic_forward: true,
        text: "/info",
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
      },
    });
    expect(loggerOperation).not.toHaveBeenCalled();

    nextUpdateId += 1;
    markSelfSent(CHANNEL.id, nextUpdateId);
    await dispatch({
      update_id: nextUpdateId,
      channel_post: {
        message_id: nextUpdateId,
        date: 1,
        chat: CHANNEL,
        sender_chat: CHANNEL,
        text: "/info",
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
      },
    });
    expect(loggerOperation).not.toHaveBeenCalled();

    nextUpdateId += 1;
    const channelPostMsgId: number = nextUpdateId;
    await dispatch({
      update_id: nextUpdateId,
      channel_post: {
        message_id: channelPostMsgId,
        date: 1,
        chat: CHANNEL,
        sender_chat: CHANNEL,
        text: "/info",
        entities: [{ type: "bot_command", offset: 0, length: 5 }],
      },
    });
    expect(loggerOperation).toHaveBeenCalledTimes(1);
    expect(loggerOperation).toHaveBeenCalledWith(
      "[TelegramCommand] Slash command invoked.",
      {
        command: "/info",
        chatId: CHANNEL.id,
        chatType: CHANNEL.type,
        actorId: CHANNEL.id,
        messageId: channelPostMsgId,
      }
    );
  });

  test("没有 bot_command 实体的消息一次跳过整组命令，直达 hears 与消息兜底", async () => {
    // 整组命令 handler 都不执行。
    expect(await dispatch(groupMessage("普通群消息"))).toEqual([
      "handleAntiRaidMessageIngress",
      "handleDeleteMessageIngress",
      "handleGagMessageIngress",
      "handleQaMessageIngress",
      "handleIncomingMessageMiddleware",
    ]);
  });

  test("中文动作命令走 hears，且排在消息兜底之前", async () => {
    const observed: readonly string[] = await dispatch(groupMessage("/咬"));
    expect(observed).toContain("handleCjkActionCommand");
    expect(observed.indexOf("handleCjkActionCommand"))
      .toBeLessThan(observed.indexOf("handleIncomingMessageMiddleware"));
  });

  test("中文动作命令外闸：正文或图注以 / 开头才进 hears，频道帖同样覆盖，ctx.match 为正则结果", async () => {
    expect(await dispatch(groupMessage(`/贴贴@${BOT_USERNAME} 你`))).toContain("handleCjkActionCommand");
    expect(cjkMatches).toEqual([[`/贴贴@${BOT_USERNAME} `, "贴贴", BOT_USERNAME]]);
    expect(await dispatch(groupMessage(`/摸摸头@${BOT_USERNAME} 你`))).toContain("handleCjkActionCommand");
    expect(cjkMatches).toEqual([[`/摸摸头@${BOT_USERNAME} `, "摸摸头", BOT_USERNAME]]);
    nextUpdateId += 1;
    expect(await dispatch({
      update_id: nextUpdateId,
      message: { message_id: nextUpdateId, date: 1, chat: CHAT, from: FROM, photo: [], caption: "/咬" },
    })).toContain("handleCjkActionCommand");
    nextUpdateId += 1;
    expect(await dispatch({
      update_id: nextUpdateId,
      channel_post: { message_id: nextUpdateId, date: 1, chat: CHANNEL, text: "/摸 大家" },
    })).toEqual(["handleQaMessageIngress", "handleCjkActionCommand", "handleIncomingMessageMiddleware"]);
    for (const text of ["咬", " /咬", `/${"咬".repeat(CJK_ACTION_WORD_MAX_LENGTH + 1)}`, "／咬"]) {
      expect(await dispatch(groupMessage(text))).not.toContain("handleCjkActionCommand");
    }
    expect(cjkMatches).toHaveLength(0);
  });

  test("频道帖里的命令同样命中：命令组覆盖 channel_post", async () => {
    nextUpdateId += 1;
    const observed: readonly string[] = await dispatch({
      update_id: nextUpdateId,
      channel_post: {
        message_id: nextUpdateId,
        date: 1,
        chat: CHANNEL,
        text: "/qa set",
        entities: [{ type: "bot_command", offset: 0, length: 3 }],
      },
    });
    expect(observed).toContain("handleQaCommand");
    // 频道帖不进 Anti-Raid / 删除目标 / gag 那三条只挂在 message 上的 ingress。
    expect(observed).not.toContain("handleAntiRaidMessageIngress");
    expect(observed).not.toContain("handleDeleteMessageIngress");
    expect(observed).toContain("handleQaMessageIngress");
  });

  test("Anti-Raid ingress 认领后整条 update 终止", async () => {
    claims.antiRaid = true;
    expect(await dispatch(commandMessage("/permission")))
      .toEqual(["handleAntiRaidMessageIngress"]);
  });

  test("删除目标 ingress 排在 Anti-Raid 之后、gag 之前，认领后整条 update 终止", async () => {
    claims.deleteMessage = true;
    expect(await dispatch(commandMessage("/permission"))).toEqual([
      "handleAntiRaidMessageIngress",
      "handleDeleteMessageIngress",
    ]);
    expect(await dispatch(groupMessage("普通群消息"))).toEqual([
      "handleAntiRaidMessageIngress",
      "handleDeleteMessageIngress",
    ]);
    claims.antiRaid = true;
    expect(await dispatch(groupMessage("普通群消息"))).toEqual(["handleAntiRaidMessageIngress"]);
  });

  test("gag ingress 认领后整条 update 终止", async () => {
    claims.gag = true;
    expect(await dispatch(commandMessage("/permission"))).toEqual([
      "handleAntiRaidMessageIngress",
      "handleDeleteMessageIngress",
      "handleGagMessageIngress",
    ]);
  });

  test("/qa set 表单投递认领后整条 update 终止", async () => {
    claims.qa = true;
    expect(await dispatch(groupMessage("回答: 一段答案"))).toEqual([
      "handleAntiRaidMessageIngress",
      "handleDeleteMessageIngress",
      "handleGagMessageIngress",
      "handleQaMessageIngress",
    ]);
  });

  test("init 网关拒绝时命令与消息流水线都不执行", async () => {
    gates.init = false;
    expect(await dispatch(commandMessage("/permission"))).toEqual([]);
    expect(await dispatch(commandMessage("/wed"))).toEqual([]);
    expect(await dispatch(groupMessage("普通群消息"))).toEqual([]);
    expect(await dispatch({
      update_id: ++nextUpdateId,
      callback_query: {
        id: "wed-uninitialized", from: FROM, chat_instance: "ci", data: `wed:${FROM.id}:2:change`,
        message: { message_id: 7, date: 1, chat: CHAT },
      },
    })).toEqual([]);
    expect(wedMemberStates.size).toBe(0);
  });

  test("发言更新填充 /wed 成员缓存，/wed 命令同样经过消息保护链", async () => {
    await dispatch(groupMessage("普通群消息"));
    expect([...wedMemberStates.get(CHAT.id)!.members.keys()]).toEqual([FROM.id]);
    expect(await dispatch(commandMessage("/wed"))).toEqual([
      "handleAntiRaidMessageIngress", "handleDeleteMessageIngress", "handleGagMessageIngress", "handleQaMessageIngress", "dispatchWedCommand",
    ]);
    claims.antiRaid = true;
    expect(await dispatch(commandMessage("/wed"))).toEqual(["handleAntiRaidMessageIngress"]);
  });

  test.each(["chat_member", "left_chat_member"])("停用群仍通过 %s 清理退群 ID，且不放行其他业务", async (kind: string) => {
    await dispatch(groupMessage("普通群消息"));
    const state = wedMemberStates.get(CHAT.id)!;
    const members = state.members;
    gates.init = false;
    getOrCreateChatState(CHAT.id).isInitEnabled = false;
    const departure = kind === "chat_member" ? {
      chat_member: {
        chat: CHAT, from: FROM, date: 1,
        old_chat_member: { status: "member", user: FROM },
        new_chat_member: { status: "left", user: FROM },
      },
    } : {
      message: { message_id: 7, chat: CHAT, from: FROM, date: 1, left_chat_member: FROM },
    };
    expect(await dispatch({ update_id: ++nextUpdateId, ...departure })).toEqual([]);
    expect(state.members).toBe(members);
    expect(members.size).toBe(0);
    expect(wedMemberFlushState.changes).toBe(2);
    expect(state.dirty).toBeTrue();
    expect(await dispatch(groupMessage("停用期间的发言"))).toEqual([]);
    expect(await dispatch({ update_id: ++nextUpdateId, ...departure })).toEqual([]);
    expect(wedMemberFlushState.changes).toBe(2);
    expect(members.size).toBe(0);
    resetWedMemberStates();
    expect(await dispatch({ update_id: ++nextUpdateId, ...departure })).toEqual([]);
    expect(wedMemberStates.size).toBe(0);
  });

  test("/wed 与翻页看板先认领 callback_query，未认领才交给入群验证", async () => {
    nextUpdateId += 1;
    const query = {
      id: "q1",
      from: FROM,
      chat_instance: "ci",
      data: `${QA_QUERY_PAGE_CALLBACK_PREFIX}2`,
      message: { message_id: 7, date: 1, chat: CHAT },
    };
    claims.qaBoard = true;
    expect(await dispatch({ update_id: nextUpdateId, callback_query: query }))
      .toEqual(["dispatchWedCallback", "handleQaBoardCallback"]);
    claims.qaBoard = false;
    claims.wed = false;
    nextUpdateId += 1;
    expect(await dispatch({ update_id: nextUpdateId, callback_query: query }))
      .toEqual(["dispatchWedCallback", "handleQaBoardCallback", "handleVerificationCallback"]);
    claims.wed = true;
    expect(await dispatch({ update_id: ++nextUpdateId, callback_query: { ...query, data: "wed:42:2:change" } }))
      .toEqual(["dispatchWedCallback"]);
  });

  test("翻页与 /wed 同步返回布尔时，认领顺序与终止行为不变", async () => {
    callbackClaimsAreSync = true;
    const query = {
      id: "q1",
      from: FROM,
      chat_instance: "ci",
      data: "verify:42:3",
      message: { message_id: 7, date: 1, chat: CHAT },
    };
    expect(await dispatch({ update_id: ++nextUpdateId, callback_query: query }))
      .toEqual(["dispatchWedCallback", "handleQaBoardCallback", "handleVerificationCallback"]);
    claims.wed = true;
    expect(await dispatch({ update_id: ++nextUpdateId, callback_query: query }))
      .toEqual(["dispatchWedCallback"]);
    claims.wed = false;
    claims.qaBoard = true;
    expect(await dispatch({ update_id: ++nextUpdateId, callback_query: query }))
      .toEqual(["dispatchWedCallback", "handleQaBoardCallback"]);
  });

  test("非消息 update 各自落到对应 handler", async () => {
    const member = {
      chat: CHAT,
      from: FROM,
      date: 1,
      old_chat_member: { status: "left", user: FROM },
      new_chat_member: { status: "member", user: FROM },
    };
    nextUpdateId += 1;
    expect(await dispatch({ update_id: nextUpdateId, chat_member: member }))
      .toEqual(["handleChatMemberUpdate"]);
    nextUpdateId += 1;
    expect(await dispatch({ update_id: nextUpdateId, my_chat_member: member }))
      .toEqual(["handleMyChatMemberUpdate"]);
    nextUpdateId += 1;
    expect(await dispatch({
      update_id: nextUpdateId,
      message_reaction: {
        chat: CHAT, message_id: 3, user: FROM, date: 1, old_reaction: [], new_reaction: [],
      },
    })).toEqual(["handleReaction"]);
    nextUpdateId += 1;
    expect(await dispatch({
      update_id: nextUpdateId,
      inline_query: { id: "i1", from: FROM, query: "", offset: "" },
    })).toEqual(["handleInlineQuery"]);
    nextUpdateId += 1;
    expect(await dispatch({
      update_id: nextUpdateId,
      chosen_inline_result: { result_id: "r1", from: FROM, query: "" },
    })).toEqual(["handleLuckChosenInlineResult"]);
  });
});

describe("群升级迁移", () => {
  /** 受管普通群升级为超级群后，旧群收到的那条迁移服务消息（正文为空）。 */
  function migrationMessage(): unknown {
    const update: { message: Record<string, unknown> } = groupMessage("") as { message: Record<string, unknown> };
    update.message.migrate_to_chat_id = -100_999;
    return update;
  }

  test("受管旧群收到迁移消息时按群已不存在收尾并终止本条 update；未过初始化网关的群不收尾", async () => {
    expect(await dispatch(migrationMessage())).toEqual(["completeChatDeparture"]);
    expect(departures).toEqual([[CHAT.id, "gone"]]);

    gates.init = false;
    expect(await dispatch(migrationMessage())).not.toContain("completeChatDeparture");
    expect(departures).toEqual([]);
  });

  test("users_shared 与 chat_shared 服务消息直通 Mini App 选择器消费并终止后续链", async () => {
    const usersSharedUpdate: { message: Record<string, unknown> } = groupMessage("") as {
      message: Record<string, unknown>;
    };
    usersSharedUpdate.message.users_shared = { request_id: 1, users: [{ user_id: 42 }] };
    expect(await dispatch(usersSharedUpdate)).toEqual(["handleMiniAppSharedMessage"]);

    const chatSharedUpdate: { message: Record<string, unknown> } = groupMessage("") as {
      message: Record<string, unknown>;
    };
    chatSharedUpdate.message.chat_shared = { request_id: 2, chat_id: -100_888 };
    expect(await dispatch(chatSharedUpdate)).toEqual(["handleMiniAppSharedMessage"]);
  });

  test("异步 confirmLuckDraw 在完成结算后才放行后续中间件链", async () => {
    confirmLuckDrawAsync = true;
    expect(await dispatch(groupMessage("运势回执正文"))).toEqual([
      "confirmLuckDraw",
      "handleAntiRaidMessageIngress",
      "handleDeleteMessageIngress",
      "handleGagMessageIngress",
      "handleQaMessageIngress",
      "handleIncomingMessageMiddleware",
    ]);
  });
});
