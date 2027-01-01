/**
 * Anti-Raid Worker 上报事件的主线程分发器：处理私密模式对账落盘、入群验证镜像同步、
 * 容量超限熔断、黑名单移除结算、广告命中处置与邮箱排空屏障回执。
 */
import {
  pendingLockdownPersistence,
  persistedLockdownFingerprints,
  queuedLockdownPersistence,
} from "../../cache/main/antiRaid/lockdownMirror";
import { antiRaidBarrier, antiRaidRuntimeState } from "../../cache/main/antiRaid/proxy";
import { LOCKDOWN_PERSIST_RECONCILE_MAX_ROUNDS } from "../../consts/antiRaid/protocol";
import { assertPersistableLockdown } from "../../database/codec/chatState";
import { recordBlocklistParticipantReadability } from "../../infra/blocklist/participantInvalid";
import { settleBlockedRemoval } from "../../infra/blocklist/sweep";
import { logger } from "../../infra/logger";
import { releaseMemberBanIntentByRemovalId } from "../../infra/telegram/memberModerationCoordinator";
import { signalBusinessWorkerFatal } from "../../infra/workerSupervisor";
import { VERIFICATION_REVISION_CAPACITY, VERIFICATION_RUNTIME_CAPACITY } from "../../consts/antiRaid/verification";
import { relayAiCacheUsage } from "../../infra/aiCacheUsageRelay";
import {
  clearChatStateField,
  getChatStateCache,
  getOrCreateChatState,
  persistChatState,
  saveChatStateInBackground,
} from "../../infra/chatStateStorage";
import type { AntiRaidWorkerEvent } from "../../types/antiRaid/events";
import type { AntiRaidWorkerMessage } from
  "../../types/antiRaid/protocol";
import type { PersistedLockdownFingerprint } from "../../types/antiRaid/internal";
import type { LockdownRecord } from "../../types/chatState";
import { handleAdDetected, handleAdVerdictTrue } from "../adDetect";
import {
  lockdownFingerprint,
  lockdownFingerprintMatches,
} from "../lockdownMirror";
import {
  acceptVerificationDelete,
  acceptVerificationUpsert,
} from "../verificationMirror";
import { acceptVerificationDeferred } from "../verificationAttempts";

/**
 * 把群当前的 lockdown 意图写入 SQLite，落定后回执给 Worker。
 *
 * 指纹排除 expiresAt（见 types/antiRaid/internal.ts）；对账轮次仅在恢复语义
 * 真正推进时重跑。期间收到的新事件通过 queued 集合在当前轮结束后续跑。
 *
 * @param chatId 群聊 ID
 * @param postToWorker 向 Anti-Raid Worker 发送回执消息的回调
 */
function persistCurrentLockdown(
  chatId: number,
  postToWorker: (message: AntiRaidWorkerMessage) => void
): void {
  if (pendingLockdownPersistence.has(chatId)) {
    queuedLockdownPersistence.add(chatId);
    return;
  }
  pendingLockdownPersistence.add(chatId);
  void (async (): Promise<void> => {
    for (
      let round: number = 0;
      round < LOCKDOWN_PERSIST_RECONCILE_MAX_ROUNDS;
      round++
    ) {
      queuedLockdownPersistence.delete(chatId);
      const expected: LockdownRecord | undefined =
        getChatStateCache().get(chatId)?.lockdown;
      if (expected === undefined) return;
      const expectedFingerprint: PersistedLockdownFingerprint =
        lockdownFingerprint(expected);
      try {
        await persistChatState(chatId, "anti-raid lockdown intent");
      } catch (error: unknown) {
        logger.error(
          "Failed to persist anti-raid lockdown intent:",
          { chatId },
          error
        );
        abandonLockdownPersistence(chatId, expectedFingerprint, postToWorker);
        return;
      }
      const current: LockdownRecord | undefined =
        getChatStateCache().get(chatId)?.lockdown;
      if (current === undefined) return;
      if (!lockdownFingerprintMatches(current, expectedFingerprint)) continue;
      persistedLockdownFingerprints.set(chatId, expectedFingerprint);
      postToWorker({
        type: "lockdownPersisted",
        chatId,
        phase: expectedFingerprint.phase,
        intentId: expectedFingerprint.intentId,
      });
      return;
    }
    logger.error(
      "Anti-raid lockdown intent kept changing across durability rounds; yielding before retrying the latest intent.",
      { chatId, maxRounds: LOCKDOWN_PERSIST_RECONCILE_MAX_ROUNDS }
    );
  })()
    .catch((error: unknown): void => {
      logger.error(
        "Anti-raid lockdown durability loop failed:",
        { chatId },
        error
      );
    })
    .finally((): void => {
      pendingLockdownPersistence.delete(chatId);
      const rerun: boolean = queuedLockdownPersistence.delete(chatId);
      if (rerun && antiRaidRuntimeState.initialized) {
        queueMicrotask(
          (): void => persistCurrentLockdown(chatId, postToWorker)
        );
      }
    });
}

/**
 * 落盘失败时保留已通过 schema 校验的恢复记录，并通知 Worker fail-safe 打开。
 * Worker 发布恢复意图后继续对账，只有恢复完成的 unlock 才清记录。
 * 跨线程恢复约束见 docs/cn/04-invariants.md。
 *
 * @param chatId 群聊 ID
 * @param fingerprint 本轮落盘尝试对应的封锁意图指纹
 * @param postToWorker 向 Anti-Raid Worker 发送落盘失败回执的回调
 */
function abandonLockdownPersistence(
  chatId: number,
  fingerprint: PersistedLockdownFingerprint,
  postToWorker: (message: AntiRaidWorkerMessage) => void
): void {
  const current: LockdownRecord | undefined =
    getChatStateCache().get(chatId)?.lockdown;
  if (current !== undefined && lockdownFingerprintMatches(current, fingerprint)) {
    persistedLockdownFingerprints.delete(chatId);
  }
  postToWorker({
    type: "lockdownPersistFailed",
    chatId,
    phase: fingerprint.phase,
    intentId: fingerprint.intentId,
  });
}

/**
 * 把 Worker 业务事件归并到主线程镜像、持久化边界或 Telegram 行为入口。
 *
 * @param event Anti-Raid Worker 上报的业务事件
 * @param postToWorker 向 Anti-Raid Worker 发送回执消息的回调
 */
export function handleAntiRaidWorkerEvent(
  event: AntiRaidWorkerEvent,
  postToWorker: (message: AntiRaidWorkerMessage) => void
): void {
  switch (event.type) {
    case "lockdown": {
      const expected: LockdownRecord = {
        phase: event.phase,
        intentId: event.intentId,
        originalPermissions: event.originalPermissions,
        announced: event.announced,
        announcementMessageId: event.announcementMessageId,
        expiresAt: event.expiresAt,
      };
      try {
        assertPersistableLockdown(expected, `chat state ${event.chatId}`);
        getOrCreateChatState(event.chatId).lockdown = expected;
      } catch (error: unknown) {
        // 不写入内存：不可落盘的记录或群状态容量超限都不得挂到 ChatState，统一按落盘失败回执。
        logger.error(
          "Anti-raid lockdown intent cannot be persisted; abandoning it:",
          { chatId: event.chatId },
          error
        );
        try {
          postToWorker({
            type: "lockdownPersistFailed",
            chatId: event.chatId,
            phase: event.phase,
            intentId: event.intentId,
          });
        } catch (postError: unknown) {
          logger.error(
            "Failed to notify Anti-Raid Worker of abandoned lockdown intent:",
            { chatId: event.chatId, phase: event.phase, intentId: event.intentId },
            postError
          );
        }
        break;
      }
      persistedLockdownFingerprints.delete(event.chatId);
      persistCurrentLockdown(event.chatId, postToWorker);
      antiRaidRuntimeState.lockdownVersion++;
      break;
    }
    case "unlock": {
      persistedLockdownFingerprints.delete(event.chatId);
      if (clearChatStateField(event.chatId, "lockdown")) {
        saveChatStateInBackground(event.chatId, "anti-raid unlock");
        antiRaidRuntimeState.lockdownVersion++;
      }
      break;
    }
    case "verificationUpsert":
      if (acceptVerificationUpsert(event)) antiRaidRuntimeState.verificationVersion++;
      break;
    case "verificationDelete":
      if (acceptVerificationDelete(event)) antiRaidRuntimeState.verificationVersion++;
      break;
    case "verificationDeferred":
      if (acceptVerificationDeferred(event)) antiRaidRuntimeState.verificationVersion++;
      break;
    case "verificationRevisionCapacityExceeded":
      if (event.generation === antiRaidRuntimeState.generation) {
        signalBusinessWorkerFatal(new Error(
          `Anti-Raid verification revision capacity (${VERIFICATION_REVISION_CAPACITY}) exceeded; ` +
          "refusing new verification state and requiring a supervised restart."
        ));
      }
      break;
    case "verificationRuntimeCapacityExceeded":
      if (event.generation === antiRaidRuntimeState.generation) {
        signalBusinessWorkerFatal(new Error(
          `Anti-Raid verification runtime capacity (${VERIFICATION_RUNTIME_CAPACITY}) exceeded; ` +
          "refusing new verification state and requiring a supervised restart."
        ));
      }
      break;
    case "blockedMembersRemoved":
      settleBlockedRemoval(event);
      releaseMemberBanIntentByRemovalId(event.removalId);
      recordBlocklistParticipantReadability(event);
      break;
    case "adDetected":
      handleAdDetected(event);
      break;
    case "adVerdictTrue":
      handleAdVerdictTrue(event);
      break;
    case "barrierComplete":
      antiRaidBarrier.settle(event.barrierId, "flushed");
      break;
    case "drainComplete":
      antiRaidBarrier.settle(event.drainId, "flushed");
      break;
    case "aiCacheUsage":
      // 旁路统计：诊断通道未就绪时直接丢弃，不影响广告判定。
      relayAiCacheUsage(event.usage);
      break;
  }
}
