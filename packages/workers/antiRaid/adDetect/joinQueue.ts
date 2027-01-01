/**
 * 新成员入群显示名称广告检测入队、双路去重、离群重置与入群管理员豁免（Anti-Raid Worker 侧）：
 * - 与入群守卫并发独立运行，接收主线程从 `chat_member` 与 `new_chat_members` 投递的入群名称候选；
 * - 命中入群管理员豁免窗口时直接跳过且不删除入群公告；`chat_member` 晚于 `new_chat_members` 到达时清除未检入群名称并作废在途入群名称判定；
 * - 命中近期处置抑制窗口时经 `admitNonEmptyAdCandidate` 直接删除迟到入群公告并不重复入队；
 * - 同一次入群双路到达且姓名未变时仅按追踪序号回填未检入群名称条目的入群公告 ID（或在被挤出时记入待删列表），不重复触发 AI 分类；
 * - 普通发言先到、改名或确认离群/新公告 ID 重入时，创建带独立序号的入群名称条目并置 `justJoined = true`。
 * 状态存放于 `cache/workers/antiRaid/adDetect.ts`（跨模块不变量见 `docs/cn/04-invariants.md`）。
 */

import { deleteStragglerAdMessage } from "./disposal";
import {
  adDetectQueue,
  queuedAdDetectKeys,
  recentJoinAdminExemptions,
} from "../../../cache/workers/antiRaid/adDetect";
import { admitNonEmptyAdCandidate } from "../../../states/adDetect";
import {
  latestSeq,
  pushPendingDeleteId,
} from "./bundle";
import {
  candidateIdentityMetadata,
  commitAdBundleEntry,
  deletePendingAdBundle,
  pendingAdBundle,
  prepareAdBundleAdmission,
  resolveBundleSenderName,
  upsertAdMessageBundle,
} from "./queueState";
import type {
  AdBundleAdmissionState,
  ResolvedBundleSenderName,
} from "./queueState";
import { verificationKey } from "../../../libs/verificationKey";
import type {
  AdCandidateEntry,
  AdJoinCandidateMessage,
  AdJoinNameTracking,
  AdMessageBundle,
} from "../../../types/antiRaid/adDetect";
import type { AdCandidateDecision } from "../../../types/states/adDetectAdmission";

/** `attachJoinAnnouncementMessageId` 回填补送入群公告 ID 的参数。 */
interface AttachJoinAnnouncementParams {
  /** 已有待检消息束。 */
  readonly bundle: AdMessageBundle;
  /** 本次入群创建的入群名称条目序号（须大于 `bundle.checkedSeq`）。 */
  readonly entrySeq: number;
  /** 入群系统公告消息 ID。 */
  readonly announcementMessageId: number;
  /** 本次入群候选观测时刻。 */
  readonly now: number;
}

/**
 * 将 `new_chat_members` 补送的入群公告消息 ID 关联到对应未检入群名称条目：
 * 优先回填序号等于 `entrySeq` 的未检无消息 ID 入群名称条目，
 * 若该未检条目已因突发消息超限被挤出 `entries`，则按 `entrySeq` 转存进 `pendingDeleteIds` 供命中后一并删除。
 *
 * @param params 消息束、入群名称条目序号、入群公告 ID 与观测时刻。
 */
function attachJoinAnnouncementMessageId({
  bundle,
  entrySeq,
  announcementMessageId,
  now,
}: AttachJoinAnnouncementParams): void {
  if (entrySeq <= bundle.checkedSeq) return;
  for (const entry of bundle.entries) {
    if (entry.messageId === announcementMessageId) return;
  }
  for (const item of bundle.pendingDeleteIds) {
    if (item.messageId === announcementMessageId) return;
  }
  for (let index: number = bundle.entries.length - 1; index >= 0; index--) {
    const entry: AdCandidateEntry | undefined = bundle.entries[index];
    if (entry === undefined || entry.seq < entrySeq) break;
    if (entry.seq === entrySeq && entry.isJoinName) {
      entry.messageId ??= announcementMessageId;
      return;
    }
  }
  pushPendingDeleteId(bundle, {
    messageId: announcementMessageId,
    seq: entrySeq,
    receivedAt: now,
  });
}

/**
 * 接收一条新成员入群显示名称候选并合并进该成员的待检消息束：
 * - 命中近期入群管理员豁免记录时直接跳过且不删公告；
 * - 命中近期处置抑制窗口时直接删除迟到的入群公告并不重复入队；
 * - 同一次入群经 `chat_member` 与 `new_chat_members` 双路到达且姓名未变时，仅按追踪序号补齐未检入群条目的公告 ID，不重复入队送检；
 * - 普通发言先到、姓名变化、已确认离群或携带新公告 ID 重入时，创建新的入群名称条目并置 `justJoined = true`。
 *
 * @param message 新成员入群显示名称候选消息。
 * @param now 观测时刻，默认取 `message.observedAt`。
 */
export function enqueueAdJoinCandidate(
  message: AdJoinCandidateMessage,
  now: number = message.observedAt
): void {
  const admission: AdBundleAdmissionState | undefined = prepareAdBundleAdmission({
    chatId: message.chatId,
    senderId: message.senderId,
    isChannel: false,
    blocked: false,
    now,
    checkJoinAdminExemption: true,
  });
  if (admission === undefined) return;
  const { existing, key, recentlyDisposed }: AdBundleAdmissionState = admission;

  const { knownSenderName, senderName }: ResolvedBundleSenderName =
    resolveBundleSenderName(existing, message, false);
  if (senderName.length === 0) return;

  const decision: AdCandidateDecision = admitNonEmptyAdCandidate(false, false, recentlyDisposed);
  if (decision === "deleteStraggler") {
    if (message.announcementMessageId !== undefined) {
      deleteStragglerAdMessage(message.chatId, message.announcementMessageId);
    }
    return;
  }
  if (decision === "ignore") return;

  const tracking: AdJoinNameTracking | undefined = existing?.joinNameTracking;
  if (existing !== undefined && tracking?.name === senderName) {
    if (message.announcementMessageId !== undefined) {
      if (tracking.seenAnnouncementId === undefined) {
        tracking.seenAnnouncementId = message.announcementMessageId;
        if (existing.meta.username !== message.username) {
          existing.meta = candidateIdentityMetadata(message);
        }
        existing.justJoined = true;
        attachJoinAnnouncementMessageId({
          bundle: existing,
          entrySeq: tracking.entrySeq,
          announcementMessageId: message.announcementMessageId,
          now,
        });
        return;
      }
      if (tracking.seenAnnouncementId === message.announcementMessageId) {
        if (existing.meta.username !== message.username) {
          existing.meta = candidateIdentityMetadata(message);
        }
        existing.justJoined = true;
        return;
      }
    } else {
      if (existing.meta.username !== message.username) {
        existing.meta = candidateIdentityMetadata(message);
      }
      existing.justJoined = true;
      return;
    }
  }

  const bundle: AdMessageBundle = upsertAdMessageBundle({
    existing,
    key,
    chatId: message.chatId,
    senderId: message.senderId,
    message,
    knownSenderName,
    senderName,
    isChannel: false,
    justJoined: true,
  });
  const entrySeq: number = bundle.nextSeq++;
  bundle.joinNameTracking = {
    entrySeq,
    seenAnnouncementId: message.announcementMessageId,
    name: senderName,
    observedAt: now,
  };
  const entry: AdCandidateEntry = {
    messageId: message.announcementMessageId,
    seq: entrySeq,
    text: senderName,
    senderText: senderName,
    directText: senderName,
    isForwarded: false,
    isJoinName: true,
    receivedAt: now,
    withinReferencedWarning: false,
    stickerSetName: undefined,
    stickerFileId: undefined,
    stickerFileUniqueId: undefined,
    imageFileId: undefined,
    imageFileUniqueId: undefined,
    customEmojiIds: undefined,
    quote: undefined,
    replyTo: undefined,
  };
  commitAdBundleEntry(bundle, entry, existing === undefined);
}

/**
 * 处理开启广告检测的群成员离群通知：清除该成员本群的入群名称去重追踪与入群管理员豁免记录，
 * 使重入时能重新送检显示名称；保留该成员消息束中的未检普通发言。
 *
 * @param chatId 群组 ID。
 * @param userId 离群成员的用户 ID。
 */
export function handleAdMemberLeft(chatId: number, userId: number): void {
  recentJoinAdminExemptions.delete(verificationKey(chatId, userId));
  const bundle: AdMessageBundle | undefined = pendingAdBundle(chatId, userId);
  if (bundle !== undefined) {
    bundle.joinNameTracking = undefined;
  }
}

/**
 * 处理 `chat_member` 确证某新入群成员（含机器人管理员）以群管理员/群主身份入群的通知：
 * - 登记单调时钟有界豁免标记以抑制后到的 `new_chat_members` 入群名称送检；
 * - 若 `new_chat_members` 先到且尚有未检或在途的入群名称条目，移除对应未检入群名称条目（保留普通发言）并推进
 *   `bundle.joinAdminExemptedSeq`，使在途含该条目的判定作废而不误罚，且不授予机器人普通发言豁免。
 *
 * @param chatId 群组 ID。
 * @param senderId 入群管理员的用户 ID。
 */
export function markAdJoinAdminExempt(chatId: number, senderId: number): void {
  const key: string = verificationKey(chatId, senderId);
  recentJoinAdminExemptions.set(key, performance.now());
  const bundle: AdMessageBundle | undefined = pendingAdBundle(chatId, senderId);
  if (bundle === undefined) return;

  let maxExemptSeq: number = bundle.joinAdminExemptedSeq ?? 0;
  const retainedEntries: AdCandidateEntry[] = [];
  for (const entry of bundle.entries) {
    if (entry.isJoinName && entry.seq > bundle.checkedSeq) {
      if (entry.seq > maxExemptSeq) maxExemptSeq = entry.seq;
      continue;
    }
    retainedEntries.push(entry);
  }
  bundle.entries = retainedEntries;

  const tracking: AdJoinNameTracking | undefined = bundle.joinNameTracking;
  if (tracking !== undefined && tracking.entrySeq > bundle.checkedSeq) {
    if (tracking.entrySeq > maxExemptSeq) maxExemptSeq = tracking.entrySeq;
    const exemptSeq: number = tracking.entrySeq;
    let writeIndex: number = 0;
    for (const item of bundle.pendingDeleteIds) {
      if (item.seq === exemptSeq) continue;
      bundle.pendingDeleteIds[writeIndex] = item;
      writeIndex += 1;
    }
    bundle.pendingDeleteIds.length = writeIndex;
  }
  bundle.joinNameTracking = undefined;
  bundle.joinAdminExemptedSeq = maxExemptSeq;

  const empty: boolean = bundle.entries.length === 0 && bundle.pendingDeleteIds.length === 0;
  if (empty) {
    deletePendingAdBundle(chatId, senderId);
  }
  if ((empty || latestSeq(bundle) <= bundle.checkedSeq) && queuedAdDetectKeys.delete(key)) {
    adDetectQueue.removeWhere((queued: string): boolean => queued === key);
  }
}
