/**
 * `packages/workers/antiRaid/adDetect/blacklistFastPath.ts` 贴纸/自定义表情黑名单快路径与元数据解析测试：
 * 覆盖贴纸与已缓存自定义表情的多包去重（含忽略已检序号与非法包名）、计数为零 O(1) 短路、
 * 停机期双工查询失败静默降级，以及 `resolveCustomEmojiMetadata` 的跳过网络查询与失败日志分支。
 */

import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { Mock } from "bun:test";
import type { Sticker } from "grammy/types";
import {
  MISSING_CUSTOM_EMOJI_META,
  adEmojiBlacklistReason,
  adStickerBlacklistReason,
} from "../../../packages/consts/antiRaid/adDetect/limits";
import type { AdPackBlacklistKind } from "../../../packages/types/adPackBlacklist";
import type {
  AdCandidateEntry,
  AdMessageBundle,
  CachedCustomEmojiMeta,
} from "../../../packages/types/antiRaid/adDetect";
import { grammyApiError } from "../../helpers/grammyError";
import { loggerStub } from "../../helpers/loggerMock";

const errorLogs: unknown[][] = [];
const defaultRequestMatchAdPackBlacklist = async (
  _kind: AdPackBlacklistKind,
  _packs: readonly string[]
): Promise<string | null> => null;
const defaultGetCustomEmojiStickers = async (
  _ids: readonly string[]
): Promise<readonly Sticker[]> => [];

const requestMatchAdPackBlacklist: Mock<typeof defaultRequestMatchAdPackBlacklist> = mock(
  defaultRequestMatchAdPackBlacklist
);
const getCustomEmojiStickers: Mock<typeof defaultGetCustomEmojiStickers> = mock(
  defaultGetCustomEmojiStickers
);

mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub({
    error: (...args: unknown[]): void => {
      errorLogs.push(args);
    },
  }),
}));
mock.module("../../../packages/infra/telegram", () => ({
  telegramApi: {
    getCustomEmojiStickers,
  },
}));
mock.module("../../../packages/workers/antiRaid/adDetect/blacklistLookup", () => ({
  requestMatchAdPackBlacklist,
}));

const {
  adDetectStopping,
  adPackBlacklistCounts,
  customEmojiMetaCache,
} = await import("../../../packages/cache/workers/antiRaid/adDetect");
const {
  matchCustomEmojiBlacklistFastPath,
  matchStickerBlacklistFastPath,
  resolveCustomEmojiMetadata,
} = await import("../../../packages/workers/antiRaid/adDetect/blacklistFastPath");

function makeBundle(checkedSeq: number = 0): AdMessageBundle {
  return {
    key: "-1001:7",
    chatId: -1001,
    senderId: 7,
    meta: { firstName: "Alice", lastName: "", username: "alice" },
    senderName: "Alice",
    isChannel: false,
    justJoined: false,
    entries: [],
    pendingDeleteIds: [],
    pendingDeleteOverflowed: false,
    uncheckedEvicted: false,
    nextSeq: 10,
    checkedSeq,
  };
}

function makeEntry(overrides: Partial<AdCandidateEntry>): AdCandidateEntry {
  return {
    messageId: 1,
    seq: 1,
    text: "",
    senderText: "",
    directText: "",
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
    quote: undefined,
    replyTo: undefined,
    ...overrides,
  };
}

function emojiSticker(id: string | undefined, setName: string | undefined): Sticker {
  return {
    file_id: `f-${id ?? "none"}`,
    file_unique_id: `u-${id ?? "none"}`,
    type: "custom_emoji",
    width: 100,
    height: 100,
    is_animated: false,
    is_video: false,
    ...(id === undefined ? {} : { custom_emoji_id: id }),
    ...(setName === undefined ? {} : { set_name: setName }),
  };
}

beforeEach((): void => {
  errorLogs.length = 0;
  adDetectStopping.current = false;
  adPackBlacklistCounts.sticker = 0;
  adPackBlacklistCounts.emoji = 0;
  customEmojiMetaCache.clear();
  requestMatchAdPackBlacklist.mockReset();
  requestMatchAdPackBlacklist.mockImplementation(defaultRequestMatchAdPackBlacklist);
  getCustomEmojiStickers.mockReset();
  getCustomEmojiStickers.mockImplementation(defaultGetCustomEmojiStickers);
});

describe("贴纸与自定义表情黑名单快路径", () => {
  test("贴纸快路径按首次出现顺序对多个合法包名去重，跳过已检条目与非法包名", async () => {
    adPackBlacklistCounts.sticker = 3;
    const bundle: AdMessageBundle = makeBundle(1);
    const judged: readonly AdCandidateEntry[] = [
      makeEntry({ seq: 1, stickerSetName: "AlreadyCheckedPack" }),
      makeEntry({ seq: 2, stickerSetName: undefined }),
      makeEntry({ seq: 3, stickerSetName: "bad-pack" }),
      makeEntry({ seq: 4, stickerSetName: "PackA" }),
      makeEntry({ seq: 5, stickerSetName: "PackA" }),
      makeEntry({ seq: 6, stickerSetName: "PackB" }),
      makeEntry({ seq: 7, stickerSetName: "PackB" }),
      makeEntry({ seq: 8, stickerSetName: "PackC" }),
      makeEntry({ seq: 9, stickerSetName: "PackA" }),
    ];

    requestMatchAdPackBlacklist.mockResolvedValueOnce("PackC");
    await expect(matchStickerBlacklistFastPath(bundle, judged)).resolves.toEqual({
      isAd: true,
      reason: adStickerBlacklistReason("PackC"),
    });
    expect(requestMatchAdPackBlacklist).toHaveBeenCalledTimes(1);
    expect(requestMatchAdPackBlacklist).toHaveBeenCalledWith(
      "sticker",
      ["PackA", "PackB", "PackC"]
    );

    // 无合法未检贴纸包时直接返回 null，不发起主线程双工查库。
    requestMatchAdPackBlacklist.mockClear();
    await expect(
      matchStickerBlacklistFastPath(bundle, [
        makeEntry({ seq: 1, stickerSetName: "PackA" }),
        makeEntry({ seq: 2, stickerSetName: "bad-pack" }),
      ])
    ).resolves.toBeNull();
    expect(requestMatchAdPackBlacklist).not.toHaveBeenCalled();

    // 停机期双工查询抛错时静默 fail-safe 返回 null，不额外刷错误日志。
    adDetectStopping.current = true;
    requestMatchAdPackBlacklist.mockRejectedValueOnce(new Error("worker stopping"));
    await expect(
      matchStickerBlacklistFastPath(bundle, [makeEntry({ seq: 2, stickerSetName: "PackA" })])
    ).resolves.toBeNull();
    expect(errorLogs).toHaveLength(0);
  });

  test("自定义表情黑名单计数为零时 O(1) 短路，不查缓存、双工或 Telegram 接口", async () => {
    adPackBlacklistCounts.emoji = 0;
    const bundle: AdMessageBundle = makeBundle(0);

    await expect(
      matchCustomEmojiBlacklistFastPath(bundle, [
        makeEntry({ seq: 1, customEmojiIds: ["emoji-1"] }),
      ])
    ).resolves.toEqual({ verdict: null, queryFailed: false });
    expect(requestMatchAdPackBlacklist).not.toHaveBeenCalled();
    expect(getCustomEmojiStickers).not.toHaveBeenCalled();
  });

  test("自定义表情快路径对已缓存的多包名去重后单次批量核对，命中立即短路不查 Telegram", async () => {
    adPackBlacklistCounts.emoji = 3;
    customEmojiMetaCache.set("e-a1", { setName: "EmojiPackA", visionFileId: "f-a1", fileUniqueId: "u-a1" });
    customEmojiMetaCache.set("e-a2", { setName: "EmojiPackA", visionFileId: "f-a2", fileUniqueId: "u-a2" });
    customEmojiMetaCache.set("e-b1", { setName: "EmojiPackB", visionFileId: "f-b1", fileUniqueId: "u-b1" });
    customEmojiMetaCache.set("e-b2", { setName: "EmojiPackB", visionFileId: "f-b2", fileUniqueId: "u-b2" });
    customEmojiMetaCache.set("e-c1", { setName: "EmojiPackC", visionFileId: "f-c1", fileUniqueId: "u-c1" });
    customEmojiMetaCache.set("e-null", { setName: null, visionFileId: "f-n", fileUniqueId: "u-n" });
    customEmojiMetaCache.set("e-bad", { setName: "bad-emoji", visionFileId: "f-bad", fileUniqueId: "u-bad" });

    const bundle: AdMessageBundle = makeBundle(1);
    const judged: readonly AdCandidateEntry[] = [
      makeEntry({ seq: 1, customEmojiIds: ["e-c1"] }),
      makeEntry({ seq: 2, customEmojiIds: undefined }),
      makeEntry({ seq: 3, customEmojiIds: ["e-null", "e-bad", "e-a1", "e-a2", "e-b1"] }),
      makeEntry({ seq: 4, customEmojiIds: ["e-b2", "e-c1", "e-a1", "e-uncached"] }),
    ];

    requestMatchAdPackBlacklist.mockResolvedValueOnce("EmojiPackC");
    await expect(matchCustomEmojiBlacklistFastPath(bundle, judged)).resolves.toEqual({
      verdict: { isAd: true, reason: adEmojiBlacklistReason("EmojiPackC") },
      queryFailed: false,
    });
    expect(requestMatchAdPackBlacklist).toHaveBeenCalledTimes(1);
    expect(requestMatchAdPackBlacklist).toHaveBeenCalledWith(
      "emoji",
      ["EmojiPackA", "EmojiPackB", "EmojiPackC"]
    );
    expect(getCustomEmojiStickers).not.toHaveBeenCalled();

    // 缓存命中未中黑名单时继续查询未缓存 ID，忽略缺 custom_emoji_id 的返回项并对缺失 ID 写负缓存。
    requestMatchAdPackBlacklist.mockReset();
    requestMatchAdPackBlacklist
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("UncachedSpamPack");
    getCustomEmojiStickers.mockResolvedValueOnce([
      emojiSticker(undefined, "IgnoredPack"),
      emojiSticker("e-uncached", "UncachedSpamPack"),
    ]);
    await expect(
      matchCustomEmojiBlacklistFastPath(bundle, [
        makeEntry({ seq: 2, customEmojiIds: ["e-a1", "e-uncached", "e-missing"] }),
      ])
    ).resolves.toEqual({
      verdict: { isAd: true, reason: adEmojiBlacklistReason("UncachedSpamPack") },
      queryFailed: false,
    });
    expect(getCustomEmojiStickers).toHaveBeenCalledWith(["e-uncached", "e-missing"]);
    expect(customEmojiMetaCache.peek("e-missing")).toEqual(MISSING_CUSTOM_EMOJI_META);
  });

  test("resolveCustomEmojiMetadata 支持 skipNetworkQuery，并在媒体模式查询失败时记录媒体降级日志", async () => {
    const cachedMeta: CachedCustomEmojiMeta = {
      setName: "CachedPack",
      visionFileId: "f-cached",
      fileUniqueId: "u-cached",
    };
    customEmojiMetaCache.set("e-cached", cachedMeta);
    const bundle: AdMessageBundle = makeBundle(0);

    // skipNetworkQuery=true 时仅返回缓存命中并去重，不发起网络请求。
    const cacheOnly: ReadonlyMap<string, CachedCustomEmojiMeta> = await resolveCustomEmojiMetadata(
      bundle,
      ["e-cached", "e-cached", "e-cold"],
      true
    );
    expect(cacheOnly.size).toBe(1);
    expect(cacheOnly.get("e-cached")).toEqual(cachedMeta);
    expect(getCustomEmojiStickers).not.toHaveBeenCalled();

    // 媒体模式（checkBlacklist=false）遇 4xx 拒绝时输出媒体专用错误日志且不写脏缓存。
    getCustomEmojiStickers.mockRejectedValueOnce(
      grammyApiError(400, "Bad Request: invalid custom emoji")
    );
    const resolvedAfterFailure: ReadonlyMap<string, CachedCustomEmojiMeta> =
      await resolveCustomEmojiMetadata(bundle, ["e-cached", "e-cold"], false);
    expect(resolvedAfterFailure.size).toBe(1);
    expect(resolvedAfterFailure.get("e-cached")).toEqual(cachedMeta);
    expect(customEmojiMetaCache.peek("e-cold")).toBeUndefined();
    expect(errorLogs).toContainEqual([
      "Ad detection failed to query custom emoji stickers; skipping remaining custom emoji media:",
      { chatId: -1001, senderId: 7, retriesUsed: 0 },
      expect.any(Error),
    ]);
  });
});
