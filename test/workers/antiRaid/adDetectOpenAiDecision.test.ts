import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { loggerStub } from "../../helpers/loggerMock";
import type { AiCacheUsage } from "../../../packages/types/aiCache";
import type { AdDetectMediaAttachment } from "../../../packages/types/antiRaid/adDetect";
import type { AdDetectAgentConfig } from "../../../packages/types/config";

const errorLogs: unknown[][] = [];
const warnLogs: unknown[][] = [];
const constructions: unknown[] = [];

/** 与 openai SDK 的 APIError 对齐，支持带或不带数值状态码。 */
class FakeAPIError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(status !== undefined ? `${status} ${message}` : message);
    this.status = status;
  }
}

const decisionsCreate = mock(async (..._args: unknown[]): Promise<unknown> => ({
  model: "gpt-6-luna",
  answers: [
    { type: "predicate", name: "ad", probability: 0.12 },
    { type: "choice", name: "category", choice: "not_ad", confidence: 0.9, probabilities: [{ value: "not_ad", probability: 0.9 }] },
  ],
  usage: {
    input_tokens: 180,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens: 0,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 180,
  },
}));

let currentConfig: AdDetectAgentConfig = {
  provider: "openai",
  apiKey: "openai-decision-key",
  baseUrl: undefined,
  model: "gpt-6-luna",
  useDecision: true,
};

mock.module("openai", () => {
  class FakeOpenAI {
    decisions: { create: typeof decisionsCreate } = { create: decisionsCreate };
    constructor(options: unknown) { constructions.push(options); }
    static APIError: typeof FakeAPIError = FakeAPIError;
  }
  return { default: FakeOpenAI, APIError: FakeAPIError };
});
mock.module("../../../packages/config/agent", () => ({
  getAdDetectAgentConfig: (): AdDetectAgentConfig => currentConfig,
}));
mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub({
    error(...args: unknown[]): void { errorLogs.push(args); },
    warn(...args: unknown[]): void { warnLogs.push(args); },
  }),
}));

const {
  classifyWithOpenAiDecision,
  resolveOpenAiDecisionBaseUrl,
} = await import("../../../packages/workers/antiRaid/adDetect/ai/openaiDecision");
const { openAiDecisionPromptCacheKey } = await import(
  "../../../packages/workers/antiRaid/adDetect/ai/decisionShared"
);
const { adDetectOpenAiDecisionClientHolder } = await import("../../../packages/cache/workers/antiRaid/openai");
const {
  OPENAI_API_BASE_URL,
  OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH,
  OPENAI_SDK_LOG_LEVEL,
} = await import("../../../packages/consts/aiChat/openai");
const {
  AD_DETECT_DECISION_AD_THRESHOLD,
  AD_DETECT_DECISION_CATEGORY_INSTRUCTIONS,
  AD_DETECT_DECISION_PACK_THRESHOLD,
  AD_DETECT_EMPTY_TEXT_MEDIA_PLACEHOLDER,
  AD_DETECT_OPENAI_DECISION_AD_INSTRUCTIONS,
  AD_DETECT_OPENAI_DECISION_CATEGORY_CHOICES,
  AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_KEY_PREFIX,
  AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_TTL,
  AD_DETECT_OPENAI_REQUEST_MAX_RETRIES,
  AD_DETECT_OPENAI_REQUEST_TIMEOUT_MS,
  formatAdDetectAttachmentLabel,
  openAiDecisionEmojiPackInstructions,
  openAiDecisionStickerPackInstructions,
} = await import("../../../packages/consts/antiRaid/adDetect");
const { installAiCacheUsageSink } = await import("../../../packages/infra/aiCacheUsage");

const SAMPLE_PNG: Uint8Array = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]);
const SAMPLE_JPEG: Uint8Array = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 3, 4]);

const ATTACHMENTS: readonly AdDetectMediaAttachment[] = [
  { id: "a1", kind: "photo", packName: undefined, image: { bytes: SAMPLE_JPEG, mime: "image/jpeg" } },
  { id: "a2", kind: "sticker", packName: "PromoStickers", image: { bytes: SAMPLE_PNG, mime: "image/png" } },
  { id: "a3", kind: "custom_emoji", packName: "BannerEmojis", image: { bytes: SAMPLE_PNG, mime: "image/png" } },
];

beforeEach((): void => {
  currentConfig = {
    provider: "openai",
    apiKey: "openai-decision-key",
    baseUrl: undefined,
    model: "gpt-6-luna",
    useDecision: true,
  };
  adDetectOpenAiDecisionClientHolder.current = null;
  constructions.length = 0;
  errorLogs.length = 0;
  warnLogs.length = 0;
  decisionsCreate.mockReset();
  decisionsCreate.mockImplementation(async (): Promise<unknown> => ({
    model: "gpt-6-luna",
    answers: [
      { type: "predicate", name: "ad", probability: 0.12 },
      { type: "choice", name: "category", choice: "not_ad", confidence: 0.9, probabilities: [{ value: "not_ad", probability: 0.9 }] },
    ],
    usage: {
      input_tokens: 180,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 180,
    },
  }));
});

afterEach((): void => {
  installAiCacheUsageSink(null);
  adDetectOpenAiDecisionClientHolder.current = null;
});

describe("resolveOpenAiDecisionBaseUrl", () => {
  test("缺省取官方默认端点，显式填写 /decisions 结尾时剥离重复路径段", () => {
    expect(resolveOpenAiDecisionBaseUrl(undefined)).toBe(OPENAI_API_BASE_URL);
    expect(resolveOpenAiDecisionBaseUrl("https://api.openai.com/v1")).toBe("https://api.openai.com/v1");
    expect(resolveOpenAiDecisionBaseUrl("https://api.openai.com/v1/")).toBe("https://api.openai.com/v1");
    expect(resolveOpenAiDecisionBaseUrl("https://api.openai.com/v1/decisions")).toBe("https://api.openai.com/v1");
    expect(resolveOpenAiDecisionBaseUrl("https://api.openai.com/v1/decisions/")).toBe("https://api.openai.com/v1");
    expect(resolveOpenAiDecisionBaseUrl("https://proxy.example/openai/v1/decisions/")).toBe("https://proxy.example/openai/v1");
    expect(resolveOpenAiDecisionBaseUrl("http://127.0.0.1:8080/v1/decisions")).toBe("http://127.0.0.1:8080/v1");
    expect(resolveOpenAiDecisionBaseUrl("https://decisions.example/")).toBe("https://decisions.example");
  });
});

describe("openAiDecisionPromptCacheKey", () => {
  test("按静态规则摘要生成定长缓存键，不超过协议 64 字符上限", () => {
    const first: string = openAiDecisionPromptCacheKey("rules-a");
    const second: string = openAiDecisionPromptCacheKey("rules-a");
    const different: string = openAiDecisionPromptCacheKey("rules-b");
    expect(first).toBe(second);
    expect(first).not.toBe(different);
    expect(first.startsWith(`${AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_KEY_PREFIX}:`)).toBeTrue();
    expect(first.length).toBeLessThanOrEqual(OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH);
  });
});

describe("classifyWithOpenAiDecision", () => {
  test("单次请求携带带显式缓存断点的 developer 规则、多模态 user 输入与多问题列表，按阈值产出结论、包归因并上报用量", async () => {
    currentConfig = {
      provider: "openai",
      apiKey: "openai-decision-key",
      baseUrl: "https://proxy.example/openai/v1/decisions/",
      model: "gpt-6-luna",
      useDecision: true,
    };
    decisionsCreate.mockResolvedValueOnce({
      model: "gpt-6-luna",
      answers: [
        { type: "predicate", name: "ad", probability: AD_DETECT_DECISION_AD_THRESHOLD + 0.12 },
        { type: "choice", name: "category", choice: "spam_media", confidence: 0.85, probabilities: [{ value: "spam_media", probability: 0.85 }] },
        { type: "predicate", name: "sticker_pack_0", probability: AD_DETECT_DECISION_PACK_THRESHOLD },
        { type: "predicate", name: "sticker_pack_1", probability: AD_DETECT_DECISION_PACK_THRESHOLD - 0.1 },
        { type: "predicate", name: "emoji_pack_0", probability: 0.95 },
      ],
      usage: {
        input_tokens: 1_420,
        input_tokens_details: { cached_tokens: 1_100, cache_write_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 1_420,
      },
    });
    const reported: AiCacheUsage[] = [];
    installAiCacheUsageSink((usage: AiCacheUsage): void => { reported.push(usage); });

    const verdict = await classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "decision-rules",
      fact: "fact-line",
      userContent: "",
      attachments: ATTACHMENTS,
      stickerPackCandidates: ["PromoStickers", "PromoStickers", "BenignStickers"],
      emojiPackCandidates: ["BannerEmojis"],
      errorLabel: "Test OpenAI decision",
    });

    expect(constructions).toEqual([{
      apiKey: "openai-decision-key",
      adminAPIKey: null,
      baseURL: "https://proxy.example/openai/v1",
      organization: null,
      project: null,
      webhookSecret: null,
      logLevel: OPENAI_SDK_LOG_LEVEL,
      timeout: AD_DETECT_OPENAI_REQUEST_TIMEOUT_MS,
      maxRetries: AD_DETECT_OPENAI_REQUEST_MAX_RETRIES,
    }]);

    expect(decisionsCreate).toHaveBeenCalledTimes(1);
    const [body] = decisionsCreate.mock.calls[0] as [Record<string, unknown>];
    expect(body).toEqual({
      model: "gpt-6-luna",
      input: [
        {
          role: "developer",
          content: [
            {
              type: "input_text",
              text: "decision-rules",
              prompt_cache_breakpoint: { mode: "explicit" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "input_text", text: `fact-line\n${AD_DETECT_EMPTY_TEXT_MEDIA_PLACEHOLDER}` },
            { type: "input_text", text: formatAdDetectAttachmentLabel(1, ATTACHMENTS[0]!) },
            { type: "input_image", image_url: `data:image/jpeg;base64,${SAMPLE_JPEG.toBase64()}` },
            { type: "input_text", text: formatAdDetectAttachmentLabel(2, ATTACHMENTS[1]!) },
            { type: "input_image", image_url: `data:image/png;base64,${SAMPLE_PNG.toBase64()}` },
            { type: "input_text", text: formatAdDetectAttachmentLabel(3, ATTACHMENTS[2]!) },
            { type: "input_image", image_url: `data:image/png;base64,${SAMPLE_PNG.toBase64()}` },
          ],
        },
      ],
      questions: [
        {
          type: "predicate",
          name: "ad",
          instructions: AD_DETECT_OPENAI_DECISION_AD_INSTRUCTIONS,
        },
        {
          type: "choice",
          name: "category",
          instructions: AD_DETECT_DECISION_CATEGORY_INSTRUCTIONS,
          choices: [...AD_DETECT_OPENAI_DECISION_CATEGORY_CHOICES],
        },
        {
          type: "predicate",
          name: "sticker_pack_0",
          instructions: openAiDecisionStickerPackInstructions("PromoStickers"),
        },
        {
          type: "predicate",
          name: "sticker_pack_1",
          instructions: openAiDecisionStickerPackInstructions("BenignStickers"),
        },
        {
          type: "predicate",
          name: "emoji_pack_0",
          instructions: openAiDecisionEmojiPackInstructions("BannerEmojis"),
        },
      ],
      prompt_cache_key: openAiDecisionPromptCacheKey("decision-rules"),
      prompt_cache_options: {
        mode: "explicit",
        ttl: AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_TTL,
      },
    });

    expect(verdict).toEqual({
      isAd: true,
      reason: `decision(${(AD_DETECT_DECISION_AD_THRESHOLD + 0.12).toFixed(2)}): spam_media`,
      adStickerPacks: ["PromoStickers"],
      adEmojiPacks: ["BannerEmojis"],
    });
    expect(reported.map(({ timestamp: _timestamp, ...rest }: AiCacheUsage) => rest)).toEqual([{
      kind: "tokens",
      capability: "ad_detect",
      provider: "openai",
      model: "gpt-6-luna",
      inputTokens: 1_420,
      cachedInputTokens: 1_100,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
    }]);
  });

  test("整体未达广告阈值时不输出任何包归因；客户端按 (apiKey, baseURL) 复用与重建", async () => {
    decisionsCreate.mockResolvedValue({
      model: "gpt-6-luna",
      answers: [
        { type: "predicate", name: "ad", probability: AD_DETECT_DECISION_AD_THRESHOLD - 0.05 },
        { type: "choice", name: "category", choice: "not_ad", confidence: 0.8, probabilities: [{ value: "not_ad", probability: 0.8 }] },
        { type: "predicate", name: "sticker_pack_0", probability: 0.99 },
      ],
      usage: { input_tokens: 100, output_tokens: 0 },
    });

    const first = await classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "1. 闲聊",
      stickerPackCandidates: ["PromoStickers"],
      errorLabel: "Test OpenAI decision",
    });
    expect(first).toEqual({
      isAd: false,
      reason: `decision(${(AD_DETECT_DECISION_AD_THRESHOLD - 0.05).toFixed(2)}): not_ad`,
    });

    // 显式透传预计算 promptCacheKey 时直接透传给 SDK，无需按 instructions 现算。
    decisionsCreate.mockClear();
    const precomputedKey: string = openAiDecisionPromptCacheKey("cached-decision-rules");
    await classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      promptCacheKey: precomputedKey,
      fact: "fact",
      userContent: "1b. 复用预计算缓存键",
      errorLabel: "Test OpenAI decision",
    });
    expect((decisionsCreate.mock.calls[0]?.[0] as Record<string, unknown>).prompt_cache_key).toBe(
      precomputedKey
    );

    // 同配置复用客户端
    await classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "2. 继续闲聊",
      errorLabel: "Test OpenAI decision",
    });
    expect(constructions).toHaveLength(1);

    // 切换端点后按新 key 重建客户端
    currentConfig = {
      ...currentConfig,
      baseUrl: "https://proxy.example/v1/decisions",
    };
    await classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "3. 切换端点",
      errorLabel: "Test OpenAI decision",
    });
    expect(constructions).toHaveLength(2);
    expect(constructions[1]).toMatchObject({
      baseURL: "https://proxy.example/v1",
    });
  });

  test("ad 拒答时记账并 fail-closed；分类或包归因拒答时按兜底口径降级而不影响主结论", async () => {
    const reported: AiCacheUsage[] = [];
    installAiCacheUsageSink((usage: AiCacheUsage): void => { reported.push(usage); });

    // 主问题 ad 拒答且带 usage：照常记账、记 warn 并返回 null。
    decisionsCreate.mockResolvedValueOnce({
      model: "gpt-6-luna",
      answers: [
        { type: "refusal", name: "ad" },
        { type: "refusal", name: "category" },
      ],
      usage: { input_tokens: 95, output_tokens: 0 },
    });
    await expect(classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "1. refused",
      errorLabel: "Test OpenAI decision",
    })).resolves.toBeNull();
    expect(warnLogs).toEqual([[
      "Ad detection decision question was refused.",
      { errorLabel: "Test OpenAI decision", question: "ad" },
    ]]);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ capability: "ad_detect", provider: "openai", inputTokens: 95 });

    // 主问题 ad 拒答且不带 usage：不补发缺失用量告警，直接 fail-closed。
    decisionsCreate.mockResolvedValueOnce({
      model: "gpt-6-luna",
      answers: [{ type: "refusal", name: "ad" }],
    });
    await expect(classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "1. refused without usage",
      errorLabel: "Test OpenAI decision",
    })).resolves.toBeNull();
    expect(warnLogs).toHaveLength(2);

    // category 与 sticker_pack_0 拒答、emoji_pack_0 达标：类别回退 "ad"，仅归因达标包。
    decisionsCreate.mockResolvedValueOnce({
      model: "gpt-6-luna",
      answers: [
        { type: "predicate", name: "ad", probability: AD_DETECT_DECISION_AD_THRESHOLD + 0.05 },
        { type: "refusal", name: "category" },
        { type: "refusal", name: "sticker_pack_0" },
        { type: "predicate", name: "emoji_pack_0", probability: 0.91 },
      ],
      usage: { input_tokens: 130, output_tokens: 0 },
    });
    await expect(classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "1. 广告消息",
      stickerPackCandidates: ["RefusedPack"],
      emojiPackCandidates: ["BannerEmojis"],
      errorLabel: "Test OpenAI decision",
    })).resolves.toEqual({
      isAd: true,
      reason: `decision(${(AD_DETECT_DECISION_AD_THRESHOLD + 0.05).toFixed(2)}): ad`,
      adEmojiPacks: ["BannerEmojis"],
    });

    // category 返回布尔值而非字符串时回退默认类别标签。
    decisionsCreate.mockResolvedValueOnce({
      model: "gpt-6-luna",
      answers: [
        { type: "predicate", name: "ad", probability: 0.1 },
        { type: "choice", name: "category", choice: false, confidence: 0.9, probabilities: [] },
      ],
      usage: { input_tokens: 70, output_tokens: 0 },
    });
    await expect(classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "1. 闲聊",
      errorLabel: "Test OpenAI decision",
    })).resolves.toEqual({
      isAd: false,
      reason: "decision(0.10): not_ad",
    });
  });

  test("畸形回答、非 OpenAI 配置、APIError 与网络异常一律 fail-closed 返回 null", async () => {
    for (const malformed of [
      null,
      "not-object",
      { model: "gpt-6-luna", answers: null },
      { model: "gpt-6-luna", answers: "not-array" },
      { model: "gpt-6-luna", answers: [null] },
      { model: "gpt-6-luna", answers: [{ type: "predicate", name: null, probability: 0.9 }] },
      {
        model: "gpt-6-luna",
        answers: [
          { type: "predicate", name: "ad", probability: 0.9 },
          { type: "predicate", name: "ad", probability: 0.1 },
        ],
      },
      { model: "gpt-6-luna", answers: [] },
      { model: "gpt-6-luna", answers: [{ type: "choice", name: "ad", choice: "yes", confidence: 1, probabilities: [] }] },
      { model: "gpt-6-luna", answers: [{ type: "predicate", name: "ad", probability: Number.NaN }] },
      { model: "gpt-6-luna", answers: [{ type: "predicate", name: "ad", probability: -0.1 }] },
      { model: "gpt-6-luna", answers: [{ type: "predicate", name: "ad", probability: 1.2 }] },
    ]) {
      decisionsCreate.mockResolvedValueOnce(malformed);
      await expect(classifyWithOpenAiDecision({
        model: "gpt-6-luna",
        instructions: "rules",
        fact: "fact",
        userContent: "1. malformed",
        errorLabel: "Test OpenAI decision",
      })).resolves.toBeNull();
    }

    errorLogs.length = 0;
    decisionsCreate.mockRejectedValueOnce(new FakeAPIError("rate limited", 429));
    await expect(classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "1. api err",
      errorLabel: "Test OpenAI decision",
    })).resolves.toBeNull();
    expect(errorLogs[0]).toEqual([
      "Ad detection decision API request failed.",
      { errorLabel: "Test OpenAI decision", status: 429, errorMessage: "429 rate limited" },
    ]);

    decisionsCreate.mockRejectedValueOnce(new FakeAPIError("gateway rejected"));
    await expect(classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "1. statusless api err",
      errorLabel: "Test OpenAI decision",
    })).resolves.toBeNull();
    expect(errorLogs[1]).toEqual([
      "Ad detection decision API request failed.",
      { errorLabel: "Test OpenAI decision", errorMessage: "gateway rejected" },
    ]);

    decisionsCreate.mockRejectedValueOnce(new Error("socket closed"));
    await expect(classifyWithOpenAiDecision({
      model: "gpt-6-luna",
      instructions: "rules",
      fact: "fact",
      userContent: "1. net err",
      errorLabel: "Test OpenAI decision",
    })).resolves.toBeNull();
    expect(errorLogs[2]).toEqual([
      "Ad detection decision request failed:",
      { errorLabel: "Test OpenAI decision" },
      expect.objectContaining({ message: "socket closed" }),
    ]);

    // 非 OpenAI provider 配置拒绝构造客户端并 fail-closed。
    errorLogs.length = 0;
    currentConfig = {
      provider: "google",
      apiKey: "google-key",
      baseUrl: undefined,
      model: "gemini-decision",
      useDecision: true,
    };
    await expect(classifyWithOpenAiDecision({
      model: "gemini-decision",
      instructions: "rules",
      fact: "fact",
      userContent: "1. wrong provider",
      errorLabel: "Test OpenAI decision",
    })).resolves.toBeNull();
    expect(errorLogs).toHaveLength(1);
  });
});
