/**
 * Mini App 图库缓存后台非阻塞初始过期清扫与写入收口串行队列回归测试：
 * - 验证首屏 `readCachedMiniAppGalleryImage` 绝不阻塞在后台 `keys()+match()` 清扫上；
 * - 验证后台初始清扫、显式 `pruneExpiredMiniAppGalleryCache` 与 `writeCachedMiniAppGalleryImage`
 *   触发的条数收口严格串行排队，永不重叠 `bucket.keys()`、不误删并发回写的新条目，也不被陈旧清扫覆写条目计数。
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  MINI_APP_GALLERY_CACHE_KEY_PREFIX,
  MINI_APP_GALLERY_CACHE_NAME,
  MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES,
  MINI_APP_GALLERY_CACHE_TTL_MS,
  MINI_APP_GALLERY_CACHED_AT_HEADER,
} from "../../packages/mini-app-frontend/consts/miniApp/gallery";
import {
  clearMiniAppGalleryImageCacheForTest,
  pruneExpiredMiniAppGalleryCache,
  readCachedMiniAppGalleryImage,
  waitForMiniAppGalleryCacheTrimForTest,
  writeCachedMiniAppGalleryImage,
} from "../../packages/mini-app-frontend/libs/galleryImageCache";
import type {
  MiniAppGalleryCacheBucket,
  MiniAppGalleryCacheStorage,
} from "../../packages/mini-app-frontend/types/miniApp";

interface StoredResponseRecord {
  readonly bytes: ArrayBuffer;
  readonly status: number;
  readonly headers: readonly [string, string][];
}

const savedCachesDescriptor: PropertyDescriptor | undefined =
  Reflect.getOwnPropertyDescriptor(globalThis, "caches");

function setGlobalCaches(value: Readonly<MiniAppGalleryCacheStorage> | undefined): void {
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

beforeEach(async (): Promise<void> => {
  await clearMiniAppGalleryImageCacheForTest();
});

afterEach(async (): Promise<void> => {
  setSystemTime();
  await clearMiniAppGalleryImageCacheForTest();
  if (savedCachesDescriptor !== undefined) {
    Object.defineProperty(globalThis, "caches", savedCachesDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "caches");
  }
});

describe("图库缓存后台初始清扫与写入收口串行队列", () => {
  test("首读不阻塞在后台过期清扫上，且后台清扫与并发写入严格串行不重叠 keys()、不误删回写且不覆写条数计数", async () => {
    const entries: Map<string, StoredResponseRecord> = new Map<string, StoredResponseRecord>();
    let keysCallCount: number = 0;
    let activeKeysInFlight: number = 0;
    let maxConcurrentKeysInFlight: number = 0;
    let firstKeysEntered: PromiseWithResolvers<void> | null = Promise.withResolvers<void>();
    let firstKeysGate: PromiseWithResolvers<void> | null = Promise.withResolvers<void>();

    const rawBucket: MiniAppGalleryCacheBucket = {
      match: async (request: string): Promise<Response | undefined> => {
        const hit: StoredResponseRecord | undefined = entries.get(request);
        if (hit === undefined) return undefined;
        return new Response(hit.bytes, {
          status: hit.status,
          headers: [...hit.headers],
        });
      },
      put: async (request: string, response: Response): Promise<void> => {
        const bytes: ArrayBuffer = await response.arrayBuffer();
        const headers: [string, string][] = Array.from(response.headers.entries());
        entries.set(request, { bytes, status: response.status, headers });
      },
      delete: async (request: string): Promise<boolean> => entries.delete(request),
      keys: async (): Promise<readonly Request[]> => {
        keysCallCount += 1;
        activeKeysInFlight += 1;
        if (activeKeysInFlight > maxConcurrentKeysInFlight) {
          maxConcurrentKeysInFlight = activeKeysInFlight;
        }
        try {
          if (firstKeysEntered !== null) {
            const entered: PromiseWithResolvers<void> = firstKeysEntered;
            firstKeysEntered = null;
            entered.resolve();
          }
          if (firstKeysGate !== null) {
            const gate: PromiseWithResolvers<void> = firstKeysGate;
            firstKeysGate = null;
            await gate.promise;
          }
          return Array.from(entries.keys(), (url: string): Request => new Request(url));
        } finally {
          activeKeysInFlight -= 1;
        }
      },
    };

    setGlobalCaches({
      open: async (): Promise<MiniAppGalleryCacheBucket> => rawBucket,
      delete: async (): Promise<boolean> => {
        entries.clear();
        return true;
      },
    });

    const nowMs: number = 1_700_040_000_000;
    setSystemTime(nowMs);
    const tinyBlob: Blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });

    const seedRaw = async (fileName: string, etag: string, cachedAt: number): Promise<void> => {
      await rawBucket.put(
        `${MINI_APP_GALLERY_CACHE_KEY_PREFIX}${fileName}`,
        new Response(tinyBlob, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "ETag": etag,
            [MINI_APP_GALLERY_CACHED_AT_HEADER]: String(cachedAt),
          },
        })
      );
    };

    await seedRaw("unread-expired.png", '"expired-unread"', nowMs - MINI_APP_GALLERY_CACHE_TTL_MS - 1);
    await seedRaw("overwrite-expired.png", '"expired-old"', nowMs - MINI_APP_GALLERY_CACHE_TTL_MS - 1);
    const freshSeedCount: number = MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES - 2;
    for (let idx: number = 0; idx < freshSeedCount; idx += 1) {
      await seedRaw(`keep-${idx}.png`, `"keep-${idx}"`, nowMs);
    }

    // 1. 首读排期后台初始清扫并被门闸暂停在 keys()；单条读取绝不等待清扫即可返回。
    const gateRef: PromiseWithResolvers<void> = firstKeysGate!;
    const enteredPromise: Promise<void> = firstKeysEntered!.promise;
    const [freshRead, expiredRead] = await Promise.allSettled([
      readCachedMiniAppGalleryImage("keep-0.png", nowMs),
      readCachedMiniAppGalleryImage("overwrite-expired.png", nowMs),
    ]);
    expect(freshRead.status === "fulfilled" && freshRead.value?.etag).toBe('"keep-0"');
    expect(expiredRead.status === "fulfilled" && expiredRead.value).toBeNull();

    await enteredPromise;
    expect(activeKeysInFlight).toBe(1);
    expect(keysCallCount).toBe(1);

    // 2. 在后台清扫仍停在 keys() 期间并发回写覆盖项与新增超限条目，外加显式 prune 排队。
    const explicitPrunePromise: Promise<void> = pruneExpiredMiniAppGalleryCache(nowMs);
    const concurrentWrites: PromiseSettledResult<void>[] = await Promise.allSettled([
      writeCachedMiniAppGalleryImage({
        fileName: "overwrite-expired.png",
        blob: tinyBlob,
        etag: '"refreshed-new"',
        nowMs,
      }),
      writeCachedMiniAppGalleryImage({
        fileName: "extra-1.png",
        blob: tinyBlob,
        etag: '"extra-1"',
        nowMs,
      }),
      writeCachedMiniAppGalleryImage({
        fileName: "extra-2.png",
        blob: tinyBlob,
        etag: '"extra-2"',
        nowMs,
      }),
      writeCachedMiniAppGalleryImage({
        fileName: "extra-3.png",
        blob: tinyBlob,
        etag: '"extra-3"',
        nowMs,
      }),
    ]);
    expect(
      concurrentWrites.every(
        (item: PromiseSettledResult<void>): boolean => item.status === "fulfilled"
      )
    ).toBeTrue();
    expect(keysCallCount).toBe(1);
    expect(maxConcurrentKeysInFlight).toBe(1);

    // 3. 放行门闸并等待串行队列全部落定：未读过期项被清理、并发覆盖项未被误删、条目数精准压回上限。
    gateRef.resolve();
    await explicitPrunePromise;
    await waitForMiniAppGalleryCacheTrimForTest();

    expect(maxConcurrentKeysInFlight).toBe(1);
    expect(entries.size).toBe(MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES);
    expect(entries.has(`${MINI_APP_GALLERY_CACHE_KEY_PREFIX}unread-expired.png`)).toBeFalse();
    expect(entries.has(`${MINI_APP_GALLERY_CACHE_KEY_PREFIX}overwrite-expired.png`)).toBeTrue();
    expect(entries.has(`${MINI_APP_GALLERY_CACHE_KEY_PREFIX}extra-3.png`)).toBeTrue();
    expect((await readCachedMiniAppGalleryImage("overwrite-expired.png", nowMs))?.etag).toBe(
      '"refreshed-new"'
    );

    // 4. 确认队列落定后缓存计数精确回校至上限：再写 1 条立即触发收口而不漏检。
    const keysBeforeFinalWrite: number = keysCallCount;
    await writeCachedMiniAppGalleryImage({
      fileName: "extra-4.png",
      blob: tinyBlob,
      etag: '"extra-4"',
      nowMs,
    });
    await waitForMiniAppGalleryCacheTrimForTest();
    expect(keysCallCount).toBe(keysBeforeFinalWrite + 1);
    expect(entries.size).toBe(MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES);
    expect(MINI_APP_GALLERY_CACHE_NAME.length).toBeGreaterThan(0);
  });
});
