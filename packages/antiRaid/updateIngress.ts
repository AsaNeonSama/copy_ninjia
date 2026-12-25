/**
 * Anti-Raid 的 Telegram 更新主线程入口：接管 `chat_member` 变更、群消息前置门禁（黑名单拦截、
 * 入群/离群服务消息、广告与刷屏候选、待验证发言及频道评论区线索）以及入群验证按钮回调。
 */
import { chatAtmosphere } from "../infra/atmosphere";
import type { Context } from "grammy";
import type {
  CallbackQuery,
  Chat,
  ChatMemberUpdated,
  Message,
  User,
} from "grammy/types";
import { logger } from "../infra/logger";
import { recordJoinLog } from "../infra/joinLog";
import { answerCallbackQuery } from "../infra/telegram/actions/messages";
import {
  cachedBotAdminStatus,
  resolveBotAdminStatus,
  markBotAdminObserved,
} from "../infra/botAdmin";
import {
  VERIFY_ANSWER_ARG_PATTERN,
  VERIFY_ANSWER_SEPARATOR,
  VERIFY_APPROVE_CALLBACK_PREFIX,
  VERIFY_SELF_CALLBACK_PREFIX,
} from "../consts/antiRaid/verification";

import { isAdminStatus, isPresentMember } from "../libs/chatMember";
import { hasUserMessageContent } from "../users/messageContent";
import { isActiveVerificationUser } from "../cache/main/antiRaid/verificationMirror";
import { adCandidatePostRejected } from "../cache/main/antiRaid/proxy";
import { getChatState } from "../infra/chatStateStorage";
import { SUPER_ADMIN_USER_ID } from "../config/bot";
import { lookupIdentityPolicyEntry } from "../infra/identityPolicy/whitelist";
import type { IdentityPolicyCacheEntry } from "../types/identityStorage";
import { updateNow } from "../infra/updateContext";
import {
  adDetectionSenderId,
  buildAdCandidate,
  buildJoinAdCandidate,
} from "./adCandidate";
import { visibleSenderChat } from "../users/visibleSender";
import { observeChatKind } from "./chatKind";
import {
  claimBlockedJoiner,
  deleteBlockedSenderChatMessage,
} from "./blocklistGuard";
import { buildFloodCandidate } from "./floodControl";
import {
  isInviterExemptAdmin,
  pickMember,
} from "./memberFacts";
import { postAntiRaidMessagesDurably } from "./durableDelivery";
import { parseUserIdArgument } from "../libs/telegramId";
import { postAntiRaid } from "./workerBridge/controller";
import { recordEligibleTemporaryAdBypassActivity } from "./temporaryAdBypass";
import type {
  AdCandidateMessage,
  AdDetectionMessageContext,
  AdJoinCandidateMessage,
} from "../types/antiRaid/adDetect";
import type {
  AntiRaidWorkerMessage,
  FloodCandidateMessage,
  VerifyCallbackMessage,
} from "../types/antiRaid/protocol";
import type { ChatState } from "../types/chatState";
import { TELEGRAM_DATE_UNIT_MS } from "../consts/telegram";

/**
 * 处理 `chat_member` 更新：记录群类型与管理员身份观测，同步邀请者豁免缓存，
 * 并将入群/离群事件与黑名单秒踢批次经 durable 边界投递给 Worker。
 *
 * @param ctx grammY 更新上下文
 */
export async function handleChatMemberUpdate(ctx: Context): Promise<void> {
  const update: ChatMemberUpdated | undefined = ctx.chatMember;
  if (!update) return;

  const chatId: number = update.chat.id;
  observeChatKind(update.chat);
  const user: User = update.new_chat_member.user;
  if (user.id === ctx.me.id) return;

  await markBotAdminObserved(chatId);

  const chatState: Readonly<ChatState> = getChatState(chatId);
  const joinGuardEnabled: boolean = chatState.isAntiRaidEnabled === true;
  const adDetectEnabled: boolean = chatState.isAdDetectEnabled === true;

  const wasActive: boolean = isPresentMember(update.old_chat_member);
  const isActive: boolean = isPresentMember(update.new_chat_member);

  const isAdmin: boolean = isAdminStatus(update.new_chat_member.status);
  const wasInviterExempt: boolean =
    isInviterExemptAdmin(update.old_chat_member);
  const isInviterExempt: boolean =
    isInviterExemptAdmin(update.new_chat_member);
  const messages: AntiRaidWorkerMessage[] = [];
  if (wasInviterExempt !== isInviterExempt) {
    messages.push({
      type: "adminsChanged",
      chatId,
      userId: user.id,
      isInviterExempt,
    });
  }

  const replacedJoins: Map<number, AntiRaidWorkerMessage> = new Map();
  let joinAdCandidate: AdJoinCandidateMessage | undefined;
  if (!wasActive && isActive) {
    if (!recordJoinLog({
      chatId,
      userId: user.id,
      joinedAt: update.date * TELEGRAM_DATE_UNIT_MS,
    })) {
      throw new Error(
        `Join log persistence refused the event for chat ${chatId}, user ${user.id}.`
      );
    }
    const joinMessage: AntiRaidWorkerMessage | undefined = joinGuardEnabled
      ? {
        type: "join",
        chatId,
        member: pickMember(user),
        exempt: isAdmin,
        actorId: update.from.id,
      }
      : undefined;
    const blockedClaimed: boolean = claimBlockedJoiner({
      chatId,
      userId: user.id,
      messages,
      replacedJoin: joinMessage,
      replacedJoins,
      joinGuardEnabled,
    });
    if (!blockedClaimed) {
      if (joinMessage !== undefined) messages.push(joinMessage);
      if (adDetectEnabled && !isAdmin && user.id !== SUPER_ADMIN_USER_ID) {
        // 与入群守卫并行投递名称广告候选，不阻塞也不加锁等待检测结果。
        joinAdCandidate = buildJoinAdCandidate(
          {
            chat: update.chat,
            user,
            botId: ctx.me.id,
            now: updateNow(),
            isExemptAdmin: false,
          },
          lookupIdentityPolicyEntry(user.id)
        );
      }
    }
  } else if (wasActive && !isActive && joinGuardEnabled) {
    messages.push({ type: "left", chatId, userId: user.id });
  }
  if (messages.length > 0) {
    await postAntiRaidMessagesDurably(messages, replacedJoins);
  }
  if (joinAdCandidate !== undefined) {
    noteAdCandidatePost(chatId, postAntiRaid(joinAdCandidate));
  }
}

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
function noteAdCandidatePost(chatId: number, posted: boolean): void {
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
    const replacedJoins: Map<number, AntiRaidWorkerMessage> = new Map();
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
          lookupIdentityPolicyEntry(member.id)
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
    if (chatState.isAntiRaidEnabled === true) {
      return postAntiRaidMessagesDurably([{
        type: "left",
        chatId: message.chat.id,
        userId: message.left_chat_member.id,
      }]).then((): boolean => false);
    }
    return false;
  }

  const now: number = updateNow();
  let adCandidate: AdCandidateMessage | undefined;
  if (chatState.isAdDetectEnabled === true) {
    const senderChat: Chat | undefined = visibleSenderChat(message);
    const adSenderId: number | undefined = adDetectionSenderId(message, botId, senderChat);
    // 仅单次读取合并身份 LRU：对超管与永久白名单前置短路；非永久白名单将命中条目透传至记账与候选构建。
    if (adSenderId !== undefined && adSenderId !== SUPER_ADMIN_USER_ID) {
      const policyEntry: IdentityPolicyCacheEntry | undefined =
        lookupIdentityPolicyEntry(adSenderId);
      if (policyEntry?.whitelist === undefined || policyEntry.whitelist === null) {
        const adContext: AdDetectionMessageContext = {
          message,
          botId,
          now,
          senderId: adSenderId,
          senderChat,
          policyEntry,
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

  const floodCandidate: FloodCandidateMessage | undefined =
    message.chat.type === "supergroup" && chatState.isFloodControlEnabled === true
      ? buildFloodCandidate({ message, botId, now, chatState })
      : undefined;
  if (floodCandidate !== undefined) {
    postAntiRaid(floodCandidate);
  }

  const userId: number | undefined = message.from?.id;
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

/**
 * 严格解析 callback_data 前缀之后的部分并组装投给 Worker 的点击消息：本人作答为
 * `<userId>:<选项数值>`，「通过」为 `<userId>`。userId 按 libs/telegramId.ts 的
 * parseUserIdArgument 校验，选项数值须匹配 VERIFY_ANSWER_ARG_PATTERN。
 * @param query Telegram 回调查询。
 * @param action 由前缀确定的按钮类型。
 * @param payload 去掉前缀后的 callback_data。
 * @returns 点击消息；形态非法时返回 undefined。
 */
function verificationCallbackMessage(
  query: CallbackQuery,
  action: "self" | "approve",
  payload: string
): VerifyCallbackMessage | undefined {
  if (action === "approve") {
    const targetUserId: number | undefined = parseUserIdArgument(payload);
    if (targetUserId === undefined) return undefined;
    return {
      type: "callback", callbackQueryId: query.id, chatId: query.message?.chat.id, targetUserId,
      from: pickMember(query.from), action,
    };
  }
  const separatorIndex: number = payload.indexOf(VERIFY_ANSWER_SEPARATOR);
  if (separatorIndex < 0) return undefined;
  const targetUserId: number | undefined = parseUserIdArgument(payload.slice(0, separatorIndex));
  const answerArgument: string = payload.slice(separatorIndex + VERIFY_ANSWER_SEPARATOR.length);
  if (targetUserId === undefined || !VERIFY_ANSWER_ARG_PATTERN.test(answerArgument)) return undefined;
  return {
    type: "callback", callbackQueryId: query.id, chatId: query.message?.chat.id, targetUserId,
    from: pickMember(query.from), action, messageId: query.message?.message_id, answer: Number(answerArgument),
  };
}

/**
 * 处理入群验证按钮回调（callback_query）：按前缀解析本人作答或管理员代点「通过」，
 * 校验目标用户 ID 与选项数值后经 durable 边界投递给 Worker。
 *
 * @param ctx grammY 更新上下文
 */
export async function handleVerificationCallback(
  ctx: Context
): Promise<void> {
  const query: CallbackQuery | undefined = ctx.callbackQuery;
  const data: string | undefined = query?.data;
  if (!query || data === undefined) return;
  let action: "self" | "approve";
  let prefixLength: number;
  if (data.startsWith(VERIFY_SELF_CALLBACK_PREFIX)) {
    action = "self";
    prefixLength = VERIFY_SELF_CALLBACK_PREFIX.length;
  } else if (data.startsWith(VERIFY_APPROVE_CALLBACK_PREFIX)) {
    action = "approve";
    prefixLength = VERIFY_APPROVE_CALLBACK_PREFIX.length;
  } else {
    return;
  }

  const callbackChatId: number | undefined = query.message?.chat.id;
  if (
    callbackChatId !== undefined &&
    getChatState(callbackChatId).isAntiRaidEnabled !== true
  ) {
    await answerCallbackQuery({
      callbackQueryId: query.id,
      text: chatAtmosphere().VERIFICATION_GUARD_DISABLED_CALLBACK_TEXT,
      showAlert: true,
    });
    return;
  }

  const message: VerifyCallbackMessage | undefined =
    verificationCallbackMessage(query, action, data.slice(prefixLength));
  if (message === undefined) {
    await answerCallbackQuery({
      callbackQueryId: query.id,
      text: chatAtmosphere().VERIFICATION_INVALID_CALLBACK_TEXT,
      showAlert: true,
    });
    return;
  }

  await postAntiRaidMessagesDurably([message]);
}
