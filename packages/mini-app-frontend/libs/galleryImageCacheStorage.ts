import {
  MINI_APP_GALLERY_CACHE_KEY_PREFIX,
  MINI_APP_GALLERY_CACHE_NAME,
  MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE,
  MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES,
  MINI_APP_GALLERY_CACHED_AT_HEADER,
} from "../consts/miniApp/gallery";
import type {
  MiniAppGalleryCacheBucket,
  MiniAppGalleryCacheStorage,
} from "../types/miniApp/gallery";
import type { TelegramWindow } from "../types/miniApp/host";
import {
  buildGalleryCacheUrl,
  getPinnedGalleryFileNamesReadonly,
  isGalleryCacheEntryFresh,
  pruneExpiredMemoryCacheEntries,
} from "./galleryImageMemoryCache";

/** 已解析并通过 7 天时效校验的持久化缓存条目元数据。 */
export interface ParsedGalleryCacheEntryMeta {
  /** 缓存条目携带的服务端原始 `ETag`。 */
  readonly etag: string;
  /** 缓存条目写入时的本机毫秒时间戳。 */
  readonly cachedAt: number;
}

/** 单页生命周期内 `CacheStorage` 串行维护队列中的单条过期清扫请求。 */
interface QueuedGalleryPruneRequest {
  /** 本次过期清扫用于判定 7 天时效的本机毫秒时间戳。 */
  readonly nowMs: number;
  /** 本次过期清扫落定后释放调用方等待的解析器。 */
  readonly resolve: () => void;
}

/** 单页生命周期内 `CacheStorage` 后台维护（首读过期清扫、显式过期清扫与写入条数上限收口）共享的单飞串行状态。 */
interface MiniAppGalleryCacheMaintenanceState {
  /** 当前正在执行的单飞串行维护总承诺（不会 reject；供测试等待后台清扫与收口全部落定）。 */
  promise: Promise<void>;
  /** 待串行执行的过期清扫请求队列（依次执行，杜绝并发重叠 `bucket.keys()` 与计数覆写）。 */
  readonly pendingPrunes: QueuedGalleryPruneRequest[];
  /** 当前扫描启动后是否收到新的写入条数收口请求，需在当前轮次结束后追加一次单飞复查（每轮扫描前清零）。 */
  trimRequested: boolean;
  /** 最近一次写入路径或清扫路径打开的图库缓存桶句柄（避免无谓重复 `caches.open`）。 */
  trimBucket: Readonly<MiniAppGalleryCacheBucket> | null;
  /** 当前维护周期内由写入路径发起写入的虚拟缓存键集合，防止在途过期清扫误删并发回写的新条目。 */
  readonly writtenKeyUrls: Set<string>;
}

/** 当前页面生命周期内是否已由首轮读取排期后台初始过期清扫。 */
let galleryCacheInitialPruneScheduled: boolean = false;
/** 当前在途的 `CacheStorage` 单飞串行维护状态（统一串行化首读后台过期清扫、显式过期清扫与写入条数上限收口）。 */
let galleryCacheMaintenanceState: MiniAppGalleryCacheMaintenanceState | null = null;
/** 当前页面生命周期内已知的 `CacheStorage` 图库受管条目数保守上界（新增写入时递增，覆写已知键不重复递增，清扫与删除时回校）。 */
let galleryCacheStorageEntryCount: number | null = null;
/** 当前页面生命周期内已观测存在于 `CacheStorage` 的受管虚拟键集合，用于区分新增写入与覆盖写避免误增条目计数。 */
let knownCacheStorageKeyUrls: Set<string> | null = null;

/**
 * 获取或按需初始化当前页面已观测到的 `CacheStorage` 受管虚拟键集合。
 *
 * @returns 已追踪的虚拟缓存键可变集合
 */
function getKnownCacheStorageKeyUrls(): Set<string> {
  if (knownCacheStorageKeyUrls !== null) {
    return knownCacheStorageKeyUrls;
  }
  const created: Set<string> = new Set<string>();
  knownCacheStorageKeyUrls = created;
  return created;
}

/**
 * 从 `bucket.keys()` 返回的请求列表中筛选出受本模块管理的图库虚拟缓存键 URL。
 *
 * @param requests `CacheStorage` 桶内全部请求键
 * @returns 以 `MINI_APP_GALLERY_CACHE_KEY_PREFIX` 开头的受管虚拟键 URL 列表
 */
function collectManagedGalleryKeyUrls(
  requests: readonly Request[]
): string[] {
  const managedKeyUrls: string[] = [];
  for (const req of requests) {
    if (req.url.startsWith(MINI_APP_GALLERY_CACHE_KEY_PREFIX)) {
      managedKeyUrls.push(req.url);
    }
  }
  return managedKeyUrls;
}

/**
 * 尝试打开浏览器标准 `CacheStorage` 中的图库缓存桶；
 * 宿主未实现 `caches`、处于受限隐私模式或存储抛出异常时安全返回 `null`。
 *
 * @returns 已打开的图库缓存桶，不可用或失败时返回 `null`
 */
export async function openMiniAppGalleryCacheBucket(): Promise<Readonly<MiniAppGalleryCacheBucket> | null> {
  const tgWindow: TelegramWindow = globalThis;
  const cacheStorage: Readonly<MiniAppGalleryCacheStorage> | undefined = tgWindow.caches;
  if (cacheStorage === undefined || typeof cacheStorage.open !== "function") {
    return null;
  }
  try {
    return await cacheStorage.open(MINI_APP_GALLERY_CACHE_NAME);
  } catch (_error: unknown) {
    return null;
  }
}

/**
 * 解析并校验 `CacheStorage` 命中响应头的 `ETag` 与 7 天写入时间戳。
 *
 * @param response `CacheStorage` 中匹配的响应对象
 * @param nowMs 当前毫秒时间戳
 * @returns 合法且未过期时返回 `{ etag, cachedAt }`，否则返回 `null`
 */
export function parseFreshCacheResponseMeta(
  response: Response,
  nowMs: number
): Readonly<ParsedGalleryCacheEntryMeta> | null {
  const etag: string = response.headers.get("etag")?.trim() ?? "";
  const rawCachedAt: string = response.headers.get(MINI_APP_GALLERY_CACHED_AT_HEADER)?.trim() ?? "";
  if (etag.length === 0 || rawCachedAt.length === 0) return null;
  const cachedAt: number = Number(rawCachedAt);
  return isGalleryCacheEntryFresh(cachedAt, nowMs) ? { etag, cachedAt } : null;
}

/**
 * 当 `CacheStorage` 桶内受管条目数超出 `MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES` 时，
 * 按 `keys()` 顺序分批删除最早的非钉住条目（不调用 `match()` 读取响应体）。
 *
 * @param bucket 已打开的图库 `CacheStorage` 缓存桶
 * @param managedKeyUrls 按 `keys()` 顺序排列的受管缓存键 URL 列表
 * @returns 淘汰完成后的受管存活键列表
 */
async function trimGalleryCacheBucketEntries(
  bucket: Readonly<MiniAppGalleryCacheBucket>,
  managedKeyUrls: readonly string[]
): Promise<readonly string[]> {
  const excessCount: number = managedKeyUrls.length - MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES;
  if (excessCount <= 0) return managedKeyUrls;
  const pinnedNames: ReadonlySet<string> | null = getPinnedGalleryFileNamesReadonly();
  const pinnedUrls: Set<string> | null =
    pinnedNames !== null && pinnedNames.size > 0
      ? new Set<string>(Array.from(pinnedNames, (name: string): string => buildGalleryCacheUrl(name)))
      : null;
  const keysToDelete: string[] = [];
  for (const keyUrl of managedKeyUrls) {
    if (keysToDelete.length >= excessCount) break;
    if (pinnedUrls?.has(keyUrl) === true) continue;
    keysToDelete.push(keyUrl);
  }
  const deletedKeyUrls: Set<string> = new Set<string>();
  for (let offset: number = 0; offset < keysToDelete.length; offset += MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE) {
    const batch: readonly string[] = keysToDelete.slice(offset, offset + MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE);
    const settled: PromiseSettledResult<boolean>[] = await Promise.allSettled(
      batch.map((keyUrl: string): Promise<boolean> => bucket.delete(keyUrl))
    );
    for (let idx: number = 0; idx < settled.length; idx += 1) {
      const result: PromiseSettledResult<boolean> | undefined = settled[idx];
      const keyUrl: string | undefined = batch[idx];
      if (result?.status === "fulfilled" && result.value && keyUrl !== undefined) {
        deletedKeyUrls.add(keyUrl);
      }
    }
  }
  return deletedKeyUrls.size === 0
    ? managedKeyUrls
    : managedKeyUrls.filter((keyUrl: string): boolean => !deletedKeyUrls.has(keyUrl));
}

/**
 * 将一轮扫描并收口后的精确存活受管键列表同步回条目计数与已知键集合。
 *
 * @param survivingKeyUrls 收口完成后的存活虚拟缓存键列表
 */
function syncTrackedCacheStorageSnapshot(survivingKeyUrls: readonly string[]): void {
  knownCacheStorageKeyUrls = new Set<string>(survivingKeyUrls);
  galleryCacheStorageEntryCount = survivingKeyUrls.length;
}

/**
 * 在当前单飞维护周期内执行一轮 `CacheStorage` 过期条目清扫，并基于同一份 `bucket.keys()` 结果同步收口条数上限。
 * 清扫启动前清除既有待收口标记，且跳过本周期内由并发写入登记的虚拟键；
 * 若扫描期间又有新写入置位 `trimRequested`，则不覆写条目计数与已知键集合，交由下一轮收口复查回校。
 *
 * @param state 当前绑定的单飞维护状态对象
 * @param nowMs 判定 7 天过期的本机毫秒时间戳
 */
async function executeCacheStoragePrunePass(
  state: MiniAppGalleryCacheMaintenanceState,
  nowMs: number
): Promise<void> {
  pruneExpiredMemoryCacheEntries(nowMs);
  const bucket: Readonly<MiniAppGalleryCacheBucket> | null = await openMiniAppGalleryCacheBucket();
  if (galleryCacheMaintenanceState !== state || bucket === null || typeof bucket.keys !== "function") {
    return;
  }
  state.trimRequested = false;
  state.trimBucket = bucket;
  try {
    const requests: readonly Request[] = await bucket.keys();
    if (galleryCacheMaintenanceState !== state) return;
    const managedKeyUrls: string[] = collectManagedGalleryKeyUrls(requests);
    const deletedUrls: Set<string> = new Set<string>();
    for (let offset: number = 0; offset < managedKeyUrls.length; offset += MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE) {
      if (galleryCacheMaintenanceState !== state) return;
      const batch: readonly string[] = managedKeyUrls.slice(offset, offset + MINI_APP_GALLERY_CACHE_PRUNE_BATCH_SIZE);
      await Promise.allSettled(
        batch.map(async (keyUrl: string): Promise<void> => {
          if (galleryCacheMaintenanceState !== state || state.writtenKeyUrls.has(keyUrl)) return;
          const matched: Response | undefined = await bucket.match(keyUrl);
          if (galleryCacheMaintenanceState !== state || state.writtenKeyUrls.has(keyUrl)) return;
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
    if (galleryCacheMaintenanceState !== state) return;
    const survivingKeyUrls: string[] = managedKeyUrls.filter(
      (keyUrl: string): boolean => !deletedUrls.has(keyUrl)
    );
    const remainingKeyUrls: readonly string[] = await trimGalleryCacheBucketEntries(bucket, survivingKeyUrls);
    if (galleryCacheMaintenanceState === state && !state.trimRequested) {
      syncTrackedCacheStorageSnapshot(remainingKeyUrls);
    }
  } catch (_error: unknown) {
    // 忽略受限宿主环境 CacheStorage 清扫失败
  }
}

/**
 * 在当前单飞维护周期内执行一轮 `CacheStorage` 条数上限收口扫描（不调用 `match()` 读取响应体）。
 *
 * @param state 当前绑定的单飞维护状态对象
 * @param bucket 已打开的图库 `CacheStorage` 缓存桶
 */
async function executeCacheStorageTrimPass(
  state: MiniAppGalleryCacheMaintenanceState,
  bucket: Readonly<MiniAppGalleryCacheBucket>
): Promise<void> {
  if (typeof bucket.keys !== "function") return;
  const requests: readonly Request[] = await bucket.keys();
  if (galleryCacheMaintenanceState !== state) return;
  const managedKeyUrls: string[] = collectManagedGalleryKeyUrls(requests);
  const remainingKeyUrls: readonly string[] = await trimGalleryCacheBucketEntries(bucket, managedKeyUrls);
  if (galleryCacheMaintenanceState === state && !state.trimRequested) {
    syncTrackedCacheStorageSnapshot(remainingKeyUrls);
  }
}

/**
 * 内部单飞串行维护执行器：先让出一次微任务以合并同轮次并发读写触发的清扫与收口请求，
 * 再严格串行消费排队中的过期清扫请求与写入条数上限收口复查，保证永不重叠 `bucket.keys()` 且不覆写并发写入计数。
 *
 * @param state 当前绑定的单飞维护状态对象
 */
async function runSerializedGalleryCacheMaintenance(
  state: MiniAppGalleryCacheMaintenanceState
): Promise<void> {
  try {
    // 让出一次微任务，合并同轮次并发完成的多张图片读取/写入，避免重复全桶 keys()。
    await Promise.resolve();
    while (galleryCacheMaintenanceState === state) {
      const pruneRequest: QueuedGalleryPruneRequest | undefined =
        state.pendingPrunes.shift();
      if (pruneRequest !== undefined) {
        try {
          await executeCacheStoragePrunePass(state, pruneRequest.nowMs);
        } finally {
          pruneRequest.resolve();
        }
        continue;
      }
      if (!state.trimRequested) {
        break;
      }
      state.trimRequested = false;
      const bucket: Readonly<MiniAppGalleryCacheBucket> | null =
        state.trimBucket ?? (await openMiniAppGalleryCacheBucket());
      if (galleryCacheMaintenanceState !== state) {
        break;
      }
      if (bucket === null) {
        continue;
      }
      await executeCacheStorageTrimPass(state, bucket);
    }
  } catch (_error: unknown) {
    // 忽略受限宿主环境 CacheStorage 清扫与收口异常
  } finally {
    while (state.pendingPrunes.length > 0) {
      state.pendingPrunes.shift()?.resolve();
    }
    if (galleryCacheMaintenanceState === state) {
      galleryCacheMaintenanceState = null;
    }
  }
}

/**
 * 获取当前在途的 `CacheStorage` 单飞串行维护状态；空闲时新建状态并启动后台串行维护循环。
 *
 * @returns 活跃的单飞串行维护状态对象
 */
function ensureGalleryCacheMaintenanceState(): MiniAppGalleryCacheMaintenanceState {
  if (galleryCacheMaintenanceState !== null) {
    return galleryCacheMaintenanceState;
  }
  const state: MiniAppGalleryCacheMaintenanceState = {
    promise: Promise.resolve(),
    pendingPrunes: [],
    trimRequested: false,
    trimBucket: null,
    writtenKeyUrls: new Set<string>(),
  };
  galleryCacheMaintenanceState = state;
  state.promise = runSerializedGalleryCacheMaintenance(state);
  return state;
}

/**
 * 在后台排期 `CacheStorage` 图库条数上限单飞收口；已有在途维护（过期清扫或条数收口）时仅登记串行复查，
 * 避免与过期清扫并发扫描或覆写缓存条目计数。
 *
 * @param bucket 已打开的图库 `CacheStorage` 缓存桶
 */
function scheduleMiniAppGalleryCacheStorageTrim(
  bucket: Readonly<MiniAppGalleryCacheBucket>
): void {
  if (typeof bucket.keys !== "function") {
    return;
  }
  const state: MiniAppGalleryCacheMaintenanceState =
    ensureGalleryCacheMaintenanceState();
  state.trimBucket = bucket;
  state.trimRequested = true;
}

/**
 * 在首次读取时非阻塞地排期一次后台过期持久化缓存清扫（与 `scheduleMiniAppGalleryCacheStorageTrim` 共用同一串行维护队列），
 * 避免首屏缩略图读取被全桶 `keys()+match()` 阻塞。
 *
 * @param nowMs 当前本机毫秒时间戳
 */
export function scheduleInitialMiniAppGalleryCachePrune(nowMs: number): void {
  if (galleryCacheInitialPruneScheduled) {
    return;
  }
  galleryCacheInitialPruneScheduled = true;
  const state: MiniAppGalleryCacheMaintenanceState =
    ensureGalleryCacheMaintenanceState();
  state.pendingPrunes.push({
    nowMs,
    resolve: (): void => undefined,
  });
}

/**
 * 在串行维护队列中入队一次显式过期清扫并等待该次清扫落定。
 *
 * @param nowMs 判定 7 天过期的本机毫秒时间戳
 */
export async function enqueueGalleryCacheStoragePrune(
  nowMs: number
): Promise<void> {
  const state: MiniAppGalleryCacheMaintenanceState =
    ensureGalleryCacheMaintenanceState();
  const deferred: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  state.pendingPrunes.push({
    nowMs,
    resolve: deferred.resolve,
  });
  await deferred.promise;
}

/**
 * 标记虚拟缓存键在当前维护周期内正在被写入，防止在途过期清扫误删并发回写的新条目。
 *
 * @param cacheUrl 标准化虚拟缓存键 URL
 */
export function markGalleryCacheStorageKeyWriteStarted(cacheUrl: string): void {
  galleryCacheMaintenanceState?.writtenKeyUrls.add(cacheUrl);
}

/**
 * 登记一次 `CacheStorage` 命中读取已确认存在的虚拟缓存键，供后续覆盖写入避免重复累加条目计数。
 *
 * @param cacheUrl 标准化虚拟缓存键 URL
 */
export function recordGalleryCacheStorageKeyPresent(cacheUrl: string): void {
  getKnownCacheStorageKeyUrls().add(cacheUrl);
}

/**
 * 在 `CacheStorage.put` 成功后按是否覆盖已有键更新受管条目计数，并在超限或存在在途维护时排期单飞收口。
 *
 * @param bucket 已打开的图库 `CacheStorage` 缓存桶
 * @param cacheUrl 标准化虚拟缓存键 URL
 */
export function recordGalleryCacheStorageKeyWritten(
  bucket: Readonly<MiniAppGalleryCacheBucket>,
  cacheUrl: string
): void {
  const knownKeys: Set<string> = getKnownCacheStorageKeyUrls();
  const alreadyTracked: boolean = knownKeys.has(cacheUrl);
  knownKeys.add(cacheUrl);
  const nextCount: number = alreadyTracked
    ? Math.max(galleryCacheStorageEntryCount ?? 0, knownKeys.size)
    : (galleryCacheStorageEntryCount ?? 0) + 1;
  galleryCacheStorageEntryCount = nextCount;
  if (
    nextCount > MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES ||
    galleryCacheMaintenanceState !== null
  ) {
    scheduleMiniAppGalleryCacheStorageTrim(bucket);
  }
}

/**
 * 在 `CacheStorage.delete` 后同步从已知键集合移除并按删除结果扣减条目计数。
 *
 * @param cacheUrl 标准化虚拟缓存键 URL
 * @param removed `bucket.delete` 返回的实际删除结果
 */
export function recordGalleryCacheStorageKeyDeleted(
  cacheUrl: string,
  removed: boolean
): void {
  knownCacheStorageKeyUrls?.delete(cacheUrl);
  if (removed && galleryCacheStorageEntryCount !== null && galleryCacheStorageEntryCount > 0) {
    galleryCacheStorageEntryCount -= 1;
  }
}

/**
 * 等待后台排期的 `CacheStorage` 单飞串行维护任务（含首读过期清扫、显式过期清扫与写入条数上限收口及追加复查）落定（仅供单元测试使用）。
 */
export async function waitForMiniAppGalleryCacheTrimForTest(): Promise<void> {
  while (galleryCacheMaintenanceState !== null) {
    await galleryCacheMaintenanceState.promise;
  }
}

/**
 * 重置页面生命周期内的 `CacheStorage` 首轮清扫标记、在途维护状态、已知键集合与条目计数（仅供测试重置使用）。
 */
export function resetGalleryCacheStorageRuntimeState(): void {
  galleryCacheInitialPruneScheduled = false;
  const activeState: MiniAppGalleryCacheMaintenanceState | null =
    galleryCacheMaintenanceState;
  galleryCacheMaintenanceState = null;
  galleryCacheStorageEntryCount = null;
  knownCacheStorageKeyUrls?.clear();
  knownCacheStorageKeyUrls = null;
  if (activeState !== null) {
    while (activeState.pendingPrunes.length > 0) {
      activeState.pendingPrunes.shift()?.resolve();
    }
  }
}

/**
 * 删除浏览器 `CacheStorage` 中的图库缓存桶（仅供测试全量重置使用）。
 */
export async function deleteGalleryCacheStorageBucket(): Promise<void> {
  const tgWindow: TelegramWindow = globalThis;
  try {
    await tgWindow.caches?.delete?.(MINI_APP_GALLERY_CACHE_NAME);
  } catch (_error: unknown) {
    // 忽略测试重置时的存储异常
  }
}
