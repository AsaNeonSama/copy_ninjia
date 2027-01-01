/**
 * Mini App 前端图库上传取消（`uploadMiniAppGalleryImageBytes` + `GalleryStore.uploadFiles` / `dispose()`）
 * 与浏览器降级下载对象 URL 延迟释放（`.unref?.()` 兼容数字与对象定时器句柄）回归测试。
 */

import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import {
  downloadMiniAppGalleryImageByName,
  uploadMiniAppGalleryImageBytes,
} from "../../packages/mini-app-frontend/api/gallery";
import {
  MINI_APP_DOWNLOAD_OBJECT_URL_REVOKE_DELAY_MS,
  MINI_APP_MIN_LOADING_MS,
} from "../../packages/mini-app-frontend/consts/miniApp";
import { GalleryPage } from "../../packages/mini-app-frontend/pages/GalleryPage";
import { useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createGalleryStore } from "../../packages/mini-app-frontend/store/gallery";
import type { MiniAppGalleryStore } from "../../packages/mini-app-frontend/store/gallery";
import { jsonRes } from "./helpers/encryptedFetchMock";
import { drainImmediate, flushActFakeTimersUntil, flushActUntil } from "./helpers/fakeTimerFlush";
import {
  createEncryptedRouteFixture,
  withMountedMiniDom,
} from "./helpers/mountAndRouteFixtures";
import type { EncryptedRouteFixture } from "./helpers/mountAndRouteFixtures";

const routeFixture: Readonly<EncryptedRouteFixture> =
  createEncryptedRouteFixture();
const routes = routeFixture.routes;

/** `createGatedFile` 可选的 `arrayBuffer()` 读取屏障配置。 */
interface GatedFileOptions {
  readonly gate?: Promise<void>;
  readonly onReadStart?: () => void;
}

/** 构造带可控 `arrayBuffer()` 屏障的测试文件对象。 */
function createGatedFile(
  name: string,
  bytes: Uint8Array<ArrayBuffer>,
  options: Readonly<GatedFileOptions> = {}
): File {
  const { gate, onReadStart } = options;
  const file: File = new File([bytes], name, { type: "image/png" });
  if (gate !== undefined || onReadStart !== undefined) {
    Object.defineProperty(file, "arrayBuffer", {
      configurable: true,
      value: async (): Promise<ArrayBuffer> => {
        onReadStart?.();
        if (gate !== undefined) {
          await gate;
        }
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    });
  }
  return file;
}

beforeEach((): void => {
  routeFixture.install({ unlocked: true });
});

afterEach((): void => {
  jest.useRealTimers();
  routeFixture.restore();
});

describe("图库上传 dispose 中止与对象 URL 定时器 .unref?.() 回归", () => {
  test("uploadMiniAppGalleryImageBytes 响应预中止信号并向 fetch 透传 signal", async () => {
    let fetchCount: number = 0;
    let capturedSignal: AbortSignal | undefined;
    routes.set(
      "POST /api/gallery/upload",
      (_url: URL, _decryptedInit: RequestInit | undefined, rawInit: RequestInit | undefined): Response => {
        fetchCount += 1;
        capturedSignal = rawInit?.signal ?? undefined;
        return jsonRes({ ok: true, outcome: "added", message: "GALLERY_IMAGE_ADDED" });
      }
    );

    const preAborted: AbortController = new AbortController();
    preAborted.abort();
    await expect(
      uploadMiniAppGalleryImageBytes(new Uint8Array([1, 2, 3]), preAborted.signal)
    ).rejects.toThrow("aborted");
    expect(fetchCount).toBe(0);

    const liveController: AbortController = new AbortController();
    const okResult = await uploadMiniAppGalleryImageBytes(
      new Uint8Array([1, 2, 3]),
      liveController.signal
    );
    expect(okResult.ok).toBeTrue();
    expect(fetchCount).toBe(1);
    expect(capturedSignal).toBe(liveController.signal);
  });

  test("GalleryStore.uploadFiles 在文件读取期间、上传请求期间、批次文件间与组件卸载后迟到响应下均中止且不刷新、不通知", async () => {
    const notifySpy = spyOn(useMiniAppStore.getState(), "notify");
    try {
      // 1. 文件读取（file.arrayBuffer）期间调用 dispose()：不发上传请求、不读后续文件、不刷新图库、不通知。
      {
        let uploadCalls: number = 0;
        let galleryCalls: number = 0;
        let secondFileRead: boolean = false;
        routes.set("POST /api/gallery/upload", (): Response => {
          uploadCalls += 1;
          return jsonRes({ ok: true, outcome: "added", message: "GALLERY_IMAGE_ADDED" });
        });
        routes.set("GET /api/gallery", (): Response => {
          galleryCalls += 1;
          return jsonRes({
            directory: "/data/gallery",
            exists: true,
            total: 0,
            page: 1,
            pageSize: 10,
            totalPages: 1,
            items: [],
          });
        });

        const readStarted: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        const readGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        const file1: File = createGatedFile(
          "first.png",
          new Uint8Array([0x89, 0x50]),
          {
            gate: readGate.promise,
            onReadStart: (): void => {
              readStarted.resolve();
            },
          }
        );
        const file2: File = createGatedFile(
          "second.png",
          new Uint8Array([0x89, 0x51]),
          {
            onReadStart: (): void => {
              secondFileRead = true;
            },
          }
        );

        const store: MiniAppGalleryStore = createGalleryStore();
        const pendingUpload: Promise<void> = store.getState().uploadFiles([file1, file2]);
        await readStarted.promise;
        expect(store.getState().uploading).toBeTrue();

        store.getState().dispose();
        expect(store.getState().uploading).toBeFalse();
        expect(store.getState().uploadStatusText).toBeNull();

        readGate.resolve();
        await pendingUpload;

        expect(uploadCalls).toBe(0);
        expect(secondFileRead).toBeFalse();
        expect(galleryCalls).toBe(0);
        expect(notifySpy.mock.calls).toHaveLength(0);
      }

      // 2. 上传 fetch 在途期间调用 dispose()：中止传给 fetch 的 signal，不继续后续文件、不刷新图库、不通知。
      {
        let uploadCalls: number = 0;
        let galleryCalls: number = 0;
        let capturedSignal: AbortSignal | undefined;
        const fetchStarted: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        routes.set(
          "POST /api/gallery/upload",
          async (
            _url: URL,
            _decryptedInit: RequestInit | undefined,
            rawInit: RequestInit | undefined
          ): Promise<Response> => {
            uploadCalls += 1;
            capturedSignal = rawInit?.signal ?? undefined;
            fetchStarted.resolve();
            return await new Promise<Response>(
              (_resolve: (value: Response) => void, reject: (reason?: unknown) => void): void => {
                capturedSignal?.addEventListener("abort", (): void => {
                  reject(new DOMException("The operation was aborted.", "AbortError"));
                });
              }
            );
          }
        );
        routes.set("GET /api/gallery", (): Response => {
          galleryCalls += 1;
          return jsonRes({
            directory: "/data/gallery",
            exists: true,
            total: 0,
            page: 1,
            pageSize: 10,
            totalPages: 1,
            items: [],
          });
        });

        const store: MiniAppGalleryStore = createGalleryStore();
        const pendingUpload: Promise<void> = store.getState().uploadFiles([
          createGatedFile("one.png", new Uint8Array([1, 2])),
          createGatedFile("two.png", new Uint8Array([3, 4])),
        ]);
        await fetchStarted.promise;
        expect(capturedSignal).toBeDefined();
        expect(capturedSignal?.aborted).toBeFalse();

        store.getState().dispose();
        expect(capturedSignal?.aborted).toBeTrue();
        await pendingUpload;

        expect(uploadCalls).toBe(1);
        expect(galleryCalls).toBe(0);
        expect(store.getState().uploading).toBeFalse();
        expect(notifySpy.mock.calls).toHaveLength(0);
      }

      // 3. 批量上传第一张完成、第二张尚未发出之间的间隔调用 dispose()：不发第二张、不刷新图库、不通知。
      {
        let uploadCalls: number = 0;
        let galleryCalls: number = 0;
        const secondReadStarted: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        const secondReadGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        routes.set("POST /api/gallery/upload", (): Response => {
          uploadCalls += 1;
          return jsonRes({ ok: true, outcome: "added", message: "GALLERY_IMAGE_ADDED" });
        });
        routes.set("GET /api/gallery", (): Response => {
          galleryCalls += 1;
          return jsonRes({
            directory: "/data/gallery",
            exists: true,
            total: 1,
            page: 1,
            pageSize: 10,
            totalPages: 1,
            items: [],
          });
        });

        const store: MiniAppGalleryStore = createGalleryStore();
        const pendingUpload: Promise<void> = store.getState().uploadFiles([
          createGatedFile("batch-1.png", new Uint8Array([10, 20])),
          createGatedFile(
            "batch-2.png",
            new Uint8Array([30, 40]),
            {
              gate: secondReadGate.promise,
              onReadStart: (): void => {
                secondReadStarted.resolve();
              },
            }
          ),
        ]);
        await secondReadStarted.promise;
        expect(uploadCalls).toBe(1);

        store.getState().dispose();
        secondReadGate.resolve();
        await pendingUpload;

        expect(uploadCalls).toBe(1);
        expect(galleryCalls).toBe(0);
        expect(notifySpy.mock.calls).toHaveLength(0);
      }

      // 4. 真实挂载 GalleryPage 卸载（自动触发 store.dispose()）后，忽略 signal 的迟到 200 上传响应不得续传、刷新或通知。
      {
        jest.useFakeTimers();
        let uploadCalls: number = 0;
        let galleryCalls: number = 0;
        const uploadEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        const lateResponseGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();

        routes.set("GET /api/gallery", (): Response => {
          galleryCalls += 1;
          return jsonRes({
            directory: "/data/gallery",
            exists: true,
            total: 0,
            page: 1,
            pageSize: 10,
            totalPages: 1,
            items: [],
          });
        });
        routes.set("POST /api/gallery/upload", (): Promise<Response> => {
          uploadCalls += 1;
          uploadEntered.resolve();
          return lateResponseGate.promise;
        });

        const store: MiniAppGalleryStore = createGalleryStore();
        try {
          await withMountedMiniDom(async ({ root }): Promise<void> => {
            await act(async (): Promise<void> => {
              root.render(
                createElement(GalleryPage, {
                  storeFactory: (): MiniAppGalleryStore => store,
                })
              );
            });
            await flushActFakeTimersUntil(
              (): boolean => !store.getState().loading,
              MINI_APP_MIN_LOADING_MS + 20
            );
            const galleryCallsBeforeUpload: number = galleryCalls;

            let pendingUpload: Promise<void> = Promise.resolve();
            await act(async (): Promise<void> => {
              pendingUpload = store.getState().uploadFiles([
                createGatedFile("late-1.png", new Uint8Array([1, 2, 3])),
                createGatedFile("late-2.png", new Uint8Array([4, 5, 6])),
              ]);
            });
            await flushActUntil((): boolean => uploadCalls === 1);
            await uploadEntered.promise;

            // 切页卸载 GalleryPage：触发组件仓库 dispose()，中止在途上传。
            await act(async (): Promise<void> => {
              root.unmount();
            });
            expect(store.getState().uploading).toBeFalse();

            // 模拟无视 signal 的服务端/代理迟到返回 200。
            lateResponseGate.resolve(
              jsonRes({ ok: true, outcome: "added", message: "GALLERY_IMAGE_ADDED" })
            );
            await pendingUpload;
            await drainImmediate(8);

            expect(uploadCalls).toBe(1);
            expect(galleryCalls).toBe(galleryCallsBeforeUpload);
            expect(notifySpy.mock.calls).toHaveLength(0);
          });
        } finally {
          jest.useRealTimers();
        }
      }
    } finally {
      notifySpy.mockRestore();
    }
  });

  test("downloadMiniAppGalleryImageByName 浏览器降级回收定时器兼容数字句柄按时释放并在支持 unref 时调用 unref", async () => {
    routes.set(
      "GET /api/gallery/download",
      (): Response =>
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        })
    );

    const originalSetTimeout: typeof globalThis.setTimeout = globalThis.setTimeout;
    const revokeSpy = spyOn(URL, "revokeObjectURL").mockImplementation((): void => {});
    const createUrlSpy = spyOn(URL, "createObjectURL").mockImplementation(
      (): `blob:${string}` => "blob:https://mini.test/dl-1"
    );

    try {
      // 1. 浏览器数字定时器句柄（无 .unref 方法）：不抛错且到期后精确释放 blob URL。
      const numericScheduled: { readonly cb: () => void; readonly delay: number }[] = [];
      (globalThis as { setTimeout: unknown }).setTimeout = (
        cb: () => void,
        delay?: number
      ): number => {
        numericScheduled.push({ cb, delay: delay ?? 0 });
        return 42;
      };

      const acceptedNumeric: boolean = await downloadMiniAppGalleryImageByName(
        "demo.png",
        "demo.png"
      );
      expect(acceptedNumeric).toBeTrue();
      expect(numericScheduled).toHaveLength(1);
      expect(numericScheduled[0]?.delay).toBe(MINI_APP_DOWNLOAD_OBJECT_URL_REVOKE_DELAY_MS);
      expect(revokeSpy.mock.calls).toHaveLength(0);

      numericScheduled[0]?.cb();
      expect(revokeSpy.mock.calls).toEqual([["blob:https://mini.test/dl-1"]]);

      // 2. Bun/Node 对象定时器句柄：调用 .unref() 避免拖住进程退出，到期同样释放 blob URL。
      revokeSpy.mockClear();
      let unrefCalls: number = 0;
      const objectScheduled: { readonly cb: () => void; readonly delay: number }[] = [];
      (globalThis as { setTimeout: unknown }).setTimeout = (
        cb: () => void,
        delay?: number
      ): { readonly unref: () => void } => {
        objectScheduled.push({ cb, delay: delay ?? 0 });
        return {
          unref: (): void => {
            unrefCalls += 1;
          },
        };
      };

      const acceptedObject: boolean = await downloadMiniAppGalleryImageByName(
        "demo.png",
        "demo.png"
      );
      expect(acceptedObject).toBeTrue();
      expect(unrefCalls).toBe(1);
      expect(objectScheduled).toHaveLength(1);
      expect(objectScheduled[0]?.delay).toBe(MINI_APP_DOWNLOAD_OBJECT_URL_REVOKE_DELAY_MS);
      objectScheduled[0]?.cb();
      expect(revokeSpy.mock.calls).toEqual([["blob:https://mini.test/dl-1"]]);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      revokeSpy.mockRestore();
      createUrlSpy.mockRestore();
    }
  });
});
