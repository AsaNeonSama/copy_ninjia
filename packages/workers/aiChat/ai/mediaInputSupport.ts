/**
 * 媒体输入能力支持度归约的效果解释器、探测单飞槽维护与状态写回边界（AI Chat Worker 侧）。
 * 纯状态转移逻辑在 `packages/states/mediaInputSupport.ts`，模态状态与单飞槽容器在
 * `packages/cache/workers/aiChat/mediaInputSupport.ts`。
 */

import {
  mediaInputProbeCache,
  mediaInputSupportCache,
} from "../../../cache/workers/aiChat/mediaInputSupport";
import type { MediaInputProbeState } from "../../../cache/workers/aiChat/mediaInputSupport";
import { INITIAL_MEDIA_INPUT_STATE } from "../../../consts/aiChat/media";
import { logger } from "../../../infra/logger";
import type { SharedResult } from "../../../libs/sharedResult";
import { reduceMediaInputResult } from "../../../states/mediaInputSupport";
import type {
  AiTextResult,
  MediaInputCapability,
} from "../../../types/aiChat/provider";
import type {
  MediaInputEffect,
  MediaInputModalityState,
  MediaInputSupportState,
  MediaInputTransition,
} from "../../../types/states/mediaInputSupport";

/**
 * 获取当前 Worker 的视觉与语音输入支持度状态容器（未初始化时懒创建）。
 *
 * @returns 媒体输入支持度状态容器
 */
function supportState(): MediaInputSupportState {
  return mediaInputSupportCache.current ??= {
    vision: INITIAL_MEDIA_INPUT_STATE,
    voice: INITIAL_MEDIA_INPUT_STATE,
  };
}

/**
 * 替换指定模态的输入支持度状态快照。
 *
 * @param capability 媒体输入模态（`vision` 或 `voice`）
 * @param next 演进后的模态状态快照
 */
function replaceModalityState(
  capability: MediaInputCapability,
  next: MediaInputModalityState
): void {
  const state: MediaInputSupportState = supportState();
  mediaInputSupportCache.current = capability === "vision"
    ? { vision: next, voice: state.voice }
    : { vision: state.vision, voice: next };
}

/**
 * 读取指定模态当前正在进行的首次探测任务。
 *
 * @param capability 媒体输入模态（`vision` 或 `voice`）
 * @returns 在途首次探测共享结果；无在途探测时返回 `null`
 */
export function getMediaInputProbe(capability: MediaInputCapability): SharedResult<AiTextResult> | null {
  const state: MediaInputProbeState = mediaInputProbeCache.current ??= {
    vision: null,
    voice: null,
  };
  return state[capability];
}

/**
 * 同步登记指定模态的首次探测任务。
 *
 * @param capability 媒体输入模态（`vision` 或 `voice`）
 * @param pending 在途首次探测共享任务
 */
export function setMediaInputProbe(
  capability: MediaInputCapability,
  pending: SharedResult<AiTextResult>
): void {
  const state: MediaInputProbeState = mediaInputProbeCache.current ??= {
    vision: null,
    voice: null,
  };
  state[capability] = pending;
}

/**
 * 按任务引用身份清除已结算的首次探测登记。
 *
 * @param capability 媒体输入模态（`vision` 或 `voice`）
 * @param pending 已结算的首次探测共享任务
 */
export function clearMediaInputProbe(
  capability: MediaInputCapability,
  pending: SharedResult<AiTextResult>
): void {
  const state: MediaInputProbeState | null = mediaInputProbeCache.current;
  if (state?.[capability] === pending) state[capability] = null;
}

/** 递增 media 配置代次，将视觉与语音支持度重置为 unknown 并清空在途首次探测登记。 */
export function resetMediaInputSupport(): void {
  const configGeneration: number = supportState().vision.configGeneration + 1;
  mediaInputSupportCache.current = {
    vision: { support: "unknown", transientFailures: 0, nextProbeAt: 0, configGeneration },
    voice: { support: "unknown", transientFailures: 0, nextProbeAt: 0, configGeneration },
  };
  mediaInputProbeCache.current = null;
}

/**
 * 读取指定模态的当前输入支持度状态快照。
 *
 * @param capability 媒体输入模态（`vision` 或 `voice`）
 * @returns 指定模态的当前输入支持度状态快照
 */
export function getMediaInputState(capability: MediaInputCapability): MediaInputModalityState {
  return supportState()[capability];
}

/**
 * 执行媒体输入状态转移产出的日志副作用。
 *
 * @param effect 状态转移产出的副作用描述
 */
function applyMediaInputEffect(effect: MediaInputEffect): void {
  switch (effect.kind) {
    case "logMisconfiguredMediaEndpoint":
      logger.error(
        "AI media input is disabled for this worker because the configured media endpoint returned HTTP 404/405; check model and base_url under $.agent.media.",
        {
          capability: effect.capability,
          configPath: "$.agent.media",
        }
      );
      break;
  }
}

/** 单次媒体输入请求的结果归因参数。 */
export interface RecordMediaInputResultOptions {
  /** 媒体输入模态（`vision` 或 `voice`）。 */
  readonly capability: MediaInputCapability;
  /** 本次模型调用的业务结果。 */
  readonly result: AiTextResult;
  /** 发起本次调用时读取到的模态支持度状态快照（用于配置代次校验）。 */
  readonly attemptState: MediaInputModalityState;
  /** 当前毫秒时间戳；缺省时读取墙钟 `Date.now()`。 */
  readonly now?: number;
}

/**
 * 将单次媒体输入请求的结果归因到模态支持度状态机，执行日志副作用并在状态变化时写回缓存。
 *
 * @param options 媒体输入结果归因参数
 */
export function recordMediaInputResult({
  capability,
  result,
  attemptState,
  now = Date.now(),
}: RecordMediaInputResultOptions): void {
  const current: MediaInputModalityState = getMediaInputState(capability);
  const transition: MediaInputTransition = reduceMediaInputResult(current, {
    capability,
    result,
    attemptState,
    now,
  });
  for (const effect of transition.effects) applyMediaInputEffect(effect);
  if (transition.next !== current) replaceModalityState(capability, transition.next);
}
