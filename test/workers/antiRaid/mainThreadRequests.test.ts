import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { Mock } from "bun:test";
import type {
  AntiRaidWorkerRequest,
  VerificationAttemptPermitResult,
} from "../../../packages/types/antiRaid/protocol";

const granted: VerificationAttemptPermitResult = { status: "granted", attempt: 3 };
const defaultRequestMainThread = async (_request: AntiRaidWorkerRequest): Promise<unknown> => null;
const requestMainThread: Mock<typeof defaultRequestMainThread> = mock(defaultRequestMainThread);

mock.module("../../../packages/libs/workerDuplex", () => ({ requestMainThread }));

const {
  requestMatchAdPackBlacklist,
  requestVerificationAttemptPermit,
} = await import("../../../packages/workers/antiRaid/mainThreadRequests");

beforeEach((): void => {
  requestMainThread.mockReset();
  requestMainThread.mockImplementation(defaultRequestMainThread);
});

describe("Anti-Raid Worker 向主线程反向双工请求边界", (): void => {
  test("验证终态许可把 key、Worker 代际与 revision 原样封进双工请求", async (): Promise<void> => {
    requestMainThread.mockResolvedValueOnce(granted);
    await expect(requestVerificationAttemptPermit("-1001:7", 4, 9)).resolves.toBe(granted);
    expect(requestMainThread).toHaveBeenCalledWith({
      operation: "verificationAttemptPermit",
      key: "-1001:7",
      generation: 4,
      revision: 9,
    });
  });

  test("广告包黑名单查询空数组快路径直接返回 null，不触发双工请求", async (): Promise<void> => {
    await expect(requestMatchAdPackBlacklist("sticker", [])).resolves.toBeNull();
    await expect(requestMatchAdPackBlacklist("emoji", [])).resolves.toBeNull();
    expect(requestMainThread).not.toHaveBeenCalled();
  });

  test("广告包黑名单查询透传双工请求载荷并返回命中包名或 null", async (): Promise<void> => {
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

  test("广告包黑名单主线程双工查询抛错时原样透传失败", async (): Promise<void> => {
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
