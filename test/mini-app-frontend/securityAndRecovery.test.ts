/**
 * Mini App 前端错误恢复、表单安全与原生选择器取消加固测试：
 * - 非 2xx 结构化业务错误在 chatFeature / chatBatchKick / configsFile / configsSave / configsRestart 的归一化还原与鉴权错误透传；
 * - 自定义滚动条指针捕获容错（`hasPointerCapture` + `try/catch`）与顶层 React `AppErrorBoundary` 渲染异常兜底；
 * - `TotpPage` 在取消/绑定收起动画结束后从 DOM 卸载明文 Base32 `secret` 与 `qrSvg`；
 * - 原生选择器预备期支持 `AbortSignal` 取消且保持关闭/取消/切标签控件可用；
 * - `sliceUtf16Safe` 代理对边界截断与 `BLOCKLIST_PERSIST_FAILED` 三语文案映射。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { toggleMiniAppChatFeature, triggerMiniAppChatBatchKick } from "../../packages/mini-app-frontend/api/chats";
import {
  fetchMiniAppConfigFile,
  restartMiniAppService,
  saveMiniAppConfigFile,
} from "../../packages/mini-app-frontend/api/configs";
import { requestMiniAppPreparedPicker } from "../../packages/mini-app-frontend/api/picker";
import { AppErrorBoundary } from "../../packages/mini-app-frontend/components/AppErrorBoundary";
import { IdentitySubtabsBar } from "../../packages/mini-app-frontend/components/IdentitySubtabsBar";
import { MINI_APP_FLIP_COLLAPSE_CONTENT_RETAIN_MS } from "../../packages/mini-app-frontend/consts/miniApp/animation";
import { MINI_APP_SESSION_TTL_MS } from "../../packages/mini-app-frontend/consts/miniApp/auth";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import {
  engageScrollbarDragCapture,
  releaseScrollbarDragCapture,
} from "../../packages/mini-app-frontend/libs/customScrollbar";
import type {
  CustomScrollbarThumbNode,
  CustomScrollbarTrackNode,
} from "../../packages/mini-app-frontend/libs/customScrollbar";
import { sliceUtf16Safe } from "../../packages/mini-app-frontend/libs/formatters";
import { setMiniAppServerSigningPublicKeyForTest } from "../../packages/mini-app-frontend/libs/signingKey";
import { TotpPage } from "../../packages/mini-app-frontend/pages/TotpPage";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createChatsStore } from "../../packages/mini-app-frontend/store/chats";
import { createConfigsStore } from "../../packages/mini-app-frontend/store/configs";
import { createIdentitiesStore } from "../../packages/mini-app-frontend/store/identities";
import { createTotpStore } from "../../packages/mini-app-frontend/store/totp";
import {
  collectNodeText,
  findElements,
  hasClass,
  installMiniDom,
} from "../helpers/miniAppDom";
import type { MiniDomEnvironment, MiniDomNode } from "../helpers/miniAppDom";
import {
  createInMemoryIdbFactory,
  jsonRes,
  seedTestMiniAppSession,
  TEST_RUNTIME_SIGNING_KEY_PAIR,
  TEST_SESSION_KEY,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import { flushFakeTimersUntil, flushUntil } from "./helpers/fakeTimerFlush";

type RouteHandler = (
  url: URL,
  decryptedInit: RequestInit | undefined,
  rawInit: RequestInit | undefined
) => Response | Promise<Response>;

const mockRoutes: Map<string, RouteHandler> = new Map<string, RouteHandler>();
const originalFetch: typeof fetch = globalThis.fetch;
const originalIndexedDb: unknown = (globalThis as { indexedDB?: unknown }).indexedDB;

beforeEach((): void => {
  mockRoutes.clear();
  (globalThis as { indexedDB?: unknown }).indexedDB = createInMemoryIdbFactory();
  (globalThis as { Telegram?: unknown }).Telegram = {
    WebApp: {
      initData: "valid-superadmin-initdata",
      requestChat: (_buttonId: string, cb: (accepted: boolean) => void): void => {
        cb(false);
      },
    },
  };
  setMiniAppServerSigningPublicKeyForTest(TEST_RUNTIME_SIGNING_KEY_PAIR.publicKeyBase64);
  globalThis.fetch = wrapEncryptedTestFetch(
    (
      url: URL,
      decryptedInit: RequestInit | undefined,
      rawInit: RequestInit | undefined
    ): Response | Promise<Response> => {
      const key: string = `${(rawInit?.method ?? "GET").toUpperCase()} ${url.pathname}`;
      const handler: RouteHandler | undefined = mockRoutes.get(key);
      if (handler !== undefined) {
        return handler(url, decryptedInit, rawInit);
      }
      return jsonRes({ error: `Unhandled ${key}` }, 404);
    }
  );
  clearMiniAppSessionToken();
  resetMiniAppStoreForTest();
  seedTestMiniAppSession("a".repeat(64), Date.now() + MINI_APP_SESSION_TTL_MS, TEST_SESSION_KEY);
  useMiniAppStore.setState({
    gateState: "unlocked",
    language: "zh",
    sessionExpiresAt: Date.now() + MINI_APP_SESSION_TTL_MS,
  });
});

afterEach((): void => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  if (originalIndexedDb === undefined) {
    Reflect.deleteProperty(globalThis, "indexedDB");
  } else {
    (globalThis as { indexedDB?: unknown }).indexedDB = originalIndexedDb;
  }
  Reflect.deleteProperty(globalThis, "Telegram");
  setMiniAppServerSigningPublicKeyForTest(null);
  clearMiniAppSessionToken();
  resetMiniAppStoreForTest();
});

describe("Mini App 前端错误恢复与表单安全加固", () => {
  test("非 2xx 结构化业务错误在 5 个接口上还原载荷而非抛错，同时仍透传鉴权异常", async () => {
    mockRoutes.set("POST /api/chats/feature", (): Response =>
      jsonRes(
        {
          ok: false,
          removedFromList: false,
          feature: "aiChat",
          configFile: "agent.json",
          message: "FEATURE_CONFIG_NOT_READY",
          detail: null,
        },
        400
      )
    );
    const featureRes = await toggleMiniAppChatFeature(-1001, "aiChat", true);
    expect(featureRes).toEqual({
      ok: false,
      removedFromList: false,
      feature: "aiChat",
      configFile: "agent.json",
      message: "FEATURE_CONFIG_NOT_READY",
      detail: null,
    });

    mockRoutes.set("POST /api/chats/batch-kick", (): Response =>
      jsonRes(
        {
          ok: false,
          outcome: "notInitialized",
          hours: 3,
          recordCount: 0,
          message: "CHAT_NOT_INITIALIZED",
          detail: null,
        },
        404
      )
    );
    const kickRes = await triggerMiniAppChatBatchKick(-1001, 3);
    expect(kickRes.ok).toBeFalse();
    expect(kickRes.outcome).toBe("notInitialized");
    expect(kickRes.detail).toBeNull();

    mockRoutes.set("GET /api/configs/file", (): Response =>
      jsonRes(
        {
          ok: false,
          scope: "dynamic",
          fileName: "agent.json",
          code: "CONFIG_FILE_UNREADABLE",
          error: "read error",
        },
        400
      )
    );
    const cfgFileRes = await fetchMiniAppConfigFile("dynamic", "agent.json");
    expect(cfgFileRes).toEqual({
      ok: false,
      scope: "dynamic",
      fileName: "agent.json",
      code: "CONFIG_FILE_UNREADABLE",
      error: "read error",
    });

    mockRoutes.set("POST /api/configs/save", (): Response =>
      jsonRes(
        {
          ok: false,
          scope: "dynamic",
          fileName: "agent.json",
          code: "CONFIG_VALIDATION_FAILED",
          error: "bad field",
        },
        400
      )
    );
    const cfgSaveRes = await saveMiniAppConfigFile("dynamic", "agent.json", "{}");
    expect(cfgSaveRes).toEqual({
      ok: false,
      scope: "dynamic",
      fileName: "agent.json",
      code: "CONFIG_VALIDATION_FAILED",
      error: "bad field",
    });

    mockRoutes.set("POST /api/configs/restart", (): Response =>
      jsonRes(
        {
          ok: false,
          code: "SERVICE_RESTART_FAILED",
          error: "permission denied",
        },
        500
      )
    );
    const restartRes = await restartMiniAppService();
    expect(restartRes).toEqual({
      ok: false,
      code: "SERVICE_RESTART_FAILED",
      error: "permission denied",
    });

    // 验证 ConfigsStore 消费 400 结构化配置保存失败并更新 errorBanner。
    const configsStore = createConfigsStore();
    configsStore.setState({
      scope: "dynamic",
      selectedDynamicFile: "agent.json",
      fileExists: true,
      loadedContent: '{"a":1}',
      draftContent: '{"a":2}',
      loading: false,
    });
    await configsStore.getState().saveCurrentConfig();
    expect(configsStore.getState().errorBanner).not.toBeNull();

    // 验证鉴权 401 即使携带 ok: false 仍向上抛出并触发登录门禁，绝不被业务错误吞掉。
    mockRoutes.set("POST /api/configs/restart", (): Response =>
      jsonRes({ ok: false, code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401)
    );
    await expect(restartMiniAppService()).rejects.toThrow("[PASSWORD_REQUIRED]");
  });

  test("滚动条指针捕获安全容错（hasPointerCapture 校验与异常隔离）及 AppErrorBoundary 渲染兜底", async () => {
    const removedClasses: string[] = [];
    const addedClasses: string[] = [];
    let releasedCalls: number = 0;
    const thumb: CustomScrollbarThumbNode = {
      classList: {
        add: (token: string): void => {
          addedClasses.push(token);
        },
        remove: (token: string): void => {
          removedClasses.push(token);
        },
      },
    };

    const throwingTrack: CustomScrollbarTrackNode = {
      setPointerCapture: (): void => {
        throw new DOMException("invalid pointer", "NotFoundError");
      },
      hasPointerCapture: (): boolean => true,
      releasePointerCapture: (): void => {
        releasedCalls += 1;
        throw new DOMException("lost pointer", "NotFoundError");
      },
    };
    engageScrollbarDragCapture(throwingTrack, thumb, 11);
    expect(addedClasses).toEqual(["dragging"]);
    releaseScrollbarDragCapture(throwingTrack, thumb, 11);
    expect(releasedCalls).toBe(1);
    expect(removedClasses).toEqual(["dragging"]);

    // hasPointerCapture 返回 false 时跳过 releasePointerCapture 仍移除 .dragging。
    let skippedReleaseCalls: number = 0;
    const uncapturedTrack: CustomScrollbarTrackNode = {
      hasPointerCapture: (): boolean => false,
      releasePointerCapture: (): void => {
        skippedReleaseCalls += 1;
      },
    };
    releaseScrollbarDragCapture(uncapturedTrack, thumb, 12);
    expect(skippedReleaseCalls).toBe(0);
    expect(removedClasses).toEqual(["dragging", "dragging"]);

    // AppErrorBoundary 捕获子树渲染异常并渲染降级卡片，不导致未处理异常外逸。
    const env: MiniDomEnvironment = installMiniDom();
    const ThrowingChild = (): React.JSX.Element => {
      throw new Error("boom in render");
    };
    try {
      const container: MiniDomNode = env.document.createElement("div");
      const root = createRoot(container as unknown as Element);
      await act(async (): Promise<void> => {
        root.render(
          createElement(AppErrorBoundary, null, createElement(ThrowingChild))
        );
      });
      expect(collectNodeText(container)).toContain("An unexpected rendering error occurred");
      expect(findElements(container, (el): boolean => el.tagName === "BUTTON")).toHaveLength(1);
      await act(async (): Promise<void> => {
        root.unmount();
      });
    } finally {
      env.restore();
    }
  });

  test("TotpPage 取消绑定并在收起保留窗结束后从 DOM 完全卸载明文 secret 与 qrSvg", async () => {
    jest.useFakeTimers();
    const secretText: string = "JBSWY3DPEHPK3PXP";
    const qrMarker: string = "data-qr-secret-marker";
    mockRoutes.set("GET /api/totp", (): Response =>
      jsonRes({ enabled: false, maskedSecret: null, createdAt: null })
    );
    mockRoutes.set("POST /api/totp/setup", (): Response =>
      jsonRes({
        ok: true,
        secret: secretText,
        otpauthUrl: `otpauth://totp/test?secret=${secretText}`,
        qrSvg: `<svg ${qrMarker}="1"></svg>`,
        expiresAt: Date.now() + 300_000,
      })
    );

    const store = createTotpStore();
    const env: MiniDomEnvironment = installMiniDom();
    try {
      const container: MiniDomNode = env.document.createElement("div");
      const root = createRoot(container as unknown as Element);
      await act(async (): Promise<void> => {
        root.render(createElement(TotpPage, { storeFactory: () => store }));
      });
      await act(async (): Promise<void> => {
        await flushFakeTimersUntil((): boolean => !store.getState().loadingStatus);
      });
      expect(findElements(container, (el): boolean => hasClass(el, "totp-setup-panel"))).toHaveLength(0);

      await act(async (): Promise<void> => {
        const startPromise: Promise<void> = store.getState().startSetup();
        await flushFakeTimersUntil((): boolean => store.getState().setupData !== null && !store.getState().busy);
        await startPromise;
      });
      expect(findElements(container, (el): boolean => hasClass(el, "totp-setup-panel"))).toHaveLength(1);
      expect(collectNodeText(container)).toContain(secretText);

      // 取消绑定：退场动画结束后 DOM 中不再残留表单与明文密钥。
      await act(async (): Promise<void> => {
        store.getState().cancelSetup();
      });
      await act(async (): Promise<void> => {
        jest.advanceTimersByTime(MINI_APP_FLIP_COLLAPSE_CONTENT_RETAIN_MS + 50);
      });
      expect(findElements(container, (el): boolean => hasClass(el, "totp-setup-panel"))).toHaveLength(0);
      expect(collectNodeText(container)).not.toContain(secretText);
      await act(async (): Promise<void> => {
        root.unmount();
      });
    } finally {
      env.restore();
    }
  });

  test("原生选择器预备期透传并中止 AbortSignal，且子标签栏在预备期保持可点击取消", async () => {
    const controller: AbortController = new AbortController();
    let capturedSignal: AbortSignal | null | undefined;
    mockRoutes.set("POST /api/picker/prepare", (_url, _dec, rawInit): Response => {
      capturedSignal = rawInit?.signal;
      return jsonRes({ ok: true, requestId: 901, preparedButtonId: "btn-901" });
    });
    await requestMiniAppPreparedPicker("whitelist", "users", { signal: controller.signal });
    expect(capturedSignal).toBe(controller.signal);

    // IdentitiesStore 预备在途时，toggleAddMenu / selectSubTab 会立即中止预备请求信号。
    let storePrepareSignal: AbortSignal | undefined;
    mockRoutes.set("POST /api/picker/prepare", (_url, _dec, rawInit): Promise<Response> => {
      storePrepareSignal = rawInit?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject): void => {
        rawInit?.signal?.addEventListener("abort", (): void => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });
    const identitiesStore = createIdentitiesStore();
    identitiesStore.getState().toggleAddMenu();
    identitiesStore.getState().selectAddMode("users");
    await flushUntil((): boolean => storePrepareSignal !== undefined);
    expect(storePrepareSignal!.aborted).toBeFalse();
    identitiesStore.getState().toggleAddMenu();
    expect(storePrepareSignal!.aborted).toBeTrue();
    await flushUntil((): boolean => !identitiesStore.getState().busyAction);
    expect(identitiesStore.getState().preparingPickerMode).toBeNull();

    // ChatsStore 预备在途时，closeTargetsModal 同样立即中止预备请求信号。
    let chatPrepareSignal: AbortSignal | undefined;
    mockRoutes.set("POST /api/picker/prepare", (_url, _dec, rawInit): Promise<Response> => {
      chatPrepareSignal = rawInit?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject): void => {
        rawInit?.signal?.addEventListener("abort", (): void => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });
    const chatsStore = createChatsStore();
    chatsStore.setState({
      selectedChatId: -1001,
      activeTargetsModal: "deleteMessage",
      targetAddMenuOpen: true,
      chatDetail: {
        chatId: -1001,
        title: "Group",
        features: { init: true, translation: true } as never,
        botPermissions: { canDeleteMessages: true, grantedLabels: [] } as never,
      } as never,
    });
    chatsStore.getState().selectTargetAddMode("users");
    await flushUntil((): boolean => chatPrepareSignal !== undefined);
    chatsStore.getState().closeTargetsModal();
    expect(chatPrepareSignal!.aborted).toBeTrue();
    await flushUntil((): boolean => !chatsStore.getState().mutatingTargets);

    // IdentitySubtabsBar 在 preparingPickerMode 非空时允许点击切换子标签取消预备。
    const env: MiniDomEnvironment = installMiniDom();
    try {
      const clickedTabs: string[] = [];
      const container: MiniDomNode = env.document.createElement("div");
      const root = createRoot(container as unknown as Element);
      await act(async (): Promise<void> => {
        root.render(
          createElement(IdentitySubtabsBar, {
            subTab: "whitelist",
            loadingList: false,
            busyAction: true,
            preparingPickerMode: "users",
            t: getMiniAppTranslations("zh"),
            onSelectSubTab: (tab: "whitelist" | "blocklist"): void => {
              clickedTabs.push(tab);
            },
            onRefresh: (): void => undefined,
          })
        );
      });
      const subtabButtons: MiniDomNode[] = findElements(
        container,
        (el): boolean => el.tagName === "BUTTON" && hasClass(el, "subtab-btn")
      );
      expect(subtabButtons[1]!.getAttribute("disabled")).toBeNull();
      await act(async (): Promise<void> => {
        subtabButtons[1]!.triggerClick();
      });
      expect(clickedTabs).toEqual(["blocklist"]);
      await act(async (): Promise<void> => {
        root.unmount();
      });
    } finally {
      env.restore();
    }
  });

  test("sliceUtf16Safe 不截断 UTF-16 代理对，三语 serverNotice 覆盖 BLOCKLIST_PERSIST_FAILED", () => {
    const emojiQuery: string = `a${"😀".repeat(70)}`;
    const sliced: string = sliceUtf16Safe(emojiQuery, 128);
    expect(sliced.length).toBe(127);
    expect((): string => encodeURIComponent(sliced)).not.toThrow();

    for (const lang of ["zh", "en", "ja"] as const) {
      const text: string = getMiniAppTranslations(lang).serverNotice("BLOCKLIST_PERSIST_FAILED");
      expect(text).not.toBe("BLOCKLIST_PERSIST_FAILED");
      expect(text.length).toBeGreaterThan(0);
    }
  });
});
