/**
 * `packages/mini-app-api-server/handlers/auth.ts` 登录负例与失败收尾单测：
 * 覆盖超大登录体拒绝、密码模式误传 `totpCode` 返回加密 403，以及响应加密抛错时 `finally` 清除 `pendingSessionKey`。
 */

import { afterEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import type {
  MiniAppAccessDiagnostics,
  MiniAppAuthHandshakeOffer,
  MiniAppAuthPrecheckResponse,
} from "../../packages/types/miniApp/auth";
import type { MiniAppEncryptedEnvelope } from "../../packages/types/miniApp/configs";
import type { InstalledTelegramApi } from "../../packages/types/telegramWorker";
import {
  createAdminInitData,
  installMiniAppTestDiskIOMock,
  resetMiniAppTestDiskIOState,
} from "../helpers/miniAppInitData";

installMiniAppTestDiskIOMock();

const {
  miniAppAuthHandshakes,
  miniAppAuthSessions,
  miniAppInFlightHandshakeIds,
  miniAppLastConsumedTotpStepHolder,
  miniAppPasswordGuardHolder,
  miniAppTotpRecordHolder,
} = await import("../../packages/cache/main/miniApp");
const { BOT_TOKEN, SUPER_ADMIN_USER_ID, getBotMiniAppConfig } = await import(
  "../../packages/config/bot"
);
const {
  MINI_APP_INIT_DATA_HEADER,
  MINI_APP_MAX_JSON_BODY_BYTES,
  MINI_APP_PAGE_GATE_COOKIE_NAME,
  MINI_APP_PASSWORD_LOCKOUT_MS,
  MINI_APP_PASSWORD_MAX_ATTEMPTS,
} = await import("../../packages/consts/miniApp");
const {
  MINI_APP_INVALID_HANDSHAKE_CODE,
  MINI_APP_LOGIN_REQUEST_AAD,
  MINI_APP_LOGIN_RESPONSE_AAD,
} = await import("../../packages/consts/miniAppCrypto");
const { telegramApiState } = await import("../../packages/cache/perThread/telegramApi");
const { logger } = await import("../../packages/infra/logger");
const { issueMiniAppAuthSession } = await import(
  "../../packages/mini-app-api-server/auth/sessionLifecycle"
);
const { parseMiniAppEncryptedEnvelope } = await import(
  "../../packages/mini-app-api-server/libs/crypto"
);
const {
  decryptMiniAppPayload,
  encryptMiniAppPayload,
} = await import("../../packages/mini-app-frontend/libs/crypto");
const {
  deriveClientMiniAppHandshakeKeys,
  generateClientMiniAppX25519KeyPair,
} = await import("../../packages/mini-app-frontend/libs/handshakeCrypto");
const {
  dispatchRawMiniAppTestRequest,
  performMiniAppTestEcdhLogin,
} = await import("../helpers/miniAppRequest");

const REQUEST_AAD_BYTES: Uint8Array<ArrayBuffer> = new TextEncoder().encode(
  MINI_APP_LOGIN_REQUEST_AAD
);
const RESPONSE_AAD_BYTES: Uint8Array<ArrayBuffer> = new TextEncoder().encode(
  MINI_APP_LOGIN_RESPONSE_AAD
);

const adminInitData: () => string = createAdminInitData({
  botToken: BOT_TOKEN,
  superAdminUserId: SUPER_ADMIN_USER_ID,
});

function adminHeaders(): Record<string, string> {
  return {
    [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
    "Content-Type": "application/json",
  };
}

async function fetchPrecheckOffer(): Promise<Readonly<MiniAppAuthHandshakeOffer>> {
  const res: Response = await dispatchRawMiniAppTestRequest(
    new Request("http://127.0.0.1:3000/api/auth/precheck", {
      method: "GET",
      headers: { [MINI_APP_INIT_DATA_HEADER]: adminInitData() },
    })
  );
  expect(res.status).toBe(200);
  const body: MiniAppAuthPrecheckResponse =
    (await res.json()) as MiniAppAuthPrecheckResponse;
  return body.handshake!;
}

afterEach((): void => {
  setSystemTime();
  miniAppAuthHandshakes.clear();
  miniAppInFlightHandshakeIds.clear();
  miniAppAuthSessions.clear();
  miniAppPasswordGuardHolder.current = null;
  miniAppLastConsumedTotpStepHolder.current = null;
  miniAppTotpRecordHolder.current = null;
  telegramApiState.current = null;
  resetMiniAppTestDiskIOState();
});

describe("handlePostAuthLoginRoute 负例与失败收尾", () => {
  test("超大登录体拒绝、密码模式误传 totpCode 返回加密 403、响应加密抛错时 finally 清除 pendingSessionKey", async () => {
    const baseMs: number = 1_785_000_000_000;
    setSystemTime(new Date(baseMs));

    // 1. 超出 MINI_APP_MAX_JSON_BODY_BYTES 的登录请求体被有界读取拒绝并回 400 INVALID_HANDSHAKE。
    const oversizedBody: string = JSON.stringify({
      handshakeId: "a".repeat(32),
      clientPublicKey: "b".repeat(44),
      encryptedPayload: {
        iv: "c".repeat(16),
        payload: "d".repeat(MINI_APP_MAX_JSON_BODY_BYTES + 128),
      },
    });
    const oversizedRes: Response = await dispatchRawMiniAppTestRequest(
      new Request("http://127.0.0.1:3000/api/auth/login", {
        method: "POST",
        headers: adminHeaders(),
        body: oversizedBody,
      })
    );
    expect(oversizedRes.status).toBe(400);
    expect(await oversizedRes.json()).toEqual({
      ok: false,
      code: MINI_APP_INVALID_HANDSHAKE_CODE,
      error: MINI_APP_INVALID_HANDSHAKE_CODE,
    });

    // 2. 密码模式下仅提交 totpCode 时校验失败并返回加密封装的 403 INVALID_PASSWORD。
    const wrongModeRes = await performMiniAppTestEcdhLogin({
      initData: adminHeaders()[MINI_APP_INIT_DATA_HEADER]!,
      credentialPayload: { totpCode: "123456" },
    });
    expect(wrongModeRes.status).toBe(403);
    expect((wrongModeRes.payload as unknown as MiniAppAccessDiagnostics).code).toBe(
      "INVALID_PASSWORD"
    );

    // 3. 登录响应 encryptMiniAppEnvelope 阶段抛错时，finally 仍须立即清空已签发会话的 pendingSessionKey。
    miniAppPasswordGuardHolder.current = null;
    miniAppAuthSessions.clear();
    const offer: Readonly<MiniAppAuthHandshakeOffer> = await fetchPrecheckOffer();
    const client = await generateClientMiniAppX25519KeyPair();
    const derived = await deriveClientMiniAppHandshakeKeys({
      clientPrivateKey: client.privateKey,
      serverPublicKeyBase64: offer.serverPublicKey,
      clientPublicKeyBase64: client.publicKeyBase64,
      handshakeId: offer.handshakeId,
    });
    const encryptedReq = await encryptMiniAppPayload(
      derived.c2sKey,
      JSON.stringify({ handshakeId: offer.handshakeId, password: getBotMiniAppConfig()!.password }),
      REQUEST_AAD_BYTES
    );
    const encryptSpy = spyOn(crypto.subtle, "encrypt").mockRejectedValueOnce(
      new Error("simulated subtle.encrypt failure")
    );
    try {
      await expect(
        dispatchRawMiniAppTestRequest(
          new Request("http://127.0.0.1:3000/api/auth/login", {
            method: "POST",
            headers: adminHeaders(),
            body: JSON.stringify({
              handshakeId: offer.handshakeId,
              clientPublicKey: client.publicKeyBase64,
              encryptedPayload: encryptedReq,
            }),
          })
        )
      ).rejects.toThrow("simulated subtle.encrypt failure");
      expect(miniAppAuthSessions.size).toBe(1);
      for (const session of miniAppAuthSessions.values()) {
        expect(session.pendingSessionKey).toBeUndefined();
      }
    } finally {
      encryptSpy.mockRestore();
    }
  });

  test("并发登录屏障：已通过外层检查的第二条请求在首条触发锁定后不递增失败计数、不延后锁定截止、不重复清会话与告警", async () => {
    const t0: number = 1_786_000_000_000;
    setSystemTime(new Date(t0));

    // 预置 1 个活跃会话与临界失败次数（再错 1 次即触发锁定）。
    issueMiniAppAuthSession(t0);
    miniAppPasswordGuardHolder.current = {
      userId: SUPER_ADMIN_USER_ID,
      failedAttempts: MINI_APP_PASSWORD_MAX_ATTEMPTS - 1,
      lockedUntil: 0,
    };

    const prepareLogin = async (
      password: string
    ): Promise<{
      readonly body: string;
      readonly iv: string;
      readonly s2cKey: CryptoKey;
    }> => {
      const offer: Readonly<MiniAppAuthHandshakeOffer> = await fetchPrecheckOffer();
      const client = await generateClientMiniAppX25519KeyPair();
      const derived = await deriveClientMiniAppHandshakeKeys({
        clientPrivateKey: client.privateKey,
        serverPublicKeyBase64: offer.serverPublicKey,
        clientPublicKeyBase64: client.publicKeyBase64,
        handshakeId: offer.handshakeId,
      });
      const encryptedPayload = await encryptMiniAppPayload(
        derived.c2sKey,
        JSON.stringify({ handshakeId: offer.handshakeId, password }),
        REQUEST_AAD_BYTES
      );
      return {
        body: JSON.stringify({
          handshakeId: offer.handshakeId,
          clientPublicKey: client.publicKeyBase64,
          encryptedPayload,
        }),
        iv: encryptedPayload.iv,
        s2cKey: derived.s2cKey,
      };
    };

    const req1 = await prepareLogin("wrong-first");
    const req2 = await prepareLogin(getBotMiniAppConfig()!.password);

    const sendMessageStub = mock(async (): Promise<{ readonly message_id: number }> => ({
      message_id: 1,
    }));
    telegramApiState.current = {
      sendMessage: sendMessageStub,
    } as unknown as InstalledTelegramApi;

    const warnSpy = spyOn(logger, "warn").mockImplementation((): void => {});
    const clearSessionsSpy = spyOn(miniAppAuthSessions, "clear");
    const originalDecrypt: typeof crypto.subtle.decrypt =
      crypto.subtle.decrypt.bind(crypto.subtle);
    const secondEnteredDecrypt: PromiseWithResolvers<void> =
      Promise.withResolvers<void>();
    const releaseSecondDecrypt: PromiseWithResolvers<void> =
      Promise.withResolvers<void>();
    // 按请求密文 IV 精确拦截第二条请求，避免两条并发请求的 ECDH/HKDF 派生乱序时错拦第一条导致死锁。
    const decryptSpy = spyOn(crypto.subtle, "decrypt").mockImplementation(
      async (
        algorithm: Parameters<typeof crypto.subtle.decrypt>[0],
        key: Parameters<typeof crypto.subtle.decrypt>[1],
        data: Parameters<typeof crypto.subtle.decrypt>[2]
      ): Promise<ArrayBuffer> => {
        const iv: unknown =
          typeof algorithm === "object" && algorithm !== null && "iv" in algorithm
            ? (algorithm as { readonly iv?: unknown }).iv
            : undefined;
        const ivBase64: string | null =
          iv instanceof Uint8Array
            ? iv.toBase64()
            : ArrayBuffer.isView(iv)
              ? new Uint8Array(iv.buffer, iv.byteOffset, iv.byteLength).toBase64()
              : iv instanceof ArrayBuffer
                ? new Uint8Array(iv).toBase64()
                : null;
        if (ivBase64 === req2.iv) {
          secondEnteredDecrypt.resolve();
          await releaseSecondDecrypt.promise;
        }
        return originalDecrypt(algorithm, key, data);
      }
    );

    try {
      const headers: Record<string, string> = adminHeaders();
      const firstPromise: Promise<Response> = dispatchRawMiniAppTestRequest(
        new Request("http://127.0.0.1:3000/api/auth/login", {
          method: "POST",
          headers,
          body: req1.body,
        })
      );
      const secondPromise: Promise<Response> = dispatchRawMiniAppTestRequest(
        new Request("http://127.0.0.1:3000/api/auth/login", {
          method: "POST",
          headers,
          body: req2.body,
        })
      );

      // 确保第二条请求已越过外层 lockoutBefore 并进入解密阶段，同时第一条完成并触发首次锁定。
      await secondEnteredDecrypt.promise;
      const firstRes: Response = await firstPromise;
      expect(firstRes.status).toBe(403);
      const expectedLockedUntil: number = t0 + MINI_APP_PASSWORD_LOCKOUT_MS;
      expect(miniAppPasswordGuardHolder.current).toEqual({
        userId: SUPER_ADMIN_USER_ID,
        failedAttempts: MINI_APP_PASSWORD_MAX_ATTEMPTS,
        lockedUntil: expectedLockedUntil,
      });
      expect(clearSessionsSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(sendMessageStub).toHaveBeenCalledTimes(1);

      // 将墙钟推进 60 秒后放行第二条请求：必须沿用首次锁定截止，不增计数、不再清会话/告警。
      setSystemTime(new Date(t0 + 60_000));
      releaseSecondDecrypt.resolve();
      const secondRes: Response = await secondPromise;
      expect(secondRes.status).toBe(403);
      expect(secondRes.headers.get("set-cookie")).toContain(
        `${MINI_APP_PAGE_GATE_COOKIE_NAME}=; Path=/; Max-Age=0`
      );
      const secondEnvelope: Readonly<MiniAppEncryptedEnvelope> | null =
        parseMiniAppEncryptedEnvelope(await secondRes.json());
      expect(secondEnvelope).not.toBeNull();
      const secondPlain: string = await decryptMiniAppPayload(
        req2.s2cKey,
        secondEnvelope!,
        RESPONSE_AAD_BYTES
      );
      expect((JSON.parse(secondPlain) as MiniAppAccessDiagnostics).code).toBe(
        "PASSWORD_LOCKED"
      );
      expect(miniAppPasswordGuardHolder.current).toEqual({
        userId: SUPER_ADMIN_USER_ID,
        failedAttempts: MINI_APP_PASSWORD_MAX_ATTEMPTS,
        lockedUntil: expectedLockedUntil,
      });
      expect(clearSessionsSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(sendMessageStub).toHaveBeenCalledTimes(1);
    } finally {
      decryptSpy.mockRestore();
      clearSessionsSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
