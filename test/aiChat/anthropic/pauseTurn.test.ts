/**
 * `packages/workers/aiChat/anthropic/pauseTurn.ts` 单元测试：
 * 覆盖首轮直接收口、多轮 `PAUSE_TURN_CONTINUE` 续写前缀与联网检索次数累计、
 * 首轮/续写轮请求失败回调以及达到 `ANTHROPIC_PAUSE_TURN_MAX_CONTINUATIONS` 超限收口。
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { ANTHROPIC_PAUSE_TURN_MAX_CONTINUATIONS } from "../../../packages/consts/aiChat/anthropic";
import type {
  AnthropicRequestFailure,
  AnthropicRequestResult,
} from "../../../packages/types/aiChat/anthropic";
import type { AnthropicRequestOptions } from "../../../packages/workers/aiChat/anthropic/client";
import type { AnthropicPauseTurnStep } from "../../../packages/workers/aiChat/anthropic/pauseTurn";

const realAnthropicClient = { ...(await import("../../../packages/workers/aiChat/anthropic/client")) };
const queuedResults: AnthropicRequestResult[] = [];
const requestAnthropicMessageMock = mock(async (options: AnthropicRequestOptions): Promise<AnthropicRequestResult> => {
  options.buildBody();
  return queuedResults.shift() ?? { ok: false, failureKind: "request" };
});

mock.module("../../../packages/workers/aiChat/anthropic/client", () => ({
  ...realAnthropicClient,
  requestAnthropicMessage: requestAnthropicMessageMock,
}));

const pauseTurn = await import("../../../packages/workers/aiChat/anthropic/pauseTurn");

function betaMessage(
  content: Anthropic.Beta.BetaContentBlockParam[],
  webSearchRequests?: number
): Anthropic.Beta.BetaMessage {
  return {
    id: "msg_pause",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-5",
    content,
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      ...(webSearchRequests === undefined ? {} : { server_tool_use: { web_search_requests: webSearchRequests } }),
    },
  } as unknown as Anthropic.Beta.BetaMessage;
}

beforeEach((): void => {
  queuedResults.length = 0;
  requestAnthropicMessageMock.mockReset();
  requestAnthropicMessageMock.mockImplementation(async (options: AnthropicRequestOptions): Promise<AnthropicRequestResult> => {
    options.buildBody();
    return queuedResults.shift() ?? { ok: false, failureKind: "request" };
  });
});

describe("workers/aiChat/anthropic/pauseTurn", () => {
  test("首轮未请求续写时直接返回判定结果，buildBody 收到 null 前缀", async () => {
    const prefixes: (Anthropic.Beta.BetaContentBlockParam[] | null)[] = [];
    queuedResults.push({
      ok: true,
      message: betaMessage([{ type: "text", text: "done" }], 2),
    });

    const outcome: string = await pauseTurn.requestAnthropicWithPauseTurn<string>({
      capability: "text",
      errorLabel: "pause-test",
      buildBody: (prefix) => {
        prefixes.push(prefix);
        return { model: "claude-sonnet-4-5", max_tokens: 128, messages: [] };
      },
      onFailure: (): string => "failed",
      handleMessage: (step: AnthropicPauseTurnStep): string => `ok:${step.webSearchCalls}:${step.blocks.length}`,
      onPauseLimitExceeded: (): string => "exceeded",
    });

    expect(outcome).toBe("ok:2:1");
    expect(prefixes).toEqual([null]);
    expect(requestAnthropicMessageMock).toHaveBeenCalledTimes(1);
  });

  test("多轮 PAUSE_TURN_CONTINUE 按序累积 blocks 前缀并累加联网检索次数", async () => {
    const seenPrefixes: (Anthropic.Beta.BetaContentBlockParam[] | null)[] = [];
    const blockA: Anthropic.Beta.BetaContentBlockParam = { type: "text", text: "part-1" };
    const blockB: Anthropic.Beta.BetaContentBlockParam = { type: "text", text: "part-2" };
    const blockC: Anthropic.Beta.BetaContentBlockParam = { type: "text", text: "part-3" };

    queuedResults.push(
      { ok: true, message: betaMessage([blockA], 1) },
      { ok: true, message: betaMessage([blockB], 2) },
      { ok: true, message: betaMessage([blockC], 1) }
    );

    let stepIndex: number = 0;
    const outcome = await pauseTurn.requestAnthropicWithPauseTurn<{ readonly searches: number; readonly count: number }>({
      capability: "web_search",
      errorLabel: "pause-chain",
      buildBody: (prefix) => {
        seenPrefixes.push(prefix);
        return { model: "claude-sonnet-4-5", max_tokens: 128, messages: [] };
      },
      onFailure: () => ({ searches: -1, count: -1 }),
      handleMessage: (step: AnthropicPauseTurnStep) => {
        stepIndex += 1;
        if (stepIndex < 3) return pauseTurn.PAUSE_TURN_CONTINUE;
        return { searches: step.webSearchCalls, count: step.blocks.length };
      },
      onPauseLimitExceeded: () => ({ searches: -2, count: -2 }),
    });

    expect(outcome).toEqual({ searches: 4, count: 3 });
    expect(seenPrefixes).toEqual([null, [blockA], [blockA, blockB]]);
  });

  test("续写中途失败时把包含本步 message 检索次数在内的累计值交给 onFailure", async () => {
    const failureWithMessage: AnthropicRequestFailure = {
      ok: false,
      failureKind: "response",
      stopReason: "max_tokens",
      stopDetails: undefined,
      message: betaMessage([{ type: "text", text: "truncated" }], 2),
    };
    queuedResults.push(
      { ok: true, message: betaMessage([{ type: "text", text: "p1" }], 1) },
      failureWithMessage
    );

    const outcome = await pauseTurn.requestAnthropicWithPauseTurn<{
      readonly kind: string;
      readonly searches: number;
    }>({
      capability: "summary",
      errorLabel: "pause-fail",
      buildBody: () => ({ model: "claude-sonnet-4-5", max_tokens: 128, messages: [] }),
      onFailure: (failure: AnthropicRequestFailure, webSearchCalls: number) => ({
        kind: failure.failureKind,
        searches: webSearchCalls,
      }),
      handleMessage: () => pauseTurn.PAUSE_TURN_CONTINUE,
      onPauseLimitExceeded: () => ({ kind: "limit", searches: -1 }),
    });

    expect(outcome).toEqual({ kind: "response", searches: 3 });
  });

  test("续写次数达到 ANTHROPIC_PAUSE_TURN_MAX_CONTINUATIONS 上限时交由 onPauseLimitExceeded 收口", async () => {
    requestAnthropicMessageMock.mockImplementation(async (options: AnthropicRequestOptions): Promise<AnthropicRequestResult> => {
      options.buildBody();
      return {
        ok: true,
        message: betaMessage([{ type: "text", text: "still-paused" }], 1),
      };
    });

    const outcome: number = await pauseTurn.requestAnthropicWithPauseTurn<number>({
      capability: "text",
      errorLabel: "pause-limit",
      buildBody: () => ({ model: "claude-sonnet-4-5", max_tokens: 128, messages: [] }),
      onFailure: (): number => -1,
      handleMessage: () => pauseTurn.PAUSE_TURN_CONTINUE,
      onPauseLimitExceeded: (webSearchCalls: number): number => webSearchCalls,
    });

    expect(requestAnthropicMessageMock).toHaveBeenCalledTimes(ANTHROPIC_PAUSE_TURN_MAX_CONTINUATIONS + 1);
    expect(outcome).toBe(ANTHROPIC_PAUSE_TURN_MAX_CONTINUATIONS + 1);
  });
});
