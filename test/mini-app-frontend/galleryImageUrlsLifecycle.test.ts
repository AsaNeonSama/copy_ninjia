/**
 * Mini App 前端 `useGalleryImageUrls` 对象 URL 生命周期测试：删除完成后立即释放、并发加载微任务合批提交、
 * 取消与卸载失效保护，以及当前页与预览条目钉住集同步与卸载解钉回收。
 */

import { describe, expect, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import type React from "react";
import { createRoot } from "react-dom/client";
import { MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES } from "../../packages/mini-app-frontend/consts/miniApp/gallery";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import {
  clearMiniAppGalleryImageCacheForTest,
  inspectMiniAppGalleryImageCacheForTest,
  writeCachedMiniAppGalleryImage,
} from "../../packages/mini-app-frontend/libs/galleryImageCache";
import { useGalleryImageUrls } from "../../packages/mini-app-frontend/libs/useGalleryImageUrls";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import type { MiniAppGalleryItem } from "../../packages/mini-app-frontend/types/miniApp";
import { installMiniDom } from "../helpers/miniAppDom";
import type { MiniDomEnvironment, MiniDomNode } from "../helpers/miniAppDom";
import {
  seedTestMiniAppSession,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";

describe("Mini App 图库对象 URL 生命周期", () => {
  test("useGalleryImageUrls 覆盖删除完成后立即释放并移除对象 URL、并发加载微任务合批提交及取消/卸载失效保护", async () => {
    const originalFetch: typeof fetch = globalThis.fetch;
    const revokeSpy = spyOn(URL, "revokeObjectURL");
    const createSpy = spyOn(URL, "createObjectURL");
    const flushTicks = async (): Promise<void> => {
      for (let tick: number = 0; tick < 8; tick += 1) {
        await new Promise<void>((resolve: () => void): void => { setImmediate(resolve); });
      }
    };
    const flushMicrotasksAndReact = async (): Promise<void> => {
      await act(flushTicks);
    };
    const waitUntil = async (predicate: () => boolean): Promise<void> => {
      const deadline: number = Date.now() + 3_000;
      while (!predicate() && Date.now() < deadline) {
        await flushMicrotasksAndReact();
        if (predicate()) break;
        await Bun.sleep(2);
      }
      expect(predicate()).toBeTrue();
    };
    const makePngResponse = (): Response =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    const pendingByFile: Map<string, PromiseWithResolvers<Response>> = new Map<
      string,
      PromiseWithResolvers<Response>
    >();

    try {
      (globalThis as { Telegram?: unknown }).Telegram = { WebApp: { initData: "signed-init-data" } };
      seedTestMiniAppSession("f".repeat(64), Date.now() + 600_000);
      resetMiniAppStoreForTest();
      useMiniAppStore.setState({ gateState: "unlocked", sessionExpiresAt: Date.now() + 600_000 });

      const abortedByFile: Map<string, boolean> = new Map<string, boolean>();
      const fetchCalls: string[] = [];

      globalThis.fetch = wrapEncryptedTestFetch(
        async (url: URL, _decryptedInit: RequestInit | undefined, rawInit: RequestInit | undefined): Promise<Response> => {
          if (url.pathname === "/api/gallery/file") {
            const fileName: string = url.searchParams.get("fileName") ?? "";
            fetchCalls.push(fileName);
            const deferred = pendingByFile.get(fileName);
            if (deferred !== undefined) {
              rawInit?.signal?.addEventListener("abort", (): void => { abortedByFile.set(fileName, true); });
              return await deferred.promise;
            }
            return makePngResponse();
          }
          return Response.json({ error: "not found" }, { status: 404 });
        }
      );

      const makeItem = (name: string): MiniAppGalleryItem => ({
        fileName: name, mimeType: "image/png", sizeBytes: 1024, updatedAt: "2026-01-01 10:00:00",
      });
      const [itemA, itemB, itemC, itemD, itemE] = [
        makeItem("batch-a.png"), makeItem("batch-b.png"), makeItem("batch-c.png"),
        makeItem("cancel-d.png"), makeItem("unmount-e.png"),
      ] as const;

      const snapshots: Readonly<Record<string, string>>[] = [];
      let latestUrls: Readonly<Record<string, string>> = {};
      const noopThumb = (): void => {};
      const noopPreview = (): void => {};

      const HookProbe = (props: {
        readonly items: readonly Readonly<MiniAppGalleryItem>[] | null;
        readonly deletingFileName: string | null;
        readonly displayPreviewItem?: Readonly<MiniAppGalleryItem> | null;
      }): React.JSX.Element => {
        const urls: Readonly<Record<string, string>> = useGalleryImageUrls({
          items: props.items,
          displayPreviewItem: props.displayPreviewItem ?? null,
          batchEpoch: 1,
          deletingFileName: props.deletingFileName,
          onMarkThumbLoaded: noopThumb,
          onMarkPreviewLoaded: noopPreview,
        });
        latestUrls = urls;
        snapshots.push(urls);
        return createElement("div", null, String(Object.keys(urls).length));
      };

      await withMountedMiniDom(async (_container: MiniDomNode, root: ReturnType<typeof createRoot>): Promise<void> => {
        // 1. items 为 null 时不发起请求。
        await act(async (): Promise<void> => {
          root.render(createElement(HookProbe, { items: null, deletingFileName: null }));
        });
        await flushMicrotasksAndReact();
        expect(fetchCalls).toEqual([]);
        expect(latestUrls).toEqual({});

        // 2. 并发拉取多张图片并在同一微任务轮次完成，验证仅触发一次快照合并提交。
        const deferredA = Promise.withResolvers<Response>();
        const deferredB = Promise.withResolvers<Response>();
        const deferredC = Promise.withResolvers<Response>();
        pendingByFile.set("batch-a.png", deferredA);
        pendingByFile.set("batch-b.png", deferredB);
        pendingByFile.set("batch-c.png", deferredC);

        await act(async (): Promise<void> => {
          root.render(createElement(HookProbe, { items: [itemA, itemB, itemC], deletingFileName: null }));
        });
        await waitUntil((): boolean => fetchCalls.length === 3);
        expect([...fetchCalls].sort()).toEqual(["batch-a.png", "batch-b.png", "batch-c.png"]);

        const snapshotsBeforeBatchResolve: number = snapshots.length;
        await act(async (): Promise<void> => {
          deferredA.resolve(makePngResponse());
          deferredB.resolve(makePngResponse());
          deferredC.resolve(makePngResponse());
          pendingByFile.delete("batch-a.png");
          pendingByFile.delete("batch-b.png");
          pendingByFile.delete("batch-c.png");
          await new Promise<void>((resolve: () => void): void => { setImmediate(resolve); });
        });
        await flushMicrotasksAndReact();

        const batchAddedSnapshots: Readonly<Record<string, string>>[] = snapshots
          .slice(snapshotsBeforeBatchResolve)
          .filter((snap: Readonly<Record<string, string>>): boolean => Object.keys(snap).length > 0);
        expect(batchAddedSnapshots).toHaveLength(1);
        const urlA: string = latestUrls["batch-a.png"] ?? "";
        const urlB: string = latestUrls["batch-b.png"] ?? "";
        const urlC: string = latestUrls["batch-c.png"] ?? "";
        expect(urlA).toStartWith("blob:");
        expect(urlB).toStartWith("blob:");
        expect(urlC).toStartWith("blob:");
        expect(revokeSpy).not.toHaveBeenCalled();

        // 3. 删除失败回退（deletingFileName 回到 null 但 items 仍含目标文件）不得提前释放 URL。
        await act(async (): Promise<void> => {
          root.render(createElement(HookProbe, { items: [itemA, itemB, itemC], deletingFileName: "batch-a.png" }));
        });
        await act(async (): Promise<void> => {
          root.render(createElement(HookProbe, { items: [itemA, itemB, itemC], deletingFileName: null }));
        });
        expect(revokeSpy).not.toHaveBeenCalled();
        expect(latestUrls["batch-a.png"]).toBe(urlA);

        // 4. 删除完成（deletingFileName 从 batch-a.png 变为 null 且 items 不再包含 batch-a.png）立即释放并移除快照，无需等待 LRU 淘汰。
        await act(async (): Promise<void> => {
          root.render(createElement(HookProbe, { items: [itemA, itemB, itemC], deletingFileName: "batch-a.png" }));
        });
        expect(revokeSpy).not.toHaveBeenCalled();
        await act(async (): Promise<void> => {
          root.render(createElement(HookProbe, { items: [itemB, itemC], deletingFileName: null }));
        });
        expect(revokeSpy).toHaveBeenCalledTimes(1);
        expect(revokeSpy).toHaveBeenCalledWith(urlA);
        expect(latestUrls["batch-a.png"]).toBeUndefined();
        expect(latestUrls["batch-b.png"]).toBe(urlB);
        expect(latestUrls["batch-c.png"]).toBe(urlC);

        // 5. 切离页面取消在途请求：即便底层 mock 在中止后才返回响应，也不写入状态且立即 revoke 新建 URL。
        const deferredD = Promise.withResolvers<Response>();
        pendingByFile.set("cancel-d.png", deferredD);
        await act(async (): Promise<void> => {
          root.render(createElement(HookProbe, { items: [itemB, itemC, itemD], deletingFileName: null }));
        });
        await waitUntil((): boolean => fetchCalls.includes("cancel-d.png"));
        await act(async (): Promise<void> => {
          root.render(createElement(HookProbe, { items: [itemB, itemC], deletingFileName: null }));
        });
        expect(abortedByFile.get("cancel-d.png")).toBeTrue();

        const createdBeforeCancelledResolve: number = createSpy.mock.calls.length;
        const revokesBeforeCancelledResolve: number = revokeSpy.mock.calls.length;
        await act(async (): Promise<void> => {
          deferredD.resolve(makePngResponse());
          pendingByFile.delete("cancel-d.png");
        });
        await flushMicrotasksAndReact();
        expect(latestUrls["cancel-d.png"]).toBeUndefined();
        expect(revokeSpy.mock.calls.length - revokesBeforeCancelledResolve).toBe(
          createSpy.mock.calls.length - createdBeforeCancelledResolve
        );

        // 6. 卸载清理：同步维护图库底层钉住集保护超字节上限的当前页与预览条目，卸载时中止在途请求、释放剩余 URL 并解钉回收超限内存缓存。
        const deferredE = Promise.withResolvers<Response>();
        pendingByFile.set("unmount-e.png", deferredE);
        await act(async (): Promise<void> => {
          root.render(createElement(HookProbe, {
            items: [itemB, itemE],
            deletingFileName: null,
            displayPreviewItem: itemC,
          }));
        });
        await waitUntil((): boolean => fetchCalls.includes("unmount-e.png"));
        expect([...inspectMiniAppGalleryImageCacheForTest().pinnedFileNames].sort()).toEqual([
          "batch-b.png",
          "batch-c.png",
          "unmount-e.png",
        ]);
        const bigBlobBytes: number = Math.floor(MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES * 5 / 8);
        await writeCachedMiniAppGalleryImage({
          fileName: "batch-b.png",
          blob: new Blob([new Uint8Array(bigBlobBytes)], { type: "image/png" }),
          etag: '"pin-b"',
        });
        await writeCachedMiniAppGalleryImage({
          fileName: "batch-c.png",
          blob: new Blob([new Uint8Array(bigBlobBytes)], { type: "image/png" }),
          etag: '"pin-c"',
        });
        expect(inspectMiniAppGalleryImageCacheForTest().memoryEntryCount).toBe(2);
        expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBe(2 * bigBlobBytes);

        const revokesBeforeUnmount: number = revokeSpy.mock.calls.length;
        await act(async (): Promise<void> => { root.unmount(); });
        expect(abortedByFile.get("unmount-e.png")).toBeTrue();
        expect(revokeSpy.mock.calls.length - revokesBeforeUnmount).toBe(2);
        expect(revokeSpy).toHaveBeenCalledWith(urlB);
        expect(revokeSpy).toHaveBeenCalledWith(urlC);
        expect(inspectMiniAppGalleryImageCacheForTest().pinnedFileNames.size).toBe(0);
        expect(inspectMiniAppGalleryImageCacheForTest().memoryBytes).toBeLessThanOrEqual(
          MINI_APP_GALLERY_BLOB_CACHE_MAX_BYTES
        );
        expect(inspectMiniAppGalleryImageCacheForTest().memoryEntryCount).toBe(1);

        const createdBeforeUnmountedResolve: number = createSpy.mock.calls.length;
        const revokesBeforeUnmountedResolve: number = revokeSpy.mock.calls.length;
        const snapshotsAtUnmount: number = snapshots.length;
        await act(async (): Promise<void> => {
          deferredE.resolve(makePngResponse());
          pendingByFile.delete("unmount-e.png");
        });
        await flushMicrotasksAndReact();
        expect(snapshots.length).toBe(snapshotsAtUnmount);
        expect(revokeSpy.mock.calls.length - revokesBeforeUnmountedResolve).toBe(
          createSpy.mock.calls.length - createdBeforeUnmountedResolve
        );
      });
    } finally {
      for (const [, deferred] of pendingByFile) {
        deferred.resolve(makePngResponse());
      }
      pendingByFile.clear();
      await flushTicks();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
      globalThis.fetch = originalFetch;
      Reflect.deleteProperty(globalThis, "Telegram");
      clearMiniAppSessionToken();
      resetMiniAppStoreForTest();
      await clearMiniAppGalleryImageCacheForTest();
    }
  });
});

/**
 * 在最小 DOM 中挂载一个 React 根节点运行用例，结束时卸载并还原全局 DOM 环境。
 * @param run 接收挂载容器与根节点的用例体。
 */
async function withMountedMiniDom(
  run: (container: MiniDomNode, root: ReturnType<typeof createRoot>) => Promise<void>
): Promise<void> {
  const environment: MiniDomEnvironment = installMiniDom();
  try {
    const container: MiniDomNode = environment.document.createElement("div");
    const root: ReturnType<typeof createRoot> = createRoot(container as unknown as Element);
    try {
      await run(container, root);
    } finally {
      await act(async (): Promise<void> => {
        root.unmount();
      });
    }
  } finally {
    environment.restore();
  }
}
