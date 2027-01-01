/**
 * 群级黑名单补扫重试状态机的纯状态核：退避计算、状态推进与最近调度截止归约。
 * 本模块不接触时钟、缓存或 I/O，所有时刻均由调用方显式注入。
 */

import {
  BLOCKLIST_SWEEP_RETRY_INTERVAL_MS,
  BLOCKLIST_SWEEP_RETRY_MAX_INTERVAL_MS,
} from "../consts/antiRaid/blocklist";
import type {
  BlocklistSweepEvent,
  BlocklistSweepTransition,
  ReadonlyBlocklistSweepRecord,
} from "../types/states/blocklistSweep";

/**
 * 按连续失败次数线性放大重扫间隔，并封顶在 `BLOCKLIST_SWEEP_RETRY_MAX_INTERVAL_MS`。
 *
 * @param failedSweeps 当前已累计的连续失败补扫次数。
 * @returns 下一次补扫重试的退避延迟毫秒数。
 */
export function sweepRetryDelayMs(failedSweeps: number): number {
  return Math.min(
    BLOCKLIST_SWEEP_RETRY_INTERVAL_MS * (failedSweeps + 1),
    BLOCKLIST_SWEEP_RETRY_MAX_INTERVAL_MS
  );
}

/**
 * 退避顶到上限后不再自增；该计数只服务于退避延迟计算。
 *
 * @param failedSweeps 当前连续失败补扫次数。
 * @returns 本次失败结算后的新连续失败计数。
 */
export function nextFailedSweeps(failedSweeps: number): number {
  return sweepRetryDelayMs(failedSweeps) >= BLOCKLIST_SWEEP_RETRY_MAX_INTERVAL_MS
    ? failedSweeps
    : failedSweeps + 1;
}

/**
 * 构造无变更的状态推进结果。
 *
 * @returns `changed: false` 的状态推进结果。
 */
function unchanged(): BlocklistSweepTransition {
  return { changed: false };
}

/**
 * 要求未被权限闩锁阻塞的群重新欠一次补扫。
 *
 * @param current 当前群的补扫进度记录；尚未建立记录时为 `undefined`。
 * @param nextRetryAt 下一次允许发起补扫的最早毫秒时间戳。
 * @returns 状态推进结果；已处于权限闩锁时返回未变更。
 */
function applyRequestResweep(
  current: ReadonlyBlocklistSweepRecord | undefined,
  nextRetryAt: number
): BlocklistSweepTransition {
  if (current?.permissionBlocked === true) return unchanged();
  return {
    changed: true,
    next: {
      removalId: current?.removalId ?? null,
      sweptAt: null,
      nextRetryAt,
      resweepRequested: current?.removalId !== null && current?.removalId !== undefined,
      failedSweeps: current?.failedSweeps ?? 0,
      permissionBlocked: false,
    },
  };
}

/**
 * 群级黑名单补扫状态机单步纯推进函数。
 *
 * @param current 当前群的补扫进度记录；尚未建立记录时为 `undefined`。
 * @param event 本次待归约的状态机输入事件。
 * @returns 状态推进结果；无变化时 `changed` 为 `false`，变化时携带下一状态记录。
 */
export function transitionBlocklistSweep(
  current: ReadonlyBlocklistSweepRecord | undefined,
  event: BlocklistSweepEvent
): BlocklistSweepTransition {
  switch (event.type) {
    case "restorePermissionBlocked":
      return {
        changed: true,
        next: {
          removalId: null,
          sweptAt: null,
          nextRetryAt: Math.min(current?.nextRetryAt ?? event.createdAt, event.createdAt),
          resweepRequested: false,
          failedSweeps: Math.max(current?.failedSweeps ?? 0, event.attempts),
          permissionBlocked: true,
        },
      };
    case "restoreActiveSweep":
      if (current?.permissionBlocked === true) return unchanged();
      return {
        changed: true,
        next: {
          removalId: event.removalId,
          sweptAt: null,
          nextRetryAt: event.createdAt,
          resweepRequested: false,
          failedSweeps: event.attempts,
          permissionBlocked: false,
        },
      };
    case "releaseClaim":
      if (current?.removalId !== event.removalId) return unchanged();
      return {
        changed: true,
        next: { ...current, removalId: null },
      };
    case "claim": {
      const failedSweeps: number = current?.failedSweeps ?? 0;
      return {
        changed: true,
        next: {
          removalId: event.removalId,
          sweptAt: null,
          nextRetryAt: event.now + sweepRetryDelayMs(failedSweeps),
          resweepRequested: false,
          failedSweeps,
          permissionBlocked: false,
        },
      };
    }
    case "markResweepRequested":
      if (current === undefined) return unchanged();
      return {
        changed: true,
        next: { ...current, resweepRequested: true },
      };
    case "requestResweep":
      return applyRequestResweep(current, event.nextRetryAt);
    case "attemptFailed":
      return {
        changed: true,
        next: {
          removalId: null,
          sweptAt: null,
          nextRetryAt: event.now + sweepRetryDelayMs(event.failedSweeps),
          resweepRequested: false,
          failedSweeps: nextFailedSweeps(event.failedSweeps),
          permissionBlocked: current?.permissionBlocked === true,
        },
      };
    case "permissionBlocked":
      return {
        changed: true,
        next: current === undefined
          ? {
            removalId: null,
            sweptAt: null,
            nextRetryAt: event.now,
            resweepRequested: false,
            failedSweeps: 0,
            permissionBlocked: true,
          }
          : { ...current, permissionBlocked: true },
      };
    case "permissionRestored":
      if (current?.permissionBlocked !== true) return unchanged();
      return {
        changed: true,
        next: {
          removalId: null,
          sweptAt: null,
          nextRetryAt: event.now,
          resweepRequested: false,
          failedSweeps: 0,
          permissionBlocked: false,
        },
      };
    case "deferReplayedSweep":
      if (current?.removalId !== event.removalId) return unchanged();
      return {
        changed: true,
        next: {
          ...current,
          nextRetryAt: Math.max(
            current.nextRetryAt,
            event.now + sweepRetryDelayMs(current.failedSweeps)
          ),
        },
      };
    case "settleOutcome": {
      if (current?.removalId !== event.removalId) {
        if ((!event.complete || event.targetIsAdmin) && !event.permissionDenied) {
          return applyRequestResweep(
            current,
            event.now + sweepRetryDelayMs(current?.failedSweeps ?? 0)
          );
        }
        return unchanged();
      }
      const stillOwesSweep: boolean = current.resweepRequested || event.targetIsAdmin;
      const completedCleanly: boolean = event.complete && !stillOwesSweep;
      return {
        changed: true,
        next: {
          removalId: null,
          sweptAt: completedCleanly ? event.now : null,
          nextRetryAt: current.nextRetryAt,
          resweepRequested: false,
          failedSweeps: completedCleanly ? 0 : nextFailedSweeps(current.failedSweeps),
          permissionBlocked: current.permissionBlocked,
        },
      };
    }
  }
}

/**
 * 将单条补扫进度归并进当前已知最早重试截止时刻；槽位非空闲（已完成、在途或被权限闩锁阻塞）时原样返回 `earliest`。
 *
 * @param earliest 当前已知最早重试截止时间戳（毫秒），尚无候选时为 `null`。
 * @param progress 单个受管群的补扫进度记录。
 * @returns 更新后的最早重试截止时间戳；仍无空闲候选时为 `null`。
 */
export function reduceEarliestSweepRetryAt(
  earliest: number | null,
  progress: ReadonlyBlocklistSweepRecord
): number | null {
  if (
    progress.sweptAt !== null ||
    progress.removalId !== null ||
    progress.permissionBlocked
  ) {
    return earliest;
  }
  return earliest === null || progress.nextRetryAt < earliest
    ? progress.nextRetryAt
    : earliest;
}
