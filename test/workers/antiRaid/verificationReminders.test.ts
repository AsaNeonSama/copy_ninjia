/**
 * 入群验证提醒的投递 owner 与回复式提醒渲染：发送在途期间成员状态被替换（已通过、离群或重建）时，
 * 迟到落地的提醒自删且不再向状态机派发 reminderLanded；回复式提醒按 isBot 选用机器人或真人提醒文案与按钮；
 * 真人提醒的算术题挂在运行态条目上，同一 pending 的原始与回复式提醒共用一道题。
 */

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  VERIFICATION_TIMEOUT_MS,
  VERIFY_ANSWER_SEPARATOR,
  VERIFY_APPROVE_CALLBACK_PREFIX,
  VERIFY_SELF_CALLBACK_PREFIX,
} from "../../../packages/consts/antiRaid/verification";
import type { VerificationChallenge } from "../../../packages/types/antiRaid/verification";
import type { PendingState } from "../../../packages/types/states/verification";
import { formatMinSec } from "../../../packages/libs/time";
import type { AtmosphereTexts } from "../../../packages/types/atmosphere";
import { loggerStub } from "../../helpers/loggerMock";
import { settleTestBatch } from "../../helpers/common";

const TELEGRAM_API: { readonly kind: string } = { kind: "worker-api" };
let releaseSend: (messageId: number | undefined) => void = (): void => {};
const sendMessage = mock((_params: unknown): Promise<number | undefined> =>
  new Promise<number | undefined>((resolve: (value: number | undefined) => void): void => {
    releaseSend = resolve;
  })
);
const deleteMessage = mock(async (_chatId: number, _messageId: number, _api: unknown): Promise<boolean> => true);
mock.module("../../../packages/infra/telegram", () => ({
  sendMessage,
  deleteMessage,
  telegramApi: TELEGRAM_API,
}));
mock.module("../../../packages/infra/logger", () => ({ logger: loggerStub() }));

const { cancelReminderDelivery, sendReplyReminder, sendVerificationReminder, clearReminderDeliveries } =
  await import("../../../packages/workers/antiRaid/verificationReminders");
const { workerAtmosphere } =
  await import("../../../packages/workers/antiRaid/atmosphere");
const { reminderDeliveries, verificationEntries } =
  await import("../../../packages/cache/workers/antiRaid/verification");
const { antiRaidInFlightTasks } = await import("../../../packages/cache/workers/antiRaid/tasks");

const CHAT_ID: number = -1001;
const USER_ID: number = 42;
const KEY: string = `${CHAT_ID}:${USER_ID}`;

let nextTokenId: number = 0;

function pendingState(
  isBot: boolean = false,
  overrides: Partial<PendingState> = {}
): PendingState {
  nextTokenId += 1;
  return {
    kind: "pending",
    tokenId: nextTokenId,
    label: "待验证成员",
    isBot,
    announcementMessageId: undefined,
    trackedMessageTimes: [],
    invitedBy: undefined,
    reminderMessageId: undefined,
    replyReminderMessageId: undefined,
    welcomeAnchorMessageId: undefined,
    joinedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

async function settleAntiRaidTasks(): Promise<void> {
  while (antiRaidInFlightTasks.size > 0) await settleTestBatch([...antiRaidInFlightTasks]);
}

beforeEach(() => {
  nextTokenId = 0;
  sendMessage.mockClear();
  deleteMessage.mockClear();
  verificationEntries.clear();
  clearReminderDeliveries();
});

afterEach(() => {
  verificationEntries.clear();
  clearReminderDeliveries();
});

test("提醒发送期间成员状态已被替换：迟到落地的提醒自删，不派发 reminderLanded", async () => {
  const state: PendingState = pendingState();
  verificationEntries.set(KEY, { state } as never);
  const dispatchVerification = mock((..._args: unknown[]): void => {});
  sendVerificationReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证成员",
    isBot: false,
    expectedTokenId: state.tokenId,
    dispatchVerification,
  });
  expect(sendMessage).toHaveBeenCalledTimes(1);

  verificationEntries.set(KEY, { state: { kind: "passed", tokenId: 999 } } as never);
  cancelReminderDelivery(KEY);
  releaseSend(555);
  await settleAntiRaidTasks();

  expect(deleteMessage).toHaveBeenCalledWith(CHAT_ID, 555, TELEGRAM_API);
  expect(dispatchVerification).not.toHaveBeenCalled();
});

test("状态未变时落地的提醒交回状态机登记，不删除", async () => {
  const state: PendingState = pendingState();
  verificationEntries.set(KEY, { state } as never);
  const dispatchVerification = mock((..._args: unknown[]): void => {});
  sendVerificationReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证成员",
    isBot: false,
    expectedTokenId: state.tokenId,
    dispatchVerification,
  });

  releaseSend(556);
  await settleAntiRaidTasks();

  expect(deleteMessage).not.toHaveBeenCalled();
  expect(reminderDeliveries.has(KEY)).toBeFalse();
  expect(dispatchVerification).toHaveBeenCalledWith(CHAT_ID, USER_ID, expect.objectContaining({
    type: "reminderLanded",
    reminderKind: "original",
    messageId: 556,
  }));
});

test("回复式提醒：isBot 为 true 时改用机器人提醒文案与单颗通过按钮，并回复到 targetMessageId", async () => {
  const state: PendingState = pendingState(true);
  verificationEntries.set(KEY, { state } as never);
  const dispatchVerification = mock((..._args: unknown[]): void => {});
  const atmosphere: AtmosphereTexts = workerAtmosphere();
  sendReplyReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证机器人",
    isBot: true,
    targetMessageId: 777,
    expectedTokenId: state.tokenId,
    dispatchVerification,
  });

  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendMessage).toHaveBeenCalledWith({
    chatId: CHAT_ID,
    text: atmosphere.NOTICE_TEXTS.verificationBotReminder(
      "待验证机器人",
      formatMinSec(VERIFICATION_TIMEOUT_MS),
      atmosphere.VERIFICATION_APPROVE_BUTTON_TEXT
    ),
    replyToMessageId: 777,
    keyboard: {
      inline_keyboard: [[{
        text: atmosphere.VERIFICATION_APPROVE_BUTTON_TEXT,
        callback_data: `${VERIFY_APPROVE_CALLBACK_PREFIX}${USER_ID}`,
      }]],
    },
  });
  releaseSend(557);
  await settleAntiRaidTasks();
});

test("回复式提醒：isBot 为 false 时渲染真人回复式提醒、作答选项行与「通过」行，并沿用条目上的算术题", async () => {
  const challenge: VerificationChallenge = { question: "9 - 4", answer: 5, options: [6, 5, 3] };
  const state: PendingState = pendingState(false);
  verificationEntries.set(KEY, { state, challenge } as never);
  const dispatchVerification = mock((..._args: unknown[]): void => {});
  const atmosphere: AtmosphereTexts = workerAtmosphere();
  sendReplyReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证成员",
    isBot: false,
    targetMessageId: 778,
    expectedTokenId: state.tokenId,
    dispatchVerification,
  });

  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendMessage).toHaveBeenCalledWith({
    chatId: CHAT_ID,
    text: atmosphere.NOTICE_TEXTS.verificationReplyReminder(
      "待验证成员",
      formatMinSec(VERIFICATION_TIMEOUT_MS),
      challenge.question
    ),
    replyToMessageId: 778,
    keyboard: {
      inline_keyboard: [
        challenge.options.map((option: number) => ({
          text: String(option),
          callback_data: `${VERIFY_SELF_CALLBACK_PREFIX}${USER_ID}${VERIFY_ANSWER_SEPARATOR}${option}`,
        })),
        [{
          text: atmosphere.VERIFICATION_APPROVE_BUTTON_TEXT,
          callback_data: `${VERIFY_APPROVE_CALLBACK_PREFIX}${USER_ID}`,
        }],
      ],
    },
  });
  releaseSend(558);
  await settleAntiRaidTasks();
});

test("真人原始提醒首次登记时生成算术题并挂到条目上，机器人提醒不生成", async () => {
  const humanState: PendingState = pendingState(false);
  const entry: { state: PendingState; challenge?: VerificationChallenge } = { state: humanState };
  verificationEntries.set(KEY, entry as never);
  const dispatchVerification = mock((..._args: unknown[]): void => {});
  sendVerificationReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证成员",
    isBot: false,
    expectedTokenId: humanState.tokenId,
    dispatchVerification,
  });
  const challenge: VerificationChallenge | undefined = entry.challenge;
  if (challenge === undefined) throw new Error("challenge was not cached on the entry");
  expect(challenge.options).toContain(challenge.answer);
  releaseSend(559);
  await settleAntiRaidTasks();

  const botState: PendingState = pendingState(true);
  const botEntry: { state: PendingState; challenge?: VerificationChallenge } = { state: botState };
  verificationEntries.set(KEY, botEntry as never);
  sendVerificationReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证机器人",
    isBot: true,
    expectedTokenId: botState.tokenId,
    dispatchVerification,
  });
  expect(botEntry.challenge).toBeUndefined();
  releaseSend(560);
  await settleAntiRaidTasks();
});

test("expectedTokenId 已换代、原始提醒已被发言取代或同形态提醒已落地时放弃发送且不取消现有 owner", async () => {
  const dispatchVerification = mock((..._args: unknown[]): void => {});

  const oldState: PendingState = pendingState(false);
  const newState: PendingState = pendingState(false);
  verificationEntries.set(KEY, { state: newState } as never);
  sendVerificationReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "旧状态",
    isBot: false,
    expectedTokenId: oldState.tokenId,
    dispatchVerification,
  });
  sendReplyReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "旧状态",
    isBot: false,
    targetMessageId: 800,
    expectedTokenId: oldState.tokenId,
    dispatchVerification,
  });
  expect(sendMessage).not.toHaveBeenCalled();

  const supersededState: PendingState = pendingState(false, { welcomeAnchorMessageId: 801 });
  verificationEntries.set(KEY, { state: supersededState } as never);
  sendReplyReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证成员",
    isBot: false,
    targetMessageId: 801,
    expectedTokenId: supersededState.tokenId,
    dispatchVerification,
  });
  expect(sendMessage).toHaveBeenCalledTimes(1);
  const activeReplyOwner = reminderDeliveries.get(KEY);
  sendVerificationReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证成员",
    isBot: false,
    expectedTokenId: supersededState.tokenId,
    dispatchVerification,
  });
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(reminderDeliveries.get(KEY)).toBe(activeReplyOwner);
  releaseSend(561);
  await settleAntiRaidTasks();

  const landedOriginal: PendingState = pendingState(false, { reminderMessageId: 901 });
  verificationEntries.set(KEY, { state: landedOriginal } as never);
  sendVerificationReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证成员",
    isBot: false,
    expectedTokenId: landedOriginal.tokenId,
    dispatchVerification,
  });
  expect(sendMessage).toHaveBeenCalledTimes(1);

  const landedReply: PendingState = pendingState(false, { replyReminderMessageId: 902 });
  verificationEntries.set(KEY, { state: landedReply } as never);
  sendReplyReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证成员",
    isBot: false,
    targetMessageId: 802,
    expectedTokenId: landedReply.tokenId,
    dispatchVerification,
  });
  expect(sendMessage).toHaveBeenCalledTimes(1);
});

test("发送在途期间同 tokenId 的 pending 经 verifyTimeout 续期后，失败重试读取实时 expiresAt 而非旧快照", async () => {
  const initialState: PendingState = pendingState(false, {
    expiresAt: Date.now() - 1_000,
  });
  const entry: { state: PendingState; challenge?: VerificationChallenge } = { state: initialState };
  verificationEntries.set(KEY, entry as never);
  const dispatchVerification = mock((..._args: unknown[]): void => {});
  sendVerificationReminder({
    chatId: CHAT_ID,
    userId: USER_ID,
    label: "待验证成员",
    isBot: false,
    expectedTokenId: initialState.tokenId,
    dispatchVerification,
  });
  expect(sendMessage).toHaveBeenCalledTimes(1);

  // 同 tokenId CoW 续期：旧 initialState.expiresAt 仍已过期，实时 entry.state.expiresAt 已延长。
  entry.state = {
    ...initialState,
    expiresAt: Date.now() + VERIFICATION_TIMEOUT_MS,
  };
  releaseSend(undefined);
  await settleAntiRaidTasks();

  const activeDelivery = reminderDeliveries.get(KEY);
  expect(activeDelivery).toBeDefined();
  expect(activeDelivery?.timer).toBeDefined();
  expect(activeDelivery?.attempts).toBe(1);
});
