/**
 * Mini App 前端图库删除接口 `deleteMiniAppGalleryImageByName` 缓存驱逐契约测试：
 * 验证删除成功及服务端返回 404 `outcome: "notFound"`（含归一化文件名与缺省文件名回退）时清理本地孤儿缓存，
 * 以及其他失败错误保持本地缓存不被误清。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deleteMiniAppGalleryImageByName } from "../../packages/mini-app-frontend/api/galleryDelete";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import {
  clearMiniAppGalleryImageCacheForTest,
  readCachedMiniAppGalleryImage,
  writeCachedMiniAppGalleryImage,
} from "../../packages/mini-app-frontend/libs/galleryImageCache";
import {
  seedTestMiniAppSession,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";

type RouteHandler = () => Response;

const originalFetch: typeof fetch = globalThis.fetch;
let deleteHandler: RouteHandler = (): Response =>
  Response.json({ ok: true, outcome: "deleted", message: "GALLERY_IMAGE_DELETED" });

beforeEach(async (): Promise<void> => {
  await clearMiniAppGalleryImageCacheForTest();
  seedTestMiniAppSession("0".repeat(64), Date.now() + 600_000);
  globalThis.fetch = wrapEncryptedTestFetch((): Response => deleteHandler());
});

afterEach(async (): Promise<void> => {
  globalThis.fetch = originalFetch;
  clearMiniAppSessionToken();
  await clearMiniAppGalleryImageCacheForTest();
});

describe("deleteMiniAppGalleryImageByName 缓存驱逐", () => {
  test("删除成功或 404 notFound 时驱逐对应缓存（优先 cause.fileName、缺省回退入参），其他失败错误保留缓存", async () => {
    await writeCachedMiniAppGalleryImage({
      fileName: "deleted.png",
      blob: new Blob(["d"], { type: "image/png" }),
      etag: '"etag-deleted"',
    });
    await writeCachedMiniAppGalleryImage({
      fileName: "orphan.png",
      blob: new Blob(["x"], { type: "image/png" }),
      etag: '"etag-orphan"',
    });
    await writeCachedMiniAppGalleryImage({
      fileName: "normalized.png",
      blob: new Blob(["y"], { type: "image/png" }),
      etag: '"etag-normalized"',
    });
    await writeCachedMiniAppGalleryImage({
      fileName: "fallback.png",
      blob: new Blob(["z"], { type: "image/png" }),
      etag: '"etag-fallback"',
    });
    await writeCachedMiniAppGalleryImage({
      fileName: "keep.png",
      blob: new Blob(["k"], { type: "image/png" }),
      etag: '"etag-keep"',
    });

    deleteHandler = (): Response =>
      Response.json({
        ok: true,
        outcome: "deleted",
        fileName: "deleted.png",
        message: "GALLERY_IMAGE_DELETED",
      });
    const deletedResult = await deleteMiniAppGalleryImageByName("deleted.png");
    expect(deletedResult.ok).toBeTrue();
    expect(await readCachedMiniAppGalleryImage("deleted.png")).toBeNull();

    deleteHandler = (): Response =>
      Response.json(
        {
          ok: false,
          outcome: "notFound",
          fileName: "orphan.png",
          message: "GALLERY_IMAGE_NOT_FOUND",
        },
        { status: 404 }
      );
    await expect(deleteMiniAppGalleryImageByName("orphan.png")).rejects.toThrow(
      "GALLERY_IMAGE_NOT_FOUND"
    );
    expect(await readCachedMiniAppGalleryImage("orphan.png")).toBeNull();

    deleteHandler = (): Response =>
      Response.json(
        {
          ok: false,
          outcome: "notFound",
          fileName: "normalized.png",
          message: "GALLERY_IMAGE_NOT_FOUND",
        },
        { status: 404 }
      );
    await expect(
      deleteMiniAppGalleryImageByName(" normalized.png ")
    ).rejects.toThrow("GALLERY_IMAGE_NOT_FOUND");
    expect(await readCachedMiniAppGalleryImage("normalized.png")).toBeNull();

    deleteHandler = (): Response =>
      Response.json(
        {
          ok: false,
          outcome: "notFound",
          message: "GALLERY_IMAGE_NOT_FOUND",
        },
        { status: 404 }
      );
    await expect(deleteMiniAppGalleryImageByName("fallback.png")).rejects.toThrow(
      "GALLERY_IMAGE_NOT_FOUND"
    );
    expect(await readCachedMiniAppGalleryImage("fallback.png")).toBeNull();

    deleteHandler = (): Response =>
      Response.json(
        {
          ok: false,
          outcome: "failed",
          fileName: "keep.png",
          message: "GALLERY_DELETE_FAILED",
        },
        { status: 400 }
      );
    await expect(deleteMiniAppGalleryImageByName("keep.png")).rejects.toThrow(
      "GALLERY_DELETE_FAILED"
    );
    expect(await readCachedMiniAppGalleryImage("keep.png")).not.toBeNull();
  });
});
