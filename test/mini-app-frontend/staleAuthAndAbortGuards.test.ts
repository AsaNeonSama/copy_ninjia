/**
 * Mini App 前端过时令牌错误横幅隔离与中止竞态鉴权防吞没回归测试：
 * 1. 旧令牌在途请求遇 `401 PASSWORD_REQUIRED` / `401 EXPIRED_AUTH_DATE` 时，
 *    `status.ts`、`adBlacklistsMutations.ts`（`addPack` / `removePack`）与 `adBlacklistsPreview.ts`
 *    均须复位加载/忙碌态且不得写入 `errorText` / `noticeBanner` / `previewError`，同时保持已轮换新会话 `unlocked` 与零过期 Toast；
 * 2. 中止竞态下 `adBlacklistsPreview.ts`（首包元数据、次包缩略图、加载更多）、`useGalleryImageUrls.ts` 与 `nativePicker.ts`
 *    均须在 `signal.aborted` 早退前无条件调用 `notifyMiniAppIfAuthError`，防止 401/403 会话失效被静默吞没。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, createElement } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import {
  MINI_APP_EXPIRED_AUTH_DATE_CODE,
  MINI_APP_PICKER_POLL_INTERVAL_MS,
  MINI_APP_SESSION_TTL_MS,
} from "../../packages/mini-app-frontend/consts/miniApp";
import { clearMiniAppSessionToken, readMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import { clearMiniAppGalleryImageCacheForTest } from "../../packages/mini-app-frontend/libs/galleryImageCache";
import { useGalleryImageUrls } from "../../packages/mini-app-frontend/libs/useGalleryImageUrls";
import { createAdBlacklistsStore } from "../../packages/mini-app-frontend/store/adBlacklists";
import type { MiniAppAdBlacklistsStore } from "../../packages/mini-app-frontend/store/adBlacklists";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createMiniAppNativePickerController } from "../../packages/mini-app-frontend/store/nativePicker";
import type { MiniAppNativePickerController } from "../../packages/mini-app-frontend/store/nativePicker";
import { createStatusStore } from "../../packages/mini-app-frontend/store/status";
import type { MiniAppStatusStore } from "../../packages/mini-app-frontend/store/status";
import type {
  MiniAppAdBlacklistPreviewResponse,
  MiniAppGalleryItem,
} from "../../packages/mini-app-frontend/types/miniApp";
import { installMiniDom } from "../helpers/miniAppDom";
import type { MiniDomEnvironment, MiniDomNode } from "../helpers/miniAppDom";
import {
  jsonRes,
  seedTestMiniAppSession,
  TEST_ROTATED_SESSION_KEY,
  TEST_SESSION_KEY,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import { flushFakeTimersUntil, flushUntil } from "./helpers/fakeTimerFlush";

type RouteHandler = (
  url: URL,
  decryptedInit: RequestInit | undefined,
  rawInit: RequestInit | undefined
) => Response | Promise<Response>;

const routes: Map<string, RouteHandler> = new Map<string, RouteHandler>();
const originalFetch: typeof fetch = globalThis.fetch;

const STALE_TOKEN: string = "a".repeat(64);
const ROTATED_TOKEN: string = "b".repeat(64);

function route(key: string, handler: RouteHandler): void {
  routes.set(key, handler);
}

function seedActiveSession(token: string, keyHex: string = TEST_SESSION_KEY): void {
  const expiresAt: number = Date.now() + MINI_APP_SESSION_TTL_MS;
  seedTestMiniAppSession(token, expiresAt, keyHex);
  useMiniAppStore.setState({
    gateState: "unlocked",
    sessionExpiresAt: expiresAt,
    toastText: "",
    toastSeq: 0,
  });
}

function rotateLocalSession(): void {
  seedTestMiniAppSession(
    ROTATED_TOKEN,
    Date.now() + MINI_APP_SESSION_TTL_MS,
    TEST_ROTATED_SESSION_KEY
  );
}

function installWrappedFetch(): void {
  globalThis.fetch = wrapEncryptedTestFetch(
    (
      url: URL,
      decryptedInit: RequestInit | undefined,
      rawInit: RequestInit | undefined
    ): Response | Promise<Response> => {
      const key: string = `${(rawInit?.method ?? "GET").toUpperCase()} ${url.pathname}`;
      const handler: RouteHandler | undefined = routes.get(key);
      if (handler === undefined) {
        return jsonRes({ error: `unexpected ${key}` }, 404);
      }
      return handler(url, decryptedInit, rawInit);
    }
  );
}

beforeEach(async (): Promise<void> => {
  routes.clear();
  await clearMiniAppGalleryImageCacheForTest();
  (globalThis as { Telegram?: unknown }).Telegram = {
    WebApp: { initData: "signed-superadmin-initdata" },
  };
  installWrappedFetch();
  resetMiniAppStoreForTest();
  useMiniAppStore.getState().setLanguage("zh");
});

afterEach(async (): Promise<void> => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "Telegram");
  await clearMiniAppGalleryImageCacheForTest();
  resetMiniAppStoreForTest();
  clearMiniAppSessionToken();
  routes.clear();
});

describe("过时令牌错误横幅隔离（4 处 isSuppressedStaleMiniAppAuthError 守卫）", () => {
  test("status.loadStatus、adBlacklists.addPack、adBlacklists.removePack 与 adBlacklists.openPreview 遇旧令牌 401/EXPIRED_AUTH_DATE 均不泄漏错误横幅", async () => {
    const staleFailures: readonly (readonly [string, () => Response])[] = [
      [
        "401 PASSWORD_REQUIRED",
        (): Response => jsonRes({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401),
      ],
      [
        `401 ${MINI_APP_EXPIRED_AUTH_DATE_CODE}`,
        (): Response =>
          jsonRes(
            { code: MINI_APP_EXPIRED_AUTH_DATE_CODE, error: MINI_APP_EXPIRED_AUTH_DATE_CODE },
            401
          ),
      ],
    ];

    for (const [label, buildFailure] of staleFailures) {
      // 1. status.ts: loadStatus(true) 遇旧令牌鉴权失败时仅复位 loading/refreshing，不写入 errorText。
      {
        seedActiveSession(STALE_TOKEN);
        const entered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        const gate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
        route("GET /api/status", (): Promise<Response> => {
          entered.resolve();
          return gate.promise;
        });
        const statusStore: MiniAppStatusStore = createStatusStore();
        const pending: Promise<void> = statusStore.getState().loadStatus(true);
        await entered.promise;
        rotateLocalSession();
        gate.resolve(buildFailure());
        await pending;

        expect(`${label} status errorText -> ${String(statusStore.getState().errorText)}`).toBe(
          `${label} status errorText -> null`
        );
        expect(statusStore.getState().loading).toBeFalse();
        expect(statusStore.getState().refreshing).toBeFalse();
        expect(useMiniAppStore.getState().gateState).toBe("unlocked");
        expect(readMiniAppSessionToken()).toBe(ROTATED_TOKEN);
        expect(useMiniAppStore.getState().toastText).toBe("");
        expect(useMiniAppStore.getState().toastSeq).toBe(0);
      }

      // 2. adBlacklistsMutations.ts: addPack 遇旧令牌鉴权失败时仅复位 busyAction，不写入 noticeBanner。
      {
        seedActiveSession(STALE_TOKEN);
        const entered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        const gate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
        route("POST /api/ad-blacklists", (): Promise<Response> => {
          entered.resolve();
          return gate.promise;
        });
        const adStore: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
        adStore.setState({ kind: "sticker", addPackInput: "spam_pack_alpha", noticeBanner: null });
        const pending: Promise<void> = adStore.getState().addPack();
        await entered.promise;
        rotateLocalSession();
        gate.resolve(buildFailure());
        await pending;

        expect(`${label} addPack banner -> ${String(adStore.getState().noticeBanner)}`).toBe(
          `${label} addPack banner -> null`
        );
        expect(adStore.getState().busyAction).toBeFalse();
        expect(useMiniAppStore.getState().gateState).toBe("unlocked");
        expect(readMiniAppSessionToken()).toBe(ROTATED_TOKEN);
        expect(useMiniAppStore.getState().toastText).toBe("");
        expect(useMiniAppStore.getState().toastSeq).toBe(0);
      }

      // 3. adBlacklistsMutations.ts: removePack 遇旧令牌鉴权失败时仅复位 busyAction，不写入 noticeBanner。
      {
        seedActiveSession(STALE_TOKEN);
        const entered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        const gate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
        route("POST /api/ad-blacklists", (): Promise<Response> => {
          entered.resolve();
          return gate.promise;
        });
        const adStore: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
        adStore.setState({ kind: "sticker", noticeBanner: null });
        const pending: Promise<void> = adStore.getState().removePack("spam_pack_beta");
        useMiniAppStore.getState().resolveConfirm(true);
        await entered.promise;
        rotateLocalSession();
        gate.resolve(buildFailure());
        await pending;

        expect(`${label} removePack banner -> ${String(adStore.getState().noticeBanner)}`).toBe(
          `${label} removePack banner -> null`
        );
        expect(adStore.getState().busyAction).toBeFalse();
        expect(useMiniAppStore.getState().gateState).toBe("unlocked");
        expect(readMiniAppSessionToken()).toBe(ROTATED_TOKEN);
        expect(useMiniAppStore.getState().toastText).toBe("");
        expect(useMiniAppStore.getState().toastSeq).toBe(0);
      }

      // 4. adBlacklistsPreview.ts: openPreview 元数据请求遇旧令牌鉴权失败时仅复位 previewLoadingMeta，不写入 previewError。
      {
        seedActiveSession(STALE_TOKEN);
        const entered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        const gate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
        route("GET /api/ad-blacklists/preview", (): Promise<Response> => {
          entered.resolve();
          return gate.promise;
        });
        const adStore: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
        adStore.setState({ kind: "sticker", previewError: null });
        const pending: Promise<void> = adStore.getState().openPreview("spam_pack_gamma");
        await entered.promise;
        rotateLocalSession();
        gate.resolve(buildFailure());
        await pending;

        expect(`${label} previewError -> ${String(adStore.getState().previewError)}`).toBe(
          `${label} previewError -> null`
        );
        expect(adStore.getState().previewLoadingMeta).toBeFalse();
        expect(useMiniAppStore.getState().gateState).toBe("unlocked");
        expect(readMiniAppSessionToken()).toBe(ROTATED_TOKEN);
        expect(useMiniAppStore.getState().toastText).toBe("");
        expect(useMiniAppStore.getState().toastSeq).toBe(0);
      }
    }
  });
});

describe("中止竞态鉴权错误防吞没（3 处 notifyMiniAppIfAuthError 前置）", () => {
  test("adBlacklistsPreview.ts 三处 catch（meta / images / loadMore）在 closePreview 中止竞态下均触发鉴权重定向", async () => {
    // 1. 阶段 1 元数据请求返回 401 时与 closePreview() 中止竞态。
    {
      seedActiveSession(STALE_TOKEN);
      let observedSignal: AbortSignal | undefined;
      const entered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const gate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      route(
        "GET /api/ad-blacklists/preview",
        (_url: URL, _dec: RequestInit | undefined, raw: RequestInit | undefined): Promise<Response> => {
          observedSignal = raw?.signal ?? undefined;
          entered.resolve();
          return gate.promise;
        }
      );
      const adStore: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
      const pending: Promise<void> = adStore.getState().openPreview("pack_meta_abort");
      await entered.promise;
      gate.resolve(jsonRes({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401));
      adStore.getState().closePreview();
      expect(observedSignal?.aborted).toBeTrue();
      await pending;
      expect(useMiniAppStore.getState().gateState).toBe("password");
      expect(readMiniAppSessionToken()).toBe("");
    }

    // 2. 阶段 2 缩略图请求返回 401 时与 closePreview() 中止竞态。
    {
      seedActiveSession(STALE_TOKEN);
      let imagesSignal: AbortSignal | undefined;
      const imagesEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const imagesGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      route(
        "GET /api/ad-blacklists/preview",
        (url: URL, _dec: RequestInit | undefined, raw: RequestInit | undefined): Response | Promise<Response> => {
          if (url.searchParams.get("metaOnly") === "1") {
            return jsonRes({
              kind: "sticker",
              pack: "pack_img_abort",
              title: "Pack Img",
              stickerType: "regular",
              totalCount: 1,
              offset: 0,
              hasMore: false,
              nextOffset: 1,
              items: [
                {
                  fileUniqueId: "u1",
                  emoji: "🔥",
                  format: "static",
                  hasImage: true,
                  imageDataUrl: null,
                },
              ],
            } satisfies MiniAppAdBlacklistPreviewResponse);
          }
          imagesSignal = raw?.signal ?? undefined;
          imagesEntered.resolve();
          return imagesGate.promise;
        }
      );
      const adStore: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
      const pending: Promise<void> = adStore.getState().openPreview("pack_img_abort");
      await imagesEntered.promise;
      imagesGate.resolve(jsonRes({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401));
      adStore.getState().closePreview();
      expect(imagesSignal?.aborted).toBeTrue();
      await pending;
      expect(useMiniAppStore.getState().gateState).toBe("password");
      expect(readMiniAppSessionToken()).toBe("");
    }

    // 3. loadMorePreview 请求返回 401 时与 closePreview() 中止竞态。
    {
      seedActiveSession(STALE_TOKEN);
      let moreSignal: AbortSignal | undefined;
      const moreEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const moreGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      route(
        "GET /api/ad-blacklists/preview",
        (url: URL, _dec: RequestInit | undefined, raw: RequestInit | undefined): Response | Promise<Response> => {
          const offset: number = Number(url.searchParams.get("offset") ?? "0");
          if (offset === 0) {
            return jsonRes({
              kind: "sticker",
              pack: "pack_more_abort",
              title: "Pack More",
              stickerType: "regular",
              totalCount: 2,
              offset: 0,
              hasMore: true,
              nextOffset: 1,
              items: [
                {
                  fileUniqueId: "u1",
                  emoji: "🌀",
                  format: "animated",
                  hasImage: false,
                  imageDataUrl: null,
                },
              ],
            } satisfies MiniAppAdBlacklistPreviewResponse);
          }
          moreSignal = raw?.signal ?? undefined;
          moreEntered.resolve();
          return moreGate.promise;
        }
      );
      const adStore: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
      await adStore.getState().openPreview("pack_more_abort");
      expect(adStore.getState().previewData?.hasMore).toBeTrue();

      const pendingMore: Promise<void> = adStore.getState().loadMorePreview();
      await moreEntered.promise;
      moreGate.resolve(jsonRes({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401));
      adStore.getState().closePreview();
      expect(moreSignal?.aborted).toBeTrue();
      await pendingMore;
      expect(useMiniAppStore.getState().gateState).toBe("password");
      expect(readMiniAppSessionToken()).toBe("");
    }
  });

  test("useGalleryImageUrls.ts 在卸载中止与 401 响应竞态下仍无条件触发鉴权重定向", async () => {
    seedActiveSession(STALE_TOKEN);
    let fileSignal: AbortSignal | undefined;
    const fileEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const fileGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
    route(
      "GET /api/gallery/file",
      (_url: URL, _dec: RequestInit | undefined, raw: RequestInit | undefined): Promise<Response> => {
        fileSignal = raw?.signal ?? undefined;
        fileEntered.resolve();
        return fileGate.promise;
      }
    );

    const item: MiniAppGalleryItem = {
      fileName: "abort-race-401.png",
      mimeType: "image/png",
      sizeBytes: 256,
      updatedAt: "2026-01-01 00:00:00",
    };

    function Probe(): ReactElement {
      useGalleryImageUrls({
        items: [item],
        displayPreviewItem: null,
        deletingFileName: null,
        batchEpoch: 1,
        onMarkThumbLoaded: (): void => {},
        onMarkPreviewLoaded: (): void => {},
      });
      return createElement("div", null, "probe");
    }

    const environment: MiniDomEnvironment = installMiniDom();
    const container: MiniDomNode = environment.document.createElement("div");
    const root: Root = createRoot(container as unknown as Element);
    let unmounted: boolean = false;
    try {
      await act(async (): Promise<void> => {
        root.render(createElement(Probe));
      });
      await fileEntered.promise;
      expect(fileSignal?.aborted).toBeFalse();

      fileGate.resolve(jsonRes({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401));
      await act(async (): Promise<void> => {
        root.unmount();
      });
      unmounted = true;
      expect(fileSignal?.aborted).toBeTrue();

      await flushUntil((): boolean => useMiniAppStore.getState().gateState === "password");
      expect(useMiniAppStore.getState().gateState).toBe("password");
      expect(readMiniAppSessionToken()).toBe("");
    } finally {
      if (!unmounted) {
        await act(async (): Promise<void> => {
          root.unmount();
        });
      }
      environment.restore();
    }
  });

  test("nativePicker.ts pollSession 在中止竞态下仍于 signal.aborted 早退前触发 notifyMiniAppIfAuthError", async () => {
    jest.useFakeTimers();
    seedActiveSession(STALE_TOKEN);

    const pickerController: MiniAppNativePickerController = createMiniAppNativePickerController();
    let observedSignal: AbortSignal | undefined;
    let pollAttempted: boolean = false;
    let cancelTriggeredOnCauseRead: boolean = false;

    globalThis.fetch = (async (
      _input: Parameters<typeof fetch>[0],
      init?: RequestInit
    ): Promise<Response> => {
      pollAttempted = true;
      observedSignal = init?.signal ?? undefined;
      // 模拟 waitForMiniAppPickerResult 已检查完 isAborted(signal)===false 后、
      // 在鉴权异常抛回 pollSession catch 前一刻触发 pickerController.cancel() 的竞态窗口。
      const authError: Error = new Error("[PASSWORD_REQUIRED] SESSION_EXPIRED");
      Object.defineProperty(authError, "cause", {
        configurable: true,
        enumerable: false,
        get: (): Readonly<{ code: string; error: string }> => {
          if (!cancelTriggeredOnCauseRead) {
            cancelTriggeredOnCauseRead = true;
            pickerController.cancel();
          }
          return { code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" };
        },
      });
      throw authError;
    }) as unknown as typeof fetch;

    let capturedCb: ((accepted: boolean) => void) | undefined;
    pickerController.launch({
      webApp: {
        requestChat: (_buttonId: string, cb?: (accepted: boolean) => void): void => {
          capturedCb = cb;
        },
      },
      preparedButtonId: "btn-abort-race",
      requestId: 777,
      onResult: (): void => {},
    });
    expect(capturedCb).toBeDefined();
    capturedCb!(true);

    await flushFakeTimersUntil(
      (): boolean => pollAttempted && useMiniAppStore.getState().gateState === "password",
      MINI_APP_PICKER_POLL_INTERVAL_MS
    );
    expect(cancelTriggeredOnCauseRead).toBeTrue();
    expect(observedSignal?.aborted).toBeTrue();
    expect(useMiniAppStore.getState().gateState).toBe("password");
    expect(readMiniAppSessionToken()).toBe("");
  });
});
