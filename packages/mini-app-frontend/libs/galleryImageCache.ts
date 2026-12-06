import {
  MINI_APP_GALLERY_BLOB_CACHE_MAX,
  MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES,
  MINI_APP_GALLERY_CACHE_KEY_PREFIX,
  MINI_APP_GALLERY_CACHE_NAME,
  MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE,
  MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES,
  MINI_APP_GALLERY_CACHE_TTL_MS,
  MINI_APP_GALLERY_CACHED_AT_HEADER,
} from "../consts/miniApp/gallery";
import { MINUTE_MS } from "../consts/time";
import type {
  CachedGalleryBinaryEntry,
  MiniAppGalleryCacheBucket,
  MiniAppGalleryCacheStorage,
} from "../types/miniApp/gallery";
import type {
  MiniAppGalleryCacheTrimState,
  TelegramWindow,
} from "../types/miniApp/host";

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

/** 已解析并通过 7 天时效校验的持久化缓存条目元数据。 */
interface ParsedCacheEntryMeta {
  /** 缓存条目携带的服务端原始 `ETag`。 */
  readonly etag: string;
  /** 缓存条目写入时的本机毫秒时间戳。 */
  readonly cachedAt: number;
}

/**
 * 构造专用于浏览器 `CacheStorage` 的标准化虚拟 `https:` 缓存键（与真实网络 URL 及一次性 `?e=` 密文彻底隔离）。
 *
 * @param fileName 图库图片文件名
 * @returns 标准化虚拟缓存键 URL
 */
function buildGalleryCacheUrl(fileName: string): string {
  return `${MINI_APP_GALLERY_CACHE_KEY_PREFIX}${encodeURIComponent(fileName)}`;
}

/**
 * 获取或按需在全局宿主页签上下文初始化图库二进制与 `ETag` 内存协商缓存表
 * （作为 `CacheStorage` 热层与无 `caches` 环境的回退层）。
 *
 * @returns 文件名到缓存条目的可变映射表
 */
function getMemoryGalleryCache(): Map<string, Readonly<CachedGalleryBinaryEntry>> {
  const tgWindow: TelegramWindow = globalThis;
  const existing: Map<string, Readonly<CachedGalleryBinaryEntry>> | undefined =
    tgWindow.__copyNinjaGalleryBinaryCache;
  if (existing !== undefined) {
    return existing;
  }
  const created: Map<string, Readonly<CachedGalleryBinaryEntry>> = new Map();
  tgWindow.__copyNinjaGalleryBinaryCache = created;
  tgWindow.__copyNinjaGalleryBinaryCacheBytes = 0;
  return created;
}

/**
 * 获取或按需在全局宿主页签上下文初始化当前可见图库页钉住的文件名集合。
 *
 * @returns 当前钉住的图库文件名可变集合
 */
function getPinnedGalleryFileNames(): Set<string> {
  const tgWindow: TelegramWindow = globalThis;
  const existing: Set<string> | undefined =
    tgWindow.__copyNinjaGalleryPinnedFileNames;
  if (existing !== undefined) {
    return existing;
  }
  const created: Set<string> = new Set<string>();
  tgWindow.__copyNinjaGalleryPinnedFileNames = created;
  return created;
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
  const tgWindow: TelegramWindow = globalThis;
  tgWindow.__copyNinjaGalleryBinaryCacheBytes =
    (tgWindow.__copyNinjaGalleryBinaryCacheBytes ?? 0) - existing.blob.size;
  return true;
}

/**
 * 按最久未访问（Map 插入）顺序淘汰非当前钉住（未在 `__copyNinjaGalleryPinnedFileNames` 中）的内存缓存条目，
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
  const tgWindow: TelegramWindow = globalThis;
  let totalBytes: number = tgWindow.__copyNinjaGalleryBinaryCacheBytes ?? 0;
  if (
    memoryCache.size <= MINI_APP_GALLERY_BLOB_CACHE_MAX &&
    totalBytes <= MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES
  ) {
    return;
  }
  const pinnedFileNames: ReadonlySet<string> | undefined =
    tgWindow.__copyNinjaGalleryPinnedFileNames;
  for (const [oldestName, oldestEntry] of memoryCache) {
    if (
      memoryCache.size <= MINI_APP_GALLERY_BLOB_CACHE_MAX &&
      totalBytes <= MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES
    ) {
      break;
    }
    if (pinnedFileNames?.has(oldestName) === true) {
      continue;
    }
    memoryCache.delete(oldestName);
    totalBytes -= oldestEntry.blob.size;
  }
  tgWindow.__copyNinjaGalleryBinaryCacheBytes = totalBytes;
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
function setMemoryCacheEntry(
  fileName: string,
  entry: Readonly<CachedGalleryBinaryEntry>
): void {
  const memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>> =
    getMemoryGalleryCache();
  deleteMemoryCacheEntry(memoryCache, fileName);
  const tgWindow: TelegramWindow = globalThis;
  if (
    entry.blob.size > MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES &&
    tgWindow.__copyNinjaGalleryPinnedFileNames?.has(fileName) !== true
  ) {
    return;
  }
  memoryCache.set(fileName, entry);
  tgWindow.__copyNinjaGalleryBinaryCacheBytes =
    (tgWindow.__copyNinjaGalleryBinaryCacheBytes ?? 0) + entry.blob.size;
  evictMemoryCacheOverflow(memoryCache);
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
  const tgWindow: TelegramWindow = globalThis;
  const memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>> | undefined =
    tgWindow.__copyNinjaGalleryBinaryCache;
  if (memoryCache !== undefined && memoryCache.size > 0) {
    evictMemoryCacheOverflow(memoryCache);
  }
}

/**
 * 尝试打开浏览器标准 `CacheStorage` 中的图库缓存桶；
 * 宿主未实现 `caches`、处于受限隐私模式或存储抛出异常时安全返回 `null`。
 *
 * @returns 已打开的图库缓存桶，不可用或失败时返回 `null`
 */
async function openMiniAppGalleryCacheBucket(): Promise<Readonly<MiniAppGalleryCacheBucket> | null> {
  const tgWindow: TelegramWindow = globalThis;
  const cacheStorage: Readonly<MiniAppGalleryCacheStorage> | undefined =
    tgWindow.caches;
  if (
    cacheStorage === undefined ||
    typeof cacheStorage.open !== "function"
  ) {
    return null;
  }
  try {
    return await cacheStorage.open(MINI_APP_GALLERY_CACHE_NAME);
  } catch (_error: unknown) {
    return null;
  }
}

/**
 * 判断图库缓存条目的写入时间是否在 7 天（`MINI_APP_GALLERY_CACHE_TTL_MS`）有效窗口内
 * （允许最多 1 分钟的本机时钟回拨容差）。
 *
 * @param cachedAt 缓存条目的写入毫秒时间戳
 * @param nowMs 当前本机毫秒时间戳（缺省取 `Date.now()`）
 * @returns 写入时间合法且尚未满 7 天时返回 `true`
 */
function isGalleryCacheEntryFresh(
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
 * 解析并校验 `CacheStorage` 命中响应头的 `ETag` 与 7 天写入时间戳。
 *
 * @param response `CacheStorage` 中匹配的响应对象
 * @param nowMs 当前毫秒时间戳
 * @returns 合法且未过期时返回 `{ etag, cachedAt }`，否则返回 `null`
 */
function parseFreshCacheResponseMeta(
  response: Response,
  nowMs: number
): Readonly<ParsedCacheEntryMeta> | null {
  const etag: string = response.headers.get("etag")?.trim() ?? "";
  const rawCachedAt: string =
    response.headers.get(MINI_APP_GALLERY_CACHED_AT_HEADER)?.trim() ?? "";
  if (etag.length === 0 || rawCachedAt.length === 0) {
    return null;
  }
  const cachedAt: number = Number(rawCachedAt);
  if (!isGalleryCacheEntryFresh(cachedAt, nowMs)) {
    return null;
  }
  return { etag, cachedAt };
}

/**
 * 当 `CacheStorage` 桶内受管条目数超出 `MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES` 时，
 * 按 `keys()` 顺序分批删除最早的非钉住条目（不调用 `match()` 读取响应体）。
 *
 * @param bucket 已打开的图库 `CacheStorage` 缓存桶
 * @param managedKeyUrls 按 `keys()` 顺序排列的受管缓存键 URL 列表
 * @returns 淘汰完成后的受管条目剩余数量
 */
async function trimGalleryCacheBucketEntries(
  bucket: Readonly<MiniAppGalleryCacheBucket>,
  managedKeyUrls: readonly string[]
): Promise<number> {
  const excessCount: number =
    managedKeyUrls.length - MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES;
  if (excessCount <= 0) {
    return managedKeyUrls.length;
  }
  const tgWindow: TelegramWindow = globalThis;
  const pinnedNames: ReadonlySet<string> | undefined =
    tgWindow.__copyNinjaGalleryPinnedFileNames;
  const pinnedUrls: Set<string> | null =
    pinnedNames !== undefined && pinnedNames.size > 0
      ? new Set<string>(
        Array.from(pinnedNames, (name: string): string =>
          buildGalleryCacheUrl(name)
        )
      )
      : null;
  const keysToDelete: string[] = [];
  for (const keyUrl of managedKeyUrls) {
    if (keysToDelete.length >= excessCount) {
      break;
    }
    if (pinnedUrls?.has(keyUrl) === true) {
      continue;
    }
    keysToDelete.push(keyUrl);
  }
  let deletedCount: number = 0;
  for (
    let offset: number = 0;
    offset < keysToDelete.length;
    offset += MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE
  ) {
    const batch: readonly string[] = keysToDelete.slice(
      offset,
      offset + MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE
    );
    const settled: PromiseSettledResult<boolean>[] = await Promise.allSettled(
      batch.map((keyUrl: string): Promise<boolean> => bucket.delete(keyUrl))
    );
    for (const result of settled) {
      if (result.status === "fulfilled" && result.value) {
        deletedCount += 1;
      }
    }
  }
  return managedKeyUrls.length - deletedCount;
}

/**
 * 内部单飞执行器：让出一次微任务以合并同轮次并发 `writeCachedMiniAppGalleryImage`，
 * 随后按 `keys()` 顺序执行有界条数上限清扫；若扫描启动后又有新写入到达则追加一次复查。
 *
 * @param state 当前绑定的单飞清扫状态对象
 * @param bucket 已打开的图库 `CacheStorage` 缓存桶
 */
async function runSingleFlightCacheStorageTrim(
  state: MiniAppGalleryCacheTrimState,
  bucket: Readonly<MiniAppGalleryCacheBucket>
): Promise<void> {
  const tgWindow: TelegramWindow = globalThis;
  try {
    // 让出一次微任务，合并同轮次并发完成的多张图片写入，避免重复全桶 keys()。
    await Promise.resolve();
    while (
      tgWindow.__copyNinjaGalleryCacheTrimState === state &&
      typeof bucket.keys === "function"
    ) {
      state.rerunRequested = false;
      const requests: readonly Request[] = await bucket.keys();
      if (tgWindow.__copyNinjaGalleryCacheTrimState !== state) {
        break;
      }
      const managedKeyUrls: string[] = [];
      for (const req of requests) {
        if (req.url.startsWith(MINI_APP_GALLERY_CACHE_KEY_PREFIX)) {
          managedKeyUrls.push(req.url);
        }
      }
      const remainingCount: number = await trimGalleryCacheBucketEntries(
        bucket,
        managedKeyUrls
      );
      if (tgWindow.__copyNinjaGalleryCacheTrimState === state) {
        tgWindow.__copyNinjaGalleryCacheStorageEntryCount = remainingCount;
      }
      if (!state.rerunRequested) {
        break;
      }
    }
  } catch (_error: unknown) {
    // 忽略受限宿主环境 CacheStorage 条数上限清扫失败
  } finally {
    if (tgWindow.__copyNinjaGalleryCacheTrimState === state) {
      tgWindow.__copyNinjaGalleryCacheTrimState = undefined;
    }
  }
}

/**
 * 在后台排期 `CacheStorage` 图库条数上限单飞清扫；已有在途清扫时只登记一次复查。
 * 清扫自身吞掉存储异常、不会 reject，调用方不等待其完成；在途承诺登记在 `__copyNinjaGalleryCacheTrimState`。
 *
 * @param bucket 已打开的图库 `CacheStorage` 缓存桶
 */
function scheduleMiniAppGalleryCacheStorageTrim(
  bucket: Readonly<MiniAppGalleryCacheBucket>
): void {
  if (typeof bucket.keys !== "function") {
    return;
  }
  const tgWindow: TelegramWindow = globalThis;
  const existing: MiniAppGalleryCacheTrimState | undefined =
    tgWindow.__copyNinjaGalleryCacheTrimState;
  if (existing !== undefined) {
    existing.rerunRequested = true;
    return;
  }
  const state: MiniAppGalleryCacheTrimState = {
    promise: Promise.resolve(),
    rerunRequested: false,
  };
  tgWindow.__copyNinjaGalleryCacheTrimState = state;
  state.promise = runSingleFlightCacheStorageTrim(state, bucket);
}

/**
 * 在已知 `CacheStorage` 条目计数上安全扣减 1 条（受限或未初始化时保持原样）。
 */
function decrementTrackedCacheStorageCount(): void {
  const tgWindow: TelegramWindow = globalThis;
  const tracked: number | undefined =
    tgWindow.__copyNinjaGalleryCacheStorageEntryCount;
  if (typeof tracked === "number" && tracked > 0) {
    tgWindow.__copyNinjaGalleryCacheStorageEntryCount = tracked - 1;
  }
}

/**
 * 清扫内存缓存表与 `CacheStorage` 持久化桶中已满 7 天或缺少 `ETag`/时间戳的陈旧图库条目，
 * 并在同一次 `keys()` 扫描后同步按 `MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES` 收口超限条目。
 *
 * @param nowMs 当前本机毫秒时间戳（缺省取 `Date.now()`）
 */
export async function pruneExpiredMiniAppGalleryCache(
  nowMs: number = Date.now()
): Promise<void> {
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
  const bucket: Readonly<MiniAppGalleryCacheBucket> | null =
    await openMiniAppGalleryCacheBucket();
  if (bucket === null || typeof bucket.keys !== "function") {
    return;
  }
  try {
    const requests: readonly Request[] = await bucket.keys();
    const managedKeyUrls: string[] = [];
    for (const req of requests) {
      if (req.url.startsWith(MINI_APP_GALLERY_CACHE_KEY_PREFIX)) {
        managedKeyUrls.push(req.url);
      }
    }
    const deletedUrls: Set<string> = new Set<string>();
    for (
      let offset: number = 0;
      offset < managedKeyUrls.length;
      offset += MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE
    ) {
      const batch: readonly string[] = managedKeyUrls.slice(
        offset,
        offset + MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE
      );
      await Promise.allSettled(
        batch.map(async (keyUrl: string): Promise<void> => {
          const matched: Response | undefined = await bucket.match(keyUrl);
          if (matched === undefined) {
            deletedUrls.add(keyUrl);
            return;
          }
          if (parseFreshCacheResponseMeta(matched, nowMs) === null) {
            await bucket.delete(keyUrl);
            deletedUrls.add(keyUrl);
          }
        })
      );
    }
    const survivingKeyUrls: string[] = managedKeyUrls.filter(
      (keyUrl: string): boolean => !deletedUrls.has(keyUrl)
    );
    const remainingCount: number = await trimGalleryCacheBucketEntries(
      bucket,
      survivingKeyUrls
    );
    const tgWindow: TelegramWindow = globalThis;
    tgWindow.__copyNinjaGalleryCacheStorageEntryCount = remainingCount;
  } catch (_error: unknown) {
    // 忽略受限宿主环境 CacheStorage 清扫失败
  }
}

/**
 * 读取指定图库图片文件的 7 天协商缓存条目（优先命中内存热层并刷新 LRU 顺序，其次从 `CacheStorage` 恢复并回填内存层）；
 * 首轮读取通过单飞 `Promise` 共享一次过期持久化条目清扫并在完成后继续读写，过期或损坏条目立即删除并返回 `null`。
 *
 * @param fileName 图库图片文件名
 * @param nowMs 当前本机毫秒时间戳（缺省取 `Date.now()`）
 * @returns 有效且未满 7 天的缓存条目；未命中或已过期时返回 `null`
 */
export async function readCachedMiniAppGalleryImage(
  fileName: string,
  nowMs: number = Date.now()
): Promise<Readonly<CachedGalleryBinaryEntry> | null> {
  const tgWindow: TelegramWindow = globalThis;
  let prunePromise: Promise<void> | undefined =
    tgWindow.__copyNinjaGalleryCachePrunePromise;
  if (prunePromise === undefined) {
    prunePromise = pruneExpiredMiniAppGalleryCache(nowMs);
    tgWindow.__copyNinjaGalleryCachePrunePromise = prunePromise;
  }
  await prunePromise;

  const memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>> =
    getMemoryGalleryCache();
  const memEntry: Readonly<CachedGalleryBinaryEntry> | undefined =
    memoryCache.get(fileName);
  if (memEntry !== undefined) {
    if (
      memEntry.etag.trim().length > 0 &&
      isGalleryCacheEntryFresh(memEntry.cachedAt, nowMs)
    ) {
      memoryCache.delete(fileName);
      memoryCache.set(fileName, memEntry);
      return memEntry;
    }
    deleteMemoryCacheEntry(memoryCache, fileName);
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
    const meta: Readonly<ParsedCacheEntryMeta> | null =
      parseFreshCacheResponseMeta(matched, nowMs);
    if (meta === null) {
      const removed: boolean = await bucket.delete(cacheUrl);
      if (removed) {
        decrementTrackedCacheStorageCount();
      }
      return null;
    }
    const blob: Blob = await matched.blob();
    const hydrated: Readonly<CachedGalleryBinaryEntry> = {
      blob,
      etag: meta.etag,
      cachedAt: meta.cachedAt,
    };
    setMemoryCacheEntry(fileName, hydrated);
    return hydrated;
  } catch (_error: unknown) {
    return null;
  }
}

/**
 * 将服务端新下发的图库图片 `Blob` 与 `ETag` 写入内存热层与 `CacheStorage`（记录写入时间戳以在满 7 天后强制重拉）；
 * `ETag` 空白时跳过写入；`CacheStorage` 超出 `MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES` 时在后台排期单飞清扫按 `keys()` 序淘汰最早非钉住条目，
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
  setMemoryCacheEntry(fileName, {
    blob,
    etag: trimmedEtag,
    cachedAt,
  });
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
    await bucket.put(buildGalleryCacheUrl(fileName), response);
  } catch (_error: unknown) {
    // 忽略受限宿主环境 CacheStorage 写入异常，内存协商缓存仍保持可用
    return;
  }
  const tgWindow: TelegramWindow = globalThis;
  const nextCount: number =
    (tgWindow.__copyNinjaGalleryCacheStorageEntryCount ?? 0) + 1;
  tgWindow.__copyNinjaGalleryCacheStorageEntryCount = nextCount;
  if (
    nextCount > MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES ||
    tgWindow.__copyNinjaGalleryCacheTrimState !== undefined
  ) {
    scheduleMiniAppGalleryCacheStorageTrim(bucket);
  }
}

/**
 * 立即从内存缓存表与 `CacheStorage` 持久化桶中驱逐指定文件名的图库缓存（图片被删除或服务端返回 `404` 时调用）。
 *
 * @param fileName 图库图片文件名
 */
export async function evictCachedMiniAppGalleryImage(
  fileName: string
): Promise<void> {
  const memoryCache: Map<string, Readonly<CachedGalleryBinaryEntry>> =
    getMemoryGalleryCache();
  deleteMemoryCacheEntry(memoryCache, fileName);
  const bucket: Readonly<MiniAppGalleryCacheBucket> | null =
    await openMiniAppGalleryCacheBucket();
  if (bucket === null) {
    return;
  }
  try {
    const removed: boolean = await bucket.delete(buildGalleryCacheUrl(fileName));
    if (removed) {
      decrementTrackedCacheStorageCount();
    }
  } catch (_error: unknown) {
    // 忽略受限宿主环境 CacheStorage 删除异常
  }
}

/**
 * 重置图库 7 天协商缓存的全部内存、钉住集合与持久化状态（仅供测试隔离使用）。
 */
export async function clearMiniAppGalleryImageCacheForTest(): Promise<void> {
  const tgWindow: TelegramWindow = globalThis;
  tgWindow.__copyNinjaGalleryBinaryCache?.clear();
  tgWindow.__copyNinjaGalleryBinaryCache = undefined;
  tgWindow.__copyNinjaGalleryBinaryCacheBytes = undefined;
  tgWindow.__copyNinjaGalleryPinnedFileNames?.clear();
  tgWindow.__copyNinjaGalleryPinnedFileNames = undefined;
  tgWindow.__copyNinjaGalleryCachePrunePromise = undefined;
  tgWindow.__copyNinjaGalleryCacheTrimState = undefined;
  tgWindow.__copyNinjaGalleryCacheStorageEntryCount = undefined;
  try {
    await tgWindow.caches?.delete?.(MINI_APP_GALLERY_CACHE_NAME);
  } catch (_error: unknown) {
    // 忽略测试重置时的存储异常
  }
}
