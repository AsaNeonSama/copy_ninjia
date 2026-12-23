/**
 * `packages/mini-app-api-server/handlers/auth.ts` 登录负例与失败收尾单测：
 * 覆盖超大登录体拒绝、密码模式误传 `totpCode` 返回加密 403，以及响应加密抛错时 `finally` 清除 `pendingSessionKey`。
 */

import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import type {
  MiniAppAccessDiagnostics,
  MiniAppAuthHandshakeOffer,
  MiniAppAuthPrecheckResponse,
} from "../../packages/types/miniApp/auth";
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
} = await import("../../packages/consts/miniApp");
const {
  MINI_APP_INVALID_HANDSHAKE_CODE,
  MINI_APP_LOGIN_REQUEST_AAD,
} = await import("../../packages/consts/miniAppCrypto");
const { encryptMiniAppPayload } = await import(
  "../../packages/mini-app-frontend/libs/crypto"
);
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
});
