import { describe, expect, test } from "bun:test";
import {
  assertTelegramChatId,
  decodeChatStateData,
  encodeChatStateData,
} from "../../packages/database/codec/chatState";
import { InputValidationError } from "../../packages/libs/inputValidation";
import type { BotChatPermissions } from "../../packages/types/telegram";
import { botPermissions } from "../helpers/botPermissions";
import { chatStateOf } from "../helpers/chatState";
import { DELETE_MESSAGE_CHAT_TARGET_MAX } from "../../packages/consts/deleteMessage";

describe("chat_states codec", () => {
  test("当前翻译开关严格往返，运行时拒绝旧开关名称", () => {
    const text: string = encodeChatStateData(chatStateOf({ isTranslationEnabled: true }), "chat_states[-1001].status");
    expect(decodeChatStateData(text, "chat_states[-1001].status").isTranslationEnabled).toBe(true);
    for (const [value, expectedMessage] of [
      [{ isJATranslationEnabled: true }, "chat_states[-1001].status: $ must be an object containing only supported chat-state fields."],
      [{ isJATranslationEnabled: true, isTranslationEnabled: true }, "chat_states[-1001].status: $ must be an object containing only supported chat-state fields."],
      [{ isTranslationEnabled: "true" }, "chat_states[-1001].status: $.isTranslationEnabled must be a boolean."],
    ] as const) {
      let thrown: unknown;
      try {
        decodeChatStateData(JSON.stringify(value), "chat_states[-1001].status");
      } catch (error: unknown) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(InputValidationError);
      expect((thrown as InputValidationError).message).toBe(expectedMessage);
    }
  });

  test("完整权限、功能开关和 lockdown 严格往返", () => {
    const permissions: BotChatPermissions = botPermissions({
      canDeleteMessages: true,
      canRestrictMembers: true,
      canPinMessages: true,
    });
    const text: string = encodeChatStateData(chatStateOf({
      isInitEnabled: true,
      isFloodControlEnabled: true,
      botPermissions: permissions,
      lockdown: {
        phase: "restoring",
        intentId: 2,
        announced: false,
        originalPermissions: { can_invite_users: true },
        expiresAt: 3_000,
      },
    }), "chat_states[-1001].status");
    expect(decodeChatStateData(text, "chat_states[-1001].status")).toEqual({
      quietUntil: undefined,
      lockdown: {
        phase: "restoring",
        intentId: 2,
        announced: false,
        originalPermissions: { can_invite_users: true },
        expiresAt: 3_000,
      },
      isAIChatEnabled: false,
      isTranslationEnabled: false,
      isAdDetectEnabled: false,
      isFloodControlEnabled: true,
      isAntiRaidEnabled: false,
      isInitEnabled: true,
      botPermissions: permissions,
      title: undefined,
      isProxySendEnabled: false,
    });
  });

  test("封锁公告的 message ID 必须能原样往返：重启接管的那一轮靠它删公告", () => {
    const text: string = encodeChatStateData(chatStateOf({
      lockdown: {
        phase: "active",
        intentId: 5,
        announced: true,
        announcementMessageId: 900,
        originalPermissions: { can_invite_users: true },
        expiresAt: 9_000,
      },
    }), "chat_states[-1001].status");
    expect(decodeChatStateData(text, "chat_states[-1001].status").lockdown).toEqual({
      phase: "active",
      intentId: 5,
      announced: true,
      announcementMessageId: 900,
      originalPermissions: { can_invite_users: true },
      expiresAt: 9_000,
    });
  });

  test("announced 与公告 message ID 必须同时成立或同时不成立", () => {
    const lockdown = (fields: Record<string, unknown>): string => JSON.stringify({
      lockdown: { phase: "active", intentId: 5, originalPermissions: { can_invite_users: true }, expiresAt: 9_000, ...fields },
    });
    expect(() => decodeChatStateData(lockdown({ announced: true }), "chat_states[-1001].status"))
      .toThrow("$.lockdown.announcementMessageId must be a message id while announced is true.");
    expect(() => decodeChatStateData(lockdown({ announced: false, announcementMessageId: 900 }), "chat_states[-1001].status"))
      .toThrow("$.lockdown.announcementMessageId must be absent while announced is false.");
  });

  test("权限快照必须完整，非管理员时其它权限必须全 false", () => {
    const incomplete: Record<string, boolean> = {
      ...botPermissions({ canDeleteMessages: true }),
    };
    delete incomplete.canManageTopics;
    expect(() => decodeChatStateData(
      JSON.stringify({ botPermissions: incomplete }),
      "database/storage.sqlite:chat_states[-1001].status"
    )).toThrow("$.botPermissions.canManageTopics");

    const nonAdmin: BotChatPermissions = botPermissions({
      isAdministrator: false,
      canManageChat: false,
    });
    expect(() => decodeChatStateData(
      JSON.stringify({
        botPermissions: { ...nonAdmin, canDeleteMessages: true },
      }),
      "database/storage.sqlite:chat_states[-1001].status"
    )).toThrow("$.botPermissions.canDeleteMessages");
  });

  test("旧 botIsAdmin、未知字段、空状态和非法 lockdown 一律拒绝", () => {
    expect(() => decodeChatStateData(
      JSON.stringify({ botIsAdmin: true }),
      "chat_states[-1001].status"
    )).toThrow("supported chat-state fields");
    expect(() => decodeChatStateData("{}", "chat_states[-1001].status"))
      .toThrow("a non-empty chat-state object");
    // 公告在占位落地那一刻就发出，因此 applying 阶段也可以是「已公告」。
    const applyingState = decodeChatStateData(
      JSON.stringify({
        lockdown: {
          phase: "applying",
          intentId: 1,
          announced: true,
          announcementMessageId: 900,
          originalPermissions: {},
          expiresAt: 2_000,
        },
      }),
      "chat_states[-1001].status"
    );
    expect(applyingState.lockdown).toEqual({
      phase: "applying",
      intentId: 1,
      announced: true,
      announcementMessageId: 900,
      originalPermissions: {},
      expiresAt: 2_000,
    });
    // message ID 只可能来自一次成功的发送。
    expect(() => decodeChatStateData(
      JSON.stringify({
        lockdown: {
          phase: "active",
          intentId: 1,
          announced: false,
          announcementMessageId: 900,
          originalPermissions: {},
          expiresAt: 2_000,
        },
      }),
      "chat_states[-1001].status"
    )).toThrow("$.lockdown.announcementMessageId");
    expect(() => decodeChatStateData(
      JSON.stringify({
        lockdown: {
          phase: "active",
          intentId: 1,
          announced: true,
          announcementMessageId: 0,
          originalPermissions: {},
          expiresAt: 2_000,
        },
      }),
      "chat_states[-1001].status"
    )).toThrow("$.lockdown.announcementMessageId");
  });

  test("chat 主键必须是负安全整数的群或频道 ID", () => {
    expect(() => assertTelegramChatId(0, "chat_states")).toThrow("$.chatId");
    expect(() => assertTelegramChatId(1, "chat_states")).toThrow("$.chatId");
    expect(() => assertTelegramChatId(Number.MAX_SAFE_INTEGER + 1, "chat_states"))
      .toThrow("$.chatId");
    expect(assertTelegramChatId(-1001, "chat_states")).toBeUndefined();
  });
});

/** 群状态解码器的拒绝分支：补齐可选字段、两张权限表和 lockdown 各字段的逐条拒绝。 */
describe("chat_states codec 的拒绝分支", () => {
  const SOURCE: string = "chat_states[-1001].status";

  function chatStateJson(override: Readonly<Record<string, unknown>>): string {
    return JSON.stringify(override);
  }

  function expectRejected(text: string, fieldPath: string): void {
    let thrown: unknown;
    try {
      decodeChatStateData(text, SOURCE);
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(InputValidationError);
    expect((thrown as InputValidationError).message).toContain(fieldPath);
  }

  test("可选时间戳与消息 ID 存在但非法时拒绝，缺省则放行", () => {
    // 缺省按「从没设过」处理，不得因此放宽对存在但非法值的判定。
    expect(decodeChatStateData(chatStateJson({ isInitEnabled: true }), SOURCE).quietUntil)
      .toBeUndefined();
    expectRejected(chatStateJson({ quietUntil: -1 }), "$.quietUntil");
    expectRejected(chatStateJson({ quietUntil: 1.5 }), "$.quietUntil");
    expectRejected(
      chatStateJson({
        lockdown: {
          phase: "active",
          intentId: 5,
          announced: true,
          announcementMessageId: 0,
          originalPermissions: {},
          expiresAt: 9_000,
        },
      }),
      "$.lockdown.announcementMessageId"
    );
  });

  test("群权限表只接受受支持的键与布尔值", () => {
    expectRejected(
      chatStateJson({
        lockdown: {
          phase: "active",
          intentId: 5,
          announced: false,
          originalPermissions: { can_invite_users: "yes" },
          expiresAt: 9_000,
        },
      }),
      "$.lockdown.originalPermissions.can_invite_users"
    );
    expectRejected(
      chatStateJson({
        lockdown: {
          phase: "active",
          intentId: 5,
          announced: false,
          originalPermissions: { not_a_permission: true },
          expiresAt: 9_000,
        },
      }),
      "$.lockdown.originalPermissions"
    );
  });

  test("机器人权限表整体形状不符时拒绝", () => {
    expectRejected(chatStateJson({ botPermissions: { isAdministrator: true } }), "$.botPermissions");
    expectRejected(chatStateJson({ botPermissions: [] }), "$.botPermissions");
  });

  test("lockdown 的形状、phase、intentId 与 expiresAt 逐条核对", () => {
    expectRejected(chatStateJson({ lockdown: "active" }), "$.lockdown");
    expectRejected(
      chatStateJson({
        lockdown: {
          phase: "active", intentId: 5, announced: false,
          originalPermissions: {}, expiresAt: 9_000, stray: 1,
        },
      }),
      "$.lockdown"
    );
    expectRejected(
      chatStateJson({
        lockdown: {
          phase: "paused", intentId: 5, announced: false,
          originalPermissions: {}, expiresAt: 9_000,
        },
      }),
      "$.lockdown.phase"
    );
    expect(() => decodeChatStateData(
      chatStateJson({
        lockdown: {
          phase: "reconciling", intentId: 5, announced: false,
          originalPermissions: {}, expiresAt: 9_000,
        },
      }),
      SOURCE
    )).toThrow("$.lockdown.phase must be applying, active, or restoring.");
    expectRejected(
      chatStateJson({
        lockdown: {
          phase: "active", intentId: 0, announced: false,
          originalPermissions: {}, expiresAt: 9_000,
        },
      }),
      "$.lockdown.intentId"
    );
    // expiresAt 是必填。
    expectRejected(
      chatStateJson({
        lockdown: {
          phase: "active", intentId: 5, announced: false,
          originalPermissions: {},
        },
      }),
      "$.lockdown.expiresAt"
    );
  });
});

describe("chat_states 的 /delete_message 目标", () => {
  const SOURCE: string = "chat_states[-1001].status";

  test("用户与频道 id 按登记顺序严格往返，排在 translate 之后", () => {
    const text: string = encodeChatStateData(
      chatStateOf({ isInitEnabled: true, deleteMessageTargets: [7, -1009] }),
      SOURCE
    );
    expect(text).toBe('{"isInitEnabled":true,"deleteMessageTargets":[7,-1009]}');
    expect(decodeChatStateData(text, SOURCE).deleteMessageTargets).toEqual([7, -1009]);
    expect(decodeChatStateData('{"isInitEnabled":true}', SOURCE).deleteMessageTargets).toBeUndefined();
  });

  test("空数组、超出每群上限、零、非安全整数与重复 id 一律拒绝并写明字段路径", () => {
    const tooMany: number[] = Array.from(
      { length: DELETE_MESSAGE_CHAT_TARGET_MAX + 1 },
      (_value: unknown, index: number): number => index + 1
    );
    const cases: readonly (readonly [unknown, string])[] = [
      [[], "$.deleteMessageTargets"],
      [tooMany, "$.deleteMessageTargets"],
      [7, "$.deleteMessageTargets"],
      [[0], "$.deleteMessageTargets[0]"],
      [[1.5], "$.deleteMessageTargets[0]"],
      [["7"], "$.deleteMessageTargets[0]"],
      [[Number.MAX_SAFE_INTEGER + 1], "$.deleteMessageTargets[0]"],
      [[7, -1009, 7], "$.deleteMessageTargets[2]"],
    ];
    for (const [targets, path] of cases) {
      expect(() => decodeChatStateData(JSON.stringify({ isInitEnabled: true, deleteMessageTargets: targets }), SOURCE))
        .toThrow(`${SOURCE}: ${path}`);
    }
    expect(decodeChatStateData(
      JSON.stringify({ isInitEnabled: true, deleteMessageTargets: tooMany.slice(1) }),
      SOURCE
    ).deleteMessageTargets).toHaveLength(DELETE_MESSAGE_CHAT_TARGET_MAX);
  });
});

test("群人设不是当前状态字段，出现在 status 里一律拒绝", () => {
  expect(() => decodeChatStateData(JSON.stringify({ isInitEnabled: true, aiPersona: "群人设" }), "chat_states[-1001]"))
    .toThrow("chat_states[-1001]: $ must be an object containing only supported chat-state fields");
});

describe("chat_states 开关的持久化表示", () => {
  test("只写入为 true 的开关，字段顺序与规范形状一致", () => {
    const text: string = encodeChatStateData(chatStateOf({
      quietUntil: 5_000,
      isAIChatEnabled: false,
      isInitEnabled: true,
      title: "群名",
      isProxySendEnabled: true,
    }), "chat_states[-1001].status");
    expect(text).toBe('{"quietUntil":5000,"isInitEnabled":true,"title":"群名","isProxySendEnabled":true}');
  });

  test("缺省的开关解码为 false；只含 false 值的行仍视为非空行", () => {
    const decoded = decodeChatStateData('{"isInitEnabled":false}', "chat_states[-1001].status");
    expect(decoded.isInitEnabled).toBeFalse();
    expect(decoded.isAIChatEnabled).toBeFalse();
    expect(() => decodeChatStateData("{}", "chat_states[-1001].status")).toThrow("non-empty chat-state object");
  });

  test("encodeChatStateData 传入 chatId 时在写侧拒绝自引用的自动删帖目标", () => {
    expect(() => encodeChatStateData(
      chatStateOf({ isInitEnabled: true, deleteMessageTargets: [-1001] }),
      "chat state -1001",
      -1001
    )).toThrow("chat state -1001: $.deleteMessageTargets[0] must be a user or channel ID other than the chat itself.");
    const encoded: string = encodeChatStateData(
      chatStateOf({ isInitEnabled: true, deleteMessageTargets: [-1002] }),
      "chat state -1001",
      -1001
    );
    expect(encoded).toBe('{"isInitEnabled":true,"deleteMessageTargets":[-1002]}');
    expect(decodeChatStateData(encoded, "chat state -1001", -1001).deleteMessageTargets).toEqual([-1002]);
  });
});
