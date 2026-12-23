/**
 * 业务 Worker 侧已启用级别日志（`>= log_level`）回主线程的有界转发通道，供 infra/logger.ts 按
 * `Bun.isMainThread` 在 Worker 侧调用；主线程直接落盘不经过此通道。
 *
 * 通道形状：任一时刻只有一个批次在途，主线程回 `__logBatchAccepted` 才推进下一批。
 * 总消息数与 JSON 载荷字节双上限（见 cache/perThread/logger.ts 的 forwardedLogQueue），
 * 越界的那条日志已写进本线程控制台，这里只累计丢弃条数与字节两个标量，
 * 队列有空间后补一条汇总日志。
 *
 * @see ../../../docs/cn/04-invariants.md
 */

import {
  forwardedLogDropState,
  forwardedLogQueue,
} from "../../cache/perThread/logger";
import { jsonSerializedBytes } from "../../libs/jsonBytes";
import { saturatingSafeIntegerAdd } from "../../libs/saturatingNumber";
import type { AcknowledgedBatch } from "../../libs/acknowledgedBatchQueue";
import type {
  ForwardedLogBatch,
  ForwardedLogBatchAccepted,
  LogMessage,
} from "../../types/diskIO/messages";

/**
 * 批次的实际出口。生产是 Worker 的 `self.postMessage`（见 infra/logger.ts），
 * 允许抛出——同步拒绝由 pumpForwardedLogs 接住并保留原批等下次重试。
 */
export type ForwardedLogSink = (batch: ForwardedLogBatch) => void;

/**
 * 没有在途批次时发送下一批；同步拒绝保留原批且不抛出。
 *
 * @param post 负责将转发日志批次发送到主线程的投递回调。
 * @returns 无待发批次或当前批次已成功投递时返回 `true`；投递抛出异常被捕获并保留原批时返回 `false`。
 */
export function pumpForwardedLogs(post: ForwardedLogSink): boolean {
  const batch: AcknowledgedBatch<LogMessage> | null = forwardedLogQueue.nextDelivery();
  if (batch === null) return true;
  const forwarded: ForwardedLogBatch = {
    __logBatch: {
      batchId: batch.batchId,
      messages: batch.values,
    },
  };
  try {
    post(forwarded);
    forwardedLogQueue.markDelivered(batch.batchId);
    return true;
  } catch {
    forwardedLogQueue.markDeliveryRejected();
    return false;
  }
}

/**
 * 主线程重新消费后，把 Worker 侧整段溢出收敛为一条可落盘的普通日志。
 * 只有汇总入队成功才清零，否则计数保留到下一次。
 *
 * @param now 汇总日志的时间戳毫秒数（测试缝，生产调用点用缺省值 `Date.now()`）。
 */
export function enqueueForwardedLogDropSummary(now: number = Date.now()): void {
  const dropState: typeof forwardedLogDropState.current =
    forwardedLogDropState.current;
  const droppedMessages: number = dropState.droppedMessages;
  if (droppedMessages === 0) return;
  const summary: LogMessage = {
    timestamp: now,
    level: "error",
    args: [
      "[logger] Dropped Worker logs after the forwarding queue reached its hard limits.",
      {
        droppedMessages,
        droppedSerializedBytes: dropState.droppedSerializedBytes,
      },
    ],
  };
  if (!forwardedLogQueue.enqueue(summary, jsonSerializedBytes(summary))) return;
  dropState.droppedMessages = 0;
  dropState.droppedSerializedBytes = 0;
}

/**
 * Worker 达到或高于当前 `log_level` 阈值的日志进入有界转发队列；主线程不调用这条路径。
 *
 * @param message 待转发给主线程落盘的 Worker 日志消息。
 * @param post 负责将转发日志批次发送到主线程的投递回调。
 * @param precomputedBytes 可选的已统计 JSON UTF-8 字节数，省略时现场计算。
 */
export function forwardWorkerLog(
  message: LogMessage,
  post: ForwardedLogSink,
  precomputedBytes?: number
): void {
  enqueueForwardedLogDropSummary();
  const serializedBytes: number = precomputedBytes ?? jsonSerializedBytes(message);
  if (!forwardedLogQueue.enqueue(message, serializedBytes)) {
    const dropState: typeof forwardedLogDropState.current =
      forwardedLogDropState.current;
    dropState.droppedMessages = saturatingSafeIntegerAdd(
      dropState.droppedMessages,
      1
    );
    dropState.droppedSerializedBytes = saturatingSafeIntegerAdd(
      dropState.droppedSerializedBytes,
      serializedBytes
    );
  }
  pumpForwardedLogs(post);
}

/**
 * 消费主线程发回的日志批次 ACK。返回 true 表示该消息属于 logger 协议，Worker
 * 入口不得再把它交给业务路由；迟到/重复 ACK 也视为已消费但不会推进错误批次。
 *
 * @param message Worker `onmessage` 收到的原始入站消息。
 * @param post 负责将下一批转发日志发送到主线程的投递回调。
 * @returns 消息为 `__logBatchAccepted` 协议消息并已由本函数消费时返回 `true`，否则返回 `false`。
 */
export function acceptForwardedLogBatch(message: unknown, post: ForwardedLogSink): boolean {
  if (message === null || typeof message !== "object" || !("__logBatchAccepted" in message)) {
    return false;
  }
  const accepted: ForwardedLogBatchAccepted = message as ForwardedLogBatchAccepted;
  if (
    typeof accepted.__logBatchAccepted === "number" &&
    forwardedLogQueue.acknowledge(accepted.__logBatchAccepted)
  ) {
    enqueueForwardedLogDropSummary();
    pumpForwardedLogs(post);
  }
  return true;
}
