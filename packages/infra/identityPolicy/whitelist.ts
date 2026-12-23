import {
  DEFAULT_WHITELIST_PERMISSIONS,
  NON_WHITELIST_PERMISSIONS,
  SUPER_ADMIN_WHITELIST_PERMISSIONS,
  TEMPORARY_AD_BYPASS_PERMISSIONS,
  WHITELIST_PERMISSION_KEYS,
} from "../../consts/whitelist";
import { SUPER_ADMIN_USER_ID } from "../../config/bot";
import { identityPolicyCache } from "../../cache/main/identityStorage";
import {
  cachedWhitelistEntry,
  queueIdentityPolicyWrite,
} from "../identityStorage";
import { resolveLocalDayRelation } from "../../libs/time";
import { isTemporaryAdBypassActive } from "../../states/temporaryAdBypass";
import type {
  TelegramIdentityMetadata,
  WhitelistEntryData,
  WhitelistPermissionKey,
  WhitelistPermissions,
} from "../../types/identityPolicy";
import type { IdentityPolicyCacheEntry } from "../../types/identityStorage";
import type { TemporaryAdBypassActivity } from "../../types/states/temporaryAdBypass";

/** /permission 持久化一项授权时的入参。 */
export interface SetWhitelistPermissionParams {
  /** 目标身份 ID。 */
  id: number;
  /** 待修改的白名单权限项键名。 */
  key: WhitelistPermissionKey;
  /** 目标权限项的新布尔值。 */
  value: boolean;
  /**
   * 目标尚不在永久白名单时用于自动创建白名单条目的 Telegram 元数据；
   * 省略时要求目标已存在于永久白名单中。
   */
  meta?: Readonly<TelegramIdentityMetadata>;
}

/** /permission 持久化的结果；changed=false 表示权限值在调用前已为目标值。 */
export interface SetWhitelistPermissionResult {
  /** 权限值是否实际发生变化并触发持久化写入。 */
  changed: boolean;
  /** 更新后的完整白名单权限快照。 */
  permissions: Readonly<WhitelistPermissions>;
}

/** /white 新增或删除白名单身份时的入参。 */
export interface SetWhitelistMembershipParams {
  /** 目标用户或频道身份 ID。 */
  id: number;
  /** 为 `true` 时加入白名单，为 `false` 时从白名单移除。 */
  enabled: boolean;
  /** 新增成员时必须提供；删除时忽略。 */
  meta?: Readonly<TelegramIdentityMetadata>;
}

/**
 * /white 持久化白名单成员关系的结果。删除后 permissions 为 undefined；
 * 重复 enable 返回原有权限，不重置已单独授权的字段。
 */
export interface SetWhitelistMembershipResult {
  /** 白名单成员关系是否实际发生变化并触发持久化写入。 */
  changed: boolean;
  /** 操作后的白名单权限快照；移除成员后为 `undefined`。 */
  permissions: Readonly<WhitelistPermissions> | undefined;
}

/** 连续合格日晋升为永久广告免检时的 write-through 结果。 */
export interface PromoteAdBypassWhitelistResult {
  /** 是否实际新建了永久白名单记录（调用前已在白名单中时为 `false`）。 */
  readonly changed: boolean;
  /** 写入消息是否已被 Disk I/O Worker 立即接受（调用前已在白名单中时恒为 `true`）。 */
  readonly queued: boolean;
}

/** 单次合并身份缓存读取得到的「有效白名单保护优先于黑名单」三态结果。 */
export type WhitelistOrBlocklistStatus = "allowed" | "blocked" | "none";

/**
 * 从合并身份缓存条目派生非超级管理员当前生效的白名单权限：永久白名单条目优先；
 * 无永久白名单时仅在确有已授予的临时广告免检记录时校验有效期（未传时刻时惰性读取
 * 墙钟，负缓存与未获免检条目不触碰时钟）。
 *
 * @param entry 合并身份缓存条目；冷缺失时为 `undefined`。
 * @param now 可选的墙钟毫秒时间戳；未传时在需要判定临时免检时取 `Date.now()`。
 * @returns 身份当前生效的白名单权限只读对象；既不在永久白名单也无有效临时免检时返回 `undefined`。
 */
function effectiveWhitelistPermissionsFromEntry(
  entry: Readonly<IdentityPolicyCacheEntry> | undefined,
  now?: number
): Readonly<WhitelistPermissions> | undefined {
  if (entry === undefined) return undefined;
  const permanent: Readonly<WhitelistEntryData> | null | undefined = entry.whitelist;
  if (permanent !== undefined && permanent !== null) return permanent.permissions;
  const activity: Readonly<TemporaryAdBypassActivity> | null | undefined =
    entry.temporaryAdBypass;
  if (!activity?.adBypass) return undefined;
  const effectiveNow: number = now ?? Date.now();
  return isTemporaryAdBypassActive(
    activity,
    resolveLocalDayRelation(effectiveNow, activity.countedAt, activity.qualifiedAt)
  )
    ? TEMPORARY_AD_BYPASS_PERMISSIONS
    : undefined;
}

/**
 * 读取主线程合并身份缓存条目并刷新 LRU 热度；供同条消息跨阶段复用单次缓存命中。
 *
 * @param id 待查询的用户或频道身份 ID。
 * @returns 缓存中的合并身份策略条目；冷缺失时返回 `undefined`。
 */
export function lookupIdentityPolicyEntry(
  id: number
): IdentityPolicyCacheEntry | undefined {
  return identityPolicyCache.get(id);
}

/**
 * 基于调用方已读好的合并身份缓存条目判定有效白名单保护或黑名单状态（不再次查询 LRU）。
 *
 * @param id 待检查的用户或频道身份 ID。
 * @param entry 调用方已从合并身份缓存读取到的条目（冷缺失为 `undefined`）。
 * @param now 可选的墙钟毫秒时间戳；未传时仅在确有临时免检记录时惰性读取 `Date.now()`。
 * @returns 受有效白名单保护返回 `"allowed"`，否则命中黑名单返回 `"blocked"`，其余返回 `"none"`。
 */
export function readEffectiveWhitelistOrBlockedFromEntry(
  id: number,
  entry: Readonly<IdentityPolicyCacheEntry> | undefined,
  now?: number
): WhitelistOrBlocklistStatus {
  if (id === SUPER_ADMIN_USER_ID) return "allowed";
  if (effectiveWhitelistPermissionsFromEntry(entry, now) !== undefined) {
    return "allowed";
  }
  return entry?.blocklist !== undefined && entry.blocklist !== null
    ? "blocked"
    : "none";
}

/**
 * 取得某身份在指定墙钟时刻的完整权限；未传时刻则读取当前值，且只在确有临时免检记录时才读
 * 墙钟。普通身份经一次主线程合并身份缓存读取后派生有效权限，超级管理员由身份直授。
 *
 * @param id 待查询的用户或频道身份 ID。
 * @param now 可选的墙钟毫秒时间戳；未传时在需要判定临时免检时取 `Date.now()`。
 * @returns 身份当前生效的白名单权限只读对象；既不在永久白名单也无有效临时免检时返回 `undefined`。
 */
export function getEffectiveWhitelistPermissions(
  id: number,
  now?: number
): Readonly<WhitelistPermissions> | undefined {
  if (id === SUPER_ADMIN_USER_ID) return SUPER_ADMIN_WHITELIST_PERMISSIONS;
  return effectiveWhitelistPermissionsFromEntry(identityPolicyCache.get(id), now);
}

/**
 * 经一次主线程合并身份缓存读取同时判定身份是否受有效白名单保护（超级管理员、永久白名单或当前有效的临时广告免检）
 * 或位于黑名单中。
 *
 * 超级管理员直接返回 `"allowed"`，不触碰缓存；其余身份先按
 * `effectiveWhitelistPermissionsFromEntry` 判定是否受白名单保护（命中返回 `"allowed"`），
 * 未命中时再检查同一缓存条目的黑名单项（命中返回 `"blocked"`，否则返回 `"none"`）。
 *
 * @param id 待检查的用户或频道身份 ID。
 * @param now 可选的墙钟毫秒时间戳；未传时仅在确有临时免检记录时惰性读取 `Date.now()`。
 * @returns 受有效白名单保护返回 `"allowed"`，否则命中黑名单返回 `"blocked"`，其余返回 `"none"`。
 */
export function readEffectiveWhitelistOrBlocked(
  id: number,
  now?: number
): WhitelistOrBlocklistStatus {
  if (id === SUPER_ADMIN_USER_ID) return "allowed";
  return readEffectiveWhitelistOrBlockedFromEntry(id, identityPolicyCache.get(id), now);
}

/**
 * 取得 `/permission query` 的完整只读视图。
 *
 * 本函数只读主线程缓存；非白名单或冷缺失身份直接返回逐项 false 的共享常量，
 * 不为查询创建或写入 SQLite 记录。update 前置预热仍负责需要确证的目标身份。
 *
 * @param id 待查询权限看板的用户或频道身份 ID。
 * @returns 该身份的完整权限视图（非白名单身份返回全 `false` 的 `NON_WHITELIST_PERMISSIONS`）。
 */
export function getWhitelistPermissionQueryView(
  id: number
): Readonly<WhitelistPermissions> {
  return getEffectiveWhitelistPermissions(id) ?? NON_WHITELIST_PERMISSIONS;
}

/**
 * 身份是否处于永久白名单边界；临时成员只通过广告豁免权限参与广告门禁。
 *
 * @param id 待判断的用户或频道身份 ID。
 * @returns 为超级管理员或命中永久白名单缓存时返回 `true`，否则返回 `false`。
 */
export function isWhitelisted(id: number): boolean {
  return id === SUPER_ADMIN_USER_ID ||
    cachedWhitelistEntry(id) !== undefined;
}

/**
 * 身份在指定墙钟时刻是否拥有单项权限；未传时刻读取当前值。
 *
 * @param id 待检查的用户或频道身份 ID。
 * @param key 待检查的白名单权限键名。
 * @param now 可选的墙钟毫秒时间戳。
 * @returns 拥有该项生效权限时返回 `true`，否则返回 `false`。
 */
export function hasWhitelistPermission(
  id: number,
  key: WhitelistPermissionKey,
  now?: number
): boolean {
  return getEffectiveWhitelistPermissions(id, now)?.[key] === true;
}

/**
 * 永久白名单身份是否持有单项权限；超级管理员按身份直授，临时广告免检不进入本边界。
 * 一次缓存读取同时完成成员关系与权限判断，供明确排除临时授权的消息热路径使用。
 *
 * @param id 待检查的用户或频道身份 ID。
 * @param key 待检查的白名单权限键名。
 * @returns 超级管理员或永久白名单条目持有该权限时返回 `true`，否则返回 `false`。
 */
export function hasPermanentWhitelistPermission(
  id: number,
  key: WhitelistPermissionKey
): boolean {
  if (id === SUPER_ADMIN_USER_ID) {
    return SUPER_ADMIN_WHITELIST_PERMISSIONS[key];
  }
  return cachedWhitelistEntry(id)?.permissions[key] === true;
}

/**
 * 发布一条白名单最终值，并确认已被 Disk I/O Worker 接收。
 *
 * `queueIdentityPolicyWrite` 返回 false 表示 postDiskIO 拒收（见
 * infra/identityStorage/write.ts）。拒收时在这里抛出，由 commands/permission.ts、
 * commands/white.ts 的 mutationFailed 分支回执。
 *
 * @param id 目标白名单身份 ID。
 * @param value 待发布的白名单条目数据，`null` 表示删除该白名单成员。
 */
function publishWhitelistEntry(
  id: number,
  value: Readonly<WhitelistEntryData> | null
): void {
  if (queueIdentityPolicyWrite("whitelist", id, value)) return;
  throw new Error(
    `Whitelist identity ${id} was published to the read cache but the persistence Worker rejected it.`
  );
}

/**
 * 复制并收敛 Telegram 展示元数据为精确三键只读对象，确保满足存储编解码闭集约束。
 *
 * @param meta 调用方提供的 Telegram 展示元数据。
 * @returns 精确包含 `firstName`、`lastName`、`username` 的只读对象。
 */
function copyIdentityMetadata(
  meta: Readonly<TelegramIdentityMetadata>
): Readonly<TelegramIdentityMetadata> {
  return {
    firstName: meta.firstName,
    lastName: meta.lastName,
    username: meta.username,
  };
}

/**
 * 白名单权限修改骨架：查条目、判幂等、克隆、投递走同一条路径。
 * - 目标已在永久白名单时，基于既有权限计算新值并保留既有 `meta`；
 * - 目标尚不在永久白名单时，未提供 `meta` 直接抛出，提供 `meta` 则以全 `false` 的
 *   `NON_WHITELIST_PERMISSIONS` 为基线计算新值；
 * - `mutate` 返回 `null` 表示无需变更，不创建条目且不产生任何数据库写入。
 *
 * @param id 目标身份 ID。
 * @param mutate 根据当前权限计算新权限的纯变换函数；无需变更时返回 `null`。
 * @param meta 目标尚不在永久白名单时用于自动创建条目的 Telegram 元数据。
 * @returns 包含是否变更标志与最新权限对象的修改结果。
 */
function updateWhitelistPermissions(
  id: number,
  mutate: (current: Readonly<WhitelistPermissions>) => Readonly<WhitelistPermissions> | null,
  meta?: Readonly<TelegramIdentityMetadata>
): SetWhitelistPermissionResult {
  const existing: Readonly<WhitelistEntryData> | undefined = cachedWhitelistEntry(id);
  let current: Readonly<WhitelistPermissions>;
  let entryMeta: Readonly<TelegramIdentityMetadata>;
  if (existing !== undefined) {
    current = existing.permissions;
    entryMeta = existing.meta;
  } else if (meta !== undefined) {
    current = NON_WHITELIST_PERMISSIONS;
    entryMeta = meta;
  } else {
    throw new Error(`Whitelist identity ${id} does not exist`);
  }
  const permissions: Readonly<WhitelistPermissions> | null = mutate(current);
  if (permissions === null) {
    return { changed: false, permissions: current };
  }
  const storedMeta: Readonly<TelegramIdentityMetadata> =
    existing === undefined ? copyIdentityMetadata(entryMeta) : entryMeta;
  publishWhitelistEntry(id, { permissions, meta: storedMeta });
  return { changed: true, permissions };
}

/**
 * 修改一项白名单权限；最终值先发布 LRU，再由 DiskIO Worker 批量提交。
 * 目标尚不在永久白名单且提供 `meta` 时，仅当 `value` 为 `true` 才以其余项全 `false`
 * 的基线自动创建白名单条目；`value` 为 `false` 时幂等返回 `changed: false` 且不写库。
 *
 * @param params 包含目标身份 ID、权限键名、目标布尔值与可选新建元数据的入参。
 * @returns 权限变更结果（含 `changed` 与更新后的 `permissions`）。
 */
export function setWhitelistPermission({
  id,
  key,
  value,
  meta,
}: SetWhitelistPermissionParams): SetWhitelistPermissionResult {
  return updateWhitelistPermissions(
    id,
    (current: Readonly<WhitelistPermissions>): Readonly<WhitelistPermissions> | null =>
      current[key] === value ? null : { ...current, [key]: value },
    meta
  );
}

/**
 * 把指定身份的全部白名单权限设为 `true`；幂等命中不产生数据库写入。
 * 目标尚不在永久白名单且提供 `meta` 时，自动创建全 `true` 的永久白名单条目。
 *
 * @param id 目标身份 ID。
 * @param meta 目标尚不在永久白名单时用于自动创建条目的 Telegram 元数据。
 * @returns 权限变更结果（调用前全部已为 `true` 时 `changed` 为 `false`）。
 */
export function enableAllWhitelistPermissions(
  id: number,
  meta?: Readonly<TelegramIdentityMetadata>
): SetWhitelistPermissionResult {
  return updateWhitelistPermissions(
    id,
    (current: Readonly<WhitelistPermissions>): Readonly<WhitelistPermissions> | null => {
      if (WHITELIST_PERMISSION_KEYS.every(
        (key: WhitelistPermissionKey): boolean => current[key]
      )) {
        return null;
      }
      const permissions: WhitelistPermissions = { ...current };
      for (const key of WHITELIST_PERMISSION_KEYS) permissions[key] = true;
      return permissions;
    },
    meta
  );
}

/**
 * 新增或删除白名单身份；新增必须携带 Telegram meta，已有权限不会被重置。
 *
 * @param params 白名单成员关系增删参数（含身份 ID、启用开关与可选元数据）。
 * @returns 成员关系变更结果及最新权限快照（删除后 `permissions` 为 `undefined`）。
 */
export function setWhitelistMembership({
  id,
  enabled,
  meta,
}: SetWhitelistMembershipParams): SetWhitelistMembershipResult {
  const existing: Readonly<WhitelistEntryData> | undefined = cachedWhitelistEntry(id);
  if (enabled && existing !== undefined) {
    return { changed: false, permissions: existing.permissions };
  }
  if (!enabled && existing === undefined) {
    return { changed: false, permissions: undefined };
  }
  if (!enabled) {
    publishWhitelistEntry(id, null);
    return { changed: true, permissions: undefined };
  }
  if (meta === undefined) {
    throw new Error(`Whitelist identity ${id} metadata is required when enabling membership`);
  }
  const permissions: Readonly<WhitelistPermissions> = {
    ...DEFAULT_WHITELIST_PERMISSIONS,
  };
  publishWhitelistEntry(id, { permissions, meta: copyIdentityMetadata(meta) });
  return { changed: true, permissions };
}

/**
 * 把连续合格日达标的成员写入永久白名单，只授予广告检测豁免；已有人工白名单原样保留。
 *
 * @param id 达标晋升的用户或频道身份 ID。
 * @param meta 该身份的 Telegram 展示元数据。
 * @returns 晋升结果（含是否新增白名单记录及是否已成功投递落盘队列）。
 */
export function promoteAdBypassWhitelistMembership(
  id: number,
  meta: Readonly<TelegramIdentityMetadata>
): PromoteAdBypassWhitelistResult {
  if (cachedWhitelistEntry(id) !== undefined) {
    return { changed: false, queued: true };
  }
  return {
    changed: true,
    queued: queueIdentityPolicyWrite("whitelist", id, {
      permissions: TEMPORARY_AD_BYPASS_PERMISSIONS,
      meta: copyIdentityMetadata(meta),
    }),
  };
}
