/**
 * Mini App 单密钥纪元 AES-256-GCM 请求 IV 硬上限（4,096）与 IV 水位（3,072）主动滑动密钥轮换专项测试：
 * 覆盖未达水位不轮换、未到 `nextRefreshAt` 先达水位即提前轮换并重置 IV 集合与随机冷却时间、
 * 单请求内 `?e=` 查询串与 JSON 请求体复用同一 IV 立即拒绝、
 * 旧纪元并发在途余量与重新附带密文、非轮换二进制路由（`/api/gallery/file`）与硬上限吊销、
 * 2 小时绝对寿命封顶以及 `400` 失败解密绝不触发轮换。
 */

import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  MiniAppAuthSession,
  MiniAppLoginSuccessResponse,
} from "../../packages/types/miniApp/auth";
import type { MiniAppEncryptedEnvelope } from "../../packages/types/miniApp/configs";
import {
  createAdminInitData,
  installMiniAppTestDiskIOMock,
  resetMiniAppTestDiskIOState,
} from "../helpers/miniAppInitData";

installMiniAppTestDiskIOMock();

const {
  miniAppAuthHandshakes,
  miniAppAuthSessions,
  miniAppAuthSessionWatermark,
  miniAppGalleryDownloadTickets,
  miniAppPasswordGuardHolder,
  miniAppTotpRecordHolder,
} = await import("../../packages/cache/main/miniApp");
const { getAssetConfig } = await import("../../packages/config/assets");
const { BOT_TOKEN, SUPER_ADMIN_USER_ID, getBotMiniAppConfig } = await import(
  "../../packages/config/bot"
);
const {
  MINI_APP_INIT_DATA_HEADER,
  MINI_APP_SESSION_EXPIRES_AT_HEADER,
  MINI_APP_SESSION_HEADER,
  MINI_APP_SESSION_MAX_LIFETIME_MS,
  MINI_APP_SESSION_PREVIOUS_GRACE_MS,
  MINI_APP_SESSION_REFRESH_MAX_MS,
  MINI_APP_SESSION_REFRESH_MIN_MS,
  MINI_APP_SESSION_TTL_MS,
} = await import("../../packages/consts/miniApp");
const {
  MINI_APP_AES_GCM_TAG_BITS,
  MINI_APP_ENCRYPTED_QUERY_PARAM,
  MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE,
  MINI_APP_SESSION_KEY_HEADER,
  MINI_APP_SESSION_MAX_SEEN_REQUEST_IVS,
  MINI_APP_SESSION_ROTATE_AT_SEEN_IVS,
} = await import("../../packages/consts/miniAppCrypto");
const { MINI_APP_TOTP_MEMORY_DIR } = await import("../../packages/consts/paths");
const { stopMiniAppServer } = await import("../../packages/mini-app-api-server");
const { issueMiniAppAuthSession } = await import(
  "../../packages/mini-app-api-server/auth/sessionLifecycle"
);
const { issueMiniAppGalleryDownloadTicket } = await import(
  "../../packages/mini-app-api-server/auth/downloadTicket"
);
const { clearPendingMiniAppSessionKey } = await import(
  "../../packages/mini-app-api-server/auth/sessionLifecycle"
);
const { commitMiniAppSessionAccess } = await import(
  "../../packages/mini-app-api-server/auth/sessionCommit"
);
const {
  evaluateMiniAppSessionRequestIvs,
  purgeExpiredAuthSessions,
} = await import("../../packages/mini-app-api-server/auth/sessionLookup");
const {
  buildMiniAppEnvelopeAad,
  decryptMiniAppText,
  encryptMiniAppEnvelope,
  importMiniAppAesGcmKey,
  parseMiniAppEncryptedEnvelope,
} = await import("../../packages/mini-app-api-server/libs/crypto");
const {
  sealMiniAppQuery,
  unsealRotatedSessionKey: frontendUnsealRotatedSessionKey,
} = await import("../../packages/mini-app-frontend/libs/crypto");
const {
  dispatchRawMiniAppTestRequest,
  performMiniAppTestEcdhLogin,
} = await import("../helpers/miniAppRequest");

const adminInitData: () => string = createAdminInitData({
  botToken: BOT_TOKEN,
  superAdminUserId: SUPER_ADMIN_USER_ID,
});

/**
 * 为指定会话的 `seenRequestIvs` 补齐占位 IV 至目标条目数。
 * @param session 目标会话记录。
 * @param targetSize 期望填充后的集合大小。
 * @param prefix 占位 IV 前缀。
 */
function fillSeenRequestIvs(
  session: Readonly<MiniAppAuthSession>,
  targetSize: number,
  prefix: string
): void {
  for (let i: number = session.seenRequestIvs.size; i < targetSize; i += 1) {
    session.seenRequestIvs.add(`${prefix}-${i}`);
  }
}

/**
 * 构造发送至 `POST /api/totp/setup` 的单 IV 加密空对象请求。
 * @param sessionToken 会话令牌。
 * @param cryptoKey 对应的 AES-256-GCM 密钥句柄。
 * @returns 可直接投递的 `Request`。
 */
async function buildEncryptedTotpSetupRequest(
  sessionToken: string,
  cryptoKey: CryptoKey
): Promise<Request> {
  const envelope: Readonly<MiniAppEncryptedEnvelope> =
    await encryptMiniAppEnvelope(
      cryptoKey,
      "{}",
      buildMiniAppEnvelopeAad("POST", "/api/totp/setup", "req")
    );
  return new Request("http://127.0.0.1:3000/api/totp/setup", {
    method: "POST",
    headers: {
      [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
      [MINI_APP_SESSION_HEADER]: sessionToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(envelope),
  });
}

afterEach(async (): Promise<void> => {
  await stopMiniAppServer();
  rmSync(getAssetConfig().randomHImageDirectory, { recursive: true, force: true });
  rmSync(MINI_APP_TOTP_MEMORY_DIR, { recursive: true, force: true });
  resetMiniAppTestDiskIOState();
  miniAppAuthSessions.clear();
  miniAppAuthHandshakes.clear();
  miniAppGalleryDownloadTickets.clear();
  miniAppPasswordGuardHolder.current = null;
  miniAppTotpRecordHolder.current = undefined;
  setSystemTime();
});

describe("Mini App AES-256-GCM IV 水位主动轮换与硬上限防护", () => {
  test("未到 nextRefreshAt 但达 IV 水位时立即主动轮换密钥、重置 IV 集合与冷却间隔，且保留旧纪元并发余量", async () => {
    expect(MINI_APP_SESSION_ROTATE_AT_SEEN_IVS).toBeGreaterThan(0);
    expect(MINI_APP_SESSION_ROTATE_AT_SEEN_IVS).toBeLessThan(
      MINI_APP_SESSION_MAX_SEEN_REQUEST_IVS
    );

    const baseMs: number = 1_786_500_000_000;
    setSystemTime(new Date(baseMs));
    const password: string = getBotMiniAppConfig()!.password;
    const login: MiniAppLoginSuccessResponse = (
      await performMiniAppTestEcdhLogin({
        initData: adminInitData(),
        credentialPayload: { password },
      })
    ).payload as unknown as MiniAppLoginSuccessResponse;
    const oldKey: CryptoKey = await importMiniAppAesGcmKey(login.sessionKey);
    const initialSession: Readonly<MiniAppAuthSession> =
      miniAppAuthSessions.get(login.sessionToken)!;

    // 1. 仍在最短冷却期 5s 内（+1s）且未达水位（差 1 条）：绝不触发轮换。
    const preWatermarkMs: number = baseMs + 1_000;
    expect(preWatermarkMs).toBeLessThan(initialSession.nextRefreshAt);
    setSystemTime(new Date(preWatermarkMs));
    fillSeenRequestIvs(
      initialSession,
      MINI_APP_SESSION_ROTATE_AT_SEEN_IVS - 2,
      "pre-watermark"
    );

    const belowRes: Response = await dispatchRawMiniAppTestRequest(
      await buildEncryptedTotpSetupRequest(login.sessionToken, oldKey)
    );
    expect(belowRes.status).toBe(200);
    expect(belowRes.headers.get(MINI_APP_SESSION_HEADER)).toBeNull();
    expect(belowRes.headers.get(MINI_APP_SESSION_KEY_HEADER)).toBeNull();
    expect(miniAppAuthSessions.get(login.sessionToken)?.seenRequestIvs.size).toBe(
      MINI_APP_SESSION_ROTATE_AT_SEEN_IVS - 1
    );

    // 2. 下一条加密请求将 seenRequestIvs.size 推至水位（仍在最短 5s 冷却期内，+2s）：
    // 立即主动轮换令牌与密钥、清空新纪元 IV 集合，并从当前时刻重新采样 [5s, 5min] 随机冷却。
    const rotateMs: number = baseMs + 2_000;
    expect(rotateMs).toBeLessThan(initialSession.nextRefreshAt);
    setSystemTime(new Date(rotateMs));
    const rotateRes: Response = await dispatchRawMiniAppTestRequest(
      await buildEncryptedTotpSetupRequest(login.sessionToken, oldKey)
    );
    expect(rotateRes.status).toBe(200);

    const newToken: string | null = rotateRes.headers.get(MINI_APP_SESSION_HEADER);
    const sealedNewKey: string | null = rotateRes.headers.get(
      MINI_APP_SESSION_KEY_HEADER
    );
    const refreshedExpiresAt: number = Number(
      rotateRes.headers.get(MINI_APP_SESSION_EXPIRES_AT_HEADER)
    );
    expect(newToken).not.toBeNull();
    expect(newToken).not.toBe(login.sessionToken);
    expect(sealedNewKey).not.toBeNull();
    expect(refreshedExpiresAt).toBe(rotateMs + MINI_APP_SESSION_TTL_MS);

    // 响应体仍使用本次请求匹配的旧密钥加密，新密钥可按新令牌 AAD 正常解封。
    const rotateEnvelope: Readonly<MiniAppEncryptedEnvelope> | null =
      parseMiniAppEncryptedEnvelope(await rotateRes.json());
    expect(rotateEnvelope).not.toBeNull();
    expect(
      await decryptMiniAppText({
        cryptoKey: oldKey,
        encrypted: rotateEnvelope!,
        additionalData: buildMiniAppEnvelopeAad("POST", "/api/totp/setup", "res"),
      })
    ).not.toBeNull();
    const unsealedKeyHex: string | null = await frontendUnsealRotatedSessionKey(
      oldKey,
      sealedNewKey!,
      newToken!
    );
    expect(unsealedKeyHex).not.toBeNull();
    const newKey: CryptoKey = await importMiniAppAesGcmKey(unsealedKeyHex!);

    const rotatedSession: Readonly<MiniAppAuthSession> =
      miniAppAuthSessions.get(newToken!)!;
    expect(rotatedSession.seenRequestIvs.size).toBe(0);
    expect(rotatedSession.previousToken).toBe(login.sessionToken);
    expect(rotatedSession.previousSeenRequestIvs?.size).toBe(
      MINI_APP_SESSION_ROTATE_AT_SEEN_IVS
    );
    expect(rotatedSession.createdAt).toBe(rotateMs);
    const resampledDelayMs: number =
      rotatedSession.nextRefreshAt - rotatedSession.createdAt;
    expect(resampledDelayMs).toBeGreaterThanOrEqual(MINI_APP_SESSION_REFRESH_MIN_MS);
    expect(resampledDelayMs).toBeLessThanOrEqual(MINI_APP_SESSION_REFRESH_MAX_MS);

    // 3. 轮换后并发在途旧令牌请求在旧纪元余量内（3,072 -> 4,096）照常放行，
    // 不再次轮换并原样重新附带同一新令牌与轮换密文。
    const inFlightOldRes: Response = await dispatchRawMiniAppTestRequest(
      await buildEncryptedTotpSetupRequest(login.sessionToken, oldKey)
    );
    expect(inFlightOldRes.status).toBe(200);
    expect(inFlightOldRes.headers.get(MINI_APP_SESSION_HEADER)).toBe(newToken);
    expect(inFlightOldRes.headers.get(MINI_APP_SESSION_KEY_HEADER)).toBe(
      sealedNewKey
    );
    expect(miniAppAuthSessions.get(newToken!)?.previousSeenRequestIvs?.size).toBe(
      MINI_APP_SESSION_ROTATE_AT_SEEN_IVS + 1
    );

    // 4. 客户端切换至新令牌与新密钥提交首个请求：立即作废旧纪元 IV 集合且在重置后的冷却期内不重复轮换。
    setSystemTime(new Date(rotateMs + 1_000));
    const confirmRes: Response = await dispatchRawMiniAppTestRequest(
      await buildEncryptedTotpSetupRequest(newToken!, newKey)
    );
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.headers.get(MINI_APP_SESSION_HEADER)).toBeNull();
    expect(confirmRes.headers.get(MINI_APP_SESSION_KEY_HEADER)).toBeNull();
    const confirmedSession: Readonly<MiniAppAuthSession> =
      miniAppAuthSessions.get(newToken!)!;
    expect(confirmedSession.previousToken).toBeUndefined();
    expect(confirmedSession.previousSeenRequestIvs).toBeUndefined();
    expect(confirmedSession.seenRequestIvs.size).toBe(1);
  });

  test("非轮换二进制路由达水位不轮换、下一条加密响应路由立即轮换恢复，且超硬上限仍吊销；400 失败解密不触发轮换", async () => {
    const baseMs: number = 1_786_600_000_000;
    setSystemTime(new Date(baseMs));
    const galleryDir: string = getAssetConfig().randomHImageDirectory;
    mkdirSync(galleryDir, { recursive: true });
    const fileName: string = "iv-watermark-sample.png";
    await Bun.write(
      join(galleryDir, fileName),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );

    const password: string = getBotMiniAppConfig()!.password;
    const login: MiniAppLoginSuccessResponse = (
      await performMiniAppTestEcdhLogin({
        initData: adminInitData(),
        credentialPayload: { password },
      })
    ).payload as unknown as MiniAppLoginSuccessResponse;
    const cryptoKey: CryptoKey = await importMiniAppAesGcmKey(login.sessionKey);
    const session: Readonly<MiniAppAuthSession> =
      miniAppAuthSessions.get(login.sessionToken)!;

    // 1. 推进至水位前 1 条并通过 encryptResponse: false 的 /api/gallery/file 跨过水位：
    // 二进制图片流不轮换会话密钥，且在硬上限余量内继续放行。
    setSystemTime(new Date(baseMs + 1_000));
    fillSeenRequestIvs(
      session,
      MINI_APP_SESSION_ROTATE_AT_SEEN_IVS - 1,
      "gallery-file"
    );
    const sealedFileQuery: string = await sealMiniAppQuery(
      cryptoKey,
      `fileName=${fileName}`,
      "GET /api/gallery/file"
    );
    const galleryFileRes: Response = await dispatchRawMiniAppTestRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?${MINI_APP_ENCRYPTED_QUERY_PARAM}=${encodeURIComponent(sealedFileQuery)}`,
        {
          method: "GET",
          headers: {
            [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
            [MINI_APP_SESSION_HEADER]: login.sessionToken,
          },
        }
      )
    );
    expect(galleryFileRes.status).toBe(200);
    expect(galleryFileRes.headers.get(MINI_APP_SESSION_HEADER)).toBeNull();
    expect(galleryFileRes.headers.get(MINI_APP_SESSION_KEY_HEADER)).toBeNull();
    expect(session.seenRequestIvs.size).toBe(MINI_APP_SESSION_ROTATE_AT_SEEN_IVS);

    // 2. 在已达水位状态下发送畸形加密信封（400 INVALID_ENCRYPTED_PAYLOAD）：绝不触发轮换。
    const badRes: Response = await dispatchRawMiniAppTestRequest(
      new Request("http://127.0.0.1:3000/api/totp/setup", {
        method: "POST",
        headers: {
          [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
          [MINI_APP_SESSION_HEADER]: login.sessionToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ encrypted: true, iv: "bad", payload: "bad" }),
      })
    );
    expect(badRes.status).toBe(400);
    expect(badRes.headers.get(MINI_APP_SESSION_HEADER)).toBeNull();
    expect(badRes.headers.get(MINI_APP_SESSION_KEY_HEADER)).toBeNull();
    const badEnvelope: Readonly<MiniAppEncryptedEnvelope> | null =
      parseMiniAppEncryptedEnvelope(await badRes.json());
    const badBodyText: string | null = await decryptMiniAppText({
      cryptoKey,
      encrypted: badEnvelope!,
      additionalData: buildMiniAppEnvelopeAad("POST", "/api/totp/setup", "res"),
    });
    expect(JSON.parse(badBodyText!)).toEqual({
      error: MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE,
    });

    // 3. 即使已填满至硬上限，零 IV 的 encryptResponse: true 路由（GET /api/status）仍可立即触发轮换救活会话。
    fillSeenRequestIvs(session, MINI_APP_SESSION_MAX_SEEN_REQUEST_IVS, "full-cap");
    const recoverRes: Response = await dispatchRawMiniAppTestRequest(
      new Request("http://127.0.0.1:3000/api/status", {
        method: "GET",
        headers: {
          [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
          [MINI_APP_SESSION_HEADER]: login.sessionToken,
        },
      })
    );
    expect(recoverRes.status).toBe(200);
    const recoveredToken: string | null = recoverRes.headers.get(
      MINI_APP_SESSION_HEADER
    );
    expect(recoveredToken).not.toBeNull();
    expect(recoveredToken).not.toBe(login.sessionToken);
    expect(miniAppAuthSessions.get(recoveredToken!)?.seenRequestIvs.size).toBe(0);

    // 4. 新会话若持续跳过轮换直到已达硬上限，再提交携带 IV 的加密请求仍直接 401 SESSION_EXPIRED 并吊销会话。
    const secondLogin: MiniAppLoginSuccessResponse = (
      await performMiniAppTestEcdhLogin({
        initData: adminInitData(),
        credentialPayload: { password },
      })
    ).payload as unknown as MiniAppLoginSuccessResponse;
    const secondKey: CryptoKey = await importMiniAppAesGcmKey(secondLogin.sessionKey);
    const secondSession: Readonly<MiniAppAuthSession> =
      miniAppAuthSessions.get(secondLogin.sessionToken)!;
    fillSeenRequestIvs(
      secondSession,
      MINI_APP_SESSION_MAX_SEEN_REQUEST_IVS,
      "hard-cap"
    );
    const overflowSealedQuery: string = await sealMiniAppQuery(
      secondKey,
      `fileName=${fileName}`,
      "GET /api/gallery/file"
    );
    const overflowRes: Response = await dispatchRawMiniAppTestRequest(
      new Request(
        `http://127.0.0.1:3000/api/gallery/file?${MINI_APP_ENCRYPTED_QUERY_PARAM}=${encodeURIComponent(overflowSealedQuery)}`,
        {
          method: "GET",
          headers: {
            [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
            [MINI_APP_SESSION_HEADER]: secondLogin.sessionToken,
          },
        }
      )
    );
    expect(overflowRes.status).toBe(401);
    expect(((await overflowRes.json()) as { readonly error: string }).error).toBe(
      "SESSION_EXPIRED"
    );
    expect(miniAppAuthSessions.has(secondLogin.sessionToken)).toBeFalse();
  });

  test("接近 2 小时绝对寿命上限时由 IV 水位触发的轮换仍严守 absoluteExpiresAt 封顶", async () => {
    const baseMs: number = 1_786_700_000_000;
    setSystemTime(new Date(baseMs));
    const password: string = getBotMiniAppConfig()!.password;
    const login: MiniAppLoginSuccessResponse = (
      await performMiniAppTestEcdhLogin({
        initData: adminInitData(),
        credentialPayload: { password },
      })
    ).payload as unknown as MiniAppLoginSuccessResponse;
    const absoluteExpiresAt: number = baseMs + MINI_APP_SESSION_MAX_LIFETIME_MS;
    let currentToken: string = login.sessionToken;
    let currentKey: CryptoKey = await importMiniAppAesGcmKey(login.sessionKey);

    // 沿 45 分钟滑动窗分两步推进至距离 2 小时绝对上限仅剩 10 分钟，并获得新的 nextRefreshAt（位于 nearEndMs + [5s, 5min]）。
    const checkpoints: readonly number[] = [
      baseMs + MINI_APP_SESSION_TTL_MS - 5 * 60_000,
      baseMs + 2 * (MINI_APP_SESSION_TTL_MS - 5 * 60_000),
      absoluteExpiresAt - 10 * 60_000,
    ];
    for (const checkpointMs of checkpoints) {
      setSystemTime(new Date(checkpointMs));
      const stepRotateRes: Response = await dispatchRawMiniAppTestRequest(
        await buildEncryptedTotpSetupRequest(currentToken, currentKey)
      );
      expect(stepRotateRes.status).toBe(200);
      const nextToken: string = stepRotateRes.headers.get(MINI_APP_SESSION_HEADER)!;
      const nextKeyHex: string = (await frontendUnsealRotatedSessionKey(
        currentKey,
        stepRotateRes.headers.get(MINI_APP_SESSION_KEY_HEADER)!,
        nextToken
      ))!;
      currentToken = nextToken;
      currentKey = await importMiniAppAesGcmKey(nextKeyHex);
    }

    const nearEndMs: number = checkpoints[checkpoints.length - 1]!;

    // 在冷却期内（+1s）通过 IV 水位触发主动轮换：expiresAt 必须被锁在 absoluteExpiresAt，不得突破 2 小时封顶。
    const watermarkNearEndMs: number = nearEndMs + 1_000;
    setSystemTime(new Date(watermarkNearEndMs));
    const lateSession: Readonly<MiniAppAuthSession> =
      miniAppAuthSessions.get(currentToken)!;
    expect(watermarkNearEndMs).toBeLessThan(lateSession.nextRefreshAt);
    fillSeenRequestIvs(
      lateSession,
      MINI_APP_SESSION_ROTATE_AT_SEEN_IVS - 1,
      "late-watermark"
    );
    const watermarkRotateRes: Response = await dispatchRawMiniAppTestRequest(
      await buildEncryptedTotpSetupRequest(currentToken, currentKey)
    );
    expect(watermarkRotateRes.status).toBe(200);
    const finalToken: string | null = watermarkRotateRes.headers.get(
      MINI_APP_SESSION_HEADER
    );
    expect(finalToken).not.toBeNull();
    expect(finalToken).not.toBe(currentToken);
    expect(
      Number(watermarkRotateRes.headers.get(MINI_APP_SESSION_EXPIRES_AT_HEADER))
    ).toBe(absoluteExpiresAt);
    expect(miniAppAuthSessions.get(finalToken!)?.expiresAt).toBe(absoluteExpiresAt);
    expect(miniAppAuthSessions.get(finalToken!)?.seenRequestIvs.size).toBe(0);
  });

  test("会话清理水位在无到期事件时跳过全表扫描，并在宽限期截止与清空表时准确更新", () => {
    const baseMs: number = 1_786_800_000_000;
    miniAppAuthSessions.clear();
    purgeExpiredAuthSessions(baseMs);
    expect(miniAppAuthSessionWatermark.nextPurgeAt).toBe(Number.POSITIVE_INFINITY);

    const issued: Readonly<MiniAppAuthSession> = issueMiniAppAuthSession(baseMs);
    expect(miniAppAuthSessionWatermark.nextPurgeAt).toBe(
      baseMs + MINI_APP_SESSION_PREVIOUS_GRACE_MS + 1
    );
    clearPendingMiniAppSessionKey(issued.token);
    expect(miniAppAuthSessionWatermark.nextPurgeAt).toBe(issued.expiresAt);

    // 旋转会话后，水位应收紧到旧令牌并发宽限期截止时刻（createdAt + GRACE + 1）。
    const rotateMs: number = issued.nextRefreshAt + 1;
    const commitResult = commitMiniAppSessionAccess({
      session: issued,
      requestToken: issued.token,
      matchedViaPrevious: false,
      allowRotation: true,
      nowMs: rotateMs,
    });
    expect(commitResult.ok).toBeTrue();
    if (!commitResult.ok || !commitResult.rotated) {
      throw new Error("Expected session rotation.");
    }
    const rotated: Readonly<MiniAppAuthSession> = commitResult.session;
    const graceDeadline: number =
      rotated.createdAt + MINI_APP_SESSION_PREVIOUS_GRACE_MS + 1;
    expect(miniAppAuthSessionWatermark.nextPurgeAt).toBe(graceDeadline);

    // 水位之前调用 purgeExpiredAuthSessions 应 O(1) 短路，不遍历 miniAppAuthSessions。
    const forEachSpy = spyOn(miniAppAuthSessions, "forEach");
    try {
      purgeExpiredAuthSessions(graceDeadline - 1);
      expect(forEachSpy).not.toHaveBeenCalled();

      // 到达宽限期截止时刻触发扫描，清理 previousToken 并将水位推进至会话到期时刻。
      purgeExpiredAuthSessions(graceDeadline);
      expect(forEachSpy).toHaveBeenCalledTimes(1);
    } finally {
      forEachSpy.mockRestore();
    }

    const afterGrace: Readonly<MiniAppAuthSession> | undefined =
      miniAppAuthSessions.get(rotated.token);
    expect(afterGrace).toBeDefined();
    expect(afterGrace?.previousToken).toBeUndefined();
    expect(miniAppAuthSessionWatermark.nextPurgeAt).toBe(afterGrace!.expiresAt);

    // 外部直接 clear() 后再次调用清理，水位自动重置回 Infinity。
    miniAppAuthSessions.clear();
    purgeExpiredAuthSessions(graceDeadline + 10);
    expect(miniAppAuthSessionWatermark.nextPurgeAt).toBe(Number.POSITIVE_INFINITY);
  });

  test("提交期间并发请求跨过 4096 IV 硬上限时在 commit 阶段按谱系吊销会话及关联下载票据", async () => {
    const baseMs: number = 1_786_900_000_000;
    setSystemTime(new Date(baseMs));
    const galleryDir: string = getAssetConfig().randomHImageDirectory;
    mkdirSync(galleryDir, { recursive: true });
    const fileName: string = "iv-concurrent-cap.png";
    await Bun.write(
      join(galleryDir, fileName),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );

    const password: string = getBotMiniAppConfig()!.password;
    const login: MiniAppLoginSuccessResponse = (
      await performMiniAppTestEcdhLogin({
        initData: adminInitData(),
        credentialPayload: { password },
      })
    ).payload as unknown as MiniAppLoginSuccessResponse;
    const cryptoKey: CryptoKey = await importMiniAppAesGcmKey(login.sessionKey);
    const session: Readonly<MiniAppAuthSession> =
      miniAppAuthSessions.get(login.sessionToken)!;
    const ticket = issueMiniAppGalleryDownloadTicket({
      sessionLineageId: session.lineageId,
      fileName,
      downloadFileName: fileName,
      nowMs: baseMs,
    });

    // 预填充至 4095 条，使两个并发请求同时通过 unwrap 阶段 IV 预检，随后第二条在 commit 阶段撞上 4096 硬上限。
    fillSeenRequestIvs(
      session,
      MINI_APP_SESSION_MAX_SEEN_REQUEST_IVS - 1,
      "race-cap"
    );

    const sealedQuery1: string = await sealMiniAppQuery(
      cryptoKey,
      `fileName=${fileName}`,
      "GET /api/gallery/file"
    );
    const sealedQuery2: string = await sealMiniAppQuery(
      cryptoKey,
      `fileName=${fileName}`,
      "GET /api/gallery/file"
    );

    const firstEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const releaseFirst: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const secondEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const releaseSecond: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    let decryptCalls: number = 0;
    const realDecrypt: typeof crypto.subtle.decrypt = crypto.subtle.decrypt.bind(
      crypto.subtle
    );
    const decryptSpy = spyOn(crypto.subtle, "decrypt").mockImplementation(
      async (
        ...args: Parameters<typeof crypto.subtle.decrypt>
      ): Promise<ArrayBuffer> => {
        decryptCalls += 1;
        const callIndex: number = decryptCalls;
        const plain: ArrayBuffer = await realDecrypt(...args);
        if (callIndex === 1) {
          firstEntered.resolve();
          await releaseFirst.promise;
        } else if (callIndex === 2) {
          secondEntered.resolve();
          await releaseSecond.promise;
        }
        return plain;
      }
    );

    try {
      const req1Promise: Promise<Response> = dispatchRawMiniAppTestRequest(
        new Request(
          `http://127.0.0.1:3000/api/gallery/file?${MINI_APP_ENCRYPTED_QUERY_PARAM}=${encodeURIComponent(sealedQuery1)}`,
          {
            method: "GET",
            headers: {
              [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
              [MINI_APP_SESSION_HEADER]: login.sessionToken,
            },
          }
        )
      );
      const req2Promise: Promise<Response> = dispatchRawMiniAppTestRequest(
        new Request(
          `http://127.0.0.1:3000/api/gallery/file?${MINI_APP_ENCRYPTED_QUERY_PARAM}=${encodeURIComponent(sealedQuery2)}`,
          {
            method: "GET",
            headers: {
              [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
              [MINI_APP_SESSION_HEADER]: login.sessionToken,
            },
          }
        )
      );

      await firstEntered.promise;
      await secondEntered.promise;
      releaseFirst.resolve();
      const firstRes: Response = await req1Promise;
      expect(firstRes.status).toBe(200);
      expect(session.seenRequestIvs.size).toBe(MINI_APP_SESSION_MAX_SEEN_REQUEST_IVS);

      releaseSecond.resolve();
      const secondRes: Response = await req2Promise;
      expect(secondRes.status).toBe(401);
      expect(
        ((await secondRes.json()) as { readonly error: string }).error
      ).toBe("SESSION_EXPIRED");
      expect(miniAppAuthSessions.size).toBe(0);
      expect(miniAppGalleryDownloadTickets.has(ticket.ticket)).toBeFalse();
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
      decryptSpy.mockRestore();
    }
  });

  test("commitMiniAppSessionAccess 缺省 requestToken 推断及已轮换谱系回退的 IV 重放与超限吊销", () => {
    const baseMs: number = 1_786_950_000_000;
    const s1: Readonly<MiniAppAuthSession> = issueMiniAppAuthSession(baseMs);

    // 1. 缺省 requestToken 时按 matchedViaPrevious 推断：无 previousToken 时安全回落到 session.token。
    const directOmitted = commitMiniAppSessionAccess({
      session: s1,
      matchedViaPrevious: false,
      allowRotation: false,
      nowMs: baseMs + 100,
    });
    expect(directOmitted.ok).toBeTrue();

    const prevFallbackOmitted = commitMiniAppSessionAccess({
      session: s1,
      matchedViaPrevious: true,
      allowRotation: false,
      nowMs: baseMs + 200,
    });
    expect(prevFallbackOmitted.ok).toBeTrue();

    // 旋转 s1 -> s2，使 s2.previousToken = s1.token 且 s2.previousSeenRequestIvs 含有 "iv-old-1"。
    s1.seenRequestIvs.add("iv-old-1");
    const rotateMs: number = s1.nextRefreshAt + 1;
    const rotatedResult = commitMiniAppSessionAccess({
      session: s1,
      requestToken: s1.token,
      matchedViaPrevious: false,
      allowRotation: true,
      nowMs: rotateMs,
    });
    expect(rotatedResult.ok).toBeTrue();
    if (!rotatedResult.ok || !rotatedResult.rotated) {
      throw new Error("Expected rotation from s1 to s2.");
    }
    const s2: Readonly<MiniAppAuthSession> = rotatedResult.session;
    expect(s2.previousToken).toBe(s1.token);

    // 缺省 requestToken 且 matchedViaPrevious: true 时命中 s2.previousToken，不作废 previousToken。
    const prevOmitted = commitMiniAppSessionAccess({
      session: s2,
      matchedViaPrevious: true,
      allowRotation: false,
      nowMs: rotateMs + 10,
    });
    expect(prevOmitted.ok).toBeTrue();
    expect(miniAppAuthSessions.get(s2.token)?.previousToken).toBe(s1.token);

    // 2. 用新令牌确认 s2 清除 previousToken，随后以过期旧令牌 s1.token 走谱系回退路径验证 IV 重放与超限。
    const confirmResult = commitMiniAppSessionAccess({
      session: s2,
      requestToken: s2.token,
      matchedViaPrevious: false,
      allowRotation: false,
      acceptedRequestIvs: ["iv-new-1"],
      nowMs: rotateMs + 20,
    });
    expect(confirmResult.ok).toBeTrue();
    expect(miniAppAuthSessions.get(s2.token)?.previousToken).toBeUndefined();

    // 谱系回退（matchedViaPrevious: true，previousSeenRequestIvs 存在）拦截旧纪元 IV 重放，不吊销存活会话。
    const replayPrev = commitMiniAppSessionAccess({
      session: s2,
      requestToken: s1.token,
      matchedViaPrevious: true,
      allowRotation: false,
      acceptedRequestIvs: ["iv-old-1"],
      nowMs: rotateMs + 30,
    });
    expect(replayPrev).toEqual({ ok: false, reason: "replay" });
    expect(miniAppAuthSessions.has(s2.token)).toBeTrue();

    // 谱系回退（matchedViaPrevious: true，previousSeenRequestIvs 缺失）回退检查 session.seenRequestIvs。
    const s2WithoutPrevIvs: Readonly<MiniAppAuthSession> = {
      ...s2,
      previousSeenRequestIvs: undefined,
    };
    const replayPrevFallback = commitMiniAppSessionAccess({
      session: s2WithoutPrevIvs,
      requestToken: s1.token,
      matchedViaPrevious: true,
      allowRotation: false,
      acceptedRequestIvs: ["iv-new-1"],
      nowMs: rotateMs + 35,
    });
    expect(replayPrevFallback).toEqual({ ok: false, reason: "replay" });
    expect(miniAppAuthSessions.has(s2.token)).toBeTrue();

    // 谱系回退（matchedViaPrevious: false）拦截原快照 seenRequestIvs 重放。
    const replayDirectSnapshot = commitMiniAppSessionAccess({
      session: s1,
      requestToken: s1.token,
      matchedViaPrevious: false,
      allowRotation: false,
      acceptedRequestIvs: ["iv-old-1"],
      nowMs: rotateMs + 40,
    });
    expect(replayDirectSnapshot).toEqual({ ok: false, reason: "replay" });
    expect(miniAppAuthSessions.has(s2.token)).toBeTrue();

    // 谱系回退触发 4096 IV 硬上限：按谱系立即吊销最新存活会话 s2 与关联下载票据。
    const ticket = issueMiniAppGalleryDownloadTicket({
      sessionLineageId: s2.lineageId,
      fileName: "lineage-cap.png",
      downloadFileName: "lineage-cap.png",
      nowMs: rotateMs + 40,
    });
    const prevSeenIvs: Set<string> = s2.previousSeenRequestIvs!;
    for (
      let i: number = prevSeenIvs.size;
      i < MINI_APP_SESSION_MAX_SEEN_REQUEST_IVS;
      i += 1
    ) {
      prevSeenIvs.add(`lineage-cap-${i}`);
    }
    const lineageCapExceeded = commitMiniAppSessionAccess({
      session: s2,
      requestToken: s1.token,
      matchedViaPrevious: true,
      allowRotation: false,
      acceptedRequestIvs: ["iv-lineage-overflow"],
      nowMs: rotateMs + 50,
    });
    expect(lineageCapExceeded).toEqual({ ok: false, reason: "cap_exceeded" });
    expect(miniAppAuthSessions.has(s2.token)).toBeFalse();
    expect(miniAppGalleryDownloadTickets.has(ticket.ticket)).toBeFalse();
  });

  test("单条请求在 ?e= 查询参数与 JSON 请求体信封中复用同一 IV 时立即拒绝且不记录 IV、不轮换会话", async () => {
    const baseMs: number = 1_786_960_000_000;
    setSystemTime(new Date(baseMs));

    const password: string = getBotMiniAppConfig()!.password;
    const login: MiniAppLoginSuccessResponse = (
      await performMiniAppTestEcdhLogin({
        initData: adminInitData(),
        credentialPayload: { password },
      })
    ).payload as unknown as MiniAppLoginSuccessResponse;
    const cryptoKey: CryptoKey = await importMiniAppAesGcmKey(login.sessionKey);
    const session: Readonly<MiniAppAuthSession> =
      miniAppAuthSessions.get(login.sessionToken)!;

    // 1. 直接核验纯函数：同一请求内重复 IV 即使 seenIvs 为空也判定为 replay，不同 IV 则放行。
    const sealedQuery: string = await sealMiniAppQuery(
      cryptoKey,
      "probe=1",
      "POST /api/totp/setup"
    );
    const sharedIvBase64: string = sealedQuery.slice(0, sealedQuery.indexOf("."));
    expect(
      evaluateMiniAppSessionRequestIvs(new Set<string>(), [
        sharedIvBase64,
        sharedIvBase64,
      ])
    ).toBe("replay");

    // 2. 用与 ?e= 完全相同的 12 字节 IV 加密 JSON 请求体发送单条 POST /api/totp/setup：
    //    在进入解密前即被同请求 IV 去重防线拦截（400），seenRequestIvs 保持 0 且会话不轮换。
    const sharedIvBytes: Uint8Array<ArrayBuffer> = Uint8Array.fromBase64(sharedIvBase64);
    const requestAad: Uint8Array<ArrayBuffer> = buildMiniAppEnvelopeAad(
      "POST",
      "/api/totp/setup",
      "req"
    );
    const bodyCipherBuffer: ArrayBuffer = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: sharedIvBytes,
        tagLength: MINI_APP_AES_GCM_TAG_BITS,
        additionalData: requestAad,
      },
      cryptoKey,
      new TextEncoder().encode("{}")
    );
    const reusedIvEnvelope: Readonly<MiniAppEncryptedEnvelope> = {
      encrypted: true,
      iv: sharedIvBase64,
      payload: new Uint8Array(bodyCipherBuffer).toBase64(),
    };

    const decryptSpy = spyOn(crypto.subtle, "decrypt");
    let rejectedRes: Response;
    try {
      rejectedRes = await dispatchRawMiniAppTestRequest(
        new Request(
          `http://127.0.0.1:3000/api/totp/setup?${MINI_APP_ENCRYPTED_QUERY_PARAM}=${encodeURIComponent(sealedQuery)}`,
          {
            method: "POST",
            headers: {
              [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
              [MINI_APP_SESSION_HEADER]: login.sessionToken,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(reusedIvEnvelope),
          }
        )
      );
      expect(rejectedRes.status).toBe(400);
      expect(rejectedRes.headers.get(MINI_APP_SESSION_HEADER)).toBeNull();
      expect(rejectedRes.headers.get(MINI_APP_SESSION_KEY_HEADER)).toBeNull();
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(session.seenRequestIvs.size).toBe(0);
      expect(miniAppAuthSessions.has(login.sessionToken)).toBeTrue();
    } finally {
      decryptSpy.mockRestore();
    }
    const rejectedEnvelope: Readonly<MiniAppEncryptedEnvelope> | null =
      parseMiniAppEncryptedEnvelope(await rejectedRes.json());
    expect(rejectedEnvelope).not.toBeNull();
    const rejectedPlain: string | null = await decryptMiniAppText({
      cryptoKey,
      encrypted: rejectedEnvelope!,
      additionalData: buildMiniAppEnvelopeAad("POST", "/api/totp/setup", "res"),
    });
    expect(JSON.parse(rejectedPlain!)).toEqual({
      error: MINI_APP_INVALID_ENCRYPTED_PAYLOAD_CODE,
    });

    // 3. 对照：?e= 与 JSON 请求体采用各自独立的随机 IV 时，同一端点正常放行（200）并记录 2 条 IV。
    const distinctBodyEnvelope: Readonly<MiniAppEncryptedEnvelope> =
      await encryptMiniAppEnvelope(cryptoKey, "{}", requestAad);
    expect(distinctBodyEnvelope.iv).not.toBe(sharedIvBase64);
    expect(
      evaluateMiniAppSessionRequestIvs(session.seenRequestIvs, [
        sharedIvBase64,
        distinctBodyEnvelope.iv,
      ])
    ).toBe("ok");

    const okRes: Response = await dispatchRawMiniAppTestRequest(
      new Request(
        `http://127.0.0.1:3000/api/totp/setup?${MINI_APP_ENCRYPTED_QUERY_PARAM}=${encodeURIComponent(sealedQuery)}`,
        {
          method: "POST",
          headers: {
            [MINI_APP_INIT_DATA_HEADER]: adminInitData(),
            [MINI_APP_SESSION_HEADER]: login.sessionToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(distinctBodyEnvelope),
        }
      )
    );
    expect(okRes.status).toBe(200);
    expect(session.seenRequestIvs.size).toBe(2);
    expect(session.seenRequestIvs.has(sharedIvBase64)).toBeTrue();
    expect(session.seenRequestIvs.has(distinctBodyEnvelope.iv)).toBeTrue();
  });
});
