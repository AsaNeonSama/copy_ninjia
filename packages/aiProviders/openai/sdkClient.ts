/**
 * OpenAI SDK 客户端构造辅助：统一环境变量隔离与默认日志级别，供 aiChat 与 antiRaid 双 Worker 复用。
 */

import OpenAI from "openai";
import { OPENAI_API_BASE_URL, OPENAI_SDK_LOG_LEVEL } from "../../consts/aiChat/openai";

/** `createOpenAiClient` 的 SDK 构造参数。 */
export interface OpenAiClientOptions {
  /** OpenAI 兼容端点 API 密钥。 */
  readonly apiKey: string;
  /** 可选自定义端点地址；缺省时回退至 `OPENAI_API_BASE_URL`。 */
  readonly baseUrl?: string;
  /** 单次请求超时时间（毫秒）。 */
  readonly timeoutMs: number;
  /** SDK 自动重试次数（不含首次请求）。 */
  readonly maxRetries: number;
}

/**
 * 构造隔离环境变量的 OpenAI SDK 客户端实例。
 * @param options API 密钥、可选自定义端点、超时与重试次数。
 * @returns 配置完成的 `OpenAI` 客户端。
 */
export function createOpenAiClient({
  apiKey,
  baseUrl,
  timeoutMs,
  maxRetries,
}: OpenAiClientOptions): OpenAI {
  // 显式给出官方默认 baseURL 与日志级别，并将 adminAPIKey/organization/project/webhookSecret 置 null，使 SDK 不回退读取
  // OPENAI_BASE_URL / OPENAI_LOG / OPENAI_ADMIN_KEY / OPENAI_ORG_ID / OPENAI_PROJECT_ID / OPENAI_WEBHOOK_SECRET 环境变量；
  // 构造参数关不掉的 OPENAI_CUSTOM_HEADERS 由 consts/paths.ts 在加载时拒绝。
  return new OpenAI({
    apiKey,
    adminAPIKey: null,
    baseURL: baseUrl ?? OPENAI_API_BASE_URL,
    organization: null,
    project: null,
    webhookSecret: null,
    logLevel: OPENAI_SDK_LOG_LEVEL,
    timeout: timeoutMs,
    maxRetries,
  });
}
