import {
  MINI_APP_API_AUTH_POLICY,
  MINI_APP_PROTECTED_ASSET_AUTH_POLICY,
} from "../../consts/miniApp/auth";
import { MINI_APP_PROTECTED_ASSET_EXT_PATTERN } from "../../consts/miniApp/http";
import type { MiniAppRouteContext } from "../../types/miniApp/server";
import { buildNoStoreHeaders, jsonResponse } from "../libs/response";
import { configuredBasePathname, normalizeRoutePathname } from "../libs/routePath";
import type { NormalizedRoutePath } from "../libs/routePath";
import { runMiniAppAuthorized } from "../middleware/pipeline";
import { MINI_APP_AD_BLACKLISTS_BUN_ROUTES } from "../routes/adBlacklists";
import { MINI_APP_AUTH_BUN_ROUTES } from "../routes/auth";
import { MINI_APP_CHATS_BUN_ROUTES } from "../routes/chats";
import { MINI_APP_CONFIGS_BUN_ROUTES } from "../routes/configs";
import { MINI_APP_GALLERY_BUN_ROUTES } from "../routes/gallery";
import { MINI_APP_IDENTITIES_BUN_ROUTES } from "../routes/identities";
import { createPageBunRoutes, dispatchBundleAssetRoute } from "../routes/page";
import { MINI_APP_STATUS_BUN_ROUTES } from "../routes/status";
import { MINI_APP_TOTP_BUN_ROUTES } from "../routes/totp";
import indexHtml from "../../mini-app-frontend/index.html";

/**
 * 合并各领域路由表片段（`routes/` 目录）为传给 `Bun.serve({ routes })` 的原生路由表；
 * 当 `mini_app.url` 配置了子路径前缀（`basePath !== "/"`）时，为每条路由同步注册 `${basePath}` 前缀别名（`/` 对应 `${basePath}/`），同时覆盖反向代理保留前缀与剥离前缀两种转发模式。
 * @returns `Bun.serve` 原生路由定义对象。
 */
export function createMiniAppBunRoutes(): Bun.Serve.Routes<undefined, string> {
  const baseRoutes: Bun.Serve.Routes<undefined, string> = {
    ...createPageBunRoutes(indexHtml),
    ...MINI_APP_AUTH_BUN_ROUTES,
    ...MINI_APP_TOTP_BUN_ROUTES,
    ...MINI_APP_STATUS_BUN_ROUTES,
    ...MINI_APP_CHATS_BUN_ROUTES,
    ...MINI_APP_IDENTITIES_BUN_ROUTES,
    ...MINI_APP_AD_BLACKLISTS_BUN_ROUTES,
    ...MINI_APP_CONFIGS_BUN_ROUTES,
    ...MINI_APP_GALLERY_BUN_ROUTES,
  };
  const basePath: string = configuredBasePathname();
  if (basePath === "/") return baseRoutes;

  const routes: Bun.Serve.Routes<undefined, string> = { ...baseRoutes };
  for (const [routeKey, routeValue] of Object.entries(baseRoutes)) {
    if (routeValue === undefined) continue;
    const prefixedKey: string = routeKey === "/" ? `${basePath}/` : `${basePath}${routeKey}`;
    routes[prefixedKey] = routeValue;
  }
  return routes;
}

/**
 * 判断归一化后的内部非 `/api/` 路由路径是否属于受保护的图片或矢量图后缀路径（用于未命中原生路由表时的兜底鉴权与 404 分发）。
 * @param routePath 归一化后的内部路由路径。
 * @returns 命中非 `/api/` 受保护图片后缀路径时返回 `true`。
 */
function isProtectedMiniAppAssetPath(routePath: string): boolean {
  return (
    !routePath.startsWith("/api/") &&
    MINI_APP_PROTECTED_ASSET_EXT_PATTERN.test(routePath)
  );
}

/**
 * 处理未命中 `Bun.serve` 原生路由表的请求，按以下顺序兜底分发：
 * 1. `GET`/`HEAD` 访问无尾斜杠 `${basePath}` 时返回 `308` 补斜杠重定向；
 * 2. 尝试匹配并验明门禁分发前端打包静态资源；
 * 3. 受保护非 `/api/` 图片或矢量图后缀路径（所有 HTTP 方法）均经 `MINI_APP_PROTECTED_ASSET_AUTH_POLICY` 核验（未认证返回 `401`，已认证返回 `404`）；
 * 4. 非 `/api/` 未知路径直接返回 `404`；`/api/` 下的未知路径或方法不匹配经完整双层 API 鉴权后返回 `404`。
 * @param request 传入的 HTTP `Request`。
 * @returns 完整的 HTTP `Response`。
 */
export async function handleMiniAppHttpRequest(request: Request): Promise<Response> {
  const url: URL = new URL(request.url);
  const method: string = request.method.toUpperCase();
  const normalized: NormalizedRoutePath = normalizeRoutePathname(url.pathname);

  if (normalized.redirectTo !== undefined && (method === "GET" || method === "HEAD")) {
    const headers: Record<string, string> = buildNoStoreHeaders();
    headers.Location = `${normalized.redirectTo}${url.search}`;
    return new Response(null, {
      status: 308,
      headers,
    });
  }

  const routePath: string = normalized.routePath;
  const ctx: Readonly<MiniAppRouteContext> = {
    request,
    url,
    method,
  };

  const bundleAssetResponse: Response | null = await dispatchBundleAssetRoute(
    ctx,
    routePath,
    indexHtml
  );
  if (bundleAssetResponse !== null) return bundleAssetResponse;

  if (isProtectedMiniAppAssetPath(routePath)) {
    return runMiniAppAuthorized(
      ctx,
      MINI_APP_PROTECTED_ASSET_AUTH_POLICY,
      (): Response => jsonResponse({ error: "Resource not found" }, 404)
    );
  }

  if (!routePath.startsWith("/api/")) {
    return jsonResponse({ error: "Not found" }, 404);
  }

  return runMiniAppAuthorized(
    ctx,
    MINI_APP_API_AUTH_POLICY,
    (): Response => jsonResponse({ error: "API route not found" }, 404)
  );
}
