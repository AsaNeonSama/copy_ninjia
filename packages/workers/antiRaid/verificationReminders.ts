/**
 * 入群验证提醒投递管理（Anti-Raid Worker 侧）：
 * 按验证键维护唯一提醒投递 owner，构造算术题与管理员审批内联键盘，并在发送失败时于验证期限内退避重发（约束见 `docs/cn/04-invariants.md`）。
 */
import type { AtmosphereTexts } from "../../types/atmosphere";
import { workerAtmosphere } from "./atmosphere";
import { logger } from "../../infra/logger";
import {
  deleteMessage,
  sendMessage,
  telegramApi,
} from "../../infra/telegram";
import { VERIFICATION_REMINDER_RETRY_INITIAL_MS, VERIFICATION_REMINDER_RETRY_MAX_MS, VERIFICATION_TIMEOUT_MS, VERIFY_ANSWER_SEPARATOR, VERIFY_APPROVE_CALLBACK_PREFIX, VERIFY_SELF_CALLBACK_PREFIX } from "../../consts/antiRaid/verification";

import { reminderDeliveries, verificationEntries } from "../../cache/workers/antiRaid/verification";
import { formatMinSec } from "../../libs/time";
import { cappedExponentialMs } from "../../libs/backoff";
import { verificationKey } from "../../libs/verificationKey";
import type {
  ReminderDelivery,
  ReminderKind,
  VerificationDispatcher,
  VerificationEntry,
} from "../../types/antiRaid/internal";
import type { VerificationChallenge } from "../../types/antiRaid/verification";
import type { PendingState, VerificationState } from "../../types/states/verification";
import { trackAntiRaidTask } from "./taskTracker";
import { createVerificationChallenge } from "./verificationChallenge";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "grammy/types";

/**
 * 待验证提醒的唯一投递 owner：发送失败时在验证期限内退避重试，状态换代
 * 后取消旧 owner，并删除已经迟到落地的 Telegram 消息。
 * @param key 待验证键（`chatId:userId`）。
 */
export function cancelReminderDelivery(key: string): void {
  const delivery: ReminderDelivery | undefined = reminderDeliveries.get(key);
  if (!delivery) return;
  if (delivery.timer !== undefined) clearTimeout(delivery.timer);
  reminderDeliveries.delete(key);
}

/** 清理全部验证提醒重试计时器并清空投递表。 */
export function clearReminderDeliveries(): void {
  for (const delivery of reminderDeliveries.values()) {
    if (delivery.timer !== undefined) clearTimeout(delivery.timer);
  }
  reminderDeliveries.clear();
}

/**
 * 构造验证提醒内联键盘：真人第一行是算术题的本人作答选项，第二行是管理员「通过」按钮；
 * 机器人没有算术题，仅一行管理员作保的「通过」按钮。
 * @param userId 待验证成员 ID。
 * @param challenge 真人成员本次验证的算术题；机器人为 undefined。
 * @param atmosphere 当前群风格文案表。
 * @returns 验证提醒内联键盘标记。
 */
function buildVerificationKeyboard(
  userId: number,
  challenge: VerificationChallenge | undefined,
  atmosphere: AtmosphereTexts
): InlineKeyboardMarkup {
  const approveButton: InlineKeyboardButton = {
    text: atmosphere.VERIFICATION_APPROVE_BUTTON_TEXT,
    callback_data: `${VERIFY_APPROVE_CALLBACK_PREFIX}${userId}`,
  };
  if (challenge === undefined) return { inline_keyboard: [[approveButton]] };
  const answerButtons: InlineKeyboardButton[] = [];
  for (const option of challenge.options) {
    answerButtons.push({
      text: String(option),
      callback_data: `${VERIFY_SELF_CALLBACK_PREFIX}${userId}${VERIFY_ANSWER_SEPARATOR}${option}`,
    });
  }
  return { inline_keyboard: [answerButtons, [approveButton]] };
}

/**
 * 在当前验证期限剩余窗口内按指数退避安排下一次提醒重发。
 * @param delivery 当前提醒投递条目。
 * @param dispatchVerification 验证状态机派发函数。
 */
function scheduleReminderRetry(
  delivery: ReminderDelivery,
  dispatchVerification: VerificationDispatcher
): void {
  const liveState: VerificationState | undefined = verificationEntries.get(delivery.key)?.state;
  if (liveState?.kind !== "pending" || liveState.tokenId !== delivery.expectedTokenId) return;
  const remainingMs: number = liveState.expiresAt - Date.now();
  if (remainingMs <= 0) return; // verifyTimeout 会延长期限并重新唤醒这个 owner。
  const backoffMs: number = cappedExponentialMs(
    VERIFICATION_REMINDER_RETRY_INITIAL_MS,
    delivery.attempts,
    VERIFICATION_REMINDER_RETRY_MAX_MS
  );
  delivery.attempts += 1;
  delivery.timer = setTimeout(
    (): void => {
      delivery.timer = undefined;
      attemptReminderDelivery(delivery, dispatchVerification);
    },
    Math.max(1, Math.min(backoffMs, remainingMs))
  );
  delivery.timer.unref();
}

/**
 * 发起一次验证提醒发送尝试。调用方保证 `delivery` 是 `reminderDeliveries` 中的当前
 * owner、当前未在途（`!delivery.inFlight`）且对应验证状态尚未换代（状态换代时由运行态
 * 同步取消旧 owner，见 docs/cn/04-invariants.md「验证提醒发送与成员发言保护」）。
 * @param delivery 当前提醒投递条目。
 * @param dispatchVerification 验证状态机派发函数。
 */
function attemptReminderDelivery(
  delivery: ReminderDelivery,
  dispatchVerification: VerificationDispatcher
): void {
  delivery.inFlight = true;
  const atmosphere: AtmosphereTexts = workerAtmosphere();
  const challenge: VerificationChallenge | undefined = delivery.challenge;
  const verifyKeyboard: InlineKeyboardMarkup = buildVerificationKeyboard(
    delivery.userId,
    challenge,
    atmosphere
  );
  // 每次发送尝试都按当前群风格渲染，重试队列不保存已经选定语气的正文。
  const text: string = challenge === undefined
    ? atmosphere.NOTICE_TEXTS.verificationBotReminder(delivery.label, formatMinSec(VERIFICATION_TIMEOUT_MS), atmosphere.VERIFICATION_APPROVE_BUTTON_TEXT)
    : delivery.kind === "reply"
      ? atmosphere.NOTICE_TEXTS.verificationReplyReminder(delivery.label, formatMinSec(VERIFICATION_TIMEOUT_MS), challenge.question)
      : atmosphere.NOTICE_TEXTS.verificationMemberReminder({ label: delivery.label, timeout: formatMinSec(VERIFICATION_TIMEOUT_MS), question: challenge.question, approveButton: atmosphere.VERIFICATION_APPROVE_BUTTON_TEXT });
  const task: Promise<void> = (async (): Promise<void> => {
    let reminderMessageId: number | undefined;
    try {
      reminderMessageId = await sendMessage({
        chatId: delivery.chatId,
        text,
        replyToMessageId: delivery.replyToMessageId,
        keyboard: verifyKeyboard,
      });
    } catch (error: unknown) {
      logger.error(
        "Error sending join verification reminder:",
        { kind: delivery.kind, chatId: delivery.chatId, userId: delivery.userId },
        error
      );
    }
    delivery.inFlight = false;

    // 回复式提醒已取代原 owner，或状态换代时已同步取消旧 owner：成功落地的迟到消息
    // 必须自删，失败结果则不能为已取消的 owner 再安排重试。
    if (reminderDeliveries.get(delivery.key) !== delivery) {
      if (reminderMessageId !== undefined) {
        void trackAntiRaidTask({
          task: deleteMessage(delivery.chatId, reminderMessageId, telegramApi),
        });
      }
      return;
    }

    if (reminderMessageId === undefined) {
      scheduleReminderRetry(delivery, dispatchVerification);
      return;
    }

    reminderDeliveries.delete(delivery.key);
    if (delivery.kind === "original") {
      logger.info(
        "Issued join verification challenge.",
        { chatId: delivery.chatId, userId: delivery.userId }
      );
    }
    dispatchVerification(delivery.chatId, delivery.userId, {
      type: "reminderLanded",
      reminderKind: delivery.kind,
      messageId: reminderMessageId,
      now: Date.now(),
    });
  })();
  void trackAntiRaidTask({ task });
}

/** `sendReminderMessage` 发起待验证提醒投递的参数。 */
interface SendReminderMessageParams {
  /** 群组 ID。 */
  chatId: number;
  /** 待验证成员 ID。 */
  userId: number;
  /** 提醒类型（原始独立提醒或回复式提醒）。 */
  reminderKind: ReminderKind;
  /** 待验证成员展示名称。 */
  label: string;
  /** 是否为机器人成员。 */
  isBot: boolean;
  /** 回复目标消息 ID；独立提醒时为 undefined。 */
  replyToMessageId: number | undefined;
  /** 触发本次提醒投递时的执行令牌编号（`tokenId`）；与当前条目不一致时放弃发送。 */
  expectedTokenId: number | undefined;
  /** 验证状态机派发函数。 */
  dispatchVerification: VerificationDispatcher;
}

/**
 * 登记或复用待验证提醒投递 owner 并立即发起发送尝试。仅当当前运行态仍匹配同一 `expectedTokenId`
 * 且对应形态的提醒尚未落地、原始提醒尚未被发言取代时执行；真人成员的新 owner 取当前运行态条目的
 * 算术题，条目尚无题目时当场生成并挂上（见 VerificationEntry.challenge）。
 * @param params 提醒发送参数。
 */
function sendReminderMessage({
  chatId,
  userId,
  reminderKind,
  label,
  isBot,
  replyToMessageId,
  expectedTokenId,
  dispatchVerification,
}: SendReminderMessageParams): void {
  const key: string = verificationKey(chatId, userId);
  const entry: VerificationEntry | undefined = verificationEntries.get(key);
  if (
    expectedTokenId === undefined ||
    entry?.state.kind !== "pending" ||
    entry.state.tokenId !== expectedTokenId
  ) return;
  const captured: PendingState = entry.state;
  if (reminderKind === "original" && captured.welcomeAnchorMessageId !== undefined) return;
  if (
    reminderKind === "original"
      ? captured.reminderMessageId !== undefined
      : captured.replyReminderMessageId !== undefined
  ) return;
  const existing: ReminderDelivery | undefined = reminderDeliveries.get(key);
  if (existing?.expectedTokenId === expectedTokenId && existing.kind === reminderKind) {
    if (!existing.inFlight && existing.timer === undefined) {
      attemptReminderDelivery(existing, dispatchVerification);
    }
    return;
  }
  cancelReminderDelivery(key);
  if (!isBot) entry.challenge ??= createVerificationChallenge();
  const delivery: ReminderDelivery = {
    key,
    chatId,
    userId,
    kind: reminderKind,
    label,
    isBot,
    replyToMessageId,
    expectedTokenId,
    challenge: entry.challenge,
    attempts: 0,
    timer: undefined,
    inFlight: false,
  };
  reminderDeliveries.set(key, delivery);
  attemptReminderDelivery(delivery, dispatchVerification);
}

/** `sendVerificationReminder` 发送原始独立验证提醒的参数。 */
interface SendVerificationReminderParams {
  /** 群组 ID。 */
  chatId: number;
  /** 待验证成员 ID。 */
  userId: number;
  /** 待验证成员展示名称。 */
  label: string;
  /** 是否为机器人成员。 */
  isBot: boolean;
  /** 触发本次提醒投递时的执行令牌编号（`tokenId`）；与当前条目不一致时放弃发送。 */
  expectedTokenId: number | undefined;
  /** 验证状态机派发函数。 */
  dispatchVerification: VerificationDispatcher;
}

/**
 * 发送原始独立提醒；真人本人点选算术题答案，机器人只能由管理员点「通过」作保。
 * @param params 原始独立验证提醒发送参数。
 */
export function sendVerificationReminder({
  chatId,
  userId,
  label,
  isBot,
  expectedTokenId,
  dispatchVerification,
}: SendVerificationReminderParams): void {
  sendReminderMessage({
    chatId,
    userId,
    reminderKind: "original",
    label,
    isBot,
    replyToMessageId: undefined,
    expectedTokenId,
    dispatchVerification,
  });
}

/** `sendReplyReminder` 发送回复式验证提醒的参数。 */
interface SendReplyReminderParams {
  /** 群组 ID。 */
  chatId: number;
  /** 待验证成员 ID。 */
  userId: number;
  /** 待验证成员展示名称。 */
  label: string;
  /** 是否为机器人成员。 */
  isBot: boolean;
  /** 待验证成员刚发出的目标群消息 ID。 */
  targetMessageId: number;
  /** 触发本次提醒投递时的执行令牌编号（`tokenId`）；与当前条目不一致时放弃发送。 */
  expectedTokenId: number | undefined;
  /** 验证状态机派发函数。 */
  dispatchVerification: VerificationDispatcher;
}

/**
 * 把提醒回复到待验证成员刚发出的普通群消息，确保 TA 收到通知；机器人成员改用机器人提醒文案与单按钮键盘。
 * @param params 回复式验证提醒发送参数。
 */
export function sendReplyReminder({
  chatId,
  userId,
  label,
  isBot,
  targetMessageId,
  expectedTokenId,
  dispatchVerification,
}: SendReplyReminderParams): void {
  sendReminderMessage({
    chatId,
    userId,
    reminderKind: "reply",
    label,
    isBot,
    replyToMessageId: targetMessageId,
    expectedTokenId,
    dispatchVerification,
  });
}

/** `ensurePendingReminder` 按当前待验证状态补发提醒的参数。 */
interface EnsurePendingReminderParams {
  /** 群组 ID。 */
  chatId: number;
  /** 待验证成员 ID。 */
  userId: number;
  /** 当前待验证阶段状态。 */
  state: PendingState;
  /** 验证状态机派发函数。 */
  dispatchVerification: VerificationDispatcher;
}

/**
 * 恢复快照或 timeout 续窗时，按当前状态选择唯一有效的提醒形态。
 * @param params 待验证提醒兜底补发参数。
 */
export function ensurePendingReminder({
  chatId,
  userId,
  state,
  dispatchVerification,
}: EnsurePendingReminderParams): void {
  if (
    state.reminderMessageId !== undefined ||
    state.replyReminderMessageId !== undefined
  ) return;
  if (state.welcomeAnchorMessageId !== undefined) {
    sendReplyReminder({
      chatId,
      userId,
      label: state.label,
      isBot: state.isBot,
      targetMessageId: state.welcomeAnchorMessageId,
      expectedTokenId: state.tokenId,
      dispatchVerification,
    });
  } else {
    sendVerificationReminder({
      chatId,
      userId,
      label: state.label,
      isBot: state.isBot,
      expectedTokenId: state.tokenId,
      dispatchVerification,
    });
  }
}
