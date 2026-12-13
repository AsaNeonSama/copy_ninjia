/**
 * Mini App `ConfigsPage` 细粒度订阅渲染隔离（`useComponentStoreApi` + `useShallow` + `React.memo`）
 * 与 `MessagesView` 首字符头像提取（BMP、星芒代理对、孤立代理与纯空白）回归测试。
 */

import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { MessagesView } from "../../packages/mini-app-frontend/components/MessagesView";
import { VERBATIM_CONTEXT_MAX } from "../../packages/mini-app-frontend/consts/memory";
import {
  MINI_APP_MESSAGES_DEFAULT_PAGE_SIZE,
  MINI_APP_MIN_LOADING_MS,
} from "../../packages/mini-app-frontend/consts/miniApp";
import {
  MINI_APP_DYNAMIC_CONFIG_FILES,
  MINI_APP_STATIC_CONFIG_FILES,
} from "../../packages/mini-app-frontend/consts/miniAppConfig";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import { ConfigsPage } from "../../packages/mini-app-frontend/pages/ConfigsPage";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createConfigsStore } from "../../packages/mini-app-frontend/store/configs";
import type { MiniAppConfigsStore } from "../../packages/mini-app-frontend/store/configs";
import type { MiniAppConfigFileItem } from "../../packages/mini-app-frontend/types/miniApp";
import type { MiniAppTranslations } from "../../packages/mini-app-frontend/types/miniAppI18n";
import {
  collectNodeText,
  findElements,
  hasClass,
  installMiniDom,
} from "../helpers/miniAppDom";
import type { MiniDomEnvironment, MiniDomNode } from "../helpers/miniAppDom";
import {
  jsonRes,
  seedTestMiniAppSession,
  TEST_SESSION_KEY,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import {
  drainImmediate,
  flushActFakeTimersUntil,
  flushFakeTimersUntil,
  yieldImmediate,
} from "./helpers/fakeTimerFlush";

type RouteHandler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

const routes: Map<string, RouteHandler> = new Map<string, RouteHandler>();
const originalFetch: typeof fetch = globalThis.fetch;
const zh: Readonly<MiniAppTranslations> = getMiniAppTranslations("zh");

beforeEach((): void => {
  routes.clear();
  (globalThis as { Telegram?: unknown }).Telegram = {
    WebApp: { initData: "signed-superadmin-initdata" },
  };
  seedTestMiniAppSession("a".repeat(64), Date.now() + 600_000, TEST_SESSION_KEY);
  globalThis.fetch = wrapEncryptedTestFetch(
    (url: URL, _decryptedInit: RequestInit | undefined, rawInit: RequestInit | undefined): Response | Promise<Response> => {
      const key: string = `${(rawInit?.method ?? "GET").toUpperCase()} ${url.pathname}`;
      const handler: RouteHandler | undefined = routes.get(key);
      if (handler === undefined) return jsonRes({ error: `Unhandled ${key}` }, 404);
      return handler(url, rawInit);
    }
  );
  resetMiniAppStoreForTest();
  useMiniAppStore.getState().setLanguage("zh");
});

afterEach((): void => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "Telegram");
  resetMiniAppStoreForTest();
  clearMiniAppSessionToken();
});

describe("ConfigsPage 细粒度订阅隔离与 MessagesView 头像首字符提取", () => {
  test("ConfigsPage 下拉菜单开合与错误横幅切换不触发 JsonCodeEditor 重渲染", async () => {
    routes.set("GET /api/configs", (): Response =>
      jsonRes({
        ok: true,
        dynamicFiles: MINI_APP_DYNAMIC_CONFIG_FILES.map(
          (fileName): Readonly<MiniAppConfigFileItem> => ({
            scope: "dynamic",
            fileName,
            exists: true,
          })
        ),
        staticFiles: MINI_APP_STATIC_CONFIG_FILES.map(
          (fileName): Readonly<MiniAppConfigFileItem> => ({
            scope: "static",
            fileName,
            exists: true,
          })
        ),
      })
    );
    routes.set("GET /api/configs/file", (): Response =>
      jsonRes({
        ok: true,
        scope: "dynamic",
        fileName: "ad_detect.json",
        exists: true,
        content: '{\n  "enabled": true,\n  "limit": 10\n}\n',
      })
    );

    const store: MiniAppConfigsStore = createConfigsStore();
    const originalLineStatsText: typeof zh.configs.lineStatsText = zh.configs.lineStatsText;
    let editorRenderCount: number = 0;
    let factoryCalls: number = 0;
    const lineStatsSpy = spyOn(zh.configs, "lineStatsText").mockImplementation(
      (lineCount: number, byteLength: number): string => {
        editorRenderCount += 1;
        return originalLineStatsText(lineCount, byteLength);
      }
    );

    jest.useFakeTimers();
    const environment: MiniDomEnvironment = installMiniDom();
    try {
      const container: MiniDomNode = environment.document.createElement("div");
      const root: Root = createRoot(container as unknown as Element);
      try {
        await act(async (): Promise<void> => {
          root.render(
            createElement(ConfigsPage, {
              storeFactory: (): MiniAppConfigsStore => {
                factoryCalls += 1;
                return store;
              },
            })
          );
        });
        await act(async (): Promise<void> => {
          await yieldImmediate();
        });
        await flushActFakeTimersUntil(
          (): boolean => !store.getState().loading,
          MINI_APP_MIN_LOADING_MS + 20
        );

        expect(factoryCalls).toBe(1);
        const rendersAfterLoad: number = editorRenderCount;
        expect(rendersAfterLoad).toBe(1);

        // 下拉菜单打开与关闭绝不触发 JsonCodeEditor 重渲染。
        act((): void => {
          store.getState().toggleFileMenu();
        });
        expect(store.getState().fileMenuOpen).toBeTrue();
        expect(editorRenderCount).toBe(rendersAfterLoad);

        act((): void => {
          store.getState().closeFileMenu();
        });
        expect(store.getState().fileMenuOpen).toBeFalse();
        expect(editorRenderCount).toBe(rendersAfterLoad);

        // 错误诊断横幅展开与关闭绝不触发 JsonCodeEditor 重渲染。
        act((): void => {
          store.setState({ errorBanner: "Schema validation failed" });
        });
        expect(collectNodeText(container)).toContain("Schema validation failed");
        expect(editorRenderCount).toBe(rendersAfterLoad);

        act((): void => {
          store.getState().dismissErrorBanner();
        });
        expect(store.getState().errorBanner).toBeNull();
        expect(editorRenderCount).toBe(rendersAfterLoad);

        // 修改草稿内容触发 JsonCodeEditor 更新，同时 storeFactory 始终保持单次调用。
        act((): void => {
          store.getState().setDraftContent('{\n  "enabled": false\n}\n');
        });
        expect(editorRenderCount).toBe(rendersAfterLoad + 1);
        expect(factoryCalls).toBe(1);
      } finally {
        await act(async (): Promise<void> => {
          root.unmount();
        });
      }
    } finally {
      lineStatsSpy.mockRestore();
      jest.useRealTimers();
      environment.restore();
    }
  });

  test("MessagesView 头像首字符提取对 BMP、星芒代理对、星芒小写字母、孤立代理与纯空白均保持严格一致", async () => {
    routes.set("GET /api/chats/messages", (): Response =>
      jsonRes({
        chatId: -1001,
        title: "AvatarTest",
        total: 5,
        maxCapacity: VERBATIM_CONTEXT_MAX,
        page: 1,
        pageSize: MINI_APP_MESSAGES_DEFAULT_PAGE_SIZE,
        totalPages: 1,
        items: [
          { index: 0, userId: 1, name: "  doro ", text: "bmp", at: "2026/01/01 12:00:00", messageId: 1 },
          { index: 1, userId: 2, name: "   \t\n ", text: "empty", at: "2026/01/01 12:00:01", messageId: 2 },
          { index: 2, userId: 3, name: "  😀emoji", text: "astral-emoji", at: "2026/01/01 12:00:02", messageId: 3 },
          { index: 3, userId: 4, name: "𐐷deseret", text: "astral-case", at: "2026/01/01 12:00:03", messageId: 4 },
          { index: 4, userId: 5, name: "\ud800lone", text: "lone-surrogate", at: "2026/01/01 12:00:04", messageId: 5 },
        ],
      })
    );

    jest.useFakeTimers();
    const environment: MiniDomEnvironment = installMiniDom();
    try {
      const container: MiniDomNode = environment.document.createElement("div");
      const root: Root = createRoot(container as unknown as Element);
      try {
        await act(async (): Promise<void> => {
          root.render(createElement(MessagesView, { chatId: -1001, onBack: (): void => undefined }));
        });
        await act(async (): Promise<void> => {
          await yieldImmediate();
          await flushFakeTimersUntil(
            (): boolean =>
              findElements(container, (node: MiniDomNode): boolean => hasClass(node, "msg-avatar")).length === 5,
            MINI_APP_MIN_LOADING_MS
          );
          await drainImmediate(4);
        });
        const avatars: string[] = findElements(
          container,
          (node: MiniDomNode): boolean => hasClass(node, "msg-avatar")
        ).map((node: MiniDomNode): string => collectNodeText(node));
        expect(avatars).toEqual(["D", "#", "😀", "𐐏", "\ud800"]);
      } finally {
        await act(async (): Promise<void> => {
          root.unmount();
        });
      }
    } finally {
      jest.useRealTimers();
      environment.restore();
    }
  });
});
