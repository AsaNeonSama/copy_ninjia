import type {
  MiniAppMoodMutationResult,
  MiniAppMoodView,
  MiniAppStatusView,
} from "../types/miniApp/status";
import { miniAppFetchJson } from "./request";

/**
 * 调用 `GET ./api/status` 拉取首页实时运行状态快照。
 * @returns 实时状态视图
 */
export function fetchMiniAppStatus(): Promise<MiniAppStatusView> {
  return miniAppFetchJson<MiniAppStatusView>("./api/status");
}

/**
 * 调用 `GET ./api/mood` 查询当前全局生效的 AI 情绪。
 * @returns AI 情绪状态视图
 */
export function fetchMiniAppMood(): Promise<MiniAppMoodView> {
  return miniAppFetchJson<MiniAppMoodView>("./api/mood");
}

/**
 * 调用 `POST ./api/mood/switch` 触发重抽 AI 全局情绪并返回新抽出的情绪名。
 * @returns 情绪切换响应结果
 */
export function switchMiniAppMood(): Promise<MiniAppMoodMutationResult> {
  return miniAppFetchJson<MiniAppMoodMutationResult>("./api/mood/switch", {
    method: "POST",
  });
}
