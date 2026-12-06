/**
 * Mini App `encryptJsonResponseEnvelope` 原始字节封包路径、BOM/非法 UTF-8 契约边界，
 * 以及真实中间件 `runMiniAppAuthorized` 与登录失败响应的端到端加密响应测试。
 */

import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  createAdminInitData,
  installMiniAppTestDiskIOMock,
  resetMiniAppTestDiskIOState,
} from "../helpers/miniAppInitData";

installMiniAppTestDiskIOMock();

const { resetChatStateCache } = await import("../../packages/cache/main/chatState");
const { resetIdentityStorageCache } = await import(
  "../../packages/cache/main/identityStorage"
);
const {
  miniAppAuthHandshakes,
  miniAppAuthSessions,
  miniAppPasswordGuardHolder,
  miniAppTotpRecordHolder,
} = await import("../../packages/cache/main/miniApp");
const { BOT_TOKEN, SUPER_ADMIN_USER_ID } = await import("../../packages/config/bot");
const {
  MINI_APP_API_AUTH_POLICY,
  MINI_APP_INIT_DATA_HEADER,
  MINI_APP_NO_STORE_CACHE_CONTROL,
  MINI_APP_SESSION_HEADER,
} = await import("../../packages/consts/miniApp");
const {
  MINI_APP_AES_GCM_ALGORITHM,
  MINI_APP_AES_GCM_TAG_BITS,
  MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE,
} = await import("../../packages/consts/miniAppCrypto");
const { MINI_APP_TOTP_MEMORY_DIR } = await import("../../packages/consts/paths");
const { stopMiniAppServer } = await import("../../packages/mini-app-api-server");
const {
  buildMiniAppEnvelopeAad,
  decryptMiniAppText,
  importMiniAppAesGcmKey,
  parseMiniAppEncryptedEnvelope,
} = await import("../../packages/mini-app-api-server/libs/crypto");
const {
  encryptJsonResponseEnvelope,
  jsonResponse,
} = await import("../../packages/mini-app-api-server/libs/response");
const { runMiniAppAuthorized } = await import(
  "../../packages/mini-app-api-server/middleware/pipeline"
);
const {
  decryptMiniAppPayload: frontendDecryptPayload,
  importMiniAppAesGcmKey: frontendImportKey,
  isMiniAppEncryptedEnvelope: frontendIsEnvelope,
} = await import("../../packages/mini-app-frontend/libs/crypto");
const { performMiniAppTestEcdhLogin } = await import("../helpers/miniAppRequest");
import type { MiniAppLoginSuccessResponse } from "../../packages/types/miniApp/auth";
import type { MiniAppEncryptedEnvelope } from "../../packages/types/miniApp/configs";

const SESSION_KEY_HEX: string = "0123456789abcdef".repeat(4);
const adminInitData: () => string = createAdminInitData({
  botToken: BOT_TOKEN,
  superAdminUserId: SUPER_ADMIN_USER_ID,
});

/**
 * 以原生 Web Crypto 解密标准传输信封并返回未经过 `TextDecoder` 改写的原始明文字节。
 * @param cryptoKey 对称 AES-256-GCM 密钥。
 * @param envelope 已校验的加密传输信封。
 * @param additionalData AEAD 附加认证数据（AAD）。
 * @returns 原始解密明文字节。
 */
async function decryptEnvelopeRawBytes(
  cryptoKey: CryptoKey,
  envelope: Readonly<MiniAppEncryptedEnvelope>,
  additionalData: Uint8Array<ArrayBuffer>
): Promise<Uint8Array<ArrayBuffer>> {
  const plainBuffer: ArrayBuffer = await crypto.subtle.decrypt(
    {
      name: MINI_APP_AES_GCM_ALGORITHM,
      iv: Uint8Array.fromBase64(envelope.iv),
      tagLength: MINI_APP_AES_GCM_TAG_BITS,
      additionalData,
    },
    cryptoKey,
    Uint8Array.fromBase64(envelope.payload)
  );
  return new Uint8Array(plainBuffer);
}

afterEach(async (): Promise<void> => {
  await stopMiniAppServer();
  rmSync(MINI_APP_TOTP_MEMORY_DIR, { recursive: true, force: true });
  resetMiniAppTestDiskIOState();
  resetIdentityStorageCache();
  resetChatStateCache();
  miniAppAuthSessions.clear();
  miniAppAuthHandshakes.clear();
  miniAppPasswordGuardHolder.current = null;
  miniAppTotpRecordHolder.current = undefined;
  setSystemTime();
});

describe("encryptJsonResponseEnvelope 原始字节封包与 BOM/UTF-8 边界约束", () => {
  test("封装 jsonResponse 与 Response.json 时经 bytes() 加密并保留状态码与响应头、删除陈旧 Content-Length", async (): Promise<void> => {
    const serverKey: CryptoKey = await importMiniAppAesGcmKey(SESSION_KEY_HEX);
    const clientKey: CryptoKey = await frontendImportKey(SESSION_KEY_HEX);
    const aad: Uint8Array<ArrayBuffer> = buildMiniAppEnvelopeAad("GET", "/api/status", "res");

    const payload: Record<string, unknown> = {
      ok: true,
      title: "杂鱼♡原始字节封包",
      items: Array.from({ length: 128 }, (_: unknown, index: number) => ({ index, tag: `项-${index}` })),
    };
    const raw: Response = jsonResponse(payload, 201, "req-bytes-201");
    raw.headers.set("Content-Length", "999999");
    raw.headers.set("X-Custom-Trace", "trace-ok");

    const bytesSpy = spyOn(raw, "bytes");
    const textSpy = spyOn(raw, "text");
    try {
      const encryptedRes: Response = await encryptJsonResponseEnvelope(raw, serverKey, aad);
      expect(bytesSpy).toHaveBeenCalledTimes(1);
      expect(textSpy).not.toHaveBeenCalled();
      expect(encryptedRes.status).toBe(201);
      expect(encryptedRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(encryptedRes.headers.get("content-length")).toBeNull();
      expect(encryptedRes.headers.get("cache-control")).toBe(MINI_APP_NO_STORE_CACHE_CONTROL);
      expect(encryptedRes.headers.get("x-request-id")).toBe("req-bytes-201");
      expect(encryptedRes.headers.get("x-custom-trace")).toBe("trace-ok");

      const parsedBody: unknown = await encryptedRes.json();
      expect(frontendIsEnvelope(parsedBody)).toBeTrue();
      const envelope: Readonly<MiniAppEncryptedEnvelope> | null = parseMiniAppEncryptedEnvelope(parsedBody);
      expect(envelope).not.toBeNull();
      expect(await frontendDecryptPayload(clientKey, envelope!, aad)).toBe(JSON.stringify(payload));
      expect(
        await decryptMiniAppText({
          cryptoKey: serverKey,
          encrypted: envelope!,
          additionalData: aad,
        })
      ).toBe(JSON.stringify(payload));
    } finally {
      bytesSpy.mockRestore();
      textSpy.mockRestore();
    }

    // Response.json 产出的合法 UTF-8 JSON 响应同样直接经 bytes() 封装互通。
    const nativeJsonRes: Response = Response.json({ ok: true, source: "Response.json" }, { status: 202 });
    const encryptedNative: Response = await encryptJsonResponseEnvelope(nativeJsonRes, serverKey, aad);
    expect(encryptedNative.status).toBe(202);
    const nativeEnvelope: Readonly<MiniAppEncryptedEnvelope> | null =
      parseMiniAppEncryptedEnvelope(await encryptedNative.json());
    expect(nativeEnvelope).not.toBeNull();
    expect(await frontendDecryptPayload(clientKey, nativeEnvelope!, aad)).toBe(
      JSON.stringify({ ok: true, source: "Response.json" })
    );
  });

  test("按原始字节加密不做 BOM 剥离或非法 UTF-8 替换（固定仅用于 jsonResponse/Response.json 的契约边界）", async (): Promise<void> => {
    const serverKey: CryptoKey = await importMiniAppAesGcmKey(SESSION_KEY_HEX);
    const clientKey: CryptoKey = await frontendImportKey(SESSION_KEY_HEX);
    const aad: Uint8Array<ArrayBuffer> = buildMiniAppEnvelopeAad("GET", "/api/configs/file", "res");

    // 1. 前导 UTF-8 BOM (EF BB BF) 按原始字节进入密文，不被剥离。
    const jsonBytes: Uint8Array<ArrayBuffer> = new TextEncoder().encode('{"ok":true}');
    const bomPrefixedBytes: Uint8Array<ArrayBuffer> = new Uint8Array(3 + jsonBytes.byteLength);
    bomPrefixedBytes.set([0xef, 0xbb, 0xbf], 0);
    bomPrefixedBytes.set(jsonBytes, 3);
    const bomEncryptedRes: Response = await encryptJsonResponseEnvelope(
      new Response(bomPrefixedBytes, { status: 200 }),
      serverKey,
      aad
    );
    const bomEnvelope: Readonly<MiniAppEncryptedEnvelope> | null =
      parseMiniAppEncryptedEnvelope(await bomEncryptedRes.json());
    expect(bomEnvelope).not.toBeNull();
    expect(await decryptEnvelopeRawBytes(serverKey, bomEnvelope!, aad)).toEqual(bomPrefixedBytes);

    // 2. 非法 UTF-8 字节序列按原样加密，不替换为 U+FFFD；两端严格 UTF-8 解密必须拒绝。
    const invalidUtf8Bytes: Uint8Array<ArrayBuffer> = new Uint8Array([0xff, 0xfe, 0x80]);
    const invalidEncryptedRes: Response = await encryptJsonResponseEnvelope(
      new Response(invalidUtf8Bytes, { status: 200 }),
      serverKey,
      aad
    );
    const invalidEnvelope: Readonly<MiniAppEncryptedEnvelope> | null =
      parseMiniAppEncryptedEnvelope(await invalidEncryptedRes.json());
    expect(invalidEnvelope).not.toBeNull();
    expect(await decryptEnvelopeRawBytes(serverKey, invalidEnvelope!, aad)).toEqual(invalidUtf8Bytes);
    expect(
      await decryptMiniAppText({
        cryptoKey: serverKey,
        encrypted: invalidEnvelope!,
        additionalData: aad,
      })
    ).toBeNull();
    await expect(
      frontendDecryptPayload(clientKey, invalidEnvelope!, aad)
    ).rejects.toThrow(MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE);
  });

  test("真实鉴权中间件 runMiniAppAuthorized 经 bytes() 加密业务响应并与前端解包互通，HEAD 跳过响应加密", async (): Promise<void> => {
    const loginResult = await performMiniAppTestEcdhLogin({
      initData: adminInitData(),
      credentialPayload: { password: "wrong-password-for-403-check" },
    });
    // 登录 403 错误路径经 encryptJsonResponseEnvelope 封装，应可由前端 s2cKey 正常解包。
    expect(loginResult.status).toBe(403);
    expect(loginResult.payload.code).toBe("INVALID_PASSWORD");

    const { getBotMiniAppConfig } = await import("../../packages/config/bot");
    const completed = await performMiniAppTestEcdhLogin({
      initData: adminInitData(),
      credentialPayload: { password: getBotMiniAppConfig()!.password },
    });
    expect(completed.status).toBe(200);
    const session: MiniAppLoginSuccessResponse =
      completed.payload as unknown as MiniAppLoginSuccessResponse;
    const clientKey: CryptoKey = await frontendImportKey(session.sessionKey);
    const serverKey: CryptoKey = await importMiniAppAesGcmKey(session.sessionKey);

    const largePayload: Record<string, unknown> = {
      ok: true,
      note: "杂鱼♡中间件大载荷测试",
      blob: "a".repeat(52_000),
    };
    const requestUrl: URL = new URL("http://127.0.0.1:3000/api/status");
    const requestHeaders: Record<string, string> = {
      [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
      [MINI_APP_SESSION_HEADER]: session.sessionToken,
    };

    let handlerRawResponse: Response | null = null;
    let rawBytesSpy: ReturnType<typeof spyOn> | null = null;
    let rawTextSpy: ReturnType<typeof spyOn> | null = null;
    try {
      const response: Response = await runMiniAppAuthorized(
        {
          request: new Request(requestUrl.href, { method: "GET", headers: requestHeaders }),
          url: requestUrl,
          method: "GET",
        },
        MINI_APP_API_AUTH_POLICY,
        (): Response => {
          handlerRawResponse = jsonResponse(largePayload, 200, "req-mw-large");
          rawBytesSpy = spyOn(handlerRawResponse, "bytes");
          rawTextSpy = spyOn(handlerRawResponse, "text");
          return handlerRawResponse;
        }
      );
      expect(rawBytesSpy).not.toBeNull();
      expect(rawBytesSpy!).toHaveBeenCalledTimes(1);
      expect(rawTextSpy!).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      expect(response.headers.get("x-request-id")).toBe("req-mw-large");

      const body: unknown = await response.json();
      expect(frontendIsEnvelope(body)).toBeTrue();
      const envelope: Readonly<MiniAppEncryptedEnvelope> | null = parseMiniAppEncryptedEnvelope(body);
      expect(envelope).not.toBeNull();
      const expectedAad: Uint8Array<ArrayBuffer> = buildMiniAppEnvelopeAad("GET", "/api/status", "res");
      expect(await frontendDecryptPayload(clientKey, envelope!, expectedAad)).toBe(
        JSON.stringify(largePayload)
      );
      expect(
        await decryptMiniAppText({
          cryptoKey: serverKey,
          encrypted: envelope!,
          additionalData: expectedAad,
        })
      ).toBe(JSON.stringify(largePayload));

      // HEAD 请求不经 encryptJsonResponseEnvelope 加密响应体。
      const headResponse: Response = await runMiniAppAuthorized(
        {
          request: new Request(requestUrl.href, { method: "HEAD", headers: requestHeaders }),
          url: requestUrl,
          method: "HEAD",
        },
        MINI_APP_API_AUTH_POLICY,
        (): Response => new Response(null, { status: 204 })
      );
      expect(headResponse.status).toBe(204);
      expect(await headResponse.text()).toBe("");
    } finally {
      rawBytesSpy?.mockRestore();
      rawTextSpy?.mockRestore();
    }
  });
});
