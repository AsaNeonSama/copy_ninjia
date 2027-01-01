import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  aiRecordMediaMessageFixture,
  aiRecordMessageFixture,
} from "../helpers/aiMemoryFixtures";
import {
  AI_TELEGRAM_MESSAGE_ACTIVE_HIGH_WATER,
  AI_TELEGRAM_MESSAGE_RETRY_HIGH_WATER,
} from "../../packages/consts/aiChat/provider";
import type { AiChatWorkerMessage } from "../../packages/types/aiChat/protocol";
import type { TelegramRetryLane } from "../../packages/types/telegramOutbound";
import { telegramOutboundGateState } from "../../packages/cache/main/telegram";
import { chatQaEntries, chatQaTriggerJson } from "../../packages/cache/main/qa";

const workerPosts: AiChatWorkerMessage[] = [];
const messageLane: TelegramRetryLane = telegramOutboundGateState.lanes.message;
const postAiChatOrThrow = mock((message: AiChatWorkerMessage): void => {
  workerPosts.push(message);
});

mock.module("../../packages/aiChat/workerBridge", () => ({ postAiChatOrThrow }));

const {
  generateAndSendReply,
  recordChatMedia,
  recordChatMessage,
} = await import("../../packages/aiChat/messageIngress");
const {
  aiMemoryRevisionCounters,
  immediateFirstWriteAiMemoryChats,
  latestAiMemories,
  pendingAiMemoryForgets,
  postPurgeAiMemoryPersistRevisions,
  purgedAiMemoryChats,
} = await import("../../packages/cache/main/aiChat");

beforeEach((): void => {
  workerPosts.length = 0;
  messageLane.activeCount = 0;
  messageLane.pendingCount = 0;
  telegramOutboundGateState.activeCount = 0;
  telegramOutboundGateState.retryPendingCount = 0;
  telegramOutboundGateState.lanes.inline.activeCount = 0;
  telegramOutboundGateState.lanes.inline.pendingCount = 0;
  postAiChatOrThrow.mockReset();
  postAiChatOrThrow.mockImplementation((message: AiChatWorkerMessage): void => {
    workerPosts.push(message);
  });
  aiMemoryRevisionCounters.clear();
  immediateFirstWriteAiMemoryChats.clear();
  latestAiMemories.clear();
  pendingAiMemoryForgets.clear();
  postPurgeAiMemoryPersistRevisions.clear();
  purgedAiMemoryChats.clear();
});

describe("AI 主线程消息入口", () => {
  test("其他发送类别高压不会压制 message 回复准入", (): void => {
    telegramOutboundGateState.lanes.inline.activeCount = AI_TELEGRAM_MESSAGE_ACTIVE_HIGH_WATER;
    telegramOutboundGateState.lanes.inline.pendingCount = AI_TELEGRAM_MESSAGE_RETRY_HIGH_WATER;
    telegramOutboundGateState.activeCount = AI_TELEGRAM_MESSAGE_ACTIVE_HIGH_WATER;
    telegramOutboundGateState.retryPendingCount = AI_TELEGRAM_MESSAGE_RETRY_HIGH_WATER;
    const message: ReturnType<typeof aiRecordMediaMessageFixture> =
      aiRecordMediaMessageFixture({ replyTelegramBackpressured: false });

    recordChatMedia(message);

    expect(message.replyTelegramBackpressured).toBeFalse();
    expect(workerPosts).toEqual([message]);
  });
  test("文字与媒体记录都会清除 purge 标记并保持最终载荷对象", () => {
    purgedAiMemoryChats.add(-1001);
    const textMessage = aiRecordMessageFixture({ chatId: -1001 });
    recordChatMessage(textMessage);
    expect(purgedAiMemoryChats.has(-1001)).toBeFalse();
    expect(workerPosts[0]).toBe(textMessage);

    purgedAiMemoryChats.add(-1001);
    const mediaMessage = aiRecordMediaMessageFixture({ chatId: -1001 });
    recordChatMedia(mediaMessage);
    expect(purgedAiMemoryChats.has(-1001)).toBeFalse();
    expect(workerPosts[1]).toBe(mediaMessage);
  });

  test("purge 后首份新记忆武装即时持久化，投递失败时回滚新闩锁", () => {
    aiMemoryRevisionCounters.set(-1001, 7);
    const message = aiRecordMessageFixture({ chatId: -1001 });
    postAiChatOrThrow.mockImplementationOnce((): never => {
      throw new Error("AI Worker is unavailable");
    });

    expect(() => recordChatMessage(message)).toThrow("AI Worker is unavailable");
    expect(message.persistImmediately).toBeTrue();
    expect(postPurgeAiMemoryPersistRevisions.has(-1001)).toBeFalse();
  });

  test("已有待确认即时快照时，后续记录继续携带即时持久化要求", () => {
    postPurgeAiMemoryPersistRevisions.set(-1001, null);
    const message = aiRecordMediaMessageFixture({ chatId: -1001 });

    recordChatMedia(message);

    expect(message.persistImmediately).toBeTrue();
    expect(workerPosts).toEqual([message]);
  });

  test("水位线已释放但仍保留受管群首写责任时，首条记录照常武装即时持久化且投递失败保留重试责任", () => {
    immediateFirstWriteAiMemoryChats.add(-1001);
    pendingAiMemoryForgets.add(-1001);
    const failedMessage = aiRecordMessageFixture({ chatId: -1001, messageId: 1 });
    postAiChatOrThrow.mockImplementationOnce((): never => {
      throw new Error("AI Worker is unavailable");
    });

    expect(() => recordChatMessage(failedMessage)).toThrow("AI Worker is unavailable");
    expect(failedMessage.persistImmediately).toBeTrue();
    expect(postPurgeAiMemoryPersistRevisions.has(-1001)).toBeFalse();
    expect(immediateFirstWriteAiMemoryChats.has(-1001)).toBeTrue();
    expect(pendingAiMemoryForgets.has(-1001)).toBeTrue();

    const retryMessage = aiRecordMessageFixture({ chatId: -1001, messageId: 2 });
    recordChatMessage(retryMessage);
    expect(retryMessage.persistImmediately).toBeTrue();
    expect(postPurgeAiMemoryPersistRevisions.get(-1001)).toBeNull();
    expect(immediateFirstWriteAiMemoryChats.has(-1001)).toBeFalse();
    expect(pendingAiMemoryForgets.has(-1001)).toBeFalse();
  });

  test("触发载荷冻结发送背压快照，并显式写出所有缺省字段", () => {
    messageLane.activeCount = AI_TELEGRAM_MESSAGE_ACTIVE_HIGH_WATER;
    generateAndSendReply({
      chatId: -1001,
      triggerSenderId: 7,
      replyToMessageId: 17,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      imageGenerationReference: undefined,
    });

    messageLane.activeCount = 0;
    messageLane.pendingCount = AI_TELEGRAM_MESSAGE_RETRY_HIGH_WATER;
    generateAndSendReply({
      chatId: -1002,
      triggerSenderId: 8,
      replyToMessageId: 18,
      messageThreadId: undefined,
      imageGenerationRequested: true,
      imageGenerationReference: undefined,
      isRandomTrigger: true,
    });

    messageLane.pendingCount = 0;
    generateAndSendReply({
      chatId: -1003,
      triggerSenderId: 9,
      replyToMessageId: 19,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      imageGenerationReference: undefined,
    });

    expect(workerPosts).toEqual([
      {
        type: "trigger",
        chatId: -1001,
        triggerSenderId: 7,
        replyToMessageId: 17,
        messageThreadId: undefined,
        isRandomTrigger: false,
        telegramBackpressured: true,
        imageGenerationRequested: false,
        imageGenerationReference: undefined,
        chatQaJson: undefined,
        chatQaCount: 0,
      },
      {
        type: "trigger",
        chatId: -1002,
        triggerSenderId: 8,
        replyToMessageId: 18,
        messageThreadId: undefined,
        isRandomTrigger: true,
        telegramBackpressured: true,
        imageGenerationRequested: true,
        imageGenerationReference: undefined,
        chatQaJson: undefined,
        chatQaCount: 0,
      },
      {
        type: "trigger",
        chatId: -1003,
        triggerSenderId: 9,
        replyToMessageId: 19,
        messageThreadId: undefined,
        isRandomTrigger: false,
        telegramBackpressured: false,
        imageGenerationRequested: false,
        imageGenerationReference: undefined,
        chatQaJson: undefined,
        chatQaCount: 0,
      },
    ]);
  });

  test("本群登记了问答时触发载荷带上热表清单的 JSON 文本与条数，同群重复触发复用同一段文本", () => {
    const entries: Map<string, string> = new Map<string, string>([["几点集合", "早上九点"], ["带什么", "身份证"]]);
    chatQaEntries.set(-1001, entries);
    try {
      generateAndSendReply({
        chatId: -1001,
        triggerSenderId: 7,
        replyToMessageId: 16,
        messageThreadId: undefined,
        imageGenerationRequested: false,
        imageGenerationReference: undefined,
      });
      expect(chatQaTriggerJson.get(-1001)).toBe(JSON.stringify([...entries]));
      // 绕过 infra/qaStore.ts 直接改热表不会失效缓存：第二次触发仍带缓存里的文本，
      // 证明同群重复触发不重新序列化；失效由 qaStore 负责（见 test/infra/qaStore.test.ts）。
      entries.set("不该出现", "未经 qaStore 的改动");
      generateAndSendReply({
        chatId: -1001,
        triggerSenderId: 7,
        replyToMessageId: 17,
        messageThreadId: undefined,
        imageGenerationRequested: false,
        imageGenerationReference: undefined,
      });
      generateAndSendReply({
        chatId: -1002,
        triggerSenderId: 8,
        replyToMessageId: 18,
        messageThreadId: undefined,
        imageGenerationRequested: false,
        imageGenerationReference: undefined,
      });
    } finally {
      chatQaEntries.delete(-1001);
      chatQaTriggerJson.clear();
    }

    const expectedJson: string = JSON.stringify([["几点集合", "早上九点"], ["带什么", "身份证"]]);
    expect(workerPosts.map((message: AiChatWorkerMessage) =>
      message.type === "trigger" ? [message.chatQaJson, message.chatQaCount] : null))
      .toEqual([[expectedJson, 2], [expectedJson, 3], [undefined, 0]]);
  });

  test("要发起回复轮的媒体在投递时刻写入与文字触发同源的发送面高压快照", () => {
    const snapshots: (boolean | undefined)[] = [];
    for (const [active, retryPending] of [
      [AI_TELEGRAM_MESSAGE_ACTIVE_HIGH_WATER, 0],
      [0, AI_TELEGRAM_MESSAGE_RETRY_HIGH_WATER],
      [AI_TELEGRAM_MESSAGE_ACTIVE_HIGH_WATER - 1, AI_TELEGRAM_MESSAGE_RETRY_HIGH_WATER - 1],
    ] as const) {
      messageLane.activeCount = active;
      messageLane.pendingCount = retryPending;
      const message = aiRecordMediaMessageFixture({ replyTelegramBackpressured: false });
      recordChatMedia(message);
      expect(workerPosts.at(-1)).toBe(message);
      snapshots.push(message.replyTelegramBackpressured);
    }

    expect(snapshots).toEqual([true, true, false]);
  });

  test("不发起回复的媒体不读取发送面，快照保持 undefined", () => {
    messageLane.activeCount = AI_TELEGRAM_MESSAGE_ACTIVE_HIGH_WATER;
    const message = aiRecordMediaMessageFixture({ replyTelegramBackpressured: undefined });

    recordChatMedia(message);

    expect(workerPosts).toEqual([message]);
    expect(message.replyTelegramBackpressured).toBeUndefined();
  });

  test("本群登记了问答时，发起回复的媒体同步携带与复用群问答 JSON，不发起回复的媒体保持缺省", () => {
    const entries: Map<string, string> = new Map<string, string>([
      ["几点集合", "早上九点"],
      ["带什么", "身份证"],
    ]);
    chatQaEntries.set(-1001, entries);
    try {
      const replying = aiRecordMediaMessageFixture({ replyTelegramBackpressured: false });
      const silent = aiRecordMediaMessageFixture({ replyTelegramBackpressured: undefined });

      recordChatMedia(replying);
      recordChatMedia(silent);

      const expectedJson: string = JSON.stringify([...entries]);
      expect(chatQaTriggerJson.get(-1001)).toBe(expectedJson);
      expect(replying.chatQaJson).toBe(expectedJson);
      expect(replying.chatQaCount).toBe(2);
      expect(silent.chatQaJson).toBeUndefined();
      expect(silent.chatQaCount).toBe(0);
    } finally {
      chatQaEntries.delete(-1001);
      chatQaTriggerJson.clear();
    }
  });
});
