/**
 * AI 闲聊降级热重载端到端与真实 superviseWorker 集成测试：
 * 1. 验证主线程 `workerBridge` 配合真实 `superviseWorker` 在降级同步、重建重放、恢复失败与同步投递被拒时，
 *    严格沿用 `onGiveUp` 清空 `lastInitState` 与 `aiChatWorkerState.available` 并上报业务 Worker fatal。
 * 2. 验证 AI Worker 在同轮删除 `mood.json` 且更新 `agent.json`、降级期间二次换配置、撤销 `tts`/`agent`/`stickers`、
 *    降级重建以及恢复闲聊时，独立语音合成与联网摘要始终使用最新有效快照，已撤销能力立即中止在途任务且维护周期不抛错。
 */

import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { logger } from "../../../packages/infra/logger";
import { setBusinessWorkerFatalHandler } from "../../../packages/infra/workerSupervisor";
import { adoptAgentDeploymentConfig, getAgentDeploymentConfig } from "../../../packages/config/agent";
import { adoptMoodConfig, getMoodConfig } from "../../../packages/config/mood";
import { adoptStickerConfig, getStickerConfig } from "../../../packages/config/stickers";
import { TTS_DEFAULT_BOT_LANGUAGE, TTS_DEFAULT_STYLE } from "../../../packages/consts/aiChat/voiceMessage";
import {
  aiChatWorkerState,
  lastInitState,
  latestStickerCatalogs,
  moodRequests,
} from "../../../packages/cache/main/aiChat";
import { resetAiChatWorkerCacheForTest } from "../../../packages/cache/workers/aiChat/index";
import { aiProviderQuotaLanes } from "../../../packages/cache/workers/aiChat/providerScheduler";
import { geminiProvider } from "../../../packages/workers/aiChat/gemini";
import { initAiChat, resumeAiChat, syncAiChatConfig, terminateAiChat } from "../../../packages/aiChat";
import { handleAiChatWorkerMessage, runAiChatWorkerMaintenance, stopAiChatWorker } from "../../../packages/workers/aiChatWorker";
import type { AiChatWorkerEvent, AiChatWorkerMessage } from "../../../packages/types/aiChat/protocol";
import type { AiJsonRequest, AiSpeechRequest, AiTextResult, AiWebSearchCapability, AiWebSearchRequest, AiWebSearchResult } from "../../../packages/types/aiChat/provider";
import type { SynthesizedSpeech } from "../../../packages/types/aiChat/voiceMessage";
import type { AgentDeploymentConfig, MoodConfig, StickerConfig } from "../../../packages/types/config";
import type { WebDigestRequest } from "../../../packages/types/webDigest";
import { sineWav } from "../../helpers/wav";

/** 可控的 Worker 替身，供真实 `superviseWorker` 驱动初始化、投递失败与崩溃重建。 */
class FakeSupervisedAiWorker {
  static readonly instances: FakeSupervisedAiWorker[] = [];
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly messages: AiChatWorkerMessage[] = [];
  postError: Error | null = null;
  terminated: boolean = false;

  constructor(readonly url: string) {
    FakeSupervisedAiWorker.instances.push(this);
  }

  postMessage(message: unknown): void {
    if (this.postError !== null) throw this.postError;
    this.messages.push(message as AiChatWorkerMessage);
  }

  terminate(): void {
    this.terminated = true;
  }

  unref(): void {
    // 测试替身无需绑定事件循环句柄。
  }
}

const originalAgent: AgentDeploymentConfig = getAgentDeploymentConfig();
const originalMood: MoodConfig = getMoodConfig();
const originalStickers: StickerConfig = getStickerConfig();
const originalWorker: typeof Worker = globalThis.Worker;
const originalSelfDescriptor: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(globalThis, "self");

const workerEvents: AiChatWorkerEvent[] = [];
const eventWaiters: ((event: AiChatWorkerEvent) => void)[] = [];
const workerPostMessage = mock((event: AiChatWorkerEvent): void => {
  const waiter: ((event: AiChatWorkerEvent) => void) | undefined = eventWaiters.shift();
  if (waiter !== undefined) {
    waiter(event);
    return;
  }
  workerEvents.push(event);
});

/** 构造以 Google 为全部能力的测试 agent 配置，便于按模型名区分配置版本。 */
function makeGoogleAgent(tag: string, withTts: boolean = true): AgentDeploymentConfig {
  return {
    text: { provider: "google", apiKey: `key-text-${tag}`, baseUrl: undefined, model: `text-${tag}` },
    summary: { provider: "google", apiKey: `key-summary-${tag}`, baseUrl: undefined, model: `summary-${tag}` },
    media: { provider: "google", apiKey: `key-media-${tag}`, baseUrl: undefined, model: `media-${tag}` },
    image: undefined,
    tts: withTts
      ? {
        provider: "google",
        apiKey: `key-tts-${tag}`,
        baseUrl: undefined,
        model: `tts-${tag}`,
        voice: "Leda",
        speechProtocol: undefined,
        style: TTS_DEFAULT_STYLE,
        language: undefined,
        botLanguage: TTS_DEFAULT_BOT_LANGUAGE,
        dailyLimit: 100,
        dailyReserveQuota: 25,
      }
      : undefined,
    webSearch: undefined,
  };
}

/** 等待 AI Worker 回传下一条事件。 */
function nextWorkerEvent(): Promise<AiChatWorkerEvent> {
  const existing: AiChatWorkerEvent | undefined = workerEvents.shift();
  if (existing !== undefined) return Promise.resolve(existing);
  return new Promise<AiChatWorkerEvent>((resolve: (event: AiChatWorkerEvent) => void): void => {
    eventWaiters.push(resolve);
  });
}

const VALID_DIGEST_JSON: string = JSON.stringify({
  title: "测试摘要",
  sections: [{
    heading: "要闻",
    items: [{
      title: "快讯",
      body: "内容摘要。",
      source: "示例来源",
      url: "https://example.com/news-1",
    }],
  }],
});

const DIGEST_REQUEST: WebDigestRequest = {
  topic: "今日新闻",
  language: "zh",
  maxItems: 3,
  instructions: undefined,
};

afterEach(async (): Promise<void> => {
  await terminateAiChat();
  stopAiChatWorker();
  resetAiChatWorkerCacheForTest();
  setBusinessWorkerFatalHandler(undefined);
  globalThis.Worker = originalWorker;
  FakeSupervisedAiWorker.instances.length = 0;
  adoptAgentDeploymentConfig(originalAgent);
  adoptMoodConfig(originalMood);
  adoptStickerConfig(originalStickers);
  latestStickerCatalogs.clear();
  for (const waiter of moodRequests.waiters.values()) clearTimeout(waiter.timer);
  moodRequests.waiters.clear();
  workerEvents.length = 0;
  eventWaiters.length = 0;
  workerPostMessage.mockClear();
});

afterAll((): void => {
  if (originalSelfDescriptor === undefined) Reflect.deleteProperty(globalThis, "self");
  else Object.defineProperty(globalThis, "self", originalSelfDescriptor);
});

describe("主线程代理 + 真实 superviseWorker：降级同步与投递拒收触发 onGiveUp / fatal", () => {
  test("降级同步、崩溃重放降级快照以及投递同步被拒时清空初始化快照、关闭可用标记并触发 fatal", async () => {
    globalThis.Worker = FakeSupervisedAiWorker as unknown as typeof Worker;
    const fatalErrors: Error[] = [];
    setBusinessWorkerFatalHandler((error: Error): void => {
      fatalErrors.push(error);
    });
    const errorLog = spyOn(logger, "error").mockImplementation((): void => {});
    try {
      const agentV1: AgentDeploymentConfig = makeGoogleAgent("v1");
      const agentV2: AgentDeploymentConfig = makeGoogleAgent("v2");
      const agentV3: AgentDeploymentConfig = makeGoogleAgent("v3");
      adoptAgentDeploymentConfig(agentV1);
      adoptMoodConfig(originalMood);
      adoptStickerConfig({ packs: ["pack_a"] });

      initAiChat({ id: 99, username: "ninja_bot", first_name: "Ninja" });
      expect(FakeSupervisedAiWorker.instances).toHaveLength(1);
      const firstWorker: FakeSupervisedAiWorker = FakeSupervisedAiWorker.instances[0]!;
      expect(aiChatWorkerState.available).toBeTrue();
      expect(lastInitState.current).not.toBeNull();
      firstWorker.messages.length = 0;

      // 同轮移除 mood.json 且变更 agent.json。
      adoptMoodConfig(null);
      adoptAgentDeploymentConfig(agentV2);
      expect(syncAiChatConfig({ aiAgent: true, mood: true, stickers: false })).toBeTrue();
      expect(firstWorker.messages).toEqual([{
        type: "configReload",
        agent: agentV2,
        mood: null,
        stickers: undefined,
      }]);
      expect(lastInitState.current).toMatchObject({ agent: agentV2, mood: null });

      // 降级期间发生崩溃重建：新 Worker 收到带最新 agentV2 与 mood: null 的降级 init 快照。
      firstWorker.onerror?.(new ErrorEvent("error", { message: "worker crashed" }));
      expect(FakeSupervisedAiWorker.instances).toHaveLength(2);
      const respawnedWorker: FakeSupervisedAiWorker = FakeSupervisedAiWorker.instances[1]!;
      expect(respawnedWorker.messages[0]).toMatchObject({
        type: "init",
        agent: agentV2,
        mood: null,
        stickers: { packs: ["pack_a"] },
      });

      // 降级期间再次变更 agent，并注入同步投递异常 -> superviseWorker 走 onGiveUp + fatal。
      respawnedWorker.postError = new Error("postMessage rejected");
      adoptAgentDeploymentConfig(agentV3);
      expect(syncAiChatConfig({ aiAgent: true, mood: false, stickers: false })).toBeFalse();
      expect(lastInitState.current).toBeNull();
      expect(aiChatWorkerState.available).toBeFalse();
      expect(fatalErrors).toHaveLength(1);
      expect(fatalErrors[0]?.message).toContain("synchronous message delivery was rejected");

      // 重新启动并降级后，恢复阶段 resumeAiChat 遭遇投递被拒时抛错并同样走 onGiveUp + fatal。
      await terminateAiChat();
      fatalErrors.length = 0;
      adoptAgentDeploymentConfig(agentV1);
      adoptMoodConfig(originalMood);
      adoptStickerConfig({ packs: ["pack_a"] });
      initAiChat({ id: 99, username: "ninja_bot", first_name: "Ninja" });
      const thirdWorker: FakeSupervisedAiWorker = FakeSupervisedAiWorker.instances[2]!;
      adoptMoodConfig(null);
      expect(syncAiChatConfig({ aiAgent: false, mood: true, stickers: false })).toBeTrue();
      adoptMoodConfig(originalMood);
      thirdWorker.postError = new Error("resume delivery rejected");
      expect((): void => resumeAiChat()).toThrow(
        "AI Worker rejected the deployment config reload while resuming AI chat."
      );
      expect(lastInitState.current).toBeNull();
      expect(aiChatWorkerState.available).toBeFalse();
      expect(fatalErrors).toHaveLength(1);
    } finally {
      errorLog.mockRestore();
    }
  });
});

describe("AI Worker 降级热重载端到端：独立语音与摘要实际使用新快照，撤销能力中止在途任务", () => {
  beforeEach((): void => {
    Object.defineProperty(globalThis, "self", {
      configurable: true,
      value: { postMessage: workerPostMessage },
    });
  });

  test("同轮删心情换 agent、降级再换 agent、撤销 tts/agent/stickers、降级重建与恢复闲聊", async () => {
    const observedTtsModels: string[] = [];
    const observedSearchModels: string[] = [];
    const observedJsonModels: string[] = [];

    const synthSpy = spyOn(geminiProvider, "synthesizeSpeech").mockImplementation(
      async (_request: AiSpeechRequest): Promise<SynthesizedSpeech | null> => {
        observedTtsModels.push(getAgentDeploymentConfig().tts?.model ?? "missing");
        return { bytes: sineWav(24_000, 0.25), mimeType: "audio/wav" };
      }
    );
    const searchSpy = spyOn(geminiProvider, "searchWeb").mockImplementation(
      async (_capability: AiWebSearchCapability, _request: AiWebSearchRequest): Promise<AiWebSearchResult> => {
        observedSearchModels.push(getAgentDeploymentConfig().text.model);
        return {
          ok: true,
          text: "搜索结论 https://example.com/news-1",
          searchCalls: 1,
          sources: [{ title: "示例来源", url: "https://example.com/news-1" }],
        };
      }
    );
    const jsonSpy = spyOn(geminiProvider, "generateJson").mockImplementation(
      async (_request: AiJsonRequest): Promise<AiTextResult> => {
        observedJsonModels.push(getAgentDeploymentConfig().text.model);
        return { ok: true, text: VALID_DIGEST_JSON };
      }
    );

    try {
      const agentV1: AgentDeploymentConfig = makeGoogleAgent("v1");
      const agentV2: AgentDeploymentConfig = makeGoogleAgent("v2");
      const agentV3: AgentDeploymentConfig = makeGoogleAgent("v3");
      const agentNoTts: AgentDeploymentConfig = makeGoogleAgent("no-tts", false);
      const mood: MoodConfig = { moods: [{ name: "平静", weight: 100, instruction: "平静。" }] };

      // 1. 正常初始化（v1）。
      handleAiChatWorkerMessage({
        type: "init",
        timeZone: "UTC",
        logLevel: "operation",
        botInfo: { id: 99, first_name: "Ninja", username: "ninja_bot" },
        superAdminUserId: 1,
        atmosphere: "plain",
        agent: agentV1,
        mood,
        stickers: { packs: [] },
        persona: "测试人设",
        voiceToolPrompt: null,
      });

      // 2. 同轮删除 mood.json 并更新 agent -> v2：语音与摘要必须落到 v2 而非旧 v1。
      handleAiChatWorkerMessage({
        type: "configReload",
        agent: agentV2,
        mood: null,
        stickers: undefined,
      });
      handleAiChatWorkerMessage({ type: "synthesizeVoice", requestId: 1, text: "hello", tone: undefined });
      const voiceV2 = await nextWorkerEvent();
      expect(voiceV2.type).toBe("ttsUsage");
      const voiceV2Result = await nextWorkerEvent();
      expect(voiceV2Result).toMatchObject({ type: "voiceSynthesized", requestId: 1, result: { ok: true } });

      handleAiChatWorkerMessage({ type: "composeWebDigest", requestId: 2, request: DIGEST_REQUEST });
      const digestV2Result = await nextWorkerEvent();
      expect(digestV2Result).toMatchObject({ type: "webDigestComposed", requestId: 2, result: { ok: true } });

      expect(observedTtsModels).toEqual(["tts-v2"]);
      expect(observedSearchModels).toEqual(["text-v2"]);
      expect(observedJsonModels).toEqual(["text-v2"]);

      // 3. 降级期间再次变更 agent -> v3：语音与摘要切换到 v3。
      handleAiChatWorkerMessage({
        type: "configReload",
        agent: agentV3,
        mood: undefined,
        stickers: undefined,
      });
      handleAiChatWorkerMessage({ type: "synthesizeVoice", requestId: 3, text: "again", tone: undefined });
      await nextWorkerEvent(); // ttsUsage
      expect(await nextWorkerEvent()).toMatchObject({ type: "voiceSynthesized", requestId: 3, result: { ok: true } });
      handleAiChatWorkerMessage({ type: "composeWebDigest", requestId: 4, request: DIGEST_REQUEST });
      expect(await nextWorkerEvent()).toMatchObject({ type: "webDigestComposed", requestId: 4, result: { ok: true } });
      expect(observedTtsModels).toEqual(["tts-v2", "tts-v3"]);
      expect(observedSearchModels).toEqual(["text-v2", "text-v3"]);

      // 4. 降级期间撤销 agent.tts：在途语音合成立即中止，后续语音请求返回 tts unconfigured，摘要仍正常。
      const voiceStarted: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      synthSpy.mockImplementationOnce(async (request: AiSpeechRequest): Promise<SynthesizedSpeech | null> => {
        voiceStarted.resolve();
        await new Promise<void>((resolve: () => void): void => {
          request.signal?.addEventListener("abort", (): void => resolve(), { once: true });
        });
        return null;
      });
      handleAiChatWorkerMessage({ type: "synthesizeVoice", requestId: 5, text: "in-flight", tone: undefined });
      await voiceStarted.promise;
      // 先消费登记时的 ttsUsage。
      expect((await nextWorkerEvent()).type).toBe("ttsUsage");

      handleAiChatWorkerMessage({
        type: "configReload",
        agent: agentNoTts,
        mood: undefined,
        stickers: undefined,
      });
      // 中止后退款 ttsUsage 并回执 aborted。
      const abortEvents: AiChatWorkerEvent[] = [await nextWorkerEvent(), await nextWorkerEvent()];
      expect(abortEvents).toContainEqual({
        type: "voiceSynthesized",
        requestId: 5,
        result: { ok: false, reason: "aborted" },
      });

      handleAiChatWorkerMessage({ type: "synthesizeVoice", requestId: 6, text: "after-tts-removed", tone: undefined });
      expect(await nextWorkerEvent()).toEqual({
        type: "voiceSynthesized",
        requestId: 6,
        result: { ok: false, reason: "tts unconfigured" },
      });

      handleAiChatWorkerMessage({ type: "composeWebDigest", requestId: 7, request: DIGEST_REQUEST });
      expect(await nextWorkerEvent()).toMatchObject({ type: "webDigestComposed", requestId: 7, result: { ok: true } });
      expect(observedSearchModels.at(-1)).toBe("text-no-tts");

      // 5. 撤销 agent（置为 null）：在途摘要立即中止，配额 lane 清空，新摘要返回 ai unconfigured，维护不抛错。
      const digestStarted: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      searchSpy.mockImplementationOnce(async (
        _capability: AiWebSearchCapability,
        request: AiWebSearchRequest
      ): Promise<AiWebSearchResult> => {
        digestStarted.resolve();
        await new Promise<void>((resolve: () => void): void => {
          request.signal?.addEventListener("abort", (): void => resolve(), { once: true });
        });
        return { ok: false, searchCalls: 0 };
      });
      handleAiChatWorkerMessage({ type: "composeWebDigest", requestId: 8, request: DIGEST_REQUEST });
      await digestStarted.promise;
      handleAiChatWorkerMessage({ type: "configReload", agent: null, mood: undefined, stickers: null });
      expect(await nextWorkerEvent()).toEqual({
        type: "webDigestComposed",
        requestId: 8,
        result: { ok: false, reason: "aborted" },
      });
      expect(aiProviderQuotaLanes).toEqual([]);
      expect((): void => runAiChatWorkerMaintenance(Date.now())).not.toThrow();

      handleAiChatWorkerMessage({ type: "composeWebDigest", requestId: 9, request: DIGEST_REQUEST });
      expect(await nextWorkerEvent()).toEqual({
        type: "webDigestComposed",
        requestId: 9,
        result: { ok: false, reason: "ai unconfigured" },
      });

      // 6. Worker 崩溃重建重放降级 init（仅 agentV3 有效，mood 与 stickers 为 null）：维护不抛错且独立服务可用。
      resetAiChatWorkerCacheForTest();
      handleAiChatWorkerMessage({
        type: "init",
        timeZone: "UTC",
        logLevel: "operation",
        botInfo: { id: 99, first_name: "Ninja", username: "ninja_bot" },
        superAdminUserId: 1,
        atmosphere: "plain",
        agent: agentV3,
        mood: null,
        stickers: null,
        persona: "测试人设",
        voiceToolPrompt: null,
      });
      expect((): void => runAiChatWorkerMaintenance(Date.now())).not.toThrow();
      handleAiChatWorkerMessage({ type: "composeWebDigest", requestId: 10, request: DIGEST_REQUEST });
      expect(await nextWorkerEvent()).toMatchObject({ type: "webDigestComposed", requestId: 10, result: { ok: true } });
      expect(observedSearchModels.at(-1)).toBe("text-v3");

      // 7. 恢复完整闲聊配置后，queryMood 与独立能力全部恢复正常。
      handleAiChatWorkerMessage({
        type: "configReload",
        agent: agentV1,
        mood,
        stickers: { packs: [] },
      });
      handleAiChatWorkerMessage({ type: "queryMood", requestId: 11, deadlineAt: Number.MAX_SAFE_INTEGER });
      expect(await nextWorkerEvent()).toEqual({ type: "moodQueried", requestId: 11, moodName: "平静" });
    } finally {
      synthSpy.mockRestore();
      searchSpy.mockRestore();
      jsonSpy.mockRestore();
    }
  });
});
