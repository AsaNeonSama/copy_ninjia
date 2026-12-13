/**
 * Anti-Raid Worker 侧的群关联频道查询与 TTL 缓存：识别讨论组是否绑定关联频道，供评论区预入群豁免判定使用。
 */
import { telegramSignal } from "../../libs/telegramSignal";
import { logger } from "../../infra/logger";
import { telegramApi } from "../../infra/telegram";
import {
  LINKED_CHANNEL_FETCH_TIMEOUT_MS,
  LINKED_CHANNEL_TTL_MS,
} from "../../consts/antiRaid/cache";
import {
  cacheLinkedChannel,
  linkedChannelCacheGeneration,
  linkedChannelFetches,
  linkedChannels,
} from "../../cache/workers/antiRaid/linkedChannels";
import type { LinkedChannelCache } from "../../types/antiRaid/internal";
import type { ChatFullInfo } from "grammy/types";
import { trackAntiRaidTask } from "./taskTracker";
import { isRecordedWithin } from "../../libs/clockWindow";
import { getOrCreateKeyedTask } from "../../libs/keyedTask";

/**
 * 只读取未过期缓存。undefined 表示必须异步确认，不能据此豁免。
 * @param chatId 群组 ID。
 * @returns 已缓存时返回是否绑定关联频道；未缓存或已过期时返回 undefined。
 */
export function cachedChatHasLinkedChannel(chatId: number): boolean | undefined {
  const cached: LinkedChannelCache | undefined = linkedChannels.get(chatId);
  if (cached && isRecordedWithin(cached.fetchedAt, Date.now(), LINKED_CHANNEL_TTL_MS)) return cached.hasLinked;
  return undefined;
}

/**
 * 拉取本群是否有关联频道，同群请求复用在途 Promise。查询失败不写缓存并返回
 * undefined，让本次消息保持普通待验证语义；下一条消息仍可重新查询。
 * @param chatId 群组 ID。
 * @returns 查询成功时返回是否绑定关联频道；查询失败、缓存世代已切换或该群已被停用清理时返回 undefined。
 */
export function fetchChatHasLinkedChannel(chatId: number): Promise<boolean | undefined> {
  const generation: number = linkedChannelCacheGeneration.current;
  const inFlight: Promise<void> = getOrCreateKeyedTask(linkedChannelFetches, chatId, (): Promise<void> =>
    telegramApi.getChat(chatId, telegramSignal(AbortSignal.timeout(LINKED_CHANNEL_FETCH_TIMEOUT_MS)))
      .then((chat: ChatFullInfo): void => {
        if (linkedChannelCacheGeneration.current !== generation || linkedChannelFetches.get(chatId) !== inFlight) return;
        cacheLinkedChannel(chatId, "linked_chat_id" in chat && chat.linked_chat_id !== undefined);
      })
      .catch((error: unknown): void => {
        logger.error("Error fetching linked channel info:", { chatId }, error);
      })
  );
  const task: Promise<boolean | undefined> = inFlight.then((): boolean | undefined => cachedChatHasLinkedChannel(chatId));
  return trackAntiRaidTask({ task });
}
