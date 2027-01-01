/**
 * Mini App `server/serve.ts` 启停故障回滚/500 兜底/幂等性与 `view/messages.ts` 热发言读取全分支测试。
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { BotMiniAppConfig } from "../../packages/types/config";
import type { AiMemorySnapshot } from "../../packages/types/aiChat/memory";
import {
  installMiniAppTestDiskIOMock,
  resetMiniAppTestDiskIOState,
} from "../helpers/miniAppInitData";

installMiniAppTestDiskIOMock();

const { latestAiMemories } = await import("../../packages/cache/main/aiChat");
const { resetChatStateCache } = await import("../../packages/cache/main/chatState");
const {
  miniAppActiveConfigHolder,
  miniAppActiveUrlPartsHolder,
  miniAppParsedChatMessagesCache,
  miniAppServerHolder,
} = await import("../../packages/cache/main/miniApp");
const { getOrCreateChatState } = await import("../../packages/infra/chatStateStorage");
const { logger } = await import("../../packages/infra/logger");
const {
  startMiniAppServer,
  stopMiniAppServer,
} = await import("../../packages/mini-app-api-server");
const routePathModule = await import(
  "../../packages/mini-app-api-server/libs/routePath"
);
const { readManagedChatMessages } = await import(
  "../../packages/mini-app-api-server/view/messages"
);

/** 测试用临时回环配置。 */
function buildTestConfig(port: number): Readonly<BotMiniAppConfig> {
  return {
    url: "https://miniapp.example.test",
    host: "127.0.0.1",
    port,
    password: "test-mini-app-password",
  };
}

afterEach(async (): Promise<void> => {
  await stopMiniAppServer();
  latestAiMemories.clear();
  miniAppParsedChatMessagesCache.clear();
  resetChatStateCache();
  resetMiniAppTestDiskIOState();
});

describe("Mini App server/serve.ts 启停幂等、EADDRINUSE 回滚与 500 兜底", () => {
  test("重复调用 startMiniAppServer 返回同一实例；端口占用时回滚 activeConfig/urlParts 状态", async () => {
    const first = startMiniAppServer(buildTestConfig(0));
    expect(first).not.toBeNull();
    const second = startMiniAppServer(buildTestConfig(0));
    expect(second).toBe(first);
    await stopMiniAppServer();

    const occupier = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(): Response {
        return new Response("busy");
      },
    });
    try {
      const occupiedPort: number = occupier.port ?? 0;
      expect(occupiedPort).toBeGreaterThan(0);
      expect(() => startMiniAppServer(buildTestConfig(occupiedPort))).toThrow();
      expect(miniAppServerHolder.current).toBeNull();
      expect(miniAppActiveConfigHolder.current).toBeNull();
      expect(miniAppActiveUrlPartsHolder.current).toBeNull();
    } finally {
      await occupier.stop(true);
    }
  });

  test("请求处理未捕获异常走 Bun.serve error() 500 兜底并记录 logger.error；启动期密钥生成失败记录错误日志", async () => {
    const keygenLogged: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const loggerErrorSpy = spyOn(logger, "error").mockImplementation(
      (message?: unknown): void => {
        if (message === "Failed to generate Mini App Ed25519 signing key pair:") {
          keygenLogged.resolve();
        }
      }
    );
    const generateKeySpy = spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(
      new Error("ed25519 startup keygen boom")
    );
    try {
      const server = startMiniAppServer(buildTestConfig(0));
      expect(server).not.toBeNull();
      await keygenLogged.promise;
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        "Failed to generate Mini App Ed25519 signing key pair:",
        expect.any(Error)
      );

      loggerErrorSpy.mockClear();
      const routePathSpy = spyOn(
        routePathModule,
        "normalizeRoutePathname"
      ).mockImplementationOnce((): never => {
        throw new Error("simulated unhandled route boom");
      });
      try {
        const res: Response = await fetch(
          `http://127.0.0.1:${server!.port}/unknown-trigger-error`
        );
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: "Internal server error" });
        expect(loggerErrorSpy).toHaveBeenCalledWith(
          "Mini App HTTP server failed to handle request:",
          expect.any(Error)
        );
      } finally {
        routePathSpy.mockRestore();
      }
    } finally {
      generateKeySpy.mockRestore();
      loggerErrorSpy.mockRestore();
    }
  });
});

describe("Mini App view/messages.ts 热发言读取与解析缓存分支", () => {
  const chatId: number = -1_009_600_001;

  test("覆盖未启用 /init 清缓存、空记忆快照、replyTo 预览/无名回退、缓存命中复用与损坏快照清理", () => {
    // 1. 未启用 /init：清理已有解析缓存并返回 null。
    miniAppParsedChatMessagesCache.set(chatId, { raw: "stale", buffer: [] });
    expect(readManagedChatMessages({ chatId })).toBeNull();
    expect(miniAppParsedChatMessagesCache.has(chatId)).toBeFalse();

    // 2. 已启用 /init 但 latestAiMemories 无记录：清理缓存并返回空页。
    const state = getOrCreateChatState(chatId);
    state.isInitEnabled = true;
    miniAppParsedChatMessagesCache.set(chatId, { raw: "stale", buffer: [] });
    const emptyPage = readManagedChatMessages({ chatId });
    expect(emptyPage).toMatchObject({
      chatId,
      total: 0,
      page: 1,
      totalPages: 1,
      items: [],
    });
    expect(miniAppParsedChatMessagesCache.has(chatId)).toBeFalse();

    // 3. 含 replyTo（quote 优先于 text、空白姓名回退 ID <id>），第二次同快照读取命中缓存。
    const snapshot: AiMemorySnapshot = {
      version: 1,
      summaries: [],
      pendingSummary: null,
      savedAt: 1_788_000_002_000,
      buffer: [
        {
          id: 90_001,
          firstName: "",
          lastName: " ",
          username: "anon_user",
          forwardedFrom: undefined,
          pendingImage: undefined,
          text: "hello with quote reply",
          at: "2026/10/25 00:00:01",
          messageId: 101,
          replyTo: {
            id: 90_002,
            firstName: "",
            lastName: "",
            username: undefined,
            forwardedFrom: undefined,
            text: "original reply body",
            quote: "quoted slice",
            messageId: 99,
          },
        },
        {
          id: 90_003,
          firstName: "Alice",
          lastName: "L",
          username: undefined,
          forwardedFrom: undefined,
          pendingImage: undefined,
          text: "reply without quote",
          at: "2026/10/25 00:00:02",
          messageId: 102,
          replyTo: {
            id: 90_004,
            firstName: "Bob",
            lastName: "",
            username: undefined,
            forwardedFrom: undefined,
            text: "plain reply text",
            quote: undefined,
            messageId: 100,
          },
        },
      ],
    };
    const rawSnapshot: string = JSON.stringify(snapshot);
    latestAiMemories.set(chatId, rawSnapshot);

    const firstRead = readManagedChatMessages({ chatId, page: 1, pageSize: 10 });
    expect(firstRead?.total).toBe(2);
    expect(firstRead?.items[0]).toMatchObject({
      userId: 90_003,
      name: "Alice L",
      replyToName: "Bob",
      replyToPreview: "plain reply text",
    });
    expect(firstRead?.items[1]).toMatchObject({
      userId: 90_001,
      name: "ID 90001",
      replyToName: "ID 90002",
      replyToPreview: "quoted slice",
    });
    const cachedRef = miniAppParsedChatMessagesCache.get(chatId)?.buffer;
    expect(cachedRef).toBeDefined();

    // 二次读取命中缓存（直接复用同一解析缓冲引用）。
    const secondRead = readManagedChatMessages({ chatId, page: 1, pageSize: 10 });
    expect(secondRead?.items).toEqual(firstRead?.items);
    expect(miniAppParsedChatMessagesCache.get(chatId)?.buffer).toBe(cachedRef);

    // 4. 损坏快照：捕获解析异常、清理缓存并返回空页。
    latestAiMemories.set(chatId, "{not-valid-json");
    const corruptRead = readManagedChatMessages({ chatId });
    expect(corruptRead).toMatchObject({
      chatId,
      total: 0,
      page: 1,
      totalPages: 1,
      items: [],
    });
    expect(miniAppParsedChatMessagesCache.has(chatId)).toBeFalse();
  });
});
