/**
 * 引用类广告警告与入群显示名称交互及全局停用清空警告状态测试。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { AdVerdict } from "../../../packages/types/antiRaid/adDetect";
import type { TelegramWorkerTemporaryMessageResult } from "../../../packages/types/telegramWorker";
import {
  candidate,
  classifyAdText,
  deleteMessage,
  deleteReferencedAdMessages,
  disposeAdSender,
  resetAdDetectQueueHarness,
  setAdDetectWarningNow,
  warnReferencedAdSender,
} from "../../helpers/adDetectQueueHarness";

const { telegramApi } = await import("../../../packages/infra/telegram");
const {
  enqueueAdCandidate,
  runAdDetectBatch,
  stopAdDetectQueue,
} = await import("../../../packages/workers/antiRaid/adDetect/queue");
const { enqueueAdJoinCandidate } = await import(
  "../../../packages/workers/antiRaid/adDetect/joinQueue"
);
const { adoptAdDetectConfigMessage } = await import(
  "../../../packages/workers/antiRaid/adDetect/config"
);
const { pendingAdBundle } = await import(
  "../../../packages/workers/antiRaid/adDetect/queueState"
);
const {
  referencedAdWarningGeneration,
  referencedAdWarningStates,
} = await import("../../../packages/cache/workers/antiRaid/adDetect");
const { AD_REFERENCE_WARNING_WINDOW_MS } = await import(
  "../../../packages/consts/antiRaid/adDetect"
);

beforeEach((): void => {
  resetAdDetectQueueHarness(stopAdDetectQueue);
  referencedAdWarningGeneration.current = 0;
});

describe("引用警告与入群名称交互及全局停用清理", () => {
  test("警告回执等待期间到达的改名入群条目（公告 ID 44 <= 警告 55 与无公告 ID）均按序号保留、清空已删公告 ID 且不置警告窗口标记", async () => {
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千") || text.includes("高价收U"),
      reason: "引流",
    }));
    warnReferencedAdSender.mockImplementationOnce(async (): Promise<TelegramWorkerTemporaryMessageResult> => {
      // 带公告 ID 44（<= 警告消息 55）的改名入群条目
      enqueueAdJoinCandidate({
        type: "adJoinCandidate",
        chatId: -1001,
        senderId: 7,
        observedAt: 2_000,
        firstName: "高价收U",
        lastName: "",
        username: "spammer",
        announcementMessageId: 44,
      }, 2_000);
      // 无公告 ID 的改名入群条目
      enqueueAdJoinCandidate({
        type: "adJoinCandidate",
        chatId: -1001,
        senderId: 7,
        observedAt: 2_100,
        firstName: "日结兼职",
        lastName: "",
        username: "spammer",
        announcementMessageId: undefined,
      }, 2_100);
      return { messageId: 55, sentAt: 3_000 };
    });
    enqueueAdCandidate(candidate({
      messageId: 10,
      text: "第一次",
      sampleQuote: "日入过千 加V same",
    }), 1_000);

    await runAdDetectBatch(1_000);

    const retained = pendingAdBundle(-1001, 7)?.entries;
    expect(retained).toHaveLength(2);
    expect(retained?.[0]).toMatchObject({
      isJoinName: true,
      messageId: undefined,
      withinReferencedWarning: false,
    });
    expect(retained?.[1]).toMatchObject({
      isJoinName: true,
      messageId: undefined,
      withinReferencedWarning: false,
    });

    // 下一轮继续送检保留的未检入群名称，命中且不再把已清理过的公告 ID 44 二次带入删除
    await runAdDetectBatch(3_100);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
  });

  test("警告后再次引用广告并紧随入群通知，末条入群条目不得阻止引用升级处置", async () => {
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "引用内容引流",
    }));
    enqueueAdCandidate(candidate({
      messageId: 10,
      firstName: "小明",
      text: "第一次",
      sampleQuote: "日入过千 加V first",
    }), 1_000);
    await runAdDetectBatch(1_000);
    expect(warnReferencedAdSender).toHaveBeenCalledTimes(1);

    // 警告后再次引用广告，随后在批处理前收到同用户的改名入群通知（正常名）
    enqueueAdCandidate(candidate({
      messageId: 60,
      firstName: "小明",
      text: "第二次",
      sampleQuote: "日入过千 加V second",
    }), 2_000);
    enqueueAdJoinCandidate({
      type: "adJoinCandidate",
      chatId: -1001,
      senderId: 7,
      observedAt: 2_100,
      firstName: "小刚",
      lastName: "",
      username: "spammer",
      announcementMessageId: 61,
    }, 2_100);
    await runAdDetectBatch(2_200);

    expect(warnReferencedAdSender).toHaveBeenCalledTimes(1);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
  });

  test("警告 RPC 抛错未删消息时保留入群公告 ID，警告发送失败或成功仅清空 <= deletedThrough 的公告 ID", async () => {
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "引用内容引流",
    }));

    // 1. RPC 抛错（catch 分支，未调用 deleteReferencedAdMessages）：保留公告 ID 8（即使 <= maxMessageId(judged) = 10）
    warnReferencedAdSender.mockImplementationOnce(async (): Promise<never> => {
      enqueueAdJoinCandidate({
        type: "adJoinCandidate",
        chatId: -1001,
        senderId: 7,
        observedAt: 2_000,
        firstName: "改名新人",
        lastName: "",
        username: "spammer",
        announcementMessageId: 8,
      }, 2_000);
      throw new Error("duplex rpc failed");
    });
    enqueueAdCandidate(candidate({
      messageId: 10,
      text: "第一次",
      sampleQuote: "日入过千 加V same",
    }), 1_000);
    await runAdDetectBatch(1_000);
    expect(deleteReferencedAdMessages).not.toHaveBeenCalled();
    expect(pendingAdBundle(-1001, 7)?.entries).toHaveLength(1);
    expect(pendingAdBundle(-1001, 7)?.entries[0]).toMatchObject({
      isJoinName: true,
      messageId: 8,
      withinReferencedWarning: false,
    });

    // 2. 主线程放行但发送返回 undefined（已调用 deleteReferencedAdMessages，deletedThrough = 20）：
    //    公告 ID 15 <= 20 被清空，公告 ID 25 > 20 被保留
    resetAdDetectQueueHarness(stopAdDetectQueue);
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "引用内容引流",
    }));
    warnReferencedAdSender.mockImplementationOnce(async (): Promise<undefined> => {
      enqueueAdJoinCandidate({
        type: "adJoinCandidate",
        chatId: -1001,
        senderId: 7,
        observedAt: 2_000,
        firstName: "旧公告新人",
        lastName: "",
        username: "spammer",
        announcementMessageId: 15,
      }, 2_000);
      enqueueAdJoinCandidate({
        type: "adJoinCandidate",
        chatId: -1001,
        senderId: 7,
        observedAt: 2_100,
        firstName: "新公告新人",
        lastName: "",
        username: "spammer",
        announcementMessageId: 25,
      }, 2_100);
      return undefined;
    });
    enqueueAdCandidate(candidate({
      messageId: 20,
      text: "第一次",
      sampleQuote: "日入过千 加V same",
    }), 1_000);
    await runAdDetectBatch(1_000);
    expect(deleteReferencedAdMessages).toHaveBeenCalledTimes(1);
    expect(pendingAdBundle(-1001, 7)?.entries.map((entry) => ({
      isJoinName: entry.isJoinName,
      messageId: entry.messageId,
      withinReferencedWarning: entry.withinReferencedWarning,
    }))).toEqual([
      { isJoinName: true, messageId: undefined, withinReferencedWarning: false },
      { isJoinName: true, messageId: 25, withinReferencedWarning: false },
    ]);
  });

  test("警告结算后迟到的 complementary new_chat_members 仍回填未检入群公告 ID", async () => {
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "引用内容引流",
    }));
    warnReferencedAdSender.mockImplementationOnce(async (): Promise<TelegramWorkerTemporaryMessageResult> => {
      // 警告在途时先收到无公告 ID 的 chat_member 改名入群
      enqueueAdJoinCandidate({
        type: "adJoinCandidate",
        chatId: -1001,
        senderId: 7,
        observedAt: 2_000,
        firstName: "改名新人",
        lastName: "",
        username: "spammer",
        announcementMessageId: undefined,
      }, 2_000);
      return { messageId: 55, sentAt: 3_000 };
    });
    enqueueAdCandidate(candidate({
      messageId: 10,
      text: "第一次",
      sampleQuote: "日入过千 加V same",
    }), 1_000);
    await runAdDetectBatch(1_000);

    // 警告结算后补送的 new_chat_members 公告 ID 44 此前未被删除，应回填到保留的未检入群条目
    enqueueAdJoinCandidate({
      type: "adJoinCandidate",
      chatId: -1001,
      senderId: 7,
      observedAt: 3_100,
      firstName: "改名新人",
      lastName: "",
      username: "spammer",
      announcementMessageId: 44,
    }, 3_100);
    expect(pendingAdBundle(-1001, 7)?.entries).toHaveLength(1);
    expect(pendingAdBundle(-1001, 7)?.entries[0]).toMatchObject({
      isJoinName: true,
      messageId: 44,
      withinReferencedWarning: false,
    });
  });

  test("警告窗口过期后混合入群名称不升级，且警告后消息先于 HTTP 回执仍正确升级", async () => {
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "引用内容引流",
    }));

    // 1. 警告窗口过期后再次引用广告并跟随入群通知 -> 不升级，发新警告
    setAdDetectWarningNow(1_000);
    enqueueAdCandidate(candidate({
      messageId: 10,
      firstName: "小明",
      text: "第一次",
      sampleQuote: "日入过千 加V first",
    }), 1_000);
    await runAdDetectBatch(1_000);
    expect(warnReferencedAdSender).toHaveBeenCalledTimes(1);

    const expiredAt: number = 1_000 + AD_REFERENCE_WARNING_WINDOW_MS + 1;
    setAdDetectWarningNow(expiredAt);
    enqueueAdCandidate(candidate({
      messageId: 60,
      firstName: "小明",
      text: "过期后再引",
      sampleQuote: "日入过千 加V expired",
    }), expiredAt);
    enqueueAdJoinCandidate({
      type: "adJoinCandidate",
      chatId: -1001,
      senderId: 7,
      observedAt: expiredAt + 50,
      firstName: "小刚",
      lastName: "",
      username: "spammer",
      announcementMessageId: 61,
    }, expiredAt + 50);
    await runAdDetectBatch(expiredAt + 100);
    expect(warnReferencedAdSender).toHaveBeenCalledTimes(2);
    expect(disposeAdSender).not.toHaveBeenCalled();

    // 2. 警告在途期间同时到达「晚于警告序号的新普通发言（receivedAt 早于 sentAt）」与「改名入群通知」：
    //    普通发言标 withinReferencedWarning=true，入群条目保持 false，下一轮仍升级处置
    resetAdDetectQueueHarness(stopAdDetectQueue);
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "引用内容引流",
    }));
    warnReferencedAdSender.mockImplementationOnce(async (): Promise<TelegramWorkerTemporaryMessageResult> => {
      enqueueAdCandidate(candidate({
        messageId: 556,
        firstName: "小明",
        text: "警告后引用",
        sampleQuote: "日入过千 加V post",
      }), 2_000);
      enqueueAdJoinCandidate({
        type: "adJoinCandidate",
        chatId: -1001,
        senderId: 7,
        observedAt: 2_100,
        firstName: "小刚",
        lastName: "",
        username: "spammer",
        announcementMessageId: 557,
      }, 2_100);
      return { messageId: 555, sentAt: 3_000 };
    });
    enqueueAdCandidate(candidate({
      messageId: 10,
      firstName: "小明",
      text: "第一次",
      sampleQuote: "日入过千 加V first",
    }), 1_000);
    await runAdDetectBatch(1_000);

    expect(pendingAdBundle(-1001, 7)?.entries.map((entry) => ({
      isJoinName: entry.isJoinName,
      messageId: entry.messageId,
      withinReferencedWarning: entry.withinReferencedWarning,
    }))).toEqual([
      { isJoinName: false, messageId: 556, withinReferencedWarning: true },
      { isJoinName: true, messageId: 557, withinReferencedWarning: false },
    ]);

    await runAdDetectBatch(3_100);
    expect(warnReferencedAdSender).toHaveBeenCalledTimes(1);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
  });

  test("全局停用广告检测清空 referencedAdWarningStates，在途警告回执被撤回且重开后不误升级", async () => {
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "引用内容引流",
    }));
    let releaseWarning!: (result: TelegramWorkerTemporaryMessageResult) => void;
    warnReferencedAdSender.mockImplementationOnce(
      (): Promise<TelegramWorkerTemporaryMessageResult> =>
        new Promise<TelegramWorkerTemporaryMessageResult>(
          (resolve: (result: TelegramWorkerTemporaryMessageResult) => void): void => {
            releaseWarning = resolve;
          }
        )
    );
    enqueueAdCandidate(candidate({
      messageId: 10,
      text: "第一次",
      sampleQuote: "日入过千 加V first",
    }), 1_000);
    const inFlightWarning: Promise<void> = runAdDetectBatch(1_000);
    await Bun.sleep(0);
    expect(referencedAdWarningStates.get("-1001:7")?.phase).toBe("sending");

    // 停用广告检测
    adoptAdDetectConfigMessage({
      type: "agentConfig",
      timeZone: "Asia/Tokyo",
      logLevel: "operation",
      atmosphere: "teasing",
      adDetect: null,
      adDetectConfig: null,
    });
    expect(referencedAdWarningStates.size).toBe(0);

    // 迟到的警告回执结算：必须撤回迟到提示且不得写入 warned 状态
    releaseWarning({ messageId: 777, sentAt: 2_000 });
    await inFlightWarning;
    expect(deleteMessage).toHaveBeenCalledWith(-1001, 777, telegramApi);
    expect(referencedAdWarningStates.size).toBe(0);

    // 重新启用广告检测后，新的引用广告只发首次警告，不会误升级处置
    adoptAdDetectConfigMessage({
      type: "agentConfig",
      timeZone: "Asia/Tokyo",
      logLevel: "operation",
      atmosphere: "teasing",
      adDetect: {
        provider: "openai",
        apiKey: "re-enabled-key",
        baseUrl: undefined,
        model: "re-enabled-model",
        useDecision: false,
      },
      adDetectConfig: {
        punishment: { kind: "kick", blockScope: "global" },
        samples: [],
      },
    });
    enqueueAdCandidate(candidate({
      messageId: 20,
      text: "重开后第一次",
      sampleQuote: "日入过千 加V second",
    }), 3_000);
    await runAdDetectBatch(3_000);
    expect(warnReferencedAdSender).toHaveBeenCalledTimes(2);
    expect(disposeAdSender).not.toHaveBeenCalled();
  });
});
