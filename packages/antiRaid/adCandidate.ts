/** 广告检测主线程入口：把群消息或新成员入群事件收敛为 Worker 所需的最小候选载荷。 */

import type {
  Chat,
  Message,
  MessageEntity,
  MessageOrigin,
} from "grammy/types";
import { isActiveVerificationUser } from "../cache/main/antiRaid/verificationMirror";
import { SUPER_ADMIN_USER_ID } from "../config/bot";
import { adDetectConfigReadiness } from "../config/readiness";
import {
  AD_DETECT_LINK_URL_MAX_CHARS,
  AD_DETECT_MAX_LINK_URLS,
  AD_SAMPLE_CONTEXT_MAX_CHARS,
} from "../consts/antiRaid/adDetect";
import { TELEGRAM_CUSTOM_EMOJI_STICKERS_MAX_IDS } from "../consts/telegram";
import { inlineResultSourceOf } from "../infra/inlineResultSources";
import { isBotOwnMessage } from "../infra/selfSentTracker";
import { pickAdImageSource, pickStickerVisionSource } from "../libs/telegramImage";
import { sanitizeInline, truncateInline } from "../libs/text";
import type {
  AdCandidateMessage,
  AdDetectionMessageContext,
  AdJoinCandidateContext,
  AdJoinCandidateMessage,
} from "../types/antiRaid/adDetect";
import type { IdentityPolicyCacheEntry } from "../types/identityStorage";
import type { TelegramVisionSource } from "../types/media";
import { messageOriginIdentityId } from "../users/messageOrigin";
import { visibleSenderId } from "../users/visibleSender";
import { identityFirstName, identityLastName, identityUsername } from "../users/identityMetadata";
import {
  lookupIdentityPolicyEntry,
  readEffectiveWhitelistOrBlocked,
  readEffectiveWhitelistOrBlockedFromEntry,
} from "../infra/identityPolicy/whitelist";
import type { WhitelistOrBlocklistStatus } from
  "../infra/identityPolicy/whitelist";

/**
 * 摘出正文不可见的 text_link URL；与正文分开限额（AD_DETECT_MAX_LINK_URLS、
 * AD_DETECT_LINK_URL_MAX_CHARS）。
 *
 * @param text 已清洗的消息或图注正文
 * @param entities 消息或图注附带的实体列表
 * @returns 去重并截断后的隐藏链接 URL 列表；无有效隐藏链接时返回 undefined
 */
function collectHiddenLinkUrls(
  text: string,
  entities: readonly MessageEntity[] | undefined
): string[] | undefined {
  if (entities === undefined) return undefined;
  let urls: string[] | undefined;
  for (const entity of entities) {
    if ((urls?.length ?? 0) >= AD_DETECT_MAX_LINK_URLS) break;
    if (entity.type !== "text_link") continue;
    const url: string = truncateInline(
      sanitizeInline(entity.url),
      AD_DETECT_LINK_URL_MAX_CHARS
    );
    if (url.length === 0 || text.includes(url) || urls?.includes(url) === true) continue;
    urls ??= [];
    urls.push(url);
  }
  return urls;
}

/**
 * 提取消息或图注实体中的自定义表情 ID（custom_emoji 实体），去重并限制在
 * TELEGRAM_CUSTOM_EMOJI_STICKERS_MAX_IDS 条以内。
 *
 * @param entities 消息或图注附带的实体列表
 * @returns 去重后的 custom_emoji_id 列表；无自定义表情实体时返回 undefined
 */
function collectCustomEmojiIds(
  entities: readonly MessageEntity[] | undefined
): string[] | undefined {
  if (entities === undefined) return undefined;
  let ids: string[] | undefined;
  for (const entity of entities) {
    if ((ids?.length ?? 0) >= TELEGRAM_CUSTOM_EMOJI_STICKERS_MAX_IDS) break;
    if (entity.type !== "custom_emoji") continue;
    if (ids?.includes(entity.custom_emoji_id) === true) continue;
    ids ??= [];
    ids.push(entity.custom_emoji_id);
  }
  return ids;
}

/**
 * 被回复消息的来源身份：优先取 forward_origin 或 external_reply.origin 解析出的身份，
 * 否则取被回复消息的可见发送者；隐藏来源或没有被回复消息时为 undefined。
 *
 * @param message 入站 Telegram 群消息
 * @returns 被回复消息或外部引用的来源身份 ID；无被回复消息或来源隐藏时返回 undefined
 */
function replySourceIdentityId(message: Message): number | undefined {
  const replied: Message | undefined = message.reply_to_message;
  const origin: MessageOrigin | undefined =
    replied?.forward_origin ?? message.external_reply?.origin;
  if (origin !== undefined) return messageOriginIdentityId(origin);
  return replied === undefined ? undefined : visibleSenderId(replied);
}

/**
 * 引用或转发来源的受保护身份三态（经单次合并身份 LRU 读取完成）：
 * 超级管理员、永久白名单成员或当前有效的临时广告豁免返回 `true`；
 * 三项策略均已加载且不受保护返回 `false`；
 * 缓存冷缺失或条目尚未加载完整（update 前置预取失败）返回 `undefined`。
 *
 * @param sourceId 引用来源的身份 ID
 * @param now 当前毫秒时间戳
 * @returns 受保护时返回 true，确认不受保护时返回 false，策略缓存冷缺失时返回 undefined
 */
function sourceWhitelistStatus(
  sourceId: number,
  now: number
): boolean | undefined {
  if (sourceId === SUPER_ADMIN_USER_ID) return true;
  const entry: IdentityPolicyCacheEntry | undefined =
    lookupIdentityPolicyEntry(sourceId);
  if (entry === undefined) return undefined;
  if (readEffectiveWhitelistOrBlockedFromEntry(sourceId, entry, now) === "allowed") {
    return true;
  }
  return entry.whitelist !== undefined &&
    entry.blocklist !== undefined &&
    entry.temporaryAdBypass !== undefined
    ? false
    : undefined;
}

/**
 * 判断消息是否应提取非白名单来源的引用段或被回复原文；关联频道自动转发与白名单来源返回 false。
 *
 * @param message 入站 Telegram 群消息
 * @param now 当前毫秒时间戳
 * @returns 可提取引用/回复上下文时返回 true，否则返回 false
 */
function shouldAttachSampleContext(message: Message, now: number): boolean {
  const replied: Message | undefined = message.reply_to_message;
  if (replied?.is_automatic_forward === true) return false;
  const sourceId: number | undefined = replySourceIdentityId(message);
  return sourceId === undefined || sourceWhitelistStatus(sourceId, now) === false;
}

/**
 * 截断并去除单个引用/回复片段的末尾空白；为空时返回 undefined。
 *
 * @param raw 原始文本片段
 * @returns 截断后的非空片段，或 undefined
 */
function normalizeSamplePart(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const normalized: string = truncateInline(
    sanitizeInline(raw),
    AD_SAMPLE_CONTEXT_MAX_CHARS
  ).trimEnd();
  return normalized.length === 0 ? undefined : normalized;
}

/**
 * 广告累计与候选构建的共用前置判定。确认配置就绪、非自动转发或自身消息、
 * 具有展示身份且非机器人自身或本群群身份。
 *
 * @param message 入站 Telegram 群消息
 * @param botId 本机器人的 Telegram 用户 ID
 * @param senderChat 消息的可见频道发送者身份；普通用户发言时为 undefined
 * @returns 通过时返回展示身份 id（频道身份优先，否则 from.id），否则返回 undefined。
 */
export function adDetectionSenderId(
  message: Message,
  botId: number,
  senderChat: Chat | undefined
): number | undefined {
  if (message.chat.type === "private" || !adDetectConfigReadiness().ok) return undefined;
  if (message.is_automatic_forward === true || isBotOwnMessage(message)) return undefined;
  const senderId: number | undefined = senderChat?.id ?? message.from?.id;
  if (senderId === undefined || senderId === botId || senderChat?.id === message.chat.id) return undefined;
  return senderId;
}

/**
 * 构建已通过 adDetectionSenderId 前置判定的候选载荷。受保护身份返回 undefined；
 * 已拉黑频道身份仍构建载荷，交由 Worker 删除漏网消息。
 *
 * @param context 已通过前置判定的广告检测消息上下文
 * @returns 投递给 Anti-Raid Worker 的广告检测候选消息；豁免或无有效可检内容时返回 undefined
 */
export function buildAdCandidate(
  {
    message,
    botId,
    now,
    senderId,
    senderChat,
    policyEntry,
    resolvedSenderStatus,
  }: AdDetectionMessageContext
): AdCandidateMessage | undefined {
  const chatId: number = message.chat.id;
  const senderStatus: WhitelistOrBlocklistStatus =
    resolvedSenderStatus ?? (
      policyEntry !== undefined
        ? readEffectiveWhitelistOrBlockedFromEntry(senderId, policyEntry ?? undefined, now)
        : readEffectiveWhitelistOrBlocked(senderId, now)
    );
  if (senderStatus === "allowed") return undefined;
  const blocked: boolean = senderStatus === "blocked";
  if (blocked && senderChat === undefined) return undefined;

  // 本机器人 inline 结果按应答时登记的查询源文本送检（见 infra/inlineResultSources.ts），未命中则跳过。
  const selfInlineResult: boolean = message.via_bot?.id === botId;
  let inlineSource: string | undefined;
  if (selfInlineResult) {
    inlineSource = inlineResultSourceOf(senderId, message.text ?? "");
    if (inlineSource === undefined) return undefined;
  }

  const isForwarded: boolean = message.forward_origin !== undefined;
  const forwardSourceId: number | undefined =
    messageOriginIdentityId(message.forward_origin);
  if (
    !blocked &&
    isForwarded &&
    forwardSourceId !== undefined &&
    sourceWhitelistStatus(forwardSourceId, now) !== false
  ) return undefined;

  const text: string = sanitizeInline(
    inlineSource ?? message.text ?? message.caption ?? ""
  );
  const entities: readonly MessageEntity[] | undefined = selfInlineResult
    ? undefined
    : (message.entities ?? message.caption_entities);
  const linkUrls: string[] | undefined = collectHiddenLinkUrls(text, entities);
  const stickerSetName: string | undefined = selfInlineResult
    ? undefined
    : message.sticker?.set_name;
  // 仅从发送者自身消息提取贴纸与图片视觉源，绝不提取 reply_to_message 或 quote 中的媒体。
  const stickerSource: TelegramVisionSource | null =
    selfInlineResult || message.sticker === undefined
      ? null
      : pickStickerVisionSource(message.sticker);
  const stickerFileId: string | undefined = stickerSource?.fileId;
  const stickerFileUniqueId: string | undefined = stickerSource?.fileUniqueId;
  const imageSource: TelegramVisionSource | undefined = selfInlineResult
    ? undefined
    : pickAdImageSource(message);
  const imageFileId: string | undefined = imageSource?.fileId;
  const imageFileUniqueId: string | undefined = imageSource?.fileUniqueId;
  const customEmojiIds: string[] | undefined = collectCustomEmojiIds(entities);
  let sampleQuote: string | undefined;
  let sampleReplyTo: string | undefined;
  if (
    (message.quote !== undefined || message.reply_to_message !== undefined) &&
    shouldAttachSampleContext(message, now)
  ) {
    sampleQuote = normalizeSamplePart(message.quote?.text);
    const replied: Message | undefined = message.reply_to_message;
    sampleReplyTo = normalizeSamplePart(replied?.text ?? replied?.caption);
  }
  if (
    text.length === 0 &&
    linkUrls === undefined &&
    stickerSetName === undefined &&
    stickerFileId === undefined &&
    imageFileId === undefined &&
    customEmojiIds === undefined &&
    sampleQuote === undefined &&
    sampleReplyTo === undefined
  ) return undefined;

  return {
    type: "adCandidate",
    chatId,
    senderId,
    messageId: message.message_id,
    observedAt: now,
    text,
    firstName: identityFirstName(message, senderChat),
    lastName: identityLastName(message, senderChat),
    username: identityUsername(message, senderChat),
    isChannel: senderChat !== undefined,
    isForwarded,
    blocked,
    justJoined: isActiveVerificationUser(chatId, senderId),
    linkUrls,
    stickerSetName,
    stickerFileId,
    stickerFileUniqueId,
    imageFileId,
    imageFileUniqueId,
    customEmojiIds,
    sampleQuote,
    sampleReplyTo,
  };
}

/**
 * 构建新成员入群显示名称广告检测候选载荷（与入群守卫独立并行投递）。
 * 仅检测 `first_name` 与 `last_name`；跳过私聊、配置未就绪、本机器人、超级管理员、已确证的群管理员/群主、
 * 受白名单/临时免检保护或已拉黑成员，以及清洗后为空的显示名称。
 *
 * @param context 新成员入群事件上下文
 * @param policyEntry 可选的已预热合并身份缓存条目（`null` 表示调用方已查表且冷缺失，`undefined` 表示尚未查表）
 * @returns 投递给 Anti-Raid Worker 的入群名称候选消息；豁免或无有效名称时返回 undefined
 */
export function buildJoinAdCandidate(
  {
    chat,
    user,
    botId,
    now,
    announcementMessageId,
    isExemptAdmin,
  }: AdJoinCandidateContext,
  policyEntry?: IdentityPolicyCacheEntry | null
): AdJoinCandidateMessage | undefined {
  if (chat.type === "private" || !adDetectConfigReadiness().ok) return undefined;
  if (user.id === botId || user.id === SUPER_ADMIN_USER_ID || isExemptAdmin === true) {
    return undefined;
  }
  const senderStatus: WhitelistOrBlocklistStatus = policyEntry !== undefined
    ? readEffectiveWhitelistOrBlockedFromEntry(user.id, policyEntry ?? undefined, now)
    : readEffectiveWhitelistOrBlocked(user.id, now);
  if (senderStatus !== "none") return undefined;

  const firstName: string = user.first_name ?? "";
  const lastName: string = user.last_name ?? "";
  if (sanitizeInline(firstName).length === 0 && sanitizeInline(lastName).length === 0) {
    return undefined;
  }

  return {
    type: "adJoinCandidate",
    chatId: chat.id,
    senderId: user.id,
    observedAt: now,
    firstName,
    lastName,
    username: user.username ?? "",
    announcementMessageId,
  };
}
