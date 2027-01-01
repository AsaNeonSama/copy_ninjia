import { POSITIVE_INTEGER_PATTERN } from "../consts/commands";

/**
 * 严格解析规范十进制正安全整数字符串（仅接受无前导零、无正负号、无空白、无小数或指数写法的十进制整数，
 * 且数值不超过 `Number.MAX_SAFE_INTEGER`）；非法或溢出时返回 `undefined`。
 *
 * 供 `libs/telegramId.ts`（用户 ID 参数）与 `commands/adDetectBlacklist.ts`（列表页码参数）共用。
 *
 * @param raw 待解析的十进制正整数字符串。
 * @returns 解析出的正安全整数；形态非法或超出安全整数范围时返回 `undefined`。
 */
export function parsePositiveSafeInteger(raw: string): number | undefined {
  if (!POSITIVE_INTEGER_PATTERN.test(raw)) return undefined;
  const parsed: number = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}
