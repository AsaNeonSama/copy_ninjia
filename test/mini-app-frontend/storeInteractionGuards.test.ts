/**
 * Mini App 前端 store 交互竞态与清理守卫测试：
 * 1. 受管群目标/问答删除在 `requestConfirm` 前快照 `originChatId`，防止确认期切群后误删；
 * 2. 受管群目标变更在途切群或关闭详情不重置 `mutatingTargets`，滞后回执/失败不覆盖新群 `mutatingTargets`；
 * 3. `removeWhitelist` / `removeBlocklist` 跨子标签切换时按当前激活子标签缓存决定 `silentRefresh`；
 * 4. `identities.clearSearch` 在存在已生效搜索词时将黑白名单页码重置到第 1 页；
 * 5. 图库、名单与受管群变更后重载失败/锁定时不误清 `loadedImages` 且不以成功 Toast 覆盖错误/过期提示；
 * 6. TOTP 启用/删除递增 `requestSeq` 防止滞后 `loadTotpStatus` 回滚 `totpStatus`/`authMode`；
 * 7. 状态看板 `switchMood` 防重入、手动刷新期后台轮询不提前清 `refreshing`、`stopPolling` 作废在途状态/情绪请求；
 * 8. 名单变更前清理 `clampedFollowUpKey` 与 `handlePickerResult` 跨子标签不污染目标外状态。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { MINI_APP_PICKER_POLL_INTERVAL_MS } from "../../packages/mini-app-frontend/consts/miniApp";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createChatsStore } from "../../packages/mini-app-frontend/store/chats";
import { createGalleryStore } from "../../packages/mini-app-frontend/store/gallery";
import { createIdentitiesStore } from "../../packages/mini-app-frontend/store/identities";
import { createStatusStore } from "../../packages/mini-app-frontend/store/status";
import { createTotpStore } from "../../packages/mini-app-frontend/store/totp";
import type { MiniAppTranslations } from "../../packages/mini-app-frontend/types/miniAppI18n";
import {
  seedTestMiniAppSession,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import {
  flushFakeTimersUntil,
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
  Reflect.deleteProperty(globalThis, "Telegram");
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

  test("gallery.deleteImage / uploadFiles 在重载失败或 401 时保留 loadedImages 且不覆盖错误/过期提示", async () => {
    jest.useFakeTimers();
    const zh: Readonly<MiniAppTranslations> = getMiniAppTranslations("zh");

    for (const reloadFailure of ["500", "401"] as const) {
      // 1. deleteImage：删除成功但随后 loadGallery 失败或会话过期。
      seedTestMiniAppSession("1".repeat(64), Date.now() + 600_000);
      useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
      const galleryStore = createGalleryStore();
      galleryStore.setState({
        loadedImages: { "keep.png": true },
        page: 1,
        pageSize: 12,
      });
      route("POST /api/gallery/delete", (): Response => json({ ok: true, deleted: true }));
      route("GET /api/gallery", (): Response =>
        reloadFailure === "401"
          ? json({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401)
          : json({ error: "GALLERY_RELOAD_BOOM" }, 500)
      );

      const deleting: Promise<void> = galleryStore.getState().deleteImage("drop.png");
      useMiniAppStore.getState().resolveConfirm(true);
      await resolveWithFakeTimers(deleting);

      expect(galleryStore.getState().loadedImages).toEqual({ "keep.png": true });
      if (reloadFailure === "401") {
        expect(useMiniAppStore.getState().gateState).toBe("password");
      } else {
        expect(useMiniAppStore.getState().toastText).toBe("GALLERY_RELOAD_BOOM");
      }
      expect(useMiniAppStore.getState().toastText).not.toBe(
        zh.gallery.deletedToast("drop.png")
      );

      // 2. uploadFiles：上传成功但随后 loadGallery 失败或会话过期。
      seedTestMiniAppSession("2".repeat(64), Date.now() + 600_000);
      useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
      const uploadStore = createGalleryStore();
      uploadStore.setState({
        loadedImages: { "existing.png": true },
        page: 1,
        pageSize: 12,
      });
      route("POST /api/gallery/upload", (): Response =>
        json({ ok: true, outcome: "added", message: "GALLERY_IMAGE_ADDED" })
      );
      const uploading: Promise<void> = uploadStore
        .getState()
        .uploadFiles([new File([new Uint8Array([1, 2, 3])], "new.png", { type: "image/png" })]);
      await resolveWithFakeTimers(uploading);

      expect(uploadStore.getState().loadedImages).toEqual({ "existing.png": true });
      if (reloadFailure === "401") {
        expect(useMiniAppStore.getState().gateState).toBe("password");
      } else {
        expect(useMiniAppStore.getState().toastText).toBe("GALLERY_RELOAD_BOOM");
      }
      expect(useMiniAppStore.getState().toastText).not.toBe(
        zh.serverNotice("GALLERY_IMAGE_ADDED")
      );
    }

    // 对照：loadGallery 成功时才清空 loadedImages 并返回 true。
    seedTestMiniAppSession("3".repeat(64), Date.now() + 600_000);
    useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
    const okStore = createGalleryStore();
    okStore.setState({ loadedImages: { "old.png": true } });
    route("GET /api/gallery", (): Response =>
      json({ exists: true, directory: "h_image", page: 1, pageSize: 12, total: 0, totalPages: 1, items: [] })
    );
    const loaded: boolean = await resolveWithFakeTimers(okStore.getState().loadGallery(1, 12));
    expect(loaded).toBeTrue();
    expect(okStore.getState().loadedImages).toEqual({});
  });

  test("identitiesMutations 与 chatMutationActions 在变更后重载失败/401 时不覆盖错误或过期提示", async () => {
    jest.useFakeTimers();

    for (const reloadFailure of ["500", "401"] as const) {
      const failResponse = (): Response =>
        reloadFailure === "401"
          ? json({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401)
          : json({ error: "RELOAD_FAILED_ERR" }, 500);

      // 1. identitiesMutations.addById
      seedTestMiniAppSession("4".repeat(64), Date.now() + 600_000);
      useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
      const idStore = createIdentitiesStore();
      idStore.setState({ subTab: "whitelist", idInput: "12345" });
      route("POST /api/identities/whitelist", (): Response =>
        json({ ok: true, changed: true, message: "MUTATION_SUCCESS_WHITE" })
      );
      route("GET /api/identities/whitelist", failResponse);
      await resolveWithFakeTimers(idStore.getState().addById());
      if (reloadFailure === "401") {
        expect(useMiniAppStore.getState().gateState).toBe("password");
      } else {
        expect(useMiniAppStore.getState().toastText).toBe("RELOAD_FAILED_ERR");
      }
      expect(useMiniAppStore.getState().toastText).not.toBe("MUTATION_SUCCESS_WHITE");

      // 2. identitiesMutations.removeWhitelist
      seedTestMiniAppSession("5".repeat(64), Date.now() + 600_000);
      useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
      const rmWhiteStore = createIdentitiesStore();
      rmWhiteStore.setState({ subTab: "whitelist" });
      const rmWhitePending: Promise<void> = rmWhiteStore
        .getState()
        .removeWhitelist({ id: 10, displayName: "Alice" } as never);
      useMiniAppStore.getState().resolveConfirm(true);
      await resolveWithFakeTimers(rmWhitePending);
      if (reloadFailure === "401") {
        expect(useMiniAppStore.getState().gateState).toBe("password");
      } else {
        expect(useMiniAppStore.getState().toastText).toBe("RELOAD_FAILED_ERR");
      }
      expect(useMiniAppStore.getState().toastText).not.toBe("MUTATION_SUCCESS_WHITE");

      // 3. identitiesMutations.removeBlocklist
      seedTestMiniAppSession("6".repeat(64), Date.now() + 600_000);
      useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
      const rmBlockStore = createIdentitiesStore();
      rmBlockStore.setState({ subTab: "blocklist" });
      route("POST /api/identities/blocklist", (): Response =>
        json({ ok: true, changed: true, message: "MUTATION_SUCCESS_BLOCK" })
      );
      route("GET /api/identities/blocklist", failResponse);
      const rmBlockPending: Promise<void> = rmBlockStore
        .getState()
        .removeBlocklist({ id: 20, displayName: "Bob" } as never);
      useMiniAppStore.getState().resolveConfirm(true);
      await resolveWithFakeTimers(rmBlockPending);
      if (reloadFailure === "401") {
        expect(useMiniAppStore.getState().gateState).toBe("password");
      } else {
        expect(useMiniAppStore.getState().toastText).toBe("RELOAD_FAILED_ERR");
      }
      expect(useMiniAppStore.getState().toastText).not.toBe("MUTATION_SUCCESS_BLOCK");

      // 4. chatMutationActions.toggleFeature（移出列表后重载群列表失败/401）
      seedTestMiniAppSession("7".repeat(64), Date.now() + 600_000);
      useMiniAppStore.setState({ gateState: "unlocked", toastText: "", toastSeq: 0 });
      const chatsStore = createChatsStore();
      chatsStore.setState({
        selectedChatId: -100,
        chatDetail: {
          chatId: -100,
          title: "Group A",
          features: { init: true } as never,
          botPermissions: { canDeleteMessages: true, grantedLabels: [] } as never,
        } as never,
      });
      route("POST /api/chats/feature", (): Response =>
        json({ ok: true, removedFromList: true, detail: null, message: "CHAT_UNINIT_OK" })
      );
      route("GET /api/chats", failResponse);
      const toggling: Promise<void> = chatsStore.getState().toggleFeature("init", false);
      useMiniAppStore.getState().resolveConfirm(true);
      await resolveWithFakeTimers(toggling);
      if (reloadFailure === "401") {
        expect(useMiniAppStore.getState().gateState).toBe("password");
      } else {
        expect(useMiniAppStore.getState().toastText).toBe("RELOAD_FAILED_ERR");
      }
      expect(useMiniAppStore.getState().toastText).not.toBe("CHAT_UNINIT_OK");
    }
  });

  test("totp.verifyEnable 与 deleteTotp 提交递增 requestSeq，滞后 loadTotpStatus 不得回滚 totpStatus 或 authMode", async () => {
    jest.useFakeTimers();

    // 1. 启用期间的滞后 loadTotpStatus（返回 enabled: false）不得回滚已启用的 totpStatus / authMode。
    {
      useMiniAppStore.setState({ gateState: "unlocked", authMode: "password" });
      const totpStore = createTotpStore();
      const staleLoadEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const staleLoadGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      route("GET /api/totp", (): Promise<Response> => {
        staleLoadEntered.resolve();
        return staleLoadGate.promise;
      });
      route("POST /api/totp/enable", (): Response =>
        json({
          ok: true,
          message: "TOTP_ENABLED",
          status: { enabled: true, createdAt: 1_700_000_000_000, maskedSecret: "ABCD****" },
        })
      );

      const staleLoad: Promise<void> = totpStore.getState().loadTotpStatus();
      await staleLoadEntered.promise;

      totpStore.getState().setCodeInput("123456");
      await resolveWithFakeTimers(totpStore.getState().verifyEnable());
      expect(totpStore.getState().totpStatus?.enabled).toBeTrue();
      expect(useMiniAppStore.getState().authMode).toBe("totp");

      staleLoadGate.resolve(
        json({ enabled: false, createdAt: null, maskedSecret: null })
      );
      await resolveWithFakeTimers(staleLoad);
      expect(totpStore.getState().totpStatus?.enabled).toBeTrue();
      expect(useMiniAppStore.getState().authMode).toBe("totp");
    }

    // 2. 删除期间的滞后 loadTotpStatus（返回 enabled: true）不得回滚已删除的 totpStatus / authMode。
    {
      useMiniAppStore.setState({ gateState: "unlocked", authMode: "totp" });
      const totpStore = createTotpStore();
      totpStore.setState({
        totpStatus: { enabled: true, createdAt: 1_700_000_000_000, maskedSecret: "ABCD****" },
      });
      const staleLoadEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const staleLoadGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      route("GET /api/totp", (): Promise<Response> => {
        staleLoadEntered.resolve();
        return staleLoadGate.promise;
      });
      route("DELETE /api/totp", (): Response =>
        json({
          ok: true,
          message: "TOTP_DELETED",
          status: { enabled: false, createdAt: null, maskedSecret: null },
        })
      );

      const staleLoad: Promise<void> = totpStore.getState().loadTotpStatus();
      await staleLoadEntered.promise;

      const deleting: Promise<void> = totpStore.getState().deleteTotp();
      useMiniAppStore.getState().resolveConfirm(true);
      await resolveWithFakeTimers(deleting);
      expect(totpStore.getState().totpStatus?.enabled).toBeFalse();
      expect(useMiniAppStore.getState().authMode).toBe("password");

      staleLoadGate.resolve(
        json({ enabled: true, createdAt: 1_700_000_000_000, maskedSecret: "ABCD****" })
      );
      await resolveWithFakeTimers(staleLoad);
      expect(totpStore.getState().totpStatus?.enabled).toBeFalse();
      expect(useMiniAppStore.getState().authMode).toBe("password");
    }
  });

  test("status.ts 覆盖 switchMood 防重入、手动刷新期后台轮询不提前清 refreshing 与 stopPolling 作废在途状态/情绪请求", async () => {
    jest.useFakeTimers();

    // 1. switchMood 防重入：忙碌期再次调用不会发出第二笔 POST /api/mood/switch。
    {
      const statusStore = createStatusStore();
      let switchPosts: number = 0;
      const switchEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const switchGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      route("POST /api/mood/switch", (): Promise<Response> => {
        switchPosts += 1;
        switchEntered.resolve();
        return switchGate.promise;
      });

      const firstSwitch: Promise<void> = statusStore.getState().switchMood();
      await switchEntered.promise;
      expect(statusStore.getState().switchingMood).toBeTrue();
      await statusStore.getState().switchMood();
      expect(switchPosts).toBe(1);

      switchGate.resolve(json({ ok: true, currentMood: "cheerful", message: "MOOD_SWITCHED" }));
      await resolveWithFakeTimers(firstSwitch);
      expect(switchPosts).toBe(1);
      expect(statusStore.getState().currentMood).toBe("cheerful");
      expect(statusStore.getState().switchingMood).toBeFalse();
    }

    // 2. 手动刷新（loadStatus(true)）进行中时，后台轮询 loadStatus(false) 直接退让，不得提前把 refreshing 清为 false。
    {
      const statusStore = createStatusStore();
      let statusCalls: number = 0;
      const manualEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const manualGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      route("GET /api/status", (): Promise<Response> => {
        statusCalls += 1;
        manualEntered.resolve();
        return manualGate.promise;
      });

      const manualRefresh: Promise<void> = statusStore.getState().loadStatus(true);
      await manualEntered.promise;
      expect(statusStore.getState().refreshing).toBeTrue();

      await statusStore.getState().loadStatus(false);
      expect(statusCalls).toBe(1);
      expect(statusStore.getState().refreshing).toBeTrue();

      manualGate.resolve(json({ generatedAt: 999 }));
      await resolveWithFakeTimers(manualRefresh);
      expect(statusStore.getState().status?.generatedAt).toBe(999);
      expect(statusStore.getState().refreshing).toBeFalse();
    }

    // 3. stopPolling 递增 requestSeq 与 moodReqSeq，作废此前仍在途的 loadStatus / loadMood，防止卸载后写入 status/currentMood/statusReady。
    {
      useMiniAppStore.setState({ statusReady: false });
      const statusStore = createStatusStore();
      const statusEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const statusGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      const moodEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      const moodGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
      route("GET /api/status", (): Promise<Response> => {
        statusEntered.resolve();
        return statusGate.promise;
      });
      route("GET /api/mood", (): Promise<Response> => {
        moodEntered.resolve();
        return moodGate.promise;
      });

      const pendingStatus: Promise<void> = statusStore.getState().loadStatus(false);
      const pendingMood: Promise<void> = statusStore.getState().loadMood();
      await Promise.allSettled([statusEntered.promise, moodEntered.promise]);

      statusStore.getState().stopPolling();

      statusGate.resolve(json({ generatedAt: 12345 }));
      moodGate.resolve(json({ ok: true, available: true, currentMood: "ghost-mood" }));
      await resolveWithFakeTimers(Promise.allSettled([pendingStatus, pendingMood]));

      expect(statusStore.getState().status).toBeNull();
      expect(statusStore.getState().currentMood).toBeNull();
      expect(useMiniAppStore.getState().statusReady).toBeFalse();
    }
  });

  test("identities.ts 变更前清除 clampedFollowUpKey 且 handlePickerResult 跨子标签切换不污染目标外列表与横幅", async () => {
    jest.useFakeTimers();

    // 1. 服务端夹紧页码写入 clampedFollowUpKey 后，紧随其后的 addById 须清除该标记，使变更后重载确实发起请求而不被误判跳过。
    {
      const idStore = createIdentitiesStore();
      idStore.setState({ subTab: "whitelist", whitelistPageNumber: 3, whitelistPageSize: 10 });
      let whitelistReloads: number = 0;
      route("GET /api/identities/whitelist", (): Response => {
        whitelistReloads += 1;
        return json({ page: 1, pageSize: 10, total: 1, totalPages: 1, whitelistTotal: 1, blocklistTotal: 0, items: [] });
      });
      await resolveWithFakeTimers(idStore.getState().loadCurrentList());
      expect(idStore.getState().whitelistPageNumber).toBe(1);
      expect(whitelistReloads).toBe(1);

      route("POST /api/identities/whitelist", (): Response =>
        json({ ok: true, changed: true, message: "ADDED_AFTER_CLAMP" })
      );
      idStore.getState().setIdInput("555");
      await resolveWithFakeTimers(idStore.getState().addById());
      expect(whitelistReloads).toBe(2);
    }

    // 2. handlePickerResult 在用户切离发起时的 subTab 后到达（含重复项与正常项）：
    //    仅失效原列表缓存，不置 loadingList: true，不重载当前无关子标签，也不把 duplicateAlertText 泄漏到当前子标签。
    {
      const requestChatCalls: { readonly id: string; readonly cb: (accepted: boolean) => void }[] = [];
      (globalThis as { Telegram?: unknown }).Telegram = {
        WebApp: {
          requestChat: (id: string, cb: (accepted: boolean) => void): void => {
            requestChatCalls.push({ id, cb });
          },
        },
      };
      const idStore = createIdentitiesStore();
      const cachedWhite = {
        page: 1,
        pageSize: 10,
        total: 1,
        totalPages: 1,
        whitelistTotal: 1,
        blocklistTotal: 1,
        nextAfterId: null,
        items: [{ id: 10, isChannel: false, displayName: "Alice", permissions: {} as never }],
      };
      const cachedBlock = {
        page: 1,
        pageSize: 10,
        total: 1,
        totalPages: 1,
        whitelistTotal: 1,
        blocklistTotal: 1,
        nextAfterId: null,
        items: [{ id: 20, isChannel: false, displayName: "Bob", blockedAt: "2026/01/01 00:00:00" }],
      };
      idStore.setState({
        subTab: "whitelist",
        whitelistPage: cachedWhite,
        blocklistPage: cachedBlock,
        loadingList: false,
        duplicateAlertText: null,
      });

      let blocklistGets: number = 0;
      let whitelistGets: number = 0;
      route("GET /api/identities/blocklist", (): Response => {
        blocklistGets += 1;
        return json(cachedBlock);
      });
      route("GET /api/identities/whitelist", (): Response => {
        whitelistGets += 1;
        return json(cachedWhite);
      });
      route("POST /api/picker/prepare", (): Response =>
        json({ ok: true, requestId: 888, preparedButtonId: "btn-cross-tab" })
      );
      route("GET /api/picker/result", (): Response =>
        json({
          result: {
            requestId: 888,
            summary: "PICKER_IMPORT_DUPLICATE",
            addedIds: [],
            duplicateIds: [10],
          },
        })
      );

      idStore.getState().selectAddMode("users");
      await flushUntil((): boolean => requestChatCalls.length === 1);
      requestChatCalls[0]!.cb(true);

      // 轮询期间切到黑名单子标签。
      idStore.getState().selectSubTab("blocklist");
      expect(idStore.getState().subTab).toBe("blocklist");

      await flushFakeTimersUntil(
        (): boolean => idStore.getState().whitelistPage === null && useMiniAppStore.getState().toastText.length > 0,
        MINI_APP_PICKER_POLL_INTERVAL_MS
      );

      expect(idStore.getState().whitelistPage).toBeNull();
      expect(idStore.getState().blocklistPage).toEqual(cachedBlock);
      expect(idStore.getState().loadingList).toBeFalse();
      expect(idStore.getState().duplicateAlertText).toBeNull();
      expect(whitelistGets).toBe(0);
      expect(blocklistGets).toBe(0);
      expect(useMiniAppStore.getState().toastTone).toBe("warning");
    }
  });
});
