import {
  MINI_APP_AUTH_CLOCK_SKEW_SECONDS,
  MINI_APP_AUTH_MAX_AGE_SECONDS,
  MINI_APP_CONTROL_CHARS_PATTERN,
  MINI_APP_MAX_INIT_DATA_LENGTH,
  MINI_APP_PAGE_GATE_CLOCK_SKEW_MS,
  MINI_APP_PAGE_GATE_PAYLOAD_PREFIX,
  MINI_APP_PAGE_GATE_SECRET_SEED,
  MINI_APP_POSITIVE_INTEGER_PATTERN,
  MINI_APP_SESSION_TTL_MS,
  MINI_APP_SHA256_HEX_PATTERN,
  MINI_APP_WEB_APP_DATA_SECRET_SEED,
} from "../consts/miniApp";
import { timingSafeStringEqual } from "./digestEqual";
import { isPlainRecord } from "./record";
import type { MiniAppAuthResult, MiniAppInitDataUser } from "../types/miniApp/auth";

/** `verifyMiniAppInitData` 的验签与权限校验选项。 */
export interface VerifyMiniAppInitDataOptions {
  /** Telegram WebApp 传入的原始 `initData` 查询字符串。 */
  readonly initData: string | null | undefined;
  /** 由 `deriveMiniAppInitDataSecretKey(botToken)` 预先派生的 `WebAppData` HMAC 密钥。 */
  readonly secretKey: Uint8Array;
  /** 唯一允许访问 Mini App 的超级管理员 Telegram 用户 ID。 */
  readonly superAdminUserId: number;
  /** 当前毫秒时间戳（缺省取 `Date.now()`）。 */
  readonly nowMs?: number;
  /** `auth_date` 最大有效秒数（缺省取 `MINI_APP_AUTH_MAX_AGE_SECONDS`）。 */
  readonly maxAgeSeconds?: number;
  /** 可选延迟扩展回调：仅在 HMAC-SHA256 验签通过且默认 `maxAgeSeconds` 超期后调用，返回扩展后的最大有效秒数（无扩展时返回 `undefined`）。 */
  readonly resolveExtendedMaxAgeSeconds?: () => number | undefined;
}

/**
 * 按 Telegram Mini Apps 官方规范从 `BOT_TOKEN` 派生 `WebAppData` HMAC-SHA256 密钥。
 * @param botToken 当前 Bot 的 API Token。
 * @returns 32 字节 HMAC-SHA256 密钥。
 */
export function deriveMiniAppInitDataSecretKey(botToken: string): Uint8Array {
  return new Bun.CryptoHasher("sha256", MINI_APP_WEB_APP_DATA_SECRET_SEED)
    .update(botToken, "utf8")
    .digest();
}

/**
 * 解析并校验 `initData` 中的 `user` JSON 字段，始终返回固定四字段形状的用户身份摘要。
 * @param rawUser `initData` 中解码出的 `user` 字符串。
 * @returns 结构合法时返回用户身份摘要（缺省 `lastName` 与 `username` 显式为 `undefined`），否则返回 null。
 */
function parseInitDataUser(rawUser: string): Readonly<MiniAppInitDataUser> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawUser);
  } catch (_error: unknown) {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  if (
    typeof parsed.id !== "number" ||
    !Number.isSafeInteger(parsed.id) ||
    parsed.id <= 0 ||
    typeof parsed.first_name !== "string"
  ) {
    return null;
  }
  const lastName: unknown = parsed.last_name;
  if (lastName !== undefined && typeof lastName !== "string") {
    return null;
  }
  const username: unknown = parsed.username;
  if (username !== undefined && typeof username !== "string") {
    return null;
  }
  return {
    id: parsed.id,
    firstName: parsed.first_name,
    lastName,
    username,
  };
}

/**
 * 按 `application/x-www-form-urlencoded` 规则解码单个参数键或值片段：
 * 无 `%` 且无 `+` 时零分配原样返回；仅在遇到畸形百分号序列或非法 UTF-8 字节序列时回退 `URLSearchParams`
 * 以保证与标准库完全一致的 `\uFFFD` 替代语义。
 * @param raw 原始未解码片段。
 * @returns 解码后的 UTF-16 字符串。
 */
function decodeFormUrlComponent(raw: string): string {
  const hasPlus: boolean = raw.includes("+");
  const hasPercent: boolean = raw.includes("%");
  if (!hasPlus && !hasPercent) return raw;
  const plusDecoded: string = hasPlus ? raw.replaceAll("+", " ") : raw;
  if (!hasPercent) return plusDecoded;
  try {
    return decodeURIComponent(plusDecoded);
  } catch {
    return new URLSearchParams(`v=${raw}`).get("v") ?? "";
  }
}

/**
 * 按 Telegram Mini Apps 官方规范校验 `initData` 的 HMAC-SHA256 签名、`auth_date` 时效与超级管理员身份。
 * 单趟扫描 `&`/`=` 分隔并剥离单个前导 `?`，保持 `missing_hash` 优先于重复键与完整 `URLSearchParams` 百分号解码等价。
 * @param options 验签与身份核验参数。
 * @returns 验签与超级管理员核验结果。
 */
export function verifyMiniAppInitData({
  initData,
  secretKey,
  superAdminUserId,
  nowMs = Date.now(),
  maxAgeSeconds = MINI_APP_AUTH_MAX_AGE_SECONDS,
  resolveExtendedMaxAgeSeconds,
}: VerifyMiniAppInitDataOptions): MiniAppAuthResult {
  if (typeof initData !== "string" || initData.trim().length === 0) {
    return { ok: false, reason: "missing_init_data" };
  }
  const trimmedInitData: string = initData.trim();
  if (
    trimmedInitData.length > MINI_APP_MAX_INIT_DATA_LENGTH ||
    MINI_APP_CONTROL_CHARS_PATTERN.test(trimmedInitData) ||
    !trimmedInitData.includes("auth_date=")
  ) {
    return { ok: false, reason: "malformed_init_data" };
  }
  if (!trimmedInitData.includes("hash=")) {
    return { ok: false, reason: "missing_hash" };
  }

  const seenKeys: Set<string> = new Set<string>();
  const dataCheckLines: string[] = [];
  let hashHex: string | undefined;
  let authDateRaw: string | undefined;
  let userRaw: string | undefined;
  let chatTypeRaw: string | undefined;

  const length: number = trimmedInitData.length;
  // 与 URLSearchParams 一致：仅剥离单个前导 `?`。
  let start: number = trimmedInitData.charCodeAt(0) === 0x3f ? 1 : 0;
  while (start < length) {
    let end: number = trimmedInitData.indexOf("&", start);
    if (end === -1) end = length;
    if (end > start) {
      const eqIndex: number = trimmedInitData.indexOf("=", start);
      const hasEq: boolean = eqIndex !== -1 && eqIndex < end;
      const rawKey: string = hasEq
        ? trimmedInitData.slice(start, eqIndex)
        : trimmedInitData.slice(start, end);
      const key: string = decodeFormUrlComponent(rawKey);
      if (key.length === 0 || seenKeys.has(key)) {
        return { ok: false, reason: "malformed_init_data" };
      }
      seenKeys.add(key);
      const value: string = hasEq
        ? decodeFormUrlComponent(trimmedInitData.slice(eqIndex + 1, end))
        : "";
      if (key === "hash") {
        hashHex = value;
      } else {
        if (key === "auth_date") authDateRaw = value;
        else if (key === "user") userRaw = value;
        else if (key === "chat_type") chatTypeRaw = value;
        dataCheckLines.push(`${key}=${value}`);
      }
    }
    start = end + 1;
  }

  if (hashHex === undefined) {
    return { ok: false, reason: "missing_hash" };
  }
  if (!MINI_APP_SHA256_HEX_PATTERN.test(hashHex)) {
    return { ok: false, reason: "malformed_init_data" };
  }
  if (authDateRaw === undefined || !MINI_APP_POSITIVE_INTEGER_PATTERN.test(authDateRaw)) {
    return { ok: false, reason: "malformed_init_data" };
  }
  const authDate: number = Number(authDateRaw);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) {
    return { ok: false, reason: "malformed_init_data" };
  }

  dataCheckLines.sort();
  const dataCheckString: string = dataCheckLines.join("\n");
  const expectedDigest: Uint8Array = new Bun.CryptoHasher("sha256", secretKey)
    .update(dataCheckString, "utf8")
    .digest();
  const actualDigest: Uint8Array = Uint8Array.fromHex(hashHex);
  if (
    actualDigest.byteLength !== expectedDigest.byteLength ||
    !crypto.timingSafeEqual(actualDigest, expectedDigest)
  ) {
    return { ok: false, reason: "invalid_signature" };
  }

  const nowSeconds: number = Math.floor(nowMs / 1000);
  if (authDate > nowSeconds + MINI_APP_AUTH_CLOCK_SKEW_SECONDS) {
    return { ok: false, reason: "expired_auth_date" };
  }
  if (nowSeconds - authDate > maxAgeSeconds) {
    const extendedMaxAgeSeconds: number | undefined = resolveExtendedMaxAgeSeconds?.();
    if (
      extendedMaxAgeSeconds === undefined ||
      nowSeconds - authDate > extendedMaxAgeSeconds
    ) {
      return { ok: false, reason: "expired_auth_date" };
    }
  }

  if (userRaw === undefined) {
    return { ok: false, reason: "missing_user" };
  }
  const user: Readonly<MiniAppInitDataUser> | null = parseInitDataUser(userRaw);
  if (user === null) {
    return { ok: false, reason: "malformed_init_data" };
  }
  if (user.id !== superAdminUserId) {
    return { ok: false, reason: "forbidden_user" };
  }
  if (
    chatTypeRaw !== undefined &&
    chatTypeRaw !== "private" &&
    chatTypeRaw !== "sender"
  ) {
    return { ok: false, reason: "forbidden_user" };
  }
  return {
    ok: true,
    authDate,
    user,
  };
}

/**
 * 去除首尾空白后，以常量时间比对非空输入访问密码与配置密码的 SHA-256 摘要。
 * @param inputPassword 用户输入的待验证密码。
 * @param expectedPassword `bot.json` 中配置的权威访问密码。
 * @returns 两者完全一致且非空时返回 `true`，否则返回 `false`。
 */
export function verifyMiniAppPassword(
  inputPassword: string,
  expectedPassword: string
): boolean {
  const normalizedInput: string = inputPassword.trim();
  const normalizedExpected: string = expectedPassword.trim();
  if (normalizedInput.length === 0 || normalizedExpected.length === 0) {
    return false;
  }
  return timingSafeStringEqual(normalizedInput, normalizedExpected);
}

/** `issueMiniAppPageGateToken` 签发无状态单页门禁令牌的入参。 */
export interface IssueMiniAppPageGateTokenOptions {
  /** 由 `deriveMiniAppPageGateSecretKey(botToken)` 预先派生的 32 字节 HMAC 密钥。 */
  readonly secretKey: Uint8Array;
  /** 唯一允许访问 Mini App 的超级管理员 Telegram 用户 ID。 */
  readonly superAdminUserId: number;
  /** 签发时刻毫秒时间戳（缺省取 `Date.now()`）。 */
  readonly nowMs?: number;
}

/** `verifyMiniAppPageGateToken` 校验无状态单页门禁令牌的入参。 */
export interface VerifyMiniAppPageGateTokenOptions {
  /** 从 `Cookie` 请求头提取的候选门禁令牌。 */
  readonly token: string | null | undefined;
  /** 由 `deriveMiniAppPageGateSecretKey(botToken)` 预先派生的 32 字节 HMAC 密钥。 */
  readonly secretKey: Uint8Array;
  /** 唯一允许访问 Mini App 的超级管理员 Telegram 用户 ID。 */
  readonly superAdminUserId: number;
  /** 当前毫秒时间戳（缺省取 `Date.now()`）。 */
  readonly nowMs?: number;
  /** 令牌允许的最大存活毫秒数（缺省取 `MINI_APP_SESSION_TTL_MS`）。 */
  readonly ttlMs?: number;
}

/**
 * 从 `BOT_TOKEN` 派生用于单页门禁令牌签名的域分离 32 字节 HMAC-SHA256 密钥。
 * @param botToken 当前 Bot 的 API Token。
 * @returns 32 字节 HMAC-SHA256 门禁签名密钥。
 */
export function deriveMiniAppPageGateSecretKey(botToken: string): Uint8Array {
  return new Bun.CryptoHasher("sha256", MINI_APP_PAGE_GATE_SECRET_SEED)
    .update(botToken, "utf8")
    .digest();
}

/**
 * 计算单页门禁令牌载荷（`${MINI_APP_PAGE_GATE_PAYLOAD_PREFIX}${superAdminUserId}:${issuedAtMs}`）的 32 字节 HMAC-SHA256 摘要。
 * @param secretKey 由 `deriveMiniAppPageGateSecretKey(botToken)` 预先派生的 32 字节 HMAC 密钥。
 * @param superAdminUserId 唯一允许访问 Mini App 的超级管理员 Telegram 用户 ID。
 * @param issuedAtMs 门禁令牌签发毫秒时间戳。
 * @returns 32 字节 HMAC-SHA256 摘要。
 */
function computeMiniAppPageGateDigest(
  secretKey: Uint8Array,
  superAdminUserId: number,
  issuedAtMs: number
): Uint8Array {
  return new Bun.CryptoHasher("sha256", secretKey)
    .update(
      `${MINI_APP_PAGE_GATE_PAYLOAD_PREFIX}${superAdminUserId}:${issuedAtMs}`,
      "utf8"
    )
    .digest();
}

/**
 * 签发绑定 `SUPER_ADMIN_USER_ID` 与签发毫秒时间戳的无状态单页门禁令牌（`<issuedAtMs>.<hmacHex>`）。
 * @param options 预先派生的门禁 HMAC 密钥、超级管理员 ID 与可选签发时间戳。
 * @returns 形如 `<issuedAtMs>.<hmacHex>` 的门禁令牌。
 */
export function issueMiniAppPageGateToken({
  secretKey,
  superAdminUserId,
  nowMs = Date.now(),
}: IssueMiniAppPageGateTokenOptions): string {
  const issuedAtMs: number = Math.floor(nowMs);
  const digest: Uint8Array = computeMiniAppPageGateDigest(
    secretKey,
    superAdminUserId,
    issuedAtMs
  );
  return `${issuedAtMs}.${digest.toHex()}`;
}

/**
 * 以常量时间校验单页门禁令牌（`<issuedAtMs>.<hmacHex>`）的 HMAC-SHA256 签名、60 秒未来时钟偏移下界与 `MINI_APP_SESSION_TTL_MS` 有效期。
 * @param options 待校验令牌、预先派生的门禁 HMAC 密钥、超级管理员 ID 与可选时钟参数。
 * @returns 签名有效且未越界过期时返回 `true`，否则返回 `false`。
 */
export function verifyMiniAppPageGateToken({
  token,
  secretKey,
  superAdminUserId,
  nowMs = Date.now(),
  ttlMs = MINI_APP_SESSION_TTL_MS,
}: VerifyMiniAppPageGateTokenOptions): boolean {
  if (typeof token !== "string") return false;
  const trimmed: string = token.trim();
  const dotIndex: number = trimmed.indexOf(".");
  if (dotIndex <= 0) {
    return false;
  }
  const issuedAtRaw: string = trimmed.slice(0, dotIndex);
  const hmacHex: string = trimmed.slice(dotIndex + 1);
  if (
    hmacHex.includes(".") ||
    !MINI_APP_POSITIVE_INTEGER_PATTERN.test(issuedAtRaw) ||
    !MINI_APP_SHA256_HEX_PATTERN.test(hmacHex)
  ) {
    return false;
  }
  const issuedAtMs: number = Number(issuedAtRaw);
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs <= 0) {
    return false;
  }
  const expectedDigest: Uint8Array = computeMiniAppPageGateDigest(
    secretKey,
    superAdminUserId,
    issuedAtMs
  );
  const actualDigest: Uint8Array = Uint8Array.fromHex(hmacHex);
  if (
    actualDigest.byteLength !== expectedDigest.byteLength ||
    !crypto.timingSafeEqual(actualDigest, expectedDigest)
  ) {
    return false;
  }
  return (
    issuedAtMs <= nowMs + MINI_APP_PAGE_GATE_CLOCK_SKEW_MS &&
    nowMs - issuedAtMs <= ttlMs
  );
}
