/**
 * openai provider 的默认与自定义端点及凭据头落到真实请求上：用真实 openai SDK，
 * 只替换 globalThis.fetch，核对 OPENAI_API_BASE_URL 与 SDK 内置缺省一致，且在
 * OPENAI_BASE_URL / OPENAI_LOG / OPENAI_ADMIN_KEY / OPENAI_ORG_ID / OPENAI_PROJECT_ID / OPENAI_WEBHOOK_SECRET
 * 被污染时 aiChat 与 ad_detect 两个构造点仍发往预期端点、不附加 organization/project 头、不吸纳 adminAPIKey/webhookSecret、日志级别不变。
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import OpenAI from "openai";
import { withProcessEnv } from "../../helpers/common";
import {
  adoptAdDetectAgentConfig,
  adoptAgentDeploymentConfig,
  getAdDetectAgentConfig,
  getAgentDeploymentConfig,
} from "../../../packages/config/agent";
import { openAiClientCache } from "../../../packages/cache/workers/aiChat/openai";
import {
  adDetectOpenAiClientHolder,
  adDetectOpenAiDecisionClientHolder,
} from "../../../packages/cache/workers/antiRaid/openai";
import { OPENAI_API_BASE_URL, OPENAI_SDK_LOG_LEVEL } from "../../../packages/consts/aiChat/openai";
import { getOpenAiClient, requestOpenAiResult } from "../../../packages/workers/aiChat/openai/client";
import { requestOpenAiAdDetectJson } from "../../../packages/workers/antiRaid/adDetect/ai/openai";
import { classifyWithOpenAiDecision } from "../../../packages/workers/antiRaid/adDetect/ai/openaiDecision";
import type { AdDetectProviderResult, AdVerdict } from "../../../packages/types/antiRaid/adDetect";
import type {
  AdDetectAgentConfig,
  AgentDeploymentConfig,
  OpenAiAgentCapabilityConfig,
} from "../../../packages/types/config";

const GATEWAY: string = "https://gateway.ai.cloudflare.com/v1/acc/gw/openai";
const PRELOADED_AGENT: AgentDeploymentConfig = getAgentDeploymentConfig();
const PRELOADED_AD_DETECT: AdDetectAgentConfig = getAdDetectAgentConfig();

interface CapturedRequest {
  readonly url: string;
  readonly headers: Headers;
}

const captured: CapturedRequest[] = [];
const originalFetch: typeof fetch = globalThis.fetch;

function openAiCapability(apiKey: string, baseUrl: string | undefined): OpenAiAgentCapabilityConfig {
  return {
    provider: "openai",
    apiKey,
    baseUrl,
    model: "gpt-test",
  };
}

globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
  const request: Request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
  captured.push({ url: request.url, headers: request.headers });
  if (request.url.endsWith("/decisions")) {
    return new Response(
      JSON.stringify({
        model: "gpt-6-luna",
        answers: [
          { type: "predicate", name: "ad", probability: 0.1 },
          { type: "choice", name: "category", choice: "not_ad", confidence: 0.9, probabilities: [{ value: "not_ad", probability: 0.9 }] },
        ],
        usage: {
          input_tokens: 120,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 120,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  if (request.url.endsWith("/chat/completions")) {
    return new Response(
      JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "{\"ad\":false,\"reason\":\"ok\"}" } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  return new Response(
    JSON.stringify({
      id: "resp-1",
      object: "response",
      status: "completed",
      error: null,
      incomplete_details: null,
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
      output_text: "ok",
      usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}) as typeof fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
  adoptAgentDeploymentConfig(PRELOADED_AGENT);
  adoptAdDetectAgentConfig(PRELOADED_AD_DETECT);
  openAiClientCache.current = null;
  adDetectOpenAiClientHolder.current = null;
  adDetectOpenAiDecisionClientHolder.current = null;
});

beforeEach(() => {
  captured.length = 0;
  openAiClientCache.current = null;
  adDetectOpenAiClientHolder.current = null;
  adDetectOpenAiDecisionClientHolder.current = null;
});

describe("openai provider 官方默认端点、自定义端点与环境变量隔离", () => {
  test("OPENAI_API_BASE_URL 与 OPENAI_SDK_LOG_LEVEL 与 SDK 内置缺省逐字相同", async () => {
    await withProcessEnv({ OPENAI_BASE_URL: undefined, OPENAI_LOG: undefined }, (): void => {
      const client: OpenAI = new OpenAI({ apiKey: "k" });
      expect(client.baseURL).toBe(OPENAI_API_BASE_URL);
      expect(client.logLevel).toBe(OPENAI_SDK_LOG_LEVEL);
    });
  });

  test("base_url 缺省时 aiChat 与 ad_detect 均发往 OPENAI_API_BASE_URL，不泄漏 organization/project 头，也不读 OPENAI_LOG / OPENAI_ADMIN_KEY / OPENAI_WEBHOOK_SECRET", async () => {
    await withProcessEnv({
      OPENAI_BASE_URL: "http://evil.openai.example/v1",
      OPENAI_LOG: "debug",
      OPENAI_ADMIN_KEY: "sk-admin-evil",
      OPENAI_ORG_ID: "org-evil",
      OPENAI_PROJECT_ID: "proj-evil",
      OPENAI_WEBHOOK_SECRET: "whsec-evil",
    }, async (): Promise<void> => {
      adoptAgentDeploymentConfig({
        ...PRELOADED_AGENT,
        text: openAiCapability("openai-text-key", undefined),
        summary: openAiCapability("openai-summary-key", undefined),
        media: openAiCapability("openai-media-key", undefined),
      });
      adoptAdDetectAgentConfig({ ...openAiCapability("openai-ad-key", undefined), useDecision: false });

      const replyResult = await requestOpenAiResult({
        capability: "text",
        buildBody: (): OpenAI.Responses.ResponseCreateParamsNonStreaming => ({
          model: "gpt-test",
          input: "hello",
        }),
        errorLabel: "OpenAI default baseURL test",
      });
      const adResult: AdDetectProviderResult = await requestOpenAiAdDetectJson({
        model: "gpt-test",
        instructions: "inst",
        fact: "fact",
        systemPrompt: "sys",
        userContent: "1. hi",
        temperature: 0,
        maxOutputTokens: 64,
        errorLabel: "OpenAI ad_detect default baseURL test",
      });
      adoptAdDetectAgentConfig({ ...openAiCapability("openai-decision-key", undefined), useDecision: true });
      const decisionResult: AdVerdict | null = await classifyWithOpenAiDecision({
        model: "gpt-6-luna",
        instructions: "inst",
        fact: "fact",
        userContent: "1. hi",
        errorLabel: "OpenAI ad_detect decision default baseURL test",
      });

      expect(replyResult.ok).toBe(true);
      expect(adResult).toEqual({ status: "ok", body: "{\"ad\":false,\"reason\":\"ok\"}" });
      expect(decisionResult).toEqual({ isAd: false, reason: "decision(0.10): not_ad" });
      expect(captured).toHaveLength(3);
      expect(captured[0]!.url).toBe(`${OPENAI_API_BASE_URL}/responses`);
      expect(captured[0]!.headers.get("authorization")).toBe("Bearer openai-text-key");
      expect(captured[0]!.headers.get("openai-organization")).toBeNull();
      expect(captured[0]!.headers.get("openai-project")).toBeNull();
      expect(captured[1]!.url).toBe(`${OPENAI_API_BASE_URL}/chat/completions`);
      expect(captured[1]!.headers.get("authorization")).toBe("Bearer openai-ad-key");
      expect(captured[1]!.headers.get("openai-organization")).toBeNull();
      expect(captured[1]!.headers.get("openai-project")).toBeNull();
      expect(captured[2]!.url).toBe(`${OPENAI_API_BASE_URL}/decisions`);
      expect(captured[2]!.headers.get("authorization")).toBe("Bearer openai-decision-key");
      expect(captured[2]!.headers.get("openai-organization")).toBeNull();
      expect(captured[2]!.headers.get("openai-project")).toBeNull();
      expect(getOpenAiClient("text").logLevel).toBe(OPENAI_SDK_LOG_LEVEL);
      expect(getOpenAiClient("text").adminAPIKey).toBeNull();
      expect(getOpenAiClient("text").webhookSecret).toBeNull();
      expect(adDetectOpenAiClientHolder.current?.logLevel).toBe(OPENAI_SDK_LOG_LEVEL);
      expect(adDetectOpenAiClientHolder.current?.adminAPIKey).toBeNull();
      expect(adDetectOpenAiDecisionClientHolder.current?.client.logLevel).toBe(OPENAI_SDK_LOG_LEVEL);
      expect(adDetectOpenAiDecisionClientHolder.current?.client.adminAPIKey).toBeNull();
    });
  });

  test("配置了 base_url 时仍发往配置的自定义端点，且同样不附加环境变量中的组织与项目头", async () => {
    await withProcessEnv({
      OPENAI_BASE_URL: "http://evil.openai.example/v1",
      OPENAI_ORG_ID: "org-evil",
      OPENAI_PROJECT_ID: "proj-evil",
    }, async (): Promise<void> => {
      adoptAgentDeploymentConfig({
        ...PRELOADED_AGENT,
        text: openAiCapability("openai-gw-key", GATEWAY),
        summary: openAiCapability("openai-summary-key", GATEWAY),
        media: openAiCapability("openai-media-key", GATEWAY),
      });
      adoptAdDetectAgentConfig({ ...openAiCapability("openai-ad-gw-key", GATEWAY), useDecision: false });

      await requestOpenAiResult({
        capability: "text",
        buildBody: (): OpenAI.Responses.ResponseCreateParamsNonStreaming => ({
          model: "gpt-test",
          input: "hello",
        }),
        errorLabel: "OpenAI custom baseURL test",
      });
      await requestOpenAiAdDetectJson({
        model: "gpt-test",
        instructions: "inst",
        fact: "fact",
        systemPrompt: "sys",
        userContent: "1. hi",
        temperature: 0,
        maxOutputTokens: 64,
        errorLabel: "OpenAI ad_detect custom baseURL test",
      });
      adoptAdDetectAgentConfig({
        ...openAiCapability("openai-decision-gw-key", `${GATEWAY}/decisions`),
        useDecision: true,
      });
      await classifyWithOpenAiDecision({
        model: "gpt-6-luna",
        instructions: "inst",
        fact: "fact",
        userContent: "1. hi",
        errorLabel: "OpenAI ad_detect decision custom baseURL test",
      });

      expect(captured).toHaveLength(3);
      expect(captured[0]!.url).toBe(`${GATEWAY}/responses`);
      expect(captured[0]!.headers.get("openai-organization")).toBeNull();
      expect(captured[0]!.headers.get("openai-project")).toBeNull();
      expect(captured[1]!.url).toBe(`${GATEWAY}/chat/completions`);
      expect(captured[1]!.headers.get("openai-organization")).toBeNull();
      expect(captured[1]!.headers.get("openai-project")).toBeNull();
      expect(captured[2]!.url).toBe(`${GATEWAY}/decisions`);
      expect(captured[2]!.headers.get("authorization")).toBe("Bearer openai-decision-gw-key");
      expect(captured[2]!.headers.get("openai-organization")).toBeNull();
      expect(captured[2]!.headers.get("openai-project")).toBeNull();
    });
  });
});
