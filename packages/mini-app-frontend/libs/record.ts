/**
 * 将未知 JSON 载荷收窄为非数组键值字典。
 * @param payload 原始 JSON 值
 * @returns 非空普通对象字典（原始值、`null` 或数组时返回空字典）
 */
export function asPayloadRecord(payload: unknown): Record<string, unknown> {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}
