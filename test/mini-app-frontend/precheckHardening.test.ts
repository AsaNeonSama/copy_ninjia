/**
 * Mini App 前端首屏预检与 ECDH 登录安全加固专项测试：
 * - `#1`：`signatureMismatch` 遇到重启后旧前端包公钥不匹配时触发带 10 秒 `sessionStorage` 防环保护的单一 `location.reload()`；
 * - `#5`：Web Crypto API（`crypto.subtle` / `Ed25519` / `X25519`）缺失或不支持时拒绝重载并归一化为 `WEBCRYPTO_UNSUPPORTED` 三语提示；
 * - `api/authLogin.ts`：热缓存握手复用、预检确认会话有效短路、预检未下发可用握手拒绝（`INVALID_HANDSHAKE`）以及畸形加密 `200` 登录载荷 fail-closed 拒绝（`INVALID_ENCRYPTED_PAYLOAD`）。
 * 门禁预检序号化与重预检死锁回归见 `precheckGateSequencing.test.ts`。
 */

import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { loginMiniAppWithPassword } from "../../packages/mini-app-frontend/api/authLogin";
import { precheckMiniAppAccess } from "../../packages/mini-app-frontend/api/authPrecheck";
import {
  MINI_APP_SESSION_TTL_MS,
  MINI_APP_SIGNING_KEY_RELOAD_STORAGE_KEY,
  MINI_APP_SIGNING_KEY_RELOAD_WINDOW_MS,
} from "../../packages/mini-app-frontend/consts/miniApp";
import {
  MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE,
  MINI_APP_INVALID_HANDSHAKE_CODE,
  MINI_APP_LOGIN_RESPONSE_AAD,
  MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE,
} from "../../packages/mini-app-frontend/consts/miniAppCrypto";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import {
  clearMiniAppSessionToken,
  readMiniAppSessionToken,
} from "../../packages/mini-app-frontend/libs/credentials";
import { encryptMiniAppEnvelope } from "../../packages/mini-app-api-server/libs/crypto";
import {
  deriveMiniAppHandshakeKeys,
  generateMiniAppEd25519KeyPair,
  generateMiniAppX25519KeyPair,
  signMiniAppHandshakeOffer,
} from "../../packages/mini-app-api-server/libs/handshakeCrypto";
import { clearPendingMiniAppAuthHandshake } from "../../packages/mini-app-frontend/libs/handshakeCrypto";
import { useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import type {
  MiniAppAuthHandshakeOffer,
  MiniAppEncryptedLoginRequest,
} from "../../packages/mini-app-frontend/types/miniApp";
import {
  seedTestMiniAppSession,
  TEST_RUNTIME_SIGNING_KEY_PAIR,
  TEST_SESSION_KEY,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import {
  createMemoryStorage,
  installPrecheckTestEnvironment,
  precheckTestEnvironment,
  restorePrecheckTestEnvironment,
} from "./helpers/precheckTestEnvironment";
import type { MemoryStorage } from "./helpers/precheckTestEnvironment";

beforeEach(installPrecheckTestEnvironment);
afterEach(restorePrecheckTestEnvironment);

describe("Mini App 前端预检签名防环与 Web Crypto 可用性守卫", () => {
  test("#1 precheck 遇到签名公钥不匹配时触发带 10 秒防环的单一 location.reload()；无 sessionStorage 时跳过重载，有效预检后清除防环标记", async () => {
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "valid-superadmin-initdata" },
    };
    let reloadCount: number = 0;
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: {
        reload: (): void => {
          reloadCount += 1;
        },
      },
    });

    const otherServerPair = await generateMiniAppEd25519KeyPair();
    const xPair = await generateMiniAppX25519KeyPair();
    const mismatchedOfferWithoutSig: Omit<MiniAppAuthHandshakeOffer, "signature"> = {
      handshakeId: "0123456789abcdef0123456789abcdef",
      serverPublicKey: xPair.publicKeyBase64,
      expiresAt: Date.now() + 60_000,
    };
    const mismatchedOffer: MiniAppAuthHandshakeOffer = {
      ...mismatchedOfferWithoutSig,
      signature: await signMiniAppHandshakeOffer(otherServerPair.privateKey, mismatchedOfferWithoutSig),
    };
    precheckTestEnvironment.handler = (): Response =>
      Response.json({
        ok: true,
        ttlMs: MINI_APP_SESSION_TTL_MS,
        totpEnabled: false,
        authMode: "password",
        handshake: mismatchedOffer,
      });

    const firstMismatch = await precheckMiniAppAccess();
    expect(firstMismatch.ok).toBeFalse();
    if (!firstMismatch.ok) {
      expect(firstMismatch.diagnostics.code).toBe(MINI_APP_INVALID_HANDSHAKE_CODE);
    }
    expect(reloadCount).toBe(1);
    expect(precheckTestEnvironment.sessionStore.getItem(MINI_APP_SIGNING_KEY_RELOAD_STORAGE_KEY)).not.toBeNull();

    // 10 秒防环窗口内再次遇到 signatureMismatch 不再重复 reload。
    const secondMismatch = await precheckMiniAppAccess();
    expect(secondMismatch.ok).toBeFalse();
    expect(reloadCount).toBe(1);

    // 超过 10 秒防环窗口后再次遇到 signatureMismatch 允许重新触发一次 reload。
    precheckTestEnvironment.sessionStore.setItem(
      MINI_APP_SIGNING_KEY_RELOAD_STORAGE_KEY,
      String(Date.now() - MINI_APP_SIGNING_KEY_RELOAD_WINDOW_MS - 1)
    );
    const expiredWindowMismatch = await precheckMiniAppAccess();
    expect(expiredWindowMismatch.ok).toBeFalse();
    expect(reloadCount).toBe(2);

    // 防环标记为畸形非时间戳字符串或非正数时视作无有效标记，允许重新触发 reload。
    for (const malformedTs of ["not-a-number", "0", "-500", ""]) {
      precheckTestEnvironment.sessionStore.setItem(MINI_APP_SIGNING_KEY_RELOAD_STORAGE_KEY, malformedTs);
      const before: number = reloadCount;
      const malformedMismatch = await precheckMiniAppAccess();
      expect(malformedMismatch.ok).toBeFalse();
      expect(reloadCount).toBe(before + 1);
    }

    // 缺少 sessionStorage 时直接跳过 reload，避免无存储环境下死循环。
    Reflect.deleteProperty(globalThis, "sessionStorage");
    const beforeNoStorage: number = reloadCount;
    const noStorageMismatch = await precheckMiniAppAccess();
    expect(noStorageMismatch.ok).toBeFalse();
    expect(reloadCount).toBe(beforeNoStorage);

    // 恢复 sessionStorage 后若预检签发与当前注入公钥一致的合法握手，清除防环标记。
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: precheckTestEnvironment.sessionStore,
    });
    const validOfferWithoutSig: Omit<MiniAppAuthHandshakeOffer, "signature"> = {
      handshakeId: "fedcba9876543210fedcba9876543210",
      serverPublicKey: xPair.publicKeyBase64,
      expiresAt: Date.now() + 60_000,
    };
    const validOffer: MiniAppAuthHandshakeOffer = {
      ...validOfferWithoutSig,
      signature: await signMiniAppHandshakeOffer(TEST_RUNTIME_SIGNING_KEY_PAIR.privateKey, validOfferWithoutSig),
    };
    precheckTestEnvironment.handler = (): Response =>
      Response.json({
        ok: true,
        ttlMs: MINI_APP_SESSION_TTL_MS,
        totpEnabled: false,
        authMode: "password",
        handshake: validOffer,
      });
    const recovered = await precheckMiniAppAccess();
    expect(recovered.ok).toBeTrue();
    expect(precheckTestEnvironment.sessionStore.getItem(MINI_APP_SIGNING_KEY_RELOAD_STORAGE_KEY)).toBeNull();
  });

  test("#5 Web Crypto API 缺失或抛出 NotSupportedError 时不触发重载并归一化为 WEBCRYPTO_UNSUPPORTED 多语言提示", async () => {
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "valid-superadmin-initdata" },
    };
    let reloadCount: number = 0;
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: {
        reload: (): void => {
          reloadCount += 1;
        },
      },
    });
    const xPair = await generateMiniAppX25519KeyPair();
    const unsignedOffer: Omit<MiniAppAuthHandshakeOffer, "signature"> = {
      handshakeId: "abcdef0123456789abcdef0123456789",
      serverPublicKey: xPair.publicKeyBase64,
      expiresAt: Date.now() + 60_000,
    };
    const signedOffer: MiniAppAuthHandshakeOffer = {
      ...unsignedOffer,
      signature: await signMiniAppHandshakeOffer(TEST_RUNTIME_SIGNING_KEY_PAIR.privateKey, unsignedOffer),
    };
    precheckTestEnvironment.handler = (): Response =>
      Response.json({
        ok: true,
        ttlMs: MINI_APP_SESSION_TTL_MS,
        totpEnabled: false,
        authMode: "password",
        handshake: signedOffer,
      });

    const prevCryptoDesc: PropertyDescriptor | undefined =
      Reflect.getOwnPropertyDescriptor(globalThis, "crypto");
    try {
      // 1. crypto.subtle 完全缺失时直接阻断并进入 AccessDeniedPage（WEBCRYPTO_UNSUPPORTED）。
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: {},
      });
      await useMiniAppStore.getState().runAccessPrecheck();
      expect(useMiniAppStore.getState().gateState).toBe("denied");
      expect(useMiniAppStore.getState().deniedDiag?.code).toBe(MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE);
      expect(reloadCount).toBe(0);

      // 2. WebCrypto 导入 Ed25519 / X25519 抛出 NotSupportedError 时同样归一化为 WEBCRYPTO_UNSUPPORTED 且不重载。
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: {
          subtle: {
            importKey: async (): Promise<never> => {
              throw new DOMException("Ed25519 unsupported", "NotSupportedError");
            },
            verify: async (): Promise<never> => {
              throw new DOMException("Ed25519 unsupported", "NotSupportedError");
            },
            generateKey: async (): Promise<never> => {
              throw new DOMException("X25519 unsupported", "NotSupportedError");
            },
          },
        },
      });
      const unsupportedPrecheck = await precheckMiniAppAccess();
      expect(unsupportedPrecheck.ok).toBeFalse();
      if (!unsupportedPrecheck.ok) {
        expect(unsupportedPrecheck.diagnostics.code).toBe(MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE);
        expect(unsupportedPrecheck.diagnostics.error).toBe(MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE);
      }
      expect(reloadCount).toBe(0);
    } finally {
      if (prevCryptoDesc !== undefined) {
        Object.defineProperty(globalThis, "crypto", prevCryptoDesc);
      } else {
        Reflect.deleteProperty(globalThis, "crypto");
      }
    }

    for (const lang of ["zh", "en", "ja"] as const) {
      const notice: string = getMiniAppTranslations(lang).serverNotice(
        MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE
      );
      expect(notice.trim().length).toBeGreaterThan(0);
      expect(notice).not.toBe(MINI_APP_WEBCRYPTO_UNSUPPORTED_CODE);
    }
  });

  test("loginMiniAppWithPassword 覆盖热缓存握手复用、预检已解锁短路、缺失可用握手拒登与畸形加密 200 载荷 fail-closed", async () => {
    const validSessionToken: string = "d".repeat(64);
    const futureExpiresAt: number = Date.now() + MINI_APP_SESSION_TTL_MS;

    // 1. 热缓存握手复用：先执行 precheckMiniAppAccess 暂存握手，再调用 loginMiniAppWithPassword 时不再重复请求 precheck。
    {
      clearMiniAppSessionToken();
      clearPendingMiniAppAuthHandshake();
      let precheckCalls: number = 0;
      let loginCalls: number = 0;
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: wrapEncryptedTestFetch((url: URL): Response => {
          if (url.pathname === "/api/auth/precheck") {
            precheckCalls += 1;
            return Response.json({
              ok: true,
              ttlMs: MINI_APP_SESSION_TTL_MS,
              totpEnabled: false,
              authMode: "password",
              sessionValid: false,
            });
          }
          if (url.pathname === "/api/auth/login") {
            loginCalls += 1;
            return Response.json({
              ok: true,
              sessionToken: validSessionToken,
              sessionKey: TEST_SESSION_KEY,
              expiresAt: futureExpiresAt,
              ttlMs: MINI_APP_SESSION_TTL_MS,
            });
          }
          return Response.json({ error: "unhandled" }, { status: 404 });
        }),
      });

      const precheckRes = await precheckMiniAppAccess();
      expect(precheckRes.ok).toBeTrue();
      expect(precheckCalls).toBe(1);

      await loginMiniAppWithPassword("correct-secret", "password");
      expect(precheckCalls).toBe(1);
      expect(loginCalls).toBe(1);
      expect(readMiniAppSessionToken()).toBe(validSessionToken);
    }

    // 2. 登录中途预检确认 sessionValid: true 时直接短路返回，不发起 POST /api/auth/login。
    {
      clearPendingMiniAppAuthHandshake();
      seedTestMiniAppSession(validSessionToken, futureExpiresAt, TEST_SESSION_KEY);
      let precheckCalls: number = 0;
      let loginCalls: number = 0;
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: wrapEncryptedTestFetch((url: URL): Response => {
          if (url.pathname === "/api/auth/precheck") {
            precheckCalls += 1;
            return Response.json({
              ok: true,
              ttlMs: MINI_APP_SESSION_TTL_MS,
              totpEnabled: false,
              authMode: "password",
              sessionValid: true,
              sessionExpiresAt: futureExpiresAt,
            });
          }
          if (url.pathname === "/api/auth/login") {
            loginCalls += 1;
            return Response.json({ error: "unexpected login" }, { status: 500 });
          }
          return Response.json({ error: "unhandled" }, { status: 404 });
        }),
      });

      await loginMiniAppWithPassword("ignored-secret", "password");
      expect(precheckCalls).toBe(1);
      expect(loginCalls).toBe(0);
      expect(readMiniAppSessionToken()).toBe(validSessionToken);
    }

    // 3. 预检返回 sessionValid: false 但可用握手在取出前已过期失效：抛出 INVALID_HANDSHAKE 且不发起登录请求。
    {
      clearMiniAppSessionToken();
      clearPendingMiniAppAuthHandshake();
      const baseMs: number = 1_785_000_000_000;
      setSystemTime(new Date(baseMs));
      const xPair = await generateMiniAppX25519KeyPair();
      const expiringOffer: MiniAppAuthHandshakeOffer = {
        handshakeId: "1234567890abcdef1234567890abcdef",
        serverPublicKey: xPair.publicKeyBase64,
        expiresAt: baseMs + 100,
        signature: await signMiniAppHandshakeOffer(
          TEST_RUNTIME_SIGNING_KEY_PAIR.privateKey,
          {
            handshakeId: "1234567890abcdef1234567890abcdef",
            serverPublicKey: xPair.publicKeyBase64,
            expiresAt: baseMs + 100,
          }
        ),
      };
      const baseStorage: MemoryStorage = createMemoryStorage();
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: {
          getItem: (key: string): string | null => baseStorage.getItem(key),
          setItem: (key: string, value: string): void => {
            baseStorage.setItem(key, value);
          },
          removeItem: (key: string): void => {
            baseStorage.removeItem(key);
            if (key === MINI_APP_SIGNING_KEY_RELOAD_STORAGE_KEY) {
              setSystemTime(new Date(baseMs + 200));
            }
          },
        },
      });
      let loginCalls: number = 0;
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: (async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
          const url: URL = new URL(String(input), "https://mini.test/");
          if (url.pathname === "/api/auth/precheck") {
            return Response.json({
              ok: true,
              ttlMs: MINI_APP_SESSION_TTL_MS,
              totpEnabled: false,
              authMode: "password",
              sessionValid: false,
              handshake: expiringOffer,
            });
          }
          loginCalls += 1;
          return Response.json({ error: "unexpected" }, { status: 500 });
        }) as typeof fetch,
      });

      await expect(
        loginMiniAppWithPassword("correct-secret", "password")
      ).rejects.toThrow(MINI_APP_INVALID_HANDSHAKE_CODE);
      expect(loginCalls).toBe(0);
      setSystemTime();
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: precheckTestEnvironment.sessionStore,
      });
    }

    // 4. 服务端返回合法 s2cKey 加密的 200 登录响应但内部 JSON 载荷畸形：fail-closed 抛出 INVALID_ENCRYPTED_PAYLOAD 且不写入会话。
    const malformedBodies: readonly Record<string, unknown>[] = [
      {
        ok: false,
        sessionToken: validSessionToken,
        sessionKey: TEST_SESSION_KEY,
        expiresAt: futureExpiresAt,
        ttlMs: MINI_APP_SESSION_TTL_MS,
      },
      {
        ok: true,
        sessionToken: "not-64-hex",
        sessionKey: TEST_SESSION_KEY,
        expiresAt: futureExpiresAt,
        ttlMs: MINI_APP_SESSION_TTL_MS,
      },
      {
        ok: true,
        sessionToken: validSessionToken,
        sessionKey: "bad-session-key",
        expiresAt: futureExpiresAt,
        ttlMs: MINI_APP_SESSION_TTL_MS,
      },
      {
        ok: true,
        sessionToken: validSessionToken,
        sessionKey: TEST_SESSION_KEY,
        expiresAt: 0,
        ttlMs: MINI_APP_SESSION_TTL_MS,
      },
      {
        ok: true,
        sessionToken: validSessionToken,
        sessionKey: TEST_SESSION_KEY,
        expiresAt: futureExpiresAt,
        ttlMs: 0,
      },
    ];
    const loginResponseAad: Uint8Array<ArrayBuffer> = new TextEncoder().encode(
      MINI_APP_LOGIN_RESPONSE_AAD
    );
    for (let idx: number = 0; idx < malformedBodies.length; idx += 1) {
      clearMiniAppSessionToken();
      clearPendingMiniAppAuthHandshake();
      const serverX25519 = await generateMiniAppX25519KeyPair();
      const handshakeId: string = idx.toString(16).padStart(32, "a");
      const offerExpiresAt: number = Date.now() + 60_000;
      const offer: MiniAppAuthHandshakeOffer = {
        handshakeId,
        serverPublicKey: serverX25519.publicKeyBase64,
        expiresAt: offerExpiresAt,
        signature: await signMiniAppHandshakeOffer(
          TEST_RUNTIME_SIGNING_KEY_PAIR.privateKey,
          {
            handshakeId,
            serverPublicKey: serverX25519.publicKeyBase64,
            expiresAt: offerExpiresAt,
          }
        ),
      };
      const malformedPayload: Record<string, unknown> = malformedBodies[idx]!;
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: (async (
          input: Parameters<typeof fetch>[0],
          init?: RequestInit
        ): Promise<Response> => {
          const url: URL = new URL(String(input), "https://mini.test/");
          if (url.pathname === "/api/auth/precheck") {
            return Response.json({
              ok: true,
              ttlMs: MINI_APP_SESSION_TTL_MS,
              totpEnabled: false,
              authMode: "password",
              sessionValid: false,
              handshake: offer,
            });
          }
          if (url.pathname === "/api/auth/login") {
            const reqBody: MiniAppEncryptedLoginRequest = JSON.parse(
              String(init?.body ?? "{}")
            ) as MiniAppEncryptedLoginRequest;
            const derived = await deriveMiniAppHandshakeKeys({
              serverPrivateKey: serverX25519.privateKey,
              handshakeId: reqBody.handshakeId,
              serverPublicKeyBase64: serverX25519.publicKeyBase64,
              clientPublicKeyBase64: reqBody.clientPublicKey,
            });
            expect(derived).not.toBeNull();
            const encryptedRes = await encryptMiniAppEnvelope(
              derived!.s2cKey,
              JSON.stringify(malformedPayload),
              loginResponseAad
            );
            return Response.json(encryptedRes, { status: 200 });
          }
          return Response.json({ error: "unhandled" }, { status: 404 });
        }) as typeof fetch,
      });

      await expect(
        loginMiniAppWithPassword("correct-secret", "password")
      ).rejects.toThrow(MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE);
      expect(readMiniAppSessionToken()).toBe("");
    }
  });

});
