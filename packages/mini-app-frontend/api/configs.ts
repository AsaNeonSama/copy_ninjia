import { errorMessage } from "../libs/errorMessage";
import { asPayloadRecord } from "../libs/record";
import type {
  MiniAppConfigFileName,
  MiniAppConfigFileResponse,
  MiniAppConfigListResponse,
  MiniAppConfigRestartResponse,
  MiniAppConfigSaveRequest,
  MiniAppConfigSaveResponse,
  MiniAppConfigScope,
} from "../types/miniAppConfigs";
import {
  classifyMiniAppAuthError,
  isSuppressedStaleMiniAppAuthError,
} from "./authError";
import { miniAppFetchJson } from "./request";

/**
 * 调用 `GET ./api/configs` 拉取受管的动态与静态 JSON 配置文件白名单及磁盘存在状态（响应由会话密钥端到端加密）。
 *
 * @returns 动态与静态配置文件清单响应
 */
export function fetchMiniAppConfigList(): Promise<MiniAppConfigListResponse> {
  return miniAppFetchJson<MiniAppConfigListResponse>("./api/configs");
}

/**
 * 从非 2xx JSON 响应抛出的 `Error` 中还原结构化的 `MiniAppConfigFileResponse`；
 * 非业务失败载荷时返回 `null`。
 *
 * @param error `miniAppFetchJson` 抛出的异常
 * @param scope 本次请求的配置目录分类
 * @param fileName 本次请求的配置文件名
 * @returns 结构化的配置读取失败响应；不匹配时返回 `null`
 */
function extractConfigFileError(
  error: unknown,
  scope: MiniAppConfigScope,
  fileName: MiniAppConfigFileName
): MiniAppConfigFileResponse | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const record: Record<string, unknown> = asPayloadRecord(error.cause);
  if (
    record.ok !== false ||
    (typeof record.code !== "string" && typeof record.error !== "string")
  ) {
    return null;
  }
  return {
    ok: false,
    scope:
      record.scope === "dynamic" || record.scope === "static"
        ? record.scope
        : scope,
    fileName:
      typeof record.fileName === "string"
        ? (record.fileName as MiniAppConfigFileName)
        : fileName,
    ...(typeof record.exists === "boolean" ? { exists: record.exists } : {}),
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(typeof record.error === "string" ? { error: record.error } : {}),
  };
}

/**
 * 调用 `GET ./api/configs/file` 读取指定目录分类（`dynamic` / `static`）下目标 JSON 配置文件的原始文本内容（查询串与响应体均由会话密钥端到端加密）；
 * 鉴权与会话失效错误继续向上抛出交由门禁处理，非 2xx 结构化业务错误响应体直接归一化返回。
 *
 * @param scope 配置目录分类（`"dynamic"` 或 `"static"`）
 * @param fileName 受管 JSON 配置文件名
 * @returns 配置文件读取响应
 */
export async function fetchMiniAppConfigFile(
  scope: MiniAppConfigScope,
  fileName: MiniAppConfigFileName
): Promise<MiniAppConfigFileResponse> {
  const params: URLSearchParams = new URLSearchParams({ scope, fileName });
  try {
    return await miniAppFetchJson<MiniAppConfigFileResponse>(
      `./api/configs/file?${params.toString()}`
    );
  } catch (error: unknown) {
    const rawMessage: string = errorMessage(error);
    if (
      classifyMiniAppAuthError(rawMessage, error) !== null ||
      isSuppressedStaleMiniAppAuthError(rawMessage, error)
    ) {
      throw error;
    }
    const structuredError: MiniAppConfigFileResponse | null =
      extractConfigFileError(error, scope, fileName);
    if (structuredError !== null) {
      return structuredError;
    }
    throw error;
  }
}

/**
 * 从非 2xx JSON 响应抛出的 `Error` 中还原结构化的 `MiniAppConfigSaveResponse`；
 * 非业务失败载荷时返回 `null`。
 *
 * @param error `miniAppFetchJson` 抛出的异常
 * @param scope 本次提交的配置目录分类
 * @param fileName 本次提交的配置文件名
 * @returns 结构化的配置保存失败响应；不匹配时返回 `null`
 */
function extractConfigSaveError(
  error: unknown,
  scope: MiniAppConfigScope,
  fileName: MiniAppConfigFileName
): MiniAppConfigSaveResponse | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const record: Record<string, unknown> = asPayloadRecord(error.cause);
  if (
    record.ok !== false ||
    (typeof record.code !== "string" && typeof record.error !== "string")
  ) {
    return null;
  }
  return {
    ok: false,
    scope:
      record.scope === "dynamic" || record.scope === "static"
        ? record.scope
        : scope,
    fileName:
      typeof record.fileName === "string"
        ? (record.fileName as MiniAppConfigFileName)
        : fileName,
    ...(typeof record.requiresRestart === "boolean"
      ? { requiresRestart: record.requiresRestart }
      : {}),
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(typeof record.error === "string" ? { error: record.error } : {}),
  };
}

/**
 * 将待保存的 JSON 配置文本通过当前会话 256 位临时密钥加密提交至 `POST ./api/configs/save` 校验并原子落盘；
 * 鉴权与会话失效错误继续向上抛出交由门禁处理，非 2xx 结构化业务错误响应体直接归一化返回。
 *
 * @param scope 配置目录分类（`"dynamic"` 或 `"static"`）
 * @param fileName 受管 JSON 配置文件名
 * @param content 待保存的 JSON 配置明文文本
 * @returns 配置保存结果
 */
export async function saveMiniAppConfigFile(
  scope: MiniAppConfigScope,
  fileName: MiniAppConfigFileName,
  content: string
): Promise<MiniAppConfigSaveResponse> {
  const requestPayload: MiniAppConfigSaveRequest = {
    scope,
    fileName,
    content,
  };
  try {
    return await miniAppFetchJson<MiniAppConfigSaveResponse>("./api/configs/save", {
      method: "POST",
      body: JSON.stringify(requestPayload),
    });
  } catch (error: unknown) {
    const rawMessage: string = errorMessage(error);
    if (
      classifyMiniAppAuthError(rawMessage, error) !== null ||
      isSuppressedStaleMiniAppAuthError(rawMessage, error)
    ) {
      throw error;
    }
    const structuredError: MiniAppConfigSaveResponse | null =
      extractConfigSaveError(error, scope, fileName);
    if (structuredError !== null) {
      return structuredError;
    }
    throw error;
  }
}

/**
 * 从非 2xx JSON 响应抛出的 `Error` 中还原结构化的 `MiniAppConfigRestartResponse`；
 * 非业务失败载荷时返回 `null`。
 *
 * @param error `miniAppFetchJson` 抛出的异常
 * @returns 结构化的服务重启失败响应；不匹配时返回 `null`
 */
function extractConfigRestartError(
  error: unknown
): MiniAppConfigRestartResponse | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const record: Record<string, unknown> = asPayloadRecord(error.cause);
  if (
    record.ok !== false ||
    (typeof record.code !== "string" && typeof record.error !== "string")
  ) {
    return null;
  }
  return {
    ok: false,
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(typeof record.error === "string" ? { error: record.error } : {}),
  };
}

/**
 * 调用 `POST ./api/configs/restart` 通知服务端执行项目服务重启（`systemctl restart copy-ninjia`）；
 * 鉴权与会话失效错误继续向上抛出交由门禁处理，非 2xx 结构化业务错误响应体直接归一化返回。
 *
 * @returns 服务重启触发结果
 */
export async function restartMiniAppService(): Promise<MiniAppConfigRestartResponse> {
  try {
    return await miniAppFetchJson<MiniAppConfigRestartResponse>(
      "./api/configs/restart",
      { method: "POST" }
    );
  } catch (error: unknown) {
    const rawMessage: string = errorMessage(error);
    if (
      classifyMiniAppAuthError(rawMessage, error) !== null ||
      isSuppressedStaleMiniAppAuthError(rawMessage, error)
    ) {
      throw error;
    }
    const structuredError: MiniAppConfigRestartResponse | null =
      extractConfigRestartError(error);
    if (structuredError !== null) {
      return structuredError;
    }
    throw error;
  }
}
