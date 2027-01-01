import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { waitUntil } from "../../helpers/waitUntil";
import { loggerStub } from "../../helpers/loggerMock";
import {
  aiRecordMessageFixture,
  aiReplyReferenceFixture,
  bufferedReplyReferenceFixture,
} from "../../helpers/aiMemoryFixtures";
import type {
  QueuedReplyTrigger,
  ReplyPromptSections,
  ReplyToolContext,
  ReplyToolOutcome,
  ReplyToolset,
} from "../../../packages/types/aiChat/replies";
import type { BufferedMessage } from "../../../packages/types/aiChat/memory";
import type { ImageGenerationReference } from "../../../packages/types/aiChat/protocol";
import { REPLY_DELIVERY_MAX_PER_CHAT } from "../../../packages/consts/aiChat/rateLimit";
import { reserveReplyDelivery } from "../../../packages/workers/aiChat/replyDelivery";
import { SELF_SPEAKER_NAME } from "../../../packages/consts/aiChat/prompts/transcript";

const heartbeatStop = mock(async (): Promise<void> => {});
const startChatActionHeartbeat = mock((_chatId: number) => ({
  set: (_phase: "idle" | "typing" | "upload_photo" | "choose_sticker"): number => 0,
  settle: async (): Promise<void> => {},
  stop: heartbeatStop,
}));
const executeOutcome = mock((..._args: unknown[]): ReplyToolOutcome => ({
  serialized: JSON.stringify({ success: true }),
  actionsUsed: 0,
  error: null,
}));
const settleActions = mock(async (): Promise<void> => {});
const afterModel = mock((): void => {});
let actionsUsed: number = 1;
let capturedContext: ReplyToolContext | null = null;
const createReplyToolset = mock(async (ctx: ReplyToolContext): Promise<ReplyToolset> => {
  capturedContext = ctx;
  return {
    functions: [],
    toolStatus: "",
    webSearch: true,
    searchWeb: null,
    replyActionInstruction: "",
    has: (): boolean => true,
    beforeModelRequest: (): void => {},
    afterModel,
    executeOutcome,
    actionsUsed: (): number => actionsUsed,
    settle: settleActions,
    actionsCompleted: (): number => actionsUsed,
    isActive: ctx.isActive,
  };
});
const generateReply = mock(async (..._args: unknown[]): Promise<string | null> => "最终正文");
const defaultPromptSections = (): ReplyPromptSections => ({
  referenceMemory: "参考记忆",
  currentConversation: "当前会话",
  currentConversationSettledOffsets: [],
  replyTask: "回复任务",
});
let builtPromptSections: ReplyPromptSections | null = defaultPromptSections();
const buildReplyPromptSections = mock((..._args: unknown[]): ReplyPromptSections | null => builtPromptSections);
const recordChatMessage = mock((..._args: unknown[]): BufferedMessage | null => null);
const pushBufferedMessage = mock((..._args: unknown[]): void => {});
const logError = mock((..._args: unknown[]): void => {});

mock.module("../../../packages/workers/aiChat/ai/chatActionHeartbeat", () => ({ startChatActionHeartbeat }));
mock.module("../../../packages/workers/aiChat/ai/tools/replyToolset/orchestrator", () => ({ createReplyToolset }));
mock.module("../../../packages/workers/aiChat/replyModel", () => ({ generateReply }));
mock.module("../../../packages/workers/aiChat/promptContext", () => ({ buildReplyPromptSections }));
mock.module("../../../packages/workers/aiChat/rollingMemory", () => ({ recordChatMessage, pushBufferedMessage }));
mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub({ error: logError }),
}));

const { startReplyRound } = await import("../../../packages/workers/aiChat/replyRound");
const { botInfoState, superAdminUserIdState } = await import("../../../packages/cache/workers/aiChat/identity");
const {
  activeReplyCounts,
  cachedReplyGeneration,
  isCachedReplyGenerationCurrent,
  longTriggerTimes,
  pendingReplyTriggers,
  rateLimitNoticeTimes,
  replyAbortControllers,
  replyGenerations,
  replyGenerationTasks,
  resetAiChatReplyCache,
} = await import("../../../packages/cache/workers/aiChat/replies");
const { invalidateChatReplyCache } = await import("../../../packages/cache/workers/aiChat/replies");
const { repliedBotImageBackfills } = await import("../../../packages/cache/workers/aiChat/botImages");
const { LinkedQueue } = await import("../../../packages/libs/linkedQueue");
const { TimestampDeque } = await import("../../../packages/libs/timestampDeque");
const {
  RATE_LIMIT_LONG_MAX_TRIGGERS,
  RATE_LIMIT_LONG_WINDOW_MS,
} = await import("../../../packages/consts/aiChat/rateLimit");
const { SEND_MESSAGE_TOOL } = await import("../../../packages/consts/tools");

async function runRound(overrides: Partial<Parameters<typeof startReplyRound>[0]> = {}): Promise<number> {
  const chatId: number = await new Promise<number>((resolve) => {
    startReplyRound({
      chatId: -1001,
      triggerSenderId: 7,
      replyToMessageId: 10,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      isRandomTrigger: false,
      ...overrides,
    }, resolve);
  });
  for (const tasks of replyGenerationTasks.values()) await Promise.allSettled(tasks);
  return chatId;
}

/**
 * 跑一轮直接轮并按发生顺序记下：兜底发送（带工具名）、收回模型期状态、模型阶段结束通知、
 * 等发送链收尾、停心跳与整轮收尾；前四项附上当时本群的并发位计数，用来区分模型阶段内外。
 */
async function runRoundRecordingOrder(): Promise<string[]> {
  const order: string[] = [];
  const active = (): number => activeReplyCounts.get(-1001) ?? 0;
  executeOutcome.mockImplementation((name: unknown): ReplyToolOutcome => {
    order.push(`${String(name)} active=${active()}`);
    actionsUsed = 1;
    return { serialized: JSON.stringify({ success: true }), actionsUsed: 1, error: null };
  });
  afterModel.mockImplementation((): void => {
    order.push(`afterModel active=${active()}`);
  });
  settleActions.mockImplementation(async (): Promise<void> => {
    order.push(`settle active=${active()}`);
  });
  heartbeatStop.mockImplementationOnce(async (): Promise<void> => {
    order.push("heartbeatStop");
  });
  const finished: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  expect(startReplyRound({
    chatId: -1001,
    triggerSenderId: 7,
    replyToMessageId: 10,
    messageThreadId: undefined,
    imageGenerationRequested: false,
    isRandomTrigger: false,
  }, (): void => {
    order.push("finished");
    finished.resolve();
  }, (): void => {
    order.push(`modelFinished active=${active()}`);
  })).toBe(true);
  await finished.promise;
  for (const tasks of replyGenerationTasks.values()) await Promise.allSettled(tasks);
  return order;
}

beforeEach(() => {
  resetAiChatReplyCache();
  botInfoState.current = { id: 99, first_name: "Ninja", username: "ninja_bot" };
  superAdminUserIdState.current = 42;
  builtPromptSections = defaultPromptSections();
  actionsUsed = 1;
  capturedContext = null;
  heartbeatStop.mockReset();
  heartbeatStop.mockResolvedValue(undefined);
  startChatActionHeartbeat.mockClear();
  createReplyToolset.mockClear();
  executeOutcome.mockReset();
  settleActions.mockReset().mockResolvedValue();
  afterModel.mockReset();
  executeOutcome.mockImplementation((): ReplyToolOutcome => ({
    serialized: JSON.stringify({ success: true }),
    actionsUsed: 0,
    error: null,
  }));
  generateReply.mockReset();
  generateReply.mockImplementation(async (): Promise<string | null> => "最终正文");
  buildReplyPromptSections.mockClear();
  recordChatMessage.mockClear();
  logError.mockClear();
});

afterEach(() => {
  resetAiChatReplyCache();
  botInfoState.current = null;
  superAdminUserIdState.current = null;
});

describe("AI 单轮回复生命周期", () => {
  test("容量拒绝不扣限频额度、不构造提示词也不启动模型", async () => {
    const held = Array.from({ length: REPLY_DELIVERY_MAX_PER_CHAT }, () => reserveReplyDelivery(-1001)!);
    try {
      const accepted: boolean = startReplyRound({
        chatId: -1001, triggerSenderId: 7, replyToMessageId: 10,
        messageThreadId: undefined, imageGenerationRequested: false, isRandomTrigger: false,
      }, (): void => {});
      expect(accepted).toBe(false);
      expect(longTriggerTimes.get(-1001)?.size ?? 0).toBe(0);
      expect(activeReplyCounts.size).toBe(0);
      expect(buildReplyPromptSections).not.toHaveBeenCalled();
      expect(generateReply).not.toHaveBeenCalled();
    } finally {
      for (const turn of held) await turn.finish();
    }
  });

  test.each(["模型完成", "发送收尾"])("%s 通知抛错仍等待发送链与心跳收尾", async (phase) => {
    const pending = Promise.withResolvers<void>();
    const notified = Promise.withResolvers<void>();
    settleActions.mockImplementationOnce(() => pending.promise);
    const failure = new Error("reply completion notification failed");
    const fail = (): void => { throw failure; };
    startReplyRound({
      chatId: -1001,
      triggerSenderId: 7,
      replyToMessageId: 10,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      isRandomTrigger: false,
    }, (): void => {
      notified.resolve();
      if (phase === "发送收尾") fail();
    }, phase === "模型完成" ? fail : undefined);
    try {
      expect(await waitUntil(() => settleActions.mock.calls.length === 1)).toBe(true);
      expect(settleActions).toHaveBeenCalledTimes(1);
      expect(activeReplyCounts.has(-1001)).toBe(false);
      expect(replyGenerationTasks.size).toBe(1);
      expect(heartbeatStop).not.toHaveBeenCalled();
      pending.resolve();
      await notified.promise;
      for (const tasks of replyGenerationTasks.values()) await Promise.allSettled(tasks);
      expect(heartbeatStop).toHaveBeenCalledTimes(1);
      expect(logError).toHaveBeenCalledWith("Error in AI reply task:", failure);
    } finally {
      pending.resolve();
      for (const tasks of replyGenerationTasks.values()) await Promise.allSettled(tasks);
    }
  });

  test("模型完成释放并发位，发送顺位与资源仍持有到实际发送收尾", async () => {
    const pending = Promise.withResolvers<void>();
    settleActions.mockImplementationOnce(() => pending.promise);
    const finished = Promise.withResolvers<number>();
    expect(startReplyRound({
      chatId: -1001,
      triggerSenderId: 7,
      replyToMessageId: 10,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      isRandomTrigger: false,
    }, finished.resolve)).toBe(true);
    try {
      expect(await waitUntil(() => settleActions.mock.calls.length === 1)).toBe(true);
      expect(activeReplyCounts.has(-1001)).toBe(false);
      expect(replyGenerationTasks.size).toBe(1);
      expect(heartbeatStop).not.toHaveBeenCalled();
      const tasks: Promise<void>[] = [...replyGenerationTasks.values()].flatMap((entries) => [...entries]);
      pending.resolve();
      await Promise.allSettled(tasks);
      expect(await finished.promise).toBe(-1001);
      expect(activeReplyCounts.has(-1001)).toBe(false);
      expect(heartbeatStop).toHaveBeenCalledTimes(1);
    } finally {
      pending.resolve();
      for (const tasks of replyGenerationTasks.values()) await Promise.allSettled(tasks);
    }
  });

  test("模型只返回最终正文时统一走 send_message 兜底，并成对释放资源", async () => {
    actionsUsed = 0;
    executeOutcome.mockImplementationOnce((): ReplyToolOutcome => {
      actionsUsed = 1;
      return { serialized: JSON.stringify({ success: true }), actionsUsed: 1, error: null };
    });
    await expect(runRound()).resolves.toBe(-1001);

    expect(executeOutcome).toHaveBeenCalledWith(
      SEND_MESSAGE_TOOL,
      JSON.stringify({ text: "最终正文", reply_to_trigger: true })
    );
    expect(heartbeatStop).toHaveBeenCalledTimes(1);
    expect(activeReplyCounts.has(-1001)).toBe(false);
    expect(longTriggerTimes.get(-1001)?.size).toBe(1);
  });

  test("非文本动作已成功时忽略尾随正文，文字必须由模型显式调用 send_message", async () => {
    actionsUsed = 1;

    await runRound();

    expect(executeOutcome).not.toHaveBeenCalled();
  });

  test("直接轮只拿到最终正文时，先在模型阶段内兜底 send_message，再收回模型期状态、结束模型阶段，最后等发送链收尾", async () => {
    actionsUsed = 0;

    const order: string[] = await runRoundRecordingOrder();

    // 空闲群里的第一轮是直接轮。
    expect(capturedContext?.direct).toBe(true);
    expect(order).toEqual([
      `${SEND_MESSAGE_TOOL} active=1`,
      "afterModel active=1",
      "modelFinished active=0",
      "settle active=0",
      "heartbeatStop",
      "finished",
    ]);
    expect(executeOutcome).toHaveBeenCalledTimes(1);
    expect(executeOutcome).toHaveBeenCalledWith(
      SEND_MESSAGE_TOOL,
      JSON.stringify({ text: "最终正文", reply_to_trigger: true })
    );
  });

  test("已接纳过动作时不兜底，模型阶段仍按收回状态 → 结束模型阶段 → 等发送链收尾的顺序结束", async () => {
    actionsUsed = 1;

    const order: string[] = await runRoundRecordingOrder();

    expect(executeOutcome).not.toHaveBeenCalled();
    expect(order).toEqual([
      "afterModel active=1",
      "modelFinished active=0",
      "settle active=0",
      "heartbeatStop",
      "finished",
    ]);
  });

  test("零落地只在模型给出正文时记一行；模型侧已记原因的空结果不重复记", async () => {
    const zeroActionLogs = (): unknown[][] =>
      logError.mock.calls.filter((call: unknown[]): boolean => String(call[0]).includes("zero actions"));
    actionsUsed = 0;
    generateReply.mockImplementationOnce(async (): Promise<null> => null);
    await runRound();
    expect(zeroActionLogs()).toEqual([]);

    executeOutcome.mockImplementationOnce((): ReplyToolOutcome => ({
      serialized: JSON.stringify({ error: "send failed" }),
      actionsUsed: 0,
      error: "send failed",
    }));
    await runRound();
    expect(zeroActionLogs()).toEqual([[
      "AI reply round ended with zero actions.",
      { chatId: -1001, trigger: "direct", finalText: "unsent" },
    ]]);
  });

  test("触发消息回复了机器人图片且正在识图时，等回填完成再拼提示词", async () => {
    const backfill: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    repliedBotImageBackfills.set(-1001, new Map([[10, backfill.promise]]));
    try {
      let finished: boolean = false;
      startReplyRound({
        chatId: -1001,
        triggerSenderId: 7,
        replyToMessageId: 10,
        messageThreadId: undefined,
        imageGenerationRequested: false,
        isRandomTrigger: false,
      }, (): void => {
        finished = true;
      });
      await Bun.sleep(5);
      expect(buildReplyPromptSections).not.toHaveBeenCalled();

      backfill.resolve();
      expect(await waitUntil((): boolean => finished)).toBe(true);
      expect(buildReplyPromptSections).toHaveBeenCalledTimes(1);
      expect(generateReply).toHaveBeenCalledTimes(1);
    } finally {
      repliedBotImageBackfills.clear();
    }
  });

  test("工具发送回调只在代际仍有效时登记滚动记忆", async () => {
    actionsUsed = 2;
    generateReply.mockImplementationOnce(async (): Promise<null> => {
      // 空闲群里的第一轮是直接轮。
      expect(capturedContext!.direct).toBe(true);
      capturedContext!.onMessageSent("文字消息", 101);
      capturedContext!.onStickerSent("[贴纸：挥手]", 102);
      capturedContext!.onImageSent({
        text: "（生成并发送了一张图片：夜空）",
        messageId: 103,
        repliedToMessageId: undefined,
        origin: "generated",
        caption: "",
        photo: { fileId: "generated", fileUniqueId: "generated-u", width: 1024, height: 1024 },
      });
      capturedContext!.onVoiceSent("（发送了一条语音：バカ）", 106);
      return null;
    });

    await runRound();

    expect(recordChatMessage).toHaveBeenCalledTimes(4);
  });

  test("实际回复目标已滑出热区时，用轮次捕获的触发快照保留自录回复边", async () => {
    actionsUsed = 1;
    generateReply.mockImplementationOnce(async (): Promise<null> => {
      capturedContext!.onMessageSent("排队后才发出的回复", 104, 555);
      return null;
    });

    await runRound({
      replyToMessageId: 555,
      messageThreadId: undefined,
      triggerReference: bufferedReplyReferenceFixture({
        messageId: 555,
        id: 7,
        firstName: "Alice",
        lastName: "Chen",
        username: "alice_dev",
        text: "很早以前排队的触发消息",
        forwardedFrom: "频道 [id:-100666] 东京日报",
      }),
    });

    expect(recordChatMessage).toHaveBeenCalledWith(aiRecordMessageFixture({
      chatId: -1001,
      senderId: 99,
      firstName: SELF_SPEAKER_NAME,
      lastName: "",
      username: undefined,
      messageId: 104,
      replyTo: aiReplyReferenceFixture({
        messageId: 555,
        id: 7,
        firstName: "Alice",
        lastName: "Chen",
        username: "alice_dev",
        text: "很早以前排队的触发消息",
        forwardedFrom: "频道 [id:-100666] 东京日报",
      }),
      text: "排队后才发出的回复",
    }));
  });

  test("Telegram 未实际挂回复时，即使有触发快照也不建立自录回复边", async () => {
    actionsUsed = 1;
    generateReply.mockImplementationOnce(async (): Promise<null> => {
      capturedContext!.onMessageSent("退化成普通消息", 105, undefined);
      return null;
    });

    await runRound({
      replyToMessageId: 556,
      messageThreadId: undefined,
      triggerReference: bufferedReplyReferenceFixture({
        messageId: 556,
        id: 8,
        firstName: "Bob",
        lastName: "",
        text: "已经删除的触发消息",
      }),
    });

    expect(recordChatMessage).toHaveBeenCalledWith(aiRecordMessageFixture({
      chatId: -1001,
      senderId: 99,
      firstName: SELF_SPEAKER_NAME,
      lastName: "",
      username: undefined,
      messageId: 105,
      text: "退化成普通消息",
    }));
  });

  test("仅 superAdmin 触发的轮次绕过重媒体工具冷却", async () => {
    await runRound({ triggerSenderId: 42 });
    expect(capturedContext?.bypassMediaToolCooldown).toBe(true);

    await runRound({ triggerSenderId: 7 });
    expect(capturedContext?.bypassMediaToolCooldown).toBe(false);
  });

  test("不在相册里的参考图短期引用原样作为唯一参考图进入本轮工具上下文", async () => {
    const reference: ImageGenerationReference = {
      fileId: "reference-file",
      fileUniqueId: "reference-unique",
      width: 1600,
      height: 900,
      mediaGroupId: undefined,
    };
    await runRound({ imageGenerationRequested: true, imageGenerationReference: reference });

    expect(capturedContext?.imageGenerationReferences).toEqual([reference]);
  });

  test("自动文字回复与随机媒体评价即使被误传资格，也会强制关闭生图", async () => {
    const reference = { fileId: "must-drop", fileUniqueId: "must-drop-unique", width: 512, height: 512, mediaGroupId: undefined };

    await runRound({
      isRandomTrigger: true,
      imageGenerationRequested: true,
      imageGenerationReference: reference,
    });
    expect(capturedContext?.mediaToolsRequested).toBe(false);
    expect(capturedContext?.imageGenerationReferences).toBeUndefined();

    await runRound({
      imageGenerationRequested: true,
      imageGenerationReference: reference,
      mediaComment: { kind: "photo", senderId: 7, senderName: "Alice", description: "一张夜景" },
    });
    expect(capturedContext?.mediaToolsRequested).toBe(false);
    expect(capturedContext?.imageGenerationReferences).toBeUndefined();
  });

  test("用户直接叫机器人的媒体轮仍可把生图资格交给模型判断", async () => {
    await runRound({
      imageGenerationRequested: true,
      mediaComment: {
        kind: "sticker",
        senderId: 7,
        senderName: "Alice",
        description: "一枚猫猫贴纸",
        directTriggerReason: "mention",
      },
    });

    expect(capturedContext?.mediaToolsRequested).toBe(true);
  });

  test("仅回复或 @ 直接触发把发送者 id 交给唤起者声明", async () => {
    await runRound({ triggerSenderId: 7 });
    expect(buildReplyPromptSections.mock.calls.at(-1)?.[2]).toEqual(
      expect.objectContaining({ directInvokerId: 7 })
    );

    await runRound({ triggerSenderId: 8, isRandomTrigger: true });
    expect(buildReplyPromptSections.mock.calls.at(-1)?.[2]).toHaveProperty("directInvokerId", undefined);

    await runRound({
      triggerSenderId: 9,
      mediaComment: { kind: "photo", senderId: 9, senderName: "Carol", description: "一张夜景" },
    });
    expect(buildReplyPromptSections.mock.calls.at(-1)?.[2]).toHaveProperty("directInvokerId", undefined);

    await runRound({
      triggerSenderId: 10,
      mediaComment: {
        kind: "photo",
        senderId: 10,
        senderName: "Dave",
        description: "一张夜景",
        directTriggerReason: "reply",
      },
    });
    expect(buildReplyPromptSections.mock.calls.at(-1)?.[2]).toEqual(
      expect.objectContaining({ directInvokerId: 10 })
    );
  });

  test("构造上下文失败仍释放并发位，但不会启动心跳", async () => {
    builtPromptSections = null;

    await runRound();

    expect(startChatActionHeartbeat).not.toHaveBeenCalled();
    expect(activeReplyCounts.has(-1001)).toBe(false);
  });

  test("生成异常也会停止心跳并完成轮次", async () => {
    generateReply.mockRejectedValueOnce(new Error("generation failed"));

    await runRound();
    await Promise.resolve();

    expect(heartbeatStop).toHaveBeenCalledTimes(1);
    expect(activeReplyCounts.has(-1001)).toBe(false);
    expect(logError).toHaveBeenCalledWith("Error in AI reply task:", expect.any(Error));
  });

  test("唯一 epoch 允许回收大量历史群，旧任务也不会在群重新启用后复活", () => {
    const captured: number = cachedReplyGeneration(-1001);
    invalidateChatReplyCache(-1001);
    expect(replyGenerations.has(-1001)).toBe(false);
    expect(isCachedReplyGenerationCurrent(-1001, captured)).toBe(false);

    // 每个群先捕获 epoch，再模拟 disable/teardown；登记项全部释放。
    for (let chatId: number = -9000; chatId > -14_000; chatId--) {
      cachedReplyGeneration(chatId);
      invalidateChatReplyCache(chatId);
    }

    expect(replyGenerations.size).toBe(0);
    const replacement: number = cachedReplyGeneration(-1001);
    expect(replacement).not.toBe(captured);
    expect(isCachedReplyGenerationCurrent(-1001, captured)).toBe(false);
  });

  test("捕获代际已失效或身份尚未初始化时不占用任何资源", () => {
    invalidateChatReplyCache(-1001);
    const finished = mock((_chatId: number): void => {});
    startReplyRound({
      chatId: -1001,
      triggerSenderId: 7,
      replyToMessageId: 10,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      isRandomTrigger: false,
      generation: 0,
    }, finished);
    botInfoState.current = null;
    startReplyRound({
      chatId: -1002,
      triggerSenderId: 8,
      replyToMessageId: 11,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      isRandomTrigger: false,
    }, finished);

    expect(finished).not.toHaveBeenCalled();
    expect(activeReplyCounts.size).toBe(0);
    expect(replyGenerations.size).toBe(0);
    expect(longTriggerTimes.size).toBe(0);
    expect(replyAbortControllers.size).toBe(0);
  });

  test("无记忆群的随机限频拒绝与发送容量已满拒绝都不残留 replyGenerations 或空的 longTriggerTimes", async () => {
    // 1. 发送容量已满：不分配 replyGenerations，也不插入空 longTriggerTimes。
    const turns = Array.from({ length: REPLY_DELIVERY_MAX_PER_CHAT }, () => reserveReplyDelivery(-1050)!);
    const finished = mock((_chatId: number): void => {});
    try {
      expect(startReplyRound({
        chatId: -1050,
        triggerSenderId: 7,
        replyToMessageId: 10,
        messageThreadId: undefined,
        imageGenerationRequested: false,
        isRandomTrigger: false,
      }, finished)).toBeFalse();
      expect(replyGenerations.has(-1050)).toBeFalse();
      expect(longTriggerTimes.has(-1050)).toBeFalse();

      // 1b. 发送容量已满且原有 longTriggerTimes 裁剪后已空时，立即删除该空键（未过期条目则保留）。
      const expiredTimes = new TimestampDeque(RATE_LIMIT_LONG_MAX_TRIGGERS);
      expiredTimes.push(Date.now() - RATE_LIMIT_LONG_WINDOW_MS - 1_000);
      longTriggerTimes.set(-1050, expiredTimes);
      expect(startReplyRound({
        chatId: -1050,
        triggerSenderId: 7,
        replyToMessageId: 10,
        messageThreadId: undefined,
        imageGenerationRequested: false,
        isRandomTrigger: false,
      }, finished)).toBeFalse();
      expect(longTriggerTimes.has(-1050)).toBeFalse();

      const freshTimes = new TimestampDeque(RATE_LIMIT_LONG_MAX_TRIGGERS);
      freshTimes.push(Date.now());
      longTriggerTimes.set(-1050, freshTimes);
      expect(startReplyRound({
        chatId: -1050,
        triggerSenderId: 7,
        replyToMessageId: 10,
        messageThreadId: undefined,
        imageGenerationRequested: false,
        isRandomTrigger: false,
      }, finished)).toBeFalse();
      expect(longTriggerTimes.get(-1050)?.size).toBe(1);
    } finally {
      for (const turn of turns) {
        turn.commit();
        await turn.finish();
      }
    }

    // 2. 随机触发命中长窗口限频：不发送提示、不分配 replyGenerations，且不清空已有限频计数。
    const now: number = Date.now();
    const times = new TimestampDeque(RATE_LIMIT_LONG_MAX_TRIGGERS);
    for (let index: number = 0; index < RATE_LIMIT_LONG_MAX_TRIGGERS; index++) times.push(now);
    longTriggerTimes.set(-1051, times);
    expect(startReplyRound({
      chatId: -1051,
      triggerSenderId: 7,
      replyToMessageId: 11,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      isRandomTrigger: true,
    }, finished)).toBeFalse();
    expect(replyGenerations.has(-1051)).toBeFalse();
    expect(longTriggerTimes.get(-1051)?.size).toBe(RATE_LIMIT_LONG_MAX_TRIGGERS);

    // 3. 媒体准备取消（resolvedMedia === null）退还唯一时间戳并回收无记忆群的空闲代际与控制器。
    await runRound({
      chatId: -1052,
      mediaPreparation: Promise.resolve(null),
    });
    await Bun.sleep(0);
    expect(longTriggerTimes.has(-1052)).toBeFalse();
    expect(replyGenerations.has(-1052)).toBeFalse();
    expect(replyAbortControllers.size).toBe(0);
  });

  test("滑动窗口达到上限时拒绝新轮，通知冷却避免重复发送", () => {
    const now: number = Date.now();
    const times = new TimestampDeque(RATE_LIMIT_LONG_MAX_TRIGGERS);
    for (let index: number = 0; index < RATE_LIMIT_LONG_MAX_TRIGGERS; index++) times.push(now);
    longTriggerTimes.set(-1001, times);
    rateLimitNoticeTimes.set(-1001, now);
    const finished = mock((_chatId: number): void => {});

    startReplyRound({
      chatId: -1001,
      triggerSenderId: 7,
      replyToMessageId: 10,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      isRandomTrigger: false,
    }, finished);

    expect(finished).not.toHaveBeenCalled();
    expect(activeReplyCounts.has(-1001)).toBe(false);
    expect(longTriggerTimes.get(-1001)?.size).toBe(RATE_LIMIT_LONG_MAX_TRIGGERS);
  });

  test("随机插话撞上滑动窗口上限时静默放弃，不发限频提示", () => {
    const now: number = Date.now();
    const times = new TimestampDeque(RATE_LIMIT_LONG_MAX_TRIGGERS);
    for (let index: number = 0; index < RATE_LIMIT_LONG_MAX_TRIGGERS; index++) times.push(now);
    longTriggerTimes.set(-1001, times);
    const finished = mock((_chatId: number): void => {});

    expect(startReplyRound({
      chatId: -1001,
      triggerSenderId: 7,
      replyToMessageId: 10,
      messageThreadId: undefined,
      imageGenerationRequested: false,
      isRandomTrigger: true,
    }, finished)).toBe(false);

    // 提示冷却没有被占用，说明本轮没有走 notifyRateLimited。
    expect(rateLimitNoticeTimes.has(-1001)).toBe(false);
    expect(finished).not.toHaveBeenCalled();
    expect(activeReplyCounts.has(-1001)).toBe(false);
  });

  test("长窗口在上限时遇到时钟回拨，清空旧时间轴并正常开启新轮", async () => {
    const now: number = Date.now();
    const times = new TimestampDeque(RATE_LIMIT_LONG_MAX_TRIGGERS);
    for (let index: number = 0; index < RATE_LIMIT_LONG_MAX_TRIGGERS; index++) {
      times.push(now + 60_000 + index);
    }
    longTriggerTimes.set(-1001, times);

    await expect(runRound()).resolves.toBe(-1001);

    expect(createReplyToolset).toHaveBeenCalledTimes(1);
    expect(longTriggerTimes.get(-1001)?.size).toBe(1);
    expect(longTriggerTimes.get(-1001)?.peek()).toBeLessThan(now + 60_000);
  });

  test("工具上下文透传 triggerSenderId，onAbuseMark 清掉该用户的排队触发并向主线程推送事件", async () => {
    const queue = new LinkedQueue<QueuedReplyTrigger>();
    queue.push({ triggerSenderId: 7, replyToMessageId: 21, telegramBackpressured: false, messageThreadId: undefined, imageGenerationRequested: false, senderName: "A", text: "queued-spam" });
    queue.push({ triggerSenderId: 8, replyToMessageId: 22, telegramBackpressured: false, messageThreadId: undefined, imageGenerationRequested: false, senderName: "B", text: "queued-keep" });
    pendingReplyTriggers.set(-1002, queue);

    const postedEvents: unknown[] = [];
    const originalPostMessage: unknown = Reflect.get(globalThis, "postMessage");
    Reflect.set(globalThis, "postMessage", (event: unknown): void => {
      postedEvents.push(event);
    });
    try {
      await runRound({ triggerSenderId: 7 });
      expect(capturedContext?.triggerSenderId).toBe(7);
      capturedContext?.onAbuseMark(7);

      expect(pendingReplyTriggers.get(-1002)?.size).toBe(1);
      expect(pendingReplyTriggers.get(-1002)?.peek()?.replyToMessageId).toBe(22);
      expect(postedEvents).toEqual([{ type: "abuseMark", userId: 7 }]);
    } finally {
      Reflect.set(globalThis, "postMessage", originalPostMessage);
    }
  });

  test("媒体准备返回 null（视觉不可用）早退时回滚本次预占位的时间戳", async () => {
    expect(longTriggerTimes.get(-1001)?.size ?? 0).toBe(0);
    await expect(runRound({
      mediaPreparation: Promise.resolve(null),
      isRandomTrigger: true,
    })).resolves.toBe(-1001);

    expect(createReplyToolset).not.toHaveBeenCalled();
    expect(longTriggerTimes.get(-1001)?.size ?? 0).toBe(0);
  });
});
