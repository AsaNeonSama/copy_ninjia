/**
 * Mini App 前端图库 7 天持久化 + 内存双层 `ETag` 协商缓存测试：
 * - 验证通过独立虚拟缓存键与 `If-None-Match` 在随机 IV `?e=` 及会话轮换下命中服务端 `304` 零字节复用；
 * - 验证 7 天（`MINI_APP_GALLERY_CACHE_TTL_MS`）硬过期淘汰与 `pruneExpiredMiniAppGalleryCache` 清理；
 * - 验证服务端文件更新 `200` 覆盖、`deleteMiniAppGalleryImageByName` 删图驱逐、`404` 驱逐与 `401` 鉴权拦截隔离；
 * - 验证无 `CacheStorage` 环境下的内存后备协商缓存、`MINI_APP_GALLERY_BLOB_CACHE_MAX` / `MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES` 双上限淘汰、当前页钉住保护与解钉回收；
 * - 验证 `CacheStorage` 的 `MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES` 条数上限与并发写入单飞清扫（不反复全桶 `keys()+match()`）。
 */

import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { deleteMiniAppGalleryImageByName } from "../../packages/mini-app-frontend/api/galleryDelete";
import { fetchMiniAppGalleryImageObjectUrl } from "../../packages/mini-app-frontend/api/galleryFile";
import {
  MINI_APP_GALLERY_BLOB_CACHE_MAX,
  MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES,
  MINI_APP_GALLERY_CACHE_KEY_PREFIX,
  MINI_APP_GALLERY_CACHE_NAME,
  MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES,
  MINI_APP_GALLERY_CACHE_TTL_MS,
  MINI_APP_GALLERY_CACHED_AT_HEADER,
} from "../../packages/mini-app-frontend/consts/miniApp/gallery";
import {
  clearMiniAppSessionToken,
  readMiniAppSessionToken,
} from "../../packages/mini-app-frontend/libs/credentials";
import {
  clearMiniAppGalleryImageCacheForTest,
  evictCachedMiniAppGalleryImage,
  inspectMiniAppGalleryImageCacheForTest,
  pruneExpiredMiniAppGalleryCache,
  readCachedMiniAppGalleryImage,
  resetMiniAppGalleryMemoryCacheForTest,
  syncPinnedMiniAppGalleryImages,
  waitForMiniAppGalleryCacheTrimForTest,
  writeCachedMiniAppGalleryImage,
} from "../../packages/mini-app-frontend/libs/galleryImageCache";
import type {
  MiniAppGalleryCacheBucket,
  MiniAppGalleryCacheStorage,
} from "../../packages/mini-app-frontend/types/miniApp";
import {
  TEST_ROTATED_SESSION_KEY,
  TEST_SESSION_KEY,
  seedTestMiniAppSession,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";

interface CachedResponseRecord {
  readonly bytes: ArrayBuffer;
  readonly status: number;
  readonly headers: readonly [string, string][];
}

interface MockCacheStorageController {
  readonly storage: MiniAppGalleryCacheStorage;
  readonly getBucketEntryCount: (cacheName: string) => number;
  readonly listBucketKeys: (cacheName: string) => string[];
}

/**
 * 构造符合 `MiniAppGalleryCacheStorage` 最小接口的内存版 `CacheStorage` 替身。
 *
 * @returns 缓存替身与桶内键检查辅助方法
 */
function createMockCacheStorage(): MockCacheStorageController {
  const buckets: Map<string, Map<string, CachedResponseRecord>> = new Map<
    string,
    Map<string, CachedResponseRecord>
  >();

  const ensureBucketMap = (
    cacheName: string
  ): Map<string, CachedResponseRecord> => {
    let entries: Map<string, CachedResponseRecord> | undefined =
      buckets.get(cacheName);
    if (entries === undefined) {
      entries = new Map<string, CachedResponseRecord>();
      buckets.set(cacheName, entries);
    }
    return entries;
  };

  const storage: MiniAppGalleryCacheStorage = {
    open: async (cacheName: string): Promise<MiniAppGalleryCacheBucket> => {
      const entries: Map<string, CachedResponseRecord> =
        ensureBucketMap(cacheName);
      return {
        match: async (request: string): Promise<Response | undefined> => {
          const hit: CachedResponseRecord | undefined = entries.get(request);
          if (hit === undefined) return undefined;
          return new Response(hit.bytes, {
            status: hit.status,
            headers: [...hit.headers],
          });
        },
        put: async (request: string, response: Response): Promise<void> => {
          const bytes: ArrayBuffer = await response.arrayBuffer();
          const headers: [string, string][] = Array.from(
            response.headers.entries()
          );
          entries.set(request, { bytes, status: response.status, headers });
        },
        delete: async (request: string): Promise<boolean> =>
          entries.delete(request),
        keys: async (): Promise<readonly Request[]> =>
          Array.from(entries.keys(), (url: string): Request => new Request(url)),
      };
    },
    delete: async (cacheName: string): Promise<boolean> =>
      buckets.delete(cacheName),
  };

  return {
    storage,
    getBucketEntryCount: (cacheName: string): number =>
      buckets.get(cacheName)?.size ?? 0,
    listBucketKeys: (cacheName: string): string[] =>
      Array.from(buckets.get(cacheName)?.keys() ?? []),
  };
}

const savedCachesDescriptor: PropertyDescriptor | undefined =
  Reflect.getOwnPropertyDescriptor(globalThis, "caches");
const originalFetch: typeof fetch = globalThis.fetch;

/**
 * 在 `globalThis.caches` 安装测试替身。
 *
 * @param value 模拟的 `CacheStorage` 或 `undefined`
 */
function setGlobalCaches(value: Readonly<MiniAppGalleryCacheStorage> | undefined): void {
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

/**
 * 等待写入路径在后台排期的 `CacheStorage` 单飞清扫（含追加复查）落定。
 */
async function settleGalleryCacheTrim(): Promise<void> {
  await waitForMiniAppGalleryCacheTrimForTest();
}

afterEach(async (): Promise<void> => {
  setSystemTime();
  await clearMiniAppGalleryImageCacheForTest();
  if (savedCachesDescriptor !== undefined) {
    Object.defineProperty(globalThis, "caches", savedCachesDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "caches");
  }
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "Telegram");
  clearMiniAppSessionToken();
});

describe("Mini App 前端图库 7 天协商缓存与 ETag 校验", () => {
  test("跨随机 IV ?e= 加密与会话轮换仍命中 CacheStorage + If-None-Match 304 复用", async () => {
    const cacheMock: MockCacheStorageController = createMockCacheStorage();
    setGlobalCaches(cacheMock.storage);
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "signed-init-v1" },
    };
    seedTestMiniAppSession("a".repeat(64), Date.now() + 600_000, TEST_SESSION_KEY);

    const observedRequests: {
      readonly ifNoneMatch: string | null;
      readonly cacheMode: RequestInit["cache"];
    }[] = [];
    const expectedBytes: Uint8Array<ArrayBuffer> = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const currentEtag: string = '"gallery-pic.png-4-1000"';
    const outboundUrls: string[] = [];

    const encryptedFetch: typeof fetch = wrapEncryptedTestFetch(
      (
        url: URL,
        _decryptedInit: RequestInit | undefined,
        rawInit: RequestInit | undefined
      ): Response => {
        if (url.pathname === "/api/gallery/file") {
          const reqHeaders: Headers = new Headers(rawInit?.headers);
          const ifNoneMatch: string | null = reqHeaders.get("if-none-match");
          observedRequests.push({
            ifNoneMatch,
            cacheMode: rawInit?.cache,
          });
          if (ifNoneMatch === currentEtag) {
            return new Response(null, {
              status: 304,
              headers: { ETag: currentEtag },
            });
          }
          return new Response(expectedBytes, {
            status: 200,
            headers: {
              "Content-Type": "image/png",
              "ETag": currentEtag,
              "Cache-Control": "private, no-cache, max-age=604800, must-revalidate",
            },
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      }
    );
    globalThis.fetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit
    ): Promise<Response> => {
      outboundUrls.push(String(input));
      return await encryptedFetch(input, init);
    }) as typeof fetch;

    const capturedBlobs: Blob[] = [];
    const realCreateObjectURL: typeof URL.createObjectURL = URL.createObjectURL;
    const createSpy = spyOn(URL, "createObjectURL").mockImplementation(
      (obj: Blob): `blob:${string}` => {
        capturedBlobs.push(obj);
        return realCreateObjectURL(obj);
      }
    );
    try {
      const firstUrl: string = await fetchMiniAppGalleryImageObjectUrl("pic.png");
      expect(firstUrl).toStartWith("blob:");
      URL.revokeObjectURL(firstUrl);
      expect(observedRequests).toHaveLength(1);
      expect(observedRequests[0]?.ifNoneMatch).toBeNull();
      expect(observedRequests[0]?.cacheMode).toBe("no-store");
      expect(new Uint8Array(await capturedBlobs[0]!.arrayBuffer())).toEqual(
        expectedBytes
      );

      // 模拟关闭重开 WebView 且会话令牌/密钥与加密随机 IV 全量变更，仅保留 CacheStorage。
      resetMiniAppGalleryMemoryCacheForTest();
      (globalThis as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: "signed-init-v2" },
      };
      seedTestMiniAppSession(
        "b".repeat(64),
        Date.now() + 600_000,
        TEST_ROTATED_SESSION_KEY
      );

      const secondUrl: string = await fetchMiniAppGalleryImageObjectUrl("pic.png");
      expect(secondUrl).toStartWith("blob:");
      URL.revokeObjectURL(secondUrl);
      expect(observedRequests).toHaveLength(2);
      expect(observedRequests[1]?.ifNoneMatch).toBe(currentEtag);
      expect(observedRequests[1]?.cacheMode).toBe("no-store");
      expect(outboundUrls).toHaveLength(2);
      expect(outboundUrls[0]).toContain("?e=");
      expect(outboundUrls[1]).toContain("?e=");
      expect(outboundUrls[1]).not.toBe(outboundUrls[0]);
      expect(new Uint8Array(await capturedBlobs[1]!.arrayBuffer())).toEqual(
        expectedBytes
      );
    } finally {
      createSpy.mockRestore();
    }
  });

  test("满 7 天后自动失效淘汰并重拉，且主动清扫过期持久化条目", async () => {
    const cacheMock: MockCacheStorageController = createMockCacheStorage();
    setGlobalCaches(cacheMock.storage);
    const baseMs: number = 1_700_000_000_000;
    setSystemTime(baseMs);
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "signed-init" },
    };
    seedTestMiniAppSession("c".repeat(64), baseMs + MINI_APP_CACHE_WAIT_SAFE_MS, TEST_SESSION_KEY);

    let activeTag: string = '"etag-day0"';
    let payloadByte: number = 11;
    const sentIfNoneMatches: (string | null)[] = [];

    globalThis.fetch = wrapEncryptedTestFetch(
      (
        url: URL,
        _decryptedInit: RequestInit | undefined,
        rawInit: RequestInit | undefined
      ): Response => {
        if (url.pathname === "/api/gallery/file") {
          const reqHeaders: Headers = new Headers(rawInit?.headers);
          const ifNoneMatch: string | null = reqHeaders.get("if-none-match");
          sentIfNoneMatches.push(ifNoneMatch);
          if (ifNoneMatch === activeTag) {
            return new Response(null, { status: 304, headers: { ETag: activeTag } });
          }
          return new Response(new Uint8Array([payloadByte, 2, 3]), {
            status: 200,
            headers: { "Content-Type": "image/png", ETag: activeTag },
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      }
    );

    const url0: string = await fetchMiniAppGalleryImageObjectUrl("weekly.png");
    URL.revokeObjectURL(url0);
    expect(sentIfNoneMatches).toEqual([null]);

    // 接近 7 天阈值前 1 毫秒：仍走 304 协商缓存（不延长初始缓存时刻）。
    const nearExpiryMs: number = baseMs + MINI_APP_GALLERY_CACHE_TTL_MS - 1;
    setSystemTime(nearExpiryMs);
    seedTestMiniAppSession("c".repeat(64), nearExpiryMs + 600_000, TEST_SESSION_KEY);
    const urlNear: string = await fetchMiniAppGalleryImageObjectUrl("weekly.png");
    URL.revokeObjectURL(urlNear);
    expect(sentIfNoneMatches).toEqual([null, '"etag-day0"']);

    // 到达满 7 天（清除内存缓存强制验证持久化桶同样按 7 天过期）：不发 If-None-Match，全量重拉。
    const expiredMs: number = baseMs + MINI_APP_GALLERY_CACHE_TTL_MS;
    setSystemTime(expiredMs);
    seedTestMiniAppSession("c".repeat(64), expiredMs + 600_000, TEST_SESSION_KEY);
    resetMiniAppGalleryMemoryCacheForTest();
    activeTag = '"etag-day7"';
    payloadByte = 99;

    const urlAfterWeek: string = await fetchMiniAppGalleryImageObjectUrl("weekly.png");
    URL.revokeObjectURL(urlAfterWeek);
    expect(sentIfNoneMatches).toEqual([null, '"etag-day0"', null]);
    const refreshedEntry = await readCachedMiniAppGalleryImage("weekly.png", expiredMs);
    expect(refreshedEntry?.etag).toBe('"etag-day7"');
    expect(refreshedEntry?.cachedAt).toBe(expiredMs);

    // 主动清扫函数移除满 7 天的 stale.png，保留仍在 7 天内的 weekly.png。
    await writeCachedMiniAppGalleryImage({
      fileName: "stale.png",
      blob: new Blob([new Uint8Array([1, 2])], { type: "image/png" }),
      etag: '"stale-tag"',
      nowMs: expiredMs - MINI_APP_GALLERY_CACHE_TTL_MS,
    });
    await pruneExpiredMiniAppGalleryCache(expiredMs);
    expect(await readCachedMiniAppGalleryImage("stale.png", expiredMs)).toBeNull();
    expect(
      (await readCachedMiniAppGalleryImage("weekly.png", expiredMs))?.etag
    ).toBe('"etag-day7"');
  });

  test("支持 200 ETag 更新覆盖、删除图片即刻驱逐、404 驱逐及 401 拒绝泄露", async () => {
    const cacheMock: MockCacheStorageController = createMockCacheStorage();
    setGlobalCaches(cacheMock.storage);
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "signed-init" },
    };
    seedTestMiniAppSession("d".repeat(64), Date.now() + 600_000, TEST_SESSION_KEY);

    let mode: "v1" | "v2" | "notFound" | "unauth" = "v1";
    const observedTags: (string | null)[] = [];

    globalThis.fetch = wrapEncryptedTestFetch(
      (
        url: URL,
        _decryptedInit: RequestInit | undefined,
        rawInit: RequestInit | undefined
      ): Response => {
        if (url.pathname === "/api/gallery/delete") {
          return Response.json({
            ok: true,
            outcome: "deleted",
            fileName: "mutating.png",
            message: "GALLERY_IMAGE_DELETED",
          });
        }
        if (url.pathname === "/api/gallery/file") {
          const reqHeaders: Headers = new Headers(rawInit?.headers);
          observedTags.push(reqHeaders.get("if-none-match"));
          if (mode === "unauth") {
            return Response.json(
              { code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" },
              { status: 401 }
            );
          }
          if (mode === "notFound") {
            return Response.json({ error: "Image not found" }, { status: 404 });
          }
          if (mode === "v1") {
            return new Response(new Uint8Array([1, 1, 1]), {
              status: 200,
              headers: { "Content-Type": "image/png", ETag: '"tag-v1"' },
            });
          }
          if (reqHeaders.get("if-none-match") === '"tag-v2"') {
            return new Response(null, { status: 304, headers: { ETag: '"tag-v2"' } });
          }
          return new Response(new Uint8Array([2, 2, 2]), {
            status: 200,
            headers: { "Content-Type": "image/png", ETag: '"tag-v2"' },
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      }
    );

    const u1: string = await fetchMiniAppGalleryImageObjectUrl("mutating.png");
    URL.revokeObjectURL(u1);

    // 服务端文件更新（带旧 tag-v1 协商返回 200 + 新 tag-v2），本地缓存随之刷新。
    mode = "v2";
    const u2: string = await fetchMiniAppGalleryImageObjectUrl("mutating.png");
    URL.revokeObjectURL(u2);
    const u3: string = await fetchMiniAppGalleryImageObjectUrl("mutating.png");
    URL.revokeObjectURL(u3);
    expect(observedTags).toEqual([null, '"tag-v1"', '"tag-v2"']);

    // 删除图片成功后，内存与 CacheStorage 中的条目必须同步被清除。
    const deleteRes = await deleteMiniAppGalleryImageByName("mutating.png");
    expect(deleteRes.ok).toBeTrue();
    expect(await readCachedMiniAppGalleryImage("mutating.png")).toBeNull();

    // 200 OK 若响应缺失 ETag，同步驱逐旧缓存条目防止残留。
    mode = "v1";
    const uNoTagBase: string = await fetchMiniAppGalleryImageObjectUrl("notag.png");
    URL.revokeObjectURL(uNoTagBase);
    expect((await readCachedMiniAppGalleryImage("notag.png"))?.etag).toBe('"tag-v1"');
    const prevFetch: typeof fetch = globalThis.fetch;
    globalThis.fetch = wrapEncryptedTestFetch(
      (): Response =>
        new Response(new Uint8Array([9, 9, 9]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        })
    );
    const uNoTagNext: string = await fetchMiniAppGalleryImageObjectUrl("notag.png");
    URL.revokeObjectURL(uNoTagNext);
    globalThis.fetch = prevFetch;
    expect(await readCachedMiniAppGalleryImage("notag.png")).toBeNull();

    // 404 自动驱逐陈旧缓存；401 鉴权失败绝不回退返回缓存图片且擦除凭据。
    mode = "v1";
    const uGone1: string = await fetchMiniAppGalleryImageObjectUrl("gone.png");
    URL.revokeObjectURL(uGone1);
    mode = "notFound";
    await expect(fetchMiniAppGalleryImageObjectUrl("gone.png")).rejects.toThrow(
      "Image not found"
    );
    expect(await readCachedMiniAppGalleryImage("gone.png")).toBeNull();

    mode = "v1";
    const uAuth: string = await fetchMiniAppGalleryImageObjectUrl("secret.png");
    URL.revokeObjectURL(uAuth);
    mode = "unauth";
    await expect(fetchMiniAppGalleryImageObjectUrl("secret.png")).rejects.toThrow(
      "[PASSWORD_REQUIRED] SESSION_EXPIRED"
    );
    expect(readMiniAppSessionToken()).toBe("");
  });

  test("无 CacheStorage 宿主环境下依赖有界内存协商缓存，超出上限按最久未用淘汰", async () => {
    setGlobalCaches(undefined);
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "signed-init" },
    };
    seedTestMiniAppSession("e".repeat(64), Date.now() + 600_000, TEST_SESSION_KEY);

    const observedHeadersByFile: Map<string, (string | null)[]> = new Map<
      string,
      (string | null)[]
    >();

    globalThis.fetch = wrapEncryptedTestFetch(
      (
        url: URL,
        _decryptedInit: RequestInit | undefined,
        rawInit: RequestInit | undefined
      ): Response => {
        if (url.pathname === "/api/gallery/file") {
          const fileName: string = url.searchParams.get("fileName") ?? "";
          const reqHeaders: Headers = new Headers(rawInit?.headers);
          const tag: string | null = reqHeaders.get("if-none-match");
          const list: (string | null)[] = observedHeadersByFile.get(fileName) ?? [];
          list.push(tag);
          observedHeadersByFile.set(fileName, list);
          const expectedTag: string = `"mem-${fileName}"`;
          if (tag === expectedTag) {
            return new Response(null, { status: 304, headers: { ETag: expectedTag } });
          }
          return new Response(new Uint8Array([7, 8, 9]), {
            status: 200,
            headers: { "Content-Type": "image/png", ETag: expectedTag },
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      }
    );

    const overflowCount: number = 5;
    const totalFiles: number = MINI_APP_GALLERY_BLOB_CACHE_MAX + overflowCount;
    for (let i: number = 0; i < totalFiles; i += 1) {
      const url: string = await fetchMiniAppGalleryImageObjectUrl(`item-${i}.png`);
      URL.revokeObjectURL(url);
    }
    expect(inspectMiniAppGalleryImageCacheForTest().memoryEntryCount).toBe(
      MINI_APP_GALLERY_BLOB_CACHE_MAX
    );
    expect(await readCachedMiniAppGalleryImage("item-0.png")).toBeNull();
    expect(
      (await readCachedMiniAppGalleryImage(`item-${totalFiles - 1}.png`))?.etag
    ).toBe(`"mem-item-${totalFiles - 1}.png"`);

    const recentUrl: string = await fetchMiniAppGalleryImageObjectUrl(
      `item-${totalFiles - 1}.png`
    );
    URL.revokeObjectURL(recentUrl);
    expect(observedHeadersByFile.get(`item-${totalFiles - 1}.png`)).toEqual([
      null,
      `"mem-item-${totalFiles - 1}.png"`,
    ]);
  });

  test("首屏并发读取共享单飞过期清扫且不误删并发回写的新缓存条目", async () => {
    const cacheMock: MockCacheStorageController = createMockCacheStorage();
    let keysCallCount: number = 0;
    const baseOpen = cacheMock.storage.open;
    setGlobalCaches({
      open: async (cacheName: string): Promise<MiniAppGalleryCacheBucket> => {
        const bucket: MiniAppGalleryCacheBucket = await baseOpen(cacheName);
        return {
          match: bucket.match,
          put: bucket.put,
          delete: bucket.delete,
          keys: async (): Promise<readonly Request[]> => {
            keysCallCount += 1;
            return await (bucket.keys?.() ?? Promise.resolve([]));
          },
        };
      },
      delete: cacheMock.storage.delete,
    });
    const nowMs: number = 1_700_000_000_000;
    setSystemTime(nowMs);
    await writeCachedMiniAppGalleryImage({
      fileName: "expired-old.png",
      blob: new Blob([new Uint8Array([1])], { type: "image/png" }),
      etag: '"old"',
      nowMs: nowMs - MINI_APP_GALLERY_CACHE_TTL_MS - 1,
    });
    await writeCachedMiniAppGalleryImage({
      fileName: "unread-expired.png",
      blob: new Blob([new Uint8Array([3])], { type: "image/png" }),
      etag: '"unread-old"',
      nowMs: nowMs - MINI_APP_GALLERY_CACHE_TTL_MS - 1,
    });
    await writeCachedMiniAppGalleryImage({
      fileName: "fresh-1.png",
      blob: new Blob([new Uint8Array([2])], { type: "image/png" }),
      etag: '"f1"',
      nowMs,
    });
    resetMiniAppGalleryMemoryCacheForTest();

    const results = await Promise.allSettled([
      readCachedMiniAppGalleryImage("fresh-1.png", nowMs),
      readCachedMiniAppGalleryImage("missing-2.png", nowMs),
      readCachedMiniAppGalleryImage("expired-old.png", nowMs),
    ]);
    expect(results[0]?.status === "fulfilled" && results[0].value?.etag).toBe('"f1"');
    expect(results[1]?.status === "fulfilled" && results[1].value).toBeNull();
    expect(results[2]?.status === "fulfilled" && results[2].value).toBeNull();
    await settleGalleryCacheTrim();
    expect(keysCallCount).toBe(1);
    expect(cacheMock.listBucketKeys(MINI_APP_GALLERY_CACHE_NAME)).toEqual([
      `${MINI_APP_GALLERY_CACHE_KEY_PREFIX}fresh-1.png`,
    ]);
  });

  test("内存 Blob LRU 严守总字节上限，覆盖/驱逐/过期同步维护字节计数，并拒绝非钉住超单上限大图驻留内存", async () => {
    const cacheMock: MockCacheStorageController = createMockCacheStorage();
    setGlobalCaches(cacheMock.storage);
    const nowMs: number = 1_700_050_000_000;
    setSystemTime(nowMs);

    const unit: number = MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES / 16;
    expect(Number.isSafeInteger(unit)).toBeTrue();
    const makeSizedBlob = (sizeBytes: number): Blob =>
      new Blob([new Uint8Array(sizeBytes)], { type: "image/png" });

    // 写入 6 + 6 = 12 单位（未超 16 单位的字节上限）。
    await writeCachedMiniAppGalleryImage({
      fileName: "big-a.png",
      blob: makeSizedBlob(6 * unit),
      etag: '"tag-a"',
      nowMs,
    });
    await writeCachedMiniAppGalleryImage({
      fileName: "big-b.png",
      blob: makeSizedBlob(6 * unit),
      etag: '"tag-b"',
      nowMs,
    });
    expect(inspectMiniAppGalleryImageCacheForTest().memoryEntryCount).toBe(2);
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(12 * unit);

    // 命中 big-a.png 刷新其 LRU 顺序，随后写入 6 单位的 big-c.png 应优先淘汰最旧的 big-b.png。
    expect((await readCachedMiniAppGalleryImage("big-a.png", nowMs))?.etag).toBe('"tag-a"');
    await writeCachedMiniAppGalleryImage({
      fileName: "big-c.png",
      blob: makeSizedBlob(6 * unit),
      etag: '"tag-c"',
      nowMs,
    });
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("big-b.png")).toBeFalse();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("big-a.png")).toBeTrue();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("big-c.png")).toBeTrue();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(12 * unit);

    // 覆盖 big-a.png 为 1 单位，总字节同步降至 7 单位；再写入 9 单位恰好触及字节上限不触发淘汰。
    await writeCachedMiniAppGalleryImage({
      fileName: "big-a.png",
      blob: makeSizedBlob(unit),
      etag: '"tag-a-v2"',
      nowMs,
    });
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(7 * unit);
    await writeCachedMiniAppGalleryImage({
      fileName: "big-d.png",
      blob: makeSizedBlob(9 * unit),
      etag: '"tag-d"',
      nowMs,
    });
    expect(inspectMiniAppGalleryImageCacheForTest().memoryEntryCount).toBe(3);
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(
      MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES
    );

    // 主动驱逐 big-c.png（6 单位）后总字节回落至 10 单位。
    await evictCachedMiniAppGalleryImage("big-c.png");
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(10 * unit);

    // 过期清理同步扣减内存字节计数。
    await writeCachedMiniAppGalleryImage({
      fileName: "expiring.png",
      blob: makeSizedBlob(2 * unit),
      etag: '"tag-exp"',
      nowMs: nowMs - MINI_APP_GALLERY_CACHE_TTL_MS - 1,
    });
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(12 * unit);
    await pruneExpiredMiniAppGalleryCache(nowMs);
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("expiring.png")).toBeFalse();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(10 * unit);

    // 单张超过 MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES 的非钉住原图不写入内存、不挤出其他条目，但仍持久化在 CacheStorage 中。
    await writeCachedMiniAppGalleryImage({
      fileName: "oversized-unpinned.png",
      blob: makeSizedBlob(MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES + 1),
      etag: '"tag-huge"',
      nowMs,
    });
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("oversized-unpinned.png")).toBeFalse();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryEntryCount).toBe(2);
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(10 * unit);
    expect(
      cacheMock.listBucketKeys(MINI_APP_GALLERY_CACHE_NAME)
    ).toContain(`${MINI_APP_GALLERY_CACHE_KEY_PREFIX}oversized-unpinned.png`);
  });

  test("钉住当前可见页条目在条数与字节双上限淘汰中受保护，全钉住超限时确定性保留并在解钉后立即回收", async () => {
    setGlobalCaches(undefined);
    const nowMs: number = 1_700_060_000_000;
    setSystemTime(nowMs);

    const unit: number = MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES / 16;
    expect(Number.isSafeInteger(unit)).toBeTrue();
    const makeSizedBlob = (sizeBytes: number): Blob =>
      new Blob([new Uint8Array(sizeBytes)], { type: "image/png" });

    // 1. 先放入一条旧的非钉住条目，再钉住当前页 3 张总计 18 单位（超过 16 单位的字节上限）大图。
    await writeCachedMiniAppGalleryImage({
      fileName: "off-page.png",
      blob: makeSizedBlob(2 * unit),
      etag: '"off"',
      nowMs,
    });
    syncPinnedMiniAppGalleryImages(["visible-1.png", "visible-2.png", "visible-3.png"]);

    for (const name of ["visible-1.png", "visible-2.png", "visible-3.png"]) {
      await writeCachedMiniAppGalleryImage({
        fileName: name,
        blob: makeSizedBlob(6 * unit),
        etag: `"etag-${name}"`,
        nowMs,
      });
    }
    // 非钉住项已被淘汰；3 张当前可见页大图即使合计超过字节上限仍全部保留，避免丢失 ETag。
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("off-page.png")).toBeFalse();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryEntryCount).toBe(3);
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(18 * unit);
    for (const name of ["visible-1.png", "visible-2.png", "visible-3.png"]) {
      expect((await readCachedMiniAppGalleryImage(name, nowMs))?.etag).toBe(
        `"etag-${name}"`
      );
    }

    // 钉住集已超上限时再写入非钉住条目：非钉住项被立即淘汰，钉住项毫发无损。
    await writeCachedMiniAppGalleryImage({
      fileName: "stray-unpinned.png",
      blob: makeSizedBlob(1_024),
      etag: '"stray"',
      nowMs,
    });
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("stray-unpinned.png")).toBeFalse();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryEntryCount).toBe(3);
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(18 * unit);

    // 翻页或卸载解除钉住后，立即按 LRU 顺序回收超限条目，总字节回落至字节上限以内。
    syncPinnedMiniAppGalleryImages([]);
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("visible-1.png")).toBeFalse();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("visible-2.png")).toBeTrue();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("visible-3.png")).toBeTrue();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(12 * unit);

    // 2. 条数上限（64 条）同样跳过当前钉住条目。
    await clearMiniAppGalleryImageCacheForTest();
    syncPinnedMiniAppGalleryImages(["pinned-anchor.png"]);
    await writeCachedMiniAppGalleryImage({
      fileName: "pinned-anchor.png",
      blob: new Blob([new Uint8Array([1])], { type: "image/png" }),
      etag: '"anchor"',
      nowMs,
    });
    for (let idx: number = 0; idx < MINI_APP_GALLERY_BLOB_CACHE_MAX + 4; idx += 1) {
      await writeCachedMiniAppGalleryImage({
        fileName: `unpinned-${idx}.png`,
        blob: new Blob([new Uint8Array([2])], { type: "image/png" }),
        etag: `"u-${idx}"`,
        nowMs,
      });
    }
    expect(inspectMiniAppGalleryImageCacheForTest().memoryEntryCount).toBe(
      MINI_APP_GALLERY_BLOB_CACHE_MAX
    );
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("pinned-anchor.png")).toBeTrue();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("unpinned-0.png")).toBeFalse();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("unpinned-4.png")).toBeFalse();
    expect(inspectMiniAppGalleryImageCacheForTest().memoryFileNames.has("unpinned-5.png")).toBeTrue();
    expect(
      Object.getOwnPropertyNames(globalThis).filter((key: string): boolean =>
        key.startsWith("__copyNinjaGallery")
      )
    ).toEqual([]);
  });

  test("CacheStorage 受 MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES 约束，20 张并发写入合并为单飞 keys() 清扫且不调 match()", async () => {
    const cacheMock: MockCacheStorageController = createMockCacheStorage();
    let keysCallCount: number = 0;
    let matchCallCount: number = 0;
    let keysGate: PromiseWithResolvers<void> | null = null;
    let keysEntered: PromiseWithResolvers<void> | null = null;
    const baseOpen = cacheMock.storage.open;
    setGlobalCaches({
      open: async (cacheName: string): Promise<MiniAppGalleryCacheBucket> => {
        const bucket: MiniAppGalleryCacheBucket = await baseOpen(cacheName);
        return {
          match: async (request: string): Promise<Response | undefined> => {
            matchCallCount += 1;
            return await bucket.match(request);
          },
          put: bucket.put,
          delete: bucket.delete,
          keys: async (): Promise<readonly Request[]> => {
            keysCallCount += 1;
            if (keysEntered !== null) {
              keysEntered.resolve();
              keysEntered = null;
            }
            if (keysGate !== null) {
              const gate: PromiseWithResolvers<void> = keysGate;
              keysGate = null;
              await gate.promise;
            }
            return await (bucket.keys?.() ?? Promise.resolve([]));
          },
        };
      },
      delete: cacheMock.storage.delete,
    });

    const nowMs: number = 1_700_070_000_000;
    setSystemTime(nowMs);
    const tinyBlob: Blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });

    // 1. 先填满至上限 MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES，不触发 keys()/match()。
    for (let idx: number = 0; idx < MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES; idx += 1) {
      await writeCachedMiniAppGalleryImage({
        fileName: `seed-${idx}.png`,
        blob: tinyBlob,
        etag: `"seed-${idx}"`,
        nowMs,
      });
    }
    expect(cacheMock.getBucketEntryCount(MINI_APP_GALLERY_CACHE_NAME)).toBe(
      MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES
    );
    expect(keysCallCount).toBe(0);
    expect(matchCallCount).toBe(0);

    // 2. 钉住最早的 seed-0.png，并发写入 20 张新图：单飞合并为 1 次 keys()、0 次 match()，保留 seed-0.png 并淘汰 seed-1..20。
    syncPinnedMiniAppGalleryImages(["seed-0.png"]);
    const burstSettled: PromiseSettledResult<void>[] = await Promise.allSettled(
      Array.from({ length: 20 }, (_: unknown, idx: number): Promise<void> =>
        writeCachedMiniAppGalleryImage({
          fileName: `burst-${idx}.png`,
          blob: tinyBlob,
          etag: `"burst-${idx}"`,
          nowMs,
        })
      )
    );
    expect(
      burstSettled.every(
        (item: PromiseSettledResult<void>): boolean => item.status === "fulfilled"
      )
    ).toBeTrue();
    await settleGalleryCacheTrim();
    expect(keysCallCount).toBe(1);
    expect(matchCallCount).toBe(0);
    expect(cacheMock.getBucketEntryCount(MINI_APP_GALLERY_CACHE_NAME)).toBe(
      MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES
    );
    const keysAfterBurst: string[] = cacheMock.listBucketKeys(
      MINI_APP_GALLERY_CACHE_NAME
    );
    expect(keysAfterBurst).toContain(`${MINI_APP_GALLERY_CACHE_KEY_PREFIX}seed-0.png`);
    expect(keysAfterBurst).not.toContain(`${MINI_APP_GALLERY_CACHE_KEY_PREFIX}seed-1.png`);
    expect(keysAfterBurst).not.toContain(`${MINI_APP_GALLERY_CACHE_KEY_PREFIX}seed-20.png`);
    expect(keysAfterBurst).toContain(`${MINI_APP_GALLERY_CACHE_KEY_PREFIX}seed-21.png`);
    expect(keysAfterBurst).toContain(`${MINI_APP_GALLERY_CACHE_KEY_PREFIX}burst-19.png`);

    // 3. 在首轮 keys() 扫描进行中再写入新条目：复用同一单飞承诺并在结束后仅追加 1 次复查，保证落定时不超限。
    const activeKeysEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const activeKeysGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    keysEntered = activeKeysEntered;
    keysGate = activeKeysGate;
    const wave1Promise: Promise<void> = writeCachedMiniAppGalleryImage({
      fileName: "overlap-1.png",
      blob: tinyBlob,
      etag: '"overlap-1"',
      nowMs,
    });
    await activeKeysEntered.promise;
    const wave2Promise: Promise<void> = writeCachedMiniAppGalleryImage({
      fileName: "overlap-2.png",
      blob: tinyBlob,
      etag: '"overlap-2"',
      nowMs,
    });
    // 等待 wave2 完成 bucket.put 并向在途单飞状态登记 trimRequested。
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    activeKeysGate.resolve();
    const overlapSettled: PromiseSettledResult<void>[] =
      await Promise.allSettled([wave1Promise, wave2Promise]);
    expect(
      overlapSettled.every(
        (item: PromiseSettledResult<void>): boolean => item.status === "fulfilled"
      )
    ).toBeTrue();
    await settleGalleryCacheTrim();
    expect(keysCallCount).toBe(3);
    expect(matchCallCount).toBe(0);
    expect(cacheMock.getBucketEntryCount(MINI_APP_GALLERY_CACHE_NAME)).toBe(
      MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES
    );

    // 4. 启动清扫（pruneExpiredMiniAppGalleryCache）遇到既有超限持久化桶时，同一次扫描一并收口至上限。
    const rawBucket: MiniAppGalleryCacheBucket = await baseOpen(
      MINI_APP_GALLERY_CACHE_NAME
    );
    for (let idx: number = 0; idx < 5; idx += 1) {
      await rawBucket.put(
        `${MINI_APP_GALLERY_CACHE_KEY_PREFIX}legacy-extra-${idx}.png`,
        new Response(tinyBlob, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "ETag": `"legacy-${idx}"`,
            [MINI_APP_GALLERY_CACHED_AT_HEADER]: String(nowMs),
          },
        })
      );
    }
    expect(cacheMock.getBucketEntryCount(MINI_APP_GALLERY_CACHE_NAME)).toBe(
      MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES + 5
    );
    const keysBeforePrune: number = keysCallCount;
    await pruneExpiredMiniAppGalleryCache(nowMs);
    expect(keysCallCount - keysBeforePrune).toBe(1);
    expect(cacheMock.getBucketEntryCount(MINI_APP_GALLERY_CACHE_NAME)).toBe(
      MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES
    );
  });
});

/** 测试中使用的长会话续期余量（覆盖 7 天以上窗口避免测试期会话先过期）。 */
const MINI_APP_CACHE_WAIT_SAFE_MS: number = MINI_APP_GALLERY_CACHE_TTL_MS + 3_600_000;
