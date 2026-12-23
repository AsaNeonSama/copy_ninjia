/**
 * 领域定时 flush 的统一 timer 与合并入队边界（所属线程：Disk I/O Worker）。
 */

import {
  dueTimedDiskIOOperations,
  timedDiskIOOperationRetryTimer,
  timedDiskIOOperationState,
} from "../../cache/workers/diskIO/timedFlush";
import { DISK_TIMED_FLUSH_ENQUEUE_RETRY_MS } from "../../consts/diskIO/business";
import { enqueueDiskIOOperation } from "./operationQueue";
import type { FlushTimerSlot, TimedDiskIOOperation } from "../../types/diskIO/storage";

/** 按加入顺序执行已到点的定时操作；单项异常记录后不阻断后续操作，执行期间新到点的操作排在本轮末尾一并执行。 */
async function runDueTimedDiskIOOperations(): Promise<void> {
  try {
    for (const operation of dueTimedDiskIOOperations) {
      dueTimedDiskIOOperations.delete(operation);
      try {
        await operation();
      } catch (error: unknown) {
        console.error("[diskIOWorker] timed flush operation failed:", error);
      }
    }
  } finally {
    timedDiskIOOperationState.queued = false;
  }
}

/** 队列满额导致合并任务入队失败后，注册 unref 定时重试槽位。 */
function armTimedFlushEnqueueRetry(): void {
  if (timedDiskIOOperationRetryTimer.timer !== null) return;
  timedDiskIOOperationRetryTimer.timer = setTimeout((): void => {
    timedDiskIOOperationRetryTimer.timer = null;
    enqueueDueTimedDiskIOOperations();
  }, DISK_TIMED_FLUSH_ENQUEUE_RETRY_MS);
  timedDiskIOOperationRetryTimer.timer.unref();
}

/** 将待执行的定时操作批次排入统一串行队列；队列满额拒收时复位 queued 标记、记录错误并排期重试。 */
function enqueueDueTimedDiskIOOperations(): void {
  if (timedDiskIOOperationState.queued || dueTimedDiskIOOperations.size === 0) return;
  cancelDiskIOFlushTimer(timedDiskIOOperationRetryTimer);
  timedDiskIOOperationState.queued = true;
  void enqueueDiskIOOperation(runDueTimedDiskIOOperations).catch((error: unknown): void => {
    timedDiskIOOperationState.queued = false;
    console.error("[diskIOWorker] failed to enqueue timed flush operations:", error);
    if (dueTimedDiskIOOperations.size > 0) {
      armTimedFlushEnqueueRetry();
    }
  });
}

/**
 * 登记一项到点的定时操作；合并操作尚未排队时排进统一操作队列。
 * @param operation 已到点的领域定时 flush 操作。
 */
export function queueTimedDiskIOOperation(operation: TimedDiskIOOperation): void {
  dueTimedDiskIOOperations.add(operation);
  enqueueDueTimedDiskIOOperations();
}

/**
 * 槽位空闲时注册 delayMs 后触发的 unref 定时器，触发后将操作排入定时合并队列。
 * @param slot 持有定时器句柄的槽位状态。
 * @param delayMs 定时器触发前的延迟毫秒数。
 * @param operation 定时器触发后入队执行的 flush 操作。
 */
export function armDiskIOFlushTimer(
  slot: FlushTimerSlot,
  delayMs: number,
  operation: TimedDiskIOOperation
): void {
  if (slot.timer !== null) return;
  slot.timer = setTimeout((): void => {
    slot.timer = null;
    queueTimedDiskIOOperation(operation);
  }, delayMs);
  slot.timer.unref();
}

/**
 * 取消槽位上尚未触发的 timer；直接 flush 前调用，槽位空闲时幂等。
 * @param slot 持有待取消定时器句柄的槽位状态。
 */
export function cancelDiskIOFlushTimer(slot: FlushTimerSlot): void {
  if (slot.timer === null) return;
  clearTimeout(slot.timer);
  slot.timer = null;
}
