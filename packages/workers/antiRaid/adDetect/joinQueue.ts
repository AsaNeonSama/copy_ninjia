/**
 * 新成员入群显示名称广告检测入队与双路去重（Anti-Raid Worker 侧）：
 * - 与入群守卫并发独立运行，接收主线程从 `chat_member` 与 `new_chat_members` 投递的入群名称候选；
 * - 命中近期处置抑制窗口时直接删除迟到入群公告并不重复入队；
 * - 同一次入群双路到达且姓名未变时仅回填未检条目的入群公告 ID（或记入待删列表），不重复触发 AI 分类；
 * - 姓名变化或尚无有效文本条目时，作为入群名称条目写入待检消息束并置 `justJoined = true`。
 * 状态存放于 `cache/workers/antiRaid/adDetect.ts`（跨模块不变量见 `docs/cn/04-invariants.md`）。
 */

import { deleteStragglerAdMessage } from "./disposal";
import { freshAdminIds } from "../adminCache";
import { recentlyDisposedAdKeys } from "../../../cache/workers/antiRaid/adDetect";
import { isKnownAdminCandidate } from "../../../states/adDetect";
import {
  latestSeq,
  pruneConsumedContext,
  pushPendingDeleteId,
} from "./bundle";
import {
  candidateIdentityMetadata,
  commitAdBundleEntry,
  hasActiveAdDisposalMarker,
  hasTextEntry,
  pendingAdBundle,
  rejectNewAdBundleAtCapacity,
} from "./queueState";
import { formatAdSenderName } from "./senderName";
import { verificationKey } from "../../../libs/verificationKey";
import type {
  AdCandidateEntry,
  AdJoinCandidateMessage,
  AdMessageBundle,
} from "../../../types/antiRaid/adDetect";

/**
 * 将 `new_chat_members` 补送的入群公告消息 ID 关联到已有待检消息束：
 * 优先回填同束内由 `chat_member` 先建且尚未完成判定的无消息 ID 入群名称条目，
 * 否则在该束仍有未判定条目（含正在分类在途）时转存进 `pendingDeleteIds` 供命中后一并删除。
 *
 * @param bundle 已有待检消息束。
 * @param announcementMessageId 入群系统公告消息 ID。
 * @param now 本次入群候选观测时刻。
 */
function attachJoinAnnouncementMessageId(
  bundle: AdMessageBundle,
  announcementMessageId: number,
  now: number
): void {
  for (const entry of bundle.entries) {
    if (entry.messageId === announcementMessageId) return;
  }
  for (const item of bundle.pendingDeleteIds) {
    if (item.messageId === announcementMessageId) return;
  }
  for (let index: number = bundle.entries.length - 1; index >= 0; index--) {
    const entry: AdCandidateEntry | undefined = bundle.entries[index];
    if (entry === undefined || entry.seq <= bundle.checkedSeq) break;
    if (entry.isJoinName && entry.messageId === undefined) {
      entry.messageId = announcementMessageId;
      return;
    }
  }
  const activeSeq: number = latestSeq(bundle);
  if (activeSeq > bundle.checkedSeq) {
    pushPendingDeleteId(bundle, {
      messageId: announcementMessageId,
      seq: activeSeq,
      receivedAt: now,
    });
  }
}

/**
 * 接收一条新成员入群显示名称候选并合并进该成员的待检消息束：
 * - 命中近期处置抑制窗口时直接删除迟到的入群公告并不重复入队；
 * - 同一次入群经 `chat_member` 与 `new_chat_members` 双路到达且姓名未变时，仅补齐未检条目的入群公告 ID，不重复入队送检；
 * - 姓名变化或尚无有效文本条目时，作为入群名称条目入队并置 `justJoined = true`。
 *
 * @param message 新成员入群显示名称候选消息。
 * @param now 观测时刻，默认取 `message.observedAt`。
 */
export function enqueueAdJoinCandidate(
  message: AdJoinCandidateMessage,
  now: number = message.observedAt
): void {
  const existing: AdMessageBundle | undefined = pendingAdBundle(message.chatId, message.senderId);
  let key: string | undefined = existing?.key;
  const recentlyDisposed: boolean = recentlyDisposedAdKeys.size > 0 &&
    hasActiveAdDisposalMarker(key ??= verificationKey(message.chatId, message.senderId));
  if (
    existing === undefined &&
    !recentlyDisposed &&
    rejectNewAdBundleAtCapacity()
  ) return;
  if (existing !== undefined) pruneConsumedContext(existing, now);
  if (isKnownAdminCandidate(
    false,
    freshAdminIds(message.chatId, now)?.has(message.senderId) === true
  )) return;

  const knownSenderName: string | undefined =
    existing?.meta.firstName === message.firstName && existing.meta.lastName === message.lastName
      ? existing.senderName
      : undefined;
  const senderName: string = knownSenderName ?? formatAdSenderName(message);
  if (senderName.length === 0) return;

  if (recentlyDisposed) {
    if (message.announcementMessageId !== undefined) {
      deleteStragglerAdMessage(message.chatId, message.announcementMessageId);
    }
    return;
  }

  if (
    existing !== undefined &&
    knownSenderName !== undefined &&
    hasTextEntry(existing.entries)
  ) {
    if (existing.meta.username !== message.username) {
      existing.meta = candidateIdentityMetadata(message);
    }
    existing.justJoined = true;
    if (message.announcementMessageId !== undefined) {
      attachJoinAnnouncementMessageId(existing, message.announcementMessageId, now);
    }
    return;
  }

  const bundle: AdMessageBundle = existing ?? {
    key: key ?? verificationKey(message.chatId, message.senderId),
    chatId: message.chatId,
    senderId: message.senderId,
    meta: candidateIdentityMetadata(message),
    senderName,
    isChannel: false,
    justJoined: true,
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
    bundle.justJoined = true;
  }
  const entry: AdCandidateEntry = {
    messageId: message.announcementMessageId,
    seq: bundle.nextSeq++,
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
