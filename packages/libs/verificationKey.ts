import { KEY_SEPARATOR } from "../consts/verificationKey";

/**
 * 拼装入群验证会话的复合键 `${chatId}:${userId}`。
 * @param chatId 群聊 ID。
 * @param userId 用户 ID。
 * @returns 入群验证复合键字符串。
 */
export function verificationKey(chatId: number, userId: number): string {
  return `${chatId}${KEY_SEPARATOR}${userId}`;
}

/**
 * 某个群的键前缀，供「遍历整表挑出本群条目」的调用点做 `startsWith`；前缀由调用方
 * 提到循环外，格式只有这一处定义。
 * @param chatId 群聊 ID。
 * @returns 该群验证键的前缀字符串。
 */
export function verificationKeyPrefix(chatId: number): string {
  return `${chatId}${KEY_SEPARATOR}`;
}

/**
 * 某个用户的键后缀，供「遍历整表挑出同一用户条目」的调用点做 `endsWith`；后缀由调用方
 * 提到循环外，格式只有这一处定义。
 * @param userId 用户 ID。
 * @returns 该用户验证键的后缀字符串。
 */
export function verificationKeySuffix(userId: number): string {
  return `${KEY_SEPARATOR}${userId}`;
}

/**
 * 在字符串区间 `[start, end)` 上单趟按码元解析规范十进制安全整数（无前导零、无正号、无空白、禁止 `-0`），
 * 不产生子串切片分配。
 * @param source 待解析的完整字符串。
 * @param start 起始下标（含）。
 * @param end 结束下标（不含）。
 * @returns 解析出的安全整数；格式非法或超出安全整数范围时返回 `null`。
 */
function parseCanonicalDecimalRange(source: string, start: number, end: number): number | null {
  const length: number = end - start;
  if (length <= 0) return null;
  let index: number = start;
  let negative: boolean = false;
  const firstCode: number = source.charCodeAt(index);
  if (firstCode === 0x2d) {
    if (length === 1) return null;
    negative = true;
    index += 1;
  }
  const leadDigit: number = source.charCodeAt(index) - 0x30;
  if (leadDigit < 0 || leadDigit > 9) return null;
  if (leadDigit === 0) {
    return !negative && index + 1 === end ? 0 : null;
  }
  let value: number = leadDigit;
  for (index += 1; index < end; index += 1) {
    const digit: number = source.charCodeAt(index) - 0x30;
    if (digit < 0 || digit > 9) return null;
    value = value * 10 + digit;
    if (value > Number.MAX_SAFE_INTEGER) return null;
  }
  return negative ? -value : value;
}

/** verificationKey 的解析结果。 */
export interface ParsedVerificationKey {
  chatId: number;
  userId: number;
}

/**
 * verificationKey 的逆函数。
 *
 * 用 `lastIndexOf` 定位分隔符；chatId 的负号在首位，不参与分隔。
 * 单趟码元解析校验两侧均为规范十进制写法且落在安全整数范围内，拒绝非规范十进制写法。
 *
 * 形状不符一律返回 null；调用方把 null 当成「这个键不可用」处理。
 * @param key 待解析的验证复合键。
 * @returns 解析出的 `{ chatId, userId }`；不合法时返回 `null`。
 */
export function parseVerificationKey(key: string): ParsedVerificationKey | null {
  const separator: number = key.lastIndexOf(KEY_SEPARATOR);
  if (separator <= 0) return null;
  const chatId: number | null = parseCanonicalDecimalRange(key, 0, separator);
  if (chatId === null) return null;
  const userId: number | null = parseCanonicalDecimalRange(key, separator + 1, key.length);
  if (userId === null) return null;
  return { chatId, userId };
}

/**
 * 解析本线程自己用 verificationKey 生成的键；形状不符说明内部表被写坏，按不变量
 * 违例抛错。来自线程外的键仍用 parseVerificationKey 并自行处理 null。
 * @param key 本线程生成的验证复合键。
 * @returns 解析出的 `{ chatId, userId }`。
 */
export function requireVerificationKey(key: string): ParsedVerificationKey {
  const parsed: ParsedVerificationKey | null = parseVerificationKey(key);
  if (parsed === null) throw new Error(`Verification key was not produced by verificationKey: ${key}`);
  return parsed;
}

/**
 * 按字典序 `(generation, revision)` 判断已有验证版本是否不旧于目标版本。
 * 先比较 `generation`，仅在同代时比较 `revision`。
 * @param existing 已记录或挂起的验证版本。
 * @param generation 目标消息的代际编号。
 * @param revision 目标消息的修订号。
 * @returns 已有版本存在且按字典序大于等于 `(generation, revision)` 时返回 `true`。
 */
export function isSameOrNewerVerificationVersion(
  existing: Readonly<{ generation: number; revision: number }> | undefined,
  generation: number,
  revision: number
): boolean {
  if (existing === undefined) return false;
  return existing.generation > generation ||
    (existing.generation === generation && existing.revision >= revision);
}
