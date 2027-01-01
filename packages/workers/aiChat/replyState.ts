/** AI 回复限频与队列溢出提示的冷却控制、发送及滚动记忆自录。 */
import { aiChatAtmosphere } from "./atmosphere";
import type { TelegramWorkerTemporaryMessageResult } from "../../types/telegramWorker";
import { sendTemporaryMessageFromMain } from "../../infra/telegram/workerClient";
import { logger } from "../../infra/logger";
import { RATE_LIMIT_NOTICE_COOLDOWN_MS } from "../../consts/aiChat/rateLimit";
import { isRecordedWithinExclusive } from "../../libs/clockWindow";

import {
  cachedReplyGeneration,
  isCachedReplyGenerationCurrent,
  rateLimitNoticeTimes,
} from "../../cache/workers/aiChat/replies";
import { botInfoState } from "../../cache/workers/aiChat/identity";
import { buildSelfRecordMessage } from "../../aiChat/selfRecord";
import { recordChatMessage } from "./rollingMemory";
import {
  replyGenerationSignal,
  trackReplyGenerationTask,
} from "./replyGeneration";

/** notifyRateLimited 的入参。 */
export interface NotifyRateLimitedParams {
  /** 群聊 ID。 */
  chatId: number;
  /** 当前毫秒时间戳。 */
  now: number;
  /** 缺省取当前回复代际（`replyQueue.ts` 的 `flushOverflowNotice`）；回复轮启动被限频时显式传入其捕获的回复代际。 */
  generation?: number;
  /** 提示要落进的论坛话题；General、非论坛群为 undefined。 */
  messageThreadId: number | undefined;
}

/**
 * 按群冷却（RATE_LIMIT_NOTICE_COOLDOWN_MS）发送限频或队列溢出临时提示，并在发送成功后记入滚动记忆。
 *
 * @param params 群聊 ID、当前时间戳、回复代际与论坛话题 ID
 */
export function notifyRateLimited({
  chatId,
  now,
  generation,
  messageThreadId,
}: NotifyRateLimitedParams): void {
  const lastNoticeTime: number | undefined = rateLimitNoticeTimes.get(chatId);
  if (
    lastNoticeTime !== undefined &&
    isRecordedWithinExclusive(lastNoticeTime, now, RATE_LIMIT_NOTICE_COOLDOWN_MS)
  ) return;
  const targetGeneration: number = generation ?? cachedReplyGeneration(chatId);
  if (generation !== undefined && !isCachedReplyGenerationCurrent(chatId, targetGeneration)) return;
  rateLimitNoticeTimes.set(chatId, now);
  const signal: AbortSignal = replyGenerationSignal(targetGeneration);
  const text: string = aiChatAtmosphere().RATE_LIMIT_NOTICE_TEXT;
  const task: Promise<void> = sendTemporaryMessageFromMain({
    purpose: "notice",
    chatId,
    text,
    signal,
    messageThreadId,
  }).then((result: TelegramWorkerTemporaryMessageResult | undefined): void => {
    if (result === undefined || !("messageId" in result)) return;
    const sentMessageId: number = result.messageId;
    if (botInfoState.current && isCachedReplyGenerationCurrent(chatId, targetGeneration)) {
      recordChatMessage(buildSelfRecordMessage({
        chatId,
        self: botInfoState.current,
        messageId: sentMessageId,
        text,
      }));
    }
  }).catch((error: unknown): void => {
    logger.error("Failed to send or record rate-limit notice:", { chatId }, error);
  });
  trackReplyGenerationTask(chatId, targetGeneration, task);
}
