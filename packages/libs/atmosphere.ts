/** Worker 线程共用的通知风格文案表解析纯函数（AI 闲聊与 Anti-Raid Worker 各自传入本线程状态槽位）。 */

import { ATMOSPHERE_TEXTS } from "../consts/atmosphere";
import { BOT_ATMOSPHERES, DEFAULT_BOT_ATMOSPHERE } from "../consts/bot";
import type { Atmosphere, AtmosphereTexts } from "../types/atmosphere";

/** 保存当前线程通知风格枚举的只读槽位视图。 */
export interface WorkerAtmosphereHolder {
  /** 已注入的进程通知风格；尚未注入时为 `null`。 */
  readonly current: Atmosphere | null;
}

/**
 * 按指定 Worker 线程的通知风格状态槽位选择固定文案表；未注入（`null`）时回退至默认通知风格。
 * @param state 当前 Worker 线程的通知风格单槽 holder。
 * @returns 当前风格对应的氛围文案表。
 */
export function resolveWorkerAtmosphere(state: WorkerAtmosphereHolder): AtmosphereTexts {
  return ATMOSPHERE_TEXTS[state.current ?? BOT_ATMOSPHERES[DEFAULT_BOT_ATMOSPHERE]];
}
