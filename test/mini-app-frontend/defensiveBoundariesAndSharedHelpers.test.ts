/**
 * Mini App 前端防御性边界、无障碍交互与共享抽象回归测试：
 * - `identitiesMutations` 的 `removeWhitelist` / `removeBlocklist` 拦截 `{ ok: false }` 响应；
 * - `useGalleryImageUrls` 控制器释放清空状态快照及 Effect 2 超限非可见条目淘汰；
 * - `galleryImageCache` 覆盖已追踪键不误增 `CacheStorage` 条目计数；
 * - `signingKey` 缓存归一化 Promise，并发调用方在异步失败与同步抛错下均收到归一化错误；
 * - `MessagesView` `title` 属性 Bidi 控制符清洗、`asPayloadRecord` 拒数组、`miniAppFetchJson` 兼容 `Headers`/元组请求头合并；
 * - `ChatsPage` + `chatMutationActions` 前后台轮询守卫与同代重入防重叠；
 * - `IdentitySearchAndAddCard` / `StatusOverviewCard` / `Toast` / `ConfirmModal` / `ChatTargetsModal` 无障碍与 `Escape` 键行为；
 * - `customScrollbar`、`SvgIconShell` 与按领域静态拆分的同步 `i18n` 契约。
 */

import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { act, createElement, Fragment, StrictMode } from "react";
import type React from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { miniAppFetchJson } from "../../packages/mini-app-frontend/api/request";
import { ChatTargetsModal } from "../../packages/mini-app-frontend/components/ChatTargetsModal";
import { ConfirmModal } from "../../packages/mini-app-frontend/components/ConfirmModal";
import { IdentitySearchAndAddCard } from "../../packages/mini-app-frontend/components/IdentitySearchAndAddCard";
import { MessagesView } from "../../packages/mini-app-frontend/components/MessagesView";
import { StatusOverviewCard } from "../../packages/mini-app-frontend/components/StatusOverviewCard";
import { Toast } from "../../packages/mini-app-frontend/components/Toast";
import {
  MINI_APP_BATCH_KICK_MAX_HOURS,
  MINI_APP_BATCH_KICK_POLL_INTERVAL_MS,
} from "../../packages/mini-app-frontend/consts/miniApp/chats";
import {
  MINI_APP_GALLERY_BLOB_CACHE_MAX,
  MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES,
} from "../../packages/mini-app-frontend/consts/miniApp/gallery";
import {
  MINI_APP_INVALID_HANDSHAKE_CODE,
  MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE,
} from "../../packages/mini-app-frontend/consts/miniAppCrypto";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import {
  computeAxisScrollbarThumbMetrics,
  computeScrollbarPointerScrollOffset,
  engageScrollbarDragCapture,
  readAxisRectSpan,
  releaseScrollbarDragCapture,
  resolveScrollbarDragGrab,
} from "../../packages/mini-app-frontend/libs/customScrollbar";
import {
  clearMiniAppGalleryImageCacheForTest,
  waitForMiniAppGalleryCacheTrimForTest,
  writeCachedMiniAppGalleryImage,
} from "../../packages/mini-app-frontend/libs/galleryImageCache";
import { asPayloadRecord } from "../../packages/mini-app-frontend/libs/record";
import {
  getMiniAppServerSigningPublicKey,
  setMiniAppServerSigningPublicKeyForTest,
} from "../../packages/mini-app-frontend/libs/signingKey";
import { useGalleryImageUrls } from "../../packages/mini-app-frontend/libs/useGalleryImageUrls";
import { ChatsPage } from "../../packages/mini-app-frontend/pages/ChatsPage";
import {
  ChevronDownSvgIcon,
  GlobeSvgIcon,
  MenuSvgIcon,
  PlusSvgIcon,
  SearchSvgIcon,
  StatusSvgIcon,
  UserSvgIcon,
} from "../../packages/mini-app-frontend/resource";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createChatsStore } from "../../packages/mini-app-frontend/store/chats";
import { createIdentitiesStore } from "../../packages/mini-app-frontend/store/identities";
import type {
  MiniAppChatDetail,
  MiniAppGalleryCacheBucket,
  MiniAppGalleryCacheStorage,
  MiniAppGalleryItem,
  MiniAppStatusView,
} from "../../packages/mini-app-frontend/types/miniApp";
import {
  findElements,
  getReactPropHandler,
  installMiniDom,
} from "../helpers/miniAppDom";
import type { MiniDomEnvironment, MiniDomNode } from "../helpers/miniAppDom";
import {
  seedTestMiniAppSession,
  TEST_RUNTIME_SIGNING_KEY_PAIR,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import {
  flushActFakeTimersUntil,
  flushActUntil,
  flushUntil,
} from "./helpers/fakeTimerFlush";

const originalFetch: typeof fetch = globalThis.fetch;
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

function sampleChatDetail(overrides: Partial<MiniAppChatDetail> = {}): Readonly<MiniAppChatDetail> {
  return {
    chatId: -1001,
    title: "测试受管群",
    isLockdownActive: false,
    quietRemainingMs: 0,
    lockdownRemainingMs: 0,
    activeSessions: { gag: 0, wed: false, verify: 0, qaSet: false },
    hotMessageCount: 3,
    hotMessageMax: 256,
    qaPairCount: 1,
    deleteMessageTargetCount: 0,
    translateTargetCount: 0,
    joinedCountsByHour: Array.from(
      { length: MINI_APP_BATCH_KICK_MAX_HOURS },
      (): number => 0
    ),
    batchKickRunning: false,
    lastBatchKickCompletion: null,
    features: {
      init: true,
      aiChat: true,
      translation: true,
      adDetect: false,
      floodControl: false,
      antiRaid: false,
      proxySend: false,
    },
    botPermissions: {
      canDeleteMessages: true,
      canRestrictMembers: true,
      canChangeInfo: false,
      grantedLabels: ["删除消息"],
    },
    ...overrides,
  };
}

function sampleStatus(overrides: Partial<MiniAppStatusView> = {}): Readonly<MiniAppStatusView> {
  return {
    generatedAt: 1_700_000_000_000,
    uptimeMs: 65_000,
    cpuAveragePercent: 25,
    memoryCurrentRssBytes: 64 * 1_024 * 1_024,
    memoryPeakRssBytes: 96 * 1_024 * 1_024,
    memoryHeapUsedBytes: 24 * 1_024 * 1_024,
    memoryOtherBytes: 32 * 1_024 * 1_024,
    memoryTotalBytes: 512 * 1_024 * 1_024,
    managedChatCount: 2,
    whitelistCount: 3,
    blocklistCount: 1,
    activeSessions: { gag: 0, wed: 0, verify: 0, qaSet: 0, total: 0 },
    telegramOutbound: {
      inFlight: 0,
      retryWaiting: 0,
      retryQueueMax: 64,
    },
    capabilities: [],
    ...overrides,
  };
}

async function withMountedDom(
  run: (ctx: {
    readonly env: MiniDomEnvironment;
    readonly container: MiniDomNode;
    readonly root: Root;
  }) => Promise<void> | void
): Promise<void> {
  const env: MiniDomEnvironment = installMiniDom();
  const container: MiniDomNode = env.document.createElement("div");
  const root: Root = createRoot(container as unknown as Element);
  try {
    await run({ env, container, root });
  } finally {
    await act(async (): Promise<void> => {
      root.unmount();
    });
    env.restore();
  }
}

afterEach(async (): Promise<void> => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  setMiniAppServerSigningPublicKeyForTest(null);
  Reflect.deleteProperty(globalThis, "Telegram");
  clearMiniAppSessionToken();
  resetMiniAppStoreForTest();
  await clearMiniAppGalleryImageCacheForTest();
  if (savedCachesDescriptor !== undefined) {
    Object.defineProperty(globalThis, "caches", savedCachesDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "caches");
  }
});

describe("Mini App 前端防御性边界", () => {
  test("asPayloadRecord 拒绝数组并保留普通对象", () => {
    expect(asPayloadRecord([1, 2, 3])).toEqual({});
    expect(asPayloadRecord(null)).toEqual({});
    expect(asPayloadRecord("text")).toEqual({});
    expect(asPayloadRecord({ ok: true, id: 7 })).toEqual({ ok: true, id: 7 });
  });

  test("miniAppFetchJson 兼容 Headers 实例、元组数组与大小写不敏感请求头覆盖", async () => {
    const token: string = "a".repeat(64);
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "signed-init" },
    };
    seedTestMiniAppSession(token, Date.now() + 600_000);
    const capturedHeaders: Record<string, string>[] = [];
    globalThis.fetch = wrapEncryptedTestFetch(
      (_url: URL, _decryptedInit: RequestInit | undefined, rawInit: RequestInit | undefined): Response => {
        capturedHeaders.push({ ...(rawInit?.headers as Record<string, string>) });
        return Response.json({ ok: true });
      }
    );

    const headerObj: Headers = new Headers({
      "X-Trace-Id": "trace-from-headers",
      "Content-Type": "application/json; charset=utf-8",
    });
    await miniAppFetchJson<{ readonly ok: boolean }>("./api/test-headers", {
      method: "POST",
      body: JSON.stringify({ hello: 1 }),
      headers: headerObj,
    });
    await miniAppFetchJson<{ readonly ok: boolean }>("./api/test-tuples", {
      method: "GET",
      headers: [["X-Tuple-Header", "tuple-val"]],
    });

    expect(capturedHeaders).toHaveLength(2);
    expect(capturedHeaders[0]?.["x-trace-id"]).toBe("trace-from-headers");
    expect(capturedHeaders[0]?.["Content-Type"]).toBe("application/json; charset=utf-8");
    expect(capturedHeaders[0]?.["content-type"]).toBeUndefined();
    expect(capturedHeaders[1]?.["x-tuple-header"]).toBe("tuple-val");
  });

  test("identitiesMutations 的 removeWhitelist 与 removeBlocklist 在 !result.ok 时报错退出且不关闭抽屉或不重载列表", async () => {
    const token: string = "b".repeat(64);
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "signed-init" },
    };
    seedTestMiniAppSession(token, Date.now() + 600_000);
    useMiniAppStore.setState({ gateState: "unlocked", sessionExpiresAt: Date.now() + 600_000 });

    let listFetchCount: number = 0;
    globalThis.fetch = wrapEncryptedTestFetch((url: URL): Response => {
      if (url.pathname === "/api/identities/whitelist") {
        return Response.json({
          ok: false,
          changed: false,
          message: "WHITELIST_PERSIST_FAILED",
        });
      }
      if (url.pathname === "/api/identities/blocklist") {
        return Response.json({
          ok: false,
          changed: false,
          message: "IDENTITY_STORAGE_UNAVAILABLE",
        });
      }
      listFetchCount += 1;
      return Response.json({ items: [], total: 0, page: 1, totalPages: 1, pageSize: 10 });
    });

    const store = createIdentitiesStore();
    store.setState({
      subTab: "whitelist",
      selectedEntryId: 42,
      whitelistPage: {
        items: [],
        total: 1,
        whitelistTotal: 1,
        blocklistTotal: 0,
        page: 1,
        totalPages: 1,
        pageSize: 10,
        nextAfterId: null,
      },
    });

    const removingWhite: Promise<void> = store.getState().removeWhitelist({
      id: 42,
      displayName: "Alice",
      isChannel: false,
      permissions: {} as never,
    });
    useMiniAppStore.getState().resolveConfirm(true);
    await removingWhite;
    expect(store.getState().selectedEntryId).toBe(42);
    expect(listFetchCount).toBe(0);
    expect(useMiniAppStore.getState().toastTone).toBe("danger");

    const removingBlock: Promise<void> = store.getState().removeBlocklist({
      id: 99,
      displayName: "Spammer",
      isChannel: false,
      blockedAt: "2026-01-01 00:00:00",
    });
    useMiniAppStore.getState().resolveConfirm(true);
    await removingBlock;
    expect(listFetchCount).toBe(0);
    expect(useMiniAppStore.getState().toastTone).toBe("danger");
  });

  test("signingKey 缓存归一化 Promise，并发失败均收到归一化错误且同步抛错不污染缓存", async () => {
    setMiniAppServerSigningPublicKeyForTest(TEST_RUNTIME_SIGNING_KEY_PAIR.publicKeyBase64);
    const deferred: PromiseWithResolvers<CryptoKey> = Promise.withResolvers<CryptoKey>();
    const importSpy = spyOn(globalThis.crypto.subtle, "importKey");
    try {
      importSpy.mockImplementationOnce((): Promise<CryptoKey> => deferred.promise);
      const p1: Promise<CryptoKey> = getMiniAppServerSigningPublicKey();
      const p2: Promise<CryptoKey> = getMiniAppServerSigningPublicKey();
      expect(importSpy).toHaveBeenCalledTimes(1);

      const domErr: DOMException = new DOMException("unsupported curve", "NotSupportedError");
      deferred.reject(domErr);

      const [r1, r2]: PromiseSettledResult<CryptoKey>[] = await Promise.allSettled([p1, p2]);
      expect(r1?.status).toBe("rejected");
      expect(r2?.status).toBe("rejected");
      expect((r1 as PromiseRejectedResult).reason).toBeInstanceOf(Error);
      expect(((r1 as PromiseRejectedResult).reason as Error).message).toBe(
        MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE
      );
      expect((r2 as PromiseRejectedResult).reason).toBeInstanceOf(Error);
      expect(((r2 as PromiseRejectedResult).reason as Error).message).toBe(
        MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE
      );

      // 同步抛错也归一化且不缓存失败 Promise，下一次调用可正常恢复。
      importSpy.mockImplementationOnce((): Promise<CryptoKey> => {
        throw new Error("sync boom");
      });
      await expect(getMiniAppServerSigningPublicKey()).rejects.toThrow(
        MINI_APP_INVALID_HANDSHAKE_CODE
      );
      importSpy.mockRestore();
      const validKey: CryptoKey = await getMiniAppServerSigningPublicKey();
      expect(validKey.type).toBe("public");
    } finally {
      importSpy.mockRestore();
    }
  });

  test("galleryImageCache 覆盖已追踪键不递增 CacheStorage 条目计数，新增键立即触发收口", async () => {
    const entries = new Map<
      string,
      { readonly bytes: ArrayBuffer; readonly headers: [string, string][] }
    >();
    let keysCallCount: number = 0;
    const bucket: MiniAppGalleryCacheBucket = {
      match: async (req: string): Promise<Response | undefined> => {
        const hit = entries.get(req);
        if (hit === undefined) return undefined;
        return new Response(hit.bytes, { status: 200, headers: [...hit.headers] });
      },
      put: async (req: string, response: Response): Promise<void> => {
        const bytes: ArrayBuffer = await response.arrayBuffer();
        entries.set(req, { bytes, headers: Array.from(response.headers.entries()) });
      },
      delete: async (req: string): Promise<boolean> => entries.delete(req),
      keys: async (): Promise<readonly Request[]> => {
        keysCallCount += 1;
        return Array.from(entries.keys(), (url: string): Request => new Request(url));
      },
    };
    setGlobalCaches({
      open: async (): Promise<MiniAppGalleryCacheBucket> => bucket,
      delete: async (): Promise<boolean> => {
        entries.clear();
        return true;
      },
    });

    const tinyBlob: Blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const nowMs: number = Date.now();
    for (let i: number = 0; i < MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES; i += 1) {
      await writeCachedMiniAppGalleryImage({
        fileName: `img-${i}.png`,
        blob: tinyBlob,
        etag: `"e-${i}"`,
        nowMs,
      });
    }
    expect(keysCallCount).toBe(0);

    // 连续覆盖已存在键 20 次不得误增条目计数触发 keys() 清扫。
    for (let round: number = 0; round < 20; round += 1) {
      await writeCachedMiniAppGalleryImage({
        fileName: "img-0.png",
        blob: tinyBlob,
        etag: `"e-0-v${round}"`,
        nowMs,
      });
    }
    await waitForMiniAppGalleryCacheTrimForTest();
    expect(keysCallCount).toBe(0);

    // 写入一条真正的新增键立即越过上限并触发单飞收口。
    await writeCachedMiniAppGalleryImage({
      fileName: "brand-new.png",
      blob: tinyBlob,
      etag: '"new"',
      nowMs,
    });
    await waitForMiniAppGalleryCacheTrimForTest();
    expect(keysCallCount).toBe(1);
    expect(entries.size).toBe(MINI_APP_GALLERY_CACHE_STORAGE_MAX_ENTRIES);
  });

  test("useGalleryImageUrls 在 StrictMode 清理重建清空旧 URL 快照，且 Effect 2 收缩可见集时淘汰超限非可见条目", async () => {
    const revokeSpy = spyOn(URL, "revokeObjectURL");
    try {
      (globalThis as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: "signed-init" },
      };
      seedTestMiniAppSession("c".repeat(64), Date.now() + 600_000);
      useMiniAppStore.setState({ gateState: "unlocked", sessionExpiresAt: Date.now() + 600_000 });
      globalThis.fetch = wrapEncryptedTestFetch((): Response =>
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        })
      );

      const makeItem = (idx: number): MiniAppGalleryItem => ({
        fileName: `item-${idx}.png`,
        mimeType: "image/png",
        sizeBytes: 128,
        updatedAt: "2026-01-01 00:00:00",
      });
      const overCapCount: number = MINI_APP_GALLERY_BLOB_CACHE_MAX + 3;
      const allItems: MiniAppGalleryItem[] = Array.from(
        { length: overCapCount },
        (_: unknown, idx: number): MiniAppGalleryItem => makeItem(idx)
      );

      let latestUrls: Readonly<Record<string, string>> = {};
      const noop = (): void => undefined;
      const Probe = (props: {
        readonly items: readonly Readonly<MiniAppGalleryItem>[] | null;
      }): React.JSX.Element => {
        latestUrls = useGalleryImageUrls({
          items: props.items,
          displayPreviewItem: null,
          batchEpoch: 1,
          deletingFileName: null,
          onMarkThumbLoaded: noop,
          onMarkPreviewLoaded: noop,
        });
        return createElement("div", null, String(Object.keys(latestUrls).length));
      };

      await withMountedDom(async ({ root }): Promise<void> => {
        // 1. StrictMode 双挂载：清理期间清空快照后重拉，最终快照仅含有效新 URL 且无泄漏。
        await act(async (): Promise<void> => {
          root.render(
            createElement(
              StrictMode,
              null,
              createElement(Probe, { items: [allItems[0]!] })
            )
          );
        });
        await flushActUntil((): boolean => latestUrls["item-0.png"] !== undefined);
        const firstUrl: string = latestUrls["item-0.png"]!;
        expect(revokeSpy.mock.calls.some((call): boolean => call[0] === firstUrl)).toBeFalse();

        // 2. 一次性加载超过 MINI_APP_GALLERY_BLOB_CACHE_MAX 的全部可见项（全部可见暂不淘汰），
        // 随后将可见集缩小为单张已缓存项（不发起新拉取）：Effect 2 必须立即淘汰 3 条超限非可见项并同步快照。
        await act(async (): Promise<void> => {
          root.render(createElement(Probe, { items: allItems }));
        });
        await flushActUntil((): boolean => Object.keys(latestUrls).length === overCapCount);
        const revokesBeforeShrink: number = revokeSpy.mock.calls.length;

        await act(async (): Promise<void> => {
          root.render(createElement(Probe, { items: [allItems[overCapCount - 1]!] }));
        });
        expect(Object.keys(latestUrls).length).toBe(MINI_APP_GALLERY_BLOB_CACHE_MAX);
        expect(revokeSpy.mock.calls.length - revokesBeforeShrink).toBe(3);
      });
    } finally {
      revokeSpy.mockRestore();
    }
  });

  test("ChatsPage 轮询遵循 isMiniAppForeground 守卫，且 pollRunningBatchKick 防同代并发重叠", async () => {
    const token: string = "d".repeat(64);
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "signed-init", isActive: false },
    };
    seedTestMiniAppSession(token, Date.now() + 600_000);
    useMiniAppStore.setState({ gateState: "unlocked", sessionExpiresAt: Date.now() + 600_000 });

    const deferredPoll: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
    let detailFetchCount: number = 0;
    globalThis.fetch = wrapEncryptedTestFetch((url: URL): Response | Promise<Response> => {
      if (url.pathname === "/api/chats") {
        return Response.json({ chats: [] });
      }
      if (url.pathname === "/api/chats/detail") {
        detailFetchCount += 1;
        return deferredPoll.promise;
      }
      return Response.json({ ok: true });
    });

    // 1. 直接验证 store.pollRunningBatchKick 防重入重叠。
    const chatsStore = createChatsStore();
    chatsStore.setState({
      selectedChatId: -1001,
      chatDetail: sampleChatDetail({ batchKickRunning: true }),
    });
    const poll1: Promise<void> = chatsStore.getState().pollRunningBatchKick();
    const poll2: Promise<void> = chatsStore.getState().pollRunningBatchKick();
    await flushUntil((): boolean => detailFetchCount === 1);
    expect(detailFetchCount).toBe(1);
    deferredPoll.resolve(
      Response.json({ detail: sampleChatDetail({ batchKickRunning: false }) })
    );
    await Promise.allSettled([poll1, poll2]);
    expect(detailFetchCount).toBe(1);

    // 2. 验证 ChatsPage 在后台（isActive: false）时 setInterval 不发起轮询，恢复前台后正常发起。
    let foregroundDetailCalls: number = 0;
    globalThis.fetch = wrapEncryptedTestFetch((url: URL): Response => {
      if (url.pathname === "/api/chats") {
        return Response.json({ chats: [] });
      }
      if (url.pathname === "/api/chats/detail") {
        foregroundDetailCalls += 1;
        return Response.json({ detail: sampleChatDetail({ batchKickRunning: true }) });
      }
      return Response.json({ ok: true });
    });

    const pageStore = createChatsStore();
    pageStore.setState({
      selectedChatId: -1001,
      chatDetail: sampleChatDetail({ batchKickRunning: true }),
    });

    jest.useFakeTimers();
    await withMountedDom(async ({ root }): Promise<void> => {
      await act(async (): Promise<void> => {
        root.render(createElement(ChatsPage, { storeFactory: () => pageStore }));
      });
      await act(async (): Promise<void> => {
        jest.advanceTimersByTime(MINI_APP_BATCH_KICK_POLL_INTERVAL_MS * 2);
      });
      expect(foregroundDetailCalls).toBe(0);

      (globalThis as { Telegram?: unknown }).Telegram = {
        WebApp: { initData: "signed-init", isActive: true },
      };
      await act(async (): Promise<void> => {
        jest.advanceTimersByTime(MINI_APP_BATCH_KICK_POLL_INTERVAL_MS);
      });
      await flushActFakeTimersUntil((): boolean => foregroundDetailCalls >= 1);
      expect(foregroundDetailCalls).toBeGreaterThanOrEqual(1);
    });
  });
});

describe("Mini App 前端 UI/a11y、Escape 键与共享抽象", () => {
  test("MessagesView 对 title 属性执行 Bidi 清洗", async () => {
    const token: string = "e".repeat(64);
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "signed-init" },
    };
    seedTestMiniAppSession(token, Date.now() + 600_000);
    useMiniAppStore.setState({ gateState: "unlocked", sessionExpiresAt: Date.now() + 600_000 });
    const bidi: string = "\u202e";
    globalThis.fetch = wrapEncryptedTestFetch((): Response =>
      Response.json({
        chatId: -1001,
        title: `群名${bidi}标题`,
        total: 1,
        maxCapacity: 256,
        page: 1,
        pageSize: 10,
        totalPages: 1,
        items: [
          {
            index: 0,
            messageId: 101,
            userId: 55,
            name: `作${bidi}者`,
            username: `han${bidi}dle`,
            at: "10:00:00",
            text: "hello",
            forwardedFrom: `转${bidi}发`,
          },
        ],
      })
    );

    await withMountedDom(async ({ container, root }): Promise<void> => {
      await act(async (): Promise<void> => {
        root.render(createElement(MessagesView, { chatId: -1001, onBack: (): void => undefined }));
      });
      await flushActUntil(
        (): boolean =>
          findElements(container, (el: MiniDomNode): boolean => el.getAttribute("title") === "转发").length === 1
      );
      const titled: MiniDomNode[] = findElements(
        container,
        (el: MiniDomNode): boolean => el.getAttribute("title") !== null
      );
      const titles: string[] = titled.map((el: MiniDomNode): string => el.getAttribute("title") ?? "");
      expect(titles.some((val: string): boolean => val.includes(bidi))).toBeFalse();
      expect(titles).toContain("群名标题");
      expect(titles).toContain("作者 @handle (55)");
      expect(titles).toContain("转发");
    });
  });

  test("IdentitySearchAndAddCard 具备 aria-label、Enter 提交与 addMenuOpen && idFormOpen 复合 tabIndex", async () => {
    const token: string = "f".repeat(64);
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "signed-init" },
    };
    seedTestMiniAppSession(token, Date.now() + 600_000);
    useMiniAppStore.setState({ gateState: "unlocked", sessionExpiresAt: Date.now() + 600_000 });

    let addedId: number | null = null;
    globalThis.fetch = wrapEncryptedTestFetch((url: URL, decryptedInit?: RequestInit): Response => {
      if (url.pathname === "/api/identities/whitelist" && decryptedInit?.method === "POST") {
        const body = JSON.parse(String(decryptedInit.body ?? "{}")) as { readonly id?: number };
        addedId = body.id ?? null;
        return Response.json({ ok: true, changed: true, message: "WHITELIST_ADDED", id: addedId });
      }
      return Response.json({ items: [], total: 0, page: 1, totalPages: 1, pageSize: 10 });
    });

    const store = createIdentitiesStore();
    // addMenuOpen === false 但 idFormOpen === true 时所有内部控件 tabIndex 必须为 -1。
    store.setState({ addMenuOpen: false, idFormOpen: true, idInput: "12345" });
    await withMountedDom(async ({ container, root }): Promise<void> => {
      await act(async (): Promise<void> => {
        root.render(createElement(IdentitySearchAndAddCard, { store }));
      });
      const idInputsClosed: MiniDomNode[] = findElements(
        container,
        (el: MiniDomNode): boolean =>
          el.tagName === "INPUT" &&
          el.getAttribute("aria-label") === getMiniAppTranslations("zh").identities.addModes.id
      );
      expect(idInputsClosed).toHaveLength(1);
      expect(idInputsClosed[0]?.getAttribute("tabindex")).toBe("-1");

      // 两者皆为 true 时 tabIndex 为 0，且按下 Enter 键触发 addById 提交。
      await act(async (): Promise<void> => {
        store.setState({ addMenuOpen: true, idFormOpen: true, idInput: "12345" });
      });
      const idInputOpen: MiniDomNode = findElements(
        container,
        (el: MiniDomNode): boolean =>
          el.tagName === "INPUT" &&
          el.getAttribute("aria-label") === getMiniAppTranslations("zh").identities.addModes.id
      )[0]!;
      expect(idInputOpen.getAttribute("tabindex")).toBe("0");

      let prevented: boolean = false;
      const onKeyDown = getReactPropHandler(idInputOpen, "onKeyDown");
      expect(onKeyDown).toBeDefined();
      await act(async (): Promise<void> => {
        onKeyDown?.({
          key: "Enter",
          preventDefault: (): void => {
            prevented = true;
          },
        });
      });
      await flushActUntil(
        (): boolean => addedId === 12345 && !store.getState().busyAction
      );
      expect(prevented).toBeTrue();
      expect(addedId).toBe(12345);
    });
  });

  test("StatusOverviewCard 对异常 CPU 百分比使用钳位值显示，Toast 使用多语言关闭标签", () => {
    const zh = getMiniAppTranslations("zh");
    const htmlOver: string = renderToStaticMarkup(
      createElement(StatusOverviewCard, {
        status: sampleStatus({ cpuAveragePercent: 145.67 }),
        t: zh,
      })
    );
    expect(htmlOver).toContain("100.00%");
    expect(htmlOver).not.toContain("145.67%");

    const htmlNan: string = renderToStaticMarkup(
      createElement(StatusOverviewCard, {
        status: sampleStatus({ cpuAveragePercent: Number.NaN }),
        t: zh,
      })
    );
    expect(htmlNan).toContain("0.00%");
    expect(htmlNan).not.toContain("NaN%");

    for (const lang of ["zh", "ja", "en"] as const) {
      useMiniAppStore.setState({
        language: lang,
        toastText: "hello",
        toastTone: "info",
        toastSeq: 1,
      });
      const toastHtml: string = renderToStaticMarkup(createElement(Toast));
      expect(toastHtml).toContain(`aria-label="${getMiniAppTranslations(lang).toastCloseAria}"`);
      expect(toastHtml).not.toContain('aria-label="Close"');
    }
  });

  test("ConfirmModal 与 ChatTargetsModal 均支持 Escape 键且叠加打开时优先关闭顶层确认弹窗", async () => {
    const chatsStore = createChatsStore();
    chatsStore.setState({
      selectedChatId: -1001,
      chatDetail: sampleChatDetail(),
      activeTargetsModal: "translate",
      translateLangMenuOpen: true,
    });

    await withMountedDom(async ({ env, root }): Promise<void> => {
      await act(async (): Promise<void> => {
        root.render(
          createElement(
            Fragment,
            null,
            createElement(ChatTargetsModal, { store: chatsStore }),
            createElement(ConfirmModal)
          )
        );
      });

      const dispatchEscape = async (): Promise<void> => {
        let defaultPrevented: boolean = false;
        const event = {
          key: "Escape",
          get defaultPrevented(): boolean {
            return defaultPrevented;
          },
          preventDefault: (): void => {
            defaultPrevented = true;
          },
        };
        await act(async (): Promise<void> => {
          env.document.dispatchListeners("keydown", event);
        });
      };

      // 1. 叠加打开 ConfirmModal 时，按下 Escape 只取消确认弹窗，不关闭底下的 ChatTargetsModal。
      let confirmPromise: Promise<boolean> = Promise.resolve(true);
      await act(async (): Promise<void> => {
        confirmPromise = useMiniAppStore.getState().requestConfirm("confirm?");
      });
      await dispatchEscape();
      expect(await confirmPromise).toBeFalse();
      expect(useMiniAppStore.getState().confirmModal).toBeNull();
      expect(chatsStore.getState().activeTargetsModal).toBe("translate");
      expect(chatsStore.getState().translateLangMenuOpen).toBeTrue();

      // 2. mutatingTargets 为 true 时忽略 Escape。
      await act(async (): Promise<void> => {
        chatsStore.setState({ mutatingTargets: true });
      });
      await dispatchEscape();
      expect(chatsStore.getState().activeTargetsModal).toBe("translate");
      expect(chatsStore.getState().translateLangMenuOpen).toBeTrue();

      // 3. 恢复可关闭态：首次 Escape 收起翻译语言下拉，二次 Escape 关闭目标弹窗。
      await act(async (): Promise<void> => {
        chatsStore.setState({ mutatingTargets: false });
      });
      await dispatchEscape();
      expect(chatsStore.getState().translateLangMenuOpen).toBeFalse();
      expect(chatsStore.getState().activeTargetsModal).toBe("translate");

      await dispatchEscape();
      expect(chatsStore.getState().activeTargetsModal).toBeNull();
    });
  });

  test("customScrollbar 单轴数学与拖拽 helper、SvgIconShell 差异属性与 i18n 清理契约", () => {
    expect(readAxisRectSpan(undefined, "v")).toEqual({ start: 0, span: 0 });
    expect(readAxisRectSpan({ left: 10, top: 20, width: 100, height: 50 }, "h")).toEqual({
      start: 10,
      span: 100,
    });
    expect(
      computeAxisScrollbarThumbMetrics({
        scrollOffset: 50,
        scrollSize: 200,
        clientSize: 100,
        minThumbPercent: 18,
      })
    ).toEqual({ overflow: true, sizePercent: 50, offsetPercent: 25 });
    expect(
      computeAxisScrollbarThumbMetrics({
        scrollOffset: 0,
        scrollSize: 101,
        clientSize: 100,
        minThumbPercent: 18,
        overflowTolerancePx: 1,
      })
    ).toEqual({ overflow: false, sizePercent: 100, offsetPercent: 0 });

    expect(
      resolveScrollbarDragGrab({
        clientCoord: 35,
        thumbRect: { top: 20, height: 40 },
        axis: "v",
      })
    ).toEqual({ grabOffsetPx: 15, clickedThumbDirectly: true });
    expect(
      resolveScrollbarDragGrab({
        clientCoord: 90,
        thumbRect: { top: 20, height: 40 },
        axis: "v",
      })
    ).toEqual({ grabOffsetPx: 20, clickedThumbDirectly: false });

    const offset: number | null = computeScrollbarPointerScrollOffset({
      axis: "v",
      clientCoord: 70,
      grabOffsetPx: 20,
      track: { getBoundingClientRect: () => ({ top: 0, height: 100 }) },
      thumb: { getBoundingClientRect: () => ({ top: 0, height: 50 }) },
      scrollOffset: 0,
      scrollSize: 300,
      clientSize: 100,
      minThumbPercent: 18,
    });
    expect(offset).toBe(200);

    const captured: number[] = [];
    const released: number[] = [];
    const classes: Set<string> = new Set<string>();
    const mockTrack = {
      setPointerCapture: (id: number): void => {
        captured.push(id);
      },
      releasePointerCapture: (id: number): void => {
        released.push(id);
      },
    };
    const mockThumb = {
      classList: {
        add: (token: string): void => {
          classes.add(token);
        },
        remove: (token: string): void => {
          classes.delete(token);
        },
      },
    };
    engageScrollbarDragCapture(mockTrack, mockThumb, 7);
    expect(captured).toEqual([7]);
    expect(classes.has("dragging")).toBeTrue();
    releaseScrollbarDragCapture(mockTrack, mockThumb, 7);
    expect(released).toEqual([7]);
    expect(classes.has("dragging")).toBeFalse();

    // SvgIconShell 保留各图标原有默认尺寸与描边粗细。
    expect(renderToStaticMarkup(createElement(PlusSvgIcon))).toContain('stroke-width="2.2"');
    expect(renderToStaticMarkup(createElement(ChevronDownSvgIcon))).toContain('width="14"');
    expect(renderToStaticMarkup(createElement(SearchSvgIcon))).toContain('stroke-width="2"');
    expect(renderToStaticMarkup(createElement(MenuSvgIcon))).toContain('width="22"');
    expect(renderToStaticMarkup(createElement(StatusSvgIcon))).toContain('width="18"');
    expect(renderToStaticMarkup(createElement(GlobeSvgIcon))).toContain('width="20"');
    expect(renderToStaticMarkup(createElement(UserSvgIcon))).toContain('width="16"');

    // 三语字典已移除陈旧 randomHImage 键（未知键回退到原始 capability.label）。
    for (const lang of ["zh", "ja", "en"] as const) {
      const dict = getMiniAppTranslations(lang);
      expect(
        dict.status.capabilityLabel({
          key: "randomHImage",
          label: "Fallback Label",
          ready: true,
          detail: "",
          items: [],
        })
      ).toBe("Fallback Label");
    }
  });
});
