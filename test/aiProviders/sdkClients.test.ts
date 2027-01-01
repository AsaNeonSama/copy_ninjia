/**
 * `packages/aiProviders/gemini/sdkClient.ts` 与 `packages/aiProviders/openai/sdkClient.ts`
 * 单元测试：验证默认端点/版本/日志级别、自定义覆盖项以及进程环境变量隔离行为。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createGeminiClient } from "../../packages/aiProviders/gemini/sdkClient";
import { createOpenAiClient } from "../../packages/aiProviders/openai/sdkClient";
import { GEMINI_API_BASE_URL, GEMINI_API_VERSION } from "../../packages/consts/aiChat/gemini";
import { OPENAI_API_BASE_URL, OPENAI_SDK_LOG_LEVEL } from "../../packages/consts/aiChat/openai";

const SAVED_ENV_KEYS: readonly string[] = [
  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_GENAI_API_VERSION",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_GENAI_USE_ENTERPRISE",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  "OPENAI_WEBHOOK_SECRET",
  "OPENAI_LOG",
];

const savedEnv: Record<string, string | undefined> = {};
for (const key of SAVED_ENV_KEYS) savedEnv[key] = process.env[key];

afterEach((): void => {
  for (const key of SAVED_ENV_KEYS) {
    const value: string | undefined = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("aiProviders/gemini/sdkClient", () => {
  test("默认回退官方端点与版本并隔离环境变量，且仅在传入 attempts 时挂载 retryOptions", () => {
    process.env.GOOGLE_GEMINI_BASE_URL = "https://env-ignored.example";
    process.env.GOOGLE_GENAI_API_VERSION = "v99";
    process.env.GOOGLE_GENAI_USE_VERTEXAI = "true";
    process.env.GOOGLE_GENAI_USE_ENTERPRISE = "true";

    const defaultClient = createGeminiClient({
      apiKey: "test-gemini-key",
      timeoutMs: 12_345,
    }) as unknown as {
      vertexai?: boolean;
      apiClient?: {
        clientOptions?: {
          apiKey?: string;
          vertexai?: boolean;
          httpOptions?: {
            baseUrl?: string;
            apiVersion?: string;
            timeout?: number;
            retryOptions?: { attempts?: number };
          };
        };
      };
    };

    expect(defaultClient.vertexai).toBeFalse();
    expect(defaultClient.apiClient?.clientOptions?.apiKey).toBe("test-gemini-key");
    expect(defaultClient.apiClient?.clientOptions?.vertexai).toBeFalse();
    expect(defaultClient.apiClient?.clientOptions?.httpOptions?.baseUrl).toBe(GEMINI_API_BASE_URL);
    expect(defaultClient.apiClient?.clientOptions?.httpOptions?.apiVersion).toBe(GEMINI_API_VERSION);
    expect(defaultClient.apiClient?.clientOptions?.httpOptions?.timeout).toBe(12_345);
    expect(defaultClient.apiClient?.clientOptions?.httpOptions?.retryOptions).toBeUndefined();

    const customClient = createGeminiClient({
      apiKey: "custom-gemini-key",
      baseUrl: "https://proxy.example/gemini",
      apiVersion: "v1alpha",
      timeoutMs: 30_000,
      attempts: 4,
    }) as unknown as {
      apiClient?: {
        clientOptions?: {
          httpOptions?: {
            baseUrl?: string;
            apiVersion?: string;
            timeout?: number;
            retryOptions?: { attempts?: number };
          };
        };
      };
    };

    expect(customClient.apiClient?.clientOptions?.httpOptions?.baseUrl).toBe("https://proxy.example/gemini");
    expect(customClient.apiClient?.clientOptions?.httpOptions?.apiVersion).toBe("v1alpha");
    expect(customClient.apiClient?.clientOptions?.httpOptions?.timeout).toBe(30_000);
    expect(customClient.apiClient?.clientOptions?.httpOptions?.retryOptions).toEqual({ attempts: 4 });
  });
});

describe("aiProviders/openai/sdkClient", () => {
  test("显式隔离 OpenAI 环境变量并应用默认或自定义端点、超时与重试次数", () => {
    process.env.OPENAI_BASE_URL = "https://env-ignored.example/v1";
    process.env.OPENAI_ORG_ID = "org-from-env";
    process.env.OPENAI_PROJECT_ID = "proj-from-env";
    process.env.OPENAI_WEBHOOK_SECRET = "whsec-from-env";
    process.env.OPENAI_LOG = "debug";

    const defaultClient = createOpenAiClient({
      apiKey: "test-openai-key",
      timeoutMs: 15_000,
      maxRetries: 2,
    }) as unknown as {
      apiKey: string;
      baseURL: string;
      organization: string | null;
      project: string | null;
      webhookSecret: string | null;
      logLevel: string;
      timeout: number;
      maxRetries: number;
    };

    expect(defaultClient.apiKey).toBe("test-openai-key");
    expect(defaultClient.baseURL).toBe(OPENAI_API_BASE_URL);
    expect(defaultClient.organization).toBeNull();
    expect(defaultClient.project).toBeNull();
    expect(defaultClient.webhookSecret).toBeNull();
    expect(defaultClient.logLevel).toBe(OPENAI_SDK_LOG_LEVEL);
    expect(defaultClient.timeout).toBe(15_000);
    expect(defaultClient.maxRetries).toBe(2);

    const customClient = createOpenAiClient({
      apiKey: "custom-openai-key",
      baseUrl: "https://compat.example/v1",
      timeoutMs: 5_000,
      maxRetries: 0,
    });
    expect(customClient.baseURL).toBe("https://compat.example/v1");
    expect(customClient.timeout).toBe(5_000);
    expect(customClient.maxRetries).toBe(0);
  });
});
