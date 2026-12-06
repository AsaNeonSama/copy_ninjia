/**
 * OpenAI Decisions API（`client.decisions.create`，如 `gpt-6-luna`）的广告检测传输实现。
 * 将判定规则与部署示例置于 `input` 首条 `developer` 消息并设置显式 `prompt_cache_breakpoint` 与
 * `prompt_cache_options`（`mode: "explicit"`、`ttl: AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_TTL`）及按规则摘要生成的
 * `prompt_cache_key`，避免对每次变化的用户消息与图片产生缓存写费用；
 * 单次请求同时评估整体广告概率（`predicate`）、广告类别（`choice`）与各候选贴纸/表情包的独立归因概率（`predicate`）。
 */

import OpenAI from "openai";
import { numericErrorStatus } from "../../../../aiProviders/mediaSupportError";
import { createOpenAiClient } from "../../../../aiProviders/openai/sdkClient";
import { adDetectOpenAiDecisionClientHolder } from "../../../../cache/workers/antiRaid/openai";
import { getAdDetectAgentConfig } from "../../../../config/agent";
import { OPENAI_API_BASE_URL } from "../../../../consts/aiChat/openai";
import {
  AD_DETECT_DECISION_AD_THRESHOLD,
  AD_DETECT_DECISION_PACK_THRESHOLD,
  AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_KEY_PREFIX,
  AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_TTL,
  AD_DETECT_OPENAI_DECISIONS_PATH_PATTERN,
  AD_DETECT_OPENAI_REQUEST_MAX_RETRIES,
  AD_DETECT_OPENAI_REQUEST_TIMEOUT_MS,
} from "../../../../consts/antiRaid/adDetect/limits";
import {
  AD_DETECT_DECISION_CATEGORY_INSTRUCTIONS,
  AD_DETECT_EMPTY_TEXT_MEDIA_PLACEHOLDER,
  AD_DETECT_OPENAI_DECISION_AD_INSTRUCTIONS,
  AD_DETECT_OPENAI_DECISION_CATEGORY_CHOICES,
  formatAdDetectAttachmentLabel,
  openAiDecisionEmojiPackInstructions,
  openAiDecisionStickerPackInstructions,
} from "../../../../consts/antiRaid/adDetect/prompts";
import { reportOpenAiDecisionUsage } from "../../../../infra/aiCacheUsage";
import { logger } from "../../../../infra/logger";
import { errorMessage } from "../../../../libs/errorMessage";
import { isPlainRecord } from "../../../../libs/record";
import type {
  AdDetectDecisionParams,
  AdDetectMediaAttachment,
  AdVerdict,
} from "../../../../types/antiRaid/adDetect";
import type { AdDetectAgentConfig } from "../../../../types/config";
import {
  formatDecisionReason,
  parseAdDetectPackNameList,
  validDecisionProbability,
} from "./decisionShared";

/** 单条 OpenAI Decisions API 返回的问题回答联合类型。 */
type OpenAiDecisionAnswer = OpenAI.Decisions.Decision["answers"][number];

/** 组装 OpenAI Decisions API `input` 消息列表的入参。 */
interface BuildOpenAiDecisionInputOptions {
  /** 判定规则与部署示例文本（放入 `developer` 消息并附加显式缓存断点）。 */
  readonly instructions: string;
  /** 本次的入群验证系统事实行。 */
  readonly fact: string;
  /** 待判定消息串正文（可为空串，表示纯视觉消息）。 */
  readonly userContent: string;
  /** 可选的多模态视觉附件列表。 */
  readonly attachments: readonly AdDetectMediaAttachment[] | undefined;
}

/**
 * 规范化 OpenAI Decisions API 的 `baseURL`：
 * 缺省时取 `OPENAI_API_BASE_URL`；若用户填写了以 `/decisions` 结尾的完整端点，剥离尾部 `/decisions`
 * 以避免 SDK 拼接 `/decisions` 时出现重复路径段。
 * @param baseUrl 配置项 `agent.ad_detect.base_url`。
 * @returns 传给 `OpenAI` 客户端的 `baseURL`。
 */
export function resolveOpenAiDecisionBaseUrl(baseUrl: string | undefined): string {
  if (baseUrl === undefined) return OPENAI_API_BASE_URL;
  const trimmed: string = baseUrl.trim().replace(/\/+$/u, "");
  const match: RegExpExecArray | null = AD_DETECT_OPENAI_DECISIONS_PATH_PATTERN.exec(trimmed);
  return match !== null ? match[1]! : trimmed;
}

/**
 * 为给定的静态规则与示例前缀生成稳定的 `prompt_cache_key`（固定 61 字符，满足协议 64 字符上限）。
 * @param instructions 放入 `developer` 消息的静态广告判定规则与示例文本。
 * @returns 带固定命名空间前缀的 `prompt_cache_key`。
 */
export function openAiDecisionPromptCacheKey(instructions: string): string {
  const digest: string = new Bun.CryptoHasher("sha256")
    .update(instructions)
    .digest("base64url");
  return `${AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_KEY_PREFIX}:${digest}`;
}

/**
 * 按当前 `(apiKey, baseURL)` 获取或重建 OpenAI Decisions 客户端实例（构造见 createOpenAiClient）。
 * @returns 配置完成的 `OpenAI` 客户端。
 */
function getAdDetectOpenAiDecisionClient(): OpenAI {
  const config: AdDetectAgentConfig = getAdDetectAgentConfig();
  if (config.provider !== "openai") {
    throw new Error('Agent capability "ad_detect" is not configured for the OpenAI provider.');
  }
  const baseURL: string = resolveOpenAiDecisionBaseUrl(config.baseUrl);
  const key: string = `${config.apiKey}\0${baseURL}`;
  if (adDetectOpenAiDecisionClientHolder.current?.key === key) {
    return adDetectOpenAiDecisionClientHolder.current.client;
  }
  const client: OpenAI = createOpenAiClient({
    apiKey: config.apiKey,
    baseUrl: baseURL,
    timeoutMs: AD_DETECT_OPENAI_REQUEST_TIMEOUT_MS,
    maxRetries: AD_DETECT_OPENAI_REQUEST_MAX_RETRIES,
  });
  adDetectOpenAiDecisionClientHolder.current = { key, client };
  return client;
}

/**
 * 组装 OpenAI Decisions API 的 `input` 消息数组：
 * 首条为携带显式 `prompt_cache_breakpoint` 的 `developer` 规则消息，次条为包含入群事实、待判定正文与多模态图片的 `user` 消息。
 * @param options 规则文本、入群事实、待判定正文与可选视觉附件。
 * @returns 顺序固定的 `DecisionInputMessage` 数组。
 */
function buildOpenAiDecisionInput({
  instructions,
  fact,
  userContent,
  attachments,
}: BuildOpenAiDecisionInputOptions): OpenAI.Decisions.DecisionInputMessage[] {
  const bodyText: string = userContent.trim().length > 0
    ? userContent
    : AD_DETECT_EMPTY_TEXT_MEDIA_PLACEHOLDER;
  const userContentParts: OpenAI.Decisions.DecisionInputPart[] = [
    { type: "input_text", text: `${fact}\n${bodyText}` },
  ];
  if (attachments !== undefined && attachments.length > 0) {
    for (let index: number = 0; index < attachments.length; index++) {
      const attachment: AdDetectMediaAttachment = attachments[index]!;
      userContentParts.push({
        type: "input_text",
        text: formatAdDetectAttachmentLabel(index + 1, attachment),
      });
      userContentParts.push({
        type: "input_image",
        image_url: `data:${attachment.image.mime};base64,${attachment.image.bytes.toBase64()}`,
      });
    }
  }
  return [
    {
      role: "developer",
      content: [
        {
          type: "input_text",
          text: instructions,
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ],
    },
    {
      role: "user",
      content: userContentParts,
    },
  ];
}

/**
 * 组装单次 OpenAI Decisions 请求的多问题数组：整体广告概率、分类理由及各候选贴纸/表情包独立归因概率。
 * @param stickerPacks 去重后的候选贴纸包列表。
 * @param emojiPacks 去重后的候选自定义表情包列表。
 * @returns 传给 `decisions.create` 的 `questions` 数组。
 */
function buildOpenAiDecisionQuestions(
  stickerPacks: readonly string[],
  emojiPacks: readonly string[]
): OpenAI.Decisions.DecisionCreateParams["questions"] {
  const questions: OpenAI.Decisions.DecisionCreateParams["questions"] = [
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
  ];
  for (let index: number = 0; index < stickerPacks.length; index++) {
    questions.push({
      type: "predicate",
      name: `sticker_pack_${index}`,
      instructions: openAiDecisionStickerPackInstructions(stickerPacks[index]!),
    });
  }
  for (let index: number = 0; index < emojiPacks.length; index++) {
    questions.push({
      type: "predicate",
      name: `emoji_pack_${index}`,
      instructions: openAiDecisionEmojiPackInstructions(emojiPacks[index]!),
    });
  }
  return questions;
}

/**
 * 校验并按问题 `name` 索引 OpenAI Decisions 响应的 `answers` 数组；
 * 非数组、存在非法/未命名条目或出现重复问题名时按畸形响应返回 null。
 * @param answers 响应的 `answers` 字段原始值。
 * @returns 按 `name` 索引的回答只读映射表；结构异常时返回 null。
 */
function indexOpenAiDecisionAnswers(
  answers: unknown
): ReadonlyMap<string, OpenAiDecisionAnswer> | null {
  if (!Array.isArray(answers)) return null;
  const indexed: Map<string, OpenAiDecisionAnswer> = new Map<string, OpenAiDecisionAnswer>();
  for (const item of answers) {
    if (!isPlainRecord(item)) return null;
    const name: unknown = item.name;
    if (typeof name !== "string" || name.length === 0 || indexed.has(name)) {
      return null;
    }
    indexed.set(name, item as unknown as OpenAiDecisionAnswer);
  }
  return indexed;
}

/**
 * 提取合法的 OpenAI `predicate` 概率值（落在 `[0, 1]` 闭区间内的有限数字）。
 * @param answer 响应中对应问题的回答。
 * @returns 校验通过的 `probability` 数值；类型不符、拒答或数值越界时返回 null。
 */
function validOpenAiPredicateProbability(answer: OpenAiDecisionAnswer | undefined): number | null {
  if (answer?.type !== "predicate") return null;
  return validDecisionProbability(answer.probability);
}

/**
 * 从响应回答索引中挑出概率达到 `AD_DETECT_DECISION_PACK_THRESHOLD` 的候选包列表。
 * @param answersByName 按问题名索引的回答映射表。
 * @param prefix 问题键前缀（`sticker_pack_` 或 `emoji_pack_`）。
 * @param candidates 与问题下标一一对应的候选包名列表。
 * @returns 达标包名列表；无达标包时返回 undefined。
 */
function matchedOpenAiDecisionPacks(
  answersByName: ReadonlyMap<string, OpenAiDecisionAnswer>,
  prefix: "sticker_pack_" | "emoji_pack_",
  candidates: readonly string[]
): readonly string[] | undefined {
  if (candidates.length === 0) return undefined;
  const matched: string[] = [];
  for (let index: number = 0; index < candidates.length; index++) {
    const score: number | null = validOpenAiPredicateProbability(
      answersByName.get(`${prefix}${index}`)
    );
    if (score !== null && score >= AD_DETECT_DECISION_PACK_THRESHOLD) {
      matched.push(candidates[index]!);
    }
  }
  return matched.length > 0 ? matched : undefined;
}

/**
 * 调用 OpenAI Decisions API 对消息束与附带视觉素材执行单次多问题广告判定。
 * 遇主问题拒答、响应畸形或网络/API 错误时一律按 fail-closed 返回 null。
 * @param params Decisions API 判定请求参数。
 * @returns 广告判定结果（含可选贴纸/表情包归因）；失败或响应不可信时返回 null。
 */
export async function classifyWithOpenAiDecision({
  model,
  instructions,
  fact,
  userContent,
  attachments,
  stickerPackCandidates,
  emojiPackCandidates,
  errorLabel,
}: AdDetectDecisionParams): Promise<AdVerdict | null> {
  const stickerPacks: readonly string[] = parseAdDetectPackNameList(stickerPackCandidates) ?? [];
  const emojiPacks: readonly string[] = parseAdDetectPackNameList(emojiPackCandidates) ?? [];
  const input: OpenAI.Decisions.DecisionInputMessage[] = buildOpenAiDecisionInput({
    instructions,
    fact,
    userContent,
    attachments,
  });
  const questions: OpenAI.Decisions.DecisionCreateParams["questions"] =
    buildOpenAiDecisionQuestions(stickerPacks, emojiPacks);

  let response: OpenAI.Decisions.Decision;
  try {
    response = await getAdDetectOpenAiDecisionClient().decisions.create({
      model,
      input,
      questions,
      prompt_cache_key: openAiDecisionPromptCacheKey(instructions),
      prompt_cache_options: {
        mode: "explicit",
        ttl: AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_TTL,
      },
    });
  } catch (error: unknown) {
    const status: number | undefined = numericErrorStatus(error);
    if (status !== undefined) {
      logger.error(
        "Ad detection decision API request failed.",
        { errorLabel, status, errorMessage: errorMessage(error) }
      );
    } else if (error instanceof OpenAI.APIError) {
      logger.error(
        "Ad detection decision API request failed.",
        { errorLabel, errorMessage: error.message }
      );
    } else {
      logger.error("Ad detection decision request failed:", { errorLabel }, error);
    }
    return null;
  }

  if (!isPlainRecord(response)) {
    logger.error("Ad detection decision response had malformed answers.", { errorLabel });
    return null;
  }

  const answersByName: ReadonlyMap<string, OpenAiDecisionAnswer> | null =
    indexOpenAiDecisionAnswers(response.answers);
  const adAnswer: OpenAiDecisionAnswer | undefined = answersByName?.get("ad");
  if (adAnswer?.type === "refusal") {
    if (response.usage !== undefined) {
      reportOpenAiDecisionUsage({ capability: "ad_detect", model, usage: response.usage });
    }
    logger.warn("Ad detection decision question was refused.", {
      errorLabel,
      question: "ad",
    });
    return null;
  }

  reportOpenAiDecisionUsage({ capability: "ad_detect", model, usage: response.usage });

  if (answersByName === null) {
    logger.error("Ad detection decision response had malformed answers.", { errorLabel });
    return null;
  }

  const adProbability: number | null = validOpenAiPredicateProbability(adAnswer);
  if (adProbability === null) {
    logger.error("Ad detection decision response had an invalid ad answer.", { errorLabel });
    return null;
  }

  const isAd: boolean = adProbability >= AD_DETECT_DECISION_AD_THRESHOLD;
  const categoryAnswer: OpenAiDecisionAnswer | undefined = answersByName.get("category");
  const rawCategory: string | undefined =
    categoryAnswer?.type === "choice" && typeof categoryAnswer.choice === "string"
      ? categoryAnswer.choice
      : undefined;
  const reason: string = formatDecisionReason(adProbability, rawCategory, isAd);

  if (!isAd) {
    return { isAd: false, reason };
  }

  const adStickerPacks: readonly string[] | undefined = matchedOpenAiDecisionPacks(
    answersByName,
    "sticker_pack_",
    stickerPacks
  );
  const adEmojiPacks: readonly string[] | undefined = matchedOpenAiDecisionPacks(
    answersByName,
    "emoji_pack_",
    emojiPacks
  );
  return {
    isAd: true,
    reason,
    ...(adStickerPacks !== undefined ? { adStickerPacks } : {}),
    ...(adEmojiPacks !== undefined ? { adEmojiPacks } : {}),
  };
}
