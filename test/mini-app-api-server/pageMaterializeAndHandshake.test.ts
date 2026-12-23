/**
 * Mini App 单页打包产物物化 fail-closed 防御与登录握手生命周期边界测试：
 * - `auth/handshake.ts`：Ed25519 生成失败清零 holder、过期握手清扫、畸形 `handshakeId` 拒绝；
 * - `handlers/page.ts`：密钥生成异常、非 32 字节公钥、临时静态服 404 / 资源非 2xx、缺失或残留占位符 fail-closed、
 *   物化途中服务端重启轮换签名密钥、并发单飞共享与 `GET`/`HEAD` 500 退避响应。
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import indexHtml from "../../packages/mini-app-frontend/index.html";
import {
  buildSignedTestInitData,
  installMiniAppTestDiskIOMock,
  resetMiniAppTestDiskIOState,
} from "../helpers/miniAppInitData";

installMiniAppTestDiskIOMock();

const {
  miniAppAuthHandshakes,
  miniAppBundledAssetsHolder,
  miniAppBundledAssetsPromiseHolder,
  miniAppInFlightHandshakeIds,
  miniAppPasswordGuardHolder,
  miniAppRuntimeSigningKeyHolder,
} = await import("../../packages/cache/main/miniApp");
const { BOT_TOKEN, SUPER_ADMIN_USER_ID } = await import("../../packages/config/bot");
const {
  MINI_APP_INIT_DATA_HEADER,
  MINI_APP_PAGE_GATE_COOKIE_NAME,
  MINI_APP_PASSWORD_LOCKOUT_MS,
  MINI_APP_PASSWORD_MAX_ATTEMPTS,
  MINI_APP_PRECHECK_PROBE_QUERY_PARAM,
  MINI_APP_SESSION_HEADER,
} = await import("../../packages/consts/miniApp/auth");
const { MINI_APP_REJECT_HTML_PATH } = await import("../../packages/consts/paths");
const {
  MINI_APP_HANDSHAKE_TTL_MS,
  MINI_APP_INVALID_HANDSHAKE_CODE,
  MINI_APP_SERVER_SIGNING_PUBLIC_KEY_PLACEHOLDER,
} = await import("../../packages/consts/miniAppCrypto");
const { logger } = await import("../../packages/infra/logger");
const {
  acquireMiniAppAuthHandshake,
  clearMiniAppRuntimeSigningKeyPair,
  ensureMiniAppRuntimeSigningKeyPair,
  issueMiniAppAuthHandshake,
} = await import("../../packages/mini-app-api-server/auth/handshake");
const {
  clearAllMiniAppAuthSessions,
  revokeOtherMiniAppAuthSessions,
} = await import("../../packages/mini-app-api-server/auth/sessionLifecycle");
const {
  handleGetMiniAppPageRoute,
  materializeBundledMiniAppAssets,
} = await import("../../packages/mini-app-api-server/handlers/page");
const {
  startMiniAppServer,
  stopMiniAppServer,
} = await import("../../packages/mini-app-api-server/server/serve");
const { dispatchRawMiniAppTestRequest } = await import("../helpers/miniAppRequest");

const originalFetch: typeof fetch = globalThis.fetch;

/**
 * 构造已签名的超级管理员页面入口请求。
 * @param method HTTP 请求方法。
 * @returns 带合法 `X-Telegram-Init-Data` 与回环地址的 `Request`。
 */
function buildAuthorizedPageRequest(method: "GET" | "HEAD" = "GET"): Request {
  const initData: string = buildSignedTestInitData({
    botToken: BOT_TOKEN,
    authDate: Math.floor(Date.now() / 1_000),
    user: { id: SUPER_ADMIN_USER_ID, first_name: "SuperAdmin", username: "super_admin" },
  });
  return new Request("http://127.0.0.1:3000/", {
    method,
    headers: { [MINI_APP_INIT_DATA_HEADER]: initData },
  });
}

afterEach(async (): Promise<void> => {
  globalThis.fetch = originalFetch;
  await stopMiniAppServer();
  clearMiniAppRuntimeSigningKeyPair();
  miniAppBundledAssetsHolder.current = null;
  miniAppBundledAssetsPromiseHolder.current = null;
  miniAppPasswordGuardHolder.current = null;
  miniAppAuthHandshakes.clear();
  miniAppInFlightHandshakeIds.clear();
  resetMiniAppTestDiskIOState();
});

describe("Mini App 握手生命周期与页面物化 fail-closed 边界", () => {
  test("auth/handshake：Ed25519 生成失败立即清空 holder 以便后续恢复，过期握手被清扫，畸形 handshakeId 被拒绝", async () => {
    // 1. generateKey 首次抛错时清空 miniAppRuntimeSigningKeyHolder.current，后续重试正常生成新密钥对。
    const genSpy = spyOn(globalThis.crypto.subtle, "generateKey").mockRejectedValueOnce(
      new Error("simulated ed25519 failure")
    );
    try {
      await expect(ensureMiniAppRuntimeSigningKeyPair()).rejects.toThrow(
        "simulated ed25519 failure"
      );
      expect(miniAppRuntimeSigningKeyHolder.current).toBeNull();
    } finally {
      genSpy.mockRestore();
    }

    const recovered = await ensureMiniAppRuntimeSigningKeyPair();
    expect(recovered.publicKeyBase64.length).toBeGreaterThan(0);
    expect(miniAppRuntimeSigningKeyHolder.current).not.toBeNull();

    // 2. 过期握手记录在下次签发或获取时被 purgeExpiredMiniAppAuthHandshakes 自动清理。
    const baseMs: number = 1_700_000_000_000;
    const oldOffer = await issueMiniAppAuthHandshake(baseMs);
    expect(oldOffer).not.toBeNull();
    expect(miniAppAuthHandshakes.has(oldOffer!.handshakeId)).toBeTrue();

    const freshOffer = await issueMiniAppAuthHandshake(baseMs + MINI_APP_HANDSHAKE_TTL_MS);
    expect(freshOffer).not.toBeNull();
    expect(miniAppAuthHandshakes.has(oldOffer!.handshakeId)).toBeFalse();
    expect(miniAppAuthHandshakes.has(freshOffer!.handshakeId)).toBeTrue();

    // 3. 畸形 handshakeId 在进入查表与在途锁前直接返回 null。
    expect(acquireMiniAppAuthHandshake("not-a-valid-hex-id", baseMs + MINI_APP_HANDSHAKE_TTL_MS)).toBeNull();
    expect(acquireMiniAppAuthHandshake("", baseMs + MINI_APP_HANDSHAKE_TTL_MS)).toBeNull();
  });

  test("auth/handshake：异步签发窗口内发生清空、吊销、锁定或停机时拒绝回填陈旧握手记录", async () => {
    const baseMs: number = 1_700_000_000_000;
    const originalGenerateKey: typeof crypto.subtle.generateKey =
      crypto.subtle.generateKey.bind(crypto.subtle);
    const originalSign: typeof crypto.subtle.sign = crypto.subtle.sign.bind(crypto.subtle);
    const buildPrecheckRequest = (extraHeaders?: Readonly<Record<string, string>>): Request => {
      const initData: string = buildSignedTestInitData({
        botToken: BOT_TOKEN,
        authDate: Math.floor(Date.now() / 1_000),
        user: { id: SUPER_ADMIN_USER_ID, first_name: "SuperAdmin", username: "super_admin" },
      });
      return new Request("http://127.0.0.1:3000/api/auth/precheck", {
        method: "GET",
        headers: {
          [MINI_APP_INIT_DATA_HEADER]: initData,
          ...extraHeaders,
        },
      });
    };

    // 1. X25519 密钥生成途中触发 clearMiniAppRuntimeSigningKeyPair -> 返回 null 且不写入缓存。
    await ensureMiniAppRuntimeSigningKeyPair();
    const genClearSpy = spyOn(crypto.subtle, "generateKey").mockImplementationOnce((async (
      ...args: Parameters<typeof crypto.subtle.generateKey>
    ): Promise<CryptoKey | CryptoKeyPair> => {
      const keyPair: CryptoKey | CryptoKeyPair = await originalGenerateKey(...args);
      clearMiniAppRuntimeSigningKeyPair();
      return keyPair;
    }) as typeof crypto.subtle.generateKey);
    try {
      expect(await issueMiniAppAuthHandshake(baseMs)).toBeNull();
      expect(miniAppAuthHandshakes.size).toBe(0);
    } finally {
      genClearSpy.mockRestore();
    }

    // 2. Ed25519 签名途中触发 revokeOtherMiniAppAuthSessions（签名密钥句柄未变，仅推进吊销代际）-> 丢弃握手，precheck 返回 503 并清除门禁 Cookie。
    await ensureMiniAppRuntimeSigningKeyPair();
    const revokeDuringSignSpy = spyOn(crypto.subtle, "sign").mockImplementationOnce(
      async (...args: Parameters<typeof crypto.subtle.sign>): Promise<ArrayBuffer> => {
        const sig: ArrayBuffer = await originalSign(...args);
        revokeOtherMiniAppAuthSessions("", baseMs);
        return sig;
      }
    );
    try {
      const res: Response = await dispatchRawMiniAppTestRequest(
        buildPrecheckRequest({ Cookie: `${MINI_APP_PAGE_GATE_COOKIE_NAME}=stale-gate-token` })
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        ok: false,
        code: MINI_APP_INVALID_HANDSHAKE_CODE,
        error: MINI_APP_INVALID_HANDSHAKE_CODE,
      });
      expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
      expect(miniAppAuthHandshakes.size).toBe(0);
    } finally {
      revokeDuringSignSpy.mockRestore();
    }

    // 3. Ed25519 签名途中触发防爆破锁定 + clearAllMiniAppAuthSessions -> 丢弃握手，precheck 返回 403 PASSWORD_LOCKED 且清除门禁 Cookie。
    await ensureMiniAppRuntimeSigningKeyPair();
    const lockoutDuringSignSpy = spyOn(crypto.subtle, "sign").mockImplementationOnce(
      async (...args: Parameters<typeof crypto.subtle.sign>): Promise<ArrayBuffer> => {
        const sig: ArrayBuffer = await originalSign(...args);
        miniAppPasswordGuardHolder.current = {
          userId: SUPER_ADMIN_USER_ID,
          failedAttempts: MINI_APP_PASSWORD_MAX_ATTEMPTS,
          lockedUntil: Date.now() + MINI_APP_PASSWORD_LOCKOUT_MS,
        };
        clearAllMiniAppAuthSessions();
        return sig;
      }
    );
    try {
      const res: Response = await dispatchRawMiniAppTestRequest(buildPrecheckRequest());
      expect(res.status).toBe(403);
      const body: Readonly<Record<string, unknown>> =
        (await res.json()) as Readonly<Record<string, unknown>>;
      expect(body.code).toBe("PASSWORD_LOCKED");
      expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
      expect(miniAppAuthHandshakes.size).toBe(0);
    } finally {
      lockoutDuringSignSpy.mockRestore();
      miniAppPasswordGuardHolder.current = null;
    }

    // 4. Ed25519 签名途中触发 stopMiniAppServer() -> 丢弃握手且停机后缓存与签名密钥保持清空。
    const server = startMiniAppServer({
      url: "https://miniapp.example.com",
      host: "127.0.0.1",
      port: 0,
      password: "handshake-stop-race-password-123",
    });
    expect(server).not.toBeNull();
    await ensureMiniAppRuntimeSigningKeyPair();
    const stopDuringSignSpy = spyOn(crypto.subtle, "sign").mockImplementationOnce(
      async (...args: Parameters<typeof crypto.subtle.sign>): Promise<ArrayBuffer> => {
        const sig: ArrayBuffer = await originalSign(...args);
        await stopMiniAppServer();
        return sig;
      }
    );
    try {
      expect(await issueMiniAppAuthHandshake(baseMs)).toBeNull();
      expect(miniAppAuthHandshakes.size).toBe(0);
      expect(miniAppRuntimeSigningKeyHolder.current).toBeNull();
    } finally {
      stopDuringSignSpy.mockRestore();
    }

    // 5. 签名途中仅替换签名密钥 Promise 引用（未改代际计数）同样被 Promise 身份比对拦截。
    const initialPair = await ensureMiniAppRuntimeSigningKeyPair();
    const replaceHolderSpy = spyOn(crypto.subtle, "sign").mockImplementationOnce(
      async (...args: Parameters<typeof crypto.subtle.sign>): Promise<ArrayBuffer> => {
        const sig: ArrayBuffer = await originalSign(...args);
        miniAppRuntimeSigningKeyHolder.current = Promise.resolve(initialPair);
        return sig;
      }
    );
    try {
      expect(await issueMiniAppAuthHandshake(baseMs)).toBeNull();
      expect(miniAppAuthHandshakes.size).toBe(0);
    } finally {
      replaceHolderSpy.mockRestore();
    }
  });

  test("handlers/page：密钥生成失败或公钥非 32 字节时物化返回 null，GET/HEAD 入口返回 500", async () => {
    const errorSpy = spyOn(logger, "error").mockImplementation((): void => {});
    try {
      // 1. 运行期 Ed25519 生成失败 -> 物化失败，GET 返回 500 JSON，HEAD 返回 500 空体。
      const genSpy = spyOn(globalThis.crypto.subtle, "generateKey").mockRejectedValue(
        new Error("keygen unavailable")
      );
      try {
        expect(await materializeBundledMiniAppAssets(indexHtml)).toBeNull();
        expect(miniAppBundledAssetsHolder.current).toBeNull();

        const getRes: Response = await handleGetMiniAppPageRoute(
          buildAuthorizedPageRequest("GET"),
          indexHtml,
          false
        );
        expect(getRes.status).toBe(500);
        expect(await getRes.json()).toEqual({ error: "Internal server error" });

        const headRes: Response = await handleGetMiniAppPageRoute(
          buildAuthorizedPageRequest("HEAD"),
          indexHtml,
          true
        );
        expect(headRes.status).toBe(500);
        expect(await headRes.text()).toBe("");
      } finally {
        genSpy.mockRestore();
      }

      // 2. holder 持有非 32 字节（仅 3 字节）的畸形公钥 -> 拒绝物化并记错。
      const validPair = await ensureMiniAppRuntimeSigningKeyPair();
      miniAppRuntimeSigningKeyHolder.current = Promise.resolve({
        privateKey: validPair.privateKey,
        publicKeyBase64: "AAAA",
      });
      expect(await materializeBundledMiniAppAssets(indexHtml)).toBeNull();
      expect(miniAppBundledAssetsHolder.current).toBeNull();
      expect(errorSpy).toHaveBeenCalledWith(
        "Cannot materialize Mini App bundle without a valid Ed25519 signing public key."
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("handlers/page：覆盖临时服务器 404 回退、资源拉取失败、占位符缺失/残留、重启竞态与拉取异常 fail-closed", async () => {
    const errorSpy = spyOn(logger, "error").mockImplementation((): void => {});
    try {
      // 1. 临时服务器未知路径触发 404 fallback 且入口 HTML 非 2xx 时返回 null。
      let fallbackStatus: number = 0;
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        const url: URL = input instanceof URL ? input : new URL(String(input));
        const probeRes: Response = await originalFetch(new URL("/unknown-probe", url.origin));
        fallbackStatus = probeRes.status;
        return probeRes;
      }) as typeof fetch;
      expect(await materializeBundledMiniAppAssets(indexHtml)).toBeNull();
      expect(fallbackStatus).toBe(404);

      // 2. 入口 HTML 引用的打包资源返回非 2xx 时返回 null。
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        const url: URL = input instanceof URL ? input : new URL(String(input));
        if (url.pathname === "/_bundle") {
          return new Response('<script src="/missing.js"></script>', {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;
      expect(await materializeBundledMiniAppAssets(indexHtml)).toBeNull();

      // 3. JS 产物不包含公钥占位符时 fail-closed 返回 null。
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        const url: URL = input instanceof URL ? input : new URL(String(input));
        if (url.pathname === "/_bundle") {
          return new Response('<script src="/app.js"></script><link href="/app.css">', {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        if (url.pathname === "/app.js") {
          return new Response("console.log('no-placeholder');", {
            status: 200,
            headers: { "Content-Type": "application/javascript" },
          });
        }
        return new Response("body{}", {
          status: 200,
          headers: { "Content-Type": "text/css" },
        });
      }) as typeof fetch;
      expect(await materializeBundledMiniAppAssets(indexHtml)).toBeNull();
      expect(errorSpy).toHaveBeenCalledWith(
        "Bundled Mini App JS assets did not contain the Ed25519 signing public key placeholder."
      );

      // 4. 替换后若仍残留占位符（安全守卫命中）时 fail-closed 返回 null 且不写入缓存。
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        const url: URL = input instanceof URL ? input : new URL(String(input));
        if (url.pathname === "/_bundle") {
          return new Response('<script src="/retained.js"></script>', {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        return new Response(`const k = "${MINI_APP_SERVER_SIGNING_PUBLIC_KEY_PLACEHOLDER}";`, {
          status: 200,
          headers: { "Content-Type": "text/javascript" },
        });
      }) as typeof fetch;
      const originalIncludes: (searchString: string, position?: number) => boolean =
        String.prototype.includes;
      const includesSpy = spyOn(String.prototype, "includes").mockImplementation(function(
        this: string,
        searchString: string,
        position?: number
      ): boolean {
        if (
          searchString === MINI_APP_SERVER_SIGNING_PUBLIC_KEY_PLACEHOLDER &&
          this.startsWith('const k = "')
        ) {
          return true;
        }
        return originalIncludes.call(this, searchString, position);
      });
      try {
        expect(await materializeBundledMiniAppAssets(indexHtml)).toBeNull();
        expect(miniAppBundledAssetsHolder.current).toBeNull();
      } finally {
        includesSpy.mockRestore();
      }

      // 5. 物化途中发生服务端停启切换（签名密钥 holder 变更）时丢弃陈旧物化产物，不写入缓存。
      const restartedGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
        const url: URL = input instanceof URL ? input : new URL(String(input));
        if (url.pathname === "/_bundle") {
          return new Response('<script src="/race.js"></script>', {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        clearMiniAppRuntimeSigningKeyPair();
        restartedGate.resolve();
        return new Response(`const k = "${MINI_APP_SERVER_SIGNING_PUBLIC_KEY_PLACEHOLDER}";`, {
          status: 200,
          headers: { "Content-Type": "text/javascript" },
        });
      }) as typeof fetch;
      const [firstRace, secondRace] = await Promise.allSettled([
        materializeBundledMiniAppAssets(indexHtml),
        materializeBundledMiniAppAssets(indexHtml),
      ]);
      await restartedGate.promise;
      expect(firstRace).toEqual({ status: "fulfilled", value: null });
      expect(secondRace).toEqual({ status: "fulfilled", value: null });
      expect(miniAppBundledAssetsHolder.current).toBeNull();

      // 6. 物化期间 fetch 抛错时捕获记录并返回 null，同时清理在途单飞句柄。
      globalThis.fetch = (async (): Promise<never> => {
        throw new Error("simulated bundle fetch error");
      }) as unknown as typeof fetch;
      expect(await materializeBundledMiniAppAssets(indexHtml)).toBeNull();
      expect(miniAppBundledAssetsPromiseHolder.current).toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("reject.html 门禁探测使用 ?probe=1 跳过一次性 X25519 握手签发，且拒绝含明文 sessionKey 的存储会话", async () => {
    const nowSec: number = Math.floor(Date.now() / 1_000);
    const validSuperInit: string = buildSignedTestInitData({
      botToken: BOT_TOKEN,
      authDate: nowSec,
      user: { id: SUPER_ADMIN_USER_ID, first_name: "SuperAdmin", username: "super_admin" },
    });
    const nonAdminInit: string = buildSignedTestInitData({
      botToken: BOT_TOKEN,
      authDate: nowSec,
      user: { id: SUPER_ADMIN_USER_ID + 777, first_name: "Intruder", username: "intruder_user" },
    });

    // 1. 冷启动无活跃会话时，GET /api/auth/precheck?probe=1 正常下发门禁 Cookie，不生成也不入表临时 X25519 握手。
    const genKeySpy = spyOn(crypto.subtle, "generateKey");
    try {
      const probeRes: Response = await dispatchRawMiniAppTestRequest(
        new Request(
          `http://127.0.0.1:3000/api/auth/precheck?${MINI_APP_PRECHECK_PROBE_QUERY_PARAM}=1`,
          {
            method: "GET",
            headers: { [MINI_APP_INIT_DATA_HEADER]: validSuperInit },
          }
        )
      );
      expect(probeRes.status).toBe(200);
      expect(probeRes.headers.get("set-cookie")).toContain(`${MINI_APP_PAGE_GATE_COOKIE_NAME}=`);
      const probeBody = (await probeRes.json()) as Record<string, unknown>;
      expect(probeBody.ok).toBeTrue();
      expect("handshake" in probeBody).toBeFalse();
      expect(miniAppAuthHandshakes.size).toBe(0);
      expect(genKeySpy).not.toHaveBeenCalled();
    } finally {
      genKeySpy.mockRestore();
    }

    // 2. 非超级管理员请求 ?probe=1 仍按 fail-closed 拒绝并清除旧门禁 Cookie，不写握手缓存。
    const nonAdminProbeRes: Response = await dispatchRawMiniAppTestRequest(
      new Request(
        `http://127.0.0.1:3000/api/auth/precheck?${MINI_APP_PRECHECK_PROBE_QUERY_PARAM}=1`,
        {
          method: "GET",
          headers: {
            [MINI_APP_INIT_DATA_HEADER]: nonAdminInit,
            Cookie: `${MINI_APP_PAGE_GATE_COOKIE_NAME}=stale-token`,
          },
        }
      )
    );
    expect(nonAdminProbeRes.status).toBe(403);
    expect(((await nonAdminProbeRes.json()) as { readonly code?: string }).code).toBe(
      "FORBIDDEN_USER"
    );
    expect(nonAdminProbeRes.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(miniAppAuthHandshakes.size).toBe(0);

    // 3. 非严格 ?probe=1 参数（值非 1 或携带多余参数）回落常规预检，照常签发握手。
    for (const nonProbePath of [
      `/api/auth/precheck?${MINI_APP_PRECHECK_PROBE_QUERY_PARAM}=0`,
      `/api/auth/precheck?${MINI_APP_PRECHECK_PROBE_QUERY_PARAM}=1&extra=1`,
    ]) {
      miniAppAuthHandshakes.clear();
      const regularRes: Response = await dispatchRawMiniAppTestRequest(
        new Request(`http://127.0.0.1:3000${nonProbePath}`, {
          method: "GET",
          headers: { [MINI_APP_INIT_DATA_HEADER]: validSuperInit },
        })
      );
      expect(regularRes.status).toBe(200);
      const regularBody = (await regularRes.json()) as { readonly handshake?: unknown };
      expect(regularBody.handshake).toBeDefined();
      expect(miniAppAuthHandshakes.size).toBe(1);
    }

    // 4. reject.html 内联脚本实际请求 ./api/auth/precheck?probe=1，并清理含旧版 sessionKey 字段的会话元数据。
    const rejectHtml: string = await Bun.file(MINI_APP_REJECT_HTML_PATH).text();
    const scriptBody: string = rejectHtml.match(/<script>([\s\S]*?)<\/script>/u)?.[1] ?? "";
    const sessionKeyMatch: RegExpMatchArray | null = scriptBody.match(
      /const SESSION_STORAGE_KEY = "([^"]+)";/u
    );
    expect(sessionKeyMatch).not.toBeNull();
    const sessionStorageKey: string = sessionKeyMatch![1]!;
    const runner = new Function(
      "env",
      `const { window, document, navigator, location, fetch } = env;\nreturn ${scriptBody.trim()}`
    ) as (env: Record<string, unknown>) => Promise<void> | undefined;

    const sessionStore: Map<string, string> = new Map<string, string>([
      [
        sessionStorageKey,
        JSON.stringify({
          token: "a".repeat(64),
          expiresAt: Date.now() + 60_000,
          sessionKey: "b".repeat(64),
        }),
      ],
    ]);
    let capturedUrl: string = "";
    let capturedHeaders: Headers = new Headers();
    let reloaded: boolean = false;
    const mockLoc: Record<string, unknown> = {
      search: "",
      hash: "#tgWebAppData=user%3D1%26hash%3Dabc",
      host: "console.example.test",
      pathname: "/",
      reload: (): void => { reloaded = true; },
    };
    await runner({
      window: {
        Telegram: { WebApp: { initData: "" } },
        localStorage: { removeItem: (): void => {} },
        sessionStorage: {
          getItem: (key: string): string | null => sessionStore.get(key) ?? null,
          setItem: (key: string, val: string): void => { sessionStore.set(key, val); },
          removeItem: (key: string): void => { sessionStore.delete(key); },
        },
        location: mockLoc,
      },
      document: {
        readyState: "complete",
        title: "Zaako Console♡",
        documentElement: { lang: "en-US" },
        body: { dataset: {} },
        getElementById: (): null => null,
      },
      navigator: { languages: ["zh-CN"], language: "zh-CN" },
      location: mockLoc,
      fetch: async (url: string, init: RequestInit): Promise<Response> => {
        capturedUrl = url;
        capturedHeaders = new Headers(init.headers);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(reloaded).toBeTrue();
    expect(capturedUrl).toBe(`./api/auth/precheck?${MINI_APP_PRECHECK_PROBE_QUERY_PARAM}=1`);
    expect(capturedHeaders.get(MINI_APP_SESSION_HEADER)).toBeNull();
    expect(sessionStore.has(sessionStorageKey)).toBeFalse();
  });
});
