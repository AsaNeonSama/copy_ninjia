/** AI 闲聊 Worker 侧的机器人语气文案读取入口。 */
import { resolveWorkerAtmosphere } from "../../libs/atmosphere";
import { atmosphereState } from "../../cache/workers/aiChat/identity";
import type { AtmosphereTexts } from "../../types/atmosphere";

/**
 * 按 init 载荷注入的风格（atmosphereState）选择文案；未注入时取默认风格。
 *
 * @returns 当前风格对应的氛围文案表
 */
export function aiChatAtmosphere(): AtmosphereTexts {
  return resolveWorkerAtmosphere(atmosphereState);
}
