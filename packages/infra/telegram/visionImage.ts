/**
 * Worker 安全的 Telegram 视觉图片拉取、规范化转码与字节上限校验叶子模块。
 * 本模块仅依赖主线程下载代理（`workerClient.ts`）、图像转码（`infra/image.ts`）与媒体字节上限常量，
 * 不接触任何主线程缓存或 Telegram 客户端，且不经 `infra/telegram/index.ts` 导出。
 */

import { MEDIA_MAX_DOWNLOAD_BYTES } from "../../consts/aiChat/media";
import { prepareVisionImage } from "../image";
import { downloadTelegramFileFromMain } from "./workerClient";
import type { VisionImage } from "../../types/media";
import type { TelegramWorkerDownloadFileResult } from "../../types/telegramWorker";

/** `fetchPreparedTelegramVisionImage` 的入参。 */
export interface FetchPreparedTelegramVisionImageParams {
  /** 待下载图片的 Telegram `file_id`。 */
  readonly fileId: string;
  /** 可选取消信号。 */
  readonly signal?: AbortSignal;
}

/** Telegram 视觉图片下载、转码与字节上限校验的结构化结果。 */
export type PreparedTelegramVisionImageResult =
  | { readonly status: "ok"; readonly image: VisionImage }
  | {
    readonly status: "downloadFailed";
    readonly downloadStatus: Exclude<TelegramWorkerDownloadFileResult["status"], "ok">;
  }
  | { readonly status: "unsupportedFormat" }
  | {
    readonly status: "tooLarge";
    readonly bytes: number;
    readonly maxBytes: number;
  };

/**
 * 经主线程下载边界拉取 Telegram 视觉图片，调用 `prepareVisionImage` 规范化并校验
 * `MEDIA_MAX_DOWNLOAD_BYTES` 上限；不记录业务日志，由调用方按自身日志级别与上下文处置失败结果或异常。
 * @param params Telegram 文件标识与可选取消信号。
 * @returns 结构化的下载与转码结果；底层通信或解码抛出异常时原样向上传播。
 */
export async function fetchPreparedTelegramVisionImage({
  fileId,
  signal,
}: FetchPreparedTelegramVisionImageParams): Promise<PreparedTelegramVisionImageResult> {
  const download: TelegramWorkerDownloadFileResult = await downloadTelegramFileFromMain({
    fileId,
    purpose: "vision",
    signal,
  });
  if (download.status !== "ok") {
    return { status: "downloadFailed", downloadStatus: download.status };
  }
  const image: VisionImage | null = await prepareVisionImage(download.bytes);
  if (image === null) {
    return { status: "unsupportedFormat" };
  }
  if (image.bytes.byteLength > MEDIA_MAX_DOWNLOAD_BYTES) {
    return {
      status: "tooLarge",
      bytes: image.bytes.byteLength,
      maxBytes: MEDIA_MAX_DOWNLOAD_BYTES,
    };
  }
  return { status: "ok", image };
}
