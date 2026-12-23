/** 共享常量表与默认群状态单例的运行期内容与形状不变量测试。 */
import { expect, test } from "bun:test";
import {
  AD_DETECT_TOGGLE_TEXTS,
  AI_CHAT_TOGGLE_TEXTS,
  BLOCK_TARGET_TEXTS,
  BOT_COMMANDS,
  COPY_TARGET_TEXTS,
  FLOOD_CONTROL_TOGGLE_TEXTS,
  INIT_TOGGLE_TEXTS,
  MUTE_TARGET_TEXTS,
  NYA_COPY_TARGET_TEXTS,
  REVERSE_COPY_TARGET_TEXTS,
  STEAL_ICON_TARGET_TEXTS,
  UNBLOCK_TARGET_TEXTS,
  UNMUTE_TARGET_TEXTS,
} from "../../packages/consts/atmosphere/teasing/commands";
import { TRANSLATE_TARGET_TEXTS, TRANSLATE_TOGGLE_TEXTS } from "../../packages/consts/atmosphere/teasing/translate";
import { PERMISSION_COMMAND_TEXTS, WHITE_COMMAND_TEXTS } from "../../packages/consts/atmosphere/teasing/whitelist";
import { RANDOM_ECHO_MODES } from "../../packages/consts/auto";
import { LUCK_TIERS } from "../../packages/consts/luckChallenge";
import { CHAT_STATE_KEYS } from "../../packages/consts/storageSchema";
import {
  DEFAULT_WHITELIST_PERMISSIONS,
  NON_WHITELIST_PERMISSIONS,
  SUPER_ADMIN_WHITELIST_PERMISSIONS,
  TEMPORARY_AD_BYPASS_PERMISSIONS,
} from "../../packages/consts/whitelist";
import { adoptChatState, createChatState, DEFAULT_CHAT_STATE, isEmptyChatState } from "../../packages/libs/chatState";
import type { ChatState } from "../../packages/types/chatState";
import { botPermissions } from "../helpers/botPermissions";

/**
 * help / query 两条回执在正文里嵌 JSON 代码块，pre 实体的 offset 就是前缀的 UTF-16 长度；
 * 前缀以换行结尾，代码块从下一行开始。
 */
test("/permission 的代码块前缀以换行结尾", () => {
  expect(PERMISSION_COMMAND_TEXTS.helpPrefix.endsWith("\n")).toBeTrue();
  expect(PERMISSION_COMMAND_TEXTS.queryPrefix("目标").endsWith("\n")).toBeTrue();
});

test("/white 成员关系的四种结局互不相同", () => {
  const outcomes: readonly string[] = [
    WHITE_COMMAND_TEXTS.enabled("目标"),
    WHITE_COMMAND_TEXTS.alreadyEnabled("目标"),
    WHITE_COMMAND_TEXTS.disabled("目标"),
    WHITE_COMMAND_TEXTS.alreadyDisabled("目标"),
  ];
  expect(new Set(outcomes).size).toBe(4);
  for (const outcome of outcomes) expect(outcome).toContain("目标");
});

/**
 * 逐张确认表情互动动作提示里使用的是各自命令名。
 */
test("目标解析文案念的是各自的命令名", () => {
  for (const [command, texts] of [
    ["/block", BLOCK_TARGET_TEXTS],
    ["/block disable", UNBLOCK_TARGET_TEXTS],
    ["/mute", MUTE_TARGET_TEXTS],
    ["/unmute", UNMUTE_TARGET_TEXTS],
    ["/copy", COPY_TARGET_TEXTS],
    ["/copy reverse", REVERSE_COPY_TARGET_TEXTS],
    ["/copy nya", NYA_COPY_TARGET_TEXTS],
    ["/translate", TRANSLATE_TARGET_TEXTS],
    ["/icon steal", STEAL_ICON_TARGET_TEXTS],
  ] as const) {
    expect(texts.missingTarget).toContain(command);
  }
  // /block disable 与 /unmute 的提示不能退化成 /block、/mute 的那份。
  expect(UNBLOCK_TARGET_TEXTS.missingTarget).not.toBe(BLOCK_TARGET_TEXTS.missingTarget);
  expect(UNMUTE_TARGET_TEXTS.missingTarget).not.toBe(MUTE_TARGET_TEXTS.missingTarget);
  expect(STEAL_ICON_TARGET_TEXTS.missingTarget).not.toBe(COPY_TARGET_TEXTS.missingTarget);
  expect(MUTE_TARGET_TEXTS.missingTarget).toContain("/mute 10m");
  expect(UNMUTE_TARGET_TEXTS.selfTarget).toContain("/unmute");
  expect(PERMISSION_COMMAND_TEXTS.target.missingTarget).toContain("@username");
});

test("开关命令文案表四种结局齐备且互不相同", () => {
  for (const texts of [
    AI_CHAT_TOGGLE_TEXTS,
    AD_DETECT_TOGGLE_TEXTS,
    FLOOD_CONTROL_TOGGLE_TEXTS,
    TRANSLATE_TOGGLE_TEXTS,
    INIT_TOGGLE_TEXTS,
  ]) {
    const outcomes: readonly string[] = [
      texts.enabled,
      texts.disabled,
      texts.alreadyEnabled,
      texts.alreadyDisabled,
    ];
    for (const outcome of outcomes) expect(outcome.length).toBeGreaterThan(0);
    // 四句两两不同：同状态重复执行时不沿用刚改完那句（见 types/commands.ts 的 ToggleCommandTexts）。
    expect(new Set(outcomes).size).toBe(4);
    expect(texts.usage.length).toBeGreaterThan(0);
    expect(texts.rejection("杂鱼").length).toBeGreaterThan(0);
  }
});

test("默认群状态单例可正常读取", () => {
  expect(DEFAULT_CHAT_STATE.isInitEnabled).toBeFalse();
  expect(DEFAULT_CHAT_STATE.isFloodControlEnabled).toBeFalse();
});

test("默认群状态单例与新建状态同形状：形状不一致会让热路径的读取重新发散", () => {
  // getChatState 在「有条目」和「没条目」之间交出这两个对象；键集合与顺序保持一致
  // （见 libs/chatState.ts 的 createChatState）。
  //
  // 比对的是一份手写的字段清单，不是 createChatState() 自己：DEFAULT_CHAT_STATE 就等于 createChatState() 的返回值。
  // `Record<keyof ChatState, true>` 让 ChatState 新增字段时这里编译不过；运行期再比一次键顺序。
  const shape: Record<keyof ChatState, true> = {
    quietUntil: true,
    lockdown: true,
    isAIChatEnabled: true,
    isTranslationEnabled: true,
    isAdDetectEnabled: true,
    isFloodControlEnabled: true,
    isAntiRaidEnabled: true,
    isInitEnabled: true,
    botPermissions: true,
    title: true,
    isProxySendEnabled: true,
    translate: true,
    deleteMessageTargets: true,
  };
  expect(Object.keys(createChatState())).toEqual(Object.keys(shape));
  expect(Object.keys(DEFAULT_CHAT_STATE)).toEqual(Object.keys(shape));
  // 恢复路径逐字段抄写，键顺序必须落回同一个隐藏类。
  expect(Object.keys(adoptChatState(DEFAULT_CHAT_STATE))).toEqual(Object.keys(shape));
  // 持久化字段闭集与规范形状逐键同序。
  expect([...CHAT_STATE_KEYS]).toEqual(Object.keys(shape));
});

test("isEmptyChatState 必须认得全部 13 个字段：漏掉一个就会把有状态的群当成空条目回收", () => {
  const values: Readonly<Record<keyof ChatState, unknown>> = {
    quietUntil: 1,
    lockdown: { phase: "applying", intentId: 1, originalPermissions: {}, announced: false, expiresAt: 1 },
    isAIChatEnabled: true,
    isTranslationEnabled: true,
    isAdDetectEnabled: true,
    isFloodControlEnabled: true,
    isAntiRaidEnabled: true,
    isInitEnabled: true,
    botPermissions: botPermissions(),
    title: "群名",
    isProxySendEnabled: true,
    translate: [{ translatedUser: { id: 1 }, language: "ja" }],
    deleteMessageTargets: [7],
  };
  expect(isEmptyChatState(createChatState())).toBe(true);
  for (const [field, value] of Object.entries(values)) {
    const state: ChatState = createChatState();
    (state as unknown as Record<string, unknown>)[field] = value;
    expect(isEmptyChatState(state)).toBe(false);
  }
});

test("常量表内容本身仍可正常读取", () => {
  expect(BOT_COMMANDS.length).toBeGreaterThan(0);
  expect(LUCK_TIERS.reduce((sum: number, tier): number => sum + tier.weight, 0)).toBe(100);
  expect(RANDOM_ECHO_MODES).toContain("nya");
  expect(DEFAULT_WHITELIST_PERMISSIONS.isCanBypassFloodControl).toBe(true);
  expect(DEFAULT_WHITELIST_PERMISSIONS.isCanControllFloodControlPermission).toBe(false);
  expect(Object.keys(NON_WHITELIST_PERMISSIONS))
    .toEqual(Object.keys(DEFAULT_WHITELIST_PERMISSIONS));
  expect(Object.keys(TEMPORARY_AD_BYPASS_PERMISSIONS))
    .toEqual(Object.keys(DEFAULT_WHITELIST_PERMISSIONS));
  expect(TEMPORARY_AD_BYPASS_PERMISSIONS).toEqual({
    ...NON_WHITELIST_PERMISSIONS,
    isCanBypassAdDetection: true,
  });
  expect(NON_WHITELIST_PERMISSIONS.isCanBypassFloodControl).toBe(false);
  expect(NON_WHITELIST_PERMISSIONS.isCanViewBotStatus).toBe(false);
  expect(TEMPORARY_AD_BYPASS_PERMISSIONS.isCanBypassAdDetection).toBe(true);
  expect(TEMPORARY_AD_BYPASS_PERMISSIONS.isCanBypassFloodControl).toBe(false);
  expect(TEMPORARY_AD_BYPASS_PERMISSIONS.isCanViewBotStatus).toBe(false);
  expect(SUPER_ADMIN_WHITELIST_PERMISSIONS.isCanBlock).toBe(true);
  expect(SUPER_ADMIN_WHITELIST_PERMISSIONS.isCanControllFloodControlPermission).toBe(true);
});
