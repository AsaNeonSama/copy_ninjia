import { requestAiMood } from "../../aiChat";
import { aiChatWorkerState } from "../../cache/main/aiChat";
import { defaultMoodConfigCache } from "../../cache/perThread/config";
import { aiChatConfigReadiness } from "../../config/readiness";
import { logger } from "../../infra/logger";
import type {
  MiniAppMoodMutationResult,
  MiniAppMoodView,
} from "../../types/miniApp/server";
import { jsonResponse } from "../libs/response";
import { buildMiniAppStatusView } from "../view/status";

/**
 * 处理 `GET /api/status`：返回实时运行状态快照。
 * @returns JSON 响应。
 */
export function handleGetStatusRoute(): Response {
  return jsonResponse(buildMiniAppStatusView());
}

/**
 * 处理 `GET /api/mood`：向 AI Worker 查询当前全局生效心情（不触发重抽）。
 * @returns JSON 响应。
 */
export async function handleGetMoodRoute(): Promise<Response> {
  if (
    !aiChatWorkerState.available ||
    !aiChatConfigReadiness().ok ||
    defaultMoodConfigCache.current === null
  ) {
    const unavailableBody: Readonly<MiniAppMoodView> = {
      ok: true,
      available: false,
      currentMood: null,
    };
    return jsonResponse(unavailableBody);
  }
  try {
    const moodName: string = await requestAiMood("queryMood");
    const body: Readonly<MiniAppMoodView> = {
      ok: true,
      available: true,
      currentMood: moodName,
    };
    return jsonResponse(body);
  } catch (error: unknown) {
    logger.error("[MiniApp] Failed to query AI mood:", error);
    const failedBody: Readonly<MiniAppMoodView> = {
      ok: false,
      available: false,
      currentMood: null,
    };
    return jsonResponse(failedBody);
  }
}

/**
 * 处理 `POST /api/mood/switch`：先校验 AI 配置与心情表就绪性（不可用返回 `400`）以及 AI Worker 可用性（不可用返回 `503`），
 * 全部就绪后向 AI Worker 发起全局心情重抽并返回新心情名称与英文状态码。
 * @returns JSON 响应。
 */
export async function handlePostMoodSwitchRoute(): Promise<Response> {
  if (
    !aiChatConfigReadiness().ok ||
    defaultMoodConfigCache.current === null
  ) {
    logger.operation("[MiniApp] mood.switch", { ok: false, currentMood: null });
    const brokenBody: Readonly<MiniAppMoodMutationResult> = {
      ok: false,
      available: false,
      currentMood: null,
      message: "MOOD_SWITCH_FAILED",
    };
    return jsonResponse(brokenBody, 400);
  }
  if (!aiChatWorkerState.available) {
    logger.operation("[MiniApp] mood.switch", { ok: false, currentMood: null });
    const unavailableBody: Readonly<MiniAppMoodMutationResult> = {
      ok: false,
      available: false,
      currentMood: null,
      message: "MOOD_SWITCH_FAILED",
    };
    return jsonResponse(unavailableBody, 503);
  }
  try {
    const moodName: string = await requestAiMood("switchMood");
    logger.operation("[MiniApp] mood.switch", { ok: true, currentMood: moodName });
    const okBody: Readonly<MiniAppMoodMutationResult> = {
      ok: true,
      available: true,
      currentMood: moodName,
      message: "MOOD_SWITCHED",
    };
    return jsonResponse(okBody);
  } catch (error: unknown) {
    logger.error("[MiniApp] Failed to switch AI mood:", error);
    logger.operation("[MiniApp] mood.switch", { ok: false, currentMood: null });
    const failBody: Readonly<MiniAppMoodMutationResult> = {
      ok: false,
      available: false,
      currentMood: null,
      message: "MOOD_SWITCH_FAILED",
    };
    return jsonResponse(failBody, 503);
  }
}
