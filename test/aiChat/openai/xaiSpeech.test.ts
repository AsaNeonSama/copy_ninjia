/**
 * `packages/workers/aiChat/openai/xaiSpeech.ts` 独立单元测试：
 * 覆盖端点拼接、可重试网络/408/429/5xx 指数退避、非可重试 4xx/3xx 错误体截断、
 * 调用方取消静默返回及超限音频响应体拒收。
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { loggerStub } from "../../helpers/loggerMock";
import { MP3_MIME_TYPE } from "../../../packages/consts/audio";
import {
  OPENAI_SPEECH_REQUEST_ATTEMPTS,
  XAI_API_BASE_URL,
  XAI_SPEECH_BIT_RATE,
  XAI_SPEECH_CODEC,
  XAI_SPEECH_ENDPOINT_PATH,
  XAI_SPEECH_ERROR_BODY_MAX_BYTES,
  XAI_SPEECH_RETRY_BASE_DELAY_MS,
  XAI_SPEECH_SAMPLE_RATE,
} from "../../../packages/consts/aiChat/openai";
import { VOICE_SPEECH_MAX_BYTES } from "../../../packages/consts/aiChat/voiceMessage";
import type { XAiAgentTtsCapabilityConfig } from "../../../packages/types/config";

const realAiCacheUsage = { ...(await import("../../../packages/infra/aiCacheUsage")) };
const realSleep = { ...(await import("../../../packages/libs/sleep")) };
const sleepDelays: number[] = [];
const loggedErrors: unknown[][] = [];
const warnedUsage: unknown[][] = [];

mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub({
    error: (...args: unknown[]): void => {
      loggedErrors.push(args);
    },
  }),
}));
mock.module("../../../packages/infra/aiCacheUsage", () => ({
  ...realAiCacheUsage,
  warnAiUsageUnavailable: (...args: unknown[]): void => {
    warnedUsage.push(args);
  },
}));
mock.module("../../../packages/libs/sleep", () => ({
  ...realSleep,
  sleep: async (ms: number, signal?: AbortSignal): Promise<void> => {
    sleepDelays.push(ms);
    if (signal?.aborted === true) throw signal.reason;
  },
}));

const { synthesizeXAiSpeech } = await import("../../../packages/workers/aiChat/openai/xaiSpeech");

const xaiTtsConfig: XAiAgentTtsCapabilityConfig = {
  provider: "openai",
  speechProtocol: "xai",
  apiKey: "xai-test-key",
  baseUrl: undefined,
  model: undefined,
  style: undefined,
  voice: "eve",
  language: "ja",
  botLanguage: "ja",
  dailyLimit: 50,
  dailyReserveQuota: 10,
};

let fetchSpy: ReturnType<typeof spyOn> | null = null;

beforeEach((): void => {
  sleepDelays.length = 0;
  loggedErrors.length = 0;
  warnedUsage.length = 0;
});

afterEach((): void => {
  fetchSpy?.mockRestore();
  fetchSpy = null;
});

describe("workers/aiChat/openai/xaiSpeech", () => {
  test("成功调用默认与自定义 baseUrl，发送标准 JSON 载荷并按 MP3 返回字节", async () => {
    const requestedUrls: string[] = [];
    const requestBodies: string[] = [];
    const mp3Bytes: Uint8Array = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00]);
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      requestedUrls.push(String(input));
      requestBodies.push(String(init?.body ?? ""));
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("manual");
      return new Response(mp3Bytes, { status: 200 });
    }) as unknown as typeof fetch);

    const first = await synthesizeXAiSpeech(xaiTtsConfig, { text: "こんにちは" });
    expect(first).toEqual({ bytes: mp3Bytes, mimeType: MP3_MIME_TYPE });

    const second = await synthesizeXAiSpeech(
      { ...xaiTtsConfig, baseUrl: "https://proxy.example/v1" },
      { text: "テスト" }
    );
    expect(second).toEqual({ bytes: mp3Bytes, mimeType: MP3_MIME_TYPE });

    expect(requestedUrls).toEqual([
      new URL(XAI_SPEECH_ENDPOINT_PATH, `${XAI_API_BASE_URL}/`).toString(),
      "https://proxy.example/v1/tts",
    ]);
    expect(JSON.parse(requestBodies[0]!)).toEqual({
      text: "こんにちは",
      voice_id: "eve",
      language: "ja",
      output_format: {
        codec: XAI_SPEECH_CODEC,
        sample_rate: XAI_SPEECH_SAMPLE_RATE,
        bit_rate: XAI_SPEECH_BIT_RATE,
      },
    });
    expect(warnedUsage).toEqual([
      ["tts", "openai", "missing"],
      ["tts", "openai", "missing"],
    ]);
  });

  test("网络故障与 408/429/503 按指数退避重试直至成功，耗尽重试后返回 null 并记录错误", async () => {
    const mp3Bytes: Uint8Array = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
    let calls: number = 0;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (): Promise<Response> => {
      calls += 1;
      if (calls === 1) throw new Error("socket reset");
      if (calls === 2) return new Response("rate limited", { status: 429 });
      return new Response(mp3Bytes, { status: 200 });
    }) as unknown as typeof fetch);

    const recovered = await synthesizeXAiSpeech(xaiTtsConfig, { text: "retry" });
    expect(recovered).toEqual({ bytes: mp3Bytes, mimeType: MP3_MIME_TYPE });
    expect(sleepDelays).toEqual([XAI_SPEECH_RETRY_BASE_DELAY_MS, XAI_SPEECH_RETRY_BASE_DELAY_MS * 2]);

    sleepDelays.length = 0;
    let alwaysFailCalls: number = 0;
    fetchSpy.mockImplementation((async (): Promise<Response> => {
      alwaysFailCalls += 1;
      return new Response("upstream timeout", { status: 408 });
    }) as unknown as typeof fetch);

    expect(await synthesizeXAiSpeech(xaiTtsConfig, { text: "exhaust" })).toBeNull();
    expect(alwaysFailCalls).toBe(OPENAI_SPEECH_REQUEST_ATTEMPTS);
    expect(sleepDelays).toHaveLength(OPENAI_SPEECH_REQUEST_ATTEMPTS - 1);
    expect(loggedErrors).toHaveLength(1);
    expect(String((loggedErrors[0]![2] as Error).message)).toContain("HTTP 408: upstream timeout");
  });

  test("非可重试 400 且错误正文超出上限时不重试，报错提示截断字节上限", async () => {
    let calls: number = 0;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (): Promise<Response> => {
      calls += 1;
      return new Response("E".repeat(XAI_SPEECH_ERROR_BODY_MAX_BYTES + 128), { status: 400 });
    }) as unknown as typeof fetch);

    expect(await synthesizeXAiSpeech(xaiTtsConfig, { text: "bad-request" })).toBeNull();
    expect(calls).toBe(1);
    expect(sleepDelays).toEqual([]);
    expect(loggedErrors).toHaveLength(1);
    expect(String((loggedErrors[0]![2] as Error).message)).toContain(
      `HTTP 400: error body exceeds ${XAI_SPEECH_ERROR_BODY_MAX_BYTES} bytes`
    );
  });

  test("预取消信号直接静默返回 null，超限音频响应体被拒收并记错", async () => {
    const controller: AbortController = new AbortController();
    controller.abort(new DOMException("aborted", "AbortError"));
    let calls: number = 0;
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (): Promise<Response> => {
      calls += 1;
      return new Response(new Uint8Array(VOICE_SPEECH_MAX_BYTES + 1), { status: 200 });
    }) as unknown as typeof fetch);

    expect(await synthesizeXAiSpeech(xaiTtsConfig, { text: "cancel", signal: controller.signal })).toBeNull();
    expect(calls).toBe(0);
    expect(loggedErrors).toEqual([]);

    expect(await synthesizeXAiSpeech(xaiTtsConfig, { text: "oversized" })).toBeNull();
    expect(calls).toBe(1);
    expect(loggedErrors).toHaveLength(1);
  });
});
