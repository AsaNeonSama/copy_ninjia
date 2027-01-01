/**
 * `packages/aiProviders/anthropic/response.ts` 单元测试：覆盖文本块拼接、工具调用提取、
 * 联网检索计数（usage 优先与块数回退）、检索错误码、来源汇总、fallback 改道诊断与 stop_details 脱敏。
 */

import { describe, expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  anthropicFallbackDetails,
  anthropicSearchError,
  anthropicSearchSources,
  anthropicStopDetailsJson,
  countAnthropicWebSearches,
  messageText,
  toolUseCalls,
} from "../../packages/aiProviders/anthropic/response";
import { EMPTY_FUNCTION_CALLS } from "../../packages/consts/aiChat/tools";

function betaMessage(overrides: Record<string, unknown> = {}): Anthropic.Beta.BetaMessage {
  return {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-5",
    content: [],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
    ...overrides,
  } as unknown as Anthropic.Beta.BetaMessage;
}

describe("aiProviders/anthropic/response", () => {
  test("messageText 仅拼接 text 块并忽略其他块类型", () => {
    const msg: Anthropic.Beta.BetaMessage = betaMessage({
      content: [
        { type: "thinking", thinking: "internal" },
        { type: "text", text: "第一段" },
        { type: "tool_use", id: "tu_1", name: "send_message", input: { text: "x" } },
        { type: "text", text: "第二段" },
      ],
    });
    expect(messageText(msg)).toBe("第一段第二段");
    expect(messageText(betaMessage())).toBe("");
  });

  test("toolUseCalls 无调用时返回共享 EMPTY_FUNCTION_CALLS，有调用时按序序列化入参", () => {
    expect(toolUseCalls(betaMessage())).toBe(EMPTY_FUNCTION_CALLS);
    const msg: Anthropic.Beta.BetaMessage = betaMessage({
      content: [
        { type: "text", text: "checking" },
        { type: "tool_use", id: "tu_1", name: "get_time", input: { tz: "Asia/Tokyo" } },
        { type: "tool_use", id: "tu_2", name: "send_message", input: { text: "hi" } },
      ],
    });
    expect(toolUseCalls(msg)).toEqual([
      { id: "tu_1", name: "get_time", argumentsJson: '{"tz":"Asia/Tokyo"}' },
      { id: "tu_2", name: "send_message", argumentsJson: '{"text":"hi"}' },
    ]);
  });

  test("countAnthropicWebSearches 优先取 usage.server_tool_use.web_search_requests，缺省时统计成功结果块", () => {
    const withUsage: Anthropic.Beta.BetaMessage = betaMessage({
      usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 3 } },
      content: [{ type: "web_search_tool_result", content: [{ title: "A", url: "https://a.example" }] }],
    });
    expect(countAnthropicWebSearches(withUsage)).toBe(3);

    const withZeroUsage: Anthropic.Beta.BetaMessage = betaMessage({
      usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 0 } },
      content: [{ type: "web_search_tool_result", content: [{ title: "A", url: "https://a.example" }] }],
    });
    expect(countAnthropicWebSearches(withZeroUsage)).toBe(0);

    const fallbackBlocks: Anthropic.Beta.BetaMessage = betaMessage({
      content: [
        { type: "web_search_tool_result", content: [{ title: "A", url: "https://a.example" }] },
        { type: "web_search_tool_result", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
        { type: "web_search_tool_result", content: [] },
      ],
    });
    expect(countAnthropicWebSearches(fallbackBlocks)).toBe(2);
  });

  test("anthropicSearchError 返回首个联网检索错误码，无错误时返回 undefined", () => {
    expect(anthropicSearchError(betaMessage({
      content: [{ type: "web_search_tool_result", content: [{ title: "ok", url: "https://ok.example" }] }],
    }))).toBeUndefined();

    expect(anthropicSearchError(betaMessage({
      content: [
        { type: "web_search_tool_result", content: [{ title: "ok", url: "https://ok.example" }] },
        { type: "web_search_tool_result", content: { error_code: "too_many_requests" } },
        { type: "web_search_tool_result", content: { error_code: "unavailable" } },
      ],
    }))).toBe("too_many_requests");
  });

  test("anthropicSearchSources 先收录正文 web_search_result_location 引用再收录检索结果块，缺标题时回退 URL", () => {
    const msg: Anthropic.Beta.BetaMessage = betaMessage({
      content: [
        {
          type: "text",
          text: "fact",
          citations: [
            { type: "char_location", document_index: 0 },
            { type: "web_search_result_location", title: "Citation Title", url: "https://cite.example" },
            { type: "web_search_result_location", title: null, url: "https://untitled.example" },
          ],
        },
        {
          type: "web_search_tool_result",
          content: { error_code: "unavailable" },
        },
        {
          type: "web_search_tool_result",
          content: [
            { title: "Result 1", url: "https://res1.example" },
            { title: "Result 2", url: "https://res2.example" },
          ],
        },
      ],
    });
    expect(anthropicSearchSources(msg)).toEqual([
      { title: "Citation Title", url: "https://cite.example" },
      { title: "https://untitled.example", url: "https://untitled.example" },
      { title: "Result 1", url: "https://res1.example" },
      { title: "Result 2", url: "https://res2.example" },
    ]);
  });

  test("anthropicFallbackDetails 解析 fallback 块与回退额度，无 fallback 块时返回 undefined", () => {
    expect(anthropicFallbackDetails(betaMessage())).toBeUndefined();

    const withCredit: Anthropic.Beta.BetaMessage = betaMessage({
      usage: { input_tokens: 1, output_tokens: 1, fallback_credit: { redeemed: true } },
      content: [
        {
          type: "fallback",
          from: { model: "claude-opus-4" },
          to: { model: "claude-sonnet-4" },
          trigger: { type: "refusal", category: "cyber" },
        },
      ],
    });
    expect(anthropicFallbackDetails(withCredit)).toEqual({
      from: "claude-opus-4",
      to: "claude-sonnet-4",
      trigger: '{"type":"refusal","category":"cyber"}',
      fallbackCredit: '{"redeemed":true}',
    });

    const withoutCredit: Anthropic.Beta.BetaMessage = betaMessage({
      content: [
        {
          type: "fallback",
          from: { model: "claude-opus-4" },
          to: { model: "claude-sonnet-4" },
          trigger: null,
        },
      ],
    });
    expect(anthropicFallbackDetails(withoutCredit)).toEqual({
      from: "claude-opus-4",
      to: "claude-sonnet-4",
      trigger: null,
      fallbackCredit: null,
    });
  });

  test("anthropicStopDetailsJson 剥离 fallback_credit_token 与 resumption.token，覆盖全部 BetaStopDetails 变体且不修改原对象", () => {
    expect(anthropicStopDetailsJson(betaMessage())).toBeUndefined();
    expect(anthropicStopDetailsJson(betaMessage({ stop_details: null }))).toBeUndefined();

    const refusalWithBothTokens: Anthropic.Beta.BetaRefusalStopDetails = {
      type: "refusal",
      category: "bio",
      explanation: "refused",
      fallback_credit_token: "secret-credit-token-must-not-leak",
      fallback_has_prefill_claim: false,
      recommended_model: "claude-sonnet-4-5",
      resumption: {
        type: "available_on_other_model",
        token: "secret-other-model-resumption-token",
      },
    };
    const refusalSnapshot = structuredClone(refusalWithBothTokens);
    const refusalJson: string | undefined = anthropicStopDetailsJson(betaMessage({ stop_details: refusalWithBothTokens }));
    expect(refusalJson).toBe(JSON.stringify({
      type: "refusal",
      category: "bio",
      explanation: "refused",
      fallback_has_prefill_claim: false,
      recommended_model: "claude-sonnet-4-5",
      resumption: { type: "available_on_other_model" },
    }));
    expect(refusalJson).not.toContain("secret-credit-token-must-not-leak");
    expect(refusalJson).not.toContain("secret-other-model-resumption-token");
    expect(refusalWithBothTokens).toEqual(refusalSnapshot);

    const refusalWithNullResumption: Anthropic.Beta.BetaRefusalStopDetails = {
      type: "refusal",
      category: "cyber",
      explanation: null,
      fallback_credit_token: "secret-credit-only",
      fallback_has_prefill_claim: true,
      recommended_model: null,
      resumption: null,
    };
    const refusalNullSnapshot = structuredClone(refusalWithNullResumption);
    expect(anthropicStopDetailsJson(betaMessage({ stop_details: refusalWithNullResumption }))).toBe(JSON.stringify({
      type: "refusal",
      category: "cyber",
      explanation: null,
      fallback_has_prefill_claim: true,
      recommended_model: null,
      resumption: null,
    }));
    expect(refusalWithNullResumption).toEqual(refusalNullSnapshot);

    expect(anthropicStopDetailsJson(betaMessage({
      stop_details: { type: "refusal", category: "cyber" },
    }))).toBe('{"type":"refusal","category":"cyber"}');

    const resumptionVariants: readonly (
      | Anthropic.Beta.BetaPauseStopDetails
      | Anthropic.Beta.BetaMaxTokensStopDetails
      | Anthropic.Beta.BetaServerTimeoutStopDetails
    )[] = [
      { type: "pause_turn", resumption: { type: "available", token: "secret-pause-token" } },
      { type: "max_tokens", resumption: { type: "available", token: "secret-max-tokens-token" } },
      { type: "server_timeout", resumption: { type: "available", token: "secret-timeout-token" } },
    ];
    for (const details of resumptionVariants) {
      const snapshot = structuredClone(details);
      const serialized: string | undefined = anthropicStopDetailsJson(betaMessage({ stop_details: details }));
      expect(serialized).toBe(JSON.stringify({
        type: details.type,
        resumption: { type: "available" },
      }));
      expect(serialized).not.toContain("secret-");
      expect(details).toEqual(snapshot);
    }

    const unavailableResumptionVariants: readonly (
      | Anthropic.Beta.BetaPauseStopDetails
      | Anthropic.Beta.BetaMaxTokensStopDetails
      | Anthropic.Beta.BetaServerTimeoutStopDetails
    )[] = [
      { type: "pause_turn", resumption: { type: "unavailable" } },
      { type: "max_tokens", resumption: { type: "unavailable" } },
      { type: "server_timeout", resumption: { type: "unavailable" } },
    ];
    for (const details of unavailableResumptionVariants) {
      expect(anthropicStopDetailsJson(betaMessage({ stop_details: details }))).toBe(JSON.stringify(details));
    }

    const refusalUnavailable: Anthropic.Beta.BetaRefusalStopDetails = {
      type: "refusal",
      category: "frontier_llm",
      explanation: null,
      fallback_credit_token: null,
      fallback_has_prefill_claim: null,
      recommended_model: null,
      resumption: { type: "unavailable" },
    };
    expect(anthropicStopDetailsJson(betaMessage({ stop_details: refusalUnavailable }))).toBe(JSON.stringify({
      type: "refusal",
      category: "frontier_llm",
      explanation: null,
      fallback_has_prefill_claim: null,
      recommended_model: null,
      resumption: { type: "unavailable" },
    }));

    const resumptionWithExtraFields = {
      type: "server_timeout",
      resumption: { type: "available", token: "secret-extra-token", reason: "deadline" },
    };
    const extraSnapshot = structuredClone(resumptionWithExtraFields);
    expect(anthropicStopDetailsJson(betaMessage({ stop_details: resumptionWithExtraFields }))).toBe(
      '{"type":"server_timeout","resumption":{"type":"available","reason":"deadline"}}'
    );
    expect(resumptionWithExtraFields).toEqual(extraSnapshot);

    const simpleVariants: readonly Anthropic.Beta.BetaStopDetails[] = [
      { type: "end_turn" },
      { type: "tool_use" },
      { type: "stop_sequence" },
      { type: "compaction" },
      { type: "model_context_window_exceeded" },
      { type: "schema_enforcement_failed" },
    ];
    for (const details of simpleVariants) {
      expect(anthropicStopDetailsJson(betaMessage({ stop_details: details }))).toBe(JSON.stringify(details));
    }
  });
});
