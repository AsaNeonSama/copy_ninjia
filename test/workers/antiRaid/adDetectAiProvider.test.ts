import { beforeEach, describe, expect, mock, test } from "bun:test";
import type {
  AdDetectJsonRequestParams,
  AdDetectProviderResult,
  AdVerdict,
} from "../../../packages/types/antiRaid/adDetect";
import type { AgentProvider } from "../../../packages/types/config";

let provider: AgentProvider = "google";
const requestGoogleAdDetectJson = mock(
  async (_params: AdDetectJsonRequestParams): Promise<AdDetectProviderResult> => ({ status: "ok", body: "google" })
);
const requestOpenAiAdDetectJson = mock(
  async (_params: AdDetectJsonRequestParams): Promise<AdDetectProviderResult> => ({ status: "ok", body: "openai" })
);
const requestAnthropicAdDetectJson = mock(
  async (_params: AdDetectJsonRequestParams): Promise<AdDetectProviderResult> => ({ status: "ok", body: "anthropic" })
);
const classifyWithGoogleDecision = mock(
  async (_params: unknown): Promise<AdVerdict | null> => ({ isAd: true, reason: "decision(0.95): promo_contact" })
);
const classifyWithOpenAiDecision = mock(
  async (_params: unknown): Promise<AdVerdict | null> => ({ isAd: true, reason: "decision(0.91): scam_gambling" })
);

mock.module("../../../packages/config/agent", () => ({
  getAdDetectAgentConfig: () => ({ provider }),
}));
mock.module("../../../packages/workers/antiRaid/adDetect/ai/google", () => ({ requestGoogleAdDetectJson }));
mock.module("../../../packages/workers/antiRaid/adDetect/ai/openai", () => ({ requestOpenAiAdDetectJson }));
mock.module("../../../packages/workers/antiRaid/adDetect/ai/anthropic", () => ({ requestAnthropicAdDetectJson }));
mock.module("../../../packages/workers/antiRaid/adDetect/ai/googleDecision", () => ({ classifyWithGoogleDecision }));
mock.module("../../../packages/workers/antiRaid/adDetect/ai/openaiDecision", () => ({ classifyWithOpenAiDecision }));

const {
  requestAdDetectDecision,
  requestAdDetectJson,
} = await import("../../../packages/workers/antiRaid/adDetect/ai/provider");

const params: AdDetectJsonRequestParams = {
  model: "ad-model",
  instructions: "只输出 JSON",
  fact: "【系统事实】夹具事实",
  systemPrompt: "只输出 JSON\n【系统事实】夹具事实",
  userContent: "1. 在吗",
  temperature: 0.5,
  maxOutputTokens: 256,
  errorLabel: "Test ad request",
};

beforeEach((): void => {
  provider = "google";
  requestGoogleAdDetectJson.mockClear();
  requestOpenAiAdDetectJson.mockClear();
  requestAnthropicAdDetectJson.mockClear();
  classifyWithGoogleDecision.mockClear();
  classifyWithOpenAiDecision.mockClear();
});

describe("广告检测 provider 分派", () => {
  test("Anthropic 配置只调用 Anthropic 传输", async () => {
    provider = "anthropic";

    await expect(requestAdDetectJson(params)).resolves.toEqual({ status: "ok", body: "anthropic" });
    expect(requestAnthropicAdDetectJson).toHaveBeenCalledWith(params);
    expect(requestGoogleAdDetectJson).not.toHaveBeenCalled();
    expect(requestOpenAiAdDetectJson).not.toHaveBeenCalled();
  });

  test("Google 配置只调用 Google 传输并原样转发请求", async () => {
    await expect(requestAdDetectJson(params)).resolves.toEqual({ status: "ok", body: "google" });
    expect(requestGoogleAdDetectJson).toHaveBeenCalledWith(params);
    expect(requestOpenAiAdDetectJson).not.toHaveBeenCalled();
  });

  test("OpenAI 配置只调用 OpenAI 兼容传输", async () => {
    provider = "openai";

    await expect(requestAdDetectJson(params)).resolves.toEqual({ status: "ok", body: "openai" });
    expect(requestOpenAiAdDetectJson).toHaveBeenCalledWith(params);
    expect(requestGoogleAdDetectJson).not.toHaveBeenCalled();
  });

  test("requestAdDetectDecision 按 provider 分派给 Google 或 OpenAI Decisions 传输，Anthropic 直接拒绝", async () => {
    const decisionParams = {
      model: "gemini-decision",
      instructions: "rules",
      fact: "fact",
      userContent: "1. hi",
      errorLabel: "Decision test",
    };
    await expect(requestAdDetectDecision(decisionParams)).resolves.toEqual({
      isAd: true,
      reason: "decision(0.95): promo_contact",
    });
    expect(classifyWithGoogleDecision).toHaveBeenCalledWith(decisionParams);
    expect(classifyWithOpenAiDecision).not.toHaveBeenCalled();

    provider = "openai";
    const openAiDecisionParams = { ...decisionParams, model: "gpt-6-luna" };
    await expect(requestAdDetectDecision(openAiDecisionParams)).resolves.toEqual({
      isAd: true,
      reason: "decision(0.91): scam_gambling",
    });
    expect(classifyWithOpenAiDecision).toHaveBeenCalledWith(openAiDecisionParams);
    expect(classifyWithGoogleDecision).toHaveBeenCalledTimes(1);

    provider = "anthropic";
    expect(() => requestAdDetectDecision(decisionParams)).toThrow(
      'Agent capability "ad_detect" provider "anthropic" does not support Decisions API.'
    );
  });
});
