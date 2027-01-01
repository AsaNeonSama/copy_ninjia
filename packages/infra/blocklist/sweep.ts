/**
 * 黑名单补扫的主线程准备与分页派发状态机：claim 准备、批量投递、游标推进与回执入口；
 * 权限闩锁与终局结算拆分在 `./sweepSettlement.ts`，参见 docs/cn/04-invariants.md。
 */

import {
  blockedMemberRemoverHolder,
  blocklistSweepPages,
  blocklistSweepState,
  pendingBlockedRemovals,
} from "../../cache/main/blocklist";
import { logger } from "../logger";
import { getChatStateCache } from "../chatStateStorage";
import {
  hasAnyBlockedIdentity,
  readIdentitySweepPage,
} from "../identityStorage";
import {
  armBlocklistSweepScheduler,
  initBlocklistSweepScheduler as initSweepScheduler,
} from "./sweepScheduler";
import { canClaimSweep, isManagedAdminChat } from "./sweepEligibility";
import {
  forgetSupersededChatSweepBatches,
  materializeRemovalParams,
  trackBlockedRemoval,
} from "./outbox";
import { settleRemovalOutcome } from "./sweepSettlement";
import { transitionBlocklistSweep } from "../../states/blocklistSweep";
import type { BlockedMembersRemovedEvent } from
  "../../types/antiRaid/events";
import type {
  BlocklistSweepPageState,
  BlocklistSweepRecord,
  PendingBlockedRemoval,
  RemoveBlockedMembersParams,
} from "../../types/blocklist";
import type { ChatState } from "../../types/chatState";
import type { IdentityIdPage } from "../../types/identityStorage";
import type { BlocklistSweepTransition } from "../../types/states/blocklistSweep";
import {
  noteSweepAttemptFailed,
  recordPendingRemovalFailure,
} from "./sweepRetryState";

export { requestBlocklistResweep } from "./sweepRetryState";
export { replayPendingBlockedRemovals } from "./sweepReplay";
export { quiesceBlocklistSweepScheduler } from "./sweepScheduler";
export { noteBanPermissionObserved } from "./sweepSettlement";

/** 以当前墙钟时间触发一次受管群黑名单补扫的调度回调。 */
const runScheduledBlocklistSweep: () => Promise<void> = (): Promise<void> =>
  sweepManagedBlocklistChats(Date.now());

/** 启动恢复完成后初始化补扫调度器。 */
export function initBlocklistSweepScheduler(): void {
  initSweepScheduler(runScheduledBlocklistSweep);
}

/** 已登记群级补扫 claim 与首张游标页的准备上下文。 */
interface PreparedBlocklistSweep {
  chatId: number;
  params: RemoveBlockedMembersParams;
  failedSweeps: number;
  now: number;
}

/**
 * 为指定群建立补扫 claim 并登记首张游标页状态；不满足资格或登记失败时返回 null。
 *
 * @param chatId 目标受管群 ID。
 * @param now 当前毫秒时间戳。
 * @param page 首张黑名单 ID 游标页。
 * @returns 已登记 claim 的补扫准备上下文；不满足 claim 资格或登记失败时返回 `null`。
 */
function prepareBlocklistSweep(
  chatId: number,
  now: number,
  page: IdentityIdPage
): PreparedBlocklistSweep | null {
  const progress: BlocklistSweepRecord | undefined = blocklistSweepState.get(chatId);
  if (!canClaimSweep(progress, now)) return null;
  if (!hasAnyBlockedIdentity()) return null;
  const failedSweeps: number = progress?.failedSweeps ?? 0;
  let params: RemoveBlockedMembersParams;
  try {
    params = trackBlockedRemoval({ chatId, probeMembership: true }, page.ids);
  } catch (error: unknown) {
    logger.error("Failed to queue blocklist sweep:", { chatId }, error);
    noteSweepAttemptFailed(chatId, failedSweeps, now);
    return null;
  }
  forgetSupersededChatSweepBatches(chatId, params.removalId);
  const claimed: BlocklistSweepTransition = transitionBlocklistSweep(progress, {
    type: "claim",
    removalId: params.removalId,
    now,
  });
  if (claimed.changed) blocklistSweepState.set(chatId, claimed.next);
  blocklistSweepPages.set(params.removalId, {
    chatId,
    nextCursor: page.nextCursor,
    done: page.done,
    awaitingAck: true,
  });
  armBlocklistSweepScheduler();
  return { chatId, params, failedSweeps, now };
}

/**
 * 补扫批次投递失败或未被投出时作废仍由其占用的 claim、记录诊断并推进退避。
 *
 * @param sweeps 本轮已建立 claim 但投递失败或未被投出的补扫批次列表。
 * @returns 实际释放 claim 并推进退避的补扫批次条数。
 */
function abandonPreparedSweeps(sweeps: readonly PreparedBlocklistSweep[]): number {
  let abandonedCount: number = 0;
  for (const sweep of sweeps) {
    if (
      blocklistSweepState.get(sweep.chatId)?.removalId ===
      sweep.params.removalId
    ) {
      recordPendingRemovalFailure(
        sweep.params.removalId,
        sweep.chatId,
        "delivery-boundary"
      );
      blocklistSweepPages.delete(sweep.params.removalId);
      noteSweepAttemptFailed(
        sweep.chatId,
        sweep.failedSweeps,
        sweep.now
      );
      abandonedCount++;
    }
  }
  return abandonedCount;
}

/**
 * 将已准备好的补扫批次统一交给执行回调投递；投递失败或部分/全部批次未投出时回退对应 claim 并推进退避。
 *
 * @param sweeps 待投递给 Anti-Raid Worker 的补扫批次列表。
 */
async function deliverPreparedSweeps(
  sweeps: readonly PreparedBlocklistSweep[]
): Promise<void> {
  if (sweeps.length === 0) return;
  let deliveredRemovalIds: ReadonlySet<number>;
  try {
    deliveredRemovalIds = await blockedMemberRemoverHolder.current(
      sweeps.map((sweep: PreparedBlocklistSweep): RemoveBlockedMembersParams =>
        sweep.params
      )
    );
  } catch (error: unknown) {
    abandonPreparedSweeps(sweeps);
    throw error;
  }
  const undeliveredSweeps: PreparedBlocklistSweep[] = sweeps.filter(
    (sweep: PreparedBlocklistSweep): boolean =>
      !deliveredRemovalIds.has(sweep.params.removalId)
  );
  if (undeliveredSweeps.length === 0) return;
  const abandonedCount: number = abandonPreparedSweeps(undeliveredSweeps);
  if (abandonedCount === 0) return;
  logger.error(
    "Blocklist sweep delivery withheld batches; undelivered batches stay in durable outbox and sweeps were rescheduled.",
    { chatCount: sweeps.length, undeliveredChatCount: abandonedCount }
  );
}

/**
 * 对单个受管群触发一次黑名单补扫。
 *
 * @param chatId 目标受管群 ID。
 * @param now 当前毫秒时间戳，默认取 `Date.now()`。
 */
export async function sweepBlockedMembers(
  chatId: number,
  now: number = Date.now()
): Promise<void> {
  try {
    if (!canClaimSweep(blocklistSweepState.get(chatId), now)) return;
    let page: IdentityIdPage;
    try {
      page = hasAnyBlockedIdentity()
        ? await readIdentitySweepPage("blocklist", null)
        : { ids: [], nextCursor: null, done: true };
    } catch (error: unknown) {
      const progress: BlocklistSweepRecord | undefined = blocklistSweepState.get(chatId);
      if (canClaimSweep(progress, now)) noteSweepAttemptFailed(chatId, progress?.failedSweeps ?? 0, now);
      throw error;
    }
    const sweep: PreparedBlocklistSweep | null = page.ids.length === 0
      ? null
      : prepareBlocklistSweep(chatId, now, page);
    if (sweep === null) return;
    await deliverPreparedSweeps([sweep]);
  } finally {
    armBlocklistSweepScheduler();
  }
}

/**
 * 黑名单页读取失败时，将本轮满足补扫资格的受管群统一推进一次失败退避。
 *
 * @param now 当前毫秒时间戳。
 */
function deferManagedBlocklistSweeps(now: number): void {
  for (const [chatId, state] of getChatStateCache()) {
    const chatState: ChatState = state;
    if (!isManagedAdminChat(chatState)) continue;
    const progress: BlocklistSweepRecord | undefined = blocklistSweepState.get(chatId);
    if (!canClaimSweep(progress, now)) continue;
    noteSweepAttemptFailed(chatId, progress?.failedSweeps ?? 0, now);
  }
}

/**
 * 判断当前是否至少存在一个可建立补扫 claim 的受管群。
 *
 * @param now 当前毫秒时间戳。
 * @returns 存在至少一个可建立补扫 claim 的受管群时返回 `true`，否则返回 `false`。
 */
function hasClaimableManagedChat(now: number): boolean {
  for (const [chatId, state] of getChatStateCache()) {
    const chatState: ChatState = state;
    if (!isManagedAdminChat(chatState)) continue;
    if (canClaimSweep(blocklistSweepState.get(chatId), now)) return true;
  }
  return false;
}

/**
 * 对全部满足资格的受管群合并发起一轮黑名单补扫。
 *
 * @param now 当前毫秒时间戳，默认取 `Date.now()`。
 */
export async function sweepManagedBlocklistChats(
  now: number = Date.now()
): Promise<void> {
  try {
    if (!hasAnyBlockedIdentity()) return;
    if (!hasClaimableManagedChat(now)) return;
    let page: IdentityIdPage;
    try {
      page = await readIdentitySweepPage("blocklist", null);
    } catch (error: unknown) {
      logger.error("Failed to read the first blocklist ID page for the managed chat sweep:", error);
      deferManagedBlocklistSweeps(now);
      return;
    }
    if (page.ids.length === 0) return;
    const sweeps: PreparedBlocklistSweep[] = [];
    for (const [chatId, state] of getChatStateCache()) {
      const chatState: ChatState = state;
      if (!isManagedAdminChat(chatState)) continue;
      const sweep: PreparedBlocklistSweep | null =
        prepareBlocklistSweep(chatId, now, page);
      if (sweep !== null) sweeps.push(sweep);
    }
    await deliverPreparedSweeps(sweeps);
  } finally {
    armBlocklistSweepScheduler();
  }
}

/**
 * 读取并投递同一补扫任务的下一张游标页；失败时释放 claim 并推进退避。
 *
 * @param chatId 目标受管群 ID。
 * @param removalId 当前补扫任务编号。
 * @param afterId 上一页末尾的黑名单身份 ID 游标。
 */
async function continueBlocklistSweep(
  chatId: number,
  removalId: number,
  afterId: number
): Promise<void> {
  try {
    const page: IdentityIdPage = await readIdentitySweepPage("blocklist", afterId);
    const progress: BlocklistSweepRecord | undefined =
      blocklistSweepState.get(chatId);
    const pending: PendingBlockedRemoval | undefined =
      pendingBlockedRemovals.get(removalId);
    if (
      progress?.removalId !== removalId ||
      pending?.params.probeMembership !== true
    ) {
      blocklistSweepPages.delete(removalId);
      return;
    }
    if (page.ids.length === 0) {
      blocklistSweepPages.delete(removalId);
      settleRemovalOutcome({
        type: "blockedMembersRemoved",
        chatId,
        removalId,
        complete: true,
        permissionDenied: false,
        targetIsAdmin: false,
        participantInvalidUserIds: [],
        settledUserIds: [],
      });
      return;
    }
    const params: RemoveBlockedMembersParams | undefined =
      materializeRemovalParams(pending.params, page.ids);
    if (params === undefined) {
      throw new Error(`Blocklist sweep page for removal ${removalId} has no target.`);
    }
    blocklistSweepPages.set(removalId, {
      chatId,
      nextCursor: page.nextCursor,
      done: page.done,
      awaitingAck: true,
    });
    await deliverPreparedSweeps([{
      chatId,
      params,
      failedSweeps: progress.failedSweeps,
      now: Date.now(),
    }]);
  } catch (error: unknown) {
    const progress: BlocklistSweepRecord | undefined =
      blocklistSweepState.get(chatId);
    if (progress?.removalId === removalId) {
      recordPendingRemovalFailure(removalId, chatId, "delivery-boundary");
      blocklistSweepPages.delete(removalId);
      noteSweepAttemptFailed(chatId, progress.failedSweeps, Date.now());
    }
    logger.error(
      "Failed to continue blocklist sweep:",
      { removalId, chatId },
      error
    );
  }
}

/**
 * 处理 Anti-Raid Worker 的黑名单处置回执：推进分页补扫或结算整批任务。
 *
 * @param event Anti-Raid Worker 上报的黑名单成员处置完成事件。
 */
export function settleBlockedRemoval(event: BlockedMembersRemovedEvent): void {
  if (advanceSweepPage(event)) return;
  settleRemovalOutcome(event);
}

/**
 * 处理分页补扫的非末页回执并触发下一页拉取；无需继续分页时返回 false。
 *
 * @param event Anti-Raid Worker 上报的黑名单成员处置完成事件。
 * @returns 已作为非末页补扫回执消费（或因重复/缺游标终止）时返回 `true`；需进入整批终局结算时返回 `false`。
 */
function advanceSweepPage(event: BlockedMembersRemovedEvent): boolean {
  const page: BlocklistSweepPageState | undefined =
    blocklistSweepPages.get(event.removalId);
  const currentProgress: BlocklistSweepRecord | undefined =
    blocklistSweepState.get(event.chatId);
  if (page === undefined || currentProgress?.removalId !== event.removalId) return false;
  if (!page.awaitingAck) return true;
  if (!event.complete || page.done) {
    blocklistSweepPages.delete(event.removalId);
    return false;
  }
  if (event.targetIsAdmin === true) {
    const marked: BlocklistSweepTransition = transitionBlocklistSweep(currentProgress, {
      type: "markResweepRequested",
    });
    if (marked.changed) blocklistSweepState.set(event.chatId, marked.next);
  }
  if (page.nextCursor === null) {
    blocklistSweepPages.delete(event.removalId);
    recordPendingRemovalFailure(
      event.removalId,
      event.chatId,
      "delivery-boundary"
    );
    noteSweepAttemptFailed(
      event.chatId,
      currentProgress.failedSweeps,
      Date.now()
    );
    logger.error(
      "Non-final blocklist sweep is missing its next cursor.",
      { removalId: event.removalId, chatId: event.chatId }
    );
    return true;
  }
  blocklistSweepPages.set(event.removalId, {
    ...page,
    awaitingAck: false,
  });
  void continueBlocklistSweep(
    event.chatId,
    event.removalId,
    page.nextCursor
  );
  return true;
}
