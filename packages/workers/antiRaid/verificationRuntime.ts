/**
 * 入群验证状态机（`packages/states/verification.ts`）的核心解释器：负责同步状态更替、
 * 计时器、代际与修订号（`generation/revision`）镜像发布及崩溃恢复（跨模块约束见 `docs/cn/04-invariants.md`）。
 */
import { logger } from "../../infra/logger";
import {
  LOCKDOWN_KICK_DEDUPE_MS,
  VERIFICATION_TIMEOUT_MS,
} from "../../consts/antiRaid/verification";
import {
  allocateVerificationSessionId,
  allocateVerificationTokenId,
  deferredVerificationRecords,
  resetVerificationSessionId,
  threadCommentConfirmations,
  verificationEntries,
  verificationGeneration,
  verificationRevisions,
  verificationRevisionCapacityFatalState,
  verificationRuntimeCapacityFatalState,
  verificationSessionIds,
} from "../../cache/workers/antiRaid/verification";
import type {
  AdoptVerificationsMessage,
  VerificationPersistedMessage,
} from "../../types/antiRaid/protocol";
import type { DeferredVerificationRecord } from "../../types/antiRaid/verification";
import type {
  VerificationDeleteEvent,
  VerificationDeferredEvent,
  VerificationUpsertEvent,
} from "../../types/antiRaid/events";
import { transitionVerification } from "../../states/verification";
import type {
  VerificationEvent,
  VerificationState,
  VerificationTransition,
} from "../../types/states/verification";
import {
  parseVerificationKey,
  requireVerificationKey,
  verificationKey,
  verificationKeyPrefix,
} from "../../libs/verificationKey";
import type { ParsedVerificationKey } from "../../libs/verificationKey";
import { runVerificationEffects } from "./verificationEffects";
import {
  cancelReminderDelivery,
  clearReminderDeliveries,
} from "./verificationReminders";
import { trackAntiRaidTask } from "./taskTracker";
import type { VerificationEntry } from "../../types/antiRaid/internal";
import {
  isPersistedVerificationState,
  verificationSnapshot,
} from "./verificationSnapshot";
import { isTerminalVerificationPhase } from "../../states/verificationPhase";
import { adoptVerificationsWithRuntime } from "./verificationAdopt";

declare const self: Worker;

/**
 * 为 `pending` 阶段启动验证超时计时器（延迟夹紧在 `[0, VERIFICATION_TIMEOUT_MS]`，防止墙钟回拨拉长超时），
 * 为 `exempt`/`kicked` 阶段启动去重窗口计时器；终态阶段由落盘回执与重试计时器驱动，不在此处挂计时器。
 * @param chatId 群组 ID。
 * @param userId 成员 ID。
 * @param state 当前验证状态。
 * @returns 启动的计时器句柄；终态阶段返回 undefined。
 */
function startVerificationTimer(
  chatId: number,
  userId: number,
  state: VerificationState
): ReturnType<typeof setTimeout> | undefined {
  switch (state.kind) {
    case "pending": {
      const expiryTimer: ReturnType<typeof setTimeout> = setTimeout(
        (): void => dispatchVerification(
          chatId,
          userId,
          { type: "verifyTimeout", now: Date.now() }
        ),
        Math.min(VERIFICATION_TIMEOUT_MS, Math.max(0, state.expiresAt - Date.now()))
      );
      expiryTimer.unref();
      return expiryTimer;
    }
    case "kickPending":
    case "checkingInviter":
    case "expelling":
      return undefined;
    case "exempt":
    case "kicked": {
      const dedupeTimer: ReturnType<typeof setTimeout> = setTimeout(
        (): void => dispatchVerification(chatId, userId, { type: "dedupeExpired" }),
        LOCKDOWN_KICK_DEDUPE_MS
      );
      dedupeTimer.unref();
      return dedupeTimer;
    }
  }
}

/**
 * 把事件喂给某成员的状态机并同步落地结果；网络副作用异步执行，不阻塞
 * Worker mailbox 中后续投递。join 事件只由 verificationEvents.ts 的 handleJoinEvent
 * 在 admitVerificationJoin 准入之后派发，运行态与 revision 容量满额时不会到达这里。
 * @param chatId 群组 ID。
 * @param userId 成员 ID。
 * @param event 验证状态机事件。
 */
export function dispatchVerification(
  chatId: number,
  userId: number,
  event: VerificationEvent
): void {
  const key: string = verificationKey(chatId, userId);
  const entry: VerificationEntry | undefined = verificationEntries.get(key);
  const previousWasPersisted: boolean =
    isPersistedVerificationState(entry?.state);
  const previousTokenId: number | undefined = entry?.state.tokenId;
  const {
    next,
    effects,
    snapshotChanged = false,
    rescheduleTimer = false,
    retainPersistedSnapshot = false,
    startedNewSession = false,
  }: VerificationTransition = transitionVerification(
    entry?.state,
    event,
    allocateVerificationTokenId
  );
  const tokenChanged: boolean = next?.tokenId !== previousTokenId;
  if (isPersistedVerificationState(next)) {
    if (startedNewSession || !verificationSessionIds.has(key)) {
      verificationSessionIds.set(key, allocateVerificationSessionId());
    }
  } else {
    verificationSessionIds.delete(key);
  }
  if (tokenChanged) {
    if (entry?.state.kind !== next?.kind && next?.kind === "expelling") {
      logger.info(
        "Join verification failed.",
        { chatId, userId, reason: next.reason }
      );
    }
    cancelReminderDelivery(key);
    if (entry?.timer !== undefined) clearTimeout(entry.timer);
    if (next === undefined) {
      verificationEntries.delete(key);
    } else {
      verificationEntries.set(key, {
        state: next,
        timer: startVerificationTimer(chatId, userId, next),
        terminalRetries: 0,
        cleanupSettled: false,
        challenge: undefined,
      });
    }
  } else if (entry !== undefined && next !== undefined) {
    entry.state = next;
    if (rescheduleTimer) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.timer = startVerificationTimer(chatId, userId, next);
    }
  }
  if (snapshotChanged || tokenChanged) {
    if (retainPersistedSnapshot) {
      publishVerificationDeferred(chatId, userId);
    } else {
      publishVerificationChange(chatId, userId, previousWasPersisted);
    }
  }
  if (effects.length > 0) {
    void trackAntiRaidTask({
      task: runVerificationEffects({
        chatId,
        userId,
        effects,
        dispatchVerification,
      }).catch((error: unknown): void => {
        logger.error("Error running join verification effects:", error);
      }),
    });
  }
}

/**
 * 预算耗尽或许可无法确认时只发布最小延后索引，不递增 revision 或写删除墓碑。
 * @param chatId 群组 ID。
 * @param userId 成员 ID。
 */
function publishVerificationDeferred(chatId: number, userId: number): void {
  if (verificationGeneration.current <= 0) return;
  const key: string = verificationKey(chatId, userId);
  const revision: number | undefined = verificationRevisions.get(key)?.revision;
  if (revision === undefined) return;
  const record: DeferredVerificationRecord = {
    chatId,
    userId,
    generation: verificationGeneration.current,
    revision,
  };
  deferredVerificationRecords.set(key, record);
  verificationRevisions.set(key, { revision, retiredAt: Date.now() });
  self.postMessage({
    type: "verificationDeferred",
    record,
  } satisfies VerificationDeferredEvent);
}

/**
 * 离群或显式关闭时把本进程延后的磁盘终态转成正常 tombstone。
 * @param chatId 群组 ID。
 * @param userId 成员 ID。
 * @returns 存在延后记录并已转换为删除事件时返回 true，否则返回 false。
 */
export function deleteDeferredVerification(
  chatId: number,
  userId: number
): boolean {
  const key: string = verificationKey(chatId, userId);
  const deferred: DeferredVerificationRecord | undefined =
    deferredVerificationRecords.get(key);
  if (deferred === undefined) return false;
  deferredVerificationRecords.delete(key);
  const revision: number = deferred.revision + 1;
  verificationRevisions.set(key, { revision, retiredAt: Date.now() });
  self.postMessage({
    type: "verificationDelete",
    chatId,
    userId,
    generation: verificationGeneration.current,
    revision,
  } satisfies VerificationDeleteEvent);
  return true;
}

/**
 * pending/终态发布 upsert，只在彻底收尾后发布 delete。
 * @param chatId 群组 ID。
 * @param userId 成员 ID。
 * @param previousWasPersisted 转移前的状态是否曾发布过持久化快照。
 */
function publishVerificationChange(
  chatId: number,
  userId: number,
  previousWasPersisted: boolean
): void {
  if (verificationGeneration.current <= 0) return;
  const key: string = verificationKey(chatId, userId);
  const state: VerificationState | undefined =
    verificationEntries.get(key)?.state;
  const revision: number =
    (verificationRevisions.get(key)?.revision ?? 0) + 1;
  if (isPersistedVerificationState(state)) {
    let sessionId: number | undefined = verificationSessionIds.get(key);
    if (sessionId === undefined) {
      sessionId = allocateVerificationSessionId();
      verificationSessionIds.set(key, sessionId);
    }
    verificationRevisions.set(key, { revision });
    self.postMessage({
      type: "verificationUpsert",
      record: verificationSnapshot({ chatId, userId, state, revision }),
      sessionId,
    } satisfies VerificationUpsertEvent);
  } else if (previousWasPersisted) {
    verificationRevisions.set(key, { revision, retiredAt: Date.now() });
    self.postMessage({
      type: "verificationDelete",
      chatId,
      userId,
      generation: verificationGeneration.current,
      revision,
    } satisfies VerificationDeleteEvent);
  }
}

/**
 * Worker 重建时接管主线程持久镜像，并按 `pendingClosures` 先执行恢复前关闭
 * （实现位于 `verificationAdopt.ts` 的 `adoptVerificationsWithRuntime`）。
 * @param message 主线程发来的验证恢复快照消息。
 */
export function adoptVerifications(message: AdoptVerificationsMessage): void {
  adoptVerificationsWithRuntime(message, {
    startVerificationTimer,
    dispatchVerification,
    closeVerificationSession,
  });
}

/**
 * 只有精确匹配当前终态 revision 的落盘回执才能启动副作用。
 * @param message 主线程发来的验证快照落盘确认消息。
 */
export function handleVerificationPersisted(
  message: VerificationPersistedMessage
): void {
  if (message.generation !== verificationGeneration.current) return;
  const knownRevision: number | undefined =
    verificationRevisions.get(message.key)?.revision;
  if (knownRevision !== message.revision) return;
  const parsed: ParsedVerificationKey | null = parseVerificationKey(message.key);
  if (parsed === null) return;
  const chatId: number = parsed.chatId;
  const userId: number = parsed.userId;
  const entry: VerificationEntry | undefined = verificationEntries.get(message.key);
  const state: VerificationState | undefined = entry?.state;
  if (state === undefined || !isTerminalVerificationPhase(state.kind)) return;
  // 成功播报的落盘回执立即收尾；其它重复回执不得绕过当前终态的退避 timer。
  if (!(state.kind === "expelling" && state.successNoticeSent === true) && entry?.timer !== undefined) return;
  dispatchVerification(chatId, userId, { type: "terminalPersisted" });
}

/**
 * 删除本群（key 以 prefix 开头）的全部 thread comment 确认 owner。
 * @param prefix 群组验证键前缀（`chatId:`）。
 */
function forgetChatThreadCommentConfirmations(prefix: string): void {
  for (const key of threadCommentConfirmations.keys()) {
    if (key.startsWith(prefix)) threadCommentConfirmations.delete(key);
  }
}

/**
 * 删除本群（key 以 prefix 开头）的全部延后验证记录。
 * @param chatId 群组 ID。
 * @param prefix 群组验证键前缀（`chatId:`）。
 */
function deleteChatDeferredVerifications(chatId: number, prefix: string): void {
  for (const key of deferredVerificationRecords.keys()) {
    if (!key.startsWith(prefix)) continue;
    deleteDeferredVerification(chatId, requireVerificationKey(key).userId);
  }
}

/**
 * 外部处置（如广告检测确认命中并移出/封禁）请求关闭单个成员在本群的入群守卫会话：
 * 传入 `expectedSessionId` 时仅关闭匹配同一会话序号的运行态，防止迟到关闭误删同成员重新入群的新会话；
 * 清理该成员的频道评论确认 owner 与延后终态记录，并经 `closeSession` 状态机转移收敛回 ABSENT、删除验证提醒与入群公告。
 * @param chatId 群组 ID。
 * @param userId 成员 ID。
 * @param expectedSessionId 可选的目标会话序号；提供时仅关闭匹配会话。
 */
export function closeVerificationSession(
  chatId: number,
  userId: number,
  expectedSessionId?: number
): void {
  const key: string = verificationKey(chatId, userId);
  if (expectedSessionId !== undefined) {
    const entry: VerificationEntry | undefined = verificationEntries.get(key);
    if (entry !== undefined) {
      if (
        !isPersistedVerificationState(entry.state) ||
        verificationSessionIds.get(key) !== expectedSessionId
      ) {
        return;
      }
      threadCommentConfirmations.delete(key);
      dispatchVerification(chatId, userId, { type: "closeSession" });
      return;
    }
    threadCommentConfirmations.delete(key);
    deleteDeferredVerification(chatId, userId);
    return;
  }
  threadCommentConfirmations.delete(key);
  deleteDeferredVerification(chatId, userId);
  dispatchVerification(chatId, userId, { type: "closeSession" });
}

/**
 * 关闭入群守卫（`/antiraid disable`）：清理本群频道评论确认 owner，将每条验证记录经 `guardDisabled` 状态机转移收尾，并将延后记录转为删除墓碑。
 * @param chatId 群组 ID。
 */
export function disableJoinGuardChat(chatId: number): void {
  const prefix: string = verificationKeyPrefix(chatId);
  forgetChatThreadCommentConfirmations(prefix);
  // 按进入时的键快照逐个派发；状态机转移与副作用期间写入的键不在本次处理范围内。
  for (const key of [...verificationEntries.keys()]) {
    if (!key.startsWith(prefix)) continue;
    dispatchVerification(chatId, requireVerificationKey(key).userId, { type: "guardDisabled" });
  }
  deleteChatDeferredVerifications(chatId, prefix);
}

/**
 * 取消某群所有验证 owner，并为每条持久化记录发布 tombstone。
 * @param chatId 群组 ID。
 */
export function deactivateVerificationChat(chatId: number): void {
  const prefix: string = verificationKeyPrefix(chatId);
  forgetChatThreadCommentConfirmations(prefix);
  for (const [key, entry] of verificationEntries) {
    if (!key.startsWith(prefix)) continue;
    const userId: number = requireVerificationKey(key).userId;
    cancelReminderDelivery(key);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    verificationEntries.delete(key);
    verificationSessionIds.delete(key);
    if (isPersistedVerificationState(entry.state)) publishVerificationChange(chatId, userId, true);
  }
  deleteChatDeferredVerifications(chatId, prefix);
}

/** Worker 停止时清理所有本地 timer/owner；主线程镜像仍保留恢复数据。 */
export function stopVerificationRuntime(): void {
  clearReminderDeliveries();
  threadCommentConfirmations.clear();
  for (const entry of verificationEntries.values()) {
    if (entry.timer !== undefined) clearTimeout(entry.timer);
  }
  verificationEntries.clear();
  verificationSessionIds.clear();
  verificationRevisions.clear();
  verificationRevisionCapacityFatalState.current = false;
  verificationRuntimeCapacityFatalState.current = false;
  deferredVerificationRecords.clear();
  verificationGeneration.current = 0;
  resetVerificationSessionId();
}
