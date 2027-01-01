import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { bufferedMessageFixture } from "../../helpers/aiMemoryFixtures";
import {
  activeReplyCounts,
  cachedReplyGeneration,
  isCachedReplyGenerationCurrent,
  longTriggerTimes,
  pendingOverflowNotices,
  pendingReplyTriggers,
  rateLimitNoticeTimes,
  replyAbortControllers,
  replyDeliveryCounts,
  replyDeliveryWindows,
  replyGenerationTasks,
  replyGenerations,
  replyDeliveryTotal,
  sweepAiChatReplyCache,
} from "../../../packages/cache/workers/aiChat/replies";
import { AI_CHAT_INVALIDATE_DRAIN_TIMEOUT_MS } from "../../../packages/consts/lifecycle";
import {
  RATE_LIMIT_LONG_MAX_TRIGGERS,
  RATE_LIMIT_LONG_WINDOW_MS,
  RATE_LIMIT_NOTICE_COOLDOWN_MS,
  REPLY_DELIVERY_MAX_PER_CHAT,
  REPLY_DELIVERY_MAX_TOTAL,
} from "../../../packages/consts/aiChat/rateLimit";
import { anthropicClientCache } from "../../../packages/cache/workers/aiChat/anthropic";
import { geminiClientCache } from "../../../packages/cache/workers/aiChat/gemini";
import { typingHeartbeats } from "../../../packages/cache/workers/aiChat/heartbeat";
import { resetAiChatWorkerCacheForTest } from "../../../packages/cache/workers/aiChat/index";
import { botInfoState } from "../../../packages/cache/workers/aiChat/identity";
import { transientDescriptionCache } from "../../../packages/cache/workers/aiChat/imageDescription";
import { mediaInputProbeCache, mediaInputSupportCache } from "../../../packages/cache/workers/aiChat/mediaInputSupport";
import { repliedBotImageBackfills } from "../../../packages/cache/workers/aiChat/botImages";
import { chatBuffers, chatLastActivityTimes, chatSummaries, dirtyMemoryChats, pendingSummaries } from "../../../packages/cache/workers/aiChat/memory";
import { currentMoodState } from "../../../packages/cache/workers/aiChat/mood";
import { openAiClientCache } from "../../../packages/cache/workers/aiChat/openai";
import { compactionChains, compactionPendingCounts } from "../../../packages/cache/workers/aiChat/compaction";
import { catalogs, dirtyPacks, failedEntries, generatingPacks, packSummaries, stickerCatalogRetryState } from "../../../packages/cache/workers/aiChat/stickers/catalog";
import { stickerMenuCache, stickerMenuInflight, stickerMenuRevision } from "../../../packages/cache/workers/aiChat/stickers/menu";
import { failedPacks, inflightStickerSets, stickerSetCache } from "../../../packages/cache/workers/aiChat/stickers/sets";
import { pendingAiTtsReservations, ttsDailyUsage } from "../../../packages/cache/workers/aiChat/ttsUsage";
import { voiceSynthesisRequests } from "../../../packages/cache/workers/aiChat/voiceSynthesis";
import { weatherCache, weatherRefreshController, weatherRefreshTimer } from "../../../packages/cache/workers/aiChat/weather";
import { webDigestRequests } from "../../../packages/cache/workers/aiChat/webDigest";
import { aiChatMaintenanceTimer, aiChatWorkerAbortController, aiChatWorkerDrain, aiChatWorkerQuiescing, inFlightAiWorkerJobs } from "../../../packages/cache/workers/aiChat/worker";
import { BoundedDeque } from "../../../packages/libs/boundedDeque";
import { LinkedQueue } from "../../../packages/libs/linkedQueue";
import { timestampDequeContents, timestampDequeOf } from "../../helpers/timestampDeque";
import { logger } from "../../../packages/infra/logger";
import { VERBATIM_CONTEXT_MAX } from "../../../packages/consts/aiChat/memory";
import { reserveReplyDelivery } from "../../../packages/workers/aiChat/replyDelivery";
import type { ChatActionHeartbeatEntry } from "../../../packages/types/aiChat/chatAction";
import type { BufferedMessage } from "../../../packages/types/aiChat/memory";
import type { QueuedReplyTrigger, ReplyDeliveryTurn } from "../../../packages/types/aiChat/replies";
import {
  abortActiveAiChatReplies,
  invalidateChatReplies,
  pruneIdleReplyGeneration,
  pruneIdleReplyGenerations,
  quiesceAiChatReplies,
  replyGenerationSignal,
  trackReplyGenerationTask,
} from "../../../packages/workers/aiChat/replyGeneration";

afterEach(() => {
  resetAiChatWorkerCacheForTest();
});

describe("AI 回复代际状态", () => {
  test("失效操作回收旧 epoch，清除排队/限频/心跳，但保留在途计数到 finally", async () => {
    const queue = new LinkedQueue<QueuedReplyTrigger>();
    queue.push({ triggerSenderId: 7, replyToMessageId: 1, telegramBackpressured: false, messageThreadId: undefined, imageGenerationRequested: false, senderName: "Alice", text: "hello" });
    pendingReplyTriggers.set(-1001, queue);
    pendingOverflowNotices.set(-1001, undefined);
    longTriggerTimes.set(-1001, timestampDequeOf([Date.now()], RATE_LIMIT_LONG_MAX_TRIGGERS));
    rateLimitNoticeTimes.set(-1001, Date.now());
    activeReplyCounts.set(-1001, 1);
    const timer = setInterval(() => {}, 60_000);
    typingHeartbeats.set(-1001, {
      timer,
      refCount: 1,
      action: "typing",
      messageThreadId: undefined,
      owner: {},
      lastOwner: null,
      sendChain: Promise.resolve(),
      pendingSend: false,
      pendingSendDeduplicate: true,
      lastSentPhase: "typing",
      lastSentThreadId: undefined,
      lastSentAt: Date.now(),
      restUntil: 0,
      restTimer: null,
      inflight: new Set(),
      consecutiveFailures: 0,
    } satisfies ChatActionHeartbeatEntry);
    const captured: number = cachedReplyGeneration(-1001);

    await invalidateChatReplies(-1001);

    expect(replyGenerations.has(-1001)).toBe(false);
    expect(isCachedReplyGenerationCurrent(-1001, captured)).toBe(false);
    expect(cachedReplyGeneration(-1001)).not.toBe(captured);
    expect(pendingReplyTriggers.has(-1001)).toBe(false);
    expect(pendingOverflowNotices.has(-1001)).toBe(false);
    expect(longTriggerTimes.has(-1001)).toBe(false);
    expect(rateLimitNoticeTimes.has(-1001)).toBe(false);
    expect(typingHeartbeats.has(-1001)).toBe(false);
    expect(activeReplyCounts.get(-1001)).toBe(1);
  });

  test("失效先中止旧代信号，并等待该代全部 generation-sensitive 任务 settle", async () => {
    const chatId: number = -1006;
    const generation: number = cachedReplyGeneration(chatId);
    const signal: AbortSignal = replyGenerationSignal(generation);
    let settleTask: (() => void) | undefined;
    const task: Promise<void> = new Promise<void>((resolve: () => void): void => {
      settleTask = resolve;
    });
    trackReplyGenerationTask(chatId, generation, task);

    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout");
    try {
      let invalidationSettled: boolean = false;
      const invalidated: Promise<void> = invalidateChatReplies(chatId).then((): void => {
        invalidationSettled = true;
      });
      await Promise.resolve();

      expect(signal.aborted).toBeTrue();
      expect(invalidationSettled).toBeFalse();
      settleTask?.();
      await invalidated;
      expect(invalidationSettled).toBeTrue();
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
    } finally {
      clearTimeoutSpy.mockRestore();
    }
  });

  test("失效等待到期仍保留旧代发送容量，真实收尾后才释放", async () => {
    const chatId: number = -1007;
    const generation: number = cachedReplyGeneration(chatId);
    const turns = Array.from({ length: REPLY_DELIVERY_MAX_PER_CHAT }, () => reserveReplyDelivery(chatId)!);
    let settleTask: (() => void) | undefined;
    const task: Promise<void> = new Promise<void>((resolve: () => void): void => {
      settleTask = resolve;
    });
    const cleanup = task.then(async () => {
      for (const turn of turns) await turn.finish();
    });
    trackReplyGenerationTask(chatId, generation, cleanup);

    const originalSetTimeout: typeof setTimeout = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    const timer = { unref(): void {} } as ReturnType<typeof setTimeout>;
    const loggerErrorSpy = spyOn(logger, "error").mockImplementation(
      (..._args: unknown[]): void => {}
    );
    globalThis.setTimeout = ((callback: () => void): ReturnType<typeof setTimeout> => {
      expire = callback;
      return timer;
    }) as typeof setTimeout;

    try {
      const invalidated: Promise<void> = invalidateChatReplies(chatId);
      expire?.();
      await invalidated;

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        "AI chat invalidation gave up waiting on generation tasks; they stay generation-guarded and cannot write anymore.",
        { chatId, pendingTasks: 1, timeoutMs: AI_CHAT_INVALIDATE_DRAIN_TIMEOUT_MS }
      );
      expect(replyGenerationTasks.size).toBe(0);
      expect(cachedReplyGeneration(chatId)).not.toBe(generation);
      expect(replyDeliveryTotal.current).toBe(REPLY_DELIVERY_MAX_PER_CHAT);
      expect(reserveReplyDelivery(chatId)).toBeUndefined();
    } finally {
      settleTask?.();
      globalThis.setTimeout = originalSetTimeout;
      loggerErrorSpy.mockRestore();
      await cleanup;
    }
    expect(replyDeliveryTotal.current).toBe(0);
  });

  test("Worker 排空会中止全部代次并等待所有 generation-sensitive 任务", async () => {
    const firstGeneration: number = cachedReplyGeneration(-1008);
    const secondGeneration: number = cachedReplyGeneration(-1009);
    const firstSignal: AbortSignal = replyGenerationSignal(firstGeneration);
    const secondSignal: AbortSignal = replyGenerationSignal(secondGeneration);
    let settleFirst: (() => void) | undefined;
    let settleSecond: (() => void) | undefined;
    trackReplyGenerationTask(-1008, firstGeneration, new Promise<void>((resolve: () => void): void => {
      settleFirst = resolve;
    }));
    trackReplyGenerationTask(-1009, secondGeneration, new Promise<void>((resolve: () => void): void => {
      settleSecond = resolve;
    }));

    let drained: boolean = false;
    const drain: Promise<void> = quiesceAiChatReplies().then((): void => { drained = true; });
    await Promise.resolve();

    expect(firstSignal.aborted).toBeTrue();
    expect(secondSignal.aborted).toBeTrue();
    expect(replyGenerations.size).toBe(0);
    expect(drained).toBeFalse();

    settleFirst!();
    await Promise.resolve();
    expect(drained).toBeFalse();
    settleSecond!();
    await drain;

    expect(drained).toBeTrue();
    expect(replyGenerationTasks.size).toBe(0);
    expect(replyAbortControllers.size).toBe(0);
  });

  test("发送槽位打满期间排队入列且无 replyGenerations 键的群在 quiesceAiChatReplies 后彻底清理", async () => {
    const busyChatId: number = -3100;
    const queuedOnlyChatId: number = -3101;
    const overflowOnlyChatId: number = -3102;

    // 占满全局 REPLY_DELIVERY_MAX_TOTAL 发送槽位，模拟新触发落入排队与溢出提示且不分配 replyGenerations。
    const turns: ReplyDeliveryTurn[] = [];
    for (let index: number = 0; index < REPLY_DELIVERY_MAX_TOTAL; index += 1) {
      const turn: ReplyDeliveryTurn | undefined = reserveReplyDelivery(busyChatId - index);
      if (turn === undefined) throw new Error("Expected delivery reservation to succeed.");
      turns.push(turn);
    }

    try {
      expect(reserveReplyDelivery(queuedOnlyChatId)).toBeUndefined();

      const activeGeneration: number = cachedReplyGeneration(busyChatId);
      const activeSignal: AbortSignal = replyGenerationSignal(activeGeneration);
      const activeTask: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      trackReplyGenerationTask(busyChatId, activeGeneration, activeTask.promise);

      const triggerQueue: LinkedQueue<QueuedReplyTrigger> = new LinkedQueue<QueuedReplyTrigger>();
      triggerQueue.push({
        triggerSenderId: 7,
        replyToMessageId: 101,
        telegramBackpressured: false,
        messageThreadId: undefined,
        imageGenerationRequested: false,
        senderName: "Alice",
        text: "queued-trigger",
      });
      pendingReplyTriggers.set(queuedOnlyChatId, triggerQueue);
      longTriggerTimes.set(queuedOnlyChatId, timestampDequeOf([Date.now()], RATE_LIMIT_LONG_MAX_TRIGGERS));
      rateLimitNoticeTimes.set(queuedOnlyChatId, Date.now());
      pendingOverflowNotices.set(overflowOnlyChatId, 55);

      expect(replyGenerations.has(queuedOnlyChatId)).toBeFalse();
      expect(replyGenerations.has(overflowOnlyChatId)).toBeFalse();

      const quiescing: Promise<void> = quiesceAiChatReplies();
      expect(activeSignal.aborted).toBeTrue();
      expect(replyGenerations.size).toBe(0);
      expect(pendingReplyTriggers.has(queuedOnlyChatId)).toBeFalse();
      expect(longTriggerTimes.has(queuedOnlyChatId)).toBeFalse();
      expect(rateLimitNoticeTimes.has(queuedOnlyChatId)).toBeFalse();
      expect(pendingOverflowNotices.has(overflowOnlyChatId)).toBeFalse();

      activeTask.resolve();
      await quiescing;
      expect(replyGenerationTasks.size).toBe(0);
      expect(replyAbortControllers.size).toBe(0);
    } finally {
      for (const turn of turns) {
        turn.commit();
        await turn.finish();
      }
    }
  });

  test("Worker 重建清理边界会清空所有领域缓存并停止心跳 timer", () => {
    botInfoState.current = { id: 1, username: "bot", first_name: "Bot" };
    const messages = new BoundedDeque<BufferedMessage>(VERBATIM_CONTEXT_MAX);
    messages.push(bufferedMessageFixture({ messageId: 2, id: 2, firstName: "Alice", lastName: "", text: "hi", at: "" }));
    chatBuffers.set(-1002, messages);
    dirtyMemoryChats.add(-1002);
    currentMoodState.current = {
      mood: { name: "平静", weight: 1, instruction: "保持平静" },
      expiresAt: Date.now() + 60_000,
    };
    chatLastActivityTimes.set(-1002, Date.now());
    compactionChains.set(-1002, Promise.resolve());
    compactionPendingCounts.set(-1002, 1);
    pendingOverflowNotices.set(-1002, undefined);
    const timer = setInterval(() => {}, 60_000);
    typingHeartbeats.set(-1002, {
      timer,
      refCount: 1,
      action: "choose_sticker",
      messageThreadId: undefined,
      owner: {},
      lastOwner: null,
      sendChain: Promise.resolve(),
      pendingSend: false,
      pendingSendDeduplicate: true,
      lastSentPhase: "choose_sticker",
      lastSentThreadId: undefined,
      lastSentAt: Date.now(),
      restUntil: 0,
      restTimer: null,
      inflight: new Set(),
      consecutiveFailures: 0,
    });

    anthropicClientCache.current = new Map();
    geminiClientCache.current = new Map();
    openAiClientCache.current = new Map();
    transientDescriptionCache.set("u1", Promise.resolve("desc"));
    mediaInputSupportCache.current = {
      vision: { support: "supported", transientFailures: 0, nextProbeAt: 0, configGeneration: 1 },
      voice: { support: "unknown", transientFailures: 0, nextProbeAt: 0, configGeneration: 1 },
    };
    mediaInputProbeCache.current = { vision: null, voice: null };
    catalogs.set("pack", new Map());
    packSummaries.set("pack", "summary");
    dirtyPacks.add("pack");
    failedEntries.set("pack", new Map());
    generatingPacks.set("pack", Promise.resolve());
    stickerCatalogRetryState.lastAttemptAt = 123;
    stickerMenuRevision.current = 5;
    stickerMenuCache.current = { revision: 5, menu: [] };
    stickerMenuInflight.current = { revision: 5, promise: Promise.resolve([]) };
    stickerSetCache.set("pack", {} as never);
    failedPacks.set("pack", 123);
    inflightStickerSets.set("pack", Promise.resolve(null));
    ttsDailyUsage.current = { windowStartedAt: 1_000, agentCount: 1, reserveCount: 1 };
    pendingAiTtsReservations.current = 2;
    const voiceController = new AbortController();
    voiceSynthesisRequests.set(1, voiceController);
    const weatherController = new AbortController();
    weatherCache.current = {
      currentTemperatureC: 20,
      currentCondition: "晴",
      todayMaxC: 24,
      todayMinC: 15,
      todayCondition: "晴",
    };
    weatherRefreshTimer.current = setInterval(() => {}, 60_000);
    weatherRefreshController.current = weatherController;
    const digestController = new AbortController();
    webDigestRequests.set(2, digestController);
    aiChatMaintenanceTimer.current = setInterval(() => {}, 60_000);
    aiChatWorkerQuiescing.current = true;
    aiChatWorkerDrain.current = Promise.resolve();
    inFlightAiWorkerJobs.add(Promise.resolve());
    const previousWorkerAbort = aiChatWorkerAbortController.current;

    resetAiChatWorkerCacheForTest();

    expect(botInfoState.current).toBeNull();
    expect(chatBuffers.size).toBe(0);
    expect(dirtyMemoryChats.size).toBe(0);
    expect(currentMoodState.current).toBeNull();
    expect(chatLastActivityTimes.size).toBe(0);
    expect(compactionChains.size).toBe(0);
    expect(compactionPendingCounts.size).toBe(0);
    expect(pendingOverflowNotices.size).toBe(0);
    expect(typingHeartbeats.size).toBe(0);
    expect(anthropicClientCache.current).toBeNull();
    expect(geminiClientCache.current).toBeNull();
    expect(openAiClientCache.current).toBeNull();
    expect(transientDescriptionCache.size).toBe(0);
    expect(mediaInputSupportCache.current).toBeNull();
    expect(mediaInputProbeCache.current).toBeNull();
    expect(catalogs.size).toBe(0);
    expect(packSummaries.size).toBe(0);
    expect(dirtyPacks.size).toBe(0);
    expect(failedEntries.size).toBe(0);
    expect(generatingPacks.size).toBe(0);
    expect(stickerCatalogRetryState.lastAttemptAt).toBe(0);
    expect(stickerMenuRevision.current).toBe(0);
    expect(stickerMenuCache.current).toBeNull();
    expect(stickerMenuInflight.current).toBeNull();
    expect(stickerSetCache.size).toBe(0);
    expect(failedPacks.size).toBe(0);
    expect(inflightStickerSets.size).toBe(0);
    expect(ttsDailyUsage.current).toBeNull();
    expect(pendingAiTtsReservations.current).toBe(0);
    expect(voiceController.signal.aborted).toBeTrue();
    expect(voiceSynthesisRequests.size).toBe(0);
    expect(weatherCache.current).toBeNull();
    expect(weatherRefreshTimer.current).toBeNull();
    expect(weatherController.signal.aborted).toBeTrue();
    expect(weatherRefreshController.current).toBeNull();
    expect(digestController.signal.aborted).toBeTrue();
    expect(webDigestRequests.size).toBe(0);
    expect(aiChatMaintenanceTimer.current).toBeNull();
    expect(aiChatWorkerQuiescing.current).toBeFalse();
    expect(aiChatWorkerDrain.current).toBeNull();
    expect(inFlightAiWorkerJobs.size).toBe(0);
    expect(previousWorkerAbort.signal.aborted).toBeTrue();
    expect(aiChatWorkerAbortController.current.signal.aborted).toBeFalse();
  });

  test("统一 sweeper 收掉过期限频状态并保留窗口内记录", () => {
    const now = 1_000_000;
    longTriggerTimes.set(-1003, timestampDequeOf(
      [now - RATE_LIMIT_LONG_WINDOW_MS, now - RATE_LIMIT_LONG_WINDOW_MS + 1],
      RATE_LIMIT_LONG_MAX_TRIGGERS
    ));
    longTriggerTimes.set(-1004, timestampDequeOf(
      [now - RATE_LIMIT_LONG_WINDOW_MS - 1],
      RATE_LIMIT_LONG_MAX_TRIGGERS
    ));
    rateLimitNoticeTimes.set(-1003, now - RATE_LIMIT_NOTICE_COOLDOWN_MS + 1);
    rateLimitNoticeTimes.set(-1004, now - RATE_LIMIT_NOTICE_COOLDOWN_MS);

    sweepAiChatReplyCache(now);

    const swept = longTriggerTimes.get(-1003);
    expect(swept === undefined ? undefined : timestampDequeContents(swept))
      .toEqual([now - RATE_LIMIT_LONG_WINDOW_MS + 1]);
    expect(longTriggerTimes.has(-1004)).toBe(false);
    expect(rateLimitNoticeTimes.has(-1003)).toBe(true);
    expect(rateLimitNoticeTimes.has(-1004)).toBe(false);
  });

  test("时钟回拨时整体丢弃未来的长窗口与提示冷却", () => {
    const now = 1_000_000;
    longTriggerTimes.set(-1005, timestampDequeOf(
      [now + 1, now + RATE_LIMIT_LONG_WINDOW_MS * 10],
      RATE_LIMIT_LONG_MAX_TRIGGERS
    ));
    rateLimitNoticeTimes.set(-1005, now + 1);

    sweepAiChatReplyCache(now);

    expect(longTriggerTimes.has(-1005)).toBe(false);
    expect(rateLimitNoticeTimes.has(-1005)).toBe(false);
  });

  test("在途任务排空后立即释放空闲取消控制器；同代后续新任务按需重建且仍响应群失效与停机", async () => {
    const chatId: number = -2001;
    // 保留记忆，确保代际留在 replyGenerations 中，但空闲控制器仍应释放。
    const messages = new BoundedDeque<BufferedMessage>(VERBATIM_CONTEXT_MAX);
    messages.push(bufferedMessageFixture({ messageId: 1, id: 2, firstName: "Alice", lastName: "", text: "hi", at: "" }));
    chatBuffers.set(chatId, messages);
    const generation: number = cachedReplyGeneration(chatId);

    const firstSignal: AbortSignal = replyGenerationSignal(generation);
    const firstTask = Promise.withResolvers<void>();
    trackReplyGenerationTask(chatId, generation, firstTask.promise);
    expect(replyAbortControllers.has(generation)).toBeTrue();
    expect(firstSignal.aborted).toBeFalse();

    firstTask.resolve();
    await firstTask.promise;
    await Bun.sleep(0);
    expect(replyGenerationTasks.has(generation)).toBeFalse();
    expect(replyAbortControllers.has(generation)).toBeFalse();
    expect(replyGenerations.get(chatId)).toBe(generation);

    // 同一代后续任务再次获取信号时重建控制器，且群失效立即中止它。
    const secondSignal: AbortSignal = replyGenerationSignal(generation);
    expect(secondSignal.aborted).toBeFalse();
    expect(replyAbortControllers.has(generation)).toBeTrue();
    const secondTask = Promise.withResolvers<void>();
    trackReplyGenerationTask(chatId, generation, secondTask.promise);

    const invalidation = invalidateChatReplies(chatId);
    expect(secondSignal.aborted).toBeTrue();
    secondTask.resolve();
    await invalidation;
    expect(replyAbortControllers.has(generation)).toBeFalse();

    // 再起一代并验证停机排空同样能中止重建出的控制器。
    const nextGen: number = cachedReplyGeneration(chatId);
    const thirdSignal: AbortSignal = replyGenerationSignal(nextGen);
    const thirdTask = Promise.withResolvers<void>();
    trackReplyGenerationTask(chatId, nextGen, thirdTask.promise);
    const quiesce = quiesceAiChatReplies();
    expect(thirdSignal.aborted).toBeTrue();
    thirdTask.resolve();
    await quiesce;
    expect(replyAbortControllers.size).toBe(0);
  });

  test("停机排空期间调用 replyGenerationSignal 直接返回已中止信号且不写入 replyAbortControllers", () => {
    const generation: number = cachedReplyGeneration(-2002);
    aiChatWorkerQuiescing.current = true;

    const signal: AbortSignal = replyGenerationSignal(generation);

    expect(signal.aborted).toBeTrue();
    expect(replyAbortControllers.size).toBe(0);
  });

  test("pruneIdleReplyGeneration 核对全部关联状态后才回收空闲代际，不重置限频且阻止迟到写回", async () => {
    const chatId: number = -2003;
    const now: number = 1_000_000;
    const generation: number = cachedReplyGeneration(chatId);

    // 1. 存在限频窗口时不回收，也不清空限频状态。
    longTriggerTimes.set(chatId, timestampDequeOf([now], RATE_LIMIT_LONG_MAX_TRIGGERS));
    rateLimitNoticeTimes.set(chatId, now);
    expect(pruneIdleReplyGeneration(chatId)).toBeFalse();
    expect(replyGenerations.get(chatId)).toBe(generation);
    expect(longTriggerTimes.has(chatId)).toBeTrue();
    expect(rateLimitNoticeTimes.has(chatId)).toBeTrue();

    // 2. 限频窗口过期清扫后，只要仍有记忆、排队触发、溢出提示、投递计数、识图回填、压缩或心跳之一，均不得回收。
    sweepAiChatReplyCache(now + Math.max(RATE_LIMIT_LONG_WINDOW_MS, RATE_LIMIT_NOTICE_COOLDOWN_MS) + 1);
    expect(longTriggerTimes.has(chatId)).toBeFalse();
    expect(rateLimitNoticeTimes.has(chatId)).toBeFalse();

    const blockers: readonly Readonly<{ label: string; setup: () => void; cleanup: () => void }>[] = [
      { label: "chatSummaries", setup: () => { const d = new BoundedDeque<string>(1); d.push("s"); chatSummaries.set(chatId, d); }, cleanup: () => { chatSummaries.delete(chatId); } },
      { label: "pendingSummaries", setup: () => { pendingSummaries.set(chatId, "p"); }, cleanup: () => { pendingSummaries.delete(chatId); } },
      { label: "activeReplyCounts", setup: () => { activeReplyCounts.set(chatId, 1); }, cleanup: () => { activeReplyCounts.delete(chatId); } },
      { label: "pendingReplyTriggers", setup: () => { const q = new LinkedQueue<QueuedReplyTrigger>(); q.push({ triggerSenderId: 1, replyToMessageId: 1, telegramBackpressured: false, messageThreadId: undefined, imageGenerationRequested: false, senderName: "A", text: "t" }); pendingReplyTriggers.set(chatId, q); }, cleanup: () => { pendingReplyTriggers.delete(chatId); } },
      { label: "pendingOverflowNotices", setup: () => { pendingOverflowNotices.set(chatId, undefined); }, cleanup: () => { pendingOverflowNotices.delete(chatId); } },
      { label: "replyDeliveryWindows", setup: () => { replyDeliveryWindows.set(chatId, { queue: new LinkedQueue(), directModelActive: false }); }, cleanup: () => { replyDeliveryWindows.delete(chatId); } },
      { label: "replyDeliveryCounts", setup: () => { replyDeliveryCounts.set(chatId, 1); }, cleanup: () => { replyDeliveryCounts.delete(chatId); } },
      { label: "repliedBotImageBackfills", setup: () => { repliedBotImageBackfills.set(chatId, new Map([[1, Promise.resolve()]])); }, cleanup: () => { repliedBotImageBackfills.delete(chatId); } },
      { label: "compactionPendingCounts", setup: () => { compactionPendingCounts.set(chatId, 1); }, cleanup: () => { compactionPendingCounts.delete(chatId); } },
      { label: "compactionChains", setup: () => { compactionChains.set(chatId, Promise.resolve()); }, cleanup: () => { compactionChains.delete(chatId); } },
    ];
    for (const blocker of blockers) {
      blocker.setup();
      expect(pruneIdleReplyGeneration(chatId)).toBeFalse();
      expect(replyGenerations.get(chatId)).toBe(generation);
      blocker.cleanup();
    }

    // 3. 全部状态清空后，pruneIdleReplyGenerations 回收代际；旧代际彻底失效，新分配获得更大编号。
    pruneIdleReplyGenerations();
    expect(replyGenerations.has(chatId)).toBeFalse();
    expect(isCachedReplyGenerationCurrent(chatId, generation)).toBeFalse();
    const nextGeneration: number = cachedReplyGeneration(chatId);
    expect(nextGeneration).toBeGreaterThan(generation);
    expect(isCachedReplyGenerationCurrent(chatId, generation)).toBeFalse();
  });

  test("abortActiveAiChatReplies 中止在途代际并清掉排队触发，但不进入停机排空也不清记忆", async () => {
    const chatId: number = -2004;
    const messages = new BoundedDeque<BufferedMessage>(VERBATIM_CONTEXT_MAX);
    messages.push(bufferedMessageFixture({ messageId: 1, id: 2, firstName: "Alice", lastName: "", text: "keep", at: "" }));
    chatBuffers.set(chatId, messages);
    const generation: number = cachedReplyGeneration(chatId);
    const signal: AbortSignal = replyGenerationSignal(generation);
    const pending = Promise.withResolvers<void>();
    trackReplyGenerationTask(chatId, generation, pending.promise);
    const queue = new LinkedQueue<QueuedReplyTrigger>();
    queue.push({ triggerSenderId: 1, replyToMessageId: 1, telegramBackpressured: false, messageThreadId: undefined, imageGenerationRequested: false, senderName: "A", text: "t" });
    pendingReplyTriggers.set(chatId, queue);

    abortActiveAiChatReplies();

    expect(signal.aborted).toBeTrue();
    expect(aiChatWorkerQuiescing.current).toBeFalse();
    expect(replyGenerations.has(chatId)).toBeFalse();
    expect(pendingReplyTriggers.has(chatId)).toBeFalse();
    expect(chatBuffers.has(chatId)).toBeTrue();

    pending.resolve();
    await pending.promise;
    await Bun.sleep(0);
    expect(replyAbortControllers.size).toBe(0);
  });
});
