import { beforeEach, describe, expect, mock, test } from "bun:test";
import { loggerStub } from "../../helpers/loggerMock";
import { ATMOSPHERE_TEXTS } from "../../../packages/consts/atmosphere";
import type { AdDetectedEvent } from "../../../packages/types/antiRaid";
import type { AdMessageBundle } from "../../../packages/types/antiRaid/adDetect";
import type { TelegramWorkerTemporaryMessageResult } from "../../../packages/types/telegramWorker";

const deleteMessage = mock(async (..._args: unknown[]): Promise<boolean> => true);
const deleteMessages = mock(async (..._args: unknown[]): Promise<boolean> => true);
const sendTemporaryMessageFromMain = mock(async (
  ..._args: unknown[]
): Promise<TelegramWorkerTemporaryMessageResult | undefined> => ({
  messageId: 555,
  sentAt: 1_500,
}));
const errorLogs: unknown[][] = [];

mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub({ error(...args: unknown[]): void { errorLogs.push(args); } }),
}));
mock.module("../../../packages/infra/telegram", () => ({
  deleteMessage,
  deleteMessages,
  telegramApi: { kind: "guard-api" },
}));
mock.module("../../../packages/infra/telegram/workerClient", () => ({
  sendTemporaryMessageFromMain,
}));

const {
  deleteReferencedAdMessages,
  deleteStragglerAdMessage,
  disposeAdSender,
  drainReferencedAdCleanupTasks,
  warnReferencedAdSender,
} = await import("../../../packages/workers/antiRaid/adDetect/disposal");
const {
  adDetectPublishHolder,
  adDetectStopping,
  inFlightReferencedAdCleanupTasks,
} = await import("../../../packages/cache/workers/antiRaid/adDetect");
const { TELEGRAM_DELETE_MESSAGES_BATCH_MAX } = await import("../../../packages/consts/telegram");
const { AD_DETECT_MAX_IN_FLIGHT } = await import(
  "../../../packages/consts/antiRaid/adDetect"
);
const {
  applyBotPermissionsChange,
  resetWorkerBotPermissions,
} = await import("../../../packages/workers/antiRaid/botPermissions");
const { antiRaidDispatchAbort } = await import(
  "../../../packages/cache/workers/antiRaid/tasks"
);

function bundle(): AdMessageBundle {
  return {
    key: "-1001:7",
    chatId: -1001,
    senderId: 7,
    meta: { firstName: "Spammer", lastName: "", username: "spammer" },
    senderName: "Spammer",
    isChannel: false,
    justJoined: false,
    entries: [
      {
        messageId: 11,
        seq: 1,
        text: "加我",
        senderText: "加我",
        directText: "加我",
        isForwarded: false,
        isJoinName: false,
        receivedAt: 1_000,
        withinReferencedWarning: false,
        stickerSetName: undefined,
        stickerFileId: undefined,
        stickerFileUniqueId: undefined,
        imageFileId: undefined,
        imageFileUniqueId: undefined,
        customEmojiIds: undefined,
        replyTo: "在吗",
        quote: undefined,
      },
      {
        messageId: 12,
        seq: 2,
        text: "微信 xxx",
        senderText: "微信 xxx",
        directText: "微信 xxx",
        isForwarded: false,
        isJoinName: false,
        receivedAt: 1_100,
        withinReferencedWarning: false,
        stickerSetName: undefined,
        stickerFileId: undefined,
        stickerFileUniqueId: undefined,
        imageFileId: undefined,
        imageFileUniqueId: undefined,
        customEmojiIds: undefined,
        quote: undefined,
        replyTo: undefined,
      },
    ],
    pendingDeleteIds: [],
    pendingDeleteOverflowed: false,
    uncheckedEvicted: false,
    nextSeq: 3,
    checkedSeq: 0,
  };
}

beforeEach(() => {
  errorLogs.length = 0;
  deleteMessage.mockReset();
  deleteMessage.mockImplementation(async (): Promise<boolean> => true);
  deleteMessages.mockReset();
  deleteMessages.mockImplementation(async (): Promise<boolean> => true);
  sendTemporaryMessageFromMain.mockReset();
  sendTemporaryMessageFromMain.mockImplementation(async (): Promise<TelegramWorkerTemporaryMessageResult> => ({
    messageId: 555,
    sentAt: 1_500,
  }));
  adDetectPublishHolder.current = null;
  adDetectStopping.current = false;
  inFlightReferencedAdCleanupTasks.clear();
  resetWorkerBotPermissions();
  antiRaidDispatchAbort.current = null;
});

describe("广告处置副作用", () => {
  test("回投主线程并携带待删消息 ID，删消息与播报均留给主线程", () => {
    const events: AdDetectedEvent[] = [];
    adDetectPublishHolder.current = (event: AdDetectedEvent): void => { events.push(event); };

    disposeAdSender({ bundle: bundle(), judged: bundle().entries, verdict: { isAd: true, reason: "引流加微信" } });

    expect(events).toEqual([{
      type: "adDetected",
      chatId: -1001,
      senderId: 7,
      isChannel: false,
      // 标签由 Worker 按冻结的元数据现算：有 username 时即 `@username`。
      label: "@spammer",
      meta: { firstName: "Spammer", lastName: "", username: "spammer" },
      reason: "引流加微信",
      // 判定依据的整串原样回投，供主线程写进命中样本；引用/回复上下文跟着各自那条消息走，不在判定文本里。
      messages: [
        { messageId: 11, type: "text", text: "加我", stickerSetName: undefined, replyTo: "在吗", quote: undefined },
        { messageId: 12, type: "text", text: "微信 xxx", stickerSetName: undefined, quote: undefined, replyTo: undefined },
      ],
      deleteMessageIds: [11, 12],
    }]);
    // 删消息与播报均留给主线程复核受保护身份与开关后执行，Worker 侧不提前删消息。
    expect(deleteMessages).not.toHaveBeenCalled();
    expect(sendTemporaryMessageFromMain).not.toHaveBeenCalled();
  });

  test("纯贴纸命中黑名单时样本标注 sticker 类型与 stickerSetName，不写入 text", () => {
    const events: AdDetectedEvent[] = [];
    adDetectPublishHolder.current = (event: AdDetectedEvent): void => { events.push(event); };
    const stickerBundle: AdMessageBundle = {
      ...bundle(),
      entries: [
        {
          messageId: 21,
          seq: 1,
          text: "",
          senderText: "",
          directText: "",
          isForwarded: false,
          isJoinName: false,
          receivedAt: 1_000,
          withinReferencedWarning: false,
          stickerSetName: "SpamStickerPack",
          stickerFileId: undefined,
          stickerFileUniqueId: undefined,
          imageFileId: undefined,
          imageFileUniqueId: undefined,
          customEmojiIds: undefined,
          quote: undefined,
          replyTo: undefined,
        },
      ],
    };

    disposeAdSender({
      bundle: stickerBundle,
      judged: stickerBundle.entries,
      verdict: { isAd: true, reason: "sticker_black_list:SpamStickerPack" },
    });

    expect(events[0]?.messages).toEqual([
      { messageId: 21, type: "sticker", text: undefined, stickerSetName: "SpamStickerPack", quote: undefined, replyTo: undefined },
    ]);
    expect(events[0]?.deleteMessageIds).toEqual([21]);
  });

  test("入群显示名称命中样本标注 join_name，无 messageId 时不写入 deleteMessageIds 且透传 triggeredByJoinName", () => {
    const events: AdDetectedEvent[] = [];
    adDetectPublishHolder.current = (event: AdDetectedEvent): void => { events.push(event); };
    const joinBundle: AdMessageBundle = {
      ...bundle(),
      entries: [
        {
          messageId: undefined,
          seq: 1,
          text: "日入过千 加V xxx",
          senderText: "日入过千 加V xxx",
          directText: "日入过千 加V xxx",
          isForwarded: false,
          isJoinName: true,
          receivedAt: 1_000,
          withinReferencedWarning: false,
          stickerSetName: undefined,
          stickerFileId: undefined,
          stickerFileUniqueId: undefined,
          imageFileId: undefined,
          imageFileUniqueId: undefined,
          customEmojiIds: undefined,
          quote: undefined,
          replyTo: undefined,
        },
      ],
    };

    disposeAdSender({
      bundle: joinBundle,
      judged: joinBundle.entries,
      verdict: { isAd: true, reason: "入群名称引流" },
      triggeredByJoinName: true,
    });

    expect(events).toEqual([{
      type: "adDetected",
      chatId: -1001,
      senderId: 7,
      isChannel: false,
      triggeredByJoinName: true,
      label: "@spammer",
      meta: { firstName: "Spammer", lastName: "", username: "spammer" },
      reason: "入群名称引流",
      messages: [
        { messageId: undefined, type: "join_name", text: "日入过千 加V xxx", stickerSetName: undefined, quote: undefined, replyTo: undefined },
      ],
      deleteMessageIds: [],
    }]);
  });

  test("无正文视觉媒体与图文条目按 type 分类输出，仅存在送检正文时写入 text，并仅透传非空归因包列表", () => {
    const events: AdDetectedEvent[] = [];
    adDetectPublishHolder.current = (event: AdDetectedEvent): void => { events.push(event); };
    const mediaBundle: AdMessageBundle = {
      ...bundle(),
      entries: [
        {
          messageId: 31,
          seq: 1,
          text: "",
          senderText: "",
          directText: "",
          isForwarded: false,
          isJoinName: false,
          receivedAt: 1_000,
          withinReferencedWarning: false,
          stickerSetName: undefined,
          stickerFileId: "sticker-file-1",
          stickerFileUniqueId: "sticker-uniq-1",
          imageFileId: undefined,
          imageFileUniqueId: undefined,
          customEmojiIds: undefined,
          quote: undefined,
          replyTo: undefined,
        },
        {
          messageId: 32,
          seq: 2,
          text: "",
          senderText: "",
          directText: "",
          isForwarded: false,
          isJoinName: false,
          receivedAt: 1_100,
          withinReferencedWarning: false,
          stickerSetName: undefined,
          stickerFileId: undefined,
          stickerFileUniqueId: undefined,
          imageFileId: "photo-file-1",
          imageFileUniqueId: "photo-uniq-1",
          customEmojiIds: undefined,
          quote: undefined,
          replyTo: undefined,
        },
        {
          messageId: 33,
          seq: 3,
          text: "Spammer 看图加我",
          senderText: "Spammer 看图加我",
          directText: "Spammer 看图加我",
          isForwarded: false,
          isJoinName: false,
          receivedAt: 1_200,
          withinReferencedWarning: false,
          stickerSetName: undefined,
          stickerFileId: undefined,
          stickerFileUniqueId: undefined,
          imageFileId: "photo-file-2",
          imageFileUniqueId: "photo-uniq-2",
          customEmojiIds: undefined,
          quote: undefined,
          replyTo: undefined,
        },
        {
          messageId: 34,
          seq: 4,
          text: "",
          senderText: "",
          directText: "",
          isForwarded: false,
          isJoinName: false,
          receivedAt: 1_300,
          withinReferencedWarning: false,
          stickerSetName: undefined,
          stickerFileId: undefined,
          stickerFileUniqueId: undefined,
          imageFileId: undefined,
          imageFileUniqueId: undefined,
          customEmojiIds: ["emoji-1"],
          quote: undefined,
          replyTo: undefined,
        },
        {
          messageId: 35,
          seq: 5,
          text: "Spammer 🔥",
          senderText: "Spammer 🔥",
          directText: "Spammer 🔥",
          isForwarded: false,
          isJoinName: false,
          receivedAt: 1_400,
          withinReferencedWarning: false,
          stickerSetName: undefined,
          stickerFileId: undefined,
          stickerFileUniqueId: undefined,
          imageFileId: undefined,
          imageFileUniqueId: undefined,
          customEmojiIds: ["emoji-2"],
          quote: undefined,
          replyTo: undefined,
        },
      ],
    };

    disposeAdSender({
      bundle: mediaBundle,
      judged: mediaBundle.entries,
      verdict: {
        isAd: true,
        reason: "图片与表情引流",
        adStickerPacks: ["AdStickerPack"],
        adEmojiPacks: ["AdEmojiPack"],
      },
    });
    expect(events[0]?.messages).toEqual([
      { messageId: 31, type: "sticker", text: undefined, stickerSetName: undefined, quote: undefined, replyTo: undefined },
      { messageId: 32, type: "photo", text: undefined, stickerSetName: undefined, quote: undefined, replyTo: undefined },
      { messageId: 33, type: "photo", text: "Spammer 看图加我", stickerSetName: undefined, quote: undefined, replyTo: undefined },
      { messageId: 34, type: "custom_emoji", text: undefined, stickerSetName: undefined, quote: undefined, replyTo: undefined },
      { messageId: 35, type: "text", text: "Spammer 🔥", stickerSetName: undefined, quote: undefined, replyTo: undefined },
    ]);
    expect(events[0]?.deleteMessageIds).toEqual([31, 32, 33, 34, 35]);
    expect(events[0]?.adStickerPacks).toEqual(["AdStickerPack"]);
    expect(events[0]?.adEmojiPacks).toEqual(["AdEmojiPack"]);

    disposeAdSender({
      bundle: mediaBundle,
      judged: mediaBundle.entries,
      verdict: {
        isAd: true,
        reason: "空归因数组不透传",
        adStickerPacks: [],
        adEmojiPacks: [],
      },
    });
    expect("adStickerPacks" in (events[1] ?? {})).toBeFalse();
    expect("adEmojiPacks" in (events[1] ?? {})).toBeFalse();
  });

  test("播报标签按冻结的元数据与本进程氛围现算：频道念标题，缺名字时按氛围兜底", async () => {
    const { atmosphereState } = await import("../../../packages/cache/workers/antiRaid/atmosphere");
    const events: AdDetectedEvent[] = [];
    adDetectPublishHolder.current = (event: AdDetectedEvent): void => { events.push(event); };
    const anonymous: AdMessageBundle = { ...bundle(), meta: { firstName: "", lastName: "", username: "" } };
    const channel: AdMessageBundle = {
      ...bundle(),
      key: "-1001:-1005",
      senderId: -1005,
      isChannel: true,
      meta: { firstName: "广告频道", lastName: "", username: "" },
    };
    atmosphereState.current = "plain";
    try {
      disposeAdSender({ bundle: anonymous, judged: anonymous.entries, verdict: { isAd: true, reason: "" } });
      disposeAdSender({ bundle: channel, judged: channel.entries, verdict: { isAd: true, reason: "" } });
    } finally {
      atmosphereState.current = null;
    }

    expect(events.map((event: AdDetectedEvent): string => event.label)).toEqual([
      ATMOSPHERE_TEXTS.plain.NOTICE_TEXTS.unknownUser,
      "广告频道",
    ]);
  });

  test("样本只记模型真正读过的那一份，待删消息 ID 取判定依据与现场的并集", () => {
    const live: AdMessageBundle = bundle();
    // 送检那一刻定格的两条。
    const judged = [...live.entries];
    // 判定往返期间发生的两件事：同一个人又发了一条（并进活对象），而最早那条
    // 被单 key 条数/字符预算挤出了当前上下文。
    live.entries = [
      {
        messageId: 12,
        seq: 2,
        text: "微信 xxx",
        senderText: "微信 xxx",
        directText: "微信 xxx",
        isForwarded: false,
        isJoinName: false,
        receivedAt: 1_100,
        withinReferencedWarning: false,
        stickerSetName: undefined,
        stickerFileId: undefined,
        stickerFileUniqueId: undefined,
        imageFileId: undefined,
        imageFileUniqueId: undefined,
        customEmojiIds: undefined,
        quote: undefined,
        replyTo: undefined,
      },
      {
        messageId: 13,
        seq: 3,
        text: "带你上岸",
        senderText: "带你上岸",
        directText: "带你上岸",
        isForwarded: false,
        isJoinName: false,
        receivedAt: 1_200,
        withinReferencedWarning: false,
        stickerSetName: undefined,
        stickerFileId: undefined,
        stickerFileUniqueId: undefined,
        imageFileId: undefined,
        imageFileUniqueId: undefined,
        customEmojiIds: undefined,
        quote: undefined,
        replyTo: undefined,
      },
    ];

    const events: AdDetectedEvent[] = [];
    adDetectPublishHolder.current = (event: AdDetectedEvent): void => { events.push(event); };
    disposeAdSender({ bundle: live, judged, verdict: { isAd: true, reason: "引流" } });

    // 样本是模型读过的那两条（11、12），不含它没读过的 13。
    expect(events[0]?.messages.map((message) => message.messageId)).toEqual([11, 12]);
    // 待删列表取两边的并集：来自现场的 13 与来自已被裁掉的判定依据的 11。
    expect(events[0]?.deleteMessageIds).toEqual([11, 12, 13]);
    expect(deleteMessages).not.toHaveBeenCalled();
  });

  test("被挤出上下文、从没判过的消息也并入待删消息 ID 列表", () => {
    const live: AdMessageBundle = bundle();
    // 爆发式刷屏：上限撑满时只剩没判过的可丢，正文不留但 id 转存下来。
    live.pendingDeleteIds = [
      { messageId: 9, seq: 1, receivedAt: 1_000 },
      { messageId: 10, seq: 2, receivedAt: 1_001 },
    ];

    const events: AdDetectedEvent[] = [];
    adDetectPublishHolder.current = (event: AdDetectedEvent): void => { events.push(event); };
    disposeAdSender({ bundle: live, judged: live.entries, verdict: { isAd: true, reason: "引流" } });

    // 转存的 id 并入回投给主线程的待删集合。
    expect(events[0]?.deleteMessageIds).toEqual([11, 12, 9, 10]);
    expect(deleteMessages).not.toHaveBeenCalled();
  });

  test("待删并集超过单次接口上限时完整随事件回投，引用警告清理在 Worker 侧分片删除", async () => {
    const live: AdMessageBundle = bundle();
    // 爆发式刷屏攒出的待删 id 可以超过 TELEGRAM_DELETE_MESSAGES_BATCH_MAX（见 AD_DETECT_MAX_PENDING_DELETE_IDS）。
    live.pendingDeleteIds = Array.from(
      { length: 150 },
      (_value, index) => ({ messageId: 1_000 + index, seq: index + 1, receivedAt: 1_000 + index })
    );

    const events: AdDetectedEvent[] = [];
    adDetectPublishHolder.current = (event: AdDetectedEvent): void => { events.push(event); };
    const totalIds: number = live.pendingDeleteIds.length + live.entries.length;
    disposeAdSender({ bundle: live, judged: live.entries, verdict: { isAd: true, reason: "引流" } });

    expect(events[0]?.deleteMessageIds).toHaveLength(totalIds);
    expect(deleteMessages).not.toHaveBeenCalled();

    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough: 2_000,
    });
    await Promise.allSettled([...inFlightReferencedAdCleanupTasks]);

    // deleteMessages 只有整体成败，并集按 TELEGRAM_DELETE_MESSAGES_BATCH_MAX 分片。
    expect(deleteMessages).toHaveBeenCalledTimes(2);
    expect((deleteMessages.mock.calls[0]?.[1] as number[]).length).toBe(TELEGRAM_DELETE_MESSAGES_BATCH_MAX);
    expect((deleteMessages.mock.calls[1]?.[1] as number[]).length).toBe(totalIds - TELEGRAM_DELETE_MESSAGES_BATCH_MAX);
  });

  test("已确证没有删消息权限时，命中事件照常回投主线程，尾随与引用清理跳过删除请求", async (): Promise<void> => {
    const events: AdDetectedEvent[] = [];
    adDetectPublishHolder.current = (event: AdDetectedEvent): void => {
      events.push(event);
    };
    applyBotPermissionsChange(-1001, {
      canRestrictMembers: true,
      canDeleteMessages: false,
    });

    const live: AdMessageBundle = bundle();
    disposeAdSender({
      bundle: live,
      judged: live.entries,
      verdict: { isAd: true, reason: "引流" },
    });
    deleteStragglerAdMessage(-1001, 99);
    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough: 555,
    });
    await Promise.allSettled([...inFlightReferencedAdCleanupTasks]);

    expect(events).toHaveLength(1);
    expect(events[0]?.deleteMessageIds).toEqual([11, 12]);
    expect(deleteMessages).not.toHaveBeenCalled();
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(errorLogs).toContainEqual([
      "Ad disposal skipped deleting messages; the bot is known to lack can_delete_messages there.",
      { chatId: -1001, messageCount: expect.any(Number) },
    ]);
  });

  test("引用广告批量删除明确失败时只汇总一条权限诊断", async (): Promise<void> => {
    deleteMessages.mockImplementation(async (): Promise<boolean> => false);

    const live: AdMessageBundle = bundle();
    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough: 555,
    });
    await Promise.allSettled([...inFlightReferencedAdCleanupTasks]);

    expect(deleteMessages).toHaveBeenCalledTimes(1);
    expect(errorLogs).toContainEqual([
      expect.stringContaining("Ad disposal could not delete message batches"),
      { chatId: -1001, failedBatchCount: 1, messageCount: 2 },
    ]);
  });

  test("回投通道已关闭时直接放弃，不删消息也不播报，只记一行错误日志", () => {
    disposeAdSender({ bundle: bundle(), judged: bundle().entries, verdict: { isAd: true, reason: "卖号" } });
    expect(errorLogs).toEqual([[
      expect.stringContaining("main-thread channel is closed"),
      { chatId: -1001, senderId: 7 },
    ]]);
    // 主线程无法复核受保护身份与开关时绝不提前删消息。
    expect(deleteMessages).not.toHaveBeenCalled();
    expect(sendTemporaryMessageFromMain).not.toHaveBeenCalled();
  });

  test("引用类广告第一次只公开警告并清消息，文案不泄露五分钟升级窗口", async () => {
    const live: AdMessageBundle = bundle();
    const result: TelegramWorkerTemporaryMessageResult | undefined =
      await warnReferencedAdSender(live);
    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough:
        result !== undefined && "messageId" in result
          ? result.messageId
          : Number.NEGATIVE_INFINITY,
    });

    const warning: string = ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adReferenceWarning("@spammer");
    expect(warning).not.toContain("五分钟");
    expect(warning).not.toContain("5 分钟");
    expect(sendTemporaryMessageFromMain).toHaveBeenCalledWith({
      purpose: "adWarning",
      chatId: -1001,
      identityId: 7,
      text: warning,
    });
    expect(result).toEqual({ messageId: 555, sentAt: 1_500 });
    expect(deleteMessages.mock.calls[0]?.[1]).toEqual([11, 12]);
    expect(adDetectPublishHolder.current).toBeNull();
  });

  test("公开警告发送失败时不上报成功，消息清理由队列按当前状态决定", async () => {
    sendTemporaryMessageFromMain.mockImplementationOnce(
      async (): Promise<undefined> => undefined
    );

    expect(await warnReferencedAdSender(bundle())).toBeUndefined();
    expect(deleteMessages).not.toHaveBeenCalled();
  });

  test("第一次清理按群内消息顺序截断，不误删发送回执落定前的警告后回复", () => {
    const live: AdMessageBundle = bundle();
    live.entries.push({
      messageId: 556,
      seq: 3,
      text: "警告后回复",
      senderText: "警告后回复",
      directText: "警告后回复",
      isForwarded: false,
      isJoinName: false,
      // 本机时间早于发送回执也不影响 Telegram 群内的权威消息顺序。
      receivedAt: 1_400,
      withinReferencedWarning: true,
      stickerSetName: undefined,
      stickerFileId: undefined,
      stickerFileUniqueId: undefined,
      imageFileId: undefined,
      imageFileUniqueId: undefined,
      customEmojiIds: undefined,
      quote: undefined,
      replyTo: undefined,
    });
    live.pendingDeleteIds = [
      { messageId: 10, seq: 1, receivedAt: 1_000 },
      { messageId: 557, seq: 4, receivedAt: 4_000 },
    ];

    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries.slice(0, 2),
      messageIdThrough: 555,
    });

    expect(deleteMessages.mock.calls[0]?.[1]).toEqual([11, 12, 10]);
  });

  test("慢删除在独立有界集合结算，不扣住警告发送或分类 key", async () => {
    let resolveDelete!: (deleted: boolean) => void;
    deleteMessages.mockImplementationOnce((): Promise<boolean> =>
      new Promise<boolean>((resolve: (deleted: boolean) => void): void => {
        resolveDelete = resolve;
      }));
    const live: AdMessageBundle = bundle();

    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough: 555,
    });

    expect(inFlightReferencedAdCleanupTasks.size).toBe(1);
    expect(await warnReferencedAdSender(live)).toEqual({
      messageId: 555,
      sentAt: 1_500,
    });
    resolveDelete(true);
    await Bun.sleep(0);
    expect(inFlightReferencedAdCleanupTasks.size).toBe(0);
  });

  test("引用广告清理任务达到硬顶后拒绝新增，不让 Promise 集合无限增长", (): void => {
    for (
      let index: number = 0;
      index < AD_DETECT_MAX_IN_FLIGHT;
      index++
    ) {
      inFlightReferencedAdCleanupTasks.add(Promise.resolve());
    }

    const live: AdMessageBundle = bundle();
    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough: 555,
    });

    expect(inFlightReferencedAdCleanupTasks.size).toBe(
      AD_DETECT_MAX_IN_FLIGHT
    );
    expect(deleteMessages).not.toHaveBeenCalled();
    expect(errorLogs).toContainEqual([
      "Ad detection skipped deleting referenced-ad messages; the cleanup task ceiling is full.",
      { chatId: -1001, senderId: 7, skippedCount: 2 },
    ]);
  });

  test("引用广告清理异常被统一记录，并在结算后释放任务槽位", async (): Promise<void> => {
    const failure: Error = new Error("delete unavailable");
    deleteMessages.mockRejectedValueOnce(failure);
    const live: AdMessageBundle = bundle();

    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough: 555,
    });
    const tasks: Promise<void>[] = [...inFlightReferencedAdCleanupTasks];
    await Promise.allSettled(tasks);
    await Bun.sleep(0);

    expect(errorLogs).toContainEqual([
      "Unexpected error while deleting referenced ad messages:",
      { chatId: -1001, senderId: 7 },
      failure,
    ]);
    expect(inFlightReferencedAdCleanupTasks.size).toBe(0);
  });

  test("antiRaidDispatchSignal 触发后停止接纳新的引用广告清理任务", () => {
    antiRaidDispatchAbort.current = new AbortController();
    antiRaidDispatchAbort.current.abort(new DOMException("draining", "AbortError"));
    const live: AdMessageBundle = bundle();

    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough: 555,
    });

    expect(inFlightReferencedAdCleanupTasks.size).toBe(0);
    expect(deleteMessages).not.toHaveBeenCalled();
  });

  test("多批删除在首批执行期间收到停机取消信号时跳过剩余批次、不记误报且由 drainReferencedAdCleanupTasks 等待结算", async () => {
    const live: AdMessageBundle = bundle();
    live.pendingDeleteIds = Array.from(
      { length: 150 },
      (_value, index) => ({ messageId: 1_000 + index, seq: index + 1, receivedAt: 1_000 + index })
    );
    let resolveFirstBatch!: (deleted: boolean) => void;
    deleteMessages.mockImplementationOnce((): Promise<boolean> =>
      new Promise<boolean>((resolve: (deleted: boolean) => void): void => {
        resolveFirstBatch = resolve;
      }));

    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough: 2_000,
    });
    expect(inFlightReferencedAdCleanupTasks.size).toBe(1);
    expect(deleteMessages).toHaveBeenCalledTimes(1);

    let drained: boolean = false;
    const drainPromise: Promise<void> = drainReferencedAdCleanupTasks().then((): void => {
      drained = true;
    });
    await Bun.sleep(0);
    expect(drained).toBeFalse();

    antiRaidDispatchAbort.current!.abort(new DOMException("draining", "AbortError"));
    resolveFirstBatch(false);
    await drainPromise;

    expect(drained).toBeTrue();
    expect(inFlightReferencedAdCleanupTasks.size).toBe(0);
    // 首批结束后检测到已取消，不再派发第二批，也不输出权限不足误报。
    expect(deleteMessages).toHaveBeenCalledTimes(1);
    expect(errorLogs).toEqual([]);
  });

  test("删除请求因停机取消抛出 AbortError 时静默释放槽位，不记错误日志", async () => {
    deleteMessages.mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    const live: AdMessageBundle = bundle();

    deleteReferencedAdMessages({
      bundle: live,
      judged: live.entries,
      messageIdThrough: 555,
    });
    await drainReferencedAdCleanupTasks();

    expect(inFlightReferencedAdCleanupTasks.size).toBe(0);
    expect(errorLogs).toEqual([]);
  });

  test("deleteStragglerAdMessage 正常执行、在停机取消后停止派发并记录非取消异常", async () => {
    deleteStragglerAdMessage(-1001, 88);
    expect(deleteMessage).toHaveBeenCalledWith(-1001, 88, { kind: "guard-api" });

    const failure: Error = new Error("straggler delete failed");
    deleteMessage.mockRejectedValueOnce(failure);
    deleteStragglerAdMessage(-1001, 89);
    await Bun.sleep(0);
    expect(errorLogs).toContainEqual([
      "Unexpected error while deleting straggler ad message:",
      { chatId: -1001, messageId: 89 },
      failure,
    ]);

    deleteMessage.mockClear();
    antiRaidDispatchAbort.current = new AbortController();
    antiRaidDispatchAbort.current.abort(new DOMException("draining", "AbortError"));
    deleteStragglerAdMessage(-1001, 90);
    expect(deleteMessage).not.toHaveBeenCalled();
  });

});
