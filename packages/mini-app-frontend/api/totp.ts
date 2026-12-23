import type {
  MiniAppTotpMutationResponse,
  MiniAppTotpSetupResponse,
  MiniAppTotpStatusView,
} from "../types/miniAppTotp";
import { miniAppFetchJson } from "./request";

/**
 * 调用 `GET ./api/totp` 查询当前 Google Authenticator 验证器的启用状态与脱敏摘要。
 * @returns 验证器状态视图
 */
export function fetchMiniAppTotpStatus(): Promise<MiniAppTotpStatusView> {
  return miniAppFetchJson<MiniAppTotpStatusView>("./api/totp");
}

/**
 * 调用 `POST ./api/totp/setup` 在前端控制台生成新的待确认 TOTP 密钥、标准 `otpauth://` URI 与内联二维码 SVG。
 * @returns 待绑定密钥与二维码响应
 */
export function setupMiniAppTotp(): Promise<MiniAppTotpSetupResponse> {
  return miniAppFetchJson<MiniAppTotpSetupResponse>("./api/totp/setup", { method: "POST" });
}

/**
 * 调用 `POST ./api/totp/enable` 提交 6 位 Google Authenticator 动态码以激活或修改唯一验证器。
 * @param code 6 位十进制验证码
 * @returns 绑定或修改结果
 */
export async function enableMiniAppTotp(code: string): Promise<MiniAppTotpMutationResponse> {
  return miniAppFetchJson<MiniAppTotpMutationResponse>("./api/totp/enable", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
}

/**
 * 调用 `DELETE ./api/totp` 删除当前唯一的 Google Authenticator 验证器并恢复密码登录。
 * @returns 删除结果
 */
export function deleteMiniAppTotp(): Promise<MiniAppTotpMutationResponse> {
  return miniAppFetchJson<MiniAppTotpMutationResponse>("./api/totp", { method: "DELETE" });
}
