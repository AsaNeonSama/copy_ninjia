/**
 * 镜像重放暂挂的开合，以及解除暂挂时对群状态、群问答聚合约束与黑名单/待踢 outbox 引用完整性的复核。
 * 所属线程：Disk I/O Worker；本模块不持有缓存。
 */

import {
  pendingBlocklistWrites,
  pendingChatQaEntryCount,
  pendingChatQaWrites,
  pendingChatStateWrites,
  pendingRemovalWrites,
  pendingTemporaryAdBypassWrites,
  pendingWhitelistWrites,
  rejectedStorageDomains,
  storageFlushHold,
  storagePendingBudgets,
  storageWriteRetry,
} from "../../../cache/workers/diskIO/storageDatabase";
import { errorMessage } from "../../../libs/errorMessage";
import type {
  IdentityPersistenceReply,
  RecoveryReplayFailedReply,
  StorageDatabaseDomain,
} from "../../../types/diskIO/replies";
import { hasUrgentAiContextWrites } from "./aiContext";
import { assertPendingChatQaCapacity } from "./chatQa";
import { assertPendingChatStateInvariants } from "./chatState";
import { flushIfStorageFull, flushStorageDatabase } from "./flush";
import { hasEffectiveBlocklistIdentity } from "./identityPolicy";
import {
  assertPendingBlocklistRemovalReferences,
  rebuildRemovalRowTargetsFromDatabase,
} from "./pendingRemoval";

/** 丢弃群状态领域本轮全部待提交写入并归还其预算。 */
function discardPendingChatStateWrites(): void {
  pendingChatStateWrites.clear();
  storagePendingBudgets.chatState.reset();
}

/** 丢弃群问答领域本轮全部待提交写入并归还其条数与预算。 */
function discardPendingChatQaWrites(): void {
  pendingChatQaWrites.clear();
  pendingChatQaEntryCount.current = 0;
  storagePendingBudgets.chatQa.reset();
}

/**
 * 丢弃黑名单与待踢 outbox 本轮全部待提交写入、归还双方预算并从 SQLite 重建待踢目标索引；
 * 若回滚的黑名单墓碑导致未提交白名单或临时广告免检写入与磁盘黑名单重新冲突，一并回滚冲突领域。
 */
function discardPendingBlocklistAndRemovalWrites(): void {
  const rolledBackBlocklistTombstones: number[] = [];
  for (const [id, write] of pendingBlocklistWrites) {
    if (write.data === null) rolledBackBlocklistTombstones.push(id);
  }
  pendingBlocklistWrites.clear();
  storagePendingBudgets.blocklist.reset();
  pendingRemovalWrites.clear();
  storagePendingBudgets.blocklistRemovalOutbox.reset();
  rebuildRemovalRowTargetsFromDatabase();
  if (rolledBackBlocklistTombstones.length === 0) return;
  if (pendingWhitelistWrites.size > 0) {
    for (const id of rolledBackBlocklistTombstones) {
      const whitelistPending: { readonly data: string | null } | undefined = pendingWhitelistWrites.get(id);
      if (whitelistPending !== undefined && whitelistPending.data !== null && hasEffectiveBlocklistIdentity(id)) {
        pendingWhitelistWrites.clear();
        storagePendingBudgets.whitelist.reset();
        rejectedStorageDomains.add("whitelist");
        break;
      }
    }
  }
  if (pendingTemporaryAdBypassWrites.size > 0) {
    for (const id of rolledBackBlocklistTombstones) {
      const bypassPending: { readonly activity: unknown } | undefined = pendingTemporaryAdBypassWrites.get(id);
      if (bypassPending !== undefined && bypassPending.activity !== null && hasEffectiveBlocklistIdentity(id)) {
        pendingTemporaryAdBypassWrites.clear();
        storagePendingBudgets.temporaryAdBypass.reset();
        rejectedStorageDomains.add("temporaryAdBypass");
        break;
      }
    }
  }
}

/** `rejectHeldDomainIfInvalid` 复核单个受检领域组的配置选项。 */
interface RejectHeldDomainOptions {
  /** 回报在 `recoveryReplayFailed` 中的共享 SQLite 领域名。 */
  readonly domain: "chatState" | "chatQa" | "blocklistRemovalOutbox";
  /** 复核失败时同步记入 `rejectedStorageDomains` 的领域列表。 */
  readonly rejectedDomains: readonly StorageDatabaseDomain[];
  /** 校验该领域组跨行聚合或引用约束的函数。 */
  readonly assertInvariants: () => void;
  /** 复核失败时清空待提交写入、归还预算并恢复索引一致性的回调。 */
  readonly discardPending: () => void;
}

/**
 * 解除暂挂时复核一个领域组的跨行聚合或引用约束。不满足时丢弃本轮待提交写入（非法状态不落盘）、
 * 记领域拒收并返回 recoveryReplayFailed 回报；满足时返回 null。
 * @param options 待复核领域名、拒收领域列表、校验函数与回滚回调。
 * @returns 复核失败时返回 `recoveryReplayFailed` 回执，复核通过时返回 null。
 */
function rejectHeldDomainIfInvalid({
  domain,
  rejectedDomains,
  assertInvariants,
  discardPending,
}: RejectHeldDomainOptions): RecoveryReplayFailedReply | null {
  try {
    assertInvariants();
    return null;
  } catch (error: unknown) {
    discardPending();
    for (const rejected of rejectedDomains) {
      rejectedStorageDomains.add(rejected);
    }
    console.error(`[diskIOWorker] rejected replayed ${domain} writes on storage flush hold release:`, error);
    return { type: "recoveryReplayFailed", domain, error: errorMessage(error) };
  }
}

/**
 * 设置或解除镜像重放暂挂状态。解除时先统一复核群状态、群问答聚合约束与黑名单/待踢 outbox 引用完整性，
 * 复核失败的领域丢弃本轮待提交写入并恢复预算与索引一致性，再关闭暂挂并按紧急写或批次阈值触发提交。
 * @param active 为 true 时开启暂挂，为 false 时解除暂挂并复核提交。
 * @param reply 向主线程发送持久化回执的出口。
 * @returns 首个复核失败的 recoveryReplayFailed 回报，由 Worker 入口投递给主线程按 fatal 停机；
 *   开启暂挂或复核全部通过时为 null。
 */
export function setStorageFlushHold(
  active: boolean,
  reply: IdentityPersistenceReply
): RecoveryReplayFailedReply | null {
  if (active) {
    storageFlushHold.current = true;
    return null;
  }
  const chatStateFailure: RecoveryReplayFailedReply | null = rejectHeldDomainIfInvalid({
    domain: "chatState",
    rejectedDomains: ["chatState"],
    assertInvariants: assertPendingChatStateInvariants,
    discardPending: discardPendingChatStateWrites,
  });
  const chatQaFailure: RecoveryReplayFailedReply | null = rejectHeldDomainIfInvalid({
    domain: "chatQa",
    rejectedDomains: ["chatQa"],
    assertInvariants: assertPendingChatQaCapacity,
    discardPending: discardPendingChatQaWrites,
  });
  const blocklistRemovalFailure: RecoveryReplayFailedReply | null = rejectHeldDomainIfInvalid({
    domain: "blocklistRemovalOutbox",
    rejectedDomains: ["blocklist", "blocklistRemovalOutbox"],
    assertInvariants: assertPendingBlocklistRemovalReferences,
    discardPending: discardPendingBlocklistAndRemovalWrites,
  });
  storageFlushHold.current = false;
  if (storageWriteRetry.failures === 0 && hasUrgentAiContextWrites()) {
    flushStorageDatabase(reply);
  } else {
    flushIfStorageFull(reply);
  }
  return chatStateFailure ?? chatQaFailure ?? blocklistRemovalFailure;
}
