import { miniAppActiveConfigHolder } from "../../cache/main/miniApp";
import { getBotMiniAppConfig } from "../../config/bot";
import {
  MINI_APP_PRECHECK_PROBE_QUERY_PARAM,
  MINI_APP_SESSION_TTL_MS,
} from "../../consts/miniApp/auth";
import { MINI_APP_INVALID_HANDSHAKE_CODE } from "../../consts/miniAppCrypto";
import type { BotMiniAppConfig } from "../../types/config";
import type {
  MiniAppAuthHandshakeOffer,
  MiniAppAuthPrecheckResponse,
  MiniAppAuthSession,
} from "../../types/miniApp/auth";
import type { MiniAppTotpRecord } from "../../types/miniAppTotp";
import { issueMiniAppAuthHandshake } from "../auth/handshake";
import { checkSuperAdminPasswordLockout } from "../auth/lockout";
import {
  attachClearMiniAppPageGateCookie,
  attachMiniAppPageGateCookie,
} from "../auth/pageGate";
import { lookupMiniAppSessionState } from "../auth/sessionLookup";
import { loadMiniAppTotpRecord } from "../auth/totpStorage";
import {
  extractSessionToken,
  parseStrictSingleQueryParam,
} from "../libs/request";
import { jsonResponse } from "../libs/response";

/**
 * 复核超级管理员在异步预检窗口内是否已进入登录锁定期；若已锁定则返回清除门禁 Cookie 的 `403 PASSWORD_LOCKED` 响应。
 * @param request HTTP 请求对象。
 * @param nowMs 当前毫秒时间戳。
 * @returns 处于锁定期时返回 `403` 响应，否则返回 `null`。
 */
function buildPrecheckLockoutResponse(
  request: Request,
  nowMs: number
): Response | null {
  const lockoutResponse: Response | null = checkSuperAdminPasswordLockout(
    request,
    nowMs
  );
  return lockoutResponse !== null
    ? attachClearMiniAppPageGateCookie(lockoutResponse, request)
    : null;
}

/**
 * 处理 `GET /api/auth/precheck`：在前置鉴权策略完成超级管理员 `initData` 签名与锁定期核验后，
 * 返回会话 TTL、TOTP 启用状态及当前二次认证会话是否有效，并签发最新单页门禁 Cookie；
 * 尚未解锁活跃会话且非门禁探测请求（`?probe=1`）时，立即生成一对临时 X25519 密钥并用本次启动内存 Ed25519 私钥签名随响应下发（用完即焚）。
 * 独立拒绝页 `reject.html` 携带 `?probe=1` 仅用于换取门禁 Cookie 后整页重载，跳过临时 X25519 握手签发以避免生成即丢弃。
 * 若异步握手签发期间触发登录锁定、TOTP 变更、签名密钥轮换或服务停机，则拒绝下发陈旧握手并返回 `403 PASSWORD_LOCKED` 或 `503 INVALID_HANDSHAKE`。
 * 预检对已解锁会话仅只读核验而不轮换令牌或签发新会话密钥。
 * @param request HTTP 请求对象（用于核验客户端持久化的会话令牌及附加 `Set-Cookie`）。
 * @param parsedUrl 已解析的请求 `URL`（用于识别门禁探测参数）。
 * @returns JSON 响应。
 */
export async function handleGetAuthPrecheckRoute(
  request: Request,
  parsedUrl: URL
): Promise<Response> {
  const totpRecord: Readonly<MiniAppTotpRecord> | null = await loadMiniAppTotpRecord();
  const totpEnabled: boolean = totpRecord !== null;
  const nowMs: number = Date.now();
  const sessionToken: string = extractSessionToken(request);
  const activeSession: Readonly<MiniAppAuthSession> | null =
    lookupMiniAppSessionState(sessionToken, nowMs)?.session ?? null;

  let handshake: Readonly<MiniAppAuthHandshakeOffer> | undefined;
  if (activeSession === null) {
    const lockoutBeforeHandshake: Response | null = buildPrecheckLockoutResponse(
      request,
      nowMs
    );
    if (lockoutBeforeHandshake !== null) {
      return lockoutBeforeHandshake;
    }
    const activeConfig: Readonly<BotMiniAppConfig> | undefined =
      miniAppActiveConfigHolder.current ?? getBotMiniAppConfig();
    if (activeConfig === undefined) {
      return jsonResponse(
        {
          ok: false,
          code: "MINI_APP_NOT_CONFIGURED",
          error: "MINI_APP_NOT_CONFIGURED",
        },
        503
      );
    }
    const isGateProbe: boolean =
      parseStrictSingleQueryParam(
        parsedUrl,
        MINI_APP_PRECHECK_PROBE_QUERY_PARAM
      ) === "1";
    if (!isGateProbe) {
      const issuedHandshake: Readonly<MiniAppAuthHandshakeOffer> | null =
        await issueMiniAppAuthHandshake(nowMs);
      if (issuedHandshake === null) {
        const lockoutAfterHandshake: Response | null = buildPrecheckLockoutResponse(
          request,
          Date.now()
        );
        if (lockoutAfterHandshake !== null) {
          return lockoutAfterHandshake;
        }
        return jsonResponse(
          {
            ok: false,
            code: MINI_APP_INVALID_HANDSHAKE_CODE,
            error: MINI_APP_INVALID_HANDSHAKE_CODE,
          },
          503
        );
      }
      handshake = issuedHandshake;
    }
  }

  const payload: MiniAppAuthPrecheckResponse = {
    ok: true,
    ttlMs: MINI_APP_SESSION_TTL_MS,
    totpEnabled,
    authMode: totpEnabled ? "totp" : "password",
    ...(activeSession !== null
      ? {
        sessionValid: true,
        sessionExpiresAt: activeSession.expiresAt,
      }
      : handshake !== undefined
        ? { handshake }
        : {}),
  };
  const response: Response = jsonResponse(payload);
  attachMiniAppPageGateCookie(response, request, nowMs);
  return response;
}
