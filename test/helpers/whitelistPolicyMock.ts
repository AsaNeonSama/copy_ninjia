/**
 * `packages/infra/identityPolicy/whitelist.ts` 门面的完整桩面。
 *
 * 只导出工厂、不在本文件登记 `mock.module`：各用例文件到生产模块的相对路径深度不同，
 * `mock.module` 登记留在调用方；返回类型与 `packages/infra/identityPolicy/whitelist.ts`
 * 全量导出编译期对齐，避免新增导出后测试桩静默漂移。
 */

import { NON_WHITELIST_PERMISSIONS } from "../../packages/consts/whitelist";
import type * as whitelistPolicy from "../../packages/infra/identityPolicy/whitelist";
import type { WhitelistPermissions } from "../../packages/types/identityPolicy";

/** 未提供变更夹具时拒绝写入调用，不静默伪造成功结果。 */
function unavailableMutation(): never {
  throw new Error("Whitelist policy mutation fixture is not configured.");
}

/**
 * 构造完整的白名单策略模块桩；默认按无权限/非白名单只读视图返回，变更接口默认抛错。
 *
 * @param overrides 仅覆写当前测试文件关心的导出函数
 * @returns 与 `packages/infra/identityPolicy/whitelist.ts` 导出签名一致的完整替身对象
 */
export function whitelistPolicyStub(
  overrides: Partial<typeof whitelistPolicy> = {}
): typeof whitelistPolicy {
  return {
    lookupIdentityPolicyEntry: (): undefined => undefined,
    readEffectiveWhitelistOrBlockedFromEntry: (): whitelistPolicy.WhitelistOrBlocklistStatus => "none",
    getEffectiveWhitelistPermissions: (): undefined => undefined,
    readEffectiveWhitelistOrBlocked: (): whitelistPolicy.WhitelistOrBlocklistStatus => "none",
    getWhitelistPermissionQueryView: (): Readonly<WhitelistPermissions> => NON_WHITELIST_PERMISSIONS,
    isWhitelisted: (): boolean => false,
    hasWhitelistPermission: (): boolean => false,
    hasPermanentWhitelistPermission: (): boolean => false,
    setWhitelistPermission: unavailableMutation,
    enableAllWhitelistPermissions: unavailableMutation,
    setWhitelistMembership: unavailableMutation,
    promoteAdBypassWhitelistMembership: unavailableMutation,
    ...overrides,
  };
}
