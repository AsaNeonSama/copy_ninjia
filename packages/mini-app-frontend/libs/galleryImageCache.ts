import { MINI_APP_GALLERY_CACHED_AT_HEADER } from "../consts/miniApp/gallery";
import type {
  CachedGalleryBinaryEntry,
  MiniAppGalleryCacheBucket,
} from "../types/miniApp/gallery";
import {
  deleteGalleryCacheStorageBucket,
  enqueueGalleryCacheStoragePrune,
  markGalleryCacheStorageKeyWriteStarted,
  openMiniAppGalleryCacheBucket,
  parseFreshCacheResponseMeta,
  recordGalleryCacheStorageKeyDeleted,
  recordGalleryCacheStorageKeyPresent,
  recordGalleryCacheStorageKeyWritten,
  resetGalleryCacheStorageRuntimeState,
  scheduleInitialMiniAppGalleryCachePrune,
  waitForMiniAppGalleryCacheTrimForTest,
} from "./galleryImageCacheStorage";
import type { ParsedGalleryCacheEntryMeta } from "./galleryImageCacheStorage";
import {
  buildGalleryCacheUrl,
  clearMemoryAndPinnedGalleryCache,
  clearMemoryGalleryCacheOnly,
  evictMemoryGalleryCacheEntry,
  inspectMiniAppGalleryImageCacheForTest,
  pruneExpiredMemoryCacheEntries,
  readMemoryGalleryCacheEntry,
  setMemoryGalleryCacheEntry,
  syncPinnedMiniAppGalleryImages,
} from "./galleryImageMemoryCache";
import type { MiniAppGalleryImageCacheDebugSnapshot } from "./galleryImageMemoryCache";

export {
  inspectMiniAppGalleryImageCacheForTest,
  syncPinnedMiniAppGalleryImages,
  waitForMiniAppGalleryCacheTrimForTest,
};
export type { MiniAppGalleryImageCacheDebugSnapshot };

/** 写入图库 7 天协商缓存条目时的参数。 */
export interface WriteCachedGalleryImageOptions {
  /** 图库图片文件名。 */
  readonly fileName: string;
  /** 服务端返回的图片原始二进制 `Blob`。 */
  readonly blob: Blob;
  /** 服务端响应下发的 `ETag` 字符串。 */
  readonly etag: string;
  /** 可选写入时刻毫秒时间戳（缺省取 `Date.now()`）。 */
  readonly nowMs?: number;
}

/**
 * 清扫内存缓存表与 `CacheStorage` 持久化桶中已满 7 天或缺少 `ETag`/时间戳的陈旧图库条目，
 * 并与后台条数上限收口严格串行排队，在同一次 `keys()` 扫描后同步按 `MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES` 收口超限条目。
 *
 * @param nowMs 当前本机毫秒时间戳（缺省取 `Date.now()`）
 */
export async function pruneExpiredMiniAppGalleryCache(
  nowMs: number = Date.now()
): Promise<void> {
  pruneExpiredMemoryCacheEntries(nowMs);
  await enqueueGalleryCacheStoragePrune(nowMs);
}

/**
 * 读取指定图库图片文件的 7 天协商缓存条目（优先命中内存热层并刷新 LRU 顺序，其次从 `CacheStorage` 恢复并回填内存层）；
 * 首轮读取仅在后台非阻塞排期一次与写入收口串行的全桶过期清扫，单条读取本身立即校验 7 天时效，过期或损坏条目即刻删除并返回 `null`。
 *
 * @param fileName 图库图片文件名
 * @param nowMs 当前本机毫秒时间戳（缺省取 `Date.now()`）
 * @returns 有效且未满 7 天的缓存条目；未命中或已过期时返回 `null`
 */
export async function readCachedMiniAppGalleryImage(
  fileName: string,
  nowMs: number = Date.now()
): Promise<Readonly<CachedGalleryBinaryEntry> | null> {
  scheduleInitialMiniAppGalleryCachePrune(nowMs);

  const memEntry: Readonly<CachedGalleryBinaryEntry> | null =
    readMemoryGalleryCacheEntry(fileName, nowMs);
  if (memEntry !== null) {
    return memEntry;
  }

  const bucket: Readonly<MiniAppGalleryCacheBucket> | null =
    await openMiniAppGalleryCacheBucket();
  if (bucket === null) {
    return null;
  }
  const cacheUrl: string = buildGalleryCacheUrl(fileName);
  try {
    const matched: Response | undefined = await bucket.match(cacheUrl);
    if (matched === undefined) {
      return null;
    }
    const meta: Readonly<ParsedGalleryCacheEntryMeta> | null =
      parseFreshCacheResponseMeta(matched, nowMs);
    if (meta === null) {
      const removed: boolean = await bucket.delete(cacheUrl);
      recordGalleryCacheStorageKeyDeleted(cacheUrl, removed);
      return null;
    }
    recordGalleryCacheStorageKeyPresent(cacheUrl);
    const blob: Blob = await matched.blob();
    const hydrated: Readonly<CachedGalleryBinaryEntry> = {
      blob,
      etag: meta.etag,
      cachedAt: meta.cachedAt,
    };
    setMemoryGalleryCacheEntry(fileName, hydrated);
    return hydrated;
  } catch (_error: unknown) {
    return null;
  }
}

/**
 * 将服务端新下发的图库图片 `Blob` 与 `ETag` 写入内存热层与 `CacheStorage`（记录写入时间戳以在满 7 天后强制重拉）；
 * `ETag` 空白时跳过写入；仅对未追踪的新增键递增 `CacheStorage` 条目计数，超限时在后台排期单飞清扫按 `keys()` 序淘汰最早非钉住条目，
 * 本函数在 `put` 落定后即返回、不等待清扫完成。
 *
 * @param options 图库缓存条目写入参数（含文件名、二进制 `Blob`、响应 `ETag` 与可选写入时间戳）
 */
export async function writeCachedMiniAppGalleryImage({
  fileName,
  blob,
  etag,
  nowMs,
}: Readonly<WriteCachedGalleryImageOptions>): Promise<void> {
  const trimmedEtag: string = etag.trim();
  if (trimmedEtag.length === 0) {
    return;
  }
  const cachedAt: number = nowMs ?? Date.now();
  setMemoryGalleryCacheEntry(fileName, {
    blob,
    etag: trimmedEtag,
    cachedAt,
  });
  const cacheUrl: string = buildGalleryCacheUrl(fileName);
  markGalleryCacheStorageKeyWriteStarted(cacheUrl);
  const bucket: Readonly<MiniAppGalleryCacheBucket> | null =
    await openMiniAppGalleryCacheBucket();
  if (bucket === null) {
    return;
  }
  const contentType: string =
    blob.type.length > 0 ? blob.type : "application/octet-stream";
  const response: Response = new Response(blob, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "ETag": trimmedEtag,
      [MINI_APP_GALLERY_CACHED_AT_HEADER]: String(cachedAt),
    },
  });
  try {
    await bucket.put(cacheUrl, response);
  } catch (_error: unknown) {
    // 忽略受限宿主环境 CacheStorage 写入异常，内存协商缓存仍保持可用
    return;
  }
  recordGalleryCacheStorageKeyWritten(bucket, cacheUrl);
}

/**
 * 立即从内存缓存表与 `CacheStorage` 持久化桶中驱逐指定文件名的图库缓存（图片被删除或服务端返回 `404` 时调用）。
 *
 * @param fileName 图库图片文件名
 */
export async function evictCachedMiniAppGalleryImage(
  fileName: string
): Promise<void> {
  evictMemoryGalleryCacheEntry(fileName);
  const bucket: Readonly<MiniAppGalleryCacheBucket> | null =
    await openMiniAppGalleryCacheBucket();
  if (bucket === null) {
    return;
  }
  const cacheUrl: string = buildGalleryCacheUrl(fileName);
  try {
    const removed: boolean = await bucket.delete(cacheUrl);
    recordGalleryCacheStorageKeyDeleted(cacheUrl, removed);
  } catch (_error: unknown) {
    // 忽略受限宿主环境 CacheStorage 删除异常
  }
}

/**
 * 仅清空图库 7 天协商缓存的内存热层与首轮清扫状态、保留持久化 `CacheStorage`（供模拟 WebView 冷重启的单元测试使用）。
 */
export function resetMiniAppGalleryMemoryCacheForTest(): void {
  clearMemoryGalleryCacheOnly();
  resetGalleryCacheStorageRuntimeState();
}

/**
 * 重置图库 7 天协商缓存的全部内存、钉住集合与持久化状态（仅供测试隔离使用）。
 */
export async function clearMiniAppGalleryImageCacheForTest(): Promise<void> {
  clearMemoryAndPinnedGalleryCache();
  resetGalleryCacheStorageRuntimeState();
  await deleteGalleryCacheStorageBucket();
}
