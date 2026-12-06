/**
 * Google GenAI SDK 客户端构造辅助：统一环境变量隔离与可选重试配置，供 aiChat 与 antiRaid 双 Worker 复用。
 */

import { GoogleGenAI } from "@google/genai";
import { GEMINI_API_BASE_URL, GEMINI_API_VERSION } from "../../consts/aiChat/gemini";

/** `createGeminiClient` 的 SDK 构造参数。 */
export interface GeminiClientOptions {
  /** Gemini API 密钥。 */
  readonly apiKey: string;
  /** 可选自定义端点根地址；缺省时回退至 `GEMINI_API_BASE_URL`。 */
  readonly baseUrl?: string;
  /** 可选 API 版本；缺省时回退至 `GEMINI_API_VERSION`。 */
  readonly apiVersion?: string;
  /** 单次请求超时时间（毫秒）。 */
  readonly timeoutMs: number;
  /** SDK 自动重试总尝试次数（含首次）；缺省时不设置 `httpOptions.retryOptions`。 */
  readonly attempts?: number;
}

/**
 * 构造隔离环境变量的 Google GenAI SDK 客户端实例。
 * @param options API 密钥、可选端点/版本覆盖、超时与可选重试总次数。
 * @returns 配置完成的 `GoogleGenAI` 客户端。
 */
export function createGeminiClient({
  apiKey,
  baseUrl,
  apiVersion = GEMINI_API_VERSION,
  timeoutMs,
  attempts,
}: GeminiClientOptions): GoogleGenAI {
  // 显式置 enterprise: false 并给出默认 baseUrl 与 apiVersion，使 SDK 不回退读取
  // GOOGLE_GENAI_USE_ENTERPRISE / GOOGLE_GENAI_USE_VERTEXAI、GOOGLE_GEMINI_BASE_URL 与 GOOGLE_GENAI_API_VERSION 环境变量。
  return new GoogleGenAI({
    apiKey,
    enterprise: false,
    httpOptions: {
      baseUrl: baseUrl ?? GEMINI_API_BASE_URL,
      apiVersion,
      timeout: timeoutMs,
      ...(attempts === undefined ? {} : { retryOptions: { attempts } }),
    },
  });
}
