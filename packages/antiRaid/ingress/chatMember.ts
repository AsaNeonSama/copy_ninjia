/**
 * Anti-Raid `chat_member` 更新主线程入口：记录群类型与管理员三态观测、入群日志、
 * 黑名单入群秒踢、入群验证事件以及入群显示名称广告候选与管理员豁免通知。
 */
import type { Context } from "grammy";
import type { ChatMemberUpdated, User } from "grammy/types";
import { SUPER_ADMIN_USER_ID } from "../../config/bot";
import { TELEGRAM_DATE_UNIT_MS } from "../../consts/telegram";
import { markBotAdminObserved } from "../../infra/botAdmin";
import { getChatState } from "../../infra/chatStateStorage";
import { lookupIdentityPolicyEntry } from "../../infra/identityPolicy/whitelist";
import { recordJoinLog } from "../../infra/joinLog";
import { updateNow } from "../../infra/updateContext";
import { isAdminStatus, isPresentMember } from "../../libs/chatMember";
import type {
  AdJoinAdminExemptMessage,
  AdJoinCandidateMessage,
  AdMemberLeftMessage,
} from "../../types/antiRaid/adDetect";
import type {
  AntiRaidWorkerMessage,
  ChatAdminRole,
} from "../../types/antiRaid/protocol";
import type { ChatState } from "../../types/chatState";
import type { IdentityPolicyCacheEntry } from "../../types/identityStorage";
import { buildJoinAdCandidate } from "../adCandidate";
import { claimBlockedJoiner } from "../blocklistGuard";
import { observeChatKind } from "../chatKind";
import { postAntiRaidMessagesDurably } from "../durableDelivery";
import { chatAdminRoleOf, pickMember } from "../memberFacts";
import { postAntiRaid } from "../workerBridge/controller";
import { noteAdCandidatePost } from "./message";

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
  const previousAdminRole: ChatAdminRole =
    chatAdminRoleOf(update.old_chat_member);
  const currentAdminRole: ChatAdminRole =
    chatAdminRoleOf(update.new_chat_member);
  const messages: AntiRaidWorkerMessage[] = [];
  if (previousAdminRole !== currentAdminRole) {
    messages.push({
      type: "adminsChanged",
      chatId,
      userId: user.id,
      role: currentAdminRole,
    });
  }

  let replacedJoins: Map<number, AntiRaidWorkerMessage> | undefined;
  let joinAdCandidate: AdJoinCandidateMessage | undefined;
  let joinAdminExempt: AdJoinAdminExemptMessage | undefined;
  let adMemberLeft: AdMemberLeftMessage | undefined;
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
    const policyEntry: IdentityPolicyCacheEntry | undefined =
      lookupIdentityPolicyEntry(user.id);
    let blockedClaimed: boolean = false;
    if (policyEntry?.blocklist !== undefined && policyEntry.blocklist !== null) {
      if (replacedJoins === undefined) {
        const createdReplacedJoins: Map<number, AntiRaidWorkerMessage> = new Map();
        replacedJoins = createdReplacedJoins;
      }
      blockedClaimed = claimBlockedJoiner({
        chatId,
        userId: user.id,
        messages,
        replacedJoin: joinMessage,
        replacedJoins,
        joinGuardEnabled,
      });
    }
    if (!blockedClaimed) {
      if (joinMessage !== undefined) messages.push(joinMessage);
      if (adDetectEnabled && user.id !== SUPER_ADMIN_USER_ID) {
        if (isAdmin) {
          // 同步将本次入群确证的管理员身份（含机器人管理员）发往 Worker，覆盖 new_chat_members 先到或后到双路顺序。
          joinAdminExempt = {
            type: "adJoinAdminExempt",
            chatId,
            senderId: user.id,
            observedAt: updateNow(),
          };
        } else {
          // 与入群守卫并行投递名称广告候选，不阻塞也不加锁等待检测结果。
          joinAdCandidate = buildJoinAdCandidate(
            {
              chat: update.chat,
              user,
              botId: ctx.me.id,
              now: updateNow(),
              isExemptAdmin: false,
            },
            policyEntry ?? null
          );
        }
      }
    }
  } else if (wasActive && !isActive) {
    if (joinGuardEnabled) {
      messages.push({ type: "left", chatId, userId: user.id });
    }
    if (adDetectEnabled) {
      adMemberLeft = { type: "adMemberLeft", chatId, userId: user.id };
    }
  }
  if (joinAdminExempt !== undefined) {
    postAntiRaid(joinAdminExempt);
  }
  if (messages.length > 0) {
    await postAntiRaidMessagesDurably(messages, replacedJoins);
  }
  if (joinAdCandidate !== undefined) {
    noteAdCandidatePost(chatId, postAntiRaid(joinAdCandidate));
  }
  if (adMemberLeft !== undefined) {
    postAntiRaid(adMemberLeft);
  }
}
