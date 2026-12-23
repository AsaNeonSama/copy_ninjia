/** owner: workers/diskIO。定时刷盘任务合并队列状态（packages/workers/diskIO/timedFlush.ts）。 */

import type { FlushTimerSlot, TimedDiskIOOperation } from "../../../types/diskIO/storage";

/** 已到期等待合并执行的定时刷盘回调集合：各领域定时 timer 到期时加入，合并执行时按序取出并移除；容量上限为固定定时来源种类数，不淘汰，Worker 重建后从空集开始。 */
export const dueTimedDiskIOOperations: Set<TimedDiskIOOperation> = new Set();

/** 定时刷盘合并任务是否已排入 diskIOOperationTail 串行队列的标记：排入队列时写入 true，合并任务执行完毕或入队被拒收时重置为 false；单例布尔值，Worker 重建后从 false 开始。 */
export const timedDiskIOOperationState: { queued: boolean } = { queued: false };

/** 定时刷盘合并任务因串行队列满额入队失败后的重试 timer 槽位：入队拒收且仍有到期操作时创建，重试触发、成功入队或清理时重置；单例槽位，Worker 重建后从 null 开始。 */
export const timedDiskIOOperationRetryTimer: FlushTimerSlot = { timer: null };
