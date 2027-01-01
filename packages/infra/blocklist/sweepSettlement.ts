/**
 * 黑名单补扫权限闩锁与整批处置终局结算：权限拒绝置锁、权限恢复重投，以及回执销账与退避更新。
 */

import {
  blocklistSweepSchedulerState,
  blocklistSweepState,
  pendingBlockedRemovals,
} from "../../cache/main/blocklist";
import { transitionBlocklistSweep } from "../../states/blocklistSweep";
import { logger } from "../logger";
import { queueBlocklistRemovalWrite } from "./outbox";
import { replayPendingBlockedRemovalsForChat } from "./sweepReplay";
import { recordPendingRemovalFailure } from "./sweepRetryState";
import { armBlocklistSweepScheduler } from "./sweepScheduler";
import type { BlockedMembersRemovedEvent } from "../../types/antiRaid/events";
import type { BlocklistSweepRecord } from "../../types/blocklist";
import type { BlocklistSweepTransition } from "../../types/states/blocklistSweep";

/**
 * 记录群缺少封禁权限并置位权限闩锁；指名批次直接销账，补扫批次标记为 missing-permission。
 *
 * @param chatId 缺少封禁权限的群 ID。
 * @param removalId 触发权限拒绝回执的待踢任务编号。
 */
function notePermissionBlocked(chatId: number, removalId: number): void {
  const progress: BlocklistSweepRecord | undefined = blocklistSweepState.get(chatId);
  if (progress?.permissionBlocked !== true) {
    logger.error(
      "Blocklist removal is blocked by missing ban rights; waiting for permission changes.",
      { removalId, chatId }
    );
  }
  if (pendingBlockedRemovals.get(removalId)?.params.probeMembership === false) {
    pendingBlockedRemovals.delete(removalId);
    if (!queueBlocklistRemovalWrite(removalId)) {
      logger.error("Failed to queue permission-blocked blocklist removal cleanup.", { removalId, chatId });
    }
  } else {
    recordPendingRemovalFailure(removalId, chatId, "missing-permission");
  }
  const blocked: BlocklistSweepTransition = transitionBlocklistSweep(progress, {
    type: "permissionBlocked",
    now: Date.now(),
  });
  if (blocked.changed) blocklistSweepState.set(chatId, blocked.next);
  armBlocklistSweepScheduler();
}

/**
 * 观测到封禁权限恢复时解除群权限闩锁、重排补扫调度并重投冻结批次。
 *
 * @param chatId 被观测到权限变更的群 ID。
 * @param canRestrict 机器人当前是否具备封禁/限制成员权限。
 */
export function noteBanPermissionObserved(chatId: number, canRestrict: boolean): void {
  if (!canRestrict) return;
  const restored: BlocklistSweepTransition = transitionBlocklistSweep(
    blocklistSweepState.get(chatId),
    { type: "permissionRestored", now: Date.now() }
  );
  if (!restored.changed) return;
  logger.info("Ban rights restored; re-arming blocklist sweep.", { chatId });
  blocklistSweepState.set(chatId, restored.next);
  armBlocklistSweepScheduler();
  replayPendingBlockedRemovalsForChat(chatId);
}

/**
 * 结算整批处置结果：销账、置位权限闩锁或记录失败，并更新群补扫状态与调度器。
 *
 * @param event Anti-Raid Worker 上报的黑名单成员处置完成事件。
 */
export function settleRemovalOutcome(event: BlockedMembersRemovedEvent): void {
  if (
    !pendingBlockedRemovals.has(event.removalId) &&
    !blocklistSweepState.has(event.chatId)
  ) {
    return;
  }
  if (event.complete) {
    if (
      pendingBlockedRemovals.delete(event.removalId) &&
      !queueBlocklistRemovalWrite(event.removalId)
    ) {
      logger.error("Failed to queue completed blocklist removal cleanup.", {
        removalId: event.removalId,
        chatId: event.chatId,
      });
    }
  } else if (event.permissionDenied === true) {
    notePermissionBlocked(event.chatId, event.removalId);
  } else {
    const summary: string = "Blocklist removal did not fully settle; it will be retried.";
    if (blocklistSweepSchedulerState.accepting) {
      logger.error(summary, { removalId: event.removalId, chatId: event.chatId });
    } else {
      logger.info(summary, { removalId: event.removalId, chatId: event.chatId });
    }
    recordPendingRemovalFailure(event.removalId, event.chatId, "side-effect-incomplete");
  }

  const settled: BlocklistSweepTransition = transitionBlocklistSweep(
    blocklistSweepState.get(event.chatId),
    {
      type: "settleOutcome",
      removalId: event.removalId,
      complete: event.complete,
      permissionDenied: event.permissionDenied === true,
      targetIsAdmin: event.targetIsAdmin === true,
      now: Date.now(),
    }
  );
  if (settled.changed) blocklistSweepState.set(event.chatId, settled.next);
  armBlocklistSweepScheduler();
}
