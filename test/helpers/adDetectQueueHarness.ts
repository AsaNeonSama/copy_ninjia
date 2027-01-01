/**
 * 广告检测队列测试共用的模块替身、管理员与自定义表情查询夹具及逐用例复位。
 */

import { mock } from "bun:test";
import type { Sticker } from "grammy/types";
import { loggerStub } from "./loggerMock";
import { defaultAdDetectConfigCache } from "../../packages/cache/perThread/config";
import type { AdPackBlacklistKind } from "../../packages/types/adPackBlacklist";
import type { AdCandidateMessage } from "../../packages/types/antiRaid";
import type { AdVerdict } from "../../packages/types/antiRaid/adDetect";
import type {
  TelegramApi,
  TelegramWorkerTemporaryMessageResult,
} from "../../packages/types/telegramWorker";

export const classifyAdText = mock(async (_text: string): Promise<AdVerdict | null> => ({ isAd: false, reason: "" }));
export const disposeAdSender = mock((..._args: unknown[]): void => {});
let warningNow: number = 1_000;
export const warnReferencedAdSender = mock(async (): Promise<TelegramWorkerTemporaryMessageResult | undefined> => ({
  messageId: 555,
  sentAt: warningNow,
}));
export const deleteReferencedAdMessages = mock((..._args: unknown[]): void => {});
export const deleteStragglerAdMessage = mock((_chatId: number, _messageId: number): void => {});
export const classifiedTexts: string[] = [];
export const classifiedFacts: boolean[] = [];
/** 各群的管理员集合；undefined 表示缓存未命中，freshAdminIds 据此返回 undefined。 */
export const cachedAdmins: Map<number, Set<number>> = new Map<number, Set<number>>();
export const fetchedAdmins: Map<number, Set<number>> = new Map<number, Set<number>>();
export const fetchAdminIds = mock(async (chatId: number): Promise<Set<number>> => {
  const admins: Set<number> | undefined = fetchedAdmins.get(chatId);
  if (!admins) throw new Error("admin fetch failed");
  return admins;
});

export const errorLogs: string[] = [];
mock.module("../../packages/infra/logger", () => ({
  logger: loggerStub({ error(message: unknown): void { errorLogs.push(String(message)); } }),
}));
mock.module("../../packages/workers/antiRaid/adDetect/classifier", () => ({
  classifyAdText: async (params: { text: string; justJoined: boolean }): Promise<AdVerdict | null> => {
    classifiedTexts.push(params.text);
    classifiedFacts.push(params.justJoined);
    return classifyAdText(params.text);
  },
}));
/** 迟到警告的定向撤回：verdict 直接走 infra/telegram 的 deleteMessage。 */
export const deleteMessage = mock(async (..._args: unknown[]): Promise<boolean> => true);
export const getCustomEmojiStickers = mock(async (_ids: readonly string[]): Promise<Sticker[]> => []);
export const adBlacklistFixture: Readonly<Record<AdPackBlacklistKind, Set<string>>> = {
  sticker: new Set<string>(),
  emoji: new Set<string>(),
};
export const requestMatchAdPackBlacklist = mock(
  async (kind: AdPackBlacklistKind, packs: readonly string[]): Promise<string | null> => {
    const blocked: ReadonlySet<string> = adBlacklistFixture[kind];
    for (const pack of packs) {
      if (blocked.has(pack)) return pack;
    }
    return null;
  }
);
mock.module("../../packages/workers/antiRaid/mainThreadRequests", () => ({
  requestMatchAdPackBlacklist,
}));
const realTelegram = await import("../../packages/infra/telegram");
const mockedTelegramApi: TelegramApi = {
  ...realTelegram.telegramApi,
  getCustomEmojiStickers,
};
mock.module("../../packages/infra/telegram", () => ({
  ...realTelegram,
  deleteMessage,
  telegramApi: mockedTelegramApi,
}));
mock.module("../../packages/workers/antiRaid/adDetect/disposal", () => ({
  disposeAdSender,
  warnReferencedAdSender,
  deleteReferencedAdMessages,
  deleteStragglerAdMessage,
}));
mock.module("../../packages/workers/antiRaid/adminCache", () => ({
  freshAdminIds: (chatId: number): Set<number> | undefined => cachedAdmins.get(chatId),
  freshHumanAdminIds: (chatId: number): Set<number> | undefined => cachedAdmins.get(chatId),
  fetchAdminIds,
  // 三态契约的替身；真实现由 test/workers/antiRaid/adminCache.test.ts 钉住。
  isChatAdmin: async (chatId: number, userId: number): Promise<boolean | undefined> => {
    const cached: Set<number> | undefined = cachedAdmins.get(chatId);
    if (cached !== undefined) return cached.has(userId);
    try {
      return (await fetchAdminIds(chatId)).has(userId);
    } catch {
      return undefined;
    }
  },
  isChatHumanAdmin: async (chatId: number, userId: number): Promise<boolean | undefined> => {
    const cached: Set<number> | undefined = cachedAdmins.get(chatId);
    if (cached !== undefined) return cached.has(userId);
    try {
      return (await fetchAdminIds(chatId)).has(userId);
    } catch {
      return undefined;
    }
  },
}));

export function setAdDetectWarningNow(value: number): void {
  warningNow = value;
}

/** 默认空姓名用于单独验证正文、引用与队列语义；姓名用例显式传入 firstName/lastName。 */
export function candidate(overrides: Partial<AdCandidateMessage> = {}): AdCandidateMessage {
  return {
    type: "adCandidate",
    chatId: -1001,
    senderId: 7,
    messageId: 1,
    // 本 harness 的用例一律显式给 enqueueAdCandidate 传 now；这一项只保证载荷完整。
    observedAt: Date.now(),
    text: "随便聊聊",
    firstName: "",
    lastName: "",
    username: "spammer",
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
    ...overrides,
  };
}

/** 复位 mock 与夹具；真实 owner 状态的清理由调用方传入，helper 不动态导入生产模块。 */
export function resetAdDetectQueueHarness(stopAdDetectQueue: () => void): void {
  stopAdDetectQueue();
  defaultAdDetectConfigCache.current = {
    punishment: { kind: "kick", blockScope: "global" },
    samples: [],
  };
  errorLogs.length = 0;
  classifiedTexts.length = 0;
  classifiedFacts.length = 0;
  classifyAdText.mockReset();
  classifyAdText.mockImplementation(async (): Promise<AdVerdict | null> => ({ isAd: false, reason: "" }));
  getCustomEmojiStickers.mockReset();
  getCustomEmojiStickers.mockImplementation(async (): Promise<Sticker[]> => []);
  adBlacklistFixture.sticker.clear();
  adBlacklistFixture.emoji.clear();
  requestMatchAdPackBlacklist.mockReset();
  requestMatchAdPackBlacklist.mockImplementation(
    async (kind: AdPackBlacklistKind, packs: readonly string[]): Promise<string | null> => {
      const blocked: ReadonlySet<string> = adBlacklistFixture[kind];
      for (const pack of packs) {
        if (blocked.has(pack)) return pack;
      }
      return null;
    }
  );
  disposeAdSender.mockClear();
  warnReferencedAdSender.mockReset();
  warningNow = 1_000;
  warnReferencedAdSender.mockImplementation(async (): Promise<TelegramWorkerTemporaryMessageResult> => ({
    messageId: 555,
    sentAt: warningNow,
  }));
  deleteReferencedAdMessages.mockClear();
  deleteMessage.mockClear();
  deleteStragglerAdMessage.mockClear();
  fetchAdminIds.mockClear();
  cachedAdmins.clear();
  fetchedAdmins.clear();
  // 默认：管理员表拿得到且目标不是管理员，处置照常走。
  fetchedAdmins.set(-1001, new Set<number>());
}
