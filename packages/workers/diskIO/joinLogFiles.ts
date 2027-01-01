/**
 * 入群事实的路由与调度层：缓冲、按 `chatId:day` 分组落盘、`joinLogPersisted` 处置回执、
 * 跨日清理准备与按需窗口读取。
 */

import {
  joinLogBuffer,
  joinLogCleanupDay,
  joinLogDeletions,
  joinLogPersistedNotifier,
  markJoinLogDirty,
} from "../../cache/workers/diskIO/joinLog";
import {
  FLUSH_INTERVAL_MS,
  FLUSH_MAX_ENTRIES,
} from "../../consts/diskIO/appendOnly";
import {
  JOIN_LOG_ACCEPTED_EVENT_DAYS,
  JOIN_LOG_REOPEN_RETRY_MS,
} from "../../consts/diskIO/joinLog";
import { DAY_MS } from "../../consts/time";
import { getDateKey, shiftDateKey } from "../../libs/time";
import type {
  JoinLogDeleteDiskMessage,
  JoinLogDiskMessage,
  ReadJoinLogRequest,
} from "../../types/diskIO/messages";
import type {
  BufferedJoinLogEntry,
  JoinLogFileCache,
  JoinLogRecord,
} from "../../types/diskIO/storage";
import {
  isRecentJoinLogDay,
} from "./joinLogRecords";
import {
  cleanupExpiredJoinLogDays,
  purgeChatJoinLogFiles,
  retainedJoinLogDayKeys,
  syncJoinLogDeletionRetryTimer,
} from "./joinLogRecovery";
import {
  dayOfFileKey,
  fileKey,
  getJoinLogFileCache,
  joinLogPath,
  writeFileEntries,
} from "./joinLogWrites";
import { armDiskIOFlushTimer, cancelDiskIOFlushTimer } from "./timedFlush";

/**
 * 确保当日入群日志清理已完成；跨日时先刷出待写缓冲并在无保留期内失败键时清理过期日文件。
 * @param today 当前配置时区的 `YYYY-MM-DD` 日期键。
 * @returns 本次实际执行了缓冲刷盘时返回失败的 `chatId:day` 键集合，已准备就绪无需刷盘时返回 null。
 */
async function ensureCurrentDayPrepared(today: string): Promise<ReadonlySet<string> | null> {
  if (joinLogCleanupDay.current === today) return null;
  const failedKeys: ReadonlySet<string> = await flushJoinLogEntries(today);
  if (failedKeys.size > 0) {
    const retainedDays: ReadonlySet<string> =
      retainedJoinLogDayKeys(today);
    for (const key of failedKeys) {
      if (!retainedDays.has(dayOfFileKey(key))) return failedKeys;
    }
  }
  await cleanupExpiredJoinLogDays(today);
  return failedKeys;
}

/**
 * 每日维护：刷出缓冲中待过期的入群事实后清理保留窗口外的文件。
 * @param today 当前配置时区的 `YYYY-MM-DD` 日期键；缺省为当前时刻。
 */
export async function maintainJoinLogRetention(
  today: string = getDateKey()
): Promise<void> {
  await ensureCurrentDayPrepared(today);
  if (joinLogCleanupDay.current !== today) {
    throw new Error("Failed to flush expiring join logs before daily retention maintenance.");
  }
}

/** 当已接收的最大序号或待写缓冲条数变化时，发出 `joinLogPersisted` 回执。 */
function publishJoinLogPersisted(): void {
  const through: number = joinLogBuffer.receivedThrough;
  const pendingCount: number = joinLogBuffer.entries.length;
  if (
    through === joinLogBuffer.acknowledgedThrough &&
    pendingCount === joinLogBuffer.acknowledgedPending
  ) return;
  const pending: number[] = [];
  for (const entry of joinLogBuffer.entries) pending.push(entry.sequence);
  joinLogBuffer.acknowledgedThrough = through;
  joinLogBuffer.acknowledgedPending = pendingCount;
  joinLogPersistedNotifier.current({ type: "joinLogPersisted", through, pending });
}

/**
 * 按 `chatId:day` 分组刷出缓冲中的入群事实；日期晚于当前自然日（`today`）的条目与写失败分组留回缓冲重排，
 * 并发送 `joinLogPersisted` 回执。
 * @param today 本次刷盘判定超前条目的配置时区 `YYYY-MM-DD` 日期键，缺省为当前时刻。
 * @param force 为 true 时跳过单文件进程内退避窗口强制重试写盘（用于显式或停机刷盘）。
 * @returns 本次写盘失败的 `chatId:day` 键集合。
 */
async function flushJoinLogEntries(
  today: string = getDateKey(),
  force: boolean = false
): Promise<ReadonlySet<string>> {
  cancelDiskIOFlushTimer(joinLogBuffer);
  if (joinLogBuffer.entries.length === 0) {
    publishJoinLogPersisted();
    return new Set<string>();
  }
  const entries: BufferedJoinLogEntry[] = joinLogBuffer.entries;
  joinLogBuffer.entries = [];
  let aheadEntries: BufferedJoinLogEntry[] | null = null;
  const groups: Map<string, {
    chatId: number;
    day: string;
    entries: BufferedJoinLogEntry[];
  }> = new Map();
  for (const entry of entries) {
    if (entry.day > today) {
      aheadEntries ??= [];
      aheadEntries.push(entry);
      continue;
    }
    const key: string = fileKey(entry.chatId, entry.day);
    let group: {
      chatId: number;
      day: string;
      entries: BufferedJoinLogEntry[];
    } | undefined = groups.get(key);
    if (group === undefined) {
      group = {
        chatId: entry.chatId,
        day: entry.day,
        entries: [],
      };
      groups.set(key, group);
    }
    group.entries.push(entry);
  }

  const failedEntries: BufferedJoinLogEntry[] = [];
  const failedKeys: Set<string> = new Set<string>();
  for (const [key, group] of groups) {
    if (!await writeFileEntries({
      chatId: group.chatId,
      day: group.day,
      entries: group.entries,
      force,
    })) {
      failedEntries.push(...group.entries);
      failedKeys.add(key);
    }
  }
  if (failedEntries.length > 0 || aheadEntries !== null) {
    joinLogBuffer.entries = aheadEntries === null
      ? failedEntries.concat(joinLogBuffer.entries)
      : failedEntries.concat(aheadEntries, joinLogBuffer.entries);
    armDiskIOFlushTimer(
      joinLogBuffer,
      aheadEntries === null ? JOIN_LOG_REOPEN_RETRY_MS : FLUSH_INTERVAL_MS,
      flushJoinLogBufferOnSchedule
    );
  }
  publishJoinLogPersisted();
  return failedKeys;
}

/**
 * 定时刷盘或批满自动触发的常规入群日志刷盘（遵守单文件进程内退避窗口）。
 * @returns 缓冲已全部落盘清空时返回 true，仍有失败或超前日期条目滞留时返回 false。
 */
async function flushJoinLogBufferOnSchedule(): Promise<boolean> {
  await flushJoinLogEntries(getDateKey(), false);
  return joinLogBuffer.entries.length === 0;
}

/**
 * 刷出缓冲并返回是否已清空全部待写与超前日期条目；默认 `force = true` 跳过进程内退避窗口，
 * 供显式领域 flush 与停机落盘使用。
 * @param force 为 true 时跳过单文件进程内退避窗口强制重试，默认 true。
 * @returns 缓冲已全部落盘清空时返回 true，仍有失败或超前日期条目滞留时返回 false。
 */
export async function flushJoinLogBuffer(force: boolean = true): Promise<boolean> {
  await flushJoinLogEntries(getDateKey(), force);
  return joinLogBuffer.entries.length === 0;
}

/**
 * 丢弃目标群在缓冲中的待写条目，登记待删标记并立即清理该群全部入群日志文件；
 * 若清理失败导致待删标记残留，则按 `FLUSH_INTERVAL_MS` 排期重试。
 * @param msg 群入群日志删除请求消息。
 */
export function handleJoinLogDeleteMessage(msg: JoinLogDeleteDiskMessage): void {
  joinLogBuffer.entries = joinLogBuffer.entries.filter(
    (entry: BufferedJoinLogEntry): boolean => entry.chatId !== msg.chatId
  );
  if (joinLogBuffer.entries.length === 0) {
    cancelDiskIOFlushTimer(joinLogBuffer);
  }
  joinLogDeletions.add(msg.chatId);
  purgeChatJoinLogFiles(msg.chatId);
  syncJoinLogDeletionRetryTimer();
  publishJoinLogPersisted();
}

/**
 * 接收一条入群事实：早于入群事实接收窗口（`JOIN_LOG_ACCEPTED_EVENT_DAYS`）且早于过去 24 小时滚动窗口的旧事件直接确认丢弃；
 * 若该群尚留有未清净的待删标记（`joinLogDeletions`），先同步完成旧日志删除并摘除标记，仍失败则拒写本条并保留标记；
 * 通过后写入缓冲并按阈值或定时器触发落盘。
 * @param msg 单条入群事实落盘消息。
 */
export async function handleJoinLogMessage(
  msg: JoinLogDiskMessage
): Promise<void> {
  const now: number = Date.now();
  const today: string = getDateKey(now);
  if (
    msg.day <= today &&
    !isRecentJoinLogDay(msg.day, today, JOIN_LOG_ACCEPTED_EVENT_DAYS) &&
    msg.day < getDateKey(now - DAY_MS)
  ) {
    joinLogBuffer.receivedThrough = msg.sequence;
    if (joinLogBuffer.entries.length === 0) publishJoinLogPersisted();
    return;
  }
  if (joinLogDeletions.has(msg.chatId)) {
    purgeChatJoinLogFiles(msg.chatId);
    syncJoinLogDeletionRetryTimer();
    if (joinLogDeletions.has(msg.chatId)) {
      console.error(
        `[diskIOWorker] rejected join log entry for chat ${msg.chatId}; previous join log deletion failed.`
      );
      joinLogBuffer.receivedThrough = msg.sequence;
      if (joinLogBuffer.entries.length === 0) publishJoinLogPersisted();
      return;
    }
  }
  try {
    await ensureCurrentDayPrepared(today);
  } catch (error: unknown) {
    console.error("[diskIOWorker] failed to prepare the join log day:", error);
  }
  const length: number = markJoinLogDirty({
    sequence: msg.sequence,
    chatId: msg.chatId,
    day: msg.day,
    record: {
      userId: msg.userId,
      joinedAt: msg.joinedAt,
    },
  });
  joinLogBuffer.receivedThrough = msg.sequence;
  if (length >= FLUSH_MAX_ENTRIES) {
    await flushJoinLogBufferOnSchedule();
    return;
  }
  armDiskIOFlushTimer(joinLogBuffer, FLUSH_INTERVAL_MS, flushJoinLogBufferOnSchedule);
}

/**
 * 刷出待写缓冲后，读取指定群在 `[since, now]` 滚动窗口（跨度不超过 `DAY_MS`）内每名用户的最新入群记录
 * （包含因本机时钟落后跨午夜而留存于内存缓冲中的超前日期条目），并按入群时间升序返回。
 * @param request 包含目标群 ID 与滚动时间窗口边界的读取请求。
 * @returns 窗口内按 `joinedAt` 升序排列的去重入群记录列表。
 */
export async function readJoinLog(
  request: ReadJoinLogRequest
): Promise<readonly JoinLogRecord[]> {
  if (
    !Number.isSafeInteger(request.since) ||
    !Number.isSafeInteger(request.now) ||
    request.since < 0 ||
    request.now < request.since ||
    request.now - request.since > DAY_MS
  ) {
    throw new RangeError("Join log read window must be a safe rolling interval of at most 24 hours.");
  }
  const today: string = getDateKey();
  const preparedFailedKeys: ReadonlySet<string> | null = await ensureCurrentDayPrepared(today);
  const failedKeys: ReadonlySet<string> = preparedFailedKeys ?? await flushJoinLogEntries(today);

  const lastDay: string = getDateKey(request.now);
  const requestedDays: string[] = [];
  for (
    let day: string = getDateKey(request.since);
    day <= lastDay;
    day = shiftDateKey(day, 1)
  ) requestedDays.push(day);
  // 只认本群、本窗口文件的落盘结果。
  for (const day of requestedDays) {
    if (failedKeys.has(fileKey(request.chatId, day))) {
      throw new Error(
        `Failed to flush pending join logs for chat ${request.chatId} on ${day} before reading.`
      );
    }
  }
  const latestByUser: Map<number, JoinLogRecord> = new Map();
  const retainedDays: ReadonlySet<string> = retainedJoinLogDayKeys(today);
  for (const day of requestedDays) {
    if (!retainedDays.has(day)) {
      continue;
    }
    const path: string = joinLogPath(request.chatId, day);
    if (!await Bun.file(path).exists()) continue;
    const cache: JoinLogFileCache =
      await getJoinLogFileCache(request.chatId, day);
    for (const record of cache.latestByUser.values()) {
      if (record.joinedAt < request.since || record.joinedAt > request.now) {
        continue;
      }
      const current: JoinLogRecord | undefined =
        latestByUser.get(record.userId);
      if (current === undefined || record.joinedAt > current.joinedAt) {
        latestByUser.set(record.userId, record);
      }
    }
  }
  // 合并因本机时钟落后跨午夜而留在内存缓冲中的超前日期条目（entry.day > today）。
  for (const entry of joinLogBuffer.entries) {
    if (entry.chatId !== request.chatId || entry.day <= today) continue;
    const record: JoinLogRecord = entry.record;
    if (record.joinedAt < request.since || record.joinedAt > request.now) {
      continue;
    }
    const current: JoinLogRecord | undefined =
      latestByUser.get(record.userId);
    if (current === undefined || record.joinedAt > current.joinedAt) {
      latestByUser.set(record.userId, record);
    }
  }
  const records: JoinLogRecord[] = [...latestByUser.values()];
  records.sort((
    left: JoinLogRecord,
    right: JoinLogRecord
  ): number => left.joinedAt - right.joinedAt);
  return records;
}
