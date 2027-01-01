import { installTemporaryMessageWorkerMock } from "../../helpers/temporaryMessageWorkerMock";
installTemporaryMessageWorkerMock();
import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { aiRecordMessageFixture } from "../../helpers/aiMemoryFixtures";
import { ATMOSPHERE_TEXTS } from "../../../packages/consts/atmosphere";
import { SELF_SPEAKER_NAME } from "../../../packages/consts/aiChat/prompts/transcript";
import { COMMAND_MESSAGE_AUTO_DELETE_MS } from "../../../packages/consts/commands";
import { logger } from "../../../packages/infra/logger";

/**
 * 限频/溢出提示的投递路径（replyState.ts 的 notifyRateLimited）：按群冷却，
 * 发送成功后与普通 AI 回复一样写入滚动记忆。
 */

let nextSentMessageId: number | undefined = 501;
async function sendMessageStub(_message: { chatId: number; text: string }): Promise<number | undefined> {
  return nextSentMessageId;
}
const sendMessage = mock(sendMessageStub);
const recordChatMessage = mock((..._args: unknown[]): void => {});
const deleteMessageAfter = mock((_params: { chatId: number; messageId: number; delayMs: number }): void => {});

mock.module("../../../packages/infra/telegram", () => ({ sendMessage, deleteMessageAfter }));
mock.module("../../../packages/workers/aiChat/rollingMemory", () => ({ recordChatMessage }));

const { notifyRateLimited } = await import("../../../packages/workers/aiChat/replyState");
const { atmosphereState, botInfoState } = await import("../../../packages/cache/workers/aiChat/identity");
const {
  cachedReplyGeneration,
  invalidateChatReplyCache,
  rateLimitNoticeTimes,
  replyAbortControllers,
  replyGenerations,
  resetAiChatReplyCache,
} = await import("../../../packages/cache/workers/aiChat/replies");
const { RATE_LIMIT_NOTICE_COOLDOWN_MS } = await import("../../../packages/consts/aiChat/rateLimit");
const { RATE_LIMIT_NOTICE_TEXT } = await import("../../../packages/consts/atmosphere/teasing/aiChat_rateLimit");

const CHAT_ID: number = -1001;
const NOW: number = 1_700_000_000_000;

beforeEach(() => {
  atmosphereState.current = null;
  resetAiChatReplyCache();
  botInfoState.current = { id: 99, first_name: "Ninja", username: "ninja_bot" };
  nextSentMessageId = 501;
  sendMessage.mockReset();
  sendMessage.mockImplementation(sendMessageStub);
  recordChatMessage.mockReset();
  deleteMessageAfter.mockClear();
});

afterAll(() => {
  resetAiChatReplyCache();
  botInfoState.current = null;
  atmosphereState.current = null;
});

describe("AI 限频提示", () => {
  test("普通风格的提示发送和自录使用同一份正文", async () => {
    atmosphereState.current = "plain";
    notifyRateLimited({ chatId: CHAT_ID, now: NOW, messageThreadId: undefined });
    await Bun.sleep(0);
    const text: string = ATMOSPHERE_TEXTS.plain.RATE_LIMIT_NOTICE_TEXT;
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text }));
    expect(recordChatMessage).toHaveBeenCalledWith(expect.objectContaining({ text }));
  });
  test("首次触发发送提示并写入滚动记忆", async () => {
    notifyRateLimited({ chatId: CHAT_ID, now: NOW, messageThreadId: undefined });
    await Bun.sleep(0);

    expect(sendMessage).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      text: RATE_LIMIT_NOTICE_TEXT,
      signal: expect.any(AbortSignal),
      onSent: expect.any(Function),
    });
    expect(deleteMessageAfter).toHaveBeenCalledWith(expect.objectContaining({
      chatId: CHAT_ID,
      messageId: nextSentMessageId,
      delayMs: COMMAND_MESSAGE_AUTO_DELETE_MS,
    }));
    expect(recordChatMessage).toHaveBeenCalledWith(aiRecordMessageFixture({
      chatId: CHAT_ID,
      senderId: 99,
      firstName: SELF_SPEAKER_NAME,
      lastName: "",
      username: undefined,
      messageId: 501,
      text: RATE_LIMIT_NOTICE_TEXT,
    }));
    expect(rateLimitNoticeTimes.get(CHAT_ID)).toBe(NOW);
  });

  test("冷却窗口内被抑制的提示不分配回复代际或取消控制器", () => {
    rateLimitNoticeTimes.set(CHAT_ID, NOW);

    notifyRateLimited({ chatId: CHAT_ID, now: NOW + 1, messageThreadId: undefined });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(replyGenerations.has(CHAT_ID)).toBeFalse();
    expect(replyAbortControllers.size).toBe(0);
  });

  test("冷却窗口内不重复刷屏，窗口一满才允许再提示", async () => {
    notifyRateLimited({ chatId: CHAT_ID, now: NOW, messageThreadId: undefined });
    notifyRateLimited({ chatId: CHAT_ID, now: NOW + RATE_LIMIT_NOTICE_COOLDOWN_MS - 1, messageThreadId: undefined });
    await Bun.sleep(0);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(rateLimitNoticeTimes.get(CHAT_ID)).toBe(NOW);

    notifyRateLimited({ chatId: CHAT_ID, now: NOW + RATE_LIMIT_NOTICE_COOLDOWN_MS, messageThreadId: undefined });
    await Bun.sleep(0);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(rateLimitNoticeTimes.get(CHAT_ID)).toBe(NOW + RATE_LIMIT_NOTICE_COOLDOWN_MS);
  });

  test("墙钟回拨到上次提示时刻之前时不抑制新提示", async () => {
    notifyRateLimited({ chatId: CHAT_ID, now: NOW, messageThreadId: undefined });
    notifyRateLimited({ chatId: CHAT_ID, now: NOW - 1, messageThreadId: undefined });
    await Bun.sleep(0);

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(rateLimitNoticeTimes.get(CHAT_ID)).toBe(NOW - 1);
  });

  test("提示没发出去时不写记忆，但冷却照常记账", async () => {
    nextSentMessageId = undefined;

    notifyRateLimited({ chatId: CHAT_ID, now: NOW, messageThreadId: undefined });
    await Bun.sleep(0);

    expect(recordChatMessage).not.toHaveBeenCalled();
    expect(rateLimitNoticeTimes.get(CHAT_ID)).toBe(NOW);
  });

  test("发送在途期间群被清空时不再写进新一代记忆", async () => {
    const generation: number = cachedReplyGeneration(CHAT_ID);
    sendMessage.mockImplementationOnce(async (): Promise<number> => {
      invalidateChatReplyCache(CHAT_ID);
      return 502;
    });

    notifyRateLimited({ chatId: CHAT_ID, now: NOW, generation, messageThreadId: undefined });
    await Bun.sleep(0);

    expect(recordChatMessage).not.toHaveBeenCalled();
  });

  test("身份尚未初始化时不写滚动记忆", async () => {
    botInfoState.current = null;

    notifyRateLimited({ chatId: CHAT_ID, now: NOW, messageThreadId: undefined });
    await Bun.sleep(0);

    expect(recordChatMessage).not.toHaveBeenCalled();
  });

  test("发送或自录阶段抛错时记录 logger.error，不静默吞掉异常", async () => {
    const errorLog = spyOn(logger, "error").mockImplementation((): void => {});
    try {
      const failure: Error = new Error("recordChatMessage exploded");
      recordChatMessage.mockImplementationOnce((): void => {
        throw failure;
      });

      notifyRateLimited({ chatId: CHAT_ID, now: NOW, messageThreadId: undefined });
      await Bun.sleep(0);

      expect(errorLog).toHaveBeenCalledWith(
        "Failed to send or record rate-limit notice:",
        { chatId: CHAT_ID },
        failure
      );
    } finally {
      errorLog.mockRestore();
    }
  });
});
