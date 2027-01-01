/**
 * Anti-Raid 群消息主线程入口：拦截黑名单频道消息、吞并 `new_chat_members` 入群公告，
 * 并在单条群消息上共享单次 `visibleSenderChat` 与合并身份 LRU 读取以分发入群/离群服务消息、
 * 广告检测候选、刷屏候选与待验证/评论区线索。
 */
import type { Chat, Message, User } from "grammy/types";
import { adCandidatePostRejected } from "../../cache/main/antiRaid/proxy";
import { isActiveVerificationUser } from "../../cache/main/antiRaid/verificationMirror";
import { SUPER_ADMIN_USER_ID } from "../../config/bot";
import {
  cachedBotAdminStatus,
  resolveBotAdminStatus,
} from "../../infra/botAdmin";
import { getChatState } from "../../infra/chatStateStorage";
import { lookupIdentityPolicyEntry } from "../../infra/identityPolicy/whitelist";
import { logger } from "../../infra/logger";
import { updateNow } from "../../infra/updateContext";
import type {
  AdCandidateMessage,
  AdDetectionMessageContext,
  AdJoinCandidateMessage,
  AdMemberLeftMessage,
} from "../../types/antiRaid/adDetect";
import type { AntiRaidWorkerMessage } from "../../types/antiRaid/protocol";
import type { ChatState } from "../../types/chatState";
import type { IdentityPolicyCacheEntry } from "../../types/identityStorage";
import { hasUserMessageContent } from "../../users/messageContent";
import { visibleSenderChat } from "../../users/visibleSender";
import {
  adDetectionSenderId,
  buildAdCandidate,
  buildJoinAdCandidate,
} from "../adCandidate";
import {
  claimBlockedJoiner,
  deleteBlockedSenderChatMessage,
} from "../blocklistGuard";
import { observeChatKind } from "../chatKind";
import { postAntiRaidMessagesDurably } from "../durableDelivery";
import {
  canBypassFloodControlFromEntry,
  createFloodCandidate,
} from "../floodControl";
import { canBypassFloodControl, pickMember } from "../memberFacts";
import { recordEligibleTemporaryAdBypassActivity } from "../temporaryAdBypass";
import { postAntiRaid } from "../workerBridge/controller";

/**
 * 群消息的入群守卫入口（位于 app/updatePreamble.ts 命令处理之前）：拦截黑名单频道消息、
 * 吞并 `new_chat_members` 入群公告，并向 Worker 投递入群/离群服务消息、广告候选、刷屏候选与待验证成员发言。
 *
 * @param message 入站 Telegram 群消息
 * @param botId 本机器人的 Telegram 用户 ID
 * @param chatState 前置链在同一同步段读到的本群状态快照；现查管理员身份后改用重读的现值。
 * @returns 若消息已被接管或属于入群公告、调用方应跳过后续处理时返回 true，否则返回 false。
 */
export function handleAntiRaidMessageIngress(
  message: Message,
  botId: number,
  chatState: Readonly<ChatState>
): boolean | Promise<boolean> {
  if (message.chat?.type === "private") return false;

  observeChatKind(message.chat);

  const knownAdmin: boolean | undefined = cachedBotAdminStatus(message.chat.id);
  if (knownAdmin !== undefined) {
    return knownAdmin
      ? ingestAdminChatMessage(message, botId, chatState)
      : isSwallowedJoinAnnouncement(message);
  }
  return resolveBotAdminStatus(message.chat.id).then(
    (isAdmin: boolean): boolean | Promise<boolean> => isAdmin
      ? ingestAdminChatMessage(message, botId, getChatState(message.chat.id))
      : isSwallowedJoinAnnouncement(message)
  );
}

/**
 * 判断消息是否为需吞并的 `new_chat_members` 入群服务消息。
 *
 * @param message 入站 Telegram 消息
 * @returns 包含非空 `new_chat_members` 时返回 true，否则返回 false
 */
function isSwallowedJoinAnnouncement(message: Message): boolean {
  return !!(message.new_chat_members && message.new_chat_members.length > 0);
}

/**
 * 记录广告候选投递的边沿状态变化日志（见 adCandidatePostRejected）。
 *
 * @param chatId 群聊 ID
 * @param posted 本次向 Anti-Raid Worker 投递广告候选是否成功
 */
export function noteAdCandidatePost(chatId: number, posted: boolean): void {
  if (posted) {
    if (adCandidatePostRejected.current) {
      adCandidatePostRejected.current = false;
      logger.info("Anti-Raid Worker accepts ad detection candidates again.");
    }
    return;
  }
  if (adCandidatePostRejected.current) return;
  adCandidatePostRejected.current = true;
  logger.error(
    "Anti-Raid Worker rejected an ad detection candidate; further rejections are not logged until a candidate is accepted again.",
    { chatId }
  );
}

/**
 * 批量将入群显示名称广告候选投递给 Anti-Raid Worker，并沿统一边沿日志记录拒收状态。
 *
 * @param chatId 群聊 ID
 * @param candidates 待投递的入群名称候选列表；无候选时为 undefined
 */
function postJoinAdCandidates(
  chatId: number,
  candidates: readonly AdJoinCandidateMessage[] | undefined
): void {
  if (candidates === undefined) return;
  for (const joinCandidate of candidates) {
    noteAdCandidatePost(chatId, postAntiRaid(joinCandidate));
  }
}

/**
 * 在已确证机器人具备群管理员身份后，先执行黑名单频道消息门禁，未命中时进入 ingestAdmittedMessage。
 *
 * @param message 入站 Telegram 群消息
 * @param botId 本机器人的 Telegram 用户 ID
 * @param chatState 当前群状态快照
 * @returns 消息已被拦截或属于入群公告时返回 true（或兑现为 true 的 Promise），否则返回 false
 */
function ingestAdminChatMessage(
  message: Message,
  botId: number,
  chatState: Readonly<ChatState>
): boolean | Promise<boolean> {
  const blocked: boolean | Promise<boolean> =
    deleteBlockedSenderChatMessage(message);
  if (typeof blocked !== "boolean") {
    return blocked.then((claimed: boolean): boolean | Promise<boolean> =>
      claimed ? true : ingestAdmittedMessage(message, botId, getChatState(message.chat.id)));
  }
  return blocked ? true : ingestAdmittedMessage(message, botId, chatState);
}

/**
 * 处理通过黑名单门禁的群消息：分发入群/离群服务消息、广告候选、刷屏计数与验证/评论线索。
 *
 * @param message 入站 Telegram 群消息
 * @param botId 本机器人的 Telegram 用户 ID
 * @param chatState 本同步段的群状态快照（跨过等待的调用方传入重读的现值）。
 * @returns 属于入群服务消息且应由上层跳过后续处理时返回 true，否则返回 false
 */
function ingestAdmittedMessage(
  message: Message,
  botId: number,
  chatState: Readonly<ChatState>
): boolean | Promise<boolean> {
  if (
    message.new_chat_members &&
    message.new_chat_members.length > 0
  ) {
    const joinGuardEnabled: boolean = chatState.isAntiRaidEnabled === true;
    const adDetectEnabled: boolean = chatState.isAdDetectEnabled === true;
    const now: number = adDetectEnabled ? updateNow() : 0;
    const messages: AntiRaidWorkerMessage[] = [];
    let adJoinCandidates: AdJoinCandidateMessage[] | undefined;
    let replacedJoins: Map<number, AntiRaidWorkerMessage> | undefined;
    for (const member of message.new_chat_members) {
      if (member.id === botId) continue;
      const joinMessage: AntiRaidWorkerMessage | undefined = joinGuardEnabled
        ? {
          type: "join",
          chatId: message.chat.id,
          member: pickMember(member),
          announcementMessageId: message.message_id,
          actorId: message.from?.id,
        }
        : undefined;
      const memberPolicyEntry: IdentityPolicyCacheEntry | undefined =
        lookupIdentityPolicyEntry(member.id);
      if (
        memberPolicyEntry?.blocklist !== undefined &&
        memberPolicyEntry.blocklist !== null
      ) {
        if (replacedJoins === undefined) {
          const createdReplacedJoins: Map<number, AntiRaidWorkerMessage> = new Map();
          replacedJoins = createdReplacedJoins;
        }
        if (claimBlockedJoiner({
          chatId: message.chat.id,
          userId: member.id,
          messages,
          replacedJoin: joinMessage,
          replacedJoins,
          announcementMessageId: message.message_id,
          joinGuardEnabled,
        })) {
          continue;
        }
      }
      if (joinMessage !== undefined) messages.push(joinMessage);
      if (adDetectEnabled && member.id !== SUPER_ADMIN_USER_ID) {
        const joinCandidate: AdJoinCandidateMessage | undefined = buildJoinAdCandidate(
          {
            chat: message.chat,
            user: member,
            botId,
            now,
            announcementMessageId: message.message_id,
          },
          memberPolicyEntry ?? null
        );
        if (joinCandidate !== undefined) {
          adJoinCandidates ??= [];
          adJoinCandidates.push(joinCandidate);
        }
      }
    }
    if (messages.length > 0) {
      return postAntiRaidMessagesDurably(messages, replacedJoins).then((): boolean => {
        postJoinAdCandidates(message.chat.id, adJoinCandidates);
        return true;
      });
    }
    postJoinAdCandidates(message.chat.id, adJoinCandidates);
    return true;
  }

  if (message.left_chat_member) {
    const leftUserId: number = message.left_chat_member.id;
    const adMemberLeft: AdMemberLeftMessage | undefined =
      chatState.isAdDetectEnabled === true && leftUserId !== botId
        ? { type: "adMemberLeft", chatId: message.chat.id, userId: leftUserId }
        : undefined;
    if (chatState.isAntiRaidEnabled === true) {
      return postAntiRaidMessagesDurably([{
        type: "left",
        chatId: message.chat.id,
        userId: leftUserId,
      }]).then((): boolean => {
        if (adMemberLeft !== undefined) postAntiRaid(adMemberLeft);
        return false;
      });
    }
    if (adMemberLeft !== undefined) postAntiRaid(adMemberLeft);
    return false;
  }

  const now: number = updateNow();
  const adDetectEnabled: boolean = chatState.isAdDetectEnabled === true;
  const floodControlEnabled: boolean =
    message.chat.type === "supergroup" && chatState.isFloodControlEnabled === true;
  const senderChat: Chat | undefined = adDetectEnabled || floodControlEnabled
    ? visibleSenderChat(message)
    : undefined;

  let lookedUpPolicyId: number | undefined;
  let lookedUpPolicyEntry: IdentityPolicyCacheEntry | undefined;
  let adCandidate: AdCandidateMessage | undefined;
  if (adDetectEnabled) {
    const adSenderId: number | undefined = adDetectionSenderId(message, botId, senderChat);
    // 仅单次读取合并身份 LRU：对超管与永久白名单前置短路；非永久白名单将命中结果透传至记账、候选构建与刷屏门禁。
    if (adSenderId !== undefined && adSenderId !== SUPER_ADMIN_USER_ID) {
      lookedUpPolicyId = adSenderId;
      lookedUpPolicyEntry = lookupIdentityPolicyEntry(adSenderId);
      if (lookedUpPolicyEntry?.whitelist === undefined || lookedUpPolicyEntry.whitelist === null) {
        const adContext: AdDetectionMessageContext = {
          message,
          botId,
          now,
          senderId: adSenderId,
          senderChat,
          policyEntry: lookedUpPolicyEntry ?? null,
          resolvedSenderStatus: undefined,
        };
        if (hasUserMessageContent(message)) {
          recordEligibleTemporaryAdBypassActivity(adContext);
        }
        adCandidate = buildAdCandidate(adContext);
      }
    }
  }
  if (adCandidate !== undefined) noteAdCandidatePost(message.chat.id, postAntiRaid(adCandidate));

  const sender: User | undefined = message.from;
  if (
    floodControlEnabled &&
    senderChat === undefined &&
    sender !== undefined &&
    sender.id !== botId
  ) {
    const floodBypassed: boolean = lookedUpPolicyId === sender.id
      ? canBypassFloodControlFromEntry(sender.id, lookedUpPolicyEntry)
      : canBypassFloodControl(sender.id);
    if (!floodBypassed) {
      postAntiRaid(createFloodCandidate(message.chat.id, sender, now));
    }
  }

  const userId: number | undefined = sender?.id;
  // 关联频道讨论串里的评论可能早于入群事件到达，需一并送往 Worker 记录免验证评论线索（见 workers/antiRaid/recentComments.ts）。
  const isCommentThreadReply: boolean =
    message.message_thread_id !== undefined &&
    message.is_topic_message !== true;
  const mayPrecedeJoinInCommentThread: boolean =
    message.reply_to_message?.is_automatic_forward === true ||
    isCommentThreadReply;
  if (userId === undefined) return false;
  const senderPending: boolean = isActiveVerificationUser(message.chat.id, userId);
  if (
    !(senderPending || mayPrecedeJoinInCommentThread) ||
    chatState.isAntiRaidEnabled !== true
  ) {
    return false;
  }
  const workerMessage: AntiRaidWorkerMessage = {
    type: "message",
    chatId: message.chat.id,
    userId,
    messageId: message.message_id,
    repliesToChannelPost:
      message.reply_to_message?.is_automatic_forward === true,
    isThreadReply: isCommentThreadReply,
  };
  if (senderPending) return postAntiRaidMessagesDurably([workerMessage]).then((): boolean => false);
  postAntiRaid(workerMessage);
  return false;
}
