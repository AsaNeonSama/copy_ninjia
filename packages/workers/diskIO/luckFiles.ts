/**
 * 每日运势的缓冲、换日切换与落盘调度，跨模块约束见 docs/cn/04-invariants.md。
 */

import {
  FLUSH_INTERVAL_MS,
  FLUSH_MAX_ENTRIES,
  LUCK_APPEND_STALL_ALERT_FAILURES,
  LUCK_DEFERRED_DRAW_MAX,
} from "../../consts/diskIO/appendOnly";
import {
  hydrateLuckCache,
  luckAppendFailures,
  luckAppendStalledNotifier,
  luckDeferredDraws,
  luckFileState,
  luckFlushTimer,
  luckPendingAppends,
  luckWorkerCache,
  markLuckDirty,
  startLuckDay,
} from "../../cache/workers/diskIO/luck";
import {
  appendLuckEntries,
  cleanupStaleLuckFiles,
  recoverLuckDay,
} from "./snapshotFiles";
import type { LuckDrawDiskMessage } from "../../types/diskIO/messages";
import type { DayFileState, LuckDayCache, LuckDrawRecord } from "../../types/diskIO/storage";
import type { LuckDayRecoveryInspection } from "./snapshotFiles";
import { armDiskIOFlushTimer, cancelDiskIOFlushTimer } from "./timedFlush";
import { errorMessage } from "../../libs/errorMessage";

/** 执行一次运势缓冲落盘，成功后重放跨日滞留抽签。 */
export async function retryLuckFlush(): Promise<void> {
  if (await flushLuckAppends()) await replayDeferredLuckDraws(takeDeferredLuckDraws());
}

/**
 * 将旧日尚未刷出时到达的新日抽签暂存到有界滞留队列，参见 docs/cn/04-invariants.md。
 * @param msg 跨日到达的运势抽签落盘消息。
 */
function deferLuckDraw(msg: LuckDrawDiskMessage): void {
  if (luckDeferredDraws.length >= LUCK_DEFERRED_DRAW_MAX) {
    const dropped: LuckDrawDiskMessage | undefined = luckDeferredDraws.shift();
    console.error(
      `[diskIOWorker] deferred luck draw buffer is full (${LUCK_DEFERRED_DRAW_MAX}); ` +
      `dropped the oldest entry for ${dropped?.day ?? "?"}/${dropped?.key ?? "?"}`
    );
  }
  luckDeferredDraws.push(msg);
}

/**
 * 取走全部滞留抽签；队列为空时返回 null。
 * @returns 已取出的滞留抽签消息数组；无滞留项时返回 null。
 */
function takeDeferredLuckDraws(): LuckDrawDiskMessage[] | null {
  return luckDeferredDraws.length > 0 ? luckDeferredDraws.splice(0, luckDeferredDraws.length) : null;
}

/**
 * 比较两条运势抽签消息的日期键，用于跨日滞留重放的稳定升序排序。
 * @param left 左侧抽签消息。
 * @param right 右侧抽签消息。
 * @returns 升序比较值（`-1`、`0` 或 `1`）。
 */
function compareLuckDrawDay(
  left: LuckDrawDiskMessage,
  right: LuckDrawDiskMessage
): number {
  return left.day < right.day ? -1 : left.day > right.day ? 1 : 0;
}

/**
 * 逐条按日期键稳定升序补录已取走的滞留抽签，避免多日滞留时较晚日期先推高 owner 日期导致较早日期被误判过期丢弃。
 * @param deferred 待重放的滞留抽签列表；为 null 时不执行操作。
 */
export async function replayDeferredLuckDraws(
  deferred: readonly LuckDrawDiskMessage[] | null
): Promise<void> {
  if (deferred === null || deferred.length === 0) return;
  const ordered: readonly LuckDrawDiskMessage[] = deferred.length > 1
    ? [...deferred].sort(compareLuckDrawDay)
    : deferred;
  for (const pending of ordered) await handleLuckDrawMessage(pending);
}

/**
 * 切换运势日期 owner：先取出滞留抽签，再按 recoverFromDisk 从磁盘恢复或新建空 owner；
 * 磁盘恢复失败时放回滞留抽签并保持原 owner。
 * @param day 目标 `YYYY-MM-DD` 日期键。
 * @param recoverFromDisk 为 true 时从磁盘恢复当日已有运势记录，为 false 时直接初始化空缓存。
 * @returns 切换前取出的滞留抽签列表；无滞留项时返回 null。
 */
export async function switchLuckDay(
  day: string,
  recoverFromDisk: boolean
): Promise<LuckDrawDiskMessage[] | null> {
  const deferred: LuckDrawDiskMessage[] | null = takeDeferredLuckDraws();
  if (!recoverFromDisk) {
    startLuckDay(day);
    return deferred;
  }
  try {
    await hydrateLuckDay(day);
  } catch (error: unknown) {
    if (deferred !== null) luckDeferredDraws.unshift(...deferred);
    throw error;
  }
  return deferred;
}

/**
 * 存在运势待写项时追加落盘并顺带清理过期日文件（待写缓冲为空时直接返回 true）；
 * 失败时保留缓冲、重置文件状态并重排定时器，连续失败达 `LUCK_APPEND_STALL_ALERT_FAILURES` 时发出边沿告警。
 * @returns 无待写项或追加落盘成功时返回 true，未初始化日期缓存或写盘失败时返回 false。
 */
export async function flushLuckAppends(): Promise<boolean> {
  cancelDiskIOFlushTimer(luckFlushTimer);
  if (luckPendingAppends.length === 0) return true;
  if (!luckWorkerCache.current) return false;
  const day: string = luckWorkerCache.current.day;
  try {
    await appendLuckEntries(day, luckFileState, luckPendingAppends);
    luckPendingAppends.length = 0;
    luckAppendFailures.consecutive = 0;
    luckAppendFailures.alerted = false;
  } catch (error: unknown) {
    luckFileState.current = null;
    armDiskIOFlushTimer(luckFlushTimer, FLUSH_INTERVAL_MS, retryLuckFlush);
    console.error(`[diskIOWorker] failed to append luck entries for ${day}:`, error);
    luckAppendFailures.consecutive += 1;
    if (
      !luckAppendFailures.alerted &&
      luckAppendFailures.consecutive >= LUCK_APPEND_STALL_ALERT_FAILURES &&
      luckAppendStalledNotifier.current !== null
    ) {
      try {
        luckAppendStalledNotifier.current({
          type: "luckAppendStalled",
          day,
          pendingEntries: luckPendingAppends.length,
          consecutiveFailures: luckAppendFailures.consecutive,
          error: errorMessage(error),
        });
        luckAppendFailures.alerted = true;
      } catch (notifyError: unknown) {
        console.error("[diskIOWorker] failed to report stalled luck appends:", notifyError);
      }
    }
    return false;
  }
  try {
    await cleanupStaleLuckFiles(day);
  } catch (error: unknown) {
    console.error(`[diskIOWorker] failed to clean up stale luck files for ${day}:`, error);
  }
  return true;
}

/**
 * 处理单条运势抽签消息：处理跨日切换与滞留重放，按键值去重后写入缓冲并调度落盘。
 * @param msg 运势抽签落盘消息。
 */
export async function handleLuckDrawMessage(
  msg: LuckDrawDiskMessage
): Promise<void> {
  const current: LuckDayCache | null = luckWorkerCache.current;
  if (current === null || msg.day > current.day) {
    if (current !== null && !await flushLuckAppends()) {
      deferLuckDraw(msg);
      console.error(
        `[diskIOWorker] refused to switch the luck day from ${current.day} to ${msg.day}: ` +
        `the previous day's confirmed results could not be flushed; ` +
        `deferred ${luckDeferredDraws.length} draw(s) until the flush succeeds`
      );
      return;
    }
    if (luckDeferredDraws.length > 0) {
      const deferred: LuckDrawDiskMessage[] = takeDeferredLuckDraws()!;
      deferred.push(msg);
      await replayDeferredLuckDraws(deferred);
      return;
    }
    await switchLuckDay(msg.day, false);
  }

  const dayCache: LuckDayCache | null = luckWorkerCache.current;
  if (dayCache?.day !== msg.day) {
    console.error(
      `[diskIOWorker] discarded stale luck draw for ${msg.day}; current luck day is ${dayCache?.day ?? "none"}`
    );
    return;
  }
  const record: LuckDrawRecord = { label: msg.label, fortunePercent: msg.fortunePercent };
  const known: LuckDrawRecord | undefined = dayCache.entries.get(msg.key);
  if (known?.label === record.label && known.fortunePercent === record.fortunePercent) return;
  dayCache.entries.set(msg.key, record);
  const pendingEntries: number = markLuckDirty({ key: msg.key, record });
  if (pendingEntries >= FLUSH_MAX_ENTRIES) {
    await flushLuckAppends();
  } else {
    armDiskIOFlushTimer(luckFlushTimer, FLUSH_INTERVAL_MS, retryLuckFlush);
  }
}

/**
 * 从磁盘严格恢复目标日运势结果并替换内存 owner 与追加游标。
 * @param day 目标 `YYYY-MM-DD` 日期键。
 */
export async function hydrateLuckDay(day: string): Promise<void> {
  const recoveredFileState: { current: DayFileState | null } = { current: null };
  const recovered: LuckDayCache | null = await recoverLuckDay(day, recoveredFileState);
  hydrateLuckCache(recovered);
  luckFileState.current = recoveredFileState.current;
}

/**
 * 启动恢复阶段将已校验的运势结果与文件游标发布到 owner 缓存。
 * @param inspection 启动只读扫描阶段产出的运势探测结果。
 */
export function adoptLuckDay(
  inspection: LuckDayRecoveryInspection
): void {
  hydrateLuckCache(inspection.cache);
  luckFileState.current = inspection.fileState;
}

/**
 * 每日维护：刷出旧日与滞留抽签后切换到目标日并清理过期文件。
 * @param day 目标维护日期键（`YYYY-MM-DD`）。
 */
export async function maintainLuckForDay(day: string): Promise<void> {
  const currentDay: string | undefined = luckWorkerCache.current?.day;
  if (currentDay !== undefined && day < currentDay) return;
  if (!await flushLuckAppends()) {
    throw new Error(`Failed to flush luck results before daily maintenance for ${day}.`);
  }
  await replayDeferredLuckDraws(takeDeferredLuckDraws());
  if (!await flushLuckAppends()) {
    throw new Error(`Failed to flush deferred luck results before daily maintenance for ${day}.`);
  }
  if (luckWorkerCache.current?.day !== undefined && luckWorkerCache.current.day > day) return;
  await replayDeferredLuckDraws(await switchLuckDay(day, true));
}
