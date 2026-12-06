/**
 * Mini App 前端 store 交互竞态与清理守卫测试：
 * 1. 受管群目标/问答删除在 `requestConfirm` 前快照 `originChatId`，防止确认期切群后误删；
 * 2. 受管群目标变更在途切群或关闭详情不重置 `mutatingTargets`，滞后回执/失败不覆盖新群 `mutatingTargets`；
 * 3. `removeWhitelist` / `removeBlocklist` 跨子标签切换时按当前激活子标签缓存决定 `silentRefresh`；
 * 4. `identities.clearSearch` 在存在已生效搜索词时将黑白名单页码重置到第 1 页。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createChatsStore } from "../../packages/mini-app-frontend/store/chats";
import { createIdentitiesStore } from "../../packages/mini-app-frontend/store/identities";
import {
  seedTestMiniAppSession,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import {
  flushUntil,
  resolveWithFakeTimers,
} from "./helpers/fakeTimerFlush";

type RouteHandler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

const routes: Map<string, RouteHandler> = new Map<string, RouteHandler>();
const originalFetch: typeof fetch = globalThis.fetch;

/** 登记 `方法 路径` 的 JSON 响应夹具。 */
function route(key: string, handler: RouteHandler): void {
  routes.set(key, handler);
}

/** 构造 JSON 响应。 */
function json(payload: unknown, status: number = 200): Response {
  return Response.json(payload, { status });
}

beforeEach((): void => {
  routes.clear();
  seedTestMiniAppSession("0".repeat(64), Date.now() + 600_000);
  globalThis.fetch = wrapEncryptedTestFetch((url: URL, init?: RequestInit): Response | Promise<Response> => {
    const key: string = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
    const handler: RouteHandler | undefined = routes.get(key);
    if (handler === undefined) return json({ error: `no route ${key}` }, 404);
    return handler(url, init);
  });
  resetMiniAppStoreForTest();
  useMiniAppStore.getState().setLanguage("zh");
});

afterEach((): void => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  resetMiniAppStoreForTest();
  clearMiniAppSessionToken();
});

describe("页面 store 交互竞态与搜索重置守卫", () => {
  test("受管群目标删除在确认前快照 originChatId，确认期间切群后取消删除", async () => {
    const store = createChatsStore();
    const postCalls: string[] = [];
    route("GET /api/chats/detail", (url: URL): Response =>
      json({ detail: { chatId: Number(url.searchParams.get("chatId")), title: "Chat" } })
    );
    route("POST /api/chats/targets", (_url: URL, init?: RequestInit): Response => {
      postCalls.push(String(init?.body ?? ""));
      return json({ ok: true, message: "OK", targets: null, detail: null });
    });

    store.setState({ selectedChatId: -100, mutatingTargets: false });
    const removingDelete: Promise<void> = store.getState().removeDeleteTarget(7001);
    store.getState().selectChat(-200);
    useMiniAppStore.getState().resolveConfirm(true);
    await removingDelete;
    expect(postCalls).toEqual([]);

    const removingTranslate: Promise<void> = store.getState().removeTranslateTarget(7002);
    store.getState().selectChat(-300);
    useMiniAppStore.getState().resolveConfirm(true);
    await removingTranslate;
    expect(postCalls).toEqual([]);

    const removingQa: Promise<void> = store.getState().removeQaPair("hello");
    store.getState().selectChat(-400);
    useMiniAppStore.getState().resolveConfirm(true);
    await removingQa;
    expect(postCalls).toEqual([]);
  });

  test("受管群目标变更在途切群或关闭详情不重置 mutatingTargets，滞后回执与失败均不覆盖新群 mutatingTargets", async () => {
    jest.useFakeTimers();
    const store = createChatsStore();
    const targetPosts: number[] = [];
    route("GET /api/chats", (): Response => json({ items: [] }));
    route("GET /api/chats/detail", (url: URL): Response =>
      json({ detail: { chatId: Number(url.searchParams.get("chatId")), title: `Chat-${url.searchParams.get("chatId")}` } })
    );

    const chatAEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const chatAGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    route("POST /api/chats/targets", async (_url: URL, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { readonly chatId: number };
      targetPosts.push(body.chatId);
      if (body.chatId === -100) {
        chatAEntered.resolve();
        await chatAGate.promise;
        return json({ ok: true, message: "QA_ADDED", targets: null, detail: { chatId: -100, title: "Chat-A-done" } });
      }
      return json({ ok: true, message: "QA_ADDED", targets: null, detail: { chatId: body.chatId, title: "Chat-B-done" } });
    });

    store.setState({ selectedChatId: -100, qaQuestionInput: "qA", qaAnswerInput: "aA" });
    const mutA: Promise<void> = store.getState().submitQaPair();
    expect(store.getState().mutatingTargets).toBeTrue();
    await chatAEntered.promise;

    // 切群与关闭详情均不得把在途变更的 mutatingTargets 重置为 false。
    store.getState().selectChat(-200);
    expect(store.getState().mutatingTargets).toBeTrue();
    store.getState().setQaQuestionInput("qB");
    store.getState().setQaAnswerInput("aB");
    await store.getState().submitQaPair();
    expect(targetPosts).toEqual([-100]);

    store.getState().closeDetail();
    expect(store.getState().mutatingTargets).toBeTrue();

    chatAGate.resolve();
    await resolveWithFakeTimers(mutA);
    expect(store.getState().mutatingTargets).toBeFalse();

  });

  test("removeWhitelist / removeBlocklist 跨子标签切换时按当前激活子标签缓存决定 silentRefresh，clearSearch 在存在已生效关键字时重置页码", async () => {
    jest.useFakeTimers();
    const store = createIdentitiesStore();

    // 1. 白名单已缓存、黑名单未缓存：移出白名单期间切到黑名单，应走非静默刷新（置 loadingList: true）。
    route("GET /api/identities/whitelist", (): Response =>
      json({ page: 1, items: [{ id: 10, displayName: "Alice" }], whitelistTotal: 1, blocklistTotal: 0 })
    );
    await resolveWithFakeTimers(store.getState().loadCurrentList());
    expect(store.getState().whitelistPage).not.toBeNull();
    expect(store.getState().blocklistPage).toBeNull();

    const removeWhiteGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const blocklistLoadEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const blocklistLoadGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    route("POST /api/identities/whitelist", async (): Promise<Response> => {
      await removeWhiteGate.promise;
      return json({ ok: true, changed: true, message: "removed-10" });
    });
    route("GET /api/identities/blocklist", async (): Promise<Response> => {
      blocklistLoadEntered.resolve();
      await blocklistLoadGate.promise;
      return json({ page: 1, items: [{ id: 20, displayName: "Bob" }], whitelistTotal: 0, blocklistTotal: 1 });
    });

    const removingWhite: Promise<void> = store.getState().removeWhitelist({ id: 10, displayName: "Alice" } as never);
    useMiniAppStore.getState().resolveConfirm(true);
    await flushUntil((): boolean => store.getState().busyAction);
    store.getState().selectSubTab("blocklist");
    removeWhiteGate.resolve();
    await blocklistLoadEntered.promise;
    expect(store.getState().loadingList).toBeTrue();
    blocklistLoadGate.resolve();
    await resolveWithFakeTimers(removingWhite);
    expect(store.getState().loadingList).toBeFalse();
    expect(store.getState().blocklistPage?.items).toHaveLength(1);

    // 2. 黑名单已缓存、白名单未缓存：移出黑名单期间切到白名单，同样应走非静默刷新（置 loadingList: true）。
    store.setState({ whitelistPage: null });
    const removeBlockGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const whiteLoadEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const whiteLoadGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    route("POST /api/identities/blocklist", async (): Promise<Response> => {
      await removeBlockGate.promise;
      return json({ ok: true, changed: true, message: "removed-20" });
    });
    route("GET /api/identities/whitelist", async (): Promise<Response> => {
      whiteLoadEntered.resolve();
      await whiteLoadGate.promise;
      return json({ page: 1, items: [], whitelistTotal: 0, blocklistTotal: 0 });
    });

    const removingBlock: Promise<void> = store.getState().removeBlocklist({ id: 20, displayName: "Bob" } as never);
    useMiniAppStore.getState().resolveConfirm(true);
    await flushUntil((): boolean => store.getState().busyAction);
    store.getState().selectSubTab("whitelist");
    removeBlockGate.resolve();
    await whiteLoadEntered.promise;
    expect(store.getState().loadingList).toBeTrue();
    whiteLoadGate.resolve();
    await resolveWithFakeTimers(removingBlock);
    expect(store.getState().loadingList).toBeFalse();

    // 3. 白名单未缓存、黑名单已缓存：移出白名单期间切到黑名单，应走静默刷新（不置 loadingList: true）。
    store.setState({
      subTab: "whitelist",
      whitelistPage: null,
      blocklistPage: {
        page: 1,
        pageSize: 10,
        total: 1,
        totalPages: 1,
        whitelistTotal: 0,
        blocklistTotal: 1,
        nextAfterId: null,
        items: [{ id: 20, isChannel: false, displayName: "Bob", blockedAt: "2026/01/01 00:00:00" }],
      },
      loadingList: false,
    });
    const removeWhiteSilentGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const blockSilentEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const blockSilentGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    route("POST /api/identities/whitelist", async (): Promise<Response> => {
      await removeWhiteSilentGate.promise;
      return json({ ok: true, changed: true, message: "removed-11" });
    });
    route("GET /api/identities/blocklist", async (): Promise<Response> => {
      blockSilentEntered.resolve();
      await blockSilentGate.promise;
      return json({ page: 1, items: [{ id: 20, displayName: "Bob" }], whitelistTotal: 0, blocklistTotal: 1 });
    });
    const removingWhiteSilent: Promise<void> = store.getState().removeWhitelist({ id: 11, displayName: "Alice2" } as never);
    useMiniAppStore.getState().resolveConfirm(true);
    await flushUntil((): boolean => store.getState().busyAction);
    store.getState().selectSubTab("blocklist");
    removeWhiteSilentGate.resolve();
    await blockSilentEntered.promise;
    expect(store.getState().loadingList).toBeFalse();
    blockSilentGate.resolve();
    await resolveWithFakeTimers(removingWhiteSilent);
    expect(store.getState().loadingList).toBeFalse();

    // 4. clearSearch：存在已生效搜索词时将黑白名单页码均重置为 1；无已生效搜索词时只清草稿不改页码。
    store.getState().setSearchInput("doro");
    store.getState().commitSearchQuery("doro");
    store.getState().setWhitelistPageNumber(3);
    store.getState().setBlocklistPageNumber(4);
    store.getState().clearSearch();
    expect(store.getState().searchInput).toBe("");
    expect(store.getState().debouncedQuery).toBe("");
    expect(store.getState().whitelistPageNumber).toBe(1);
    expect(store.getState().blocklistPageNumber).toBe(1);

    store.getState().setWhitelistPageNumber(5);
    store.getState().setBlocklistPageNumber(6);
    store.getState().setSearchInput("uncommitted-draft");
    store.getState().clearSearch();
    expect(store.getState().searchInput).toBe("");
    expect(store.getState().debouncedQuery).toBe("");
    expect(store.getState().whitelistPageNumber).toBe(5);
    expect(store.getState().blocklistPageNumber).toBe(6);
  });
});
