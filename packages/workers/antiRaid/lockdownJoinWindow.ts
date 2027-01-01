/**
 * 入群滑动窗口计数与私密模式重触发冷却（Anti-Raid Worker 侧）：
 * 维护每群最近 `JOIN_WINDOW_MS` 内的有界入群时间戳窗口、静默清理计时器与异常作废后的冷却抑制。
 */
import type { AtmosphereTexts } from "../../types/atmosphere";
import {
  ANTI_RAID_PER_MINUTE_LIMIT,
  JOIN_WINDOW_CAPACITY,
  JOIN_WINDOW_MS,
  LOCKDOWN_MS,
} from "../../consts/antiRaid/lockdown";
import {
  joinWindows,
  lockdownRetriggerCooldowns,
} from "../../cache/workers/antiRaid/lockdown";
import { TimestampDeque } from "../../libs/timestampDeque";
import type { JoinWindow } from "../../types/antiRaid/internal";
import type { LockdownAbandonReason } from "../../types/states/lockdown";
import { logger } from "../../infra/logger";
import { MINUTE_MS, SECOND_MS } from "../../consts/time";

/**
 * 生成超过入群阈值时的封锁公告。
 * @param joinCount 窗口内统计到的入群人数；恢复场景未知时为 undefined。
 * @param atmosphere 当前群风格文案表。
 * @returns 私密模式开启公告正文。
 */
export function lockdownAnnouncementText(joinCount: number | undefined, atmosphere: AtmosphereTexts): string {
  const influx: string = joinCount === undefined
    ? atmosphere.NOTICE_TEXTS.lockdownInfluxUnknown
    : atmosphere.NOTICE_TEXTS.lockdownInflux(JOIN_WINDOW_MS / SECOND_MS, joinCount);
  return atmosphere.NOTICE_TEXTS.lockdownStarted(influx, LOCKDOWN_MS / MINUTE_MS);
}

/**
 * 丢弃某群的入群滑窗与静默清理计时器；重新计数从零开始。
 * @param chatId 群组 ID。
 */
export function clearJoinWindow(chatId: number): void {
  const window: JoinWindow | undefined = joinWindows.get(chatId);
  if (window === undefined) return;
  if (window.resetTimeout !== undefined) clearTimeout(window.resetTimeout);
  joinWindows.delete(chatId);
}

/**
 * 每群保留单颗静默清理 timer：持续入群只更新 expiresAt，旧 timer 到点后若
 * 仍未静默，再按剩余时间续排。
 * @param chatId 群组 ID。
 * @param window 该群的入群滑动窗口条目。
 * @param delayMs 距离下次检查的等待毫秒数。
 */
function scheduleJoinWindowCleanup(
  chatId: number,
  window: JoinWindow,
  delayMs: number
): void {
  window.resetTimeout = setTimeout((): void => {
    if (joinWindows.get(chatId) !== window) return;
    const remainingMs: number = window.expiresAt - Date.now();
    if (remainingMs > 0) {
      scheduleJoinWindowCleanup(chatId, window, remainingMs);
      return;
    }
    window.resetTimeout = undefined;
    joinWindows.delete(chatId);
  }, delayMs);
  window.resetTimeout.unref();
}

/**
 * 冷却是否仍然生效；到期条目就地删除。
 * @param chatId 群组 ID。
 * @param now 当前毫秒时间戳。
 * @returns 仍处于重触发冷却期内时返回 true；未设冷却或已过期时返回 false。
 */
function joinWindowCoolingDown(chatId: number, now: number): boolean {
  const until: number | undefined = lockdownRetriggerCooldowns.get(chatId);
  if (until === undefined) return false;
  if (now < until) return true;
  lockdownRetriggerCooldowns.delete(chatId);
  return false;
}

/**
 * 清理已过期的私密模式重触发冷却条目；仍处于冷却期的群保持原截止时间不变。
 * @param now 当前毫秒时间戳，默认取 `Date.now()`。
 */
export function sweepLockdownRetriggerCooldowns(now: number = Date.now()): void {
  for (const [cooledChatId, until] of lockdownRetriggerCooldowns) {
    if (now >= until) lockdownRetriggerCooldowns.delete(cooledChatId);
  }
}

/**
 * 开始某群的重触发冷却：立即释放该群的计数窗口；写入时顺带清理其余过期冷却项。
 * @param chatId 群组 ID。
 * @param durationMs 重触发冷却持续毫秒数。
 */
function suppressJoinWindowRetrigger(chatId: number, durationMs: number): void {
  const now: number = Date.now();
  clearJoinWindow(chatId);
  sweepLockdownRetriggerCooldowns(now);
  lockdownRetriggerCooldowns.set(chatId, now + durationMs);
}

/**
 * 作废私密模式意图，并在冷却期内阻止相同系统故障反复触发。
 * @param chatId 群组 ID。
 * @param reason 作废私密模式意图的原因。
 * @param durationMs 重触发冷却持续毫秒数。
 */
export function beginLockdownRetriggerCooldown(
  chatId: number,
  reason: LockdownAbandonReason,
  durationMs: number
): void {
  suppressJoinWindowRetrigger(chatId, durationMs);
  logger.error(
    "Anti-raid lockdown was abandoned; suppressing new lockdown triggers there while keeping per-member join verification unaffected.",
    { chatId, reason, suppressionMinutes: durationMs / MINUTE_MS }
  );
}

/**
 * 记录一次已确认的新成员加入。返回超过阈值时用于状态机的保守计数；未超过、
 * 或仍在作废冷却期时返回 undefined。
 *
 * 每群最多保留 JOIN_WINDOW_CAPACITY 个时间戳。超出时覆盖最早项，并用
 * overflowThrough 记住被覆盖数据尚未全部过期；异步撤销无法确认被覆盖项身份时
 * 保持 fail-safe 饱和，直到该时间段退出窗口。
 * @param chatId 群组 ID。
 * @param now 入群观察毫秒时间戳。
 * @returns 超过每分钟入群阈值时返回保守入群人数；未超过阈值或处于冷却期时返回 undefined。
 */
export function recordJoinWindow(chatId: number, now: number): number | undefined {
  if (joinWindowCoolingDown(chatId, now)) return undefined;
  let window: JoinWindow | undefined = joinWindows.get(chatId);
  if (window === undefined) {
    window = {
      timestamps: new TimestampDeque(JOIN_WINDOW_CAPACITY, JOIN_WINDOW_CAPACITY),
      overflowThrough: undefined,
      expiresAt: now + JOIN_WINDOW_MS,
      resetTimeout: undefined,
    };
    joinWindows.set(chatId, window);
    scheduleJoinWindowCleanup(chatId, window, JOIN_WINDOW_MS);
  } else {
    window.expiresAt = now + JOIN_WINDOW_MS;
  }

  window.timestamps.trim(JOIN_WINDOW_MS, now);
  if (
    window.overflowThrough !== undefined &&
    (
      window.overflowThrough > now ||
      window.overflowThrough <= now - JOIN_WINDOW_MS
    )
  ) {
    window.overflowThrough = undefined;
  }
  const replacedAt: number | undefined = window.timestamps.pushReplacingOldest(now);
  if (replacedAt !== undefined) window.overflowThrough = replacedAt;
  const joinCount: number = window.overflowThrough === undefined
    ? window.timestamps.size
    : Math.max(window.timestamps.size, JOIN_WINDOW_CAPACITY);
  return joinCount > ANTI_RAID_PER_MINUTE_LIMIT ? joinCount : undefined;
}

/**
 * 按入群时压进窗口的 `joinedAt` 时间戳精确移除一次已计入的入群记录；若已被硬顶覆盖则保留 `overflowThrough` 饱和判定直至窗口滑过。
 * @param chatId 群组 ID。
 * @param joinedAt 入群时记录的毫秒时间戳。
 */
export function retractJoinWindow(chatId: number, joinedAt: number): void {
  joinWindows.get(chatId)?.timestamps.removeValue(joinedAt);
}

/** Worker 停止时释放全部入群窗口 timer、窗口与重触发冷却。 */
export function stopJoinWindowRuntime(): void {
  for (const window of joinWindows.values()) {
    if (window.resetTimeout !== undefined) clearTimeout(window.resetTimeout);
  }
  joinWindows.clear();
  lockdownRetriggerCooldowns.clear();
}
