/**
 * 入群守卫线程（Bun Worker）：承载入群验证、反刷群私密模式、黑名单移除、广告检测与刷屏禁言的消息路由及定时缓存清理（跨模块不变量见 docs/cn/04-invariants.md）。
 */
import {
  dispatchVerification,
  adoptVerifications,
  closeVerificationSession,
  handleVerificationPersisted,
  deactivateVerificationChat,
  disableJoinGuardChat,
  deleteDeferredVerification,
  stopVerificationRuntime,
} from "./antiRaid/verificationRuntime";
import { handleJoinEvent, handleTrackedMessageEvent } from "./antiRaid/verificationEvents";
import { handleVerificationCallbackEvent } from "./antiRaid/verificationCallbacks";
import { installAiCacheUsageSink } from "../infra/aiCacheUsage";
import type { AiCacheUsage } from "../types/aiCache";
import {
  adoptLockdowns,
  abandonLockdownChat,
  deactivateLockdownChat,
  handleLockdownPersisted,
  handleLockdownPersistFailed,
  retryDeniedLockdownRestore,
  stopLockdownRuntime,
} from "./antiRaid/lockdownRuntime";
import { sweepLockdownRetriggerCooldowns } from "./antiRaid/lockdownJoinWindow";
import { applyAdminChange } from "./antiRaid/adminCache";
import { handleRemoveBlockedMembers } from "./antiRaid/blocklistEffects";
import {
  clearChatAdDetect,
  clearIdentityAdDetect,
  enqueueAdCandidate,
  quiesceAdDetectQueue,
  startAdDetectQueue,
  stopAdDetectQueue,
  sweepAdDetect,
} from "./antiRaid/adDetect/queue";
import {
  enqueueAdJoinCandidate,
  handleAdMemberLeft,
  markAdJoinAdminExempt,
} from "./antiRaid/adDetect/joinQueue";
import { drainReferencedAdCleanupTasks } from "./antiRaid/adDetect/disposal";
import { releaseAdDetectDedupKey } from "./antiRaid/adDetect/queueState";
import {
  clearChatFloodWindows,
  handleFloodCandidate,
  resetFloodWindows,
  sweepFloodWindows,
} from "./antiRaid/floodControl";
import {
  applyBotPermissionsChange,
  botCanRestrictIn,
  resetWorkerBotPermissions,
} from "./antiRaid/botPermissions";
import {
  applyChatKindChange,
  forgetWorkerChatKind,
  resetWorkerChatKind,
} from "./antiRaid/chatKind";
import { bumpBlocklistRemovalEpoch } from "../cache/workers/antiRaid/blocklist";
import {
  adoptAdDetectConfigMessage,
  adoptAdPackBlacklistSyncMessage,
} from "./antiRaid/adDetect/config";
import { ANTI_RAID_CACHE_SWEEP_INTERVAL_MS } from "../consts/antiRaid/cache";
import { clearChatAdminCache, resetAdminCache, sweepAdminCache } from "../cache/workers/antiRaid/admins";
import {
  clearChatLinkedChannelCache,
  resetLinkedChannelCache,
  sweepLinkedChannelCache,
} from "../cache/workers/antiRaid/linkedChannels";
import {
  recentChannelComments,
  recentCommentsMinObservedAt,
} from "../cache/workers/antiRaid/recentComments";
import { sweepVerificationRevisionCache } from "../cache/workers/antiRaid/verification";
import { verificationKeyPrefix } from "../libs/verificationKey";
import type { RecentChannelComment } from "../types/antiRaid/internal";
import type {
  AntiRaidWorkerMessage,
  AntiRaidWorkerRequest,
} from "../types/antiRaid/protocol";
import type {
  AdDetectedEvent,
  AdVerdictTrueEvent,
} from "../types/antiRaid/adDetect";
import type {
  AntiRaidAiCacheUsageEvent,
  AntiRaidBarrierCompleteEvent,
  AntiRaidDrainCompleteEvent,
  BlockedMembersRemovedEvent,
} from "../types/antiRaid/events";
import { resetRecentComments, sweepRecentComments } from "./antiRaid/recentComments";
import { antiRaidCacheSweepTimer } from "../cache/workers/antiRaid/worker";
import {
  antiRaidDispatchSignal,
  antiRaidInFlightTasks,
} from "../cache/workers/antiRaid/tasks";
import { inFlightReferencedAdCleanupTasks } from "../cache/workers/antiRaid/adDetect";
import {
  drainAntiRaidTasks,
  quiesceAntiRaidDispatch,
  resetAntiRaidTaskTracker,
} from "./antiRaid/taskTracker";
import {
  resetWorkerDuplex,
  setWorkerDuplexRequestSignal,
} from "../libs/workerDuplex";
import { atmosphereState } from "../cache/workers/antiRaid/atmosphere";
import { adoptLogLevel } from "../config/logLevel";
import { adoptTimeZone } from "../config/time";
import { installBusinessWorkerPort } from "./businessWorkerPort";

declare const self: Worker;

/**
 * 清除指定群在关联频道评论暂存表中的条目，并重算剩余条目的最小 `observedAt` 下界。
 * @param chatId 群组 ID。
 */
function clearChatRecentComments(chatId: number): void {
  if (recentChannelComments.size === 0) return;
  const prefix: string = verificationKeyPrefix(chatId);
  let minObservedAt: number = Number.POSITIVE_INFINITY;
  recentChannelComments.forEach((entry: RecentChannelComment, key: string): void => {
    if (key.startsWith(prefix)) {
      recentChannelComments.delete(key);
    } else if (entry.observedAt < minObservedAt) {
      minObservedAt = entry.observedAt;
    }
  });
  recentCommentsMinObservedAt.current = minObservedAt;
}

/**
 * 路由一条主线程消息。
 * @param msg 主线程发往入群守卫线程的业务消息。
 */
export function handleAntiRaidWorkerMessage(msg: AntiRaidWorkerMessage): void {
  switch (msg.type) {
    case "agentConfig":
      adoptTimeZone(msg.timeZone);
      adoptLogLevel(msg.logLevel);
      atmosphereState.current = msg.atmosphere;
      adoptAdDetectConfigMessage(msg);
      break;
    case "adPackBlacklistSync":
      adoptAdPackBlacklistSyncMessage(msg);
      break;
    case "join":
      handleJoinEvent(msg, dispatchVerification);
      break;
    case "left":
      if (!deleteDeferredVerification(msg.chatId, msg.userId)) {
        dispatchVerification(msg.chatId, msg.userId, { type: "left" });
      }
      break;
    case "closeVerificationSession":
      closeVerificationSession(msg.chatId, msg.userId, msg.sessionId);
      break;
    case "deactivateChat":
      if (msg.cleanupVerificationMessages) disableJoinGuardChat(msg.chatId);
      else deactivateVerificationChat(msg.chatId);
      if (msg.abandonLockdown) abandonLockdownChat(msg.chatId);
      else deactivateLockdownChat(msg.chatId);
      bumpBlocklistRemovalEpoch(msg.chatId);
      clearChatAdDetect(msg.chatId);
      clearChatFloodWindows(msg.chatId);
      clearChatAdminCache(msg.chatId);
      clearChatLinkedChannelCache(msg.chatId);
      clearChatRecentComments(msg.chatId);
      applyBotPermissionsChange(msg.chatId, undefined);
      forgetWorkerChatKind(msg.chatId);
      break;
    case "deactivateJoinGuard":
      // `/antiraid disable`：仅关闭入群验证与私密模式，保留广告检测、刷屏窗口、权限与群类型镜像及黑名单补扫。
      disableJoinGuardChat(msg.chatId);
      deactivateLockdownChat(msg.chatId);
      break;
    case "message":
      handleTrackedMessageEvent(msg, dispatchVerification);
      break;
    case "callback":
      handleVerificationCallbackEvent(msg, dispatchVerification);
      break;
    case "adopt":
      adoptLockdowns(msg.lockdowns);
      break;
    case "lockdownPersisted":
      handleLockdownPersisted(msg);
      break;
    case "lockdownPersistFailed":
      handleLockdownPersistFailed(msg);
      break;
    case "adoptVerifications":
      adoptVerifications(msg);
      break;
    case "verificationPersisted":
      handleVerificationPersisted(msg);
      break;
    case "adminsChanged":
      applyAdminChange(msg.chatId, msg.userId, msg.role);
      break;
    case "removeBlockedMembers":
      void handleRemoveBlockedMembers({
        msg,
        publish: (event: BlockedMembersRemovedEvent): void => self.postMessage(event),
      });
      break;
    case "adCandidate":
      enqueueAdCandidate(msg);
      break;
    case "adJoinCandidate":
      enqueueAdJoinCandidate(msg);
      break;
    case "adJoinAdminExempt":
      markAdJoinAdminExempt(msg.chatId, msg.senderId);
      break;
    case "adMemberLeft":
      handleAdMemberLeft(msg.chatId, msg.userId);
      break;
    case "clearAdDetect":
      clearChatAdDetect(msg.chatId);
      break;
    case "floodCandidate":
      handleFloodCandidate(msg);
      break;
    case "clearFloodControl":
      clearChatFloodWindows(msg.chatId);
      break;
    case "clearIdentityAdDetect":
      clearIdentityAdDetect(msg.identityId);
      break;
    case "releaseAdDetectDedup":
      releaseAdDetectDedupKey(msg.chatId, msg.senderId);
      break;
    case "botPermissionsChanged": {
      // 限制成员权限变为确证可用时，立即触发此前因缺权限拉长的私密模式解除重试。
      const couldRestrict: boolean = botCanRestrictIn(msg.chatId) === true;
      applyBotPermissionsChange(msg.chatId, msg.permissions);
      if (!couldRestrict && msg.permissions?.canRestrictMembers === true) retryDeniedLockdownRestore(msg.chatId);
      break;
    }
    case "chatKind":
      applyChatKindChange(msg.chatId, msg.isSupergroup);
      break;
    case "barrier":
      self.postMessage({ type: "barrierComplete", barrierId: msg.barrierId } satisfies AntiRaidBarrierCompleteEvent);
      break;
    case "drain": {
      // 停机排空：先停止广告检测调度并取消排队中的尽力而为请求，再等待常规在途任务与引用广告异步清理全部完成。
      quiesceAdDetectQueue();
      quiesceAntiRaidDispatch();
      void drainAllAntiRaidTasks().then((): void => {
        self.postMessage({ type: "drainComplete", drainId: msg.drainId } satisfies AntiRaidDrainCompleteEvent);
      });
      break;
    }
  }
}

/**
 * 停机排空：循环等待 Anti-Raid 常规后台任务与引用广告消息异步清理任务全部结算。
 */
async function drainAllAntiRaidTasks(): Promise<void> {
  while (
    antiRaidInFlightTasks.size > 0 ||
    inFlightReferencedAdCleanupTasks.size > 0
  ) {
    await drainAntiRaidTasks();
    await drainReferencedAdCleanupTasks();
  }
}

/**
 * 按各缓存的 TTL 删除过期条目。
 * @param now 当前毫秒时间戳，默认取 `Date.now()`。
 */
export function sweepAntiRaidWorkerCaches(now: number = Date.now()): void {
  sweepAdminCache(now);
  sweepLinkedChannelCache(now);
  sweepVerificationRevisionCache(now);
  sweepLockdownRetriggerCooldowns(now);
  sweepRecentComments(now);
  sweepAdDetect(now);
  sweepFloodWindows(now);
}

/** Worker 线程启动入口；主线程导入本模块时不得注册 handler 或 sweeper。 */
export function startAntiRaidWorker(): void {
  if (antiRaidCacheSweepTimer.current !== null) return;
  installBusinessWorkerPort<AntiRaidWorkerRequest, AntiRaidWorkerMessage>(handleAntiRaidWorkerMessage);
  setWorkerDuplexRequestSignal(antiRaidDispatchSignal());
  installAiCacheUsageSink((usage: AiCacheUsage): void => {
    self.postMessage({ type: "aiCacheUsage", usage } satisfies AntiRaidAiCacheUsageEvent);
  });
  startAdDetectQueue(
    (event: AdDetectedEvent): void => self.postMessage(event),
    (event: AdVerdictTrueEvent): void => self.postMessage(event)
  );
  antiRaidCacheSweepTimer.current = setInterval(sweepAntiRaidWorkerCaches, ANTI_RAID_CACHE_SWEEP_INTERVAL_MS);
  antiRaidCacheSweepTimer.current.unref();
  process.once("exit", stopAntiRaidWorker);
}

/** 协作式退出时清掉唯一 sweeper；强制 terminate 时整个 Worker isolate 一并销毁。 */
export function stopAntiRaidWorker(): void {
  if (antiRaidCacheSweepTimer.current !== null) {
    clearInterval(antiRaidCacheSweepTimer.current);
    antiRaidCacheSweepTimer.current = null;
  }
  stopVerificationRuntime();
  stopLockdownRuntime();
  stopAdDetectQueue();
  installAiCacheUsageSink(null);
  resetAdminCache();
  resetLinkedChannelCache();
  resetRecentComments();
  resetFloodWindows();
  resetWorkerBotPermissions();
  atmosphereState.current = null;
  resetWorkerChatKind();
  resetAntiRaidTaskTracker();
  resetWorkerDuplex("Anti-Raid Worker stopped before the main-thread request completed.");
  self.onmessage = null;
  process.off("exit", stopAntiRaidWorker);
}

if (!Bun.isMainThread) startAntiRaidWorker();
