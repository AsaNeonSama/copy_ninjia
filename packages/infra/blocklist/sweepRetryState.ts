import {
  blocklistSweepState,
  pendingBlockedRemovals,
  unwrittenRemovalDiagnostics,
} from "../../cache/main/blocklist";
import { BLOCKLIST_REMOVAL_REPLAY_ALERT_ATTEMPTS } from "../../consts/antiRaid/blocklist";
import { transitionBlocklistSweep } from "../../states/blocklistSweep";
import type {
  BlocklistRemovalFailure,
  PendingBlockedRemoval,
} from "../../types/blocklist";
import type { BlocklistSweepTransition } from "../../types/states/blocklistSweep";
import { logger } from "../logger";
import { queueBlocklistRemovalWrite } from "./outbox";
import { armBlocklistSweepScheduler } from "./sweepScheduler";

/**
 * 让一个未被权限闩锁的群重新欠一次补扫。
 *
 * @param chatId 目标受管群 ID。
 * @param nextRetryAt 下一次允许发起补扫的最早毫秒时间戳，默认取 `Date.now()`。
 */
export function requestBlocklistResweep(
  chatId: number,
  nextRetryAt: number = Date.now()
): void {
  const transition: BlocklistSweepTransition = transitionBlocklistSweep(
    blocklistSweepState.get(chatId),
    { type: "requestResweep", nextRetryAt }
  );
  if (!transition.changed) return;
  blocklistSweepState.set(chatId, transition.next);
  armBlocklistSweepScheduler();
}

/**
 * 清掉当前 claim、推进失败计数并按退避截止时间重排。
 *
 * @param chatId 目标受管群 ID。
 * @param failedSweeps 本次失败前的连续失败补扫次数。
 * @param now 当前毫秒时间戳。
 */
export function noteSweepAttemptFailed(
  chatId: number,
  failedSweeps: number,
  now: number
): void {
  const transition: BlocklistSweepTransition = transitionBlocklistSweep(
    blocklistSweepState.get(chatId),
    { type: "attemptFailed", failedSweeps, now }
  );
  if (transition.changed) blocklistSweepState.set(chatId, transition.next);
  armBlocklistSweepScheduler();
}

/**
 * 更新任务内存诊断并记入 unwrittenRemovalDiagnostics；首次达到告警阈值时记录错误日志。
 *
 * @param removalId 待更新诊断的待踢任务编号。
 * @param chatId 任务所属群 ID。
 * @param failure 本次失败原因分类。
 * @returns 任务仍在镜像中且已更新诊断时返回 `true`，任务不存在时返回 `false`。
 */
export function updatePendingRemovalFailure(
  removalId: number,
  chatId: number,
  failure: BlocklistRemovalFailure
): boolean {
  const pending: PendingBlockedRemoval | undefined =
    pendingBlockedRemovals.get(removalId);
  if (pending === undefined) return false;
  if (pending.attempts < Number.MAX_SAFE_INTEGER) pending.attempts++;
  pending.lastFailure = failure;
  unwrittenRemovalDiagnostics.add(removalId);
  if (pending.attempts === BLOCKLIST_REMOVAL_REPLAY_ALERT_ATTEMPTS) {
    logger.error(
      "Blocklist removal failed repeatedly; retaining durable outbox entry until completion or authoritative cancellation.",
      { removalId, chatId, attempts: pending.attempts }
    );
  }
  return true;
}

/**
 * 更新任务诊断；首次置为 missing-permission 或达到告警阈值时立即投递行写入。
 *
 * @param removalId 待记录失败的待踢任务编号。
 * @param chatId 任务所属群 ID。
 * @param failure 本次失败原因分类。
 */
export function recordPendingRemovalFailure(
  removalId: number,
  chatId: number,
  failure: BlocklistRemovalFailure
): void {
  const pending: PendingBlockedRemoval | undefined =
    pendingBlockedRemovals.get(removalId);
  if (pending === undefined) return;
  const permissionMarked: boolean =
    failure === "missing-permission" &&
    pending.lastFailure !== "missing-permission";
  updatePendingRemovalFailure(removalId, chatId, failure);
  if (
    !permissionMarked &&
    pending.attempts !== BLOCKLIST_REMOVAL_REPLAY_ALERT_ATTEMPTS
  ) {
    return;
  }
  if (!queueBlocklistRemovalWrite(removalId)) {
    logger.error("Failed to queue blocklist removal retry state.", { removalId, chatId });
  }
}
