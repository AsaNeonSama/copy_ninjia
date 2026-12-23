/** owner: workers/aiChat。AI 闲聊 Worker 按群运行时缓存失效与测试重置聚合入口。 */

import { anthropicClientCache } from "./anthropic";
import { repliedBotImageBackfills } from "./botImages";
import { compactionPendingCounts, resetAiChatCompactionCache } from "./compaction";
import { geminiClientCache } from "./gemini";
import { clearChatHeartbeatCache, resetAiChatHeartbeatCache } from "./heartbeat";
import { resetAiChatIdentityCache } from "./identity";
import { transientDescriptionCache } from "./imageDescription";
import { resetImageGenerationCache } from "./imageGeneration";
import { resetImageReferenceAlbumCache } from "./imageReferenceAlbums";
import { mediaInputProbeCache, mediaInputSupportCache } from "./mediaInputSupport";
import { resetMediaTasksCache } from "./mediaTasks";
import { resetAiChatMemoryCache } from "./memory";
import { resetAiChatMoodCache } from "./mood";
import { openAiClientCache } from "./openai";
import { resetAiProviderSchedulerCache } from "./providerScheduler";
import { invalidateChatReplyCache, resetAiChatReplyCache } from "./replies";
import { resetReplyPrefixCache } from "./replyPrefix";
import {
  catalogs,
  dirtyPacks,
  failedEntries,
  generatingPacks,
  packSummaries,
  stickerCatalogRetryState,
} from "./stickers/catalog";
import {
  stickerMenuCache,
  stickerMenuInflight,
  stickerMenuRevision,
} from "./stickers/menu";
import { failedPacks, inflightStickerSets, stickerSetCache } from "./stickers/sets";
import { pendingAiTtsReservations, ttsDailyUsage } from "./ttsUsage";
import { voiceSynthesisRequests } from "./voiceSynthesis";
import { weatherCache, weatherRefreshController, weatherRefreshTimer } from "./weather";
import { webDigestRequests } from "./webDigest";
import {
  aiChatMaintenanceTimer,
  aiChatWorkerAbortController,
  aiChatWorkerDrain,
  aiChatWorkerQuiescing,
  inFlightAiWorkerJobs,
} from "./worker";

/**
 * 清理指定群的回复轮、聊天动作心跳、识图回填等待与压缩挂起计数缓存。
 *
 * @param chatId 群聊 ID
 */
export function invalidateChatRuntimeCache(chatId: number): void {
  invalidateChatReplyCache(chatId);
  clearChatHeartbeatCache(chatId);
  repliedBotImageBackfills.delete(chatId);
  compactionPendingCounts.delete(chatId);
}

/** 重置 `packages/cache/workers/aiChat/` 下全部子领域缓存（测试隔离用）。 */
export function resetAiChatWorkerCacheForTest(): void {
  anthropicClientCache.current = null;
  repliedBotImageBackfills.clear();
  resetAiChatCompactionCache();
  geminiClientCache.current = null;
  resetAiChatHeartbeatCache();
  resetAiChatIdentityCache();
  transientDescriptionCache.clear();
  resetImageGenerationCache();
  resetImageReferenceAlbumCache();
  mediaInputSupportCache.current = null;
  mediaInputProbeCache.current = null;
  resetMediaTasksCache();
  resetAiChatMemoryCache();
  resetAiChatMoodCache();
  openAiClientCache.current = null;
  resetAiProviderSchedulerCache();
  resetAiChatReplyCache();
  resetReplyPrefixCache();
  catalogs.clear();
  packSummaries.clear();
  dirtyPacks.clear();
  failedEntries.clear();
  generatingPacks.clear();
  stickerCatalogRetryState.lastAttemptAt = 0;
  stickerMenuRevision.current = 0;
  stickerMenuCache.current = null;
  stickerMenuInflight.current = null;
  stickerSetCache.clear();
  failedPacks.clear();
  inflightStickerSets.clear();
  ttsDailyUsage.current = null;
  pendingAiTtsReservations.current = 0;
  for (const controller of voiceSynthesisRequests.values()) controller.abort();
  voiceSynthesisRequests.clear();
  weatherCache.current = null;
  if (weatherRefreshTimer.current !== null) {
    clearInterval(weatherRefreshTimer.current);
    weatherRefreshTimer.current = null;
  }
  weatherRefreshController.current?.abort();
  weatherRefreshController.current = null;
  for (const controller of webDigestRequests.values()) controller.abort();
  webDigestRequests.clear();
  if (aiChatMaintenanceTimer.current !== null) {
    clearInterval(aiChatMaintenanceTimer.current);
    aiChatMaintenanceTimer.current = null;
  }
  aiChatWorkerQuiescing.current = false;
  aiChatWorkerDrain.current = null;
  inFlightAiWorkerJobs.clear();
  aiChatWorkerAbortController.current.abort();
  aiChatWorkerAbortController.current = new AbortController();
}
