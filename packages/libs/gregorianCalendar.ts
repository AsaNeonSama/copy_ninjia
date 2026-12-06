/**
 * 公历月份天数纯函数，供 `libs/time.ts` 的日期键与 `libs/inputValidation.ts` 的本地时间戳严格校验共用。
 */

/**
 * 计算公历指定年月的天数（按格里高利闰年规则处理 2 月）。
 * @param year 公历年份（`0`–`9999`）。
 * @param month 公历月份（`1`–`12`）。
 * @returns 该月包含的公历天数（`28`、`29`、`30` 或 `31`）。
 */
export function daysInGregorianMonth(year: number, month: number): number {
  if (month === 2) {
    return (year & 3) === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}
