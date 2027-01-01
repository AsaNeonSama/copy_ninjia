import type { Api } from "grammy";
import type { Update } from "grammy/types";
import {
  UPDATE_POLL_INITIAL_RETRY_MS,
  UPDATE_POLL_LIMIT,
  UPDATE_POLL_MAX_RETRY_MS,
  UPDATE_POLL_RETRY_WINDOW_MS,
  UPDATE_POLL_TIMEOUT_SECONDS,
} from "../consts/updateRunner";
import { logger } from "../infra/logger";
import { cappedExponentialMs } from "../libs/backoff";
import { createMonotonicDeadline, remainingMonotonicTime } from "../libs/monotonicDeadline";
import { telegramSignal } from "../libs/telegramSignal";
import { sleep } from "../libs/sleep";
import type { TelegramAllowedUpdates } from "../types/lifecycle";

/**
 * 每个 runner 独占一个取数闭包；请求与全部退避继承本次取数的取消信号。
 * 失败退避从 UPDATE_POLL_INITIAL_RETRY_MS 起翻倍，封顶 UPDATE_POLL_MAX_RETRY_MS，
 * 指数退避与 429 等待共用 UPDATE_POLL_RETRY_WINDOW_MS，等待达到或超过剩余预算时抛出最后错误。
 * 返回的 offset 只在下次调用时发送，调用方须先完成本条 middleware。
 * @see ../../docs/cn/04-invariants.md
 * @param api 提供 `getUpdates` 方法的 Telegram API 客户端。
 * @param allowedUpdates 允许接收的 Telegram 更新类型列表。
 * @returns 接收取消信号并拉取下一批 Telegram 更新的异步函数。
 */
export function createAcknowledgedUpdateFetcher(
  api: Pick<Api, "getUpdates">,
  allowedUpdates: TelegramAllowedUpdates
): (signal: AbortSignal) => Promise<Update[]> {
  let offset: number = 0;
  let cachedPayloadOffset: number = -1;
  let cachedPayload: NonNullable<Parameters<Api["getUpdates"]>[0]> | undefined;
  return async (signal: AbortSignal): Promise<Update[]> => {
    if (cachedPayload === undefined || cachedPayloadOffset !== offset) {
      cachedPayloadOffset = offset;
      cachedPayload = {
        timeout: UPDATE_POLL_TIMEOUT_SECONDS,
        allowed_updates: allowedUpdates,
        offset,
        limit: UPDATE_POLL_LIMIT,
      };
    }
    const payload: NonNullable<Parameters<Api["getUpdates"]>[0]> = cachedPayload;
    // 进程内耗时预算走单调时钟（口径见 docs/cn/04-invariants.md）。
    const retryDeadline: number = createMonotonicDeadline(UPDATE_POLL_RETRY_WINDOW_MS);
    let failedAttempts: number = 0;
    for (;;) {
      signal.throwIfAborted();
      try {
        // SDK 声明引用 abort-controller shim；运行时只传递 Bun 原生信号。
        const updates: Update[] = await api.getUpdates(payload, telegramSignal(signal));
        const last: Update | undefined = updates[updates.length - 1];
        if (last !== undefined) offset = last.update_id + 1;
        return updates;
      } catch (error: unknown) {
        if (signal.aborted) throw error;
        logger.error("Error fetching Telegram updates:", error);
        if (typeof error === "object" && error !== null && "error_code" in error) {
          if (error.error_code === 401 || error.error_code === 409) throw error;
          if (error.error_code === 429 && "parameters" in error &&
            typeof error.parameters === "object" && error.parameters !== null &&
            "retry_after" in error.parameters && typeof error.parameters.retry_after === "number") {
            const retryAfterMs: number = error.parameters.retry_after * 1_000;
            if (retryAfterMs >= remainingMonotonicTime(retryDeadline)) throw error;
            await sleep(retryAfterMs, signal);
          }
        }
        const delay: number = cappedExponentialMs(UPDATE_POLL_INITIAL_RETRY_MS, failedAttempts, UPDATE_POLL_MAX_RETRY_MS);
        if (delay >= remainingMonotonicTime(retryDeadline)) throw error;
        await sleep(delay, signal);
        failedAttempts++;
      }
    }
  };
}
