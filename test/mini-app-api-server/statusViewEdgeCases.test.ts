/**
 * `packages/mini-app-api-server/view/status.ts` 边缘分支聚焦单测：
 * 覆盖全部能力未就绪态、Agent 各可选槽位（含 xAI/OpenAI 语音协议与空模型回退）、
 * Cron 配置缺失/空列表/非空三类目标（`all`/`except`/`list`）与多动作拼装，
 * 以及受管群统计和 gag/wed/verify（终态过滤）/qaSet 活跃会话汇总。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearActiveVerificationSnapshots,
  setActiveVerificationSnapshot,
} from "../../packages/cache/main/antiRaid/verificationMirror";
import { chatStateCache, resetChatStateCache } from "../../packages/cache/main/chatState";
import {
  adDetectConfigReadinessCache,
  aiChatConfigReadinessCache,
  translateConfigReadinessCache,
} from "../../packages/cache/main/configReadiness";
import { cronConfigCache } from "../../packages/cache/main/cron";
import { gagSessionsByChat } from "../../packages/cache/main/gag";
import { qaFormSessions, resetChatQaCacheForTest } from "../../packages/cache/main/qa";
import { wedChats } from "../../packages/cache/main/wed";
import {
  adDetectAgentConfigCache,
  agentDeploymentConfigCache,
  defaultMoodConfigCache,
  defaultStickerConfigCache,
} from "../../packages/cache/perThread/config";
import { TELEGRAM_429_RETRY_QUEUE_MAX } from "../../packages/consts/telegram";
import { createChatState } from "../../packages/libs/chatState";
import { FifoMap } from "../../packages/libs/fifoMap";
import { buildMiniAppStatusView } from "../../packages/mini-app-api-server/view/status";
import type {
  AdDetectAgentConfig,
  AgentDeploymentConfig,
  ConfigReadiness,
  MoodConfig,
  StickerConfig,
} from "../../packages/types/config";
import type { CronConfig } from "../../packages/types/cron";
import type { GagSession } from "../../packages/types/gag";
import type {
  MiniAppCapabilityStatus,
  MiniAppStatusView,
} from "../../packages/types/miniApp/server";
import type { WedSession } from "../../packages/types/wed";

/** 从状态视图的 `capabilities` 中按键名取出对应条目并断言存在。 */
function requireCapability(
  view: Readonly<MiniAppStatusView>,
  key: string
): Readonly<MiniAppCapabilityStatus> {
  const found: Readonly<MiniAppCapabilityStatus> | undefined = view.capabilities.find(
    (item: Readonly<MiniAppCapabilityStatus>): boolean => item.key === key
  );
  expect(found).toBeDefined();
  return found!;
}

/** 构造最小可用的 `GagSession` 夹具以验证 active/ending 过滤口径。 */
function createGagSessionFixture(
  chatId: number,
  targetId: number,
  phase: GagSession["phase"]
): GagSession {
  return {
    chatId,
    targetId,
    targetProfileUrl: `https://t.me/user_${targetId}`,
    targetLabel: `User ${targetId}`,
    chatLabel: `Chat ${chatId}`,
    tool: "胶带",
    durationMinutes: 5,
    phase,
    expiresAt: Date.now() + 60_000,
    publicNoticeMessageId: 10,
    speakNoticeMessageId: 11,
    pendingSpeakNoticeMessageId: 0,
    retiredSpeakNoticeMessageId: 0,
    speakNoticeThreadId: undefined,
    messagesSinceSpeakNotice: 0,
    lastTargetMessageAt: Date.now(),
    speakNoticeRefreshTask: null,
    speakNoticeRefreshTimer: null,
    noticePending: false,
    timer: null,
    cleanupRetryIndex: 0,
    cleanupTimer: null,
    endingTask: null,
  };
}

/** 构造最小可用的 `WedSession` 夹具。 */
function createWedSessionFixture(chatId: number, userId: number): WedSession {
  return {
    chatId,
    actor: { id: userId, is_bot: false, first_name: `User${userId}` },
    messageThreadId: undefined,
    controller: new AbortController(),
    messageId: 100 + userId,
    targetId: 200 + userId,
    confirmed: false,
    busy: false,
  };
}

describe("buildMiniAppStatusView 边缘分支覆盖", (): void => {
  let savedAiReadiness: ConfigReadiness | null = null;
  let savedAdReadiness: ConfigReadiness | null = null;
  let savedTranslateReadiness: ConfigReadiness | null = null;
  let savedAgentConfig: AgentDeploymentConfig | null = null;
  let savedAdDetectConfig: AdDetectAgentConfig | null = null;
  let savedStickerConfig: StickerConfig | null = null;
  let savedMoodConfig: MoodConfig | null = null;
  let savedCronConfig: CronConfig | null = null;

  beforeEach((): void => {
    savedAiReadiness = aiChatConfigReadinessCache.current;
    savedAdReadiness = adDetectConfigReadinessCache.current;
    savedTranslateReadiness = translateConfigReadinessCache.current;
    savedAgentConfig = agentDeploymentConfigCache.current;
    savedAdDetectConfig = adDetectAgentConfigCache.current;
    savedStickerConfig = defaultStickerConfigCache.current;
    savedMoodConfig = defaultMoodConfigCache.current;
    savedCronConfig = cronConfigCache.current;

    resetChatStateCache();
    clearActiveVerificationSnapshots();
    gagSessionsByChat.clear();
    wedChats.clear();
    resetChatQaCacheForTest();
  });

  afterEach((): void => {
    aiChatConfigReadinessCache.current = savedAiReadiness;
    adDetectConfigReadinessCache.current = savedAdReadiness;
    translateConfigReadinessCache.current = savedTranslateReadiness;
    agentDeploymentConfigCache.current = savedAgentConfig;
    adDetectAgentConfigCache.current = savedAdDetectConfig;
    defaultStickerConfigCache.current = savedStickerConfig;
    defaultMoodConfigCache.current = savedMoodConfig;
    cronConfigCache.current = savedCronConfig;

    resetChatStateCache();
    clearActiveVerificationSnapshots();
    gagSessionsByChat.clear();
    wedChats.clear();
    resetChatQaCacheForTest();
  });

  test("所有配置均未就绪或未加载时返回未就绪明细，且 hImage 与出站队列上限保持有效", (): void => {
    aiChatConfigReadinessCache.current = {
      ok: false,
      failure: { file: "config/dynamic/agent.json", reason: "missing" },
    };
    adDetectConfigReadinessCache.current = {
      ok: false,
      failure: { file: "config/dynamic/ad_detect.json", reason: "missing" },
    };
    translateConfigReadinessCache.current = {
      ok: false,
      failure: { file: "config/static/g-auth.json", reason: "missing" },
    };
    agentDeploymentConfigCache.current = null;
    adDetectAgentConfigCache.current = null;
    defaultStickerConfigCache.current = null;
    defaultMoodConfigCache.current = null;
    cronConfigCache.current = null;

    const view: Readonly<MiniAppStatusView> = buildMiniAppStatusView();

    expect(requireCapability(view, "agent")).toEqual({
      key: "agent",
      label: "Agent 能力",
      ready: false,
      detail: "未就绪",
      items: [{ label: "运行状态", value: "未就绪", sub: "缺少必要配置" }],
    });
    expect(requireCapability(view, "translate")).toEqual({
      key: "translate",
      label: "Google 自动翻译",
      ready: false,
      detail: "未就绪",
      items: [{ label: "运行状态", value: "未就绪", sub: "缺少必要配置" }],
    });
    expect(requireCapability(view, "stickers")).toEqual({
      key: "stickers",
      label: "贴纸目录",
      ready: false,
      detail: "未配置",
      items: [{ label: "贴纸包", value: "未加载" }],
    });
    expect(requireCapability(view, "mood")).toEqual({
      key: "mood",
      label: "AI 情绪池",
      ready: false,
      detail: "未配置",
      items: [{ label: "情绪池", value: "未加载" }],
    });
    expect(requireCapability(view, "cron")).toEqual({
      key: "cron",
      label: "定时任务 (Cron)",
      ready: false,
      detail: "未配置",
      items: [{ label: "定时任务", value: "未加载" }],
    });
    expect(requireCapability(view, "hImage").ready).toBeTrue();
    expect(view.telegramOutbound.retryQueueMax).toBe(TELEGRAM_429_RETRY_QUEUE_MAX);
  });

  test("非空 cron 覆盖 all/except/list 三种投递目标与多动作拼装，空 cron 展示无任务文案", (): void => {
    cronConfigCache.current = [];
    const emptyCronView: Readonly<MiniAppStatusView> = buildMiniAppStatusView();
    expect(requireCapability(emptyCronView, "cron")).toEqual({
      key: "cron",
      label: "定时任务 (Cron)",
      ready: true,
      detail: "已加载 0 项任务",
      items: [{ label: "定时任务", value: "当前无已配置任务" }],
    });

    cronConfigCache.current = [
      {
        name: "morning-broadcast",
        chatTargets: { kind: "all" },
        cron: "0 8 * * *",
        timeZone: "Asia/Shanghai",
        randomInterval: undefined,
        justOnce: false,
        actions: [
          { type: "send_message", content: "早安" },
          {
            type: "send_image",
            content: undefined,
            source: { kind: "random", directory: null },
            isBlurred: false,
          },
        ],
      },
      {
        name: "quiet-voice",
        chatTargets: { kind: "except", chatIds: [-100_1, -100_2] },
        cron: "30 22 * * *",
        timeZone: "Asia/Shanghai",
        randomInterval: undefined,
        justOnce: false,
        actions: [
          { type: "send_voice", content: "晚安", tone: undefined },
        ],
      },
      {
        name: "daily-report",
        chatTargets: { kind: "list", chatIds: [-100_3, -100_4, -100_5] },
        cron: "0 9 * * 1",
        timeZone: "Asia/Shanghai",
        randomInterval: undefined,
        justOnce: true,
        actions: [
          {
            type: "send_file",
            content: "周报",
            source: { kind: "url", url: "https://example.com/report.pdf" },
          },
        ],
      },
    ];

    const populatedCronView: Readonly<MiniAppStatusView> = buildMiniAppStatusView();
    expect(requireCapability(populatedCronView, "cron")).toEqual({
      key: "cron",
      label: "定时任务 (Cron)",
      ready: true,
      detail: "已加载 3 项任务",
      items: [
        {
          label: "morning-broadcast",
          value: "0 8 * * *",
          sub: "send_message, send_image · 全部受管群",
        },
        {
          label: "quiet-voice",
          value: "30 22 * * *",
          sub: "send_voice · 排除 2 群",
        },
        {
          label: "daily-report",
          value: "0 9 * * 1",
          sub: "send_file · 3 个指定会话",
        },
      ],
    });
  });

  test("Agent 覆盖 xAI 语音协议、全部可选能力、已加载贴纸/情绪/翻译与仅广告检测回退", (): void => {
    aiChatConfigReadinessCache.current = { ok: true };
    adDetectConfigReadinessCache.current = { ok: true };
    translateConfigReadinessCache.current = { ok: true };
    agentDeploymentConfigCache.current = {
      text: { provider: "google", apiKey: "k", baseUrl: undefined, model: "gemini-text" },
      summary: { provider: "openai", apiKey: "k", baseUrl: undefined, model: "gpt-summary" },
      media: { provider: "google", apiKey: "k", baseUrl: undefined, model: "gemini-media" },
      image: {
        provider: "openai",
        apiKey: "k",
        baseUrl: undefined,
        model: "gpt-image-1",
        imageProtocol: "openai",
        maxReferenceImages: 2,
      },
      tts: {
        provider: "openai",
        apiKey: "k",
        baseUrl: undefined,
        model: undefined,
        speechProtocol: "xai",
        style: undefined,
        language: "zh",
        voice: "xai_aria",
        botLanguage: "zh",
        dailyLimit: 20,
        dailyReserveQuota: 5,
      },
      webSearch: {
        provider: "openai",
        apiKey: "k",
        baseUrl: undefined,
        model: "gpt-search",
        maxCallsPerUse: 4,
      },
    };
    adDetectAgentConfigCache.current = {
      provider: "openai",
      apiKey: "k",
      baseUrl: undefined,
      model: "gpt-ad-guard",
      useDecision: false,
    };
    defaultStickerConfigCache.current = { packs: ["pack_alpha", "pack_beta"] };
    defaultMoodConfigCache.current = {
      moods: [{ name: "开心", weight: 3, instruction: "happy" }],
    };

    const fullView: Readonly<MiniAppStatusView> = buildMiniAppStatusView();
    const agentCap: Readonly<MiniAppCapabilityStatus> = requireCapability(fullView, "agent");
    expect(agentCap.ready).toBeTrue();
    expect(agentCap.detail).toBe(
      "text:gemini-text · summary:gpt-summary · media:gemini-media · image:gpt-image-1 · tts:xai_aria · search:gpt-search · ad_detect:gpt-ad-guard"
    );
    expect(agentCap.items).toContainEqual({
      label: "语音 tts",
      value: "xai_aria",
      sub: "openai · 音色 xai_aria",
    });
    expect(agentCap.items).toContainEqual({
      label: "搜索 search",
      value: "gpt-search",
      sub: "openai · 限 4 次/轮",
    });
    expect(agentCap.items).toContainEqual({
      label: "广告检测 ad_detect",
      value: "gpt-ad-guard",
      sub: "openai",
    });
    expect(requireCapability(fullView, "translate")).toEqual({
      key: "translate",
      label: "Google 自动翻译",
      ready: true,
      detail: "Google Cloud Translation",
      items: [{ label: "翻译服务", value: "Google Cloud Translation", sub: "已启用" }],
    });
    expect(requireCapability(fullView, "stickers").items).toEqual([
      { label: "贴纸包 #1", value: "pack_alpha" },
      { label: "贴纸包 #2", value: "pack_beta" },
    ]);
    expect(requireCapability(fullView, "mood").items).toEqual([
      { label: "开心", value: "权重 3" },
    ]);

    // 仅广告检测就绪（aiReady=false, adReady=true）时只输出 ad_detect 摘要与明细。
    aiChatConfigReadinessCache.current = {
      ok: false,
      failure: { file: "config/dynamic/agent.json", reason: "missing" },
    };
    adDetectConfigReadinessCache.current = { ok: true };

    const adOnlyView: Readonly<MiniAppStatusView> = buildMiniAppStatusView();
    expect(requireCapability(adOnlyView, "agent")).toEqual({
      key: "agent",
      label: "Agent 能力",
      ready: true,
      detail: "ad_detect:gpt-ad-guard",
      items: [{ label: "广告检测 ad_detect", value: "gpt-ad-guard", sub: "openai" }],
    });
  });

  test("精确汇总受管群数量与活跃会话（过滤非 active gag 与终态验证快照）", (): void => {
    const enabledChatA = createChatState();
    enabledChatA.isInitEnabled = true;
    const disabledChat = createChatState();
    const enabledChatB = createChatState();
    enabledChatB.isInitEnabled = true;
    chatStateCache.set(-100_10, enabledChatA);
    chatStateCache.set(-100_11, disabledChat);
    chatStateCache.set(-100_12, enabledChatB);

    const now: number = Date.now();
    const baseSnapshot = {
      chatId: -100_10,
      generation: 1,
      revision: 1,
      label: "member",
      isBot: false,
      trackedMessageTimes: [],
      replyReminderRequested: false,
      reminderSuperseded: false,
      joinedAt: now,
      expiresAt: now + 60_000,
    };
    setActiveVerificationSnapshot("-10010:1", {
      ...baseSnapshot,
      userId: 1,
      phase: "pending",
    });
    setActiveVerificationSnapshot("-10010:2", {
      ...baseSnapshot,
      userId: 2,
      phase: "kickPending",
      requestedAt: now,
    });
    setActiveVerificationSnapshot("-10010:3", {
      ...baseSnapshot,
      userId: 3,
      phase: "checkingInviter",
      terminalInviterId: 99,
    });
    setActiveVerificationSnapshot("-10010:4", {
      ...baseSnapshot,
      userId: 4,
      phase: "expelling",
      expelReason: "timeout",
    });

    gagSessionsByChat.set(-100_10, [
      createGagSessionFixture(-100_10, 101, "active"),
      createGagSessionFixture(-100_10, 102, "ending"),
      createGagSessionFixture(-100_10, 103, "starting"),
    ]);

    const wedSessions: FifoMap<number, WedSession> = new FifoMap<number, WedSession>(8);
    wedSessions.set(201, createWedSessionFixture(-100_10, 201));
    wedSessions.set(202, createWedSessionFixture(-100_10, 202));
    wedChats.set(-100_10, {
      controller: new AbortController(),
      members: new FifoMap<number, number>(8),
      sessions: wedSessions,
      departed: false,
    });

    qaFormSessions.set(-100_10, {
      chatId: -100_10,
      openedById: 301,
      messageThreadId: undefined,
      formMessageId: 401,
      q: "Q",
      a: undefined,
      timer: null,
    });

    const view: Readonly<MiniAppStatusView> = buildMiniAppStatusView();

    expect(view.managedChatCount).toBe(2);
    expect(view.activeSessions).toEqual({
      total: 5,
      gag: 1,
      wed: 2,
      verify: 1,
      qaSet: 1,
    });
  });
});
