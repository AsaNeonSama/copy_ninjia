import {
  MINI_APP_GALLERY_BLOB_CACHE_MAX,
  MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES,
  MINI_APP_GALLERY_CACHE_KEY_PREFIX,
  MINI_APP_GALLERY_CACHE_TTL_MS,
} from "../consts/miniApp/gallery";
import { MINUTE_MS } from "../consts/time";
import type { CachedGalleryBinaryEntry } from "../types/miniApp/gallery";

/** 图库 7 天协商缓存内存层与钉住集合的只读诊断快照（仅供单元测试断言使用）。 */
export interface MiniAppGalleryImageCacheDebugSnapshot {
  /** 当前内存热层缓存条目数。 */
  readonly memoryEntryCount: number;
  /** 当前内存热层缓存累计字节数。 */
  readonly memoryBytes: number;
  /** 当前内存热层缓存中的文件名只读集合。 */
  readonly memoryFileNames: ReadonlySet<string>;
  /** 当前可见图库页钉住的文件名只读集合。 */
  readonly pinnedFileNames: ReadonlySet<string>;
}

/** 单页生命周期内按需初始化的图库二进制与 `ETag` 内存协商缓存表（作为 `CacheStorage` 热层与无 `caches` 环境的回退层，绝不挂到 `globalThis`）。 */
let memoryGalleryCache: Map<string, Readonly<CachedGalleryBinaryEntry>> | null = null;
/** 单页生命周期内的图库内存缓存累计字节数（与 `memoryGalleryCache` 同步维护）。 */
let memoryGalleryCacheBytes: number = 0;
/** 当前可见图库页面缩略图与预览大图钉住的文件名集合（内存与持久化缓存淘汰时优先跳过）。 */
let pinnedGalleryFileNames: Set<string> | null = null;

/**
 * 构造专用于浏览器 `CacheStorage` 的标准化虚拟 `https:` 缓存键（与真实网络 URL 及一次性 `?e=` 密文彻底隔离）。
 *
 * @param fileName 图库图片文件名
 * @returns 标准化虚拟缓存键 URL
 */
export function buildGalleryCacheUrl(fileName: string): string {
  return `${MINI_APP_GALLERY_CACHE_KEY_PREFIX}${encodeURIComponent(fileName)}`;
}

/**
 * 判断图库缓存条目的写入时间是否在 7 天（`MINI_APP_GALLERY_CACHE_TTL_MS`）有效窗口内
 * （允许最多 1 分钟的本机时钟回拨容差）。
 *
 * @param cachedAt 缓存条目的写入毫秒时间戳
 * @param nowMs 当前本机毫秒时间戳（缺省取 `Date.now()`）
 * @returns 写入时间合法且尚未满 7 天时返回 `true`
 */
export function isGalleryCacheEntryFresh(
  cachedAt: number,
  nowMs: number = Date.now()
): boolean {
  return (
    Number.isFinite(cachedAt) &&
    cachedAt > 0 &&
    cachedAt <= nowMs + MINUTE_MS &&
    nowMs - cachedAt < MINI_APP_GALLERY_CACHE_TTL_MS
  );
}

/**
 * 获取或按需在模块私有闭包初始化图库二进制与 `ETag` 内存协商缓存表
 * （作为 `CacheStorage` 热层与无 `caches` 环境的回退层）。
 *
 * @returns 文件名到缓存条目的可变映射表
 */
function getMemoryGalleryCache(): Map<string, Readonly<CachedGalleryBinaryEntry>> {
  if (memoryGalleryCache !== null) {
    return memoryGalleryCache;
  }
  const created: Map<string, Readonly<CachedGalleryBinaryEntry>> = new Map();
  memoryGalleryCache = created;
  memoryGalleryCacheBytes = 0;
  return created;
}

/**
 * 获取或按需在模块私有闭包初始化当前可见图库页钉住的文件名集合。
 *
 * @returns 当前钉住的图库文件名可变集合
 */
function getPinnedGalleryFileNames(): Set<string> {
  if (pinnedGalleryFileNames !== null) {
    return pinnedGalleryFileNames;
  }
  const created: Set<string> = new Set<string>();
  pinnedGalleryFileNames = created;
  return created;
}

/**
 * 读取当前可见图库页钉住的文件名只读集合（尚未初始化时返回 `null`）。
 *
 * @returns 钉住文件名只读集合或 `null`
 */
export function getPinnedGalleryFileNamesReadonly(): ReadonlySet<string> | null {
  return pinnedGalleryFileNames;
}

/**
 * 从内存图库缓存表删除指定文件名条目并同步扣减累计字节计数。
 *
 * @param memoryCache 内存图库缓存表
 * @param fileName 待删除的图库文件名
 * @returns 条目原本存在并已删除时返回 `true`
 */
function deleteMemoryCacheEntry(
  memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>>,
  fileName: string
): boolean {
  const existing: Readonly<CachedGalleryBinaryEntry> | undefined =
    memoryCache.get(fileName);
  if (existing === undefined) {
    return false;
  }
  memoryCache.delete(fileName);
  memoryGalleryCacheBytes -= existing.blob.size;
  return true;
}

/**
 * 按最久未访问（Map 插入）顺序淘汰非当前钉住的内存缓存条目，
 * 直到条数不超过 `MINI_APP_GALLERY_BLOB_CACHE_MAX` 且总字节数不超过 `MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES`。
 *
 * 边界行为：若全部剩余条目均为当前钉住项且仍超出条数或字节上限，则确定性停止淘汰并保留全部钉住项，
 * 防止当前可见页大图互挤出内存丢失 `ETag` 退化为整图重下；待翻页或卸载调用 `syncPinnedMiniAppGalleryImages`
 * 解除钉住后立即按相同规则回收超限的非钉住条目。
 *
 * @param memoryCache 内存图库缓存表
 */
function evictMemoryCacheOverflow(
  memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>>
): void {
  let totalBytes: number = memoryGalleryCacheBytes;
  if (
    memoryCache.size <= MINI_APP_GALLERY_BLOB_CACHE_MAX &&
    totalBytes <= MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES
  ) {
    return;
  }
  const pinnedNames: ReadonlySet<string> | null = pinnedGalleryFileNames;
  for (const [oldestName, oldestEntry] of memoryCache) {
    if (
      memoryCache.size <= MINI_APP_GALLERY_BLOB_CACHE_MAX &&
      totalBytes <= MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES
    ) {
      break;
    }
    if (pinnedNames?.has(oldestName) === true) {
      continue;
    }
    memoryCache.delete(oldestName);
    totalBytes -= oldestEntry.blob.size;
  }
  memoryGalleryCacheBytes = totalBytes;
}

/**
 * 从内存热层读取指定文件名的有效缓存条目；命中且未满 7 天时刷新 LRU 顺序并返回，过期或损坏时顺带清除。
 *
 * @param fileName 图库图片文件名
 * @param nowMs 当前本机毫秒时间戳
 * @returns 命中的有效内存缓存条目，未命中或已过期时返回 `null`
 */
export function readMemoryGalleryCacheEntry(
  fileName: string,
  nowMs: number
): Readonly<CachedGalleryBinaryEntry> | null {
  const memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>> =
    getMemoryGalleryCache();
  const memEntry: Readonly<CachedGalleryBinaryEntry> | undefined =
    memoryCache.get(fileName);
  if (memEntry === undefined) {
    return null;
  }
  if (
    memEntry.etag.trim().length > 0 &&
    isGalleryCacheEntryFresh(memEntry.cachedAt, nowMs)
  ) {
    memoryCache.delete(fileName);
    memoryCache.set(fileName, memEntry);
    return memEntry;
  }
  deleteMemoryCacheEntry(memoryCache, fileName);
  return null;
}

/**
 * 将图库缓存条目写入或覆盖至内存缓存表，同步维护总字节计数；
 * 未钉住且自身超过 `MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES` 的条目只移除同名旧条目、不写入内存热层；
 * 超出 `MINI_APP_GALLERY_BLOB_CACHE_MAX` 或 `MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES` 时，
 * 按最久未访问顺序优先淘汰未钉住条目（全为钉住项时确定性保留直至解钉）。
 *
 * @param fileName 图库图片文件名
 * @param entry 完整的二进制缓存条目
 */
export function setMemoryGalleryCacheEntry(
  fileName: string,
  entry: Readonly<CachedGalleryBinaryEntry>
): void {
  const memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>> =
    getMemoryGalleryCache();
  deleteMemoryCacheEntry(memoryCache, fileName);
  if (
    entry.blob.size > MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES &&
    pinnedGalleryFileNames?.has(fileName) !== true
  ) {
    return;
  }
  memoryCache.set(fileName, entry);
  memoryGalleryCacheBytes += entry.blob.size;
  evictMemoryCacheOverflow(memoryCache);
}

/**
 * 按文件名从内存热层驱逐单个图库缓存条目并同步扣减累计字节数。
 *
 * @param fileName 待删除的图库文件名
 */
export function evictMemoryGalleryCacheEntry(fileName: string): void {
  const memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>> =
    getMemoryGalleryCache();
  deleteMemoryCacheEntry(memoryCache, fileName);
}

/**
 * 清扫内存热层缓存中已满 7 天或缺少 `ETag` 的陈旧图库条目。
 *
 * @param nowMs 当前本机毫秒时间戳
 */
export function pruneExpiredMemoryCacheEntries(nowMs: number): void {
  const memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>> =
    getMemoryGalleryCache();
  for (const [fileName, entry] of memoryCache) {
    if (
      entry.etag.trim().length === 0 ||
      !isGalleryCacheEntryFresh(entry.cachedAt, nowMs)
    ) {
      deleteMemoryCacheEntry(memoryCache, fileName);
    }
  }
}

/**
 * 同步当前可见图库页（缩略图与预览大图）钉住的文件名集合；
 * 钉住期间内存与 `CacheStorage` 容量淘汰会优先跳过这些条目，防止单页大图互挤出内存丢失 `ETag` 退化为整图重下；
 * 翻页或组件卸载解除旧条目钉住时，会立即按条数与字节双上限回收已不再钉住的超限内存条目。
 *
 * 边界行为：若当前仍被钉住的条目自身超过 `MINI_APP_GALLERY_BLOB_CACHE_MAX` 或 `MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES`
 * 且已无非钉住条目可淘汰，则确定性保留全部当前钉住项直至下一次同步解钉。
 *
 * @param fileNames 当前可见需钉住的图库文件名集合（卸载时传空集合即可全部解钉）
 */
export function syncPinnedMiniAppGalleryImages(
  fileNames: Iterable<string>
): void {
  const pinned: Set<string> = getPinnedGalleryFileNames();
  pinned.clear();
  for (const fileName of fileNames) {
    if (fileName.length > 0) {
      pinned.add(fileName);
    }
  }
  if (memoryGalleryCache !== null && memoryGalleryCache.size > 0) {
    evictMemoryCacheOverflow(memoryGalleryCache);
  }
}

/**
 * 读取图库 7 天协商缓存内存层与钉住集合的只读诊断快照（仅供单元测试断言使用）。
 *
 * @returns 包含内存条目数、内存累计字节数、内存文件名集合与钉住文件名集合的只读快照
 */
export function inspectMiniAppGalleryImageCacheForTest(): Readonly<MiniAppGalleryImageCacheDebugSnapshot> {
  return {
    memoryEntryCount: memoryGalleryCache?.size ?? 0,
    memoryBytes: memoryGalleryCacheBytes,
    memoryFileNames: new Set<string>(memoryGalleryCache?.keys() ?? []),
    pinnedFileNames: new Set<string>(pinnedGalleryFileNames ?? []),
  };
}

/**
 * 清空内存热层缓存表与累计字节计数（保留钉住集合，供模拟冷重启测试使用）。
 */
export function clearMemoryGalleryCacheOnly(): void {
  memoryGalleryCache?.clear();
  memoryGalleryCache = null;
  memoryGalleryCacheBytes = 0;
}

/**
 * 同时清空内存热层缓存表、累计字节计数与钉住文件名集合（供测试全量重置使用）。
 */
export function clearMemoryAndPinnedGalleryCache(): void {
  clearMemoryGalleryCacheOnly();
  pinnedGalleryFileNames?.clear();
  pinnedGalleryFileNames = null;
}
