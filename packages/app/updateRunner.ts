import type { Update } from "grammy/types";
import { BotError } from "grammy";
import type { Bot, Context } from "grammy";
import { logger } from "../infra/logger";
import {
  runWithUpdateAbortSignal,
  throwIfUpdateAborted,
} from "../infra/updateContext";
import type { AcknowledgedUpdateRunner, TelegramAllowedUpdates } from "../types/lifecycle";
import { createAcknowledgedUpdateFetcher } from "./updateFetcher";
import { updateTopicOf } from "../libs/forumTopic";

/**
 * 每次只取一条更新，middleware 成功完成后才发起下一次取数。
 * stop 取消取数与退避并唤醒当前等待；在途 middleware 由生命周期按 activeTask() 与 size() 排空。
 * @see ../../docs/cn/04-invariants.md
 * @param bot 负责处理更新的 grammY Bot 实例。
 * @param allowedUpdates 允许接收的 Telegram 更新类型列表。
 * @returns 已启动的更新拉取与处理 runner 控制句柄。
 */
export function runAcknowledgedUpdateBatches(
  bot: Bot,
  allowedUpdates: TelegramAllowedUpdates
): AcknowledgedUpdateRunner {
  const fetchUpdates: ReturnType<typeof createAcknowledgedUpdateFetcher> =
    createAcknowledgedUpdateFetcher(bot.api, allowedUpdates);
  const fetchStopController: AbortController = new AbortController();
  let running: boolean = true;
  let failedUpdate: boolean = false;
  // 取数循环在上一条 middleware 结算前不再取数，停机后也不再开始新的一条，
  // 因此在途 update 至多一条。
  let activeUpdateController: AbortController | null = null;
  let activeUpdateTask: Promise<void> | null = null;
  let updateWaitResolve: (() => void) | undefined;
  let updateWaitReject: ((reason?: unknown) => void) | undefined;

  /**
   * 中止当前在途的 update，并返回本次实际触发中止的在途条数（0 或 1）。
   * @param reason 中止在途 update 的异常原因。
   * @returns 实际中止的在途 update 数量。
   */
  const abortActiveUpdate = (reason: DOMException): number => {
    if (activeUpdateController === null || activeUpdateController.signal.aborted) return 0;
    activeUpdateController.abort(reason);
    return 1;
  };

  /**
   * 在独立取消信号与触发话题作用域内执行单条 Telegram update，并处理取消、错误传播与外层等待结算。
   * @param update 待处理的 Telegram Update 对象。
   */
  const handleUpdate = async (update: Update): Promise<void> => {
    const updateController: AbortController = new AbortController();
    const settled: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    activeUpdateController = updateController;
    activeUpdateTask = settled.promise;
    let failed: boolean = false;
    let failure: unknown;
    try {
      await runWithUpdateAbortSignal(
        updateController.signal,
        (): Promise<void> => bot.handleUpdate(update),
        updateTopicOf(update)
      );
      // handler 在 abort 后自行返回时，该 update 仍不算成功完成，不跨过 offset。
      throwIfUpdateAborted(updateController.signal);
    } catch (error: unknown) {
      // 停机后的迟到失败同样阻止确认；size() 归零之前先记下失败标志。
      failedUpdate = true;
      failed = true;
      failure = error;
      if (!updateController.signal.aborted) {
        if (error instanceof BotError) {
          try {
            await bot.errorHandler(error as BotError<Context>);
          } catch (handlerError: unknown) {
            // bot.catch 有意重抛 BotError 或其原始 error 时属于传播协议，不是
            // error handler 自身故障；只有抛出了不同对象时才追加诊断。
            const deliberatelyPropagated: boolean =
              handlerError === error || handlerError === error.error;
            if (!deliberatelyPropagated) {
              logger.error("Bot update error handler failed:", handlerError);
            }
          }
        } else {
          logger.error(
            "Unhandled error while handling update:",
            { updateId: update.update_id },
            error
          );
        }
      }
    } finally {
      if (activeUpdateController === updateController) {
        activeUpdateController = null;
        activeUpdateTask = null;
      }
      settled.resolve();
      const resolveWait: (() => void) | undefined = updateWaitResolve;
      const rejectWait: ((reason?: unknown) => void) | undefined = updateWaitReject;
      updateWaitResolve = undefined;
      updateWaitReject = undefined;
      // 处理失败的 update 不被下一轮 getUpdates 确认：未停机时拒绝外层等待，
      // 由应用生命周期停止进程并交由 Telegram 在重启后重新投递。
      if (failed) {
        rejectWait?.(failure);
      } else {
        resolveWait?.();
      }
    }
  };

  const task: Promise<void> = (async (): Promise<void> => {
    const fetchSignal: AbortSignal = fetchStopController.signal;
    while (running) {
      let updates: Update[];
      try {
        updates = await fetchUpdates(fetchSignal);
      } catch (error: unknown) {
        if (!running || fetchSignal.aborted) return;
        throw error;
      }
      if (!running) return;
      if (updates.length === 0) continue;
      // 异常响应在执行任何副作用前 fail closed。
      if (updates.length !== 1) {
        throw new Error(`Telegram returned ${updates.length} updates for a single-update fetch.`);
      }

      await new Promise<void>((
        resolve: () => void,
        reject: (reason?: unknown) => void
      ): void => {
        updateWaitResolve = resolve;
        updateWaitReject = reject;
        void handleUpdate(updates[0]!);
        // middleware 可在同步段调用 stop，登记后复查 running。
        if (!running) {
          const resolveStopNow: (() => void) | undefined = updateWaitResolve;
          updateWaitResolve = undefined;
          updateWaitReject = undefined;
          resolveStopNow?.();
        }
      });
      // 停机后由生命周期排空在途 middleware，并读取 failedUpdate 决定是否确认。
      if (!running) return;
      // 只有走到这里，取数闭包内保存的 offset 才会在下一轮
      // getUpdates 中真正发给 Telegram，确认这一条 update。
    }
  })();

  return {
    stop: async (): Promise<void> => {
      if (!running) return task;
      running = false;
      const resolveWait: (() => void) | undefined = updateWaitResolve;
      updateWaitResolve = undefined;
      updateWaitReject = undefined;
      resolveWait?.();
      fetchStopController.abort();
      await task;
    },
    task: (): Promise<void> => task,
    activeTask: (): Promise<void> | null => activeUpdateTask,
    size: (): number => activeUpdateController === null ? 0 : 1,
    hasFailedUpdate: (): boolean => failedUpdate,
    abortActive: (): number => abortActiveUpdate(new DOMException(
      "Telegram update aborted because the shutdown drain budget was exhausted.",
      "AbortError"
    )),
  };
}
