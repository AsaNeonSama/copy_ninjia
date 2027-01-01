/**
 * Anthropic Messages（beta 端点）的广告检测传输层（官方 @anthropic-ai/sdk）。
 * 提示词拼装与 JSON 收窄由 workers/antiRaid/adDetect/classifier.ts 负责。
 *
 * 系统提示词分段携带判定规则与部署示例（params.instructions，配置缓存断点）及系统事实（params.fact）；
 * 输出经 `output_config.format`（json_schema）约束为 AD_DETECT_JSON_SCHEMA（存在贴纸/自定义表情包候选时切换为 AD_DETECT_PACK_JSON_SCHEMA）。客户端构造、拒答回退、
 * 用量上报与回退诊断复用 aiProviders/anthropic/sdkClient.ts，单例持有于 cache/workers/antiRaid/anthropic.ts。
 */

import Anthropic, { BetaFallbackState } from "@anthropic-ai/sdk";
import { adDetectStopping } from "../../../../cache/workers/antiRaid/adDetect";
import { adDetectAnthropicClientHolder } from "../../../../cache/workers/antiRaid/anthropic";
import { logger } from "../../../../infra/logger";
import { reportAnthropicUsage } from "../../../../infra/aiCacheUsage";
import { anthropicStopDetailsJson, messageText } from "../../../../aiProviders/anthropic/response";
import {
  anthropicServedModel,
  createAnthropicClient,
  logAnthropicFallback,
  pinnedFallbackIndex,
} from "../../../../aiProviders/anthropic/sdkClient";
import { isExplicitUnsupportedMediaError, numericErrorStatus } from "../../../../aiProviders/mediaSupportError";
import { getAdDetectAgentConfig } from "../../../../config/agent";
import {
  AD_DETECT_ANTHROPIC_REQUEST_MAX_RETRIES,
  AD_DETECT_ANTHROPIC_REQUEST_TIMEOUT_MS,
} from "../../../../consts/antiRaid/adDetect/limits";
import {
  AD_DETECT_JSON_SCHEMA,
  AD_DETECT_PACK_JSON_SCHEMA,
  formatAdDetectAttachmentLabel,
} from "../../../../consts/antiRaid/adDetect/prompts";
import { errorMessage } from "../../../../libs/errorMessage";
import { requestAdDetectJsonWithRetry } from "./emptyBodyRetry";
import type { AnthropicClient } from "../../../../types/aiChat/anthropic";
import type { AdDetectAgentConfig } from "../../../../types/config";
import type {
  AdDetectJsonRequestParams,
  AdDetectMediaAttachment,
  AdDetectProviderResult,
} from "../../../../types/antiRaid/adDetect";

/**
 * 取得线程内唯一 Anthropic 广告检测客户端（构造见 createAnthropicClient）。
 * @returns Anthropic 广告检测客户端包装实例。
 */
function getAdDetectAnthropicClient(): AnthropicClient {
  const config: AdDetectAgentConfig = getAdDetectAgentConfig();
  if (config.provider !== "anthropic") {
    throw new Error('Agent capability "ad_detect" is not configured for the Anthropic provider.');
  }
  adDetectAnthropicClientHolder.current ??= createAnthropicClient(config, {
    timeoutMs: AD_DETECT_ANTHROPIC_REQUEST_TIMEOUT_MS,
    maxRetries: AD_DETECT_ANTHROPIC_REQUEST_MAX_RETRIES,
  });
  return adDetectAnthropicClientHolder.current;
}

/** 一次尝试的结果；null 表示请求失败且已经记日志。 */
interface AnthropicAdDetectAttempt {
  /** 模型正文；空串表示这一轮什么都没产出。 */
  readonly body: string;
  /** 拒答收尾（配置了 fallback_model 时回退模型也拒答）。 */
  readonly refused: boolean;
  /** 输出上限截断、上下文超长、服务端超时或 Schema 约束失败收尾，正文不可用。 */
  readonly unusable: boolean;
  /** 实际服务本次响应的模型 ID。 */
  readonly model: string;
  /** 响应结束原因（`stop_reason`）；缺失时为 null。 */
  readonly stopReason: string | null;
  /** `stop_details` 剥离敏感令牌后的诊断串（见 aiProviders/anthropic/response.ts 的 anthropicStopDetailsJson）；没有详情时为 null。 */
  readonly stopDetails: string | null;
}

/**
 * 组装 Anthropic user 消息 content：无附件时保持纯字符串，有附件时使用图文内容块数组。
 * @param userContent 待判定消息串文本。
 * @param attachments 可选的视觉附件列表。
 * @returns 纯字符串或 Anthropic 内容块数组。
 */
function buildAnthropicUserContent(
  userContent: string,
  attachments: readonly AdDetectMediaAttachment[] | undefined
): string | Anthropic.Beta.Messages.BetaContentBlockParam[] {
  if (attachments === undefined || attachments.length === 0) return userContent;
  const blocks: Anthropic.Beta.Messages.BetaContentBlockParam[] = [
    { type: "text", text: userContent },
  ];
  for (let index: number = 0; index < attachments.length; index++) {
    const attachment: AdDetectMediaAttachment = attachments[index]!;
    blocks.push({ type: "text", text: formatAdDetectAttachmentLabel(index + 1, attachment) });
    blocks.push({
      type: "image",
      source: {
        type: "base64",
        media_type: attachment.image.mime,
        data: attachment.image.bytes.toBase64(),
      },
    });
  }
  return blocks;
}

/**
 * 发一次请求并收窄结果；带图请求遇明确模态不支持错误时返回 `"visionUnsupported"`，其余异常就地归一成 null。
 * 本次请求改道到回退模型时按 logAnthropicFallback 记一条 warn。
 * @param params 结构化广告判定请求参数。
 * @returns 单次尝试结果、`"visionUnsupported"` 标记或表示请求异常的 null。
 */
async function attemptAnthropicAdDetectJson({
  model,
  instructions,
  fact,
  userContent,
  maxOutputTokens,
  errorLabel,
  attachments,
  stickerPackCandidates,
  emojiPackCandidates,
}: AdDetectJsonRequestParams): Promise<AnthropicAdDetectAttempt | "visionUnsupported" | null> {
  const hasAttachments: boolean = attachments !== undefined && attachments.length > 0;
  const hasPackCandidates: boolean =
    (stickerPackCandidates?.length ?? 0) > 0 || (emojiPackCandidates?.length ?? 0) > 0;
  const fallbackState: BetaFallbackState = new BetaFallbackState();
  const indexBefore: number = pinnedFallbackIndex(fallbackState);
  let client: AnthropicClient | undefined;
  try {
    client = getAdDetectAnthropicClient();
    const message: Anthropic.Beta.BetaMessage = await client.sdk.beta.messages.create({
      model,
      max_tokens: maxOutputTokens,
      system: [
        { type: "text", text: instructions, cache_control: { type: "ephemeral" } },
        { type: "text", text: fact },
      ],
      messages: [{ role: "user", content: buildAnthropicUserContent(userContent, attachments) }],
      output_config: {
        format: {
          type: "json_schema",
          schema: hasPackCandidates ? AD_DETECT_PACK_JSON_SCHEMA : AD_DETECT_JSON_SCHEMA,
        },
      },
    }, { fallbackState });
    reportAnthropicUsage({ capability: "ad_detect", model: anthropicServedModel(client, model, fallbackState), usage: message.usage });
    logAnthropicFallback({ errorLabel, client, requestedModel: model, indexBefore, fallbackState, message });
    return {
      body: messageText(message),
      refused: message.stop_reason === "refusal",
      unusable:
        message.stop_reason === "max_tokens" ||
        message.stop_reason === "model_context_window_exceeded" ||
        message.stop_reason === "server_timeout" ||
        message.stop_reason === "schema_enforcement_failed",
      model: message.model,
      stopReason: message.stop_reason ?? null,
      stopDetails: anthropicStopDetailsJson(message) ?? null,
    };
  } catch (error: unknown) {
    if (client !== undefined) {
      logAnthropicFallback({ errorLabel, client, requestedModel: model, indexBefore, fallbackState, message: undefined });
    }
    if (
      hasAttachments &&
      isExplicitUnsupportedMediaError(numericErrorStatus(error), errorMessage(error))
    ) {
      return "visionUnsupported";
    }
    if (error instanceof Anthropic.APIError) {
      logger.error(
        "Ad detection API request failed.",
        { errorLabel, errorMessage: error.message }
      );
    } else {
      logger.error("Ad detection request failed:", { errorLabel }, error);
    }
    return null;
  }
}

/**
 * 发一次要求 JSON 输出的 Messages 请求。拒答立即放弃，不重采样；成功响应正文为空或以不可用原因
 * （`max_tokens`、`model_context_window_exceeded`、`server_timeout`、`schema_enforcement_failed`）收尾时
 * 按 AD_DETECT_EMPTY_BODY_MAX_ATTEMPTS 有界重采样；请求异常已经由 SDK 重试过，不在业务层叠加。
 * @param params 结构化广告判定请求参数。
 * @returns 传输层统一结果（成功正文、明确不支持视觉输入或失败）。
 */
export function requestAnthropicAdDetectJson(
  params: AdDetectJsonRequestParams
): Promise<AdDetectProviderResult> {
  return requestAdDetectJsonWithRetry<AnthropicAdDetectAttempt>({
    attemptRequest: (): Promise<AnthropicAdDetectAttempt | "visionUnsupported" | null> =>
      attemptAnthropicAdDetectJson(params),
    extractUsableBody: (result: AnthropicAdDetectAttempt): string | null =>
      !result.refused && !result.unusable && result.body.trim().length > 0 ? result.body : null,
    canRetry: (result: AnthropicAdDetectAttempt): boolean => !result.refused,
    shouldContinue: (): boolean => !adDetectStopping.current,
    logExhausted: (result: AnthropicAdDetectAttempt, attempts: number): void => {
      logger.error(
        "Ad detection request produced no usable body.",
        {
          errorLabel: params.errorLabel,
          attempts,
          model: result.model,
          stopReason: result.stopReason,
          stopDetails: result.stopDetails,
          hasPartialText: result.body.length > 0,
          maxTokens: params.maxOutputTokens,
        }
      );
    },
  });
}
