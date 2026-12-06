/**
 * Mini App 前端配置编辑仓库（`store/configs.ts` 与 `store/configsPersistence.ts`）边缘分支聚焦单测：
 * - 覆盖配置加载失败（200 载荷 `!ok` 的鉴权/业务失败、`fetchSingleFile` 异常捕获与过期序号竞态）、
 *   `refreshCurrentConfig`、`closeFileMenu`、跨分组非法文件名拦截与确认弹窗后状态竞态守卫；
 * - 覆盖草稿美化/还原的空白报错、无修改清理横幅、序号作废后的 `finally` 复位，
 *   以及保存与服务重启返回 `!ok`（鉴权/业务失败）和 `catch` 鉴权重定向路径。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  MINI_APP_DYNAMIC_CONFIG_FILES,
  MINI_APP_STATIC_CONFIG_FILES,
} from "../../packages/mini-app-frontend/consts/miniAppConfig";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createConfigsStore } from "../../packages/mini-app-frontend/store/configs";
import type { MiniAppConfigsStore } from "../../packages/mini-app-frontend/store/configs";
import type {
  MiniAppConfigFileItem,
  MiniAppConfigFileName,
  MiniAppConfigListResponse,
} from "../../packages/mini-app-frontend/types/miniAppConfigs";
import type { MiniAppTranslations } from "../../packages/mini-app-frontend/types/miniAppI18n";
import {
  seedTestMiniAppSession,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import {
  flushFakeTimersUntil,
  resolveWithFakeTimers,
  yieldImmediate,
} from "./helpers/fakeTimerFlush";

/** 模拟路由处理函数签名。 */
type RouteHandler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

const routes: Map<string, RouteHandler> = new Map<string, RouteHandler>();
const fetchCalls: string[] = [];
const originalFetch: typeof fetch = globalThis.fetch;
const zh: Readonly<MiniAppTranslations> = getMiniAppTranslations("zh");

/** 登记模拟 HTTP 路由。 */
function route(key: string, handler: RouteHandler): void {
  routes.set(key, handler);
}

/** 构造完整受管配置文件目录响应。 */
function makeCatalogResponse(exists: boolean = true): MiniAppConfigListResponse {
  return {
    ok: true,
    dynamicFiles: MINI_APP_DYNAMIC_CONFIG_FILES.map(
      (fileName: MiniAppConfigFileName): Readonly<MiniAppConfigFileItem> => ({
        scope: "dynamic",
        fileName,
        exists,
      })
    ),
    staticFiles: MINI_APP_STATIC_CONFIG_FILES.map(
      (fileName: MiniAppConfigFileName): Readonly<MiniAppConfigFileItem> => ({
        scope: "static",
        fileName,
        exists,
      })
    ),
  };
}

/** 创建可手动控制的 Deferred Promise。 */
function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise: Promise<T> = new Promise<T>((resolve, reject): void => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

beforeEach((): void => {
  jest.useFakeTimers();
  routes.clear();
  fetchCalls.length = 0;
  (globalThis as { Telegram?: unknown }).Telegram = { WebApp: { initData: "signed-init-data" } };
  seedTestMiniAppSession("b".repeat(64), Date.now() + 600_000);
  globalThis.fetch = wrapEncryptedTestFetch((url: URL, init?: RequestInit): Response | Promise<Response> => {
    const key: string = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
    fetchCalls.push(`${key}${url.search}`);
    const handler: RouteHandler | undefined = routes.get(key);
    if (handler === undefined) return Response.json({ error: `no route ${key}` }, { status: 404 });
    return handler(url, init);
  });
  resetMiniAppStoreForTest();
  useMiniAppStore.setState({ gateState: "unlocked", language: "zh" });
});

afterEach((): void => {
  jest.useRealTimers();
  (globalThis as { Telegram?: unknown }).Telegram = undefined;
  globalThis.fetch = originalFetch;
  resetMiniAppStoreForTest();
  clearMiniAppSessionToken();
});

describe("store/configs 加载异常、竞态与交互守卫", (): void => {
  test("配置读取返回 !ok（业务错误与鉴权错误）与非鉴权抛错路径均正确落态", async (): Promise<void> => {
    const store: MiniAppConfigsStore = createConfigsStore();

    // 1) 初始加载：目录成功但文件接口抛出 500 -> 保留目录更新，写入错误横幅并弹 danger Toast。
    route("GET /api/configs", (): Response => Response.json(makeCatalogResponse(false)));
    route("GET /api/configs/file", (): Response =>
      Response.json({ error: "disk read failed" }, { status: 500 }));
    await resolveWithFakeTimers(store.getState().loadInitialCatalogAndFile());
    expect(store.getState().loading).toBeFalse();
    expect(store.getState().dynamicFiles[0]?.exists).toBeFalse();
    expect(store.getState().errorBanner).toBe(
      zh.serverNotice("disk read failed", { fileName: "ad_detect.json" })
    );
    expect(useMiniAppStore.getState().toastTone).toBe("danger");

    // 2) 单文件切换返回 HTTP 200 `{ ok: false }` 非鉴权失败（不改 filesPatch，写错误横幅）。
    route("GET /api/configs/file", (): Response =>
      Response.json({
        ok: false,
        code: "INVALID_CONFIG_TARGET",
        error: "unknown file",
      }));
    await resolveWithFakeTimers(store.getState().selectFile("mood.json"));
    expect(store.getState().loading).toBeFalse();
    expect(store.getState().errorBanner).toBe(
      zh.serverNotice("INVALID_CONFIG_TARGET", {
        fileName: "mood.json",
        errorDetail: "unknown file",
      })
    );
    expect(useMiniAppStore.getState().toastTone).toBe("danger");

    // 3) 单文件切换返回 HTTP 200 `{ ok: false, code: "SESSION_EXPIRED" }` -> 走鉴权通知回门禁。
    route("GET /api/configs/file", (): Response =>
      Response.json({
        ok: false,
        code: "SESSION_EXPIRED",
        error: "expired",
      }));
    await resolveWithFakeTimers(store.getState().selectFile("cron.json"));
    expect(store.getState().loading).toBeFalse();
    expect(store.getState().errorBanner).toBeNull();
    expect(useMiniAppStore.getState().gateState).toBe("password");

    // 4) 单文件切换遇到 401 抛错 -> 走 handleConfigLoadError 的 notifyMiniAppIfAuthError 早退。
    useMiniAppStore.setState({ gateState: "unlocked" });
    seedTestMiniAppSession("c".repeat(64), Date.now() + 600_000);
    route("GET /api/configs/file", (): Response =>
      Response.json({ code: "SESSION_EXPIRED", error: "expired" }, { status: 401 }));
    await resolveWithFakeTimers(store.getState().selectScope("static"));
    expect(store.getState().loading).toBeFalse();
    expect(store.getState().errorBanner).toBeNull();
    expect(useMiniAppStore.getState().gateState).toBe("password");
  });

  test("目录+文件及单文件并发加载的过期序号（含成功与抛错）被安全丢弃", async (): Promise<void> => {
    const store: MiniAppConfigsStore = createConfigsStore();

    // 1) 两次并发 loadInitialCatalogAndFile：第一次晚到返回旧内容时被丢弃。
    const staleCatalog = createDeferred<Response>();
    const staleFile = createDeferred<Response>();
    let listCall: number = 0;
    let fileCall: number = 0;
    route("GET /api/configs", (): Promise<Response> | Response => {
      listCall += 1;
      return listCall === 1 ? staleCatalog.promise : Response.json(makeCatalogResponse(true));
    });
    route("GET /api/configs/file", (): Promise<Response> | Response => {
      fileCall += 1;
      return fileCall === 1
        ? staleFile.promise
        : Response.json({ ok: true, scope: "dynamic", fileName: "ad_detect.json", exists: true, content: '{"fresh":1}' });
    });

    const firstLoad: Promise<void> = store.getState().loadInitialCatalogAndFile();
    await yieldImmediate();
    const secondLoad: Promise<void> = store.getState().loadInitialCatalogAndFile();
    await resolveWithFakeTimers(secondLoad);
    expect(store.getState().loadedContent).toBe('{"fresh":1}');

    staleCatalog.resolve(Response.json(makeCatalogResponse(false)));
    staleFile.resolve(
      Response.json({ ok: true, scope: "dynamic", fileName: "ad_detect.json", exists: true, content: '{"stale":1}' })
    );
    await resolveWithFakeTimers(firstLoad);
    expect(store.getState().loadedContent).toBe('{"fresh":1}');

    // 2) 单文件切换竞态：先发出的 agent.json 晚于 mood.json 才成功返回 -> 被丢弃不覆盖 mood.json。
    const slowAgent = createDeferred<Response>();
    route("GET /api/configs/file", (url: URL): Promise<Response> | Response => {
      const name: string | null = url.searchParams.get("fileName");
      if (name === "agent.json") return slowAgent.promise;
      return Response.json({ ok: true, scope: "dynamic", fileName: "mood.json", exists: true, content: '{"moods":[]}' });
    });
    const agentReq: Promise<void> = store.getState().selectFile("agent.json");
    await yieldImmediate();
    await resolveWithFakeTimers(store.getState().selectFile("mood.json"));
    expect(store.getState().loadedContent).toBe('{"moods":[]}');

    slowAgent.resolve(
      Response.json({ ok: true, scope: "dynamic", fileName: "agent.json", exists: true, content: '{"stale":true}' })
    );
    await resolveWithFakeTimers(agentReq);
    expect(store.getState().loadedContent).toBe('{"moods":[]}');

    // 3) 单文件切换竞态抛错：旧请求失败晚到不设置 errorBanner，且若为鉴权错仍交由门禁处理。
    const slowCron = createDeferred<Response>();
    route("GET /api/configs/file", (url: URL): Promise<Response> | Response => {
      const name: string | null = url.searchParams.get("fileName");
      if (name === "cron.json") return slowCron.promise;
      return Response.json({ ok: true, scope: "dynamic", fileName: "stickers.json", exists: true, content: '{"packs":[]}' });
    });
    const cronReq: Promise<void> = store.getState().selectFile("cron.json");
    await yieldImmediate();
    await resolveWithFakeTimers(store.getState().selectFile("stickers.json"));
    slowCron.reject(new Error("stale network failure"));
    await resolveWithFakeTimers(cronReq);
    expect(store.getState().errorBanner).toBeNull();
    expect(store.getState().loadedContent).toBe('{"packs":[]}');
  });

  test("refreshCurrentConfig、closeFileMenu、跨分组选文件与弹窗确认后状态竞态守卫", async (): Promise<void> => {
    const store: MiniAppConfigsStore = createConfigsStore();
    store.setState({
      loading: false,
      scope: "dynamic",
      selectedDynamicFile: "ad_detect.json",
      loadedContent: '{"a":1}',
      draftContent: '{"a":1}',
    });

    // toggleFileMenu 与 closeFileMenu（展开 -> 关闭 -> 重复关闭幂等）
    store.getState().toggleFileMenu();
    expect(store.getState().fileMenuOpen).toBeTrue();
    store.getState().closeFileMenu();
    expect(store.getState().fileMenuOpen).toBeFalse();
    store.getState().closeFileMenu();
    expect(store.getState().fileMenuOpen).toBeFalse();

    // 同分组切同分组、跨分组选不归属的文件直接返回，不发请求。
    const callsBeforeGuards: number = fetchCalls.length;
    store.setState({ fileMenuOpen: true });
    await store.getState().selectScope("dynamic");
    expect(store.getState().fileMenuOpen).toBeFalse();
    await store.getState().selectFile("bot.json");
    expect(fetchCalls.length).toBe(callsBeforeGuards);

    // 动作在途时 refreshCurrentConfig / selectScope 早退。
    store.setState({ saving: true });
    await store.getState().refreshCurrentConfig();
    await store.getState().selectScope("static");
    expect(fetchCalls.length).toBe(callsBeforeGuards);
    store.setState({ saving: false });

    // refreshCurrentConfig：未修改直接重拉目录与当前文件。
    route("GET /api/configs", (): Response => Response.json(makeCatalogResponse(true)));
    route("GET /api/configs/file", (): Response =>
      Response.json({ ok: true, scope: "dynamic", fileName: "ad_detect.json", exists: true, content: '{"a":2}' }));
    await resolveWithFakeTimers(store.getState().refreshCurrentConfig());
    expect(store.getState().loadedContent).toBe('{"a":2}');

    // 脏草稿下 refreshCurrentConfig 取消丢弃 -> 不发起请求。
    const callsBeforeCancel: number = fetchCalls.length;
    store.setState({ draftContent: '{"dirty":true}' });
    const cancelRefresh: Promise<void> = store.getState().refreshCurrentConfig();
    useMiniAppStore.getState().resolveConfirm(false);
    await cancelRefresh;
    expect(fetchCalls.length).toBe(callsBeforeCancel);

    // 脏草稿下确认期间变为 in-flight：refreshCurrentConfig / selectScope / selectFile 均在确认后二次守卫早退。
    const raceRefresh: Promise<void> = store.getState().refreshCurrentConfig();
    store.setState({ saving: true });
    useMiniAppStore.getState().resolveConfirm(true);
    await raceRefresh;

    store.setState({ saving: false });
    const raceScope: Promise<void> = store.getState().selectScope("static");
    store.setState({ saving: true });
    useMiniAppStore.getState().resolveConfirm(true);
    await raceScope;

    store.setState({ saving: false });
    const raceFile: Promise<void> = store.getState().selectFile("mood.json");
    store.setState({ saving: true });
    useMiniAppStore.getState().resolveConfirm(true);
    await raceFile;
    expect(fetchCalls.length).toBe(callsBeforeCancel);
  });
});

describe("store/configsPersistence 格式化、还原、保存与服务重启异常分支", (): void => {
  test("formatDraft 与 resetDraft 覆盖空白 JSON、无改动清横幅及序号作废后的 finally 复位", async (): Promise<void> => {
    const store: MiniAppConfigsStore = createConfigsStore();
    store.setState({
      loading: false,
      loadedContent: '{"ok":true}',
      draftContent: "   ",
    });

    // 1) formatDraft 空白草稿 -> emptyJsonError 横幅与 warning Toast。
    await resolveWithFakeTimers(store.getState().formatDraft());
    expect(store.getState().errorBanner).toBe(zh.configs.emptyJsonError);
    expect(useMiniAppStore.getState().toastTone).toBe("warning");
    expect(store.getState().formatting).toBeFalse();

    // 2) resetDraft 无未保存改动时同步清除残留错误横幅，不进入 resetting 窗口。
    store.setState({ draftContent: '{"ok":true}', errorBanner: "stale banner" });
    await store.getState().resetDraft();
    expect(store.getState().errorBanner).toBeNull();
    expect(store.getState().resetting).toBeFalse();
    // 已无横幅时再次调用直接返回。
    await store.getState().resetDraft();
    expect(store.getState().errorBanner).toBeNull();

    // 3) formatDraft 在等待最短动效窗口期间被 loadInitialCatalogAndFile 作废序号 -> finally 将 formatting 复位。
    route("GET /api/configs", (): Response => Response.json(makeCatalogResponse(true)));
    route("GET /api/configs/file", (): Response =>
      Response.json({ ok: true, scope: "dynamic", fileName: "ad_detect.json", exists: true, content: '{"reloaded":1}' }));
    store.setState({ draftContent: '{"a":1}', loadedContent: '{"a":0}' });
    const supersededFormat: Promise<void> = store.getState().formatDraft();
    expect(store.getState().formatting).toBeTrue();
    const reloadAfterFormat: Promise<void> = store.getState().loadInitialCatalogAndFile();
    await resolveWithFakeTimers(supersededFormat);
    await resolveWithFakeTimers(reloadAfterFormat);
    expect(store.getState().formatting).toBeFalse();
    expect(store.getState().draftContent).toBe('{"reloaded":1}');

    // 4) resetDraft 在等待最短动效窗口期间被 loadInitialCatalogAndFile 作废序号 -> finally 将 resetting 复位。
    store.setState({ draftContent: '{"modified":2}', loadedContent: '{"reloaded":1}' });
    const supersededReset: Promise<void> = store.getState().resetDraft();
    expect(store.getState().resetting).toBeTrue();
    const reloadAfterReset: Promise<void> = store.getState().loadInitialCatalogAndFile();
    await resolveWithFakeTimers(supersededReset);
    await resolveWithFakeTimers(reloadAfterReset);
    expect(store.getState().resetting).toBeFalse();
    expect(store.getState().draftContent).toBe('{"reloaded":1}');
  });

  test("saveCurrentConfig 覆盖空白草稿拒绝，以及 HTTP 200 !ok 的业务校验失败、无 code 回退与鉴权重定向", async (): Promise<void> => {
    const store: MiniAppConfigsStore = createConfigsStore();
    store.setState({
      loading: false,
      scope: "dynamic",
      selectedDynamicFile: "ad_detect.json",
      fileExists: true,
      loadedContent: '{"old":1}',
      draftContent: "  \n ",
    });

    // 1) 空白草稿直接拦截，不发保存请求。
    await store.getState().saveCurrentConfig();
    expect(store.getState().errorBanner).toBe(zh.configs.emptyJsonError);
    expect(useMiniAppStore.getState().toastTone).toBe("danger");
    expect(fetchCalls).toEqual([]);

    // 2) HTTP 200 `{ ok: false, code, error }` 非鉴权失败。
    store.setState({ draftContent: '{"next":1}', errorBanner: null });
    route("POST /api/configs/save", (): Response =>
      Response.json({
        ok: false,
        code: "CONFIG_VALIDATION_FAILED",
        error: "missing field",
      }));
    await resolveWithFakeTimers(store.getState().saveCurrentConfig());
    expect(store.getState().saving).toBeFalse();
    expect(store.getState().errorBanner).toBe(
      zh.serverNotice("CONFIG_VALIDATION_FAILED", {
        fileName: "ad_detect.json",
        errorDetail: "missing field",
      })
    );
    expect(useMiniAppStore.getState().toastTone).toBe("danger");

    // 3) HTTP 200 `{ ok: false, error }`（无 code，走 error 回退分支）。
    route("POST /api/configs/save", (): Response =>
      Response.json({
        ok: false,
        error: "schema mismatch",
      }));
    await resolveWithFakeTimers(store.getState().saveCurrentConfig());
    expect(store.getState().saving).toBeFalse();
    expect(store.getState().errorBanner).toBe(
      zh.serverNotice("schema mismatch", { fileName: "ad_detect.json" })
    );

    // 4) HTTP 200 `{ ok: false, code: "SESSION_EXPIRED" }` -> 走鉴权分类并退回密码门禁。
    route("POST /api/configs/save", (): Response =>
      Response.json({
        ok: false,
        code: "SESSION_EXPIRED",
        error: "expired",
      }));
    await resolveWithFakeTimers(store.getState().saveCurrentConfig());
    expect(store.getState().saving).toBeFalse();
    expect(store.getState().errorBanner).toBeNull();
    expect(useMiniAppStore.getState().gateState).toBe("password");
  });

  test("静态配置保存后的服务重启覆盖 !ok 业务失败、!ok 鉴权失败与 401 异常捕获重认证", async (): Promise<void> => {
    const store: MiniAppConfigsStore = createConfigsStore();

    const saveAndConfirmRestart = async (
      draft: string,
      restartHandler: RouteHandler
    ): Promise<void> => {
      store.setState({
        loading: false,
        scope: "static",
        selectedStaticFile: "bot.json",
        fileExists: true,
        loadedContent: '{"v":0}',
        draftContent: draft,
        errorBanner: null,
      });
      route("POST /api/configs/save", (): Response =>
        Response.json({
          ok: true,
          scope: "static",
          fileName: "bot.json",
          requiresRestart: true,
        }));
      route("POST /api/configs/restart", restartHandler);
      const pending: Promise<void> = store.getState().saveCurrentConfig();
      await flushFakeTimersUntil(
        (): boolean => useMiniAppStore.getState().confirmModal !== null
      );
      useMiniAppStore.getState().resolveConfirm(true);
      await resolveWithFakeTimers(pending);
    };

    // 1) 重启接口返回 HTTP 200 `{ ok: false, code: "SERVICE_RESTART_FAILED" }`。
    await saveAndConfirmRestart('{"v":1}', (): Response =>
      Response.json({
        ok: false,
        code: "SERVICE_RESTART_FAILED",
        error: "exit 1",
      }));
    expect(store.getState().restarting).toBeFalse();
    expect(store.getState().errorBanner).toBe(
      zh.serverNotice("SERVICE_RESTART_FAILED", { errorDetail: "exit 1" })
    );
    expect(useMiniAppStore.getState().toastTone).toBe("danger");

    // 2) 重启接口返回 HTTP 200 `{ ok: false, code: "SESSION_EXPIRED" }`。
    await saveAndConfirmRestart('{"v":2}', (): Response =>
      Response.json({
        ok: false,
        code: "SESSION_EXPIRED",
        error: "expired",
      }));
    expect(store.getState().restarting).toBeFalse();
    expect(store.getState().errorBanner).toBeNull();
    expect(useMiniAppStore.getState().gateState).toBe("password");

    // 3) 重启接口抛出 HTTP 401 `SESSION_EXPIRED` -> catch 命中 notifyMiniAppIfAuthError 早退。
    useMiniAppStore.setState({ gateState: "unlocked" });
    seedTestMiniAppSession("d".repeat(64), Date.now() + 600_000);
    await saveAndConfirmRestart('{"v":3}', (): Response =>
      Response.json({ code: "SESSION_EXPIRED", error: "expired" }, { status: 401 }));
    expect(store.getState().restarting).toBeFalse();
    expect(store.getState().errorBanner).toBeNull();
    expect(useMiniAppStore.getState().gateState).toBe("password");
  });
});
