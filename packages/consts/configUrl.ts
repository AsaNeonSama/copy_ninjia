import type { ConfigUrlPolicy } from "../types/config";

/** AI 能力可选 base_url 的 URL 校验策略：允许 https 与回环地址明文 http，拒绝 userinfo 与 fragment。所属模块：config/agentCapability.ts。 */
export const AGENT_BASE_URL_POLICY: Readonly<ConfigUrlPolicy> = {
  allowedProtocols: ["https:"],
  allowLoopbackHttp: true,
  rejectUserInfo: true,
  rejectFragment: true,
  rejectQuery: false,
};

/** Mini App 入口 `mini_app.url` 的 URL 校验策略：仅允许绝对 https，拒绝 userinfo、query 与 fragment。所属模块：config/botInput.ts。 */
export const MINI_APP_URL_POLICY: Readonly<ConfigUrlPolicy> = {
  allowedProtocols: ["https:"],
  allowLoopbackHttp: false,
  rejectUserInfo: true,
  rejectFragment: true,
  rejectQuery: true,
};

/** 仅允许绝对 https URL 的配置字段校验策略（允许 userinfo、query 与 fragment）。所属模块：config/assets.ts。 */
export const HTTPS_CONFIG_URL_POLICY: Readonly<ConfigUrlPolicy> = {
  allowedProtocols: ["https:"],
  allowLoopbackHttp: false,
  rejectUserInfo: false,
  rejectFragment: false,
  rejectQuery: false,
};

/** 允许绝对 http 或 https URL 的配置字段校验策略（允许 userinfo、query 与 fragment）。所属模块：config/assets.ts、config/cronAction.ts。 */
export const HTTP_OR_HTTPS_CONFIG_URL_POLICY: Readonly<ConfigUrlPolicy> = {
  allowedProtocols: ["http:", "https:"],
  allowLoopbackHttp: false,
  rejectUserInfo: false,
  rejectFragment: false,
  rejectQuery: false,
};
