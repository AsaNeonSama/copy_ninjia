/**
 * 入群验证恢复接管与恢复前关闭（Anti-Raid Worker 侧）：
 * 负责 Worker 重建时的状态重置、两阶段恢复（先按 `pendingClosures` 关闭已失效旧会话并派发清理副作用，
 * 再接管其余存活会话并恢复计时器、提醒与终态任务）以及持久恢复槽位保留。
 */
import { logger } from "../../infra/logger";
import { VERIFICATION_RUNTIME_CAPACITY } from "../../consts/antiRaid/verification";
import {
  allocateVerificationSessionId,
  allocateVerificationTokenId,
  canAdmitVerificationRevision,
  deferredVerificationRecords,
  raiseVerificationSessionId,
  threadCommentConfirmations,
  verificationEntries,
  verificationGeneration,
  verificationRevisions,
  verificationRevisionCapacityFatalState,
  verificationRuntimeCapacityFatalState,
  verificationSessionIds,
} from "../../cache/workers/antiRaid/verification";
import type { VerificationDeleteEvent } from "../../types/antiRaid/events";
import type { VerificationEntry } from "../../types/antiRaid/internal";
import type { AdoptVerificationsMessage } from "../../types/antiRaid/protocol";
import type { VerificationSnapshot } from "../../types/antiRaid/verification";
import {
  adoptVerificationState,
  transitionVerification,
} from "../../states/verification";
import { isTerminalVerificationPhase } from "../../states/verificationPhase";
import type {
  VerificationEvent,
  VerificationState,
  VerificationTransition,
} from "../../types/states/verification";
import { verificationKey } from "../../libs/verificationKey";
import { trackAntiRaidTask } from "./taskTracker";
import {
  reportVerificationRevisionCapacity,
  reportVerificationRuntimeCapacity,
} from "./verificationAdmission";
import { runVerificationEffects } from "./verificationEffects";
import {
  cancelReminderDelivery,
  clearReminderDeliveries,
  ensurePendingReminder,
} from "./verificationReminders";
import { isPersistedVerificationState } from "./verificationSnapshot";

declare const self: Worker;

/** 验证恢复接管向核心运行时回调的调度与计时器边界。 */
export interface VerificationAdoptRuntime {
  /** 为恢复后的非终态验证状态启动超时或去重计时器。 */
  readonly startVerificationTimer: (
    chatId: number,
    userId: number,
    state: VerificationState
  ) => ReturnType<typeof setTimeout> | undefined;
  /** 向验证状态机核心解释器派发事件。 */
  readonly dispatchVerification: (
    chatId: number,
    userId: number,
    event: VerificationEvent
  ) => void;
  /** 关闭单成员的既有入群验证会话。 */
  readonly closeVerificationSession: (
    chatId: number,
    userId: number,
    expectedSessionId?: number
  ) => void;
}

/** 待接管并已解析会话序号的单条恢复快照。 */
interface ResolvedAdoptVerification {
  /** 待接管的持久化快照。 */
  readonly record: VerificationSnapshot;
  /** 验证记录键（`chatId:userId`）。 */
  readonly key: string;
  /** 对应的进程内单调验证会话序号。 */
  readonly sessionId: number;
}

/**
 * 为主线程已有持久责任保留恢复槽；满额时只释放非持久去重。
 * 释放前经 reportVerificationRuntimeCapacity 锁住新 key（见 verificationAdmission.ts）。
 * @param key 待验证键（`chatId:userId`）。
 * @returns 已在表中或成功腾出恢复槽位时返回 true；全部槽位均为持久阶段无法腾出时返回 false。
 */
function reserveVerificationRecoverySlot(key: string): boolean {
  if (verificationEntries.has(key) || verificationEntries.size < VERIFICATION_RUNTIME_CAPACITY) return true;
  reportVerificationRuntimeCapacity();
  for (const [dedupeKey, entry] of verificationEntries) {
    if (isPersistedVerificationState(entry.state)) continue;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    cancelReminderDelivery(dedupeKey);
    verificationEntries.delete(dedupeKey);
    return true;
  }
  return false;
}

/**
 * 恢复前关闭与待关闭意图匹配的旧会话：不挂计时器、不补发提醒、不启动终态任务，
 * 仅清理残留本地状态、由 Worker 生成下一 deletion revision 并执行提醒与入群公告删除副作用。
 * @param item 匹配待关闭意图的待恢复快照与会话序号。
 * @param now 当前毫秒时间戳。
 * @param dispatchVerification 核心验证事件派发函数。
 */
function closeVerificationPreAdopt(
  item: ResolvedAdoptVerification,
  now: number,
  dispatchVerification: VerificationAdoptRuntime["dispatchVerification"]
): void {
  const { record, key }: ResolvedAdoptVerification = item;
  const previousEntry: VerificationEntry | undefined = verificationEntries.get(key);
  if (previousEntry !== undefined) {
    if (previousEntry.timer !== undefined) clearTimeout(previousEntry.timer);
    cancelReminderDelivery(key);
    verificationEntries.delete(key);
  }
  verificationSessionIds.delete(key);
  threadCommentConfirmations.delete(key);
  const adoptedState: VerificationState = adoptVerificationState(
    record,
    now,
    allocateVerificationTokenId
  );
  const { effects }: VerificationTransition = transitionVerification(
    adoptedState,
    { type: "closeSession" },
    allocateVerificationTokenId
  );
  const deleteRevision: number = record.revision + 1;
  verificationRevisions.set(key, { revision: deleteRevision, retiredAt: now });
  self.postMessage({
    type: "verificationDelete",
    chatId: record.chatId,
    userId: record.userId,
    generation: verificationGeneration.current,
    revision: deleteRevision,
  } satisfies VerificationDeleteEvent);
  if (effects.length > 0) {
    void trackAntiRaidTask({
      task: runVerificationEffects({
        chatId: record.chatId,
        userId: record.userId,
        effects,
        dispatchVerification,
      }).catch((error: unknown): void => {
        logger.error("Error running pre-adopt verification close effects:", error);
      }),
    });
  }
}

/**
 * Worker 重建时先清上一代运行态，再接管主线程持久镜像；重复 adopt 按 revision 幂等。
 * 接管前先抬高会话序号发号器并优先执行所有匹配 `pendingClosures` 的旧会话恢复前关闭，
 * 再为其余会话启动计时器、提醒与终态任务；同代增量恢复优先接管已有持久责任，运行态满额时不淘汰持久阶段。
 * @param message 主线程发来的验证恢复快照消息。
 * @param runtime 核心验证运行时提供的计时器、派发与关闭回调。
 */
export function adoptVerificationsWithRuntime(
  message: AdoptVerificationsMessage,
  runtime: VerificationAdoptRuntime
): void {
  if (message.generation < verificationGeneration.current) return;
  if (message.generation > verificationGeneration.current) {
    for (const entry of verificationEntries.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
    }
    verificationEntries.clear();
    verificationSessionIds.clear();
    verificationRevisions.clear();
    verificationRevisionCapacityFatalState.current = false;
    verificationRuntimeCapacityFatalState.current = false;
    deferredVerificationRecords.clear();
    threadCommentConfirmations.clear();
    clearReminderDeliveries();
    verificationGeneration.current = message.generation;
  }

  for (const sessionId of message.sessionIds ?? []) {
    if (sessionId > 0) raiseVerificationSessionId(sessionId);
  }
  const pendingClosureSessionByKey: Map<string, number> = new Map();
  for (const closure of message.pendingClosures ?? []) {
    if (closure.sessionId > 0) raiseVerificationSessionId(closure.sessionId);
    pendingClosureSessionByKey.set(
      verificationKey(closure.chatId, closure.userId),
      closure.sessionId
    );
  }

  const now: number = Date.now();
  for (const record of message.deferredVerifications ?? []) {
    if (record.generation !== message.generation) continue;
    const key: string = verificationKey(record.chatId, record.userId);
    if (!canAdmitVerificationRevision(key)) {
      reportVerificationRevisionCapacity();
      return;
    }
    deferredVerificationRecords.set(key, { ...record });
    verificationRevisions.set(key, {
      revision: record.revision,
      retiredAt: now,
    });
  }

  const toClosePreAdopt: ResolvedAdoptVerification[] = [];
  const toAdopt: ResolvedAdoptVerification[] = [];
  for (let index: number = 0; index < message.verifications.length; index++) {
    const record: VerificationSnapshot = message.verifications[index]!;
    const key: string = verificationKey(record.chatId, record.userId);
    const providedSessionId: number | undefined = message.sessionIds?.[index];
    const sessionId: number = providedSessionId !== undefined && providedSessionId > 0
      ? providedSessionId
      : allocateVerificationSessionId();
    const item: ResolvedAdoptVerification = { record, key, sessionId };
    if (pendingClosureSessionByKey.get(key) === sessionId) {
      toClosePreAdopt.push(item);
    } else {
      toAdopt.push(item);
    }
  }

  // 第一阶段：先匹配并关闭全部带待关闭意图的旧会话，避免过期超时、补发提醒或续跑终态抢跑。
  for (const item of toClosePreAdopt) {
    if (!canAdmitVerificationRevision(item.key)) {
      reportVerificationRevisionCapacity();
      return;
    }
    if ((verificationRevisions.get(item.key)?.revision ?? 0) >= item.record.revision) {
      continue;
    }
    closeVerificationPreAdopt(item, now, runtime.dispatchVerification);
  }
  for (const closure of message.pendingClosures ?? []) {
    const key: string = verificationKey(closure.chatId, closure.userId);
    const existing: VerificationEntry | undefined = verificationEntries.get(key);
    if (
      existing !== undefined &&
      isPersistedVerificationState(existing.state) &&
      verificationSessionIds.get(key) === closure.sessionId
    ) {
      runtime.closeVerificationSession(closure.chatId, closure.userId, closure.sessionId);
    }
  }

  // 第二阶段：为其余仍存活的验证会话恢复状态、计时器、提醒与终态任务。
  for (const { record, key, sessionId } of toAdopt) {
    if (!canAdmitVerificationRevision(key)) {
      reportVerificationRevisionCapacity();
      return;
    }
    if ((verificationRevisions.get(key)?.revision ?? 0) >= record.revision) {
      continue;
    }
    if (!reserveVerificationRecoverySlot(key)) return;
    verificationRevisions.set(key, { revision: record.revision });
    verificationSessionIds.set(key, sessionId);
    // 快照 → 状态的形状转换是纯逻辑，留在 states/verification/adopt.ts；本函数
    // 只负责计时器、提醒与补投这些有副作用的部分。
    const state: VerificationState = adoptVerificationState(
      record,
      now,
      allocateVerificationTokenId
    );
    // 同代增量重放先清旧 timer。
    const previousEntry: VerificationEntry | undefined = verificationEntries.get(key);
    if (previousEntry?.timer !== undefined) clearTimeout(previousEntry.timer);
    cancelReminderDelivery(key);
    verificationEntries.set(key, {
      state,
      timer: runtime.startVerificationTimer(record.chatId, record.userId, state),
      terminalRetries: 0,
      cleanupSettled: false,
      challenge: undefined,
    });
    if (state.kind === "pending" && record.expiresAt <= now) {
      runtime.dispatchVerification(
        record.chatId,
        record.userId,
        { type: "verifyTimeout", now }
      );
    } else if (state.kind === "pending") {
      ensurePendingReminder({
        chatId: record.chatId,
        userId: record.userId,
        state,
        dispatchVerification: runtime.dispatchVerification,
      });
    } else if (
      isTerminalVerificationPhase(state.kind) &&
      message.resumePersistedTerminals === true
    ) {
      runtime.dispatchVerification(record.chatId, record.userId, { type: "terminalPersisted" });
    }
  }
}
