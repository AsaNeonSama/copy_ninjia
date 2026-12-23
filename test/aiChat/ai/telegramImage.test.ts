/** `packages/workers/aiChat/ai/telegramImage.ts` 下载成功、各错误码、异常日志与中止静默分支单测。 */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { PreparedTelegramVisionImageResult } from "../../../packages/infra/telegram/visionImage";
import type { VisionImage } from "../../../packages/types/media";
import { loggerStub } from "../../helpers/loggerMock";

const fetchPreparedTelegramVisionImage = mock(
  async (_params: { readonly fileId: string; readonly signal?: AbortSignal }): Promise<PreparedTelegramVisionImageResult> => ({
    status: "ok",
    image: { bytes: new Uint8Array([1, 2, 3]), mime: "image/jpeg" },
  })
);
const errorLogs: unknown[][] = [];

mock.module("../../../packages/infra/telegram/visionImage", () => ({
  fetchPreparedTelegramVisionImage,
}));
mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub({
    error: (...args: unknown[]): void => {
      errorLogs.push(args);
    },
  }),
}));

const { downloadTelegramVisionImage } = await import(
  "../../../packages/workers/aiChat/ai/telegramImage"
);

const SAMPLE_IMAGE: VisionImage = {
  bytes: new Uint8Array([0xff, 0xd8, 0xff]),
  mime: "image/jpeg",
};

beforeEach((): void => {
  errorLogs.length = 0;
  fetchPreparedTelegramVisionImage.mockReset();
  fetchPreparedTelegramVisionImage.mockResolvedValue({
    status: "ok",
    image: SAMPLE_IMAGE,
  });
});

describe("downloadTelegramVisionImage", () => {
  test("下载与转码成功时直接返回 VisionImage，不记错误日志", async () => {
    const result: VisionImage | null = await downloadTelegramVisionImage({
      fileId: "file-ok",
      logLabel: "photo",
    });
    expect(result).toBe(SAMPLE_IMAGE);
    expect(errorLogs).toHaveLength(0);
  });

  test("downloadFailed / unsupportedFormat / tooLarge 均记录结构化错误日志并返回 null", async () => {
    fetchPreparedTelegramVisionImage.mockResolvedValueOnce({
      status: "downloadFailed",
      downloadStatus: "httpError",
    });
    expect(await downloadTelegramVisionImage({
      fileId: "file-502",
      logLabel: "photo",
      logContext: { chatId: -1001 },
    })).toBeNull();
    expect(errorLogs[0]).toEqual([
      "Telegram image download failed.",
      { label: "photo", chatId: -1001, status: "httpError" },
    ]);

    fetchPreparedTelegramVisionImage.mockResolvedValueOnce({
      status: "unsupportedFormat",
    });
    expect(await downloadTelegramVisionImage({
      fileId: "file-fmt",
      logLabel: "sticker",
    })).toBeNull();
    expect(errorLogs[1]).toEqual([
      "Downloaded Telegram image has an unsupported or unrecognized format.",
      { label: "sticker" },
    ]);

    fetchPreparedTelegramVisionImage.mockResolvedValueOnce({
      status: "tooLarge",
      bytes: 9_999_999,
      maxBytes: 4_194_304,
    });
    expect(await downloadTelegramVisionImage({
      fileId: "file-big",
      logLabel: "photo",
    })).toBeNull();
    expect(errorLogs[2]).toEqual([
      "Prepared Telegram image exceeded the size limit.",
      { label: "photo", bytes: 9_999_999, maxBytes: 4_194_304 },
    ]);
  });

  test("底层抛错时：未中止记录 error 并返回 null；signal 已中止时静默返回 null 不记日志", async () => {
    const boom: Error = new Error("socket reset");
    fetchPreparedTelegramVisionImage.mockRejectedValueOnce(boom);
    expect(await downloadTelegramVisionImage({
      fileId: "file-err",
      logLabel: "photo",
      logContext: { messageId: 9 },
    })).toBeNull();
    expect(errorLogs).toEqual([
      ["Error loading Telegram image:", { label: "photo", messageId: 9 }, boom],
    ]);

    errorLogs.length = 0;
    const controller: AbortController = new AbortController();
    fetchPreparedTelegramVisionImage.mockImplementationOnce(async (): Promise<PreparedTelegramVisionImageResult> => {
      controller.abort(new Error("chat invalidated"));
      throw new Error("aborted");
    });
    expect(await downloadTelegramVisionImage({
      fileId: "file-abort",
      logLabel: "photo",
      signal: controller.signal,
    })).toBeNull();
    expect(errorLogs).toHaveLength(0);
  });
});
