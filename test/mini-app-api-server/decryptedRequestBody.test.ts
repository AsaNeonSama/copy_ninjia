/**
 * Mini App 加密请求解封明文直传上下文专项测试：
 * 1. 验证 `unwrapEncryptedMiniAppRequest` 复用原始 `ctx.request` 不重建 `Headers`/`Request`，通过 `decryptedBodyText` / `decryptedBodyBytes` 直传明文；
 * 2. 验证 `readJsonObjectBody` 对直传明文仍严格执行 UTF-8 字节上限（覆盖 ASCII 与多字节 UTF-8 边界）及非法入参拒绝，且不消费底层流；
 * 3. 验证端到端加密 POST（含超限明文拒 400 与恰好达限放行 200）、DELETE、二进制上传、GET `?e=` 及无中间件直调 handler 均行为一致。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import type { MiniAppLoginSuccessResponse } from "../../packages/types/miniApp/auth";
import type { MiniAppEncryptedEnvelope } from "../../packages/types/miniApp/configs";
import type { MiniAppGalleryUploadResult } from "../../packages/types/miniApp/gallery";
import type { MiniAppIdentityMutationResult } from "../../packages/types/miniApp/identities";
import { imageFixture } from "../helpers/image";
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
const { getAssetConfig } = await import("../../packages/config/assets");
const { BOT_TOKEN, SUPER_ADMIN_USER_ID, getBotMiniAppConfig } = await import(
  "../../packages/config/bot"
);
const {
  MINI_APP_INIT_DATA_HEADER,
  MINI_APP_MAX_JSON_BODY_BYTES,
  MINI_APP_MAX_UPLOAD_BODY_BYTES,
  MINI_APP_SESSION_HEADER,
} = await import("../../packages/consts/miniApp");
const {
  MINI_APP_ENCRYPTED_QUERY_PARAM,
  MINI_APP_MAX_ENCRYPTED_JSON_BODY_BYTES,
} = await import("../../packages/consts/miniAppCrypto");
const { MINI_APP_TOTP_MEMORY_DIR } = await import("../../packages/consts/paths");
const { stopMiniAppServer } = await import("../../packages/mini-app-api-server");
const { handlePostGalleryUploadRoute } = await import(
  "../../packages/mini-app-api-server/handlers/gallery"
);
const { handlePostWhitelistRoute } = await import(
  "../../packages/mini-app-api-server/handlers/identities"
);
const {
  buildMiniAppEnvelopeAad,
  decryptMiniAppText,
  encryptMiniAppEnvelope,
  importMiniAppAesGcmKey,
  parseMiniAppEncryptedEnvelope,
} = await import("../../packages/mini-app-api-server/libs/crypto");
const { readJsonObjectBody } = await import(
  "../../packages/mini-app-api-server/libs/request"
);
const { unwrapEncryptedMiniAppRequest } = await import(
  "../../packages/mini-app-api-server/middleware/encryptedRequest"
);
const {
  encodeUtf8Bytes,
  encryptMiniAppBinary,
  sealMiniAppQuery,
} = await import("../../packages/mini-app-frontend/libs/crypto");
const {
  dispatchRawMiniAppTestRequest,
  performMiniAppTestEcdhLogin,
} = await import("../helpers/miniAppRequest");

const adminInitData: () => string = createAdminInitData({
  botToken: BOT_TOKEN,
  superAdminUserId: SUPER_ADMIN_USER_ID,
});

afterEach(async (): Promise<void> => {
  await stopMiniAppServer();
  rmSync(MINI_APP_TOTP_MEMORY_DIR, { recursive: true, force: true });
  rmSync(getAssetConfig().randomHImageDirectory, { recursive: true, force: true });
  resetMiniAppTestDiskIOState();
  resetIdentityStorageCache();
  resetChatStateCache();
  miniAppAuthSessions.clear();
  miniAppAuthHandshakes.clear();
  miniAppPasswordGuardHolder.current = null;
  miniAppTotpRecordHolder.current = undefined;
});

describe("Mini App 解密请求体直传上下文与字节上限守卫", () => {
  test("readJsonObjectBody 优先按 UTF-8 字节上限校验直传明文且不消费流，缺省时回退流式读取", async (): Promise<void> => {
    let streamReadAttempted: boolean = false;
    const unreadStreamRequest: Request = new Request(
      "http://127.0.0.1:3000/api/identities/whitelist",
      {
        method: "POST",
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
              streamReadAttempted = true;
              controller.error(
                new Error("should not read stream when decryptedBodyText is provided")
              );
            },
          },
          { highWaterMark: 0 }
        ),
      }
    );

    expect(
      await readJsonObjectBody(
        unreadStreamRequest,
        MINI_APP_MAX_JSON_BODY_BYTES,
        JSON.stringify({ id: 500_401, enabled: true })
      )
    ).toEqual({ id: 500_401, enabled: true });
    expect(streamReadAttempted).toBeFalse();
    expect(unreadStreamRequest.bodyUsed).toBeFalse();

    const exactPrefix: string = '{"id":500402,"enabled":true,"pad":"';
    const exactSuffix: string = '"}';
    const exactPadLen: number =
      MINI_APP_MAX_JSON_BODY_BYTES - exactPrefix.length - exactSuffix.length;
    const exactJson: string = `${exactPrefix}${"a".repeat(exactPadLen)}${exactSuffix}`;
    expect(encodeUtf8Bytes(exactJson).byteLength).toBe(MINI_APP_MAX_JSON_BODY_BYTES);
    expect(
      await readJsonObjectBody(
        unreadStreamRequest,
        MINI_APP_MAX_JSON_BODY_BYTES,
        exactJson
      )
    ).not.toBeNull();
    expect(
      await readJsonObjectBody(
        unreadStreamRequest,
        MINI_APP_MAX_JSON_BODY_BYTES,
        `${exactPrefix}${"a".repeat(exactPadLen + 1)}${exactSuffix}`
      )
    ).toBeNull();

    // 多字节 UTF-8：字符数小于上限但编码后 UTF-8 字节数超过上限时必须拒绝。
    const multibyteJson: string = JSON.stringify({
      id: 500_403,
      enabled: true,
      pad: "杂".repeat(Math.floor(MINI_APP_MAX_JSON_BODY_BYTES / 3) + 10),
    });
    expect(multibyteJson.length).toBeLessThan(MINI_APP_MAX_JSON_BODY_BYTES);
    expect(encodeUtf8Bytes(multibyteJson).byteLength).toBeGreaterThan(
      MINI_APP_MAX_JSON_BODY_BYTES
    );
    expect(
      await readJsonObjectBody(
        unreadStreamRequest,
        MINI_APP_MAX_JSON_BODY_BYTES,
        multibyteJson
      )
    ).toBeNull();

    // 非法上限或非普通对象 JSON 一律返回 null。
    expect(await readJsonObjectBody(unreadStreamRequest, -1, "{}")).toBeNull();
    expect(await readJsonObjectBody(unreadStreamRequest, Number.NaN, "{}")).toBeNull();
    expect(await readJsonObjectBody(unreadStreamRequest, 1.5, "{}")).toBeNull();
    expect(await readJsonObjectBody(unreadStreamRequest, 64, "[1,2]")).toBeNull();
    expect(await readJsonObjectBody(unreadStreamRequest, 64, "null")).toBeNull();
    expect(await readJsonObjectBody(unreadStreamRequest, 64, "")).toBeNull();
    expect(await readJsonObjectBody(unreadStreamRequest, 64, "{broken")).toBeNull();

    // 省略 decryptedBodyText 时回退读取 Request 流。
    const plainReq: Request = new Request("http://127.0.0.1:3000/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ok: true }),
    });
    expect(await readJsonObjectBody(plainReq)).toEqual({ ok: true });
  });

  test("unwrapEncryptedMiniAppRequest 直接复用原 ctx.request，端到端加密 POST/DELETE/上传/GET 与直调 handler 均保持一致", async (): Promise<void> => {
    const password: string = getBotMiniAppConfig()!.password;
    const loginBody: MiniAppLoginSuccessResponse = (
      await performMiniAppTestEcdhLogin({
        initData: adminInitData(),
        credentialPayload: { password },
      })
    ).payload as unknown as MiniAppLoginSuccessResponse;
    const cryptoKey: CryptoKey = await importMiniAppAesGcmKey(
      loginBody.sessionKey
    );
    const headers: Record<string, string> = {
      [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
      [MINI_APP_SESSION_HEADER]: loginBody.sessionToken,
    };

    // 1. 加密 POST：外层信封在 64 KiB 内但解密明文超过 32 KiB（ASCII 与多字节 UTF-8）均拒 400；恰好 32 KiB 正常 200。
    const exactPrefix: string = '{"id":500402,"enabled":true,"pad":"';
    const exactSuffix: string = '"}';
    const exactPadLen: number =
      MINI_APP_MAX_JSON_BODY_BYTES - exactPrefix.length - exactSuffix.length;
    const exactJson: string = `${exactPrefix}${"a".repeat(exactPadLen)}${exactSuffix}`;
    const multibyteOversizedJson: string = JSON.stringify({
      id: 500_403,
      enabled: true,
      pad: "杂".repeat(Math.floor(MINI_APP_MAX_JSON_BODY_BYTES / 3) + 10),
    });

    for (const oversizedPlain of [
      `${exactPrefix}${"a".repeat(exactPadLen + 1)}${exactSuffix}`,
      multibyteOversizedJson,
    ]) {
      const oversizedEnv: Readonly<MiniAppEncryptedEnvelope> =
        await encryptMiniAppEnvelope(
          cryptoKey,
          oversizedPlain,
          buildMiniAppEnvelopeAad("POST", "/api/identities/whitelist", "req")
        );
      const oversizedRes: Response = await dispatchRawMiniAppTestRequest(
        new Request("http://127.0.0.1:3000/api/identities/whitelist", {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(oversizedEnv),
        })
      );
      expect(oversizedRes.status).toBe(400);
      const errEnv: Readonly<MiniAppEncryptedEnvelope> =
        parseMiniAppEncryptedEnvelope(await oversizedRes.json())!;
      expect(
        JSON.parse(
          (await decryptMiniAppText({
            cryptoKey,
            encrypted: errEnv,
            additionalData: buildMiniAppEnvelopeAad(
              "POST",
              "/api/identities/whitelist",
              "res"
            ),
          }))!
        )
      ).toEqual({ error: "INVALID_IDENTITY_PARAMS" });
    }

    const boundaryEnv: Readonly<MiniAppEncryptedEnvelope> =
      await encryptMiniAppEnvelope(
        cryptoKey,
        exactJson,
        buildMiniAppEnvelopeAad("POST", "/api/identities/whitelist", "req")
      );
    const boundaryRes: Response = await dispatchRawMiniAppTestRequest(
      new Request("http://127.0.0.1:3000/api/identities/whitelist", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(boundaryEnv),
      })
    );
    expect(boundaryRes.status).toBe(200);

    // 2. unwrapEncryptedMiniAppRequest：GET(?e=)、JSON POST、二进制上传均复用原 ctx.request 引用。
    const sealedQuery: string = await sealMiniAppQuery(
      cryptoKey,
      "page=2&pageSize=10",
      "GET /api/gallery"
    );
    const getUrl: URL = new URL(
      `http://127.0.0.1:3000/api/gallery?${MINI_APP_ENCRYPTED_QUERY_PARAM}=${encodeURIComponent(sealedQuery)}`
    );
    const getReq: Request = new Request(getUrl.href, { method: "GET", headers });
    const unwrappedGet = await unwrapEncryptedMiniAppRequest({
      ctx: { request: getReq, url: getUrl, method: "GET" },
      routePath: "/api/gallery",
      cryptoKey,
      seenRequestIvs: new Set<string>(),
      encryptBinaryRequest: false,
      maxBodyBytes: MINI_APP_MAX_ENCRYPTED_JSON_BODY_BYTES,
    });
    expect(unwrappedGet.ok).toBeTrue();
    if (unwrappedGet.ok) {
      expect(unwrappedGet.url.searchParams.get("page")).toBe("2");
      expect(unwrappedGet.decryptedBodyText).toBeUndefined();
      expect(unwrappedGet.decryptedBodyBytes).toBeUndefined();
    }

    const postPlain: string = JSON.stringify({ id: 500_404, enabled: true });
    const postEnv: Readonly<MiniAppEncryptedEnvelope> =
      await encryptMiniAppEnvelope(
        cryptoKey,
        postPlain,
        buildMiniAppEnvelopeAad("POST", "/api/identities/whitelist", "req")
      );
    const postUrl: URL = new URL("http://127.0.0.1:3000/api/identities/whitelist");
    const postReq: Request = new Request(postUrl.href, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(postEnv),
    });
    const unwrappedPost = await unwrapEncryptedMiniAppRequest({
      ctx: { request: postReq, url: postUrl, method: "POST" },
      routePath: "/api/identities/whitelist",
      cryptoKey,
      seenRequestIvs: new Set<string>(),
      encryptBinaryRequest: false,
      maxBodyBytes: MINI_APP_MAX_ENCRYPTED_JSON_BODY_BYTES,
    });
    expect(unwrappedPost.ok).toBeTrue();
    if (unwrappedPost.ok) {
      expect(unwrappedPost.decryptedBodyText).toBe(postPlain);
      expect(unwrappedPost.decryptedBodyBytes).toBeUndefined();
    }

    const pngBytes: Uint8Array = await new Bun.Image(imageFixture(8, 8))
      .png()
      .bytes();
    const encryptedPngFrame: Uint8Array<ArrayBuffer> = await encryptMiniAppBinary(
      cryptoKey,
      pngBytes,
      buildMiniAppEnvelopeAad("POST", "/api/gallery/upload", "req")
    );
    const uploadUrl: URL = new URL("http://127.0.0.1:3000/api/gallery/upload");
    const uploadReq: Request = new Request(uploadUrl.href, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/octet-stream" },
      body: encryptedPngFrame,
    });
    const unwrappedUpload = await unwrapEncryptedMiniAppRequest({
      ctx: { request: uploadReq, url: uploadUrl, method: "POST" },
      routePath: "/api/gallery/upload",
      cryptoKey,
      seenRequestIvs: new Set<string>(),
      encryptBinaryRequest: true,
      maxBodyBytes: MINI_APP_MAX_UPLOAD_BODY_BYTES,
    });
    expect(unwrappedUpload.ok).toBeTrue();
    if (unwrappedUpload.ok) {
      expect(unwrappedUpload.decryptedBodyBytes).toEqual(pngBytes);
      expect(unwrappedUpload.decryptedBodyText).toBeUndefined();
    }

    // 3. 加密 DELETE /api/totp 与直调 handler（无中间件与直传字节）均正常工作。
    const deleteEnv: Readonly<MiniAppEncryptedEnvelope> =
      await encryptMiniAppEnvelope(
        cryptoKey,
        "{}",
        buildMiniAppEnvelopeAad("DELETE", "/api/totp", "req")
      );
    const deleteRes: Response = await dispatchRawMiniAppTestRequest(
      new Request("http://127.0.0.1:3000/api/totp", {
        method: "DELETE",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(deleteEnv),
      })
    );
    expect(deleteRes.status).toBe(200);

    const directWhitelistRes: Response = await handlePostWhitelistRoute(
      new Request("http://127.0.0.1:3000/api/identities/whitelist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: 500_405, enabled: true }),
      })
    );
    expect(directWhitelistRes.status).toBe(200);
    expect(((await directWhitelistRes.json()) as MiniAppIdentityMutationResult).id).toBe(
      500_405
    );

    const galleryDir: string = getAssetConfig().randomHImageDirectory;
    rmSync(galleryDir, { recursive: true, force: true });
    mkdirSync(galleryDir, { recursive: true });
    const failingStreamRequest: Request = new Request(
      "http://127.0.0.1:3000/api/gallery/upload",
      {
        method: "POST",
        body: new ReadableStream<Uint8Array>({
          start(controller: ReadableStreamDefaultController<Uint8Array>): void {
            controller.error(new Error("should not call request.bytes() when decryptedBodyBytes is provided"));
          },
        }),
      }
    );
    const directUploadWithBytesRes: Response = await handlePostGalleryUploadRoute(
      failingStreamRequest,
      pngBytes
    );
    expect(directUploadWithBytesRes.status).toBe(200);
    expect(
      ((await directUploadWithBytesRes.json()) as MiniAppGalleryUploadResult).outcome
    ).toBe("added");

    const directUploadFallbackRes: Response = await handlePostGalleryUploadRoute(
      new Request("http://127.0.0.1:3000/api/gallery/upload", {
        method: "POST",
        body: pngBytes,
      })
    );
    expect(directUploadFallbackRes.status).toBe(200);
    expect(
      ((await directUploadFallbackRes.json()) as MiniAppGalleryUploadResult).outcome
    ).toBe("existing");
  });
});
