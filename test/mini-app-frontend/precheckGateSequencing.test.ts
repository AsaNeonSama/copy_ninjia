/**
 * Mini App 前端门禁预检序号化专项测试（`store/appGateActions.ts`）：
 * - 并发预检、`submitCredential` 入口、`PASSWORD_LOCKED`、`lockSession` 与 `clearTimers` 均作废旧预检结算与异常；
 * - 登录在途期间发起的重预检由登录结果取代；
 * - 并发 `accessDenied` 响应不作废已在途的 `checking` 重预检，避免永久空白死锁。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MINI_APP_SESSION_TTL_MS } from "../../packages/mini-app-frontend/consts/miniApp";
import {
  clearMiniAppSessionToken,
  readMiniAppSessionToken,
} from "../../packages/mini-app-frontend/libs/credentials";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import {
  seedTestMiniAppSession,
  TEST_SESSION_KEY,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import { flushUntil } from "./helpers/fakeTimerFlush";
import {
  installPrecheckTestEnvironment,
  precheckTestEnvironment,
  restorePrecheckTestEnvironment,
} from "./helpers/precheckTestEnvironment";

beforeEach(installPrecheckTestEnvironment);
afterEach(restorePrecheckTestEnvironment);

describe("Mini App 前端门禁预检序号化与重预检死锁防护", () => {
  test("runAccessPrecheck 序号化保护：并发预检、submitCredential 入口、PASSWORD_LOCKED、lockSession 与 clearTimers 均作废旧预检结算与异常", async () => {
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "valid-superadmin-initdata" },
    };

    const routeMap: Map<string, (url: URL, init?: RequestInit) => Response | Promise<Response>> =
      new Map<string, (url: URL, init?: RequestInit) => Response | Promise<Response>>();
    globalThis.fetch = wrapEncryptedTestFetch(
      (url: URL, decryptedInit?: RequestInit, rawInit?: RequestInit): Response | Promise<Response> => {
        const key: string = `${(rawInit?.method ?? "GET").toUpperCase()} ${url.pathname}`;
        const handler = routeMap.get(key);
        if (handler === undefined) {
          return Response.json({ error: `unhandled ${key}` }, { status: 404 });
        }
        return handler(url, decryptedInit);
      }
    );

    const activeToken: string = "a".repeat(64);
    const activeExpiresAt: number = Date.now() + MINI_APP_SESSION_TTL_MS;

    // 1. 并发 runAccessPrecheck：旧预检 #1 在新预检 #2 解锁后返回或抛错，均不得覆盖 gateState 或清除会话。
    {
      seedTestMiniAppSession(activeToken, activeExpiresAt, TEST_SESSION_KEY);
      let callCount: number = 0;
      const firstEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const firstGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      routeMap.set("GET /api/auth/precheck", (): Response | Promise<Response> => {
        callCount += 1;
        if (callCount === 1) {
          firstEntered.resolve();
          return firstGate.promise;
        }
        return Response.json({
          ok: true,
          ttlMs: MINI_APP_SESSION_TTL_MS,
          totpEnabled: false,
          authMode: "password",
          sessionValid: true,
          sessionExpiresAt: activeExpiresAt,
        });
      });

      const stalePrecheck: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await firstEntered.promise;
      await useMiniAppStore.getState().runAccessPrecheck();
      expect(useMiniAppStore.getState().gateState).toBe("unlocked");
      expect(readMiniAppSessionToken()).toBe(activeToken);

      firstGate.reject(new Error("stale precheck network failure"));
      await stalePrecheck;
      expect(useMiniAppStore.getState().gateState).toBe("unlocked");
      expect(useMiniAppStore.getState().deniedDiag).toBeNull();
      expect(readMiniAppSessionToken()).toBe(activeToken);
    }

    // 2. submitCredential 入口（await 之前）即递增 precheckSeq：
    //    在途旧预检无论在登录期间抛错还是在登录成功后结算，均不得清空会话或覆盖 gateState。
    {
      resetMiniAppStoreForTest();
      clearMiniAppSessionToken();
      let precheckCall: number = 0;
      const stalePrecheckEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const stalePrecheckGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      const loginEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const loginGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      const loginToken: string = "b".repeat(64);
      const loginExpiresAt: number = Date.now() + MINI_APP_SESSION_TTL_MS;

      routeMap.set("GET /api/auth/precheck", (): Response | Promise<Response> => {
        precheckCall += 1;
        if (precheckCall === 2) {
          stalePrecheckEntered.resolve();
          return stalePrecheckGate.promise;
        }
        return Response.json({
          ok: true,
          ttlMs: MINI_APP_SESSION_TTL_MS,
          totpEnabled: false,
          authMode: "password",
          sessionValid: false,
        });
      });
      routeMap.set("POST /api/auth/login", (): Promise<Response> => {
        loginEntered.resolve();
        return loginGate.promise;
      });

      // 先跑一次正常预检签发握手凭据，再发起一次滞后预检并在其在途期间调用 submitCredential。
      await useMiniAppStore.getState().runAccessPrecheck();
      expect(useMiniAppStore.getState().gateState).toBe("password");

      const racingPrecheck: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await stalePrecheckEntered.promise;

      useMiniAppStore.getState().setPasswordInput("correct-secret");
      const loginPromise: Promise<void> = useMiniAppStore.getState().submitCredential();
      await loginEntered.promise;

      // 在 login 仍处于 await 期间让旧预检抛错：必须被 precheckSeq 丢弃，不能切到 denied。
      stalePrecheckGate.reject(new Error("stale precheck failed during login"));
      await racingPrecheck;
      expect(useMiniAppStore.getState().gateState).toBe("password");
      expect(useMiniAppStore.getState().deniedDiag).toBeNull();

      loginGate.resolve(
        Response.json({
          ok: true,
          sessionToken: loginToken,
          sessionKey: TEST_SESSION_KEY,
          expiresAt: loginExpiresAt,
          ttlMs: MINI_APP_SESSION_TTL_MS,
        })
      );
      await loginPromise;
      expect(useMiniAppStore.getState().gateState).toBe("unlocked");
      expect(readMiniAppSessionToken()).toBe(loginToken);

      // 再验证旧预检在 submitCredential 之后才成功返回 sessionValid: false 时同样被忽略。
      const secondStaleEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const secondStaleGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      const secondLoginToken: string = "c".repeat(64);
      const secondLoginExpiresAt: number = Date.now() + MINI_APP_SESSION_TTL_MS;
      let phase2Call: number = 0;
      routeMap.set("GET /api/auth/precheck", (): Response | Promise<Response> => {
        phase2Call += 1;
        if (phase2Call === 2) {
          secondStaleEntered.resolve();
          return secondStaleGate.promise;
        }
        return Response.json({
          ok: true,
          ttlMs: MINI_APP_SESSION_TTL_MS,
          totpEnabled: false,
          authMode: "password",
          sessionValid: false,
        });
      });
      routeMap.set("POST /api/auth/login", (): Response =>
        Response.json({
          ok: true,
          sessionToken: secondLoginToken,
          sessionKey: TEST_SESSION_KEY,
          expiresAt: secondLoginExpiresAt,
          ttlMs: MINI_APP_SESSION_TTL_MS,
        })
      );
      clearMiniAppSessionToken();
      await useMiniAppStore.getState().runAccessPrecheck();
      const staleAfterUnlock: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await secondStaleEntered.promise;
      useMiniAppStore.getState().setPasswordInput("correct-secret");
      await useMiniAppStore.getState().submitCredential();
      expect(useMiniAppStore.getState().gateState).toBe("unlocked");

      secondStaleGate.resolve(
        Response.json({
          ok: true,
          ttlMs: MINI_APP_SESSION_TTL_MS,
          totpEnabled: false,
          authMode: "password",
          sessionValid: false,
        })
      );
      await staleAfterUnlock;
      expect(useMiniAppStore.getState().gateState).toBe("unlocked");
      expect(readMiniAppSessionToken()).toBe(secondLoginToken);
    }

    // 2b. 登录在途期间收到一层拒绝而发起的重预检在登录成功后才结算：其结果反映登录前的会话状态，
    //     不得把新会话退回 password。
    {
      resetMiniAppStoreForTest();
      clearMiniAppSessionToken();
      let precheckCall: number = 0;
      const recheckEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const recheckGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      const loginEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const loginGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      const loginToken: string = "d".repeat(64);
      const loginExpiresAt: number = Date.now() + MINI_APP_SESSION_TTL_MS;
      routeMap.set("GET /api/auth/precheck", (): Response | Promise<Response> => {
        precheckCall += 1;
        if (precheckCall === 2) {
          recheckEntered.resolve();
          return recheckGate.promise;
        }
        return Response.json({
          ok: true,
          ttlMs: MINI_APP_SESSION_TTL_MS,
          totpEnabled: false,
          authMode: "password",
          sessionValid: false,
        });
      });
      routeMap.set("POST /api/auth/login", (): Promise<Response> => {
        loginEntered.resolve();
        return loginGate.promise;
      });

      await useMiniAppStore.getState().runAccessPrecheck();
      expect(useMiniAppStore.getState().gateState).toBe("password");
      useMiniAppStore.getState().setPasswordInput("correct-secret");
      const loginPromise: Promise<void> = useMiniAppStore.getState().submitCredential();
      await loginEntered.promise;

      useMiniAppStore
        .getState()
        .notify("PASSWORD_LOCKED", "info", { code: "PASSWORD_LOCKED" });
      expect(useMiniAppStore.getState().gateState).toBe("checking");
      const recheckDuringLogin: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await recheckEntered.promise;

      loginGate.resolve(
        Response.json({
          ok: true,
          sessionToken: loginToken,
          sessionKey: TEST_SESSION_KEY,
          expiresAt: loginExpiresAt,
          ttlMs: MINI_APP_SESSION_TTL_MS,
        })
      );
      await loginPromise;
      expect(useMiniAppStore.getState().gateState).toBe("unlocked");

      recheckGate.resolve(
        Response.json({
          ok: true,
          ttlMs: MINI_APP_SESSION_TTL_MS,
          totpEnabled: false,
          authMode: "password",
          sessionValid: false,
        })
      );
      await recheckDuringLogin;
      expect(useMiniAppStore.getState().gateState).toBe("unlocked");
      expect(readMiniAppSessionToken()).toBe(loginToken);
    }

    // 3. notify("PASSWORD_LOCKED") 置位 accessRecheckPending 后，滞后旧预检结算不得清零该标记或覆盖 gateState；
    //    随后再收到迟到的 401 PASSWORD_REQUIRED 仍须保持 checking 而不得退回 password。
    {
      resetMiniAppStoreForTest();
      seedTestMiniAppSession(activeToken, activeExpiresAt, TEST_SESSION_KEY);
      useMiniAppStore.setState({ gateState: "unlocked" });

      const preLockEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const preLockGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      routeMap.set("GET /api/auth/precheck", (): Promise<Response> => {
        preLockEntered.resolve();
        return preLockGate.promise;
      });

      const staleBeforeLock: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await preLockEntered.promise;

      useMiniAppStore
        .getState()
        .notify("PASSWORD_LOCKED", "info", { code: "PASSWORD_LOCKED" });
      expect(useMiniAppStore.getState().gateState).toBe("checking");

      preLockGate.resolve(
        Response.json({
          ok: true,
          ttlMs: MINI_APP_SESSION_TTL_MS,
          totpEnabled: false,
          authMode: "password",
          sessionValid: false,
        })
      );
      await staleBeforeLock;
      expect(useMiniAppStore.getState().gateState).toBe("checking");

      // accessRecheckPending 未被旧预检清零，因此迟到的 PASSWORD_REQUIRED 不得把 checking 退回 password。
      useMiniAppStore
        .getState()
        .notify("[PASSWORD_REQUIRED] SESSION_EXPIRED", "info", { code: "PASSWORD_REQUIRED" });
      expect(useMiniAppStore.getState().gateState).toBe("checking");
    }

    // 4. lockSession 与 clearTimers 均递增 precheckSeq，作废此前仍在途的 runAccessPrecheck。
    {
      resetMiniAppStoreForTest();
      const lockRaceEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const lockRaceGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      routeMap.set("GET /api/auth/precheck", (): Promise<Response> => {
        lockRaceEntered.resolve();
        return lockRaceGate.promise;
      });
      const beforeLockSession: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await lockRaceEntered.promise;
      useMiniAppStore.getState().lockSession("SESSION_EXPIRED");
      expect(useMiniAppStore.getState().gateState).toBe("password");
      lockRaceGate.resolve(
        Response.json(
          {
            ok: false,
            code: "FORBIDDEN_USER",
            error: "FORBIDDEN_USER",
            hint: "denied",
          },
          403
        )
      );
      await beforeLockSession;
      expect(useMiniAppStore.getState().gateState).toBe("password");
      expect(useMiniAppStore.getState().deniedDiag).toBeNull();

      const clearRaceEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const clearRaceGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      routeMap.set("GET /api/auth/precheck", (): Promise<Response> => {
        clearRaceEntered.resolve();
        return clearRaceGate.promise;
      });
      useMiniAppStore.setState({ gateState: "checking", deniedDiag: null });
      const beforeClearTimers: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await clearRaceEntered.promise;
      useMiniAppStore.getState().clearTimers();
      clearRaceGate.reject(new Error("late precheck failure after clearTimers"));
      await beforeClearTimers;
      expect(useMiniAppStore.getState().gateState).toBe("checking");
      expect(useMiniAppStore.getState().deniedDiag).toBeNull();
    }
  });

  test("checking 阶段收到并发 accessDenied 时递增 precheckSeq 作废旧预检并自动补发重预检，既防旧结果回写又不死锁", async () => {
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: { initData: "valid-superadmin-initdata" },
    };
    const activeToken: string = "e".repeat(64);
    const activeExpiresAt: number = Date.now() + MINI_APP_SESSION_TTL_MS;

    // 1. 重预检在途期间抵达并发 accessDenied：自动补发的新重预检必须干净进入 denied，无 checking 死锁。
    {
      resetMiniAppStoreForTest();
      seedTestMiniAppSession(activeToken, activeExpiresAt, TEST_SESSION_KEY);
      useMiniAppStore.setState({ gateState: "unlocked", sessionExpiresAt: activeExpiresAt });

      let callCount: number = 0;
      const recheckEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const recheckGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      precheckTestEnvironment.handler = async (): Promise<Response> => {
        callCount += 1;
        if (callCount === 1) {
          recheckEntered.resolve();
          await recheckGate.promise;
          return Response.json({
            ok: true,
            ttlMs: MINI_APP_SESSION_TTL_MS,
            totpEnabled: false,
            authMode: "password",
            sessionValid: false,
          });
        }
        await recheckGate.promise;
        return Response.json(
          {
            ok: false,
            code: "PASSWORD_LOCKED",
            error: "PASSWORD_LOCKED",
            hint: "locked",
          },
          { status: 403 }
        );
      };

      // 请求 #1 命中 accessDenied -> 进入 checking 并清空本地会话令牌。
      useMiniAppStore
        .getState()
        .notify("PASSWORD_LOCKED", "info", { code: "PASSWORD_LOCKED" });
      expect(useMiniAppStore.getState().gateState).toBe("checking");
      expect(readMiniAppSessionToken()).toBe("");

      // 模拟 App.tsx 订阅 gateState === "checking" 发起重预检 #1。
      const recheckPromise: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await recheckEntered.promise;

      // 重预检 #1 在途期间，并发请求 #2 与 #3 接连携带 accessDenied 落地：
      // 递增 precheckSeq 作废旧预检 #1 并自动补发新重预检，不卡死在 checking。
      useMiniAppStore
        .getState()
        .notify("PASSWORD_LOCKED", "info", { code: "PASSWORD_LOCKED" });
      useMiniAppStore
        .getState()
        .notify("EXPIRED_AUTH_DATE", "info", { code: "EXPIRED_AUTH_DATE" });
      expect(useMiniAppStore.getState().gateState).toBe("checking");

      recheckGate.resolve();
      await recheckPromise;
      await flushUntil((): boolean => useMiniAppStore.getState().gateState === "denied");
      expect(useMiniAppStore.getState().gateState).toBe("denied");
      expect(useMiniAppStore.getState().deniedDiag?.code).toBe("PASSWORD_LOCKED");
    }

    // 2. 重预检返回 ok: true（需要重新输入密码）：补发后的最新重预检干净进入 password。
    {
      resetMiniAppStoreForTest();
      seedTestMiniAppSession(activeToken, activeExpiresAt, TEST_SESSION_KEY);
      useMiniAppStore.setState({ gateState: "unlocked", sessionExpiresAt: activeExpiresAt });

      const recheckEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const recheckGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      precheckTestEnvironment.handler = async (): Promise<Response> => {
        recheckEntered.resolve();
        await recheckGate.promise;
        return Response.json({
          ok: true,
          ttlMs: MINI_APP_SESSION_TTL_MS,
          totpEnabled: false,
          authMode: "password",
          sessionValid: false,
        });
      };

      useMiniAppStore
        .getState()
        .notify("EXPIRED_AUTH_DATE", "info", { code: "EXPIRED_AUTH_DATE" });
      expect(useMiniAppStore.getState().gateState).toBe("checking");

      const recheckPromise: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await recheckEntered.promise;

      useMiniAppStore
        .getState()
        .notify("EXPIRED_AUTH_DATE", "info", { code: "EXPIRED_AUTH_DATE" });
      recheckGate.resolve();
      await recheckPromise;
      await flushUntil((): boolean => useMiniAppStore.getState().gateState === "password");
      expect(useMiniAppStore.getState().gateState).toBe("password");
    }

    // 3. 首次预检在途（gateState 已是 checking）时收到 PASSWORD_LOCKED：
    //    先前的旧预检即便返回 ok: true 也必须被 precheckSeq 丢弃，自动补发的新预检将门禁落入 denied。
    {
      resetMiniAppStoreForTest();
      clearMiniAppSessionToken();
      expect(useMiniAppStore.getState().gateState).toBe("checking");

      let callIndex: number = 0;
      const initialEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const initialGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      precheckTestEnvironment.handler = async (): Promise<Response> => {
        callIndex += 1;
        if (callIndex === 1) {
          initialEntered.resolve();
          await initialGate.promise;
          return Response.json({
            ok: true,
            ttlMs: MINI_APP_SESSION_TTL_MS,
            totpEnabled: false,
            authMode: "password",
            sessionValid: false,
          });
        }
        return Response.json(
          {
            ok: false,
            code: "PASSWORD_LOCKED",
            error: "PASSWORD_LOCKED",
            hint: "locked",
          },
          { status: 403 }
        );
      };

      const initialPrecheck: Promise<void> = useMiniAppStore.getState().runAccessPrecheck();
      await initialEntered.promise;
      useMiniAppStore
        .getState()
        .notify("PASSWORD_LOCKED", "info", { code: "PASSWORD_LOCKED" });
      await flushUntil((): boolean => useMiniAppStore.getState().gateState === "denied");
      expect(useMiniAppStore.getState().deniedDiag?.code).toBe("PASSWORD_LOCKED");

      // 迟到的首次预检返回 ok: true，已被 precheckSeq 作废，不得将 denied 退回 password。
      initialGate.resolve();
      await initialPrecheck;
      expect(useMiniAppStore.getState().gateState).toBe("denied");
      expect(useMiniAppStore.getState().deniedDiag?.code).toBe("PASSWORD_LOCKED");
    }
  });
});
