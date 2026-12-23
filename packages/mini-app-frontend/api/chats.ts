import { MINI_APP_BATCH_KICK_OUTCOMES } from "../consts/miniApp/chats";
import { errorMessage } from "../libs/errorMessage";
import { asPayloadRecord } from "../libs/record";
import type {
  MiniAppBatchKickOutcome,
  MiniAppBatchKickResult,
  MiniAppChatDetail,
  MiniAppChatSummary,
  MiniAppFeatureKey,
  MiniAppFeatureToggleResult,
  MiniAppMessagePage,
} from "../types/miniApp/chats";
import {
  classifyMiniAppAuthError,
  isSuppressedStaleMiniAppAuthError,
} from "./authError";
import { miniAppFetchJson } from "./request";

/**
 * 调用 `GET ./api/chats` 拉取所有已启用 `/init` 的受管群列表。
 * @returns 已初始化群摘要列表
 */
export async function fetchMiniAppChats(): Promise<readonly Readonly<MiniAppChatSummary>[]> {
  const response: { readonly items: readonly Readonly<MiniAppChatSummary>[] } =
    await miniAppFetchJson("./api/chats");
  return response.items;
}

/**
 * 调用 `GET ./api/chats/detail`（通过加密查询参数 `chatId`）拉取指定群的详细状态与功能开关快照。
 * @param chatId 目标群 ID
 * @returns 群详细状态视图
 */
export async function fetchMiniAppChatDetail(chatId: number): Promise<MiniAppChatDetail> {
  const response: { readonly detail: MiniAppChatDetail } = await miniAppFetchJson(
    `./api/chats/detail?chatId=${encodeURIComponent(String(chatId))}`
  );
  return response.detail;
}

/**
 * 调用 `GET ./api/chats/messages`（通过加密查询参数 `chatId`、`page`、`pageSize`）分页拉取指定群的热 256 条发言记录（不含压缩记忆摘要）。
 * @param chatId 目标群 ID
 * @param page 页码（从 1 开始）
 * @param pageSize 每页条数
 * @returns 热发言记录分页结果
 */
export async function fetchMiniAppChatMessages(
  chatId: number,
  page: number,
  pageSize: number
): Promise<MiniAppMessagePage> {
  return miniAppFetchJson(
    `./api/chats/messages?chatId=${encodeURIComponent(String(chatId))}&page=${encodeURIComponent(String(page))}&pageSize=${encodeURIComponent(String(pageSize))}`
  );
}

/**
 * 从非 2xx JSON 响应抛出的 `Error` 中还原结构化的 `MiniAppFeatureToggleResult`；
 * 非结构化业务错误时返回 `null`。
 *
 * @param error `miniAppFetchJson` 抛出的异常
 * @param feature 本次请求切换的功能键
 * @returns 结构化的业务失败响应；不匹配时返回 `null`
 */
function extractChatFeatureToggleError(
  error: unknown,
  feature: MiniAppFeatureKey
): MiniAppFeatureToggleResult | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const record: Record<string, unknown> = asPayloadRecord(error.cause);
  if (
    record.ok !== false ||
    typeof record.removedFromList !== "boolean" ||
    typeof record.message !== "string" ||
    record.message.trim().length === 0
  ) {
    return null;
  }
  const detail: Readonly<MiniAppChatDetail> | null =
    record.detail === null
      ? null
      : typeof record.detail === "object" && record.detail !== undefined
        ? (record.detail as Readonly<MiniAppChatDetail>)
        : null;
  return {
    ok: false,
    removedFromList: record.removedFromList,
    message: record.message,
    feature:
      typeof record.feature === "string"
        ? (record.feature as MiniAppFeatureKey)
        : feature,
    ...(typeof record.configFile === "string"
      ? { configFile: record.configFile }
      : {}),
    detail,
  };
}

/**
 * 调用 `POST ./api/chats/feature` 切换指定群的单项功能开关（含 `/init`）；
 * 鉴权与会话失效错误继续向上抛出交由门禁处理，非 2xx 结构化业务错误响应体直接归一化返回。
 *
 * @param chatId 目标群 ID
 * @param feature 功能键
 * @param enabled 目标布尔状态
 * @returns 开关变更结果
 */
export async function toggleMiniAppChatFeature(
  chatId: number,
  feature: MiniAppFeatureKey,
  enabled: boolean
): Promise<MiniAppFeatureToggleResult> {
  try {
    return await miniAppFetchJson<MiniAppFeatureToggleResult>("./api/chats/feature", {
      method: "POST",
      body: JSON.stringify({ chatId, feature, enabled }),
    });
  } catch (error: unknown) {
    const rawMessage: string = errorMessage(error);
    if (
      classifyMiniAppAuthError(rawMessage, error) !== null ||
      isSuppressedStaleMiniAppAuthError(rawMessage, error)
    ) {
      throw error;
    }
    const structuredError: MiniAppFeatureToggleResult | null =
      extractChatFeatureToggleError(error, feature);
    if (structuredError !== null) {
      return structuredError;
    }
    throw error;
  }
}

/**
 * 判断未知值是否为受支持的批量清理结果分类。
 *
 * @param value 未知候选值
 * @returns 命中 `MINI_APP_BATCH_KICK_OUTCOMES` 时返回 `true`
 */
function isMiniAppBatchKickOutcome(
  value: unknown
): value is MiniAppBatchKickOutcome {
  return (
    typeof value === "string" &&
    (MINI_APP_BATCH_KICK_OUTCOMES as readonly string[]).includes(value)
  );
}

/**
 * 从非 2xx JSON 响应抛出的 `Error` 中还原结构化的 `MiniAppBatchKickResult`；
 * 非业务失败载荷时返回 `null`。
 *
 * @param error `miniAppFetchJson` 抛出的异常
 * @param hours 本次请求携带的回溯小时数
 * @returns 结构化的批量清理失败结果；不匹配时返回 `null`
 */
function extractChatBatchKickError(
  error: unknown,
  hours: number
): MiniAppBatchKickResult | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const record: Record<string, unknown> = asPayloadRecord(error.cause);
  if (
    record.ok !== false ||
    !isMiniAppBatchKickOutcome(record.outcome) ||
    typeof record.message !== "string" ||
    record.message.trim().length === 0
  ) {
    return null;
  }
  const detail: Readonly<MiniAppChatDetail> | null =
    record.detail === null
      ? null
      : typeof record.detail === "object" && record.detail !== undefined
        ? (record.detail as Readonly<MiniAppChatDetail>)
        : null;
  return {
    ok: false,
    outcome: record.outcome,
    hours: typeof record.hours === "number" ? record.hours : hours,
    recordCount: typeof record.recordCount === "number" ? record.recordCount : 0,
    message: record.message,
    detail,
  };
}

/**
 * 调用 `POST ./api/chats/batch-kick` 按 1–24 小时回溯窗口触发指定群的 `/batch_kick` 批量清理；
 * 鉴权与会话失效错误继续向上抛出交由门禁处理，非 2xx 结构化业务错误响应体直接归一化返回。
 *
 * @param chatId 目标群 ID
 * @param hours 回溯小时数（`1..24`）
 * @returns 批量清理触发结果
 */
export async function triggerMiniAppChatBatchKick(
  chatId: number,
  hours: number
): Promise<MiniAppBatchKickResult> {
  try {
    return await miniAppFetchJson<MiniAppBatchKickResult>("./api/chats/batch-kick", {
      method: "POST",
      body: JSON.stringify({ chatId, hours }),
    });
  } catch (error: unknown) {
    const rawMessage: string = errorMessage(error);
    if (
      classifyMiniAppAuthError(rawMessage, error) !== null ||
      isSuppressedStaleMiniAppAuthError(rawMessage, error)
    ) {
      throw error;
    }
    const structuredError: MiniAppBatchKickResult | null =
      extractChatBatchKickError(error, hours);
    if (structuredError !== null) {
      return structuredError;
    }
    throw error;
  }
}
