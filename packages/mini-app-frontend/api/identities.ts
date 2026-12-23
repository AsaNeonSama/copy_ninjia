import { MINI_APP_IDENTITY_QUERY_MAX_LENGTH } from "../consts/miniApp/ui";
import { sliceUtf16Safe } from "../libs/formatters";
import type { WhitelistPermissionKey } from "../types/identityPolicy";
import type {
  MiniAppBlocklistPage,
  MiniAppIdentityMutationResult,
  MiniAppWhitelistPage,
} from "../types/miniApp/identities";
import { miniAppFetchJson } from "./request";

/** `buildIdentityPagePath` 拼装黑白名单分页查询相对路径的入参。 */
interface BuildIdentityPagePathParams {
  /** 接口相对路径前缀。 */
  readonly basePath: string;
  /** 页码（从 1 开始）。 */
  readonly page: number;
  /** 每页条数。 */
  readonly pageSize: number;
  /** 可选搜索关键字。 */
  readonly query: string;
}

/**
 * 拼装黑白名单分页查询的 `?page=&pageSize=[&query=]` 相对路径。
 * @param params 接口路径前缀、页码、每页条数与搜索关键字
 * @returns 带编码查询参数的相对请求路径
 */
function buildIdentityPagePath({
  basePath,
  page,
  pageSize,
  query,
}: BuildIdentityPagePathParams): string {
  const trimmed: string = sliceUtf16Safe(
    query.trim(),
    MINI_APP_IDENTITY_QUERY_MAX_LENGTH
  );
  const suffix: string = trimmed.length > 0 ? `&query=${encodeURIComponent(trimmed)}` : "";
  return `${basePath}?page=${page}&pageSize=${pageSize}${suffix}`;
}

/**
 * 调用 `GET ./api/identities/whitelist` 按页码拉取白名单与权限矩阵列表（含当前页、总页数及黑白名单总条数，支持按名称/用户名/ID 搜索）。
 * @param page 页码（从 1 开始）
 * @param pageSize 每页条数
 * @param query 可选搜索关键字
 * @returns 白名单分页结果
 */
export async function fetchMiniAppWhitelist(
  page: number,
  pageSize: number,
  query: string = ""
): Promise<MiniAppWhitelistPage> {
  return miniAppFetchJson(
    buildIdentityPagePath({ basePath: "./api/identities/whitelist", page, pageSize, query })
  );
}

/**
 * 调用 `POST ./api/identities/whitelist` 按数字 ID 添加或移出白名单。
 * @param id 用户正整数 ID 或 `-100...` 频道 ID
 * @param enabled `true` 为加入白名单，`false` 为从白名单移除
 * @returns 名单变更结果
 */
export async function setMiniAppWhitelistMembership(
  id: number,
  enabled: boolean
): Promise<MiniAppIdentityMutationResult> {
  return miniAppFetchJson("./api/identities/whitelist", {
    method: "POST",
    body: JSON.stringify({ id, enabled }),
  });
}

/**
 * 调用 `GET ./api/identities/blocklist` 按页码拉取黑名单列表（含当前页、总页数及黑白名单总条数，支持按名称/用户名/ID 搜索）。
 * @param page 页码（从 1 开始）
 * @param pageSize 每页条数
 * @param query 可选搜索关键字
 * @returns 黑名单分页结果
 */
export async function fetchMiniAppBlocklist(
  page: number,
  pageSize: number,
  query: string = ""
): Promise<MiniAppBlocklistPage> {
  return miniAppFetchJson(
    buildIdentityPagePath({ basePath: "./api/identities/blocklist", page, pageSize, query })
  );
}

/**
 * 调用 `POST ./api/identities/blocklist` 按数字 ID 加入或移出黑名单。
 * @param id 用户正整数 ID 或 `-100...` 频道 ID
 * @param enabled `true` 为拉黑，`false` 为解封
 * @returns 名单变更结果
 */
export async function setMiniAppBlocklistMembership(
  id: number,
  enabled: boolean
): Promise<MiniAppIdentityMutationResult> {
  return miniAppFetchJson("./api/identities/blocklist", {
    method: "POST",
    body: JSON.stringify({ id, enabled }),
  });
}

/**
 * 调用 `POST ./api/identities/permission` 修改白名单条目的单项权限开关或一键开启全部权限。
 * @param id 目标白名单 ID
 * @param permission 权限键或 `"all"`
 * @param enabled 目标布尔状态
 * @returns 权限变更结果
 */
export async function updateMiniAppWhitelistPermission(
  id: number,
  permission: WhitelistPermissionKey | "all",
  enabled: boolean
): Promise<MiniAppIdentityMutationResult> {
  const body: Record<string, unknown> =
    permission === "all" ? { id, enableAll: true } : { id, key: permission, value: enabled };
  return miniAppFetchJson("./api/identities/permission", {
    method: "POST",
    body: JSON.stringify(body),
  });
}
