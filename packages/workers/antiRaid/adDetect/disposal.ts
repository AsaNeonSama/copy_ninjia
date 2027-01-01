/**
 * 广告命中后的 Worker 侧处置副作用：将命中事件连同待删消息 ID 回投主线程（删消息与处罚
 * 均在主线程复核开关与受保护身份通过后执行，见 docs/cn/04-invariants.md 与
 * antiRaid/adDetect.ts），以及引用类广告首次公开警告和尾随消息清理。
 */

import { workerAtmosphere } from "../atmosphere";
import { formatUserLabel } from "../../../users/userLabel";
import type { AtmosphereTexts } from "../../../types/atmosphere";
import {
  deleteMessage,
  deleteMessages,
  telegramApi,
} from "../../../infra/telegram";
import { sendTemporaryMessageFromMain } from "../../../infra/telegram/workerClient";
import { logger } from "../../../infra/logger";
import { runWithUpdateAbortSignal } from "../../../infra/updateContext";
import {
  adDetectPublishHolder,
  adDetectStopping,
  inFlightReferencedAdCleanupTasks,
} from "../../../cache/workers/antiRaid/adDetect";
import { antiRaidDispatchSignal } from "../../../cache/workers/antiRaid/tasks";
import { botCanDeleteIn } from "../botPermissions";
import {
  AD_DETECT_MAX_IN_FLIGHT,
} from "../../../consts/antiRaid/adDetect";
import { isAbortError } from "../../../libs/abortSignal";
import { drainInFlightSet } from "../../../libs/inflight";
import { deleteMessageIdBatches } from "../../../libs/messageDeletion";
import type {
  AdCandidateEntry,
  AdDetectedEvent,
  AdMessageBundle,
  AdPendingDeleteEntry,
  AdSampleMessage,
  AdSampleMessageType,
  AdVerdict,
} from "../../../types/antiRaid/adDetect";
import type { TelegramWorkerTemporaryMessageResult } from "../../../types/telegramWorker";

/** `disposeAdSender` 处置命中广告发送者的参数。 */
export interface DisposeAdSenderParams {
  /** 待处置发送者的待检消息束。 */
  readonly bundle: AdMessageBundle;
  /** 分类器给出的广告判定结果与命中原因。 */
  readonly verdict: AdVerdict;
  /** 本次送检时入选的条目快照（见 bundle.ts 的 selectAdBundleEntries）。 */
  readonly judged: readonly AdCandidateEntry[];
  /** 本次命中是否由入群成员显示名称触发（为 `true` 时主线程将 `mute` 配置降级为本群踢出）。 */
  readonly triggeredByJoinName?: boolean;
}

/** `deleteReferencedAdMessages` 清理首次引用广告警告前消息的参数。 */
export interface DeleteReferencedAdMessagesParams {
  /** 待清理发送者的待检消息束。 */
  readonly bundle: AdMessageBundle;
  /** 本次送检时入选的条目快照。 */
  readonly judged: readonly AdCandidateEntry[];
  /** 仅清理 message_id 不大于该上界的消息。 */
  readonly messageIdThrough: number;
}

/** `disposalMessageIds` 汇总待删除广告消息 ID 集合的参数。 */
interface DisposalMessageIdsParams {
  /** 本次送检时入选的条目快照。 */
  readonly judged: readonly AdCandidateEntry[];
  /** 消息束内当前保留的候选条目列表。 */
  readonly current: readonly AdCandidateEntry[];
  /** 因束内容量淘汰转存的待删消息记录列表。 */
  readonly evictedIds: readonly AdPendingDeleteEntry[];
  /** 消息 ID 上界；缺省不限制上界。 */
  readonly messageIdThrough?: number;
}

/**
 * 生成处置播报使用的发送者展示标签（见 users/userLabel.ts 的 formatUserLabel）。
 *
 * @param bundle 待检消息束。
 * @param atmosphere 当前 Worker 语言包。
 * @returns 格式化后的发送者展示标签。
 */
function adSenderLabel(bundle: AdMessageBundle, atmosphere: AtmosphereTexts): string {
  return formatUserLabel({
    id: bundle.senderId,
    username: bundle.meta.username,
    first_name: bundle.meta.firstName,
    title: bundle.meta.firstName,
    isChannel: bundle.isChannel,
  }, atmosphere);
}

/**
 * 经主线程临时消息边界发送引用类广告公开警告并挂延迟删除。
 *
 * @param bundle 触发引用警告的待检消息束。
 * @returns 主线程临时消息发送结果；发送失败时返回 `undefined`。
 */
export function warnReferencedAdSender(
  bundle: AdMessageBundle
): Promise<TelegramWorkerTemporaryMessageResult | undefined> {
  const atmosphere: AtmosphereTexts = workerAtmosphere();
  return sendTemporaryMessageFromMain({
    purpose: "adWarning",
    chatId: bundle.chatId,
    identityId: bundle.senderId,
    text: atmosphere.NOTICE_TEXTS.adReferenceWarning(adSenderLabel(bundle, atmosphere)),
  });
}

/**
 * 异步清理首次引用警告覆盖的广告消息（受 AD_DETECT_MAX_IN_FLIGHT 上限与停机取消信号约束）。
 *
 * @param params 消息束、送检条目与消息 ID 上界参数。
 */
export function deleteReferencedAdMessages({
  bundle,
  judged,
  messageIdThrough,
}: DeleteReferencedAdMessagesParams): void {
  const signal: AbortSignal = antiRaidDispatchSignal();
  if (signal.aborted || adDetectStopping.current) return;
  const messageIds: number[] = disposalMessageIds({
    judged,
    current: bundle.entries,
    evictedIds: bundle.pendingDeleteIds,
    messageIdThrough,
  });
  logger.info(
    "Ad detection warned sender for referenced ad content and deleted messages.",
    { chatId: bundle.chatId, senderId: bundle.senderId, deletedCount: messageIds.length }
  );
  if (
    messageIds.length === 0 ||
    inFlightReferencedAdCleanupTasks.size >= AD_DETECT_MAX_IN_FLIGHT
  ) {
    if (messageIds.length > 0) {
      logger.error(
        "Ad detection skipped deleting referenced-ad messages; the cleanup task ceiling is full.",
        { chatId: bundle.chatId, senderId: bundle.senderId, skippedCount: messageIds.length }
      );
    }
    return;
  }
  const cleanup: Promise<void> = deleteAdMessages(
    bundle.chatId,
    messageIds,
    signal
  )
    .catch((error: unknown): void => {
      if (isAbortError(error) || signal.aborted) return;
      logger.error(
        "Unexpected error while deleting referenced ad messages:",
        { chatId: bundle.chatId, senderId: bundle.senderId },
        error
      );
    })
    .finally((): void => {
      inFlightReferencedAdCleanupTasks.delete(cleanup);
    });
  inFlightReferencedAdCleanupTasks.add(cleanup);
}

/**
 * 停机排空：等待全部在途的引用广告消息异步清理任务结算。
 */
export async function drainReferencedAdCleanupTasks(): Promise<void> {
  await drainInFlightSet(inFlightReferencedAdCleanupTasks);
}

/** appendDisposalEntryIds 的入参。 */
interface AppendDisposalEntryIdsParams {
  /** 待收集消息 ID 的候选条目列表。 */
  readonly entries: readonly AdCandidateEntry[];
  /** 已收集的消息 ID 去重集合。 */
  readonly seen: Set<number>;
  /** 按遍历顺序追加消息 ID 的目标数组。 */
  readonly ids: number[];
  /** 允许计入的最大消息 ID（含）。 */
  readonly messageIdThrough: number;
}

/**
 * 按条目顺序将不大于 `messageIdThrough` 且未见过的消息 ID 追加进 `ids`。
 *
 * @param params 候选条目、已见集合、输出数组与消息 ID 上界。
 */
function appendDisposalEntryIds({
  entries,
  seen,
  ids,
  messageIdThrough,
}: AppendDisposalEntryIdsParams): void {
  for (const entry of entries) {
    if (entry.messageId === undefined || entry.messageId > messageIdThrough) continue;
    if (seen.has(entry.messageId)) continue;
    seen.add(entry.messageId);
    ids.push(entry.messageId);
  }
}

/**
 * 汇总本次处置需删除的消息 ID 集合（送检条目 ∪ 当前束内条目 ∪ 淘汰转存的 pendingDeleteIds）。
 *
 * @param params 送检条目、当前束内条目、淘汰待删 ID 与可选消息 ID 上界。
 * @returns 去重后的待删除消息 ID 列表。
 */
function disposalMessageIds({
  judged,
  current,
  evictedIds,
  messageIdThrough = Number.POSITIVE_INFINITY,
}: DisposalMessageIdsParams): number[] {
  const ids: number[] = [];
  const seen: Set<number> = new Set<number>();
  appendDisposalEntryIds({ entries: judged, seen, ids, messageIdThrough });
  appendDisposalEntryIds({ entries: current, seen, ids, messageIdThrough });
  for (const entry of evictedIds) {
    const messageId: number = entry.messageId;
    if (messageId > messageIdThrough || seen.has(messageId)) continue;
    seen.add(messageId);
    ids.push(messageId);
  }
  return ids;
}

/**
 * 删除刚处置发送者在处置抑制窗口内发出的尾随消息，以及已拉黑频道身份的消息（见 states/adDetect.ts 与 docs/cn/04-invariants.md）。
 *
 * @param chatId 目标群 ID。
 * @param messageId 待删除的尾随消息 ID。
 */
export function deleteStragglerAdMessage(chatId: number, messageId: number): void {
  if (botCanDeleteIn(chatId) === false) return;
  const signal: AbortSignal = antiRaidDispatchSignal();
  if (signal.aborted || adDetectStopping.current) return;
  void runWithUpdateAbortSignal(signal, (): Promise<boolean> =>
    deleteMessage(chatId, messageId, telegramApi)
  ).catch((error: unknown): void => {
    if (isAbortError(error) || signal.aborted) return;
    logger.error(
      "Unexpected error while deleting straggler ad message:",
      { chatId, messageId },
      error
    );
  });
}

/**
 * 判定写入命中样本的单条消息类型：按入群名称、贴纸、普通图片/图片文件、无正文自定义表情、文本的顺序归类。
 *
 * @param entry 选入本次送检的候选条目。
 * @returns 命中样本消息类型。
 */
function resolveAdSampleMessageType(entry: AdCandidateEntry): AdSampleMessageType {
  if (entry.isJoinName) return "join_name";
  if (entry.stickerSetName !== undefined || entry.stickerFileId !== undefined) return "sticker";
  if (entry.imageFileId !== undefined) return "photo";
  if (
    entry.text.length === 0 &&
    entry.customEmojiIds !== undefined &&
    entry.customEmojiIds.length > 0
  ) {
    return "custom_emoji";
  }
  return "text";
}

/**
 * 将送检条目投影为命中样本消息快照：写入消息类型，仅在存在非空送检文本时写入 `text`，
 * 贴纸所属包名单独写入 `stickerSetName`。
 *
 * @param entry 选入本次送检的候选条目。
 * @returns 命中样本消息快照。
 */
function buildAdSampleMessage(entry: AdCandidateEntry): AdSampleMessage {
  return {
    messageId: entry.messageId,
    type: resolveAdSampleMessageType(entry),
    text: entry.text.length > 0 ? entry.text : undefined,
    stickerSetName: entry.stickerSetName,
    quote: entry.quote,
    replyTo: entry.replyTo,
  };
}

/**
 * 执行广告命中回投：汇总待删消息 ID 并向主线程发布 adDetected 事件；删消息与处罚统一在
 * 主线程复核通过后执行（通道已关闭时直接放弃，不删消息也不播报）。
 *
 * @param params 待处置消息束、判定结果与送检条目快照。
 */
export function disposeAdSender({
  bundle,
  verdict,
  judged,
  triggeredByJoinName,
}: DisposeAdSenderParams): void {
  const messageIds: number[] = disposalMessageIds({
    judged,
    current: bundle.entries,
    evictedIds: bundle.pendingDeleteIds,
  });
  logger.info(
    "Ad detection flagged sender and reported verdict to main thread.",
    {
      chatId: bundle.chatId,
      senderId: bundle.senderId,
      judgedCount: judged.length,
      deleteMessageCount: messageIds.length,
      reason: verdict.reason || null,
    }
  );
  const publish: ((event: AdDetectedEvent) => void) | null = adDetectPublishHolder.current;
  if (publish === null) {
    logger.error(
      "Ad detection could not report sender; the main-thread channel is closed, so skipping disposal without deleting, punishing or announcing.",
      { chatId: bundle.chatId, senderId: bundle.senderId }
    );
    return;
  }
  publish({
    type: "adDetected",
    chatId: bundle.chatId,
    senderId: bundle.senderId,
    isChannel: bundle.isChannel,
    ...(triggeredByJoinName === true ? { triggeredByJoinName: true } : {}),
    label: adSenderLabel(bundle, workerAtmosphere()),
    meta: bundle.meta,
    reason: verdict.reason,
    messages: judged.map(buildAdSampleMessage),
    deleteMessageIds: messageIds,
    ...(verdict.adStickerPacks !== undefined && verdict.adStickerPacks.length > 0
      ? { adStickerPacks: verdict.adStickerPacks }
      : {}),
    ...(verdict.adEmojiPacks !== undefined && verdict.adEmojiPacks.length > 0
      ? { adEmojiPacks: verdict.adEmojiPacks }
      : {}),
  });
}

/**
 * 按 TELEGRAM_DELETE_MESSAGES_BATCH_MAX 分批删除消息列表，并在停机取消信号触发后停止派发后续批次。
 *
 * @param chatId 目标群 ID。
 * @param messageIds 待删除的消息 ID 列表。
 * @param signal Worker 停机排空取消信号。
 */
async function deleteAdMessages(
  chatId: number,
  messageIds: readonly number[],
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return;
  if (botCanDeleteIn(chatId) === false) {
    logger.error(
      "Ad disposal skipped deleting messages; the bot is known to lack can_delete_messages there.",
      { chatId, messageCount: messageIds.length }
    );
    return;
  }
  const failedBatches: number = await runWithUpdateAbortSignal(
    signal,
    (): Promise<number> => deleteMessageIdBatches(
      messageIds,
      async (batch: readonly number[]): Promise<boolean> => {
        if (signal.aborted) return true;
        const deleted: boolean = await deleteMessages(chatId, batch, telegramApi);
        return signal.aborted ? true : deleted;
      }
    )
  );
  if (signal.aborted || failedBatches === 0) return;
  logger.error(
    "Ad disposal could not delete message batches; the bot may lack can_delete_messages, or the messages are older than 48h.",
    { chatId, failedBatchCount: failedBatches, messageCount: messageIds.length }
  );
}
