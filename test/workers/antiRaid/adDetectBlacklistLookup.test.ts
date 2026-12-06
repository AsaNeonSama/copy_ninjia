import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { Mock } from "bun:test";
import type { AntiRaidWorkerRequest } from "../../../packages/types/antiRaid/protocol";

const defaultRequestMainThread = async (
  _request: AntiRaidWorkerRequest
): Promise<string | null> => null;

const requestMainThread: Mock<typeof defaultRequestMainThread> = mock(defaultRequestMainThread);

mock.module("../../../packages/libs/workerDuplex", (): object => ({ requestMainThread }));

const { requestMatchAdPackBlacklist } = await import(
  "../../../packages/workers/antiRaid/adDetect/blacklistLookup"
);

beforeEach((): void => {
  requestMainThread.mockReset();
  requestMainThread.mockImplementation(defaultRequestMainThread);
});

describe("广告包黑名单查询桥", (): void => {
  test("空数组快路径直接返回 null，不触发双工请求", async (): Promise<void> => {
    await expect(requestMatchAdPackBlacklist("sticker", [])).resolves.toBeNull();
    await expect(requestMatchAdPackBlacklist("emoji", [])).resolves.toBeNull();
    expect(requestMainThread).not.toHaveBeenCalled();
  });

  test("非空候选包名透传双工请求载荷并返回命中包名或 null", async (): Promise<void> => {
    const stickerPacks: readonly string[] = ["clean_pack", "ad_sticker_pack"];
    requestMainThread.mockResolvedValueOnce("ad_sticker_pack");

    await expect(requestMatchAdPackBlacklist("sticker", stickerPacks)).resolves.toBe("ad_sticker_pack");
    expect(requestMainThread).toHaveBeenCalledTimes(1);
    expect(requestMainThread).toHaveBeenNthCalledWith(1, {
      operation: "matchAdPackBlacklist",
      kind: "sticker",
      packs: stickerPacks,
    });

    const emojiPacks: readonly string[] = ["emoji_pack_a", "emoji_pack_b"];
    requestMainThread.mockResolvedValueOnce(null);

    await expect(requestMatchAdPackBlacklist("emoji", emojiPacks)).resolves.toBeNull();
    expect(requestMainThread).toHaveBeenCalledTimes(2);
    expect(requestMainThread).toHaveBeenNthCalledWith(2, {
      operation: "matchAdPackBlacklist",
      kind: "emoji",
      packs: emojiPacks,
    });
  });

  test("主线程双工查询抛错时原样透传失败", async (): Promise<void> => {
    const failure: Error = new Error("main thread blacklist lookup failed");
    const packs: readonly string[] = ["ad_emoji_pack"];
    requestMainThread.mockRejectedValueOnce(failure);

    await expect(requestMatchAdPackBlacklist("emoji", packs)).rejects.toBe(failure);
    expect(requestMainThread).toHaveBeenCalledTimes(1);
    expect(requestMainThread).toHaveBeenCalledWith({
      operation: "matchAdPackBlacklist",
      kind: "emoji",
      packs,
    });
  });
});
