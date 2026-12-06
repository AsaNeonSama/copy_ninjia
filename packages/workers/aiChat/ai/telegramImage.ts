import { logger } from "../../../infra/logger";
import { fetchPreparedTelegramVisionImage } from "../../../infra/telegram/visionImage";
import type { PreparedTelegramVisionImageResult } from "../../../infra/telegram/visionImage";
import type { VisionImage } from "../../../types/media";

/** downloadTelegramVisionImage 的入参。 */
export interface DownloadTelegramVisionImageParams {
  /** 待下载图片的 Telegram file_id。 */
  fileId: string;
  /** 诊断日志标签（不含用户文本、URL 或敏感凭据）。 */
  logLabel: string;
  /** 可选附加结构化诊断上下文。 */
  logContext?: Readonly<Record<string, unknown>>;
  /** 可选取消信号。 */
  signal?: AbortSignal;
}

/**
 * 经 `fetchPreparedTelegramVisionImage` 按 Telegram file_id 拉取、规范化并校验视觉图片，失败时按 AI Worker 日志口径记录错误并返回 null。
 * @param params 图片文件 ID、诊断日志标签、附加结构化上下文与取消信号。
 * @returns 规范化后的视觉图片载荷；下载失败、格式不识别、超限或取消时返回 null。
 */
export async function downloadTelegramVisionImage({
  fileId,
  logLabel,
  logContext,
  signal,
}: DownloadTelegramVisionImageParams): Promise<VisionImage | null> {
  try {
    const result: PreparedTelegramVisionImageResult =
      await fetchPreparedTelegramVisionImage({ fileId, signal });
    switch (result.status) {
      case "ok":
        return result.image;
      case "downloadFailed":
        logger.error("Telegram image download failed.", {
          label: logLabel,
          ...logContext,
          status: result.downloadStatus,
        });
        return null;
      case "unsupportedFormat":
        logger.error("Downloaded Telegram image has an unsupported or unrecognized format.", {
          label: logLabel,
          ...logContext,
        });
        return null;
      case "tooLarge":
        logger.error("Prepared Telegram image exceeded the size limit.", {
          label: logLabel,
          ...logContext,
          bytes: result.bytes,
          maxBytes: result.maxBytes,
        });
        return null;
    }
  } catch (error: unknown) {
    if (signal?.aborted === true) return null;
    logger.error("Error loading Telegram image:", { label: logLabel, ...logContext }, error);
    return null;
  }
}
