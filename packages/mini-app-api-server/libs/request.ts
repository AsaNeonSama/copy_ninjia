import { MINI_APP_SESSION_HEADER } from "../../consts/miniApp/auth";
import {
  MINI_APP_MAX_JSON_BODY_BYTES,
  MINI_APP_PORT_MAX,
  MINI_APP_PORT_MIN,
  MINI_APP_POSITIVE_INTEGER_PATTERN,
  MINI_APP_SIGNED_INTEGER_PATTERN,
} from "../../consts/miniApp/http";
import { readBoundedResponseText } from "../../libs/boundedResponse";
import { jsonTextSerializedBytes } from "../../libs/jsonBytes";
import { isPlainRecord } from "../../libs/record";

/**
 * 提取请求头 `X-Forwarded-Host` 的第一跳非空主机名（按逗号切分取首段并去掉首尾空白）。
 * @param headers HTTP 请求头对象。
 * @returns 首跳非空主机名；缺省或首跳为空时返回 `null`。
 */
export function firstForwardedHost(headers: Headers): string | null {
  const raw: string | null = headers.get("x-forwarded-host");
  if (raw === null) return null;
  const commaIndex: number = raw.indexOf(",");
  const firstHop: string = (commaIndex >= 0 ? raw.slice(0, commaIndex) : raw).trim();
  return firstHop.length > 0 ? firstHop : null;
}

/**
 * 校验客户端地址尾部可选端口后缀是否为合法的十进制 TCP 端口（`1..65535`）。
 * @param portText 冒号之后的端口子串。
 * @returns 合法端口返回 `true`，否则返回 `false`。
 */
function isValidPortSuffix(portText: string): boolean {
  if (!MINI_APP_POSITIVE_INTEGER_PATTERN.test(portText)) return false;
  const port: number = Number(portText);
  return port >= MINI_APP_PORT_MIN && port <= MINI_APP_PORT_MAX;
}

/**
 * 校验并解析规范十进制点分 IPv4 地址（4 段 0..255，拒绝前导零如 `"00.0.0.0"`）。
 * @param ip 待校验的小写地址文本。
 * @returns 合法时返回 4 字节数组，否则返回 `null`。
 */
function parseIpv4Octets(ip: string): readonly [number, number, number, number] | null {
  const parts: string[] = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) return null;
    if (part.length > 1 && part.charCodeAt(0) === 48) return null;
    for (let index: number = 0; index < part.length; index += 1) {
      const code: number = part.charCodeAt(index);
      if (code < 48 || code > 57) return null;
    }
    const octet: number = Number(part);
    if (octet < 0 || octet > 255) return null;
    octets.push(octet);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

/**
 * 校验并解析 IPv6 地址（含 `::` 压缩、标准 16-bit 十六进制段及尾部嵌入 IPv4）为 8 个 16-bit hextet。
 * @param ip 待校验的小写地址文本。
 * @returns 合法时返回 8 项 16-bit 整数数组，否则返回 `null`。
 */
function parseIpv6Hextets(ip: string): readonly number[] | null {
  if (!ip.includes(":") || ip.length > 45) return null;
  if (!/^[0-9a-f:.]+$/.test(ip)) return null;
  const doubleColonParts: string[] = ip.split("::");
  if (doubleColonParts.length > 2) return null;
  const parseGroup = (group: string, allowIpv4Tail: boolean): number[] | null => {
    if (group.length === 0) return [];
    const segments: string[] = group.split(":");
    const values: number[] = [];
    for (let index: number = 0; index < segments.length; index += 1) {
      const seg: string = segments[index]!;
      if (allowIpv4Tail && index === segments.length - 1 && seg.includes(".")) {
        const octets: readonly [number, number, number, number] | null = parseIpv4Octets(seg);
        if (octets === null) return null;
        values.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (seg.length === 0 || seg.length > 4 || !/^[0-9a-f]{1,4}$/.test(seg)) return null;
        values.push(Number.parseInt(seg, 16));
      }
    }
    return values;
  };
  if (doubleColonParts.length === 1) {
    const full: number[] | null = parseGroup(doubleColonParts[0]!, true);
    return full?.length === 8 ? full : null;
  }
  const left: number[] | null = parseGroup(doubleColonParts[0]!, false);
  const right: number[] | null = parseGroup(doubleColonParts[1]!, true);
  if (left === null || right === null || left.length + right.length >= 8) return null;
  const zeroCount: number = 8 - left.length - right.length;
  const hextets: number[] = [...left];
  for (let i: number = 0; i < zeroCount; i += 1) hextets.push(0);
  for (const value of right) hextets.push(value);
  return hextets;
}

/**
 * 校验并归一化单个候选客户端 IP：剥离合法方括号、可选端口与合法 IPv4-mapped `::ffff:` 前缀，
 * 拒绝畸形括号、非法端口、前导零 IPv4 或非 IP 文本，并按解析后的字节语义过滤全部未指定地址（`0.0.0.0` / `::` / `::ffff:0.0.0.0`）
 * 与回环地址（`127.0.0.0/8` / `::1` / `::ffff:127.0.0.0/104` 的任意简写或全写形式）。
 * @param raw 原始候选 IP 字符串。
 * @returns 归一化后的非回环客户端 IP；无效或属于回环/未指定地址时返回 `null`。
 */
function extractValidClientIp(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  let ip: string = raw.trim().toLowerCase();
  if (ip.startsWith("[")) {
    const closeBracket: number = ip.indexOf("]");
    if (closeBracket < 1) return null;
    if (closeBracket < ip.length - 1) {
      if (ip[closeBracket + 1] !== ":" || !isValidPortSuffix(ip.slice(closeBracket + 2))) {
        return null;
      }
    }
    ip = ip.slice(1, closeBracket).trim();
  } else {
    const firstColon: number = ip.indexOf(":");
    if (firstColon >= 0 && !ip.includes(":", firstColon + 1)) {
      if (!ip.includes(".") || !isValidPortSuffix(ip.slice(firstColon + 1))) {
        return null;
      }
      ip = ip.slice(0, firstColon).trim();
    }
  }
  const ipv4Octets: readonly [number, number, number, number] | null = parseIpv4Octets(ip);
  if (ipv4Octets !== null) {
    if (
      ipv4Octets[0] === 127 ||
      (ipv4Octets[0] === 0 && ipv4Octets[1] === 0 && ipv4Octets[2] === 0 && ipv4Octets[3] === 0)
    ) {
      return null;
    }
    return ip;
  }
  const hextets: readonly number[] | null = parseIpv6Hextets(ip);
  if (hextets === null) return null;
  const firstFiveZero: boolean =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0;
  if (firstFiveZero && hextets[5] === 0 && hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1)) {
    return null;
  }
  if (firstFiveZero && hextets[5] === 0xffff) {
    const a: number = (hextets[6]! >> 8) & 0xff;
    const b: number = hextets[6]! & 0xff;
    const c: number = (hextets[7]! >> 8) & 0xff;
    const d: number = hextets[7]! & 0xff;
    if (a === 127 || (a === 0 && b === 0 && c === 0 && d === 0)) {
      return null;
    }
    return `${a}.${b}.${c}.${d}`;
  }
  return ip;
}

/**
 * 按 `cf-connecting-ip` -> `true-client-ip` -> `x-forwarded-for` -> `x-real-ip` 的顺序提取客户端出口 IP；
 * 过滤回环与未指定地址，全部缺失或无效时回退为 `"127.0.0.1"`，不读取源站网卡 IP。
 * @param request HTTP 请求对象。
 * @returns 客户端出口 IP。
 */
export function resolveSafeClientIp(request: Request): string {
  const cfIp: string | null = extractValidClientIp(request.headers.get("cf-connecting-ip"));
  if (cfIp !== null) return cfIp;
  const trueClientIp: string | null = extractValidClientIp(request.headers.get("true-client-ip"));
  if (trueClientIp !== null) return trueClientIp;
  const xff: string | null = request.headers.get("x-forwarded-for");
  if (xff !== null) {
    for (const part of xff.split(",")) {
      const forwardedIp: string | null = extractValidClientIp(part);
      if (forwardedIp !== null) return forwardedIp;
    }
  }
  return extractValidClientIp(request.headers.get("x-real-ip")) ?? "127.0.0.1";
}

/**
 * 从请求头中提取 64 位十六进制二次认证会话令牌。
 * @param request HTTP 请求对象。
 * @returns 提取出的 64 位十六进制会话令牌或空字符串。
 */
export function extractSessionToken(request: Request): string {
  const headerToken: string | null = request.headers.get(MINI_APP_SESSION_HEADER);
  if (headerToken !== null && headerToken.trim().length > 0) return headerToken.trim();
  return "";
}

/**
 * 校验明文 JSON 文本的 UTF-8 字节上限并严格解析为普通对象。
 * @param text 待解析的 JSON 文本。
 * @param maxBytes 允许的最大 UTF-8 字节数（须为非负安全整数）。
 * @returns 解析成功时返回普通对象，超出体积上限、上限非法或非对象 JSON 时返回 `null`。
 */
function parseBoundedJsonObjectText(
  text: string,
  maxBytes: number
): Record<string, unknown> | null {
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    jsonTextSerializedBytes(text) > maxBytes
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch (_error: unknown) {
    return null;
  }
}

/**
 * 读取并严格解析 JSON 请求体对象：提供 `decryptedBodyText` 时直接按 UTF-8 字节上限校验并解析，
 * 缺省时对 `request` 执行流式有界读取与解析。
 * @param request HTTP 请求。
 * @param maxBytes 允许读取的最大 UTF-8 字节数（缺省为 `MINI_APP_MAX_JSON_BODY_BYTES`）。
 * @param decryptedBodyText 可选的已解密请求体明文文本（由加密请求中间件注入）。
 * @returns 解析成功时返回普通对象，超出体积上限或非对象 JSON 时返回 `null`。
 */
export async function readJsonObjectBody(
  request: Request,
  maxBytes: number = MINI_APP_MAX_JSON_BODY_BYTES,
  decryptedBodyText?: string
): Promise<Record<string, unknown> | null> {
  if (decryptedBodyText !== undefined) {
    return parseBoundedJsonObjectText(decryptedBodyText, maxBytes);
  }
  try {
    const text: string | null = await readBoundedResponseText(
      request,
      maxBytes
    );
    if (text === null) return null;
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch (_error: unknown) {
    return null;
  }
}

/**
 * 解析查询字符串中的可选整数参数。
 * @param raw 原始参数字符串。
 * @returns 安全整数或 `undefined`。
 */
export function parseOptionalSafeInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim().length === 0) return undefined;
  const trimmed: string = raw.trim();
  if (!MINI_APP_SIGNED_INTEGER_PATTERN.test(trimmed)) return undefined;
  const parsed: number = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * 严格提取 URL 中唯一且不重复的指定查询参数值；若查询串包含 `&`、参数总数不为 1、目标键缺失或重复，返回 `null`。
 * @param url 已解析的请求 `URL`。
 * @param paramName 期望唯一存在的查询参数键名。
 * @returns 唯一匹配的参数值字符串（可能为空串，由调用方按业务约束核验）；违例时返回 `null`。
 */
export function parseStrictSingleQueryParam(
  url: URL,
  paramName: string
): string | null {
  if (url.search.includes("&") || url.searchParams.size !== 1) {
    return null;
  }
  return url.searchParams.get(paramName);
}
