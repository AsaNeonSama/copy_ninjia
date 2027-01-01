/** AI 闲聊 Worker 侧的部署配置热重载接管入口。 */
import { ensureStickerCatalogs, pruneStickerCatalogs } from "./ai/stickers/catalog";
import { pruneStickerSets } from "./ai/stickers/sets";
import { refreshMood } from "./ai/mood";
import { reloadAgentDeploymentConfig } from "./provider";
import { abortActiveAiChatReplies } from "./replyGeneration";
import { defaultMoodConfigCache } from "../../cache/perThread/config";
import { currentMoodState } from "../../cache/workers/aiChat/mood";
import { invalidateStickerMenu } from "../../cache/workers/aiChat/stickers/menu";
import { voiceSynthesisRequests } from "../../cache/workers/aiChat/voiceSynthesis";
import { webDigestRequests } from "../../cache/workers/aiChat/webDigest";
import { aiChatWorkerQuiescing } from "../../cache/workers/aiChat/worker";
import { agentDeploymentConfigSnapshot } from "../../config/agent";
import { adoptMoodConfig } from "../../config/mood";
import { adoptStickerConfig, stickerPacksForRecovery } from "../../config/stickers";
import type { AiConfigReloadMessage } from "../../types/aiChat/protocol";

/**
 * 中止指定在途后台作业表中的所有取消控制器（用于能力配置被撤销时立即收口在途请求）。
 *
 * @param requests 在途请求的 `requestId -> AbortController` 映射表
 * @param message 写入 `AbortError` 的中止原因说明
 */
function abortInFlightJobs(requests: Map<number, AbortController>, message: string): void {
  if (requests.size === 0) return;
  const reason: DOMException = new DOMException(message, "AbortError");
  for (const controller of requests.values()) {
    controller.abort(reason);
  }
}

/**
 * 应用主线程热重载投递的部署配置：
 * - 按变更领域替换本线程配置快照（`null` 表示该领域配置被移除，`undefined` 表示未变更）；
 * - 撤销 `agent` 时重置门面/客户端/配额 lane 并中止在途语音合成与联网摘要任务；仅移除 `agent.tts` 时中止在途语音合成任务；
 * - 撤销任一 AI 闲聊前提时中止在途群聊回复任务、清空排队触发并停止贴纸目录后台对账；
 * - AI 闲聊前提完整且非停机排空期间启动白名单贴纸目录对账。跨线程保留与清理约束见 docs/cn/04-invariants.md。
 *
 * @param msg 主线程下发的配置热重载消息载荷
 */
export function applyAiChatConfigReload(msg: AiConfigReloadMessage): void {
  const hadAgent: boolean = agentDeploymentConfigSnapshot() !== null;
  const hadMood: boolean = defaultMoodConfigCache.current !== null;

  if (msg.agent !== undefined) {
    reloadAgentDeploymentConfig(msg.agent);
    if (msg.agent === null) {
      abortInFlightJobs(voiceSynthesisRequests, "AI voice synthesis configuration was removed.");
      abortInFlightJobs(webDigestRequests, "AI agent configuration was removed.");
    } else if (msg.agent.tts === undefined) {
      abortInFlightJobs(voiceSynthesisRequests, "AI voice synthesis configuration was removed.");
    }
  }
  if (msg.mood !== undefined) {
    adoptMoodConfig(msg.mood);
    if (msg.mood === null) currentMoodState.current = null;
    else refreshMood();
  }
  if (msg.stickers !== undefined) {
    adoptStickerConfig(msg.stickers);
    invalidateStickerMenu();
    const packs: readonly string[] = msg.stickers?.packs ?? [];
    pruneStickerSets(packs);
    pruneStickerCatalogs(packs);
  }

  const activeStickerPacks: readonly string[] | null = stickerPacksForRecovery();
  if (
    agentDeploymentConfigSnapshot() === null ||
    defaultMoodConfigCache.current === null ||
    activeStickerPacks === null
  ) {
    if (msg.agent === null || msg.mood === null || msg.stickers === null) {
      abortActiveAiChatReplies();
    }
    return;
  }
  if (!aiChatWorkerQuiescing.current && (msg.stickers !== undefined || !hadAgent || !hadMood)) {
    ensureStickerCatalogs(activeStickerPacks);
  }
}
