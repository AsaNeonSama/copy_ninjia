/** owner: workers/aiChat。AI 闲聊 OpenAI 客户端与工具声明转换缓存。 */

import type OpenAI from "openai";
import type { AiToolDefinition } from "../../../types/aiChat/provider";
import type { AgentCapability } from "../../../types/config";

/**
 * 按能力索引的 OpenAI 客户端实例缓存。
 * 填充：workers/aiChat/openai/client.ts 在各能力首次请求时创建写入。
 * 清理：配置重载时由 workers/aiChat/provider.ts 的 reloadAgentDeploymentConfig 置空，进程退出或 isolate 销毁时释放。
 * 重建：Worker 崩溃重启后从 null 按需重建。
 * 容量：单实例 holder，内层至多为 AgentCapability 枚举项数，不设淘汰。
 */
export const openAiClientCache: { current: Map<AgentCapability, OpenAI> | null } = { current: null };

/**
 * 按只读 `AiToolDefinition` 对象引用缓存的 OpenAI Responses 函数工具对象。
 * 填充：`workers/aiChat/openai/replySession.ts` 的 `toFunctionTool` 在首次转换某个 `AiToolDefinition` 实例时写入。
 * 清理与容量：`WeakMap` 键为只读工具声明对象引用，工具声明不再被引用时随 GC 自动释放，不造成无界增长；Worker 重启后从空表开始按需重建。
 */
export const openAiFunctionToolCache: WeakMap<AiToolDefinition, OpenAI.Responses.Tool> = new WeakMap();

/**
 * 按只读 `AiToolDefinition` 对象引用缓存的 OpenAI 函数工具序列化 JSON 片段（供 `prompt_cache_key` 前缀指纹复用）。
 * 填充：`workers/aiChat/openai/replySession.ts` 的 `serializeToolsForFingerprint` 在首次序列化某个 `AiToolDefinition` 实例时写入。
 * 清理与容量：`WeakMap` 键为只读工具声明对象引用，工具声明不再被引用时随 GC 自动释放，不造成无界增长；Worker 重启后从空表开始按需重建。
 */
export const openAiToolJsonCache: WeakMap<AiToolDefinition, string> = new WeakMap();
