/**
 * 判断未知值是否为可逐字段校验的非数组对象。
 *
 * 本守卫只负责 JSON/SDK 输入的第一层结构收窄；字段集合与字段类型仍由各领域
 * codec 严格校验，不在通用层猜测或修复。
 * @param value 待判定的未知值。
 * @returns 为非 null 且非数组的对象时返回 true，否则返回 false。
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 要求对象键集合与调用方 schema 完全一致。
 * @param value 待校验键集合的对象。
 * @param keys 期望具备的完整自有属性名列表。
 * @returns 自有键数量与名称集合同 `keys` 完全一致时返回 true，否则返回 false。
 */
export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actualKeys: string[] = Object.keys(value);
  if (actualKeys.length !== keys.length) return false;
  let index: number = 0;
  while (index < keys.length) {
    if (!Object.hasOwn(value, keys[index]!)) return false;
    index++;
  }
  return true;
}

/**
 * 要求对象不包含调用方 schema 之外的键，但允许可选键缺省。
 * 保持 `Object.keys` 枚举（不改 `for..in`），调用方传入静态 `ReadonlySet<string>` 时走 O(1) `Set.has` 核对。
 * @param value 待校验键集合的对象。
 * @param keys 允许出现的自有属性名白名单数组或只读集合。
 * @returns 所有自有键均属于 `keys` 时返回 true，出现未知键时返回 false。
 */
export function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[] | ReadonlySet<string>
): boolean {
  const actualKeys: string[] = Object.keys(value);
  const actualLength: number = actualKeys.length;
  if (actualLength === 0) return true;
  if (!Array.isArray(keys)) {
    const keySet: ReadonlySet<string> = keys as ReadonlySet<string>;
    for (let index: number = 0; index < actualLength; index += 1) {
      if (!keySet.has(actualKeys[index]!)) return false;
    }
    return true;
  }
  for (let index: number = 0; index < actualLength; index += 1) {
    if (!keys.includes(actualKeys[index]!)) return false;
  }
  return true;
}

/**
 * 原地删除可变 Map 中不在 `keep` 集合内的条目。
 * @param map 待裁剪的可变键值映射。
 * @param keep 允许保留的键集合。
 */
export function retainOnlyKeys<K>(map: Map<K, unknown>, keep: ReadonlySet<K>): void {
  for (const key of map.keys()) {
    if (!keep.has(key)) map.delete(key);
  }
}
