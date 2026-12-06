import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import type { GenerateContentParameters, GenerateContentResponse, GoogleGenAI } from "@google/genai";
import type OpenAI from "openai";
import { loggerStub } from "../helpers/loggerMock";
import { geminiResponse } from "../helpers/geminiResponse";
import { geminiClientCache } from "../../packages/cache/workers/aiChat/gemini";
import { openAiClientCache } from "../../packages/cache/workers/aiChat/openai";
import {
  adDetectOpenAiClientHolder,
  adDetectOpenAiDecisionClientHolder,
} from "../../packages/cache/workers/antiRaid/openai";
import {
  adDetectGoogleClientHolder,
  adDetectGoogleDecisionClientHolder,
} from "../../packages/cache/workers/antiRaid/google";
import { diskIORuntime } from "../../packages/cache/main/diskIO";
import { resetAiCacheState } from "../../packages/cache/workers/diskIO/aiCache";
import { GEMINI_API_BASE_URL, GEMINI_API_VERSION } from "../../packages/consts/aiChat/gemini";
import { OPENAI_API_BASE_URL } from "../../packages/consts/aiChat/openai";
import { AI_CACHE_FILE_PATH, AI_CACHE_MEMORY_DIR } from "../../packages/consts/paths";
import { TEST_DATA_ROOT } from "../preloadEnv";
import { getAgentDeploymentConfig, getAdDetectAgentConfig, adoptAgentDeploymentConfig, adoptAdDetectAgentConfig } from "../../packages/config/agent";
import { parseTtsCapability } from "../../packages/config/agentTts";
import { installAiCacheUsageSink } from "../../packages/infra/aiCacheUsage";
import { relayAiCacheUsage } from "../../packages/infra/aiCacheUsageRelay";
import { acceptDiskIODiagnosticBatch, resetDiskIODiagnosticChannel } from "../../packages/infra/diskIO/diagnosticChannel";
import { handleAntiRaidWorkerEvent } from "../../packages/antiRaid/workerBridge/events";
import { requestOpenAiAdDetectJson } from "../../packages/workers/antiRaid/adDetect/ai/openai";
import { classifyWithOpenAiDecision } from "../../packages/workers/antiRaid/adDetect/ai/openaiDecision";
import { requestGoogleAdDetectJson } from "../../packages/workers/antiRaid/adDetect/ai/google";
import { classifyWithGoogleDecision } from "../../packages/workers/antiRaid/adDetect/ai/googleDecision";
import { requestGeminiResult } from "../../packages/workers/aiChat/gemini/client";
import { generateGeminiImage } from "../../packages/workers/aiChat/gemini/image";
import { synthesizeGeminiSpeech } from "../../packages/workers/aiChat/gemini/speech";
import { generateOpenAiImage } from "../../packages/workers/aiChat/openai/image";
import { transcribeOpenAiVoice } from "../../packages/workers/aiChat/openai/text";
import { adoptAiCacheFile, inspectAiCacheFile, handleAiCacheUsageMessage, flushAiCacheBuffer, summarizeAiCache } from "../../packages/workers/diskIO/aiCacheFile";
import type { AiCacheUsage } from "../../packages/types/aiCache";
import type { AgentCapability } from "../../packages/types/config";
import type { DiskDiagnosticBatchRequest } from "../../packages/types/diskIO/messages";

const warning = mock((..._args: unknown[]): void => {});
mock.module("../../packages/infra/logger", () => ({ logger: loggerStub({ warn: warning }) }));
const initialAgent = getAgentDeploymentConfig();
const initialAd = getAdDetectAgentConfig();

afterEach(() => {
  installAiCacheUsageSink(null);
  resetDiskIODiagnosticChannel();
  resetAiCacheState();
  diskIORuntime.initialized = false;
  diskIORuntime.writable = false;
  diskIORuntime.worker = null;
  geminiClientCache.current = null;
  openAiClientCache.current = null;
  adDetectOpenAiClientHolder.current = null;
  adDetectOpenAiDecisionClientHolder.current = null;
  adDetectGoogleClientHolder.current = null;
  adDetectGoogleDecisionClientHolder.current = null;
  adoptAgentDeploymentConfig(initialAgent);
  adoptAdDetectAgentConfig(initialAd);
  rmSync(AI_CACHE_MEMORY_DIR, { recursive: true, force: true });
});

test("六种能力的真实响应适配经 Worker 转发和诊断 ACK 落盘，token 与检索同条保存，重建及日汇总不漏计或重复", async () => {
  expect(AI_CACHE_MEMORY_DIR.startsWith(TEST_DATA_ROOT)).toBeTrue();
  rmSync(AI_CACHE_MEMORY_DIR, { recursive: true, force: true });
  const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-26T03:00:00Z"));
  const deliveries: DiskDiagnosticBatchRequest[] = [];
  const worker = { postMessage(message: DiskDiagnosticBatchRequest): void {
    expect(message.type).toBe("diagnosticBatch");
    deliveries.push(structuredClone(message));
  } } as unknown as Worker;
  diskIORuntime.initialized = true;
  diskIORuntime.writable = true;
  diskIORuntime.worker = worker;
  const fromWorker = (usage: AiCacheUsage): void => {
    const event = structuredClone({ type: "aiCacheUsage", usage } as const);
    if (usage.capability === "ad_detect") handleAntiRaidWorkerEvent(event, (): void => {});
    else relayAiCacheUsage(event.usage);
  };
  const flushDeliveries = async (): Promise<void> => {
    while (deliveries.length > 0) {
      const batch = deliveries.shift()!;
      for (const message of batch.messages) {
        if (message.type !== "aiCacheUsage") throw new Error("Unexpected diagnostic");
        await handleAiCacheUsageMessage(message);
      }
      expect(await flushAiCacheBuffer()).toBeTrue();
      expect(acceptDiskIODiagnosticBatch(worker, batch.batchId)).toBeTrue();
    }
    expect(diskIORuntime.diagnosticQueue.size).toBe(0);
  };
  const google = { provider: "google", apiKey: "fixture", baseUrl: undefined, model: "fixture-google" } as const;
  const openai = { provider: "openai", apiKey: "fixture", baseUrl: undefined, model: "fixture-openai" } as const;
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const generateContent = mock(async (params: GenerateContentParameters): Promise<GenerateContentResponse> => geminiResponse({
    candidates: [{ finishReason: "STOP" as any, content: { role: "model", parts: [{ text: "ok" }, { inlineData: { data: png.toBase64(), mimeType: "image/png" } }] },
      groundingMetadata: params.contents === "fixture-search" ? { webSearchQueries: ["a", "b"] } : undefined }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 2, cachedContentTokenCount: 4 },
  }));
  const fakeGoogle = {
    models: { generateContent },
    interactions: { create: async () => ({ output_audio: { data: new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]).toBase64(), mime_type: "audio/wav" }, usage: { total_input_tokens: 4, total_output_tokens: 8, total_thought_tokens: 1, total_cached_tokens: 1 } }) },
    decisions: { create: async () => ({ answers: { ad: { type: "noul", noul: 0.1, confidence: 0.9 }, category: { type: "choice", choice: "not_ad", confidence: 0.9, probabilities: { not_ad: 0.9 } } }, usage: { total_input_tokens: 40, total_cached_tokens: 10 } }) },
  } as unknown as GoogleGenAI;
  const completion = mock(async () => ({ choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 50, completion_tokens: 5 } }));
  const fakeOpenAi = {
    images: { generate: async () => ({ data: [], usage: { input_tokens: 20, output_tokens: 30 } }) },
    audio: { transcriptions: { create: async () => ({ text: "ok", usage: { type: "tokens", input_tokens: 6, output_tokens: 7 } }) } },
    chat: { completions: { create: completion } },
    decisions: {
      create: async () => ({
        model: "gpt-6-luna",
        answers: [
          { type: "predicate", name: "ad", probability: 0.15 },
          { type: "choice", name: "category", choice: "not_ad", confidence: 0.9, probabilities: [{ value: "not_ad", probability: 0.9 }] },
        ],
        usage: {
          input_tokens: 60,
          input_tokens_details: { cached_tokens: 30, cache_write_tokens: 10 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 60,
        },
      }),
    },
  } as unknown as OpenAI;
  try {
    adoptAgentDeploymentConfig({ text: google, summary: google, media: google, image: { ...google, imageProtocol: undefined, maxReferenceImages: 1 },
      tts: parseTtsCapability({ provider: "google", api_key: "fixture", model: "speech", voice: "fixture" }, "fixture.json") });
    geminiClientCache.current = new Map<AgentCapability, GoogleGenAI>(["text", "summary", "media", "image", "tts"].map((capability) => [capability as AgentCapability, fakeGoogle]));
    openAiClientCache.current = new Map<AgentCapability, OpenAI>([["image", fakeOpenAi], ["media", fakeOpenAi]]);
    adoptAiCacheFile(await inspectAiCacheFile());
    installAiCacheUsageSink(fromWorker);
    for (const capability of ["text", "summary", "media"] as const) {
      expect((await requestGeminiResult({
        capability,
        buildBody: () => ({ model: google.model, contents: capability === "text" ? "fixture-search" : "fixture" }),
        errorLabel: "fixture",
      })).ok).toBeTrue();
    }
    expect(await generateGeminiImage({ prompt: "fixture", aspectRatio: "1:1", referenceImages: [] })).not.toBeNull();
    expect(await synthesizeGeminiSpeech({ text: "fixture" })).not.toBeNull();
    adoptAgentDeploymentConfig({ ...getAgentDeploymentConfig(), image: { ...openai, imageProtocol: "openai", maxReferenceImages: 1 }, media: openai });
    expect(await generateOpenAiImage({ prompt: "fixture", aspectRatio: "1:1", referenceImages: [] })).toBeNull();
    expect(await transcribeOpenAiVoice({ prompt: "fixture", clip: { bytes: new TextEncoder().encode("OggS"), mime: "audio/ogg" }, normalize: (text: string): string => text, errorLabel: "fixture" })).toEqual({ ok: true, text: "ok" });
    const adRequest = { model: "ad-fixture", instructions: "json", fact: "fixture fact", systemPrompt: "json\nfixture fact", userContent: "fixture", temperature: 0, maxOutputTokens: 100, errorLabel: "fixture" };
    adoptAdDetectAgentConfig({ ...openai, useDecision: false });
    adDetectOpenAiClientHolder.current = fakeOpenAi;
    completion.mockResolvedValueOnce({ choices: [{ message: { content: "" } }], usage: { prompt_tokens: 50, completion_tokens: 5 } });
    expect(await requestOpenAiAdDetectJson(adRequest)).toEqual({ status: "ok", body: "{}" });
    expect(completion).toHaveBeenCalledTimes(2);
    adoptAdDetectAgentConfig({ ...openai, useDecision: true });
    adDetectOpenAiDecisionClientHolder.current = {
      key: `${openai.apiKey}\0${OPENAI_API_BASE_URL}`,
      client: fakeOpenAi,
    };
    expect(await classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fixture fact",
      userContent: "fixture",
      errorLabel: "fixture",
    })).toEqual({ isAd: false, reason: "decision(0.15): not_ad" });
    adoptAdDetectAgentConfig({ ...google, useDecision: false });
    adDetectGoogleClientHolder.current = fakeGoogle;
    expect(await requestGoogleAdDetectJson(adRequest)).toEqual({ status: "ok", body: "ok" });
    adoptAdDetectAgentConfig({ ...google, useDecision: true });
    adDetectGoogleDecisionClientHolder.current = {
      key: `${google.apiKey}\0${GEMINI_API_BASE_URL}\0${GEMINI_API_VERSION}`,
      client: fakeGoogle,
    };
    expect(await classifyWithGoogleDecision({
      model: "ad-decision",
      instructions: "rules",
      fact: "fixture fact",
      userContent: "fixture",
      errorLabel: "fixture",
    })).toEqual({ isAd: false, reason: "decision(0.10): not_ad" });
    await flushDeliveries();
    const rows = Object.values(await Bun.file(AI_CACHE_FILE_PATH).json()) as {
      readonly capability: string;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly searchCalls?: number;
    }[];
    expect(rows).toHaveLength(12);
    expect(rows.find((row) => row.capability === "text")).toMatchObject({ inputTokens: 10, outputTokens: 5, searchCalls: 2 });
    expect(rows.filter((row) => row.capability === "ad_detect")).toHaveLength(5);
    expect(new Set(rows.map((row) => row.capability))).toEqual(new Set(["text", "summary", "media", "image", "tts", "ad_detect"]));
    expect(rows.reduce((sum, row) => sum + row.inputTokens, 0)).toBe(280);
    expect(rows.reduce((sum, row) => sum + row.outputTokens, 0)).toBe(81);

    // 供应商成功但没有 usage 时仍交付正文，同时提供可区分的缺计量诊断。
    adoptAdDetectAgentConfig({ ...openai, useDecision: false });
    completion.mockResolvedValueOnce({ choices: [{ message: { content: "{}" } }] } as any);
    expect(await requestOpenAiAdDetectJson(adRequest)).toEqual({ status: "ok", body: "{}" });
    expect(warning.mock.calls).toContainEqual([
      "AI token usage unavailable.",
      { capability: "ad_detect", provider: "openai", reason: "missing" },
    ]);

    // 重装出口与重新接管同一文件，不重放已经 ACK 的行。
    installAiCacheUsageSink(null);
    resetAiCacheState();
    adoptAiCacheFile(await inspectAiCacheFile());
    installAiCacheUsageSink(fromWorker);
    expect(await requestOpenAiAdDetectJson(adRequest)).toEqual({ status: "ok", body: "{}" });
    await flushDeliveries();
    await summarizeAiCache("2026-09-27");
    const document = await Bun.file(AI_CACHE_FILE_PATH).json();
    expect(Object.keys(document)).toEqual(["summary"]);
    expect(document.summary).toMatchObject({ day: "2026-09-26", requests: 13, inputTokens: 330, outputTokens: 86, searchCalls: 2 });
    expect(document.summary.byModel["ad_detect/openai/ad-fixture"].requests).toBe(3);
    expect(document.summary.byModel["ad_detect/openai/gpt-6-luna"]).toMatchObject({
      requests: 1,
      inputTokens: 60,
      cachedInputTokens: 30,
      cacheWriteInputTokens: 10,
      outputTokens: 0,
    });
    expect(document.summary.byModel["ad_detect/google/ad-decision"]).toMatchObject({
      requests: 1,
      inputTokens: 40,
      cachedInputTokens: 10,
      outputTokens: 0,
    });
  } finally {
    clock.mockRestore();
  }
});
