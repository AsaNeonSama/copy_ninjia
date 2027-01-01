/**
 * 主线程消息 ingress（antiRaid/updateIngress.ts）里广告候选投递结果的边沿日志：Worker 重建或已放弃
 * 自愈期间每条开着广告检测的群消息都会被拒，错误只在由收转拒时记一行，恢复只在由拒转收时记一行。
 *
 * 候选构建与临时免检累计整层替换成夹具，本文件只看 ingress 怎样按 postAntiRaid 的结果切换日志状态；
 * 入群守卫开关的投递边界见 joinGuardSwitch.test.ts。
 */

import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { loggerStub } from "../helpers/loggerMock";
import { botPermissions } from "../helpers/botPermissions";
import type { Message } from "grammy/types";
import type { AdCandidateMessage, AdDetectionMessageContext } from "../../packages/types/antiRaid/adDetect";
import type { AntiRaidWorkerMessage } from "../../packages/types/antiRaid/protocol";
import type { ChatState } from "../../packages/types/chatState";

const CHAT_ID: number = -1001;
const BOT_ID: number = 999;

/** postAntiRaid 的返回值；false 模拟 Worker 正在重建或已放弃重建。 */
const delivery: { accepts: boolean } = { accepts: true };
/** 每次投递尝试按顺序记下，不论 Worker 收没收。 */
const attemptedPosts: AntiRaidWorkerMessage[] = [];
/** 记录广告检测阶段调用顺序，验证永久白名单短路与非白名单先累计后构建候选的顺序。 */
const adPipelineOrder: string[] = [];
const loggerLog = mock((..._args: unknown[]): void => {});
const loggerError = mock((..._args: unknown[]): void => {});

mock.module("../../packages/infra/logger", () => ({
  logger: loggerStub({ info: loggerLog, error: loggerError }),
}));
mock.module("../../packages/antiRaid/workerBridge/controller", () => ({
  postAntiRaid: (message: AntiRaidWorkerMessage): boolean => {
    attemptedPosts.push(message);
    return delivery.accepts;
  },
}));
mock.module("../../packages/antiRaid/adCandidate", () => ({
  adDetectionSenderId: (message: Message): number | undefined => message.from?.id,
  buildJoinAdCandidate: (): undefined => undefined,
  buildAdCandidate: ({ message, now, senderId }: AdDetectionMessageContext): AdCandidateMessage => {
    adPipelineOrder.push(`build:${senderId}:${message.message_id}`);
    return {
      type: "adCandidate",
      chatId: message.chat.id,
      senderId,
      messageId: message.message_id,
      observedAt: now,
      text: message.text ?? "",
      firstName: message.from?.first_name ?? "",
      lastName: "",
      username: "",
      isChannel: false,
      isForwarded: false,
      blocked: false,
      justJoined: false,
      linkUrls: undefined,
      stickerSetName: undefined,
      stickerFileId: undefined,
      stickerFileUniqueId: undefined,
      imageFileId: undefined,
      imageFileUniqueId: undefined,
      customEmojiIds: undefined,
      sampleQuote: undefined,
      sampleReplyTo: undefined,
    };
  },
}));
mock.module("../../packages/antiRaid/temporaryAdBypass", () => ({
  recordEligibleTemporaryAdBypassActivity: ({ message, senderId }: AdDetectionMessageContext): boolean => {
    adPipelineOrder.push(`record:${senderId}:${message.message_id}`);
    return false;
  },
}));

const { handleAntiRaidMessageIngress } = await import("../../packages/antiRaid/updateIngress");
const { adCandidatePostRejected } = await import("../../packages/cache/main/antiRaid/proxy");
const { identityPolicyCache } = await import("../../packages/cache/main/identityStorage");
const { SUPER_ADMIN_USER_ID } = await import("../../packages/config/bot");
const { DEFAULT_WHITELIST_PERMISSIONS } = await import("../../packages/consts/whitelist");
const { getChatState, getOrCreateChatState } = await import("../../packages/infra/chatStateStorage");

/** 一条开着广告检测的超级群里的普通文本消息；只有 message_id 逐条不同。 */
function ingest(
  messageId: number,
  chatId: number = CHAT_ID,
  senderId: number = 42
): boolean | Promise<boolean> {
  return handleAntiRaidMessageIngress({
    chat: { id: chatId, type: "supergroup", title: "群" },
    message_id: messageId,
    date: 1,
    from: { id: senderId, is_bot: false, first_name: "Zako" },
    text: "普通群消息",
  } as Message, BOT_ID, getChatState(chatId));
}

/** 已尝试投递的广告候选 message_id，按投递顺序。 */
function attemptedCandidateIds(): number[] {
  const ids: number[] = [];
  for (const message of attemptedPosts) {
    if (message.type === "adCandidate") ids.push(message.messageId);
  }
  return ids;
}

beforeEach((): void => {
  delivery.accepts = true;
  attemptedPosts.length = 0;
  adPipelineOrder.length = 0;
  identityPolicyCache.clear();
  loggerLog.mockClear();
  loggerError.mockClear();
  adCandidatePostRejected.current = false;
  const chatState: ChatState = getOrCreateChatState(CHAT_ID);
  // 已确证的管理员群：ingress 走同步快路径，不现查权限。
  chatState.botPermissions = botPermissions();
  chatState.isAdDetectEnabled = true;
});

describe("广告候选被 Worker 拒收的边沿日志", () => {
  test("一直被收下时不记日志，状态保持在接收", () => {
    for (const messageId of [1, 2, 3]) expect(ingest(messageId)).toBe(false);

    expect(attemptedCandidateIds()).toEqual([1, 2, 3]);
    expect(loggerError).not.toHaveBeenCalled();
    expect(loggerLog).not.toHaveBeenCalled();
    expect(adCandidatePostRejected.current).toBeFalse();
  });

  test("连续拒收只记一次错误，恢复后记一次恢复，再次拒收重新记一次错误", () => {
    delivery.accepts = false;
    for (const messageId of [1, 2, 3]) ingest(messageId);

    expect(loggerError).toHaveBeenCalledTimes(1);
    // 只点名第一条被拒候选所在的群；两个参数（静态摘要 + 结构化上下文），不带错误对象。
    expect(loggerError.mock.calls[0]).toEqual([
      expect.stringContaining("rejected an ad detection candidate"),
      { chatId: CHAT_ID },
    ]);
    expect(loggerLog).not.toHaveBeenCalled();
    expect(adCandidatePostRejected.current).toBeTrue();

    delivery.accepts = true;
    for (const messageId of [4, 5]) ingest(messageId);

    expect(loggerLog).toHaveBeenCalledTimes(1);
    expect(loggerLog.mock.calls[0]).toEqual([expect.any(String)]);
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(adCandidatePostRejected.current).toBeFalse();

    delivery.accepts = false;
    for (const messageId of [6, 7]) ingest(messageId);

    expect(loggerError).toHaveBeenCalledTimes(2);
    expect(loggerLog).toHaveBeenCalledTimes(1);
    expect(adCandidatePostRejected.current).toBeTrue();
    // 日志静默不影响投递：每条候选都照样尝试投出，被拒的只是丢掉。
    expect(attemptedCandidateIds()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("拒收状态跨群共用：别的群的拒收不再重复记错误，任一群被收下即恢复", () => {
    const otherChatId: number = -1002;
    const otherState: ChatState = getOrCreateChatState(otherChatId);
    otherState.botPermissions = botPermissions();
    otherState.isAdDetectEnabled = true;
    delivery.accepts = false;
    ingest(1);
    ingest(2, otherChatId);

    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0]).toEqual([
      expect.stringContaining("rejected an ad detection candidate"),
      { chatId: CHAT_ID },
    ]);

    delivery.accepts = true;
    ingest(3, otherChatId);
    expect(loggerLog).toHaveBeenCalledTimes(1);
    expect(adCandidatePostRejected.current).toBeFalse();
  });

  test("永久白名单在前置短路跳过累计与候选构建，非永久白名单严格保持先累计后构建候选顺序", () => {
    const whitelistedId: number = 777;
    identityPolicyCache.set(whitelistedId, {
      whitelist: {
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: "Vip", lastName: "", username: "" },
      },
      blocklist: null,
      temporaryAdBypass: null,
    });
    const temporaryBypassId: number = 888;
    identityPolicyCache.set(temporaryBypassId, {
      whitelist: null,
      blocklist: null,
      temporaryAdBypass: {
        adBypass: true,
        adBypassGrantedAt: 1_000,
        qualifiedDays: 1,
        sendCount: 11,
        countedAt: 1_000,
        qualifiedAt: 1_000,
      },
    });

    expect(ingest(1, CHAT_ID, SUPER_ADMIN_USER_ID)).toBe(false);
    expect(ingest(2, CHAT_ID, whitelistedId)).toBe(false);
    expect(adPipelineOrder).toEqual([]);
    expect(attemptedCandidateIds()).toEqual([]);

    expect(ingest(3, CHAT_ID, 42)).toBe(false);
    expect(ingest(4, CHAT_ID, temporaryBypassId)).toBe(false);
    expect(adPipelineOrder).toEqual([
      "record:42:3",
      "build:42:3",
      `record:${temporaryBypassId}:4`,
      `build:${temporaryBypassId}:4`,
    ]);
    expect(attemptedCandidateIds()).toEqual([3, 4]);
  });

  test("广告检测与防刷屏双开时单条群消息仅读取一次合并身份 LRU 并正确透传豁免、频道马甲与冷缺失语义", () => {
    const chatState: ChatState = getOrCreateChatState(CHAT_ID);
    chatState.isFloodControlEnabled = true;

    const normalUserId: number = 420;
    const floodExemptWhitelistId: number = 421;
    const nonFloodWhitelistId: number = 422;
    const coldMissUserId: number = 423;
    const otherHotUserId: number = 424;

    identityPolicyCache.set(normalUserId, {
      whitelist: null,
      blocklist: null,
      temporaryAdBypass: null,
    });
    identityPolicyCache.set(otherHotUserId, {
      whitelist: null,
      blocklist: null,
      temporaryAdBypass: null,
    });
    identityPolicyCache.set(floodExemptWhitelistId, {
      whitelist: {
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: "Vip", lastName: "", username: "" },
      },
      blocklist: null,
      temporaryAdBypass: null,
    });
    identityPolicyCache.set(nonFloodWhitelistId, {
      whitelist: {
        permissions: {
          ...DEFAULT_WHITELIST_PERMISSIONS,
          isCanBypassFloodControl: false,
        },
        meta: { firstName: "NoFloodExempt", lastName: "", username: "" },
      },
      blocklist: null,
      temporaryAdBypass: null,
    });

    const getSpy: ReturnType<typeof spyOn> = spyOn(identityPolicyCache, "get");
    try {
      // 1. 普通已预热用户：单次 LRU 读取共享给广告检测与防刷屏，且刷新该条目的 LRU 热度。
      getSpy.mockClear();
      attemptedPosts.length = 0;
      expect(ingest(10, CHAT_ID, normalUserId)).toBe(false);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy).toHaveBeenCalledWith(normalUserId);
      expect(attemptedPosts.map((msg: AntiRaidWorkerMessage): string => msg.type)).toEqual([
        "adCandidate",
        "floodCandidate",
      ]);

      // 2. 拥有 isCanBypassFloodControl 的永久白名单用户：单次 LRU 读取同时短路广告与刷屏。
      getSpy.mockClear();
      attemptedPosts.length = 0;
      expect(ingest(11, CHAT_ID, floodExemptWhitelistId)).toBe(false);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(attemptedPosts).toEqual([]);

      // 3. 永久白名单但关闭 isCanBypassFloodControl：单次 LRU 读取短路广告，照常投递 floodCandidate。
      getSpy.mockClear();
      attemptedPosts.length = 0;
      expect(ingest(12, CHAT_ID, nonFloodWhitelistId)).toBe(false);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(attemptedPosts.map((msg: AntiRaidWorkerMessage): string => msg.type)).toEqual([
        "floodCandidate",
      ]);

      // 4. 冷缺失用户：单次 LRU 未命中同时复用给防刷屏，不产生二次查找，按非白名单投递两路候选。
      getSpy.mockClear();
      attemptedPosts.length = 0;
      expect(ingest(13, CHAT_ID, coldMissUserId)).toBe(false);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(attemptedPosts.map((msg: AntiRaidWorkerMessage): string => msg.type)).toEqual([
        "adCandidate",
        "floodCandidate",
      ]);

      // 5. 超级管理员：零 LRU 读取，同时短路广告与防刷屏。
      getSpy.mockClear();
      attemptedPosts.length = 0;
      expect(ingest(14, CHAT_ID, SUPER_ADMIN_USER_ID)).toBe(false);
      expect(getSpy).not.toHaveBeenCalled();
      expect(attemptedPosts).toEqual([]);

      // 6. 频道马甲与匿名管理员：不投递 floodCandidate。
      getSpy.mockClear();
      attemptedPosts.length = 0;
      expect(handleAntiRaidMessageIngress({
        chat: { id: CHAT_ID, type: "supergroup", title: "群" },
        message_id: 15,
        date: 1,
        from: { id: 136_817_688, is_bot: true, first_name: "Channel" },
        sender_chat: { id: -500, type: "channel", title: "马甲频道" },
        text: "频道发言",
      } as Message, BOT_ID, chatState)).toBe(false);
      expect(attemptedPosts.some(
        (msg: AntiRaidWorkerMessage): boolean => msg.type === "floodCandidate"
      )).toBeFalse();

      attemptedPosts.length = 0;
      expect(handleAntiRaidMessageIngress({
        chat: { id: CHAT_ID, type: "supergroup", title: "群" },
        message_id: 16,
        date: 1,
        from: { id: 108_796_8824, is_bot: true, first_name: "GroupAnonymousBot" },
        sender_chat: { id: CHAT_ID, type: "supergroup", title: "群" },
        text: "匿名管理员发言",
      } as Message, BOT_ID, chatState)).toBe(false);
      expect(attemptedPosts.some(
        (msg: AntiRaidWorkerMessage): boolean => msg.type === "floodCandidate"
      )).toBeFalse();
    } finally {
      getSpy.mockRestore();
    }
  });
});
