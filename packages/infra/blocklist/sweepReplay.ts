import {
  blockedMemberRemoverHolder,
  blocklistSweepPages,
  blocklistSweepState,
  pendingBlockedRemovals,
} from "../../cache/main/blocklist";
import {
  sweepRetryDelayMs,
  transitionBlocklistSweep,
} from "../../states/blocklistSweep";
import type {
  BlocklistSweepRecord,
  RemoveBlockedMembersParams,
} from "../../types/blocklist";
import type { IdentityIdPage } from "../../types/identityStorage";
import type { BlocklistSweepTransition } from "../../types/states/blocklistSweep";
import { logger } from "../logger";
import {
  hasAnyBlockedIdentity,
  readIdentitySweepPage,
} from "../identityStorage";
import { materializeRemovalParams } from "./outbox";
import {
  noteSweepAttemptFailed,
  recordPendingRemovalFailure,
  requestBlocklistResweep,
  updatePendingRemovalFailure,
} from "./sweepRetryState";

/**
 * 权限恢复后只重投该群冻结的秒踢/广告批次，补扫由新一轮重新登记。
 *
 * @param chatId 封禁权限已恢复的受管群 ID。
 */
export function replayPendingBlockedRemovalsForChat(chatId: number): void {
  const removals: RemoveBlockedMembersParams[] = [];
  for (const pending of pendingBlockedRemovals.values()) {
    if (
      pending.params.chatId !== chatId ||
      pending.params.probeMembership
    ) {
      continue;
    }
    const params: RemoveBlockedMembersParams | undefined =
      materializeRemovalParams(pending.params);
    if (params !== undefined) removals.push(params);
  }
  if (removals.length === 0) return;
  void blockedMemberRemoverHolder.current(removals).catch(
    (error: unknown): void => {
      logger.error(
        "Failed to replay permission-blocked removal batches:",
        { chatId, batchCount: removals.length },
        error
      );
      rearmSweepAfterFailedReplay([chatId]);
    }
  );
}

/**
 * 补扫任务 `removalId` 仍是该群当前补扫进度时，释放其分页认领、记一次 `delivery-boundary` 失败并按退避重排补扫。
 *
 * @param chatId 受管群 ID。
 * @param removalId 本次重投关联的补扫任务编号。
 * @returns 该任务仍是当前补扫进度并已释放时返回 `true`；进度已被更新任务取代时返回 `false`。
 */
function releaseReplayedSweepClaim(chatId: number, removalId: number): boolean {
  const progress: BlocklistSweepRecord | undefined = blocklistSweepState.get(chatId);
  if (progress?.removalId !== removalId) return false;
  blocklistSweepPages.delete(removalId);
  recordPendingRemovalFailure(removalId, chatId, "delivery-boundary");
  noteSweepAttemptFailed(chatId, progress.failedSweeps, Date.now());
  return true;
}

/**
 * durable 重投交接失败后，让涉及的群重新欠一次全名单补扫。
 *
 * @param chatIds 重投失败涉及的受管群 ID 可迭代集合。
 * @param sweepRemovalIds 各群在本次重投中关联的补扫任务编号映射（键为 `chatId`，值为 `removalId`）。
 */
function rearmSweepAfterFailedReplay(
  chatIds: Iterable<number>,
  sweepRemovalIds: ReadonlyMap<number, number> = new Map()
): void {
  for (const chatId of chatIds) {
    const sweepRemovalId: number | undefined = sweepRemovalIds.get(chatId);
    if (sweepRemovalId !== undefined && releaseReplayedSweepClaim(chatId, sweepRemovalId)) {
      continue;
    }
    requestBlocklistResweep(
      chatId,
      Date.now() + sweepRetryDelayMs(blocklistSweepState.get(chatId)?.failedSweeps ?? 0)
    );
  }
}

/**
 * Anti-Raid Worker 重建后重投全部未销账任务。
 *
 * @param countPreviousAttempt 为 `true` 时将重投前的一轮计入任务失败尝试次数（记为 `worker-restarted`）。
 */
export function replayPendingBlockedRemovals(
  countPreviousAttempt: boolean = true
): void {
  void replayPendingBlockedRemovalsAsync(countPreviousAttempt);
}

/**
 * 异步执行全部未销账黑名单处置任务的重投。
 *
 * @param countPreviousAttempt 为 `true` 时将重投前的一轮计入任务失败尝试次数。
 */
async function replayPendingBlockedRemovalsAsync(
  countPreviousAttempt: boolean
): Promise<void> {
  const removals: RemoveBlockedMembersParams[] = [];
  const replayedChatIds: Set<number> = new Set<number>();
  const deferredSweepChatIds: Set<number> = new Set<number>();
  const replayedSweepRemovalIds: Map<number, number> = new Map();
  const deferredSweepRemovalIds: Map<number, number> = new Map();
  let page: IdentityIdPage = { ids: [], nextCursor: null, done: true };
  blocklistSweepPages.clear();
  try {
    if (hasAnyBlockedIdentity()) page = await readIdentitySweepPage("blocklist", null);
  } catch (error: unknown) {
    logger.error(
      "Failed to read the first blocklist ID page for pending removal replay:",
      error
    );
  }
  for (const [removalId, pending] of [...pendingBlockedRemovals]) {
    if (
      blocklistSweepState.get(pending.params.chatId)?.permissionBlocked === true
    ) {
      continue;
    }
    const blockedIds: readonly number[] = pending.params.probeMembership
      ? page.ids
      : [];
    const params: RemoveBlockedMembersParams | undefined =
      materializeRemovalParams(pending.params, blockedIds);
    if (params === undefined) {
      if (pending.params.probeMembership) {
        deferredSweepChatIds.add(pending.params.chatId);
        deferredSweepRemovalIds.set(pending.params.chatId, removalId);
      }
      continue;
    }
    if (countPreviousAttempt) {
      updatePendingRemovalFailure(
        removalId,
        pending.params.chatId,
        "worker-restarted"
      );
    }
    if (pending.params.probeMembership) {
      const deferred: BlocklistSweepTransition = transitionBlocklistSweep(
        blocklistSweepState.get(pending.params.chatId),
        {
          type: "deferReplayedSweep",
          removalId,
          now: Date.now(),
        }
      );
      if (deferred.changed) {
        blocklistSweepState.set(pending.params.chatId, deferred.next);
        replayedSweepRemovalIds.set(pending.params.chatId, removalId);
      }
      blocklistSweepPages.set(removalId, {
        chatId: pending.params.chatId,
        nextCursor: page.nextCursor,
        done: page.done,
        awaitingAck: true,
      });
    }
    removals.push(params);
    replayedChatIds.add(pending.params.chatId);
  }
  if (deferredSweepChatIds.size > 0) {
    rearmSweepAfterFailedReplay(
      deferredSweepChatIds,
      deferredSweepRemovalIds
    );
  }
  if (removals.length === 0) return;
  let deliveredRemovalIds: ReadonlySet<number>;
  try {
    deliveredRemovalIds = await blockedMemberRemoverHolder.current(removals);
  } catch (error: unknown) {
    logger.error(
      "Failed to replay blocklist removal batches:",
      { batchCount: removals.length },
      error
    );
    rearmSweepAfterFailedReplay(replayedChatIds, replayedSweepRemovalIds);
    return;
  }
  let undeliveredSweepCount: number = 0;
  for (const [chatId, removalId] of replayedSweepRemovalIds) {
    if (!deliveredRemovalIds.has(removalId) && releaseReplayedSweepClaim(chatId, removalId)) {
      undeliveredSweepCount++;
    }
  }
  if (undeliveredSweepCount > 0) {
    logger.error(
      "Blocklist replay withheld sweep batches; undelivered sweeps stay in durable outbox and were rescheduled.",
      {
        batchCount: removals.length,
        undeliveredSweepCount,
      }
    );
  }
}
