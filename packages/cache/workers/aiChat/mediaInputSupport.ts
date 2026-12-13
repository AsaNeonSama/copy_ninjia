/** owner: workers/aiChat。media 能力视觉与语音输入支持度状态及首次探测单飞槽容器（packages/workers/aiChat/ai/mediaInputSupport.ts）。 */

import type { SharedResult } from "../../../libs/sharedResult";
import type { AiTextResult } from "../../../types/aiChat/provider";
import type { MediaInputSupportState } from "../../../types/states/mediaInputSupport";

/** 视觉与语音模态各自的首次探测在途任务容器。 */
export interface MediaInputProbeState {
  /** 视觉模态当前在途的首次探测共享任务。 */
  vision: SharedResult<AiTextResult> | null;
  /** 语音模态当前在途的首次探测共享任务。 */
  voice: SharedResult<AiTextResult> | null;
}

/**
 * 当前 Worker 的视觉与语音模态输入支持度状态单例：
 * - 填充与更新：由 `workers/aiChat/ai/mediaInputSupport.ts` 在首次读取时按 `INITIAL_MEDIA_INPUT_STATE` 初始化，
 *   并由 `recordMediaInputResult` 归因写回；
 * - 清理与重建：`agent.json` 热重载替换 `media` 能力时由 `resetMediaInputSupport` 推进配置代次并重置为未探测；
 *   固定两个模态字段，不淘汰，Worker 重建后从 `null` 开始。
 */
export const mediaInputSupportCache: { current: MediaInputSupportState | null } = { current: null };

/**
 * 当前 Worker 视觉与语音模态的在途首次探测单飞槽单例：
 * - 由 `workers/aiChat/ai/mediaInputSupport.ts` 的 `setMediaInputProbe` 登记、探测结束由 `clearMediaInputProbe`
 *   按任务身份清除、`resetMediaInputSupport` 时置为 `null`；
 * - 每种模态至多一个在途探测，不淘汰，Worker 重建后从 `null` 开始。
 */
export const mediaInputProbeCache: { current: MediaInputProbeState | null } = { current: null };
