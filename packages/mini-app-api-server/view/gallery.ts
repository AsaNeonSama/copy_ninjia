import { getAssetConfig } from "../../config/assets";
import {
  MINI_APP_GALLERY_DEFAULT_PAGE_SIZE,
  MINI_APP_GALLERY_MAX_PAGE_SIZE,
  MINI_APP_GALLERY_SAFE_FILE_NAME_PATTERN,
} from "../../consts/miniApp/features";
import {
  RANDOM_IMAGE_MAX_BYTES,
  RANDOM_IMAGE_SAVE_EXTENSIONS,
} from "../../consts/imageGallery";
import { readImageDimensions, sniffImageFormat } from "../../infra/image";
import type { SniffedImageFormat } from "../../infra/image";
import {
  deleteRandomImageFile,
  isRandomImageDirectory,
  listRandomImageGalleryEntries,
  statRandomImageFile,
  storeRandomImage,
} from "../../infra/imageGallery";
import {
  clampPageSize,
  clampRequestedPage,
  totalPagesFor,
} from "../../libs/pagination";
import { isSendablePhotoDimensions } from "../../libs/telegramImage";
import { formatLocalTime } from "../../libs/time";
import type { ImageDimensions } from "../../types/hImage";
import type {
  MiniAppGalleryDeleteResult,
  MiniAppGalleryItem,
  MiniAppGalleryPage,
  MiniAppGalleryUploadResult,
  ResolvedMiniAppGalleryFile,
} from "../../types/miniApp/gallery";
import type {
  RandomImageEntry,
  RandomImageGalleryCacheEntry,
  StoreRandomImageResult,
} from "../../types/imageGallery";

/**
 * 分页读取当前配置的图库目录（`getAssetConfig().randomHImageDirectory`）内的图片列表：
 * 从按修改时间降序排列的内存缓存切出当前页后，仅对当前页图片执行 `lstat` 读取元数据；目录不存在或为空时返回空列表，不自动创建目录。
 * @param pageRaw 请求页码（从 1 开始，缺省为 1）。
 * @param pageSizeRaw 请求每页张数（缺省为 `MINI_APP_GALLERY_DEFAULT_PAGE_SIZE`）。
 * @returns 图库分页视图。
 */
export async function listMiniAppGalleryPage(
  pageRaw?: number,
  pageSizeRaw?: number
): Promise<Readonly<MiniAppGalleryPage>> {
  const directory: string = getAssetConfig().randomHImageDirectory;
  const pageSize: number = clampPageSize(
    pageSizeRaw !== undefined && Number.isSafeInteger(pageSizeRaw)
      ? pageSizeRaw
      : undefined,
    MINI_APP_GALLERY_DEFAULT_PAGE_SIZE,
    MINI_APP_GALLERY_MAX_PAGE_SIZE
  );

  const candidates: readonly Readonly<RandomImageGalleryCacheEntry>[] | null =
    await listRandomImageGalleryEntries(directory);
  if (candidates === null) {
    return {
      directory,
      exists: false,
      total: 0,
      page: 1,
      pageSize,
      totalPages: 1,
      items: [],
    };
  }

  const total: number = candidates.length;
  const totalPages: number = totalPagesFor(total, pageSize);
  const requestedPage: number = clampRequestedPage(
    pageRaw !== undefined && Number.isSafeInteger(pageRaw) ? pageRaw : undefined
  );
  const page: number = Math.min(totalPages, requestedPage);
  const startOffset: number = (page - 1) * pageSize;
  const slice: readonly Readonly<RandomImageGalleryCacheEntry>[] = candidates.slice(
    startOffset,
    startOffset + pageSize
  );

  let effectivePage: number = page;
  let vanishedCount: number = 0;
  let pageSlice: readonly Readonly<RandomImageGalleryCacheEntry>[] = slice;
  while (true) {
    const items: Readonly<MiniAppGalleryItem>[] = [];
    let sliceVanished: number = 0;
    for (const entry of pageSlice) {
      const record: Readonly<RandomImageEntry> | null = await statRandomImageFile(
        directory,
        entry.fileName
      );
      if (record === null) {
        sliceVanished += 1;
        continue;
      }
      items.push({
        fileName: record.fileName,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        updatedAt: formatLocalTime(Math.max(0, Math.trunc(record.mtimeMs))),
      });
    }
    vanishedCount += sliceVanished;
    const adjustedTotal: number = Math.max(items.length, total - vanishedCount);
    const adjustedTotalPages: number = totalPagesFor(adjustedTotal, pageSize);
    if (items.length === 0 && sliceVanished > 0 && adjustedTotal > 0 && adjustedTotalPages < effectivePage) {
      effectivePage = adjustedTotalPages;
      const fallbackStart: number = (effectivePage - 1) * pageSize;
      pageSlice = candidates.slice(fallbackStart, fallbackStart + pageSize);
      continue;
    }
    return {
      directory,
      exists: true,
      total: adjustedTotal,
      page: Math.min(adjustedTotalPages, effectivePage),
      pageSize,
      totalPages: adjustedTotalPages,
      items,
    };
  }
}

/**
 * 解码并校验图库文件名，拒绝路径穿越、空串、隐藏文件或非法字符。
 * @param rawFileName URL 查询参数或请求体中的原始文件名。
 * @returns 校验通过的文件名；解码失败或文件名不合法时返回 `null`。
 */
function normalizeSafeGalleryFileName(rawFileName: string): string | null {
  let decodedName: string;
  try {
    decodedName = decodeURIComponent(rawFileName).trim();
  } catch (_error: unknown) {
    return null;
  }
  if (
    decodedName.length === 0 ||
    decodedName.includes("..") ||
    !MINI_APP_GALLERY_SAFE_FILE_NAME_PATTERN.test(decodedName)
  ) {
    return null;
  }
  return decodedName;
}

/**
 * 校验并解析图库目录内的单张图片文件路径，阻断路径穿越、隐藏文件读取与符号链接越权。
 * @param rawFileName URL 查询参数中的原始文件名。
 * @returns 通过安全校验的文件路径、MIME、字节大小与包含 `mtimeMs` 的 `ETag`；文件不存在或文件名不合法时返回 `null`。
 */
export async function readMiniAppGalleryFile(
  rawFileName: string
): Promise<Readonly<ResolvedMiniAppGalleryFile> | null> {
  const decodedName: string | null = normalizeSafeGalleryFileName(rawFileName);
  if (decodedName === null) return null;

  const directory: string = getAssetConfig().randomHImageDirectory;
  const entry: Readonly<RandomImageEntry> | null = await statRandomImageFile(
    directory,
    decodedName
  );
  if (entry === null) return null;
  return {
    fileName: entry.fileName,
    filePath: entry.filePath,
    mimeType: entry.mimeType,
    sizeBytes: entry.sizeBytes,
    etag: `"gallery-${decodedName}-${entry.sizeBytes}-${entry.mtimeMs}"`,
  };
}

/**
 * 校验并从图库目录删除指定文件名的单张图片。
 * @param rawFileName 请求体中的原始文件名。
 * @returns 结构化的删除结果。
 */
export async function deleteMiniAppGalleryImage(
  rawFileName: string
): Promise<Readonly<MiniAppGalleryDeleteResult>> {
  const decodedName: string | null = normalizeSafeGalleryFileName(rawFileName);
  if (decodedName === null) {
    return {
      ok: false,
      outcome: "invalidFileName",
      message: "GALLERY_INVALID_FILE_NAME",
    };
  }

  const directory: string = getAssetConfig().randomHImageDirectory;
  try {
    const deleted: boolean = await deleteRandomImageFile(directory, decodedName);
    if (!deleted) {
      return {
        ok: false,
        outcome: "notFound",
        fileName: decodedName,
        message: "GALLERY_IMAGE_NOT_FOUND",
      };
    }
    return {
      ok: true,
      outcome: "deleted",
      fileName: decodedName,
      message: "GALLERY_IMAGE_DELETED",
    };
  } catch (_error: unknown) {
    return {
      ok: false,
      outcome: "failed",
      fileName: decodedName,
      message: "GALLERY_DELETE_FAILED",
    };
  }
}

/**
 * 按现有 `/h_image add` 协议（字节上限、魔数格式嗅探、`sendPhoto` 像素尺寸门槛、内容 SHA-256 命名原子入库）将上传的图片写入当前配置的图库目录。
 * @param bytes 上传的图片原始字节数组。
 * @returns 结构化的上传入库结果。
 */
export async function uploadMiniAppGalleryImage(
  bytes: Uint8Array
): Promise<Readonly<MiniAppGalleryUploadResult>> {
  if (bytes.byteLength === 0) {
    return {
      ok: false,
      outcome: "empty",
      message: "GALLERY_IMAGE_EMPTY",
    };
  }
  if (bytes.byteLength > RANDOM_IMAGE_MAX_BYTES) {
    return {
      ok: false,
      outcome: "tooLarge",
      message: "GALLERY_IMAGE_TOO_LARGE",
    };
  }

  const directory: string = getAssetConfig().randomHImageDirectory;
  if (!await isRandomImageDirectory(directory)) {
    return {
      ok: false,
      outcome: "missingDirectory",
      message: "GALLERY_DIRECTORY_MISSING",
    };
  }

  const format: SniffedImageFormat = sniffImageFormat(bytes);
  if (!RANDOM_IMAGE_SAVE_EXTENSIONS.has(format)) {
    return {
      ok: false,
      outcome: "unsupportedFormat",
      message: "GALLERY_UNSUPPORTED_FORMAT",
    };
  }

  const dimensions: ImageDimensions | null = await readImageDimensions(bytes);
  if (dimensions === null) {
    return {
      ok: false,
      outcome: "failed",
      message: "GALLERY_UPLOAD_FAILED",
    };
  }
  if (!isSendablePhotoDimensions(dimensions)) {
    return {
      ok: false,
      outcome: "invalidDimensions",
      width: dimensions.width,
      height: dimensions.height,
      message: "GALLERY_INVALID_DIMENSIONS",
    };
  }

  try {
    const stored: StoreRandomImageResult = await storeRandomImage(directory, bytes);
    if (stored.status === "stored") {
      return {
        ok: true,
        outcome: "added",
        fileName: stored.fileName,
        message: "GALLERY_IMAGE_ADDED",
      };
    }
    if (stored.status === "existing") {
      return {
        ok: true,
        outcome: "existing",
        fileName: stored.fileName,
        message: "GALLERY_IMAGE_EXISTING",
      };
    }
    return {
      ok: false,
      outcome: "unsupportedFormat",
      message: "GALLERY_UNSUPPORTED_FORMAT",
    };
  } catch (_error: unknown) {
    return {
      ok: false,
      outcome: "failed",
      message: "GALLERY_UPLOAD_FAILED",
    };
  }
}
