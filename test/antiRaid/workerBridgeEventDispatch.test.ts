/**
 * Anti-Raid Worker 事件在主线程的分派：黑名单移除回执、广告确证与 ad=true 判定
 * 都经 handleAntiRaidWorkerEvent 交给各自的下游 owner，且不回投 Worker。
 */

import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import { logger } from "../../packages/infra/logger";
import {
  acquireMemberBanIntent,
  resetMemberModerationCoordinator,
  shouldSuppressPureKick,
} from "../../packages/infra/telegram/memberModerationCoordinator";
import type { AdDetectedEvent, AdVerdictTrueEvent } from "../../packages/types/antiRaid/adDetect";
import type { BlockedMembersRemovedEvent, LockdownEvent } from "../../packages/types/antiRaid/events";

const settleBlockedRemoval = mock((_event: BlockedMembersRemovedEvent): void => {});
const recordBlocklistParticipantReadability = mock((_event: BlockedMembersRemovedEvent): void => {});
const handleAdDetected = mock((_event: AdDetectedEvent): void => {});
const handleAdVerdictTrue = mock((_event: AdVerdictTrueEvent): void => {});

const realSweep = await import("../../packages/infra/blocklist/sweep");
const realParticipantInvalid = await import("../../packages/infra/blocklist/participantInvalid");
const realAdDetect = await import("../../packages/antiRaid/adDetect");
const realChatStateStorage = await import("../../packages/infra/chatStateStorage");
const getOrCreateChatState = mock(
  (chatId: number) => realChatStateStorage.getOrCreateChatState(chatId)
);
mock.module("../../packages/infra/blocklist/sweep", () => ({ ...realSweep, settleBlockedRemoval }));
mock.module("../../packages/infra/blocklist/participantInvalid", () => ({
  ...realParticipantInvalid,
  recordBlocklistParticipantReadability,
}));
mock.module("../../packages/antiRaid/adDetect", () => ({
  ...realAdDetect,
  handleAdDetected,
  handleAdVerdictTrue,
}));
mock.module("../../packages/infra/chatStateStorage", () => ({
  ...realChatStateStorage,
  getOrCreateChatState,
}));

const { handleAntiRaidWorkerEvent } = await import("../../packages/antiRaid/workerBridge/events");

const posted: unknown[] = [];
function postToWorker(message: unknown): void {
  posted.push(message);
}

beforeEach(() => {
  resetMemberModerationCoordinator();
  posted.length = 0;
  for (const mocked of [handleAdDetected, handleAdVerdictTrue]) mocked.mockClear();
  settleBlockedRemoval.mockReset();
  recordBlocklistParticipantReadability.mockReset();
  getOrCreateChatState.mockReset();
  getOrCreateChatState.mockImplementation(
    (chatId: number) => realChatStateStorage.getOrCreateChatState(chatId)
  );
});

test("黑名单移除回执先结算 outbox，释放对应 removalId 封禁意图租约，再记录销号可读性", () => {
  const order: string[] = [];
  settleBlockedRemoval.mockImplementationOnce((): void => { order.push("settle"); });
  recordBlocklistParticipantReadability.mockImplementationOnce((): void => { order.push("readability"); });
  acquireMemberBanIntent({ chatId: -1001, userId: 42, removalId: 3 });
  expect(shouldSuppressPureKick(-1001, 42)).toBeTrue();
  const event = { type: "blockedMembersRemoved", chatId: -1001, removalId: 3, complete: true } as unknown as BlockedMembersRemovedEvent;

  handleAntiRaidWorkerEvent(event, postToWorker);

  expect(settleBlockedRemoval).toHaveBeenCalledWith(event);
  expect(recordBlocklistParticipantReadability).toHaveBeenCalledWith(event);
  expect(shouldSuppressPureKick(-1001, 42)).toBeFalse();
  expect(order).toEqual(["settle", "readability"]);
  expect(posted).toEqual([]);

  // complete=false 或 permissionDenied=true 回执同样释放对应 removalId 租约，不无限挂起。
  acquireMemberBanIntent({ chatId: -1001, userId: 43, removalId: 4 });
  acquireMemberBanIntent({ chatId: -1001, userId: 44, removalId: 5 });
  handleAntiRaidWorkerEvent(
    { type: "blockedMembersRemoved", chatId: -1001, removalId: 4, complete: false } as unknown as BlockedMembersRemovedEvent,
    postToWorker
  );
  handleAntiRaidWorkerEvent(
    { type: "blockedMembersRemoved", chatId: -1001, removalId: 5, complete: false, permissionDenied: true } as unknown as BlockedMembersRemovedEvent,
    postToWorker
  );
  expect(shouldSuppressPureKick(-1001, 43)).toBeFalse();
  expect(shouldSuppressPureKick(-1001, 44)).toBeFalse();
});

test("广告确证交给 handleAdDetected，ad=true 判定交给 handleAdVerdictTrue", () => {
  const detected = { type: "adDetected", chatId: -1001, senderId: 7 } as unknown as AdDetectedEvent;
  const verdict = { type: "adVerdictTrue", chatId: -1001, senderId: 7 } as unknown as AdVerdictTrueEvent;

  handleAntiRaidWorkerEvent(detected, postToWorker);
  handleAntiRaidWorkerEvent(verdict, postToWorker);

  expect(handleAdDetected.mock.calls).toEqual([[detected]]);
  expect(handleAdVerdictTrue.mock.calls).toEqual([[verdict]]);
  expect(settleBlockedRemoval).not.toHaveBeenCalled();
  expect(posted).toEqual([]);
});

test("lockdown 分支写入主线程状态抛容量异常时捕获并回发 lockdownPersistFailed，不逃逸事件循环", () => {
  const loggerError = spyOn(logger, "error").mockImplementation((): void => {});
  getOrCreateChatState.mockImplementationOnce((): never => {
    throw new RangeError("Chat state capacity exceeded.");
  });
  const event: LockdownEvent = {
    type: "lockdown",
    chatId: -1001,
    phase: "applying",
    intentId: 7,
    originalPermissions: { can_invite_users: true },
    announced: false,
    expiresAt: Date.now() + 60_000,
  };
  try {
    expect((): void => {
      handleAntiRaidWorkerEvent(event, postToWorker);
    }).not.toThrow();
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([{
      type: "lockdownPersistFailed",
      chatId: -1001,
      phase: "applying",
      intentId: 7,
    }]);
  } finally {
    loggerError.mockRestore();
  }
});

test("lockdown 异常恢复路径回发 lockdownPersistFailed 抛错时独立捕获并记录，不逃逸事件循环", () => {
  const loggerError = spyOn(logger, "error").mockImplementation((): void => {});
  getOrCreateChatState.mockImplementationOnce((): never => {
    throw new RangeError("Chat state capacity exceeded.");
  });
  const postError: Error = new Error("Anti-Raid Worker is not running.");
  const throwingPost = (): never => {
    throw postError;
  };
  const event: LockdownEvent = {
    type: "lockdown",
    chatId: -1001,
    phase: "applying",
    intentId: 9,
    originalPermissions: { can_invite_users: true },
    announced: false,
    expiresAt: Date.now() + 60_000,
  };
  try {
    expect((): void => {
      handleAntiRaidWorkerEvent(event, throwingPost);
    }).not.toThrow();
    expect(loggerError).toHaveBeenCalledTimes(2);
    expect(loggerError).toHaveBeenLastCalledWith(
      "Failed to notify Anti-Raid Worker of abandoned lockdown intent:",
      { chatId: -1001, phase: "applying", intentId: 9 },
      postError
    );
  } finally {
    loggerError.mockRestore();
  }
});
