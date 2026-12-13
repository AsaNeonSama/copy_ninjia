/**
 * Mini App 前端宿主降级回退与内容黑名单变更异常分支聚焦单测：
 * - 覆盖 `packages/mini-app-frontend/libs/telegram.ts` 的 `initData` 优先级回退（WebApp / query / `#` 与无 `#` hash / 缺失）、
 *   前台判定与事件订阅注销、`openMiniAppTelegramLink`（原生桥接 / `window.open` / 均缺失）与 `copyMiniAppText`（缺失 / 成功绑定 `this` / 拒写异常）；
 * - 覆盖 `packages/mini-app-frontend/store/adBlacklistsMutations.ts` 的未知状态码文案回退、并发 `busyAction` 拦截、
 *   移除失败未变更错误横幅，以及新增/移除异常捕获中的鉴权跳转、同页错误横幅与切签隔离。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import {
  copyMiniAppText,
  getTelegramWebApp,
  isMiniAppForeground,
  openMiniAppTelegramLink,
  readMiniAppInitData,
  subscribeMiniAppForeground,
} from "../../packages/mini-app-frontend/libs/telegram";
import { createAdBlacklistsStore } from "../../packages/mini-app-frontend/store/adBlacklists";
import type { MiniAppAdBlacklistsStore } from "../../packages/mini-app-frontend/store/adBlacklists";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import type { MiniAppAdBlacklistsResponse } from "../../packages/mini-app-frontend/types/miniApp/adBlacklists";
import type { MiniAppTranslations } from "../../packages/mini-app-frontend/types/miniAppI18n";
import {
  seedTestMiniAppSession,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import { flushUntil, resolveWithFakeTimers } from "./helpers/fakeTimerFlush";

/** 模拟路由处理函数签名。 */
type RouteHandler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

/** 测试期间可能修改的全局属性名列表，用于 `beforeEach`/`afterEach` 对称恢复。 */
const SNAPSHOTTED_GLOBALS: readonly string[] = [
  "Telegram",
  "location",
  "document",
  "open",
  "navigator",
  "fetch",
];

const savedDescriptors: Map<string, PropertyDescriptor | undefined> = new Map<
  string,
  PropertyDescriptor | undefined
>();
const routes: Map<string, RouteHandler> = new Map<string, RouteHandler>();
const fetchCalls: string[] = [];
const zh: Readonly<MiniAppTranslations> = getMiniAppTranslations("zh");

/** 覆盖 `globalThis` 上的测试宿主属性（可配置、可写）。 */
function setGlobalProp(key: string, value: unknown): void {
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: true,
  });
}

/** 构造空黑名单分页响应，供变更成功后的自动刷新路由复用。 */
function emptyBlacklistPage(kind: "sticker" | "emoji"): MiniAppAdBlacklistsResponse {
  return {
    kind,
    query: "",
    page: 1,
    pageSize: 20,
    total: 0,
    totalPages: 1,
    stickerTotal: 0,
    emojiTotal: 0,
    items: [],
  };
}

/** 登记模拟 HTTP 路由。 */
function route(key: string, handler: RouteHandler): void {
  routes.set(key, handler);
}

beforeEach((): void => {
  savedDescriptors.clear();
  for (const key of SNAPSHOTTED_GLOBALS) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  routes.clear();
  fetchCalls.length = 0;
  setGlobalProp("Telegram", { WebApp: { initData: "signed-init-data" } });
  seedTestMiniAppSession("a".repeat(64), Date.now() + 600_000);
  setGlobalProp(
    "fetch",
    wrapEncryptedTestFetch((url: URL, init?: RequestInit): Response | Promise<Response> => {
      const key: string = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
      fetchCalls.push(`${key}${url.search}`);
      const handler: RouteHandler | undefined = routes.get(key);
      if (handler === undefined) return Response.json({ error: `no route ${key}` }, 404);
      return handler(url, init);
    })
  );
  resetMiniAppStoreForTest();
  useMiniAppStore.setState({ gateState: "unlocked", language: "zh" });
});

afterEach((): void => {
  jest.useRealTimers();
  resetMiniAppStoreForTest();
  clearMiniAppSessionToken();
  for (const key of SNAPSHOTTED_GLOBALS) {
    const desc: PropertyDescriptor | undefined = savedDescriptors.get(key);
    if (desc === undefined) {
      Reflect.deleteProperty(globalThis, key);
    } else {
      Object.defineProperty(globalThis, key, desc);
    }
  }
  savedDescriptors.clear();
});

describe("libs/telegram 宿主探测与降级回退", (): void => {
  test("readMiniAppInitData 按 WebApp -> location.search -> location.hash（有/无 #）顺序回退", (): void => {
    setGlobalProp("Telegram", { WebApp: { initData: "from-webapp" } });
    setGlobalProp("location", { search: "?tgWebAppData=from-query", hash: "#tgWebAppData=from-hash" });
    expect(getTelegramWebApp()?.initData).toBe("from-webapp");
    expect(readMiniAppInitData()).toBe("from-webapp");

    setGlobalProp("Telegram", { WebApp: { initData: "" } });
    expect(readMiniAppInitData()).toBe("from-query");

    setGlobalProp("Telegram", undefined);
    expect(getTelegramWebApp()).toBeUndefined();
    setGlobalProp("location", { search: "?tgWebAppData=&other=1", hash: "#foo=1&tgWebAppData=from-hash-prefix" });
    expect(readMiniAppInitData()).toBe("from-hash-prefix");

    setGlobalProp("location", { search: "", hash: "tgWebAppData=from-raw-hash" });
    expect(readMiniAppInitData()).toBe("from-raw-hash");

    setGlobalProp("location", { search: "?x=1", hash: "#y=2" });
    expect(readMiniAppInitData()).toBe("");

    setGlobalProp("location", undefined);
    expect(readMiniAppInitData()).toBe("");
  });

  test("isMiniAppForeground 与 subscribeMiniAppForeground 覆盖隐藏、最小化、缺省宿主与完整退订", (): void => {
    setGlobalProp("document", undefined);
    setGlobalProp("Telegram", undefined);
    expect(isMiniAppForeground()).toBeTrue();
    const noopUnsub: () => void = subscribeMiniAppForeground((): void => {});
    expect((): void => noopUnsub()).not.toThrow();

    const docAdded: string[] = [];
    const docRemoved: string[] = [];
    const tgAdded: string[] = [];
    const tgRemoved: string[] = [];
    const listener = (): void => {};

    setGlobalProp("document", {
      visibilityState: "hidden",
      addEventListener: (event: string, cb: () => void): void => {
        if (cb === listener) docAdded.push(event);
      },
      removeEventListener: (event: string, cb: () => void): void => {
        if (cb === listener) docRemoved.push(event);
      },
    });
    setGlobalProp("Telegram", {
      WebApp: {
        isActive: true,
        onEvent: (event: string, cb: () => void): void => {
          if (cb === listener) tgAdded.push(event);
        },
        offEvent: (event: string, cb: () => void): void => {
          if (cb === listener) tgRemoved.push(event);
        },
      },
    });
    expect(isMiniAppForeground()).toBeFalse();

    setGlobalProp("document", { visibilityState: "visible" });
    setGlobalProp("Telegram", { WebApp: { isActive: false } });
    expect(isMiniAppForeground()).toBeFalse();

    setGlobalProp("Telegram", {
      WebApp: {
        isActive: true,
        onEvent: (event: string, cb: () => void): void => {
          if (cb === listener) tgAdded.push(event);
        },
        offEvent: (event: string, cb: () => void): void => {
          if (cb === listener) tgRemoved.push(event);
        },
      },
    });
    setGlobalProp("document", {
      visibilityState: "visible",
      addEventListener: (event: string, cb: () => void): void => {
        if (cb === listener) docAdded.push(event);
      },
      removeEventListener: (event: string, cb: () => void): void => {
        if (cb === listener) docRemoved.push(event);
      },
    });
    expect(isMiniAppForeground()).toBeTrue();

    const unsubscribe: () => void = subscribeMiniAppForeground(listener);
    expect(docAdded).toEqual(["visibilitychange"]);
    expect(tgAdded).toEqual(["activated", "deactivated"]);
    unsubscribe();
    expect(docRemoved).toEqual(["visibilitychange"]);
    expect(tgRemoved).toEqual(["activated", "deactivated"]);
  });

  test("openMiniAppTelegramLink 依次优先 WebApp 桥接、回退 window.open，均缺失时返回 false", (): void => {
    const bridgeCalls: string[] = [];
    const windowCalls: [string, string, string][] = [];
    const targetUrl: string = "https://t.me/addstickers/test_pack";

    setGlobalProp("Telegram", {
      WebApp: {
        openTelegramLink: (url: string): void => {
          bridgeCalls.push(url);
        },
      },
    });
    setGlobalProp("open", (url: string, target: string, features: string): void => {
      windowCalls.push([url, target, features]);
    });
    expect(openMiniAppTelegramLink(targetUrl)).toBeTrue();
    expect(bridgeCalls).toEqual([targetUrl]);
    expect(windowCalls).toEqual([]);

    setGlobalProp("Telegram", { WebApp: {} });
    expect(openMiniAppTelegramLink(targetUrl)).toBeTrue();
    expect(windowCalls).toEqual([[targetUrl, "_blank", "noopener,noreferrer"]]);

    setGlobalProp("Telegram", undefined);
    setGlobalProp("open", undefined);
    expect(openMiniAppTelegramLink(targetUrl)).toBeFalse();
  });

  test("copyMiniAppText 覆盖 Clipboard API 缺失、写入成功（保留 receiver 绑定）与权限拒绝", async (): Promise<void> => {
    setGlobalProp("navigator", undefined);
    expect(await copyMiniAppText("hello")).toBeFalse();

    setGlobalProp("navigator", { clipboard: {} });
    expect(await copyMiniAppText("hello")).toBeFalse();

    const written: string[] = [];
    let boundToClipboard: boolean = false;
    const clipboardObj: { writeText: (text: string) => Promise<void> } = {
      async writeText(text: string): Promise<void> {
        boundToClipboard = this === clipboardObj;
        written.push(text);
      },
    };
    setGlobalProp("navigator", { clipboard: clipboardObj });
    expect(await copyMiniAppText("pack_name")).toBeTrue();
    expect(boundToClipboard).toBeTrue();
    expect(written).toEqual(["pack_name"]);

    setGlobalProp("navigator", {
      clipboard: {
        writeText: async (): Promise<void> => {
          throw new Error("clipboard permission denied");
        },
      },
    });
    expect(await copyMiniAppText("pack_name")).toBeFalse();
  });
});

describe("store/adBlacklistsMutations 异常捕获与边缘守卫", (): void => {
  test("未知结果码回退到 result.message 本地化，busyAction 在途时阻断并发新增与移除", async (): Promise<void> => {
    jest.useFakeTimers();
    const store: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
    store.setState({
      loadingList: false,
      stickerPage: emptyBlacklistPage("sticker"),
      addFormOpen: true,
      addPackInput: "fresh_pack",
    });

    route("POST /api/ad-blacklists", (): Response =>
      Response.json({
        ok: true,
        kind: "sticker",
        pack: "fresh_pack",
        enabled: true,
        changed: true,
        persisted: true,
        code: "UNRECOGNIZED_SERVER_CODE",
        message: "自定义回退文案",
      }));
    route("GET /api/ad-blacklists", (): Response =>
      Response.json(emptyBlacklistPage("sticker")));

    await resolveWithFakeTimers(store.getState().addPack());
    expect(useMiniAppStore.getState().toastText).toBe("自定义回退文案");
    expect(useMiniAppStore.getState().toastTone).toBe("info");
    expect(store.getState().addFormOpen).toBeFalse();
    expect(store.getState().busyAction).toBeFalse();

    const callsBeforeBusy: number = fetchCalls.length;
    store.setState({ busyAction: true, addPackInput: "ignored_pack" });
    await store.getState().addPack();
    await store.getState().removePack("ignored_pack");
    expect(fetchCalls.length).toBe(callsBeforeBusy);
    expect(useMiniAppStore.getState().confirmModal).toBeNull();
  });

  test("addPack 异常分支：同页非鉴权报错写入错误横幅，中途切签不污染新页签，鉴权失效触发重认证", async (): Promise<void> => {
    const store: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
    store.setState({ loadingList: false, addPackInput: "alpha_pack" });

    route("POST /api/ad-blacklists", (): Response =>
      Response.json({ error: "disk busy" }, { status: 500 }));
    await store.getState().addPack();
    expect(store.getState().noticeBanner).toEqual({
      kind: "error",
      message: zh.serverNotice("disk busy"),
    });
    expect(useMiniAppStore.getState().toastTone).toBe("danger");
    expect(store.getState().busyAction).toBeFalse();

    // 在途期间切换到 emoji 页签：旧请求失败只弹 Toast，不污染新页签横幅。
    let rejectInFlight: ((reason?: unknown) => void) | undefined;
    route(
      "POST /api/ad-blacklists",
      (): Promise<Response> =>
        new Promise<Response>((_resolve, reject): void => {
          rejectInFlight = reject;
        })
    );
    store.setState({ noticeBanner: null, addPackInput: "beta_pack" });
    const pendingAdd: Promise<void> = store.getState().addPack();
    await flushUntil((): boolean => rejectInFlight !== undefined);
    store.getState().selectKind("emoji");
    rejectInFlight?.(new Error("transient network error"));
    await pendingAdd;
    expect(store.getState().kind).toBe("emoji");
    expect(store.getState().noticeBanner).toBeNull();
    expect(useMiniAppStore.getState().toastTone).toBe("danger");
    expect(store.getState().busyAction).toBeFalse();

    // 会话失效（401 SESSION_EXPIRED）：走 notifyMiniAppIfAuthError 重定向至密码门禁，不写页内横幅。
    store.setState({ kind: "sticker", noticeBanner: null, addPackInput: "gamma_pack" });
    route("POST /api/ad-blacklists", (): Response =>
      Response.json({ code: "SESSION_EXPIRED", error: "expired" }, { status: 401 }));
    await store.getState().addPack();
    expect(useMiniAppStore.getState().gateState).toBe("password");
    expect(store.getState().noticeBanner).toBeNull();
    expect(store.getState().busyAction).toBeFalse();
  });

  test("removePack 覆盖未变更业务失败横幅、非鉴权异常（含切签隔离）与鉴权失效重认证", async (): Promise<void> => {
    const store: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
    store.setState({ loadingList: false, kind: "sticker" });

    // 1) 结构化业务失败且 changed=false：停留在同页时写错误横幅，不触发列表刷新 GET。
    route("POST /api/ad-blacklists", (): Response =>
      Response.json(
        {
          ok: false,
          kind: "sticker",
          pack: "pack_one",
          enabled: false,
          changed: false,
          code: "AD_BLACKLIST_STORAGE_UNAVAILABLE",
          message: "storage unavailable",
        },
        { status: 503 }
      ));
    const removeBizFail: Promise<void> = store.getState().removePack("pack_one");
    expect(useMiniAppStore.getState().confirmModal).not.toBeNull();
    useMiniAppStore.getState().resolveConfirm(true);
    await removeBizFail;
    expect(store.getState().noticeBanner).toEqual({
      kind: "error",
      message: zh.serverNotice("AD_BLACKLIST_STORAGE_UNAVAILABLE", {
        kind: "sticker",
        pack: "pack_one",
        changed: false,
        persisted: undefined,
      }),
    });
    expect(useMiniAppStore.getState().toastTone).toBe("danger");
    expect(fetchCalls.filter((call: string): boolean => call.startsWith("GET "))).toEqual([]);

    // 2) 非结构化 500 抛错（同页）：进入 catch 写错误横幅并复位 busyAction。
    store.setState({ noticeBanner: null });
    route("POST /api/ad-blacklists", (): Response =>
      Response.json({ error: "unexpected failure" }, { status: 500 }));
    const removeThrow: Promise<void> = store.getState().removePack("pack_two");
    useMiniAppStore.getState().resolveConfirm(true);
    await removeThrow;
    expect(store.getState().noticeBanner).toEqual({
      kind: "error",
      message: zh.serverNotice("unexpected failure"),
    });
    expect(store.getState().busyAction).toBeFalse();

    // 3) 非鉴权抛错期间切换子标签：不向新页签写入错误横幅。
    let rejectRemove: ((reason?: unknown) => void) | undefined;
    route(
      "POST /api/ad-blacklists",
      (): Promise<Response> =>
        new Promise<Response>((_resolve, reject): void => {
          rejectRemove = reject;
        })
    );
    store.setState({ noticeBanner: null, kind: "sticker" });
    const removeSwitched: Promise<void> = store.getState().removePack("pack_three");
    useMiniAppStore.getState().resolveConfirm(true);
    await flushUntil((): boolean => rejectRemove !== undefined);
    store.getState().selectKind("emoji");
    rejectRemove?.(new Error("connection reset"));
    await removeSwitched;
    expect(store.getState().noticeBanner).toBeNull();
    expect(store.getState().busyAction).toBeFalse();

    // 4) 会话过期抛错：触发 notifyMiniAppIfAuthError 返回门禁页。
    store.setState({ kind: "sticker", noticeBanner: null });
    route("POST /api/ad-blacklists", (): Response =>
      Response.json({ code: "SESSION_EXPIRED", error: "expired" }, { status: 401 }));
    const removeAuthErr: Promise<void> = store.getState().removePack("pack_four");
    useMiniAppStore.getState().resolveConfirm(true);
    await removeAuthErr;
    expect(useMiniAppStore.getState().gateState).toBe("password");
    expect(store.getState().noticeBanner).toBeNull();
    expect(store.getState().busyAction).toBeFalse();
  });

  test("addPack 与 removePack 在变更后列表重载失败（含 401 锁定与非鉴权失败）或门禁已锁定时不覆写 Toast", async (): Promise<void> => {
    const store: MiniAppAdBlacklistsStore = createAdBlacklistsStore();
    store.setState({
      loadingList: false,
      kind: "sticker",
      stickerPage: emptyBlacklistPage("sticker"),
      addPackInput: "reload_auth_pack",
    });

    // 1) addPack 成功后紧随的列表重载返回 401：loadCurrentList 返回 false，保留门禁锁定提示而不覆写成功 Toast。
    useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
    route("POST /api/ad-blacklists", (): Response =>
      Response.json({
        ok: true,
        kind: "sticker",
        pack: "reload_auth_pack",
        enabled: true,
        changed: true,
        persisted: true,
        code: "AD_BLACKLIST_ADDED",
        message: "ADDED_OK",
      }));
    route("GET /api/ad-blacklists", (): Response =>
      Response.json({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, { status: 401 }));

    await store.getState().addPack();
    expect(useMiniAppStore.getState().gateState).toBe("password");
    expect(useMiniAppStore.getState().toastText).toBe(zh.serverNotice("SESSION_EXPIRED"));
    expect(useMiniAppStore.getState().toastTone).toBe("warning");
    expect(store.getState().busyAction).toBeFalse();

    // 2) removePack 命中 503 部分提交（changed: true）后列表重载返回 401：保留门禁锁定提示，不覆写为部分提交 danger Toast。
    seedTestMiniAppSession("b".repeat(64), Date.now() + 600_000);
    useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
    route("POST /api/ad-blacklists", (): Response =>
      Response.json(
        {
          ok: false,
          kind: "sticker",
          pack: "partial_remove_pack",
          enabled: false,
          changed: true,
          persisted: false,
          code: "AD_BLACKLIST_STORAGE_UNAVAILABLE",
          message: "PARTIAL_FAIL",
        },
        { status: 503 }
      ));
    route("GET /api/ad-blacklists", (): Response =>
      Response.json({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, { status: 401 }));

    const removePartial: Promise<void> = store.getState().removePack("partial_remove_pack");
    useMiniAppStore.getState().resolveConfirm(true);
    await removePartial;
    expect(useMiniAppStore.getState().gateState).toBe("password");
    expect(useMiniAppStore.getState().toastText).toBe(zh.serverNotice("SESSION_EXPIRED"));
    expect(useMiniAppStore.getState().toastTone).toBe("warning");

    // 3) removePack 成功后列表重载成功但并发请求已在重载期间将门禁切换为 password：抑制迟到的变更成功 Toast。
    seedTestMiniAppSession("c".repeat(64), Date.now() + 600_000);
    useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
    route("POST /api/ad-blacklists", (): Response =>
      Response.json({
        ok: true,
        kind: "sticker",
        pack: "locked_during_reload_pack",
        enabled: false,
        changed: true,
        persisted: true,
        code: "AD_BLACKLIST_REMOVED",
        message: "REMOVED_OK",
      }));
    route("GET /api/ad-blacklists", (): Response => {
      useMiniAppStore.getState().lockSession("SESSION_EXPIRED");
      return Response.json(emptyBlacklistPage("sticker"));
    });

    const removeLocked: Promise<void> = store.getState().removePack("locked_during_reload_pack");
    useMiniAppStore.getState().resolveConfirm(true);
    await removeLocked;
    expect(useMiniAppStore.getState().gateState).toBe("password");
    expect(useMiniAppStore.getState().toastText).toBe(zh.serverNotice("SESSION_EXPIRED"));
    expect(useMiniAppStore.getState().toastTone).toBe("warning");
  });
});
