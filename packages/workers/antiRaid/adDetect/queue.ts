/**
 * 广告判定队列调度与批处理（Anti-Raid Worker 侧）：
 * - 按 `chatId:userId` 键排队并将同一发送者的新消息合并入 `pendingAdMessages`；
 * - 每 `AD_DETECT_QUEUE_TICK_MS` 节拍在 `AD_DETECT_MAX_IN_FLIGHT` 在途上限内从队首取至多
 *   `AD_DETECT_BATCH_SIZE` 个键并发执行 `detectOne`；
 * - 维护队列启停、群/身份状态清理与周期性回收（`sweepAdDetect`）。
 * 状态存放于 `cache/workers/antiRaid/adDetect.ts`（跨模块不变量见 `docs/cn/04-invariants.md`）。
 */

import { deleteStragglerAdMessage } from "./disposal";
import { freshAdminIds } from "../adminCache";
import {
  adDetectPublishHolder,
  adVerdictTruePublishHolder,
  adDetectQueue,
  adDetectStopping,
  adDetectTickTimer,
  adDetectVisionSupport,
  adPackBlacklistCounts,
  customEmojiMetaCache,
  inFlightAdDetectKeys,
  inFlightReferencedAdCleanupTasks,
  pendingAdMessages,
  queuedAdDetectKeys,
  recentlyDisposedAdKeys,
  referencedAdWarningStates,
  adDetectCapacitySaturated,
  adDetectSaturated,
} from "../../../cache/workers/antiRaid/adDetect";
import {
  AD_DETECT_BATCH_SIZE,
  AD_DETECT_MESSAGE_MAX_CHARS,
  AD_DETECT_QUEUE_TICK_MS,
  EMPTY_AD_CANDIDATE_ENTRIES,
} from "../../../consts/antiRaid/adDetect/limits";
import { truncateInline } from "../../../libs/text";
import {
  admitNonEmptyAdCandidate,
  isAdDispatchSaturated,
  isKnownAdminCandidate,
} from "../../../states/adDetect";
import {
  appendLinkUrls,
  boundSampleContextPart,
  claimSampleContextPart,
  enforceBundleCapacity,
  latestSeq,
  pruneConsumedContext,
} from "./bundle";
import {
  clearChatReferencedAdWarnings,
  clearIdentityReferencedAdWarnings,
  hasActiveReferencedAdWarning,
  sweepReferencedAdWarnings,
} from "./referencePolicy";
import {
  clearPendingAdBundles,
  deletePendingAdBundle,
  deletePendingAdBundlesInChat,
  deletePendingAdBundlesOfSender,
  expireAdDetectDisposalMarkers,
  hasActiveAdDisposalMarker,
  noteAdDetectSaturation,
  pendingAdBundle,
  pendingAdBundleForKey,
  rejectNewAdBundleAtCapacity,
  requeueIfUnchecked,
  storeBundle,
} from "./queueState";
import { detectOne } from "./verdict";
import { formatAdSenderName } from "./senderName";
import type {
  AdCandidateEntry,
  AdCandidateMessage,
  AdDetectedEvent,
  AdVerdictTrueEvent,
  AdMessageBundle,
} from "../../../types/antiRaid/adDetect";
import {
  verificationKey,
  verificationKeyPrefix,
  verificationKeySuffix,
} from "../../../libs/verificationKey";
import type { AdCandidateDecision } from "../../../types/states/adDetectAdmission";
import type { TelegramIdentityMetadata } from "../../../types/identityPolicy";

/**
 * 提取候选消息携带的发送者身份元数据。
 *
 * @param message 待检候选消息。
 * @returns 只读的发送者身份元数据。
 */
function candidateIdentityMetadata(
  message: AdCandidateMessage
): Readonly<TelegramIdentityMetadata> {
  return {
    firstName: message.firstName,
    lastName: message.lastName,
    username: message.username,
  };
}

/**
 * 判断消息束中是否已存在携带非空送检文本的条目（即当前发送者姓名已进入送检上下文）。
 *
 * @param entries 消息束现有的条目列表。
 * @returns 任一条目 `text` 非空时返回 `true`。
 */
function hasTextEntry(
  entries: readonly AdCandidateEntry[] | undefined
): boolean {
  if (entries === undefined) return false;
  for (const entry of entries) {
    if (entry.text.length > 0) return true;
  }
  return false;
}

/**
 * 接收并合并一条待判定候选消息，按准入策略入队或触发频道尾随广告删除。
 *
 * @param message 待检候选消息。
 * @param now 观测时刻，默认取 `message.observedAt`。
 */
export function enqueueAdCandidate(
  message: AdCandidateMessage,
  now: number = message.observedAt
): void {
  const existing: AdMessageBundle | undefined = pendingAdBundle(message.chatId, message.senderId);
  let key: string | undefined = existing?.key;
  const recentlyDisposed: boolean = recentlyDisposedAdKeys.size > 0 &&
    hasActiveAdDisposalMarker(key ??= verificationKey(message.chatId, message.senderId));
  if (
    existing === undefined &&
    !message.blocked &&
    !recentlyDisposed &&
    rejectNewAdBundleAtCapacity()
  ) return;
  if (existing !== undefined) pruneConsumedContext(existing, now);
  if (isKnownAdminCandidate(
    message.isChannel,
    freshAdminIds(message.chatId, now)?.has(message.senderId) === true
  )) return;
  const sampleQuote: string | undefined = boundSampleContextPart(message.sampleQuote);
  const sampleReplyTo: string | undefined = boundSampleContextPart(message.sampleReplyTo);
  const hasSampleContext: boolean = sampleQuote !== undefined || sampleReplyTo !== undefined;
  const textWithLinks: string = appendLinkUrls(
    truncateInline(message.text, AD_DETECT_MESSAGE_MAX_CHARS),
    message.linkUrls
  );
  const knownSenderName: string | undefined =
    existing?.meta.firstName === message.firstName && existing.meta.lastName === message.lastName
      ? existing.senderName
      : undefined;
  const senderName: string = message.isChannel ? "" : knownSenderName ?? formatAdSenderName(message);
  const senderText: string = senderName.length === 0
    ? textWithLinks
    : textWithLinks.length === 0 ? senderName : `${senderName} ${textWithLinks}`;
  const existingEntries: readonly AdCandidateEntry[] =
    existing?.entries ?? EMPTY_AD_CANDIDATE_ENTRIES;
  let rawText: string = senderText;
  if (sampleQuote !== undefined) {
    rawText = claimSampleContextPart(rawText, sampleQuote, existingEntries);
  }
  if (sampleReplyTo !== undefined && sampleReplyTo !== sampleQuote) {
    rawText = claimSampleContextPart(rawText, sampleReplyTo, existingEntries);
  }
  // 无正文也无引用（纯图片、图片文件或贴纸），或只剩本串送检文本里已有的姓名时，本条没有可送检文本。
  const text: string =
    (textWithLinks.length === 0 && !hasSampleContext) ||
    (rawText === senderName && knownSenderName !== undefined && hasTextEntry(existing?.entries))
      ? ""
      : rawText;
  const directText: string = text.length === 0
    ? ""
    : message.isForwarded ? senderName : senderText;
  const hasMediaCandidate: boolean =
    message.stickerSetName !== undefined ||
    message.stickerFileId !== undefined ||
    message.imageFileId !== undefined ||
    message.customEmojiIds !== undefined;
  if (text.length === 0 && !hasMediaCandidate) return;
  const decision: AdCandidateDecision = admitNonEmptyAdCandidate(
    message.isChannel,
    message.blocked,
    recentlyDisposed
  );
  if (decision === "deleteStraggler") {
    deleteStragglerAdMessage(message.chatId, message.messageId);
    return;
  }
  if (decision === "ignore") return;

  const bundle: AdMessageBundle = existing ?? {
    key: key ?? verificationKey(message.chatId, message.senderId),
    chatId: message.chatId,
    senderId: message.senderId,
    meta: candidateIdentityMetadata(message),
    senderName,
    isChannel: message.isChannel,
    justJoined: message.justJoined,
    entries: [],
    pendingDeleteIds: [],
    pendingDeleteOverflowed: false,
    uncheckedEvicted: false,
    nextSeq: 1,
    checkedSeq: 0,
  };
  if (existing !== undefined) {
    if (knownSenderName === undefined || bundle.meta.username !== message.username) {
      bundle.meta = candidateIdentityMetadata(message);
      bundle.senderName = senderName;
    }
    bundle.justJoined ||= message.justJoined;
  }
  const entry: AdCandidateEntry = {
    messageId: message.messageId,
    seq: bundle.nextSeq++,
    text,
    senderText: text.length === 0 ? "" : senderText,
    directText,
    isForwarded: message.isForwarded,
    receivedAt: now,
    withinReferencedWarning: referencedAdWarningStates.size > 0 &&
      hasActiveReferencedAdWarning(bundle.key, now),
    stickerSetName: message.stickerSetName,
    stickerFileId: message.stickerFileId,
    stickerFileUniqueId: message.stickerFileUniqueId,
    imageFileId: message.imageFileId,
    imageFileUniqueId: message.imageFileUniqueId,
    customEmojiIds: message.customEmojiIds,
    quote: sampleQuote,
    replyTo: sampleReplyTo,
  };
  bundle.entries.push(entry);
  enforceBundleCapacity(bundle);
  if (existing === undefined) storeBundle(bundle);
  requeueIfUnchecked(bundle.key, bundle);
}

/**
 * 执行一拍批量派发：从队首取出至多 AD_DETECT_BATCH_SIZE 个键并发调用 detectOne。
 *
 * @param now 当前墙钟毫秒时间戳，默认取 `Date.now()`。
 */
export function runAdDetectBatch(now: number = Date.now()): Promise<void> {
  const tasks: Promise<void>[] = [];
  let saturated: boolean = false;
  for (let taken: number = 0; taken < AD_DETECT_BATCH_SIZE; taken++) {
    if (isAdDispatchSaturated(inFlightAdDetectKeys.size)) {
      saturated = true;
      break;
    }
    const key: string | undefined = adDetectQueue.shift();
    if (key === undefined) break;
    queuedAdDetectKeys.delete(key);
    const bundle: AdMessageBundle | undefined = pendingAdBundleForKey(key);
    if (bundle === undefined) continue;
    pruneConsumedContext(bundle, now);
    if (bundle.entries.length === 0) {
      deletePendingAdBundle(bundle.chatId, bundle.senderId);
      continue;
    }
    if (inFlightAdDetectKeys.has(key)) continue;
    if (latestSeq(bundle) <= bundle.checkedSeq) continue;
    inFlightAdDetectKeys.add(key);
    tasks.push(detectOne(key, bundle));
  }
  noteAdDetectSaturation(saturated);
  if (tasks.length === 0) return Promise.resolve();
  return Promise.allSettled(tasks).then((): void => undefined);
}

/**
 * 停机静默：停止批处理定时器并置位 adDetectStopping，阻止新判定启动与在途结果发布。
 */
export function quiesceAdDetectQueue(): void {
  adDetectStopping.current = true;
  if (adDetectTickTimer.current !== null) {
    clearInterval(adDetectTickTimer.current);
    adDetectTickTimer.current = null;
  }
}

/**
 * 按键谓词同时从待检队列、在队集合与处置抑制表中移除匹配的发送者键。
 *
 * @param predicate 匹配目标发送者键的谓词函数。
 */
function clearAdDetectKeysWhere(predicate: (key: string) => boolean): void {
  adDetectQueue.removeWhere(predicate);
  for (const key of queuedAdDetectKeys) {
    if (predicate(key)) queuedAdDetectKeys.delete(key);
  }
  recentlyDisposedAdKeys.forEach((_disposedAt: number, key: string): void => {
    if (predicate(key)) recentlyDisposedAdKeys.delete(key);
  });
}

/**
 * 清理指定群的待检队列、消息束、处置抑制记录与引用警告状态。
 *
 * @param chatId 目标群 ID。
 */
export function clearChatAdDetect(chatId: number): void {
  const prefix: string = verificationKeyPrefix(chatId);
  clearAdDetectKeysWhere((key: string): boolean => key.startsWith(prefix));
  deletePendingAdBundlesInChat(chatId);
  clearChatReferencedAdWarnings(chatId);
}

/**
 * 清理指定身份在各群尚未结算的广告检测状态。
 *
 * @param identityId 目标身份 ID。
 */
export function clearIdentityAdDetect(identityId: number): void {
  const suffix: string = verificationKeySuffix(identityId);
  clearAdDetectKeysWhere((key: string): boolean => key.endsWith(suffix));
  deletePendingAdBundlesOfSender(identityId);
  clearIdentityReferencedAdWarnings(identityId);
}

/**
 * 周期性维护回收：清理过期的处置抑制记录、已判上下文与引用警告状态，回收空消息束并补排含未判内容的键。
 *
 * @param now 当前墙钟毫秒时间戳，默认取 `Date.now()`。
 */
export function sweepAdDetect(now: number = Date.now()): void {
  expireAdDetectDisposalMarkers();
  for (const bundles of pendingAdMessages.values()) {
    for (const bundle of bundles.values()) {
      pruneConsumedContext(bundle, now);
      if (
        bundle.entries.length === 0 &&
        !queuedAdDetectKeys.has(bundle.key) &&
        !inFlightAdDetectKeys.has(bundle.key)
      ) {
        deletePendingAdBundle(bundle.chatId, bundle.senderId);
        continue;
      }
      requeueIfUnchecked(bundle.key, bundle);
    }
  }
  sweepReferencedAdWarnings(now);
}

/**
 * Worker 启动入口：登记回投通道并挂上唯一批处理节拍。
 *
 * @param publish 广告命中处置事件的回投回调。
 * @param publishVerdictTrue 广告分类阳性事件的回投回调。
 */
export function startAdDetectQueue(
  publish: (event: AdDetectedEvent) => void,
  publishVerdictTrue: (event: AdVerdictTrueEvent) => void
): void {
  adDetectStopping.current = false;
  adDetectPublishHolder.current = publish;
  adVerdictTruePublishHolder.current = publishVerdictTrue;
  if (adDetectTickTimer.current !== null) return;
  adDetectTickTimer.current = setInterval((): void => {
    void runAdDetectBatch();
  }, AD_DETECT_QUEUE_TICK_MS);
  adDetectTickTimer.current.unref();
}

/**
 * 协作式停止广告检测队列：清理批处理计时器与全部内存队列状态，并将 `adDetectStopping` 复位以便下次启动从干净状态起步；
 * 强制 `terminate` 时随 Worker isolate 一并销毁。
 */
export function stopAdDetectQueue(): void {
  quiesceAdDetectQueue();
  adDetectPublishHolder.current = null;
  adVerdictTruePublishHolder.current = null;
  adDetectQueue.clear();
  queuedAdDetectKeys.clear();
  recentlyDisposedAdKeys.clear();
  customEmojiMetaCache.clear();
  adPackBlacklistCounts.sticker = 0;
  adPackBlacklistCounts.emoji = 0;
  adDetectVisionSupport.current = "unknown";
  referencedAdWarningStates.clear();
  clearPendingAdBundles();
  inFlightAdDetectKeys.clear();
  inFlightReferencedAdCleanupTasks.clear();
  adDetectSaturated.current = false;
  adDetectCapacitySaturated.current = false;
  adDetectStopping.current = false;
}
