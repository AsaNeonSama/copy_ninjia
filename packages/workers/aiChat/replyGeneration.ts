/**
 * AI 回复代际（generation）及其关联异步任务的生命周期管理。
 * 代际在当前 isolate 内单调递增；在途任务排空时释放空闲取消控制器并按条件回收彻底空闲的代际条目，
 * 群失效、配置降级或停机时同步中止取消控制器并等待或隔离在途任务结算。
 */

import {
  activeReplyCounts,
  longTriggerTimes,
  pendingOverflowNotices,
  pendingReplyTriggers,
  rateLimitNoticeTimes,
  replyAbortControllers,
  replyDeliveryCounts,
  replyDeliveryWindows,
  replyGenerationTasks,
  replyGenerations,
} from "../../cache/workers/aiChat/replies";
import { repliedBotImageBackfills } from "../../cache/workers/aiChat/botImages";
import { compactionChains, compactionPendingCounts } from "../../cache/workers/aiChat/compaction";
import { typingHeartbeats } from "../../cache/workers/aiChat/heartbeat";
import { invalidateChatRuntimeCache } from "../../cache/workers/aiChat/index";
import { hasChatMemory } from "../../cache/workers/aiChat/memory";
import { aiChatWorkerQuiescing } from "../../cache/workers/aiChat/worker";
import { AI_CHAT_INVALIDATE_DRAIN_TIMEOUT_MS } from "../../consts/lifecycle";
import { logger } from "../../infra/logger";
import { settleWithinBudget } from "../../libs/inflight";

/**
 * 判断目标群是否仍有在途模型调用或当前代际未结算任务。
 *
 * @param chatId 群聊 ID
 * @returns 仍有在途模型调用或当前代际任务未结算时返回 true，否则返回 false
 */
export function hasActiveAiChatTasks(chatId: number): boolean {
  if ((activeReplyCounts.get(chatId) ?? 0) > 0) return true;
  const generation: number | undefined = replyGenerations.get(chatId);
  return generation !== undefined && (replyGenerationTasks.get(generation)?.size ?? 0) > 0;
}

/**
 * 当目标群的记忆、模型轮次、排队触发、溢出提示、发送顺位、在途代际任务、识图回填、压缩链、
 * 心跳与限频状态均已清空时，仅回收其空闲的 `replyGenerations` 与对应取消控制器；
 * 不调用 `invalidateChatReplyCache`，避免误清仍在生效窗口内的限频记录。
 *
 * @param chatId 群聊 ID
 * @returns 已回收该群空闲代际时返回 true，否则返回 false
 */
export function pruneIdleReplyGeneration(chatId: number): boolean {
  const generation: number | undefined = replyGenerations.get(chatId);
  if (generation === undefined) return false;
  if (
    hasChatMemory(chatId) ||
    (activeReplyCounts.get(chatId) ?? 0) > 0 ||
    (pendingReplyTriggers.get(chatId)?.size ?? 0) > 0 ||
    pendingOverflowNotices.has(chatId) ||
    replyDeliveryWindows.has(chatId) ||
    (replyDeliveryCounts.get(chatId) ?? 0) > 0 ||
    (replyGenerationTasks.get(generation)?.size ?? 0) > 0 ||
    repliedBotImageBackfills.has(chatId) ||
    (compactionPendingCounts.get(chatId) ?? 0) > 0 ||
    compactionChains.has(chatId) ||
    typingHeartbeats.has(chatId) ||
    longTriggerTimes.has(chatId) ||
    rateLimitNoticeTimes.has(chatId)
  ) {
    return false;
  }
  replyGenerations.delete(chatId);
  replyAbortControllers.delete(generation);
  return true;
}

/** 扫描并回收所有已彻底空闲（无记忆、无在途任务且限频窗口已清扫）的群回复代际条目。 */
export function pruneIdleReplyGenerations(): void {
  for (const chatId of [...replyGenerations.keys()]) {
    pruneIdleReplyGeneration(chatId);
  }
}

/**
 * 记忆淘汰时清理群运行时缓存，并在无在途任务时回收取消控制器。
 *
 * @param chatId 群聊 ID
 */
export function evictChatReplyGeneration(chatId: number): void {
  const generation: number | undefined = replyGenerations.get(chatId);
  invalidateChatRuntimeCache(chatId);
  if (generation === undefined) return;
  if (!replyGenerationTasks.has(generation)) replyAbortControllers.delete(generation);
}

/**
 * 获取或创建指定代际的取消信号；Worker 已进入停机排空阶段时直接返回已中止信号且不写入缓存表。
 *
 * @param generation 回复代际编号
 * @returns 绑定该回复代际生命周期的 AbortSignal
 */
export function replyGenerationSignal(generation: number): AbortSignal {
  if (aiChatWorkerQuiescing.current) {
    return AbortSignal.abort(new DOMException("AI chat Worker is quiescing.", "AbortError"));
  }
  let controller: AbortController | undefined = replyAbortControllers.get(generation);
  if (controller === undefined) {
    controller = new AbortController();
    replyAbortControllers.set(generation, controller);
  }
  return controller.signal;
}

/**
 * 登记受代际生命周期约束的异步任务，任务集合排空时释放空闲控制器并尝试回收彻底空闲的群代际。
 *
 * @param chatId 群聊 ID
 * @param generation 所属回复代际编号
 * @param task 待追踪的异步任务 Promise
 */
export function trackReplyGenerationTask(
  chatId: number,
  generation: number,
  task: Promise<void>
): void {
  let tasks: Set<Promise<void>> | undefined = replyGenerationTasks.get(generation);
  if (tasks === undefined) {
    tasks = new Set();
    replyGenerationTasks.set(generation, tasks);
  }
  tasks.add(task);
  void task.finally((): void => {
    const current: Set<Promise<void>> | undefined = replyGenerationTasks.get(generation);
    current?.delete(task);
    if (current?.size === 0) {
      replyGenerationTasks.delete(generation);
      replyAbortControllers.delete(generation);
      pruneIdleReplyGeneration(chatId);
    }
  }).catch((error: unknown): void => {
    logger.error("Tracked AI reply generation task rejected unexpectedly:", { chatId, generation }, error);
  });
}

/**
 * 收集当前持有回复代际、排队触发或待发溢出提示的群聊 ID 并集，供降级中止与停机排空统一清理运行时缓存。
 *
 * @returns 待清理回复运行时缓存的群聊 ID 集合
 */
function activeReplyRuntimeChatIds(): Set<number> {
  return new Set<number>([
    ...replyGenerations.keys(),
    ...pendingReplyTriggers.keys(),
    ...pendingOverflowNotices.keys(),
  ]);
}

/**
 * AI 闲聊配置降级不可用时中止所有在途回复代际任务并清空未启动的群回复运行时缓存（保留滚动记忆与 Worker 后台独立服务）。
 */
export function abortActiveAiChatReplies(): void {
  const chatIds: Set<number> = activeReplyRuntimeChatIds();
  const reason: DOMException = new DOMException("AI chat capability became unavailable.", "AbortError");
  for (const controller of replyAbortControllers.values()) {
    controller.abort(reason);
  }
  for (const chatId of chatIds) {
    invalidateChatRuntimeCache(chatId);
  }
  for (const generation of [...replyAbortControllers.keys()]) {
    if (!replyGenerationTasks.has(generation)) replyAbortControllers.delete(generation);
  }
}

/** 停机时中止全部回复代际控制器、清理运行时缓存并等待所有已登记任务结算。 */
export async function quiesceAiChatReplies(): Promise<void> {
  const chatIds: Set<number> = activeReplyRuntimeChatIds();
  const reason: DOMException = new DOMException("AI chat Worker is quiescing.", "AbortError");
  for (const controller of replyAbortControllers.values()) {
    controller.abort(reason);
  }
  for (const chatId of chatIds) {
    invalidateChatRuntimeCache(chatId);
  }
  while (replyGenerationTasks.size > 0) {
    const tasks: Promise<void>[] = [];
    for (const generationTasks of replyGenerationTasks.values()) {
      tasks.push(...generationTasks);
    }
    if (tasks.length === 0) break;
    await Promise.allSettled(tasks);
  }
  replyAbortControllers.clear();
}

/**
 * 同步中止目标群当前代际并清理运行时缓存，在 AI_CHAT_INVALIDATE_DRAIN_TIMEOUT_MS
 * 预算内等待该代际在途任务结算。
 *
 * @param chatId 群聊 ID
 * @returns 在途任务排空或等待超时后 resolve 的 Promise
 */
export function invalidateChatReplies(chatId: number): Promise<void> {
  const generation: number | undefined = replyGenerations.get(chatId);
  if (generation === undefined) {
    invalidateChatRuntimeCache(chatId);
    return Promise.resolve();
  }
  replyAbortControllers.get(generation)?.abort(
    new DOMException("AI chat generation invalidated.", "AbortError")
  );
  invalidateChatRuntimeCache(chatId);
  const tasks: Set<Promise<void>> | undefined = replyGenerationTasks.get(generation);
  if (tasks === undefined || tasks.size === 0) {
    replyAbortControllers.delete(generation);
    return Promise.resolve();
  }
  const pending: number = tasks.size;
  return settleWithinBudget(tasks, AI_CHAT_INVALIDATE_DRAIN_TIMEOUT_MS).then((settled: boolean): void => {
    if (!settled) {
      logger.error(
        "AI chat invalidation gave up waiting on generation tasks; they stay generation-guarded and cannot write anymore.",
        {
          chatId,
          pendingTasks: pending,
          timeoutMs: AI_CHAT_INVALIDATE_DRAIN_TIMEOUT_MS,
        }
      );
    }
    replyGenerationTasks.delete(generation);
    replyAbortControllers.delete(generation);
  });
}
