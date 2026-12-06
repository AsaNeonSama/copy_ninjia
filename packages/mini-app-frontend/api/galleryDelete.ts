import { evictCachedMiniAppGalleryImage } from "../libs/galleryImageCache";
import { asPayloadRecord } from "../libs/record";
import type { MiniAppGalleryDeleteResult } from "../types/miniApp/gallery";
import { miniAppFetchJson } from "./request";

/**
 * 调用 `POST ./api/gallery/delete` 从图库目录删除指定文件名的单张图片，
 * 删除成功（`200`）或服务端以 `404` 返回 `notFound` 时同步驱逐前端本地 7 天协商缓存中的对应图片条目。
 *
 * @param fileName 待删除的图库图片文件名
 * @returns 结构化的删除结果
 */
export async function deleteMiniAppGalleryImageByName(
  fileName: string
): Promise<MiniAppGalleryDeleteResult> {
  try {
    const result: MiniAppGalleryDeleteResult =
      await miniAppFetchJson<MiniAppGalleryDeleteResult>(
        "./api/gallery/delete",
        {
          method: "POST",
          body: JSON.stringify({ fileName }),
        }
      );
    if (result.ok) {
      await evictCachedMiniAppGalleryImage(
        typeof result.fileName === "string" ? result.fileName : fileName
      );
    }
    return result;
  } catch (error: unknown) {
    const cause: Record<string, unknown> = asPayloadRecord(
      error instanceof Error ? error.cause : undefined
    );
    if (cause.outcome === "notFound") {
      await evictCachedMiniAppGalleryImage(
        typeof cause.fileName === "string" ? cause.fileName : fileName
      );
    }
    throw error;
  }
}
