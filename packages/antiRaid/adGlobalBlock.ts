/**
 * 广告命中后的全局封禁扇出与处置播报：确认永久黑名单落盘后为受管群登记跨群封禁批次、
 * 持有跨线程交接封禁意图租约并交回 Anti-Raid Worker，以及格式化和发送群内临时播报。
 */
import {
  blockedMemberRemoverHolder,
  pendingBlockedRemovals,
} from "../cache/main/blocklist";
import { chatAtmosphere } from "../infra/atmosphere";
import {
  confirmBlocklistPersisted,
  managedAdminChatIds,
} from "../infra/blocklist/membership";
import { trackBlockedRemoval } from "../infra/blocklist/outbox";
import { requestBlocklistResweep } from "../infra/blocklist/sweep";
import { isManagedAdminChat } from "../infra/blocklist/sweepEligibility";
import { getChatStateCache } from "../infra/chatStateStorage";
import { logger } from "../infra/logger";
import { acquireMemberBanIntent } from "../infra/telegram/memberModerationCoordinator";
import { sendTemporaryMessageOnMain } from "../infra/telegram/temporaryMessage";
import type { AdDetectedEvent } from "../types/antiRaid/adDetect";
import type { AtmosphereTexts } from "../types/atmosphere";
import type {
  PendingBlockedRemoval,
  RemoveBlockedMembersParams,
} from "../types/blocklist";
import type { MemberBanIntentHandle } from "../types/telegramModeration";
import { formatAdNoticeHead } from "./adPunishment";

/** `enforceGlobalAdBlock` 登记并派发跨群封禁批次后的结算结果。 */
export interface GlobalAdBlockResult {
  /** 成功登记封禁批次的群数。 */
  readonly enforcedChats: number;
  /** 登记失败、转入补扫的群数。 */
  readonly failedChats: number;
  /** 触发群的移除批次是否已交回 Anti-Raid Worker（由 `blocklistEffects` 负责释放处置抑制标记）。 */
  readonly triggerChatHandedOff: boolean;
}

/** 生成全局封禁播报文案所需的参数。 */
export interface FormatAdNoticeParams {
  /** 发送者的展示标签（见 users/userLabel.ts 的 formatUserLabel）。 */
  label: string;
  /** 模型返回的判定理由；空串时使用默认文案。 */
  reason: string;
  /** 成功登记封禁批次的群数。 */
  enforcedChats: number;
  /** 登记失败、交由补扫接手的群数。 */
  failedChats: number;
  /** 当前机器人的群氛围文案表。 */
  readonly atmosphere: AtmosphereTexts;
}

/**
 * 检查指定黑名单 outbox 任务中是否仍包含目标用户；用于跨线程交接的封禁意图租约活性判定。
 *
 * @param removalId 黑名单待踢任务编号
 * @param userId 目标用户 ID
 * @returns 该任务仍在 outbox 且包含该用户时返回 true，否则返回 false
 */
function isUserInPendingBlockedRemoval(removalId: number, userId: number): boolean {
  const pending: PendingBlockedRemoval | undefined = pendingBlockedRemovals.get(removalId);
  if (pending === undefined) return false;
  if (pending.params.probeMembership) return true;
  return pending.params.userIds.includes(userId);
}

/**
 * 全局封禁：确认黑名单落盘后为受管群登记封禁批次并交回 Worker。同一身份重复命中
 * （newlyBlocked 为 false）时仅补登记触发群的封禁批次。
 *
 * @param event Worker 上报的广告命中事件
 * @param newlyBlocked 本次是否新加入永久黑名单
 * @returns 已登记群数、登记失败群数，以及触发群移除批次是否已移交 Worker
 */
export async function enforceGlobalAdBlock(
  event: AdDetectedEvent,
  newlyBlocked: boolean
): Promise<GlobalAdBlockResult> {
  if (newlyBlocked && !await confirmBlocklistPersisted(event.senderId, false)) {
    logger.error(
      "Ad detection blocklist entry is memory-only; it will be lost on restart.",
      { senderId: event.senderId }
    );
  }

  const managed: number[] = managedAdminChatIds(
    event.chatId,
    isManagedAdminChat(getChatStateCache().get(event.chatId))
  );
  const enforcementChatIds: number[] = newlyBlocked
    ? managed
    : managed.filter((chatId: number): boolean => chatId === event.chatId);
  const removals: RemoveBlockedMembersParams[] = [];
  let failedChats: number = 0;
  for (const chatId of enforcementChatIds) {
    try {
      removals.push(trackBlockedRemoval({
        chatId,
        userIds: [event.senderId],
        probeMembership: false,
      }));
    } catch (error: unknown) {
      failedChats++;
      logger.error(
        "Failed to queue the ad removal of sender:",
        { chatId, senderId: event.senderId },
        error
      );
      requestBlocklistResweep(chatId);
    }
  }
  if (removals.length === 0) {
    logger.error(
      "Ad detection has no chat to enforce the block in; the blocklist entry still applies to future joins.",
      { senderId: event.senderId, failedChatCount: failedChats }
    );
    return { enforcedChats: 0, failedChats, triggerChatHandedOff: false };
  }
  if (failedChats > 0) {
    logger.error(
      "Ad detection could not queue removal in some chats; those chats now owe a resweep.",
      { senderId: event.senderId, failedChatCount: failedChats }
    );
  }
  const untrackedHandoffIntents: MemberBanIntentHandle[] = [];
  if (!event.isChannel) {
    for (const removal of removals) {
      const trackedInOutbox: boolean = pendingBlockedRemovals.has(removal.removalId);
      const intent: MemberBanIntentHandle = acquireMemberBanIntent({
        chatId: removal.chatId,
        userId: event.senderId,
        removalId: removal.removalId,
        ...(trackedInOutbox
          ? {
            isStillActive: (): boolean =>
              isUserInPendingBlockedRemoval(removal.removalId, event.senderId),
          }
          : {}),
      });
      if (!trackedInOutbox) untrackedHandoffIntents.push(intent);
    }
  }
  try {
    await blockedMemberRemoverHolder.current(removals);
  } catch (error: unknown) {
    for (const intent of untrackedHandoffIntents) intent.release();
    throw error;
  }
  const triggerChatHandedOff: boolean = removals.some(
    (params: RemoveBlockedMembersParams): boolean => params.chatId === event.chatId
  );
  logger.info(
    "Ad detection blocked sender and queued removals.",
    {
      senderId: event.senderId,
      reason: event.reason || null,
      queuedChatCount: removals.length,
    }
  );
  return { enforcedChats: removals.length, failedChats, triggerChatHandedOff };
}

/**
 * 生成全局封禁的群内播报文案，仅包含展示标签、判定理由及封禁群统计，不回显广告原文。
 *
 * @param params 发送者展示标签、判定理由、封禁群统计与氛围文案表
 * @returns 组装完成的广告处置播报 HTML/纯文本文案
 */
export function formatAdNotice({ label, reason, enforcedChats, failedChats, atmosphere }: FormatAdNoticeParams): string {
  const head: string = formatAdNoticeHead({ label, reason, atmosphere });
  if (enforcedChats === 0) {
    return atmosphere.NOTICE_TEXTS.adNoManagedChat(head);
  }
  if (failedChats > 0) {
    return atmosphere.NOTICE_TEXTS.adPartialBan(head, enforcedChats, failedChats);
  }
  return atmosphere.NOTICE_TEXTS.adBanned(head);
}

/**
 * 经统一临时消息边界发送全局封禁播报并登记延迟删除（见 infra/telegram/temporaryMessage.ts）。
 *
 * @param event Worker 上报的广告命中事件
 * @param enforcedChats 成功登记封禁批次的群数
 * @param failedChats 登记封禁批次失败的群数
 */
export async function announceAdDisposal(
  event: AdDetectedEvent,
  enforcedChats: number,
  failedChats: number
): Promise<void> {
  await sendTemporaryMessageOnMain({
    chatId: event.chatId,
    text: formatAdNotice({
      label: event.label,
      reason: event.reason,
      enforcedChats,
      failedChats,
      atmosphere: chatAtmosphere(),
    }),
  });
}
