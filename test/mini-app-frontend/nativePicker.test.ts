/**
 * Mini App 前端原生选择器共享生命周期控制器与页面卸载中止测试：
 * 1. 验证 `store/nativePicker.ts` 在客户端不支持、预备期取消、轮询期取消、晚到回调与新选择覆盖旧轮询时的行为；
 * 2. 验证名单页与群目标页各自保留原有的超时提示色调（`"info"` 与 `"warning"`）；
 * 3. 验证 `IdentitiesPage` 卸载时通过 `cancelPendingPicker` 立即中止在途轮询且不产生登录页多余提示。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import {
  MINI_APP_IDENTITY_DEFAULT_PAGE_SIZE,
  MINI_APP_MIN_LOADING_MS,
  MINI_APP_PICKER_POLL_INTERVAL_MS,
  MINI_APP_PICKER_POLL_MAX_ATTEMPTS,
} from "../../packages/mini-app-frontend/consts/miniApp";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import { clearMiniAppSessionToken } from "../../packages/mini-app-frontend/libs/credentials";
import { IdentitiesPage } from "../../packages/mini-app-frontend/pages/IdentitiesPage";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createChatsStore } from "../../packages/mini-app-frontend/store/chats";
import { createIdentitiesStore } from "../../packages/mini-app-frontend/store/identities";
import {
  createMiniAppNativePickerController,
  resolveNativePickerWebApp,
} from "../../packages/mini-app-frontend/store/nativePicker";
import type { MiniAppTranslations } from "../../packages/mini-app-frontend/types/miniAppI18n";
import { collectNodeText, findElements, installMiniDom } from "../helpers/miniAppDom";
import type { MiniDomEnvironment, MiniDomNode } from "../helpers/miniAppDom";
import {
  seedTestMiniAppSession,
  wrapEncryptedTestFetch,
} from "./helpers/encryptedFetchMock";
import {
  drainImmediate,
  flushFakeTimersUntil,
  flushUntil,
  resolveWithFakeTimers,
} from "./helpers/fakeTimerFlush";

type RouteHandler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

const routes: Map<string, RouteHandler> = new Map<string, RouteHandler>();
const fetchCalls: string[] = [];
const originalFetch: typeof fetch = globalThis.fetch;
const zh: Readonly<MiniAppTranslations> = getMiniAppTranslations("zh");

function route(key: string, handler: RouteHandler): void {
  routes.set(key, handler);
}

function json(payload: unknown, status: number = 200): Response {
  return Response.json(payload, { status });
}

async function advancePickerTimeout(
  readPollCount: () => number
): Promise<void> {
  for (let attempt: number = 0; attempt < MINI_APP_PICKER_POLL_MAX_ATTEMPTS; attempt += 1) {
    const before: number = readPollCount();
    await flushFakeTimersUntil(
      (): boolean => readPollCount() > before,
      MINI_APP_PICKER_POLL_INTERVAL_MS
    );
  }
  await flushUntil(
    (): boolean => useMiniAppStore.getState().toastText === zh.identities.pickerTimeoutToast
  );
}

function findButtonByText(container: MiniDomNode, text: string): MiniDomNode | null {
  const buttons: readonly MiniDomNode[] = findElements(
    container,
    (el: MiniDomNode): boolean => el.tagName === "BUTTON" && collectNodeText(el).includes(text)
  );
  return buttons[0] ?? null;
}

beforeEach((): void => {
  routes.clear();
  fetchCalls.length = 0;
  seedTestMiniAppSession("0".repeat(64), Date.now() + 600_000);
  globalThis.fetch = wrapEncryptedTestFetch((url: URL, init?: RequestInit): Response | Promise<Response> => {
    const key: string = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
    fetchCalls.push(`${key}${url.search}`);
    const handler: RouteHandler | undefined = routes.get(key);
    if (handler === undefined) return json({ error: `no route ${key}` }, 404);
    return handler(url, init);
  });
  resetMiniAppStoreForTest();
  useMiniAppStore.getState().setLanguage("zh");
});

afterEach((): void => {
  jest.useRealTimers();
  (globalThis as { Telegram?: unknown }).Telegram = undefined;
  globalThis.fetch = originalFetch;
  resetMiniAppStoreForTest();
  clearMiniAppSessionToken();
});

describe("Mini App 原生选择器共享生命周期控制器", () => {
  test("不支持 requestChat 时给出警告提示并返回 null", () => {
    (globalThis as { Telegram?: unknown }).Telegram = { WebApp: {} };
    expect(resolveNativePickerWebApp()).toBeNull();
    expect(useMiniAppStore.getState().toastText).toBe(zh.identities.pickerUnsupportedHint);
    expect(useMiniAppStore.getState().toastTone).toBe("warning");
  });

  test("卸载取消立即中止轮询并作废预备与晚到回调，名单与群目标各自保留原有超时提示色调", async () => {
    jest.useFakeTimers();
    const requestChatCalls: { readonly id: string; readonly cb: (accepted: boolean) => void }[] = [];
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: {
        requestChat: (id: string, cb: (accepted: boolean) => void): void => {
          requestChatCalls.push({ id, cb });
        },
      },
    };

    let prepareSeq: number = 100;
    let resultPollCount: number = 0;
    route("GET /api/picker/result", (): Response => {
      resultPollCount += 1;
      return json({ result: null });
    });

    const identitiesStore = createIdentitiesStore();
    const chatsStore = createChatsStore();
    try {
      let prepareEntered: boolean = false;
      const prepareGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      route("POST /api/picker/prepare", async (): Promise<Response> => {
        prepareEntered = true;
        await prepareGate.promise;
        prepareSeq += 1;
        return json({ ok: true, requestId: prepareSeq, preparedButtonId: `btn-${prepareSeq}` });
      });
      identitiesStore.getState().selectAddMode("users");
      await flushUntil((): boolean => prepareEntered);
      identitiesStore.getState().cancelPendingPicker();
      prepareGate.resolve();
      await flushUntil((): boolean => !identitiesStore.getState().busyAction);
      expect(requestChatCalls).toHaveLength(0);

      route("POST /api/picker/prepare", (): Response => {
        prepareSeq += 1;
        return json({ ok: true, requestId: prepareSeq, preparedButtonId: `btn-${prepareSeq}` });
      });
      identitiesStore.getState().selectAddMode("users");
      await flushUntil((): boolean => requestChatCalls.length === 1);
      expect(requestChatCalls).toHaveLength(1);
      requestChatCalls[0]!.cb(true);
      expect(useMiniAppStore.getState().toastText).toBe(zh.identities.pickerWaitingToast);

      useMiniAppStore.getState().clearToast();
      clearMiniAppSessionToken();
      identitiesStore.getState().cancelPendingPicker();
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS * 3);
      await drainImmediate(12);
      expect(resultPollCount).toBe(0);
      expect(useMiniAppStore.getState().toastText).toBe("");

      requestChatCalls[0]!.cb(true);
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS * 2);
      await drainImmediate(12);
      expect(resultPollCount).toBe(0);
      expect(useMiniAppStore.getState().toastText).toBe("");

      seedTestMiniAppSession("0".repeat(64), Date.now() + 600_000);
      identitiesStore.getState().selectAddMode("users");
      await flushUntil((): boolean => requestChatCalls.length === 2);
      expect(requestChatCalls).toHaveLength(2);
      requestChatCalls[1]!.cb(true);
      await advancePickerTimeout((): number => resultPollCount);
      expect(resultPollCount).toBe(MINI_APP_PICKER_POLL_MAX_ATTEMPTS);
      expect(useMiniAppStore.getState().toastText).toBe(zh.identities.pickerTimeoutToast);
      expect(useMiniAppStore.getState().toastTone).toBe("info");

      chatsStore.setState({
        selectedChatId: -100,
        activeTargetsModal: "deleteMessage",
        chatDetail: {
          chatId: -100,
          title: "Test",
          features: { init: true, translation: true } as never,
          botPermissions: { canDeleteMessages: true, grantedLabels: [] } as never,
        } as never,
      });
      const resultCallsBeforeChats: number = resultPollCount;

      chatsStore.getState().selectTargetAddMode("users");
      await flushUntil((): boolean => requestChatCalls.length === 3);
      expect(requestChatCalls).toHaveLength(3);
      requestChatCalls[2]!.cb(true);
      useMiniAppStore.getState().clearToast();
      chatsStore.getState().cancelPendingRefresh();
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS * 3);
      await drainImmediate(12);
      expect(resultPollCount).toBe(resultCallsBeforeChats);
      expect(useMiniAppStore.getState().toastText).toBe("");

      chatsStore.getState().selectTargetAddMode("users");
      await flushUntil((): boolean => requestChatCalls.length === 4);
      expect(requestChatCalls).toHaveLength(4);
      requestChatCalls[3]!.cb(true);
      chatsStore.getState().selectTargetAddMode("channel");
      await flushUntil((): boolean => requestChatCalls.length === 5);
      expect(requestChatCalls).toHaveLength(5);
      requestChatCalls[4]!.cb(true);
      await advancePickerTimeout((): number => resultPollCount);
      expect(useMiniAppStore.getState().toastText).toBe(zh.identities.pickerTimeoutToast);
      expect(useMiniAppStore.getState().toastTone).toBe("warning");
      expect(resultPollCount).toBe(resultCallsBeforeChats + MINI_APP_PICKER_POLL_MAX_ATTEMPTS);
    } finally {
      identitiesStore.getState().cancelPendingPicker();
      chatsStore.getState().cancelPendingRefresh();
    }
  });

  test("IdentitiesPage 卸载时立即中止在途原生选择器轮询且不再发出查询或弹出提示", async () => {
    const activeCallbacks: ((accepted: boolean) => void)[] = [];
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: {
        requestChat: (_preparedButtonId: string, callback: (accepted: boolean) => void): void => {
          activeCallbacks.push(callback);
        },
      },
    };
    route("GET /api/identities/whitelist", (): Response =>
      json({
        items: [],
        page: 1,
        pageSize: MINI_APP_IDENTITY_DEFAULT_PAGE_SIZE,
        total: 0,
        totalPages: 1,
        whitelistTotal: 0,
        blocklistTotal: 0,
        nextAfterId: null,
      })
    );
    route("POST /api/picker/prepare", (): Response =>
      json({ ok: true, requestId: 202, preparedButtonId: "btn-unmount-users" })
    );
    let resultPollsAfterUnmount: number = 0;
    route("GET /api/picker/result", (): Response => {
      resultPollsAfterUnmount += 1;
      return json({ result: null });
    });

    jest.useFakeTimers();
    const env: MiniDomEnvironment = installMiniDom();
    try {
      const container: MiniDomNode = env.document.createElement("div");
      const root: Root = createRoot(container as unknown as Element);
      await act(async (): Promise<void> => {
        root.render(createElement(IdentitiesPage));
      });
      await act(async (): Promise<void> => {
        await flushFakeTimersUntil(
          (): boolean => findButtonByText(container, zh.identities.addFoldButton) !== null,
          MINI_APP_MIN_LOADING_MS
        );
      });

      const foldBtn: MiniDomNode | null = findButtonByText(container, zh.identities.addFoldButton);
      expect(foldBtn).not.toBeNull();
      await act(async (): Promise<void> => {
        foldBtn!.triggerClick();
      });
      const pickUsersBtn: MiniDomNode | null = findButtonByText(container, zh.identities.addModes.users);
      expect(pickUsersBtn).not.toBeNull();
      await act(async (): Promise<void> => {
        pickUsersBtn!.triggerClick();
        await flushUntil((): boolean => activeCallbacks.length === 1);
      });
      expect(activeCallbacks).toHaveLength(1);
      await act(async (): Promise<void> => {
        activeCallbacks[0]!(true);
      });
      expect(useMiniAppStore.getState().toastText).toBe(zh.identities.pickerWaitingToast);

      useMiniAppStore.getState().clearToast();
      clearMiniAppSessionToken();
      await act(async (): Promise<void> => {
        root.unmount();
      });
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS * 3);
      await drainImmediate(12);
      expect(resultPollsAfterUnmount).toBe(0);
      expect(useMiniAppStore.getState().toastText).toBe("");
    } finally {
      jest.useRealTimers();
      env.restore();
    }
  });

  test("openPicker 忙碌期拒绝重入；预备期切换或关闭动作中止预备，launch 后切换或关闭保留后台结果轮询", async () => {
    jest.useFakeTimers();
    const requestChatCalls: { readonly id: string; readonly cb: (accepted: boolean) => void }[] = [];
    (globalThis as { Telegram?: unknown }).Telegram = {
      WebApp: {
        requestChat: (id: string, cb: (accepted: boolean) => void): void => {
          requestChatCalls.push({ id, cb });
        },
      },
    };

    const identitiesStore = createIdentitiesStore();
    const chatsStore = createChatsStore();
    try {
      // 1. openPicker busyAction 守卫：预备在途时第二次 selectAddMode 不得重复调用 prepare。
      let prepareCalls: number = 0;
      const firstGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      route("POST /api/picker/prepare", async (): Promise<Response> => {
        prepareCalls += 1;
        await firstGate.promise;
        return json({ ok: true, requestId: 301, preparedButtonId: "btn-guard-1" });
      });
      identitiesStore.getState().toggleAddMenu();
      identitiesStore.getState().selectAddMode("users");
      await flushUntil((): boolean => prepareCalls === 1);
      expect(identitiesStore.getState().busyAction).toBeTrue();
      expect(identitiesStore.getState().preparingPickerMode).toBe("users");
      identitiesStore.getState().selectAddMode("channel");
      await drainImmediate(12);
      expect(prepareCalls).toBe(1);

      // 预备期切换子标签中止预备，响应到达后不唤起 requestChat 且不误关已打开的添加菜单。
      identitiesStore.getState().selectSubTab("blocklist");
      expect(identitiesStore.getState().preparingPickerMode).toBeNull();
      firstGate.resolve();
      await flushUntil((): boolean => !identitiesStore.getState().busyAction);
      expect(requestChatCalls).toHaveLength(0);
      expect(identitiesStore.getState().busyAction).toBeFalse();
      expect(identitiesStore.getState().addMenuOpen).toBeTrue();

      // 预备期收起添加菜单同样中止预备，且预备失败时不弹出过期错误提示。
      let failPrepareEntered: boolean = false;
      const failGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      route("POST /api/picker/prepare", async (): Promise<Response> => {
        failPrepareEntered = true;
        await failGate.promise;
        return json({ error: "stale prepare fail" }, 500);
      });
      useMiniAppStore.getState().clearToast();
      identitiesStore.getState().selectAddMode("users");
      await flushUntil((): boolean => failPrepareEntered);
      identitiesStore.getState().toggleAddMenu();
      expect(identitiesStore.getState().addMenuOpen).toBeFalse();
      expect(identitiesStore.getState().preparingPickerMode).toBeNull();
      failGate.resolve();
      await flushUntil((): boolean => !identitiesStore.getState().busyAction);
      expect(identitiesStore.getState().busyAction).toBeFalse();
      expect(useMiniAppStore.getState().toastText).toBe("");

      // launch() 之后 preparingPickerMode 已置空，切换子标签不得中止后台结果轮询。
      let identitiesPolls: number = 0;
      route("POST /api/picker/prepare", (): Response =>
        json({ ok: true, requestId: 302, preparedButtonId: "btn-bg-identities" })
      );
      route("GET /api/picker/result", (): Response => {
        identitiesPolls += 1;
        return json({
          result: identitiesPolls < 2
            ? null
            : { requestId: 302, addedIds: [1234], duplicateIds: [], summary: "bg-identities-ok" },
        });
      });
      route("GET /api/identities/whitelist", (): Response =>
        json({ page: 1, items: [], whitelistTotal: 1, blocklistTotal: 0 })
      );
      route("GET /api/identities/blocklist", (): Response =>
        json({ page: 1, items: [], whitelistTotal: 1, blocklistTotal: 0 })
      );
      identitiesStore.getState().selectAddMode("users");
      await flushUntil((): boolean => requestChatCalls.length === 1);
      expect(requestChatCalls).toHaveLength(1);
      expect(identitiesStore.getState().preparingPickerMode).toBeNull();
      requestChatCalls[0]!.cb(true);
      identitiesStore.getState().selectSubTab("whitelist");
      await flushUntil((): boolean => jest.getTimerCount() > 0);
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS);
      await flushUntil((): boolean => identitiesPolls === 1);
      await flushUntil((): boolean => jest.getTimerCount() > 0);
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS);
      await flushFakeTimersUntil(
        (): boolean => identitiesPolls === 2 && useMiniAppStore.getState().toastText === "bg-identities-ok"
      );
      expect(identitiesPolls).toBe(2);
      expect(useMiniAppStore.getState().toastText).toBe("bg-identities-ok");

      // 2. chatsStore 各切换/关闭动作在预备期中止预备，但 launch() 后不得中止后台结果轮询。
      route("GET /api/chats", (): Response => json({ items: [] }));
      route("GET /api/chats/detail", (url: URL): Response =>
        json({
          detail: {
            chatId: Number(url.searchParams.get("chatId")),
            title: "Chat",
            features: { init: true, translation: true },
            botPermissions: { canDeleteMessages: true, grantedLabels: [] },
          },
        })
      );
      route("GET /api/chats/targets", (url: URL): Response =>
        json({
          targets: {
            chatId: Number(url.searchParams.get("chatId")),
            qaItems: [],
            qaMax: 50,
            qaQuestionMaxChars: 100,
            qaAnswerMaxChars: 500,
            deleteMessageTargets: [],
            deleteMessageMax: 50,
            translateTargets: [],
            translateMax: 50,
            isTranslationEnabled: true,
          },
        })
      );

      const cancelActions: readonly { readonly name: string; readonly trigger: () => void }[] = [
        { name: "openTargetsModal", trigger: (): void => chatsStore.getState().openTargetsModal("translate") },
        { name: "switchTargetsModalTab", trigger: (): void => chatsStore.getState().switchTargetsModalTab("translate") },
        { name: "closeTargetsModal", trigger: (): void => chatsStore.getState().closeTargetsModal() },
        { name: "closeTargetAddMenu", trigger: (): void => chatsStore.getState().closeTargetAddMenu() },
        { name: "selectChat", trigger: (): void => chatsStore.getState().selectChat(-200) },
        { name: "closeDetail", trigger: (): void => chatsStore.getState().closeDetail() },
        { name: "openMessages", trigger: (): void => chatsStore.getState().openMessages() },
      ];

      const requestCountBeforeCancelMatrix: number = requestChatCalls.length;
      for (const action of cancelActions) {
        chatsStore.setState({
          selectedChatId: -100,
          activeTargetsModal: "deleteMessage",
          targetAddMenuOpen: true,
          mutatingTargets: false,
          preparingPickerMode: null,
          chatDetail: {
            chatId: -100,
            title: "Chat A",
            features: { init: true, translation: true } as never,
            botPermissions: { canDeleteMessages: true, grantedLabels: [] } as never,
          } as never,
        });
        let gateEntered: boolean = false;
        const gate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
        route("POST /api/picker/prepare", async (): Promise<Response> => {
          gateEntered = true;
          await gate.promise;
          return json({ ok: true, requestId: 400, preparedButtonId: `btn-${action.name}` });
        });
        chatsStore.getState().selectTargetAddMode("users");
        await flushUntil((): boolean => gateEntered);
        expect(chatsStore.getState().preparingPickerMode).toBe("users");
        action.trigger();
        expect(chatsStore.getState().preparingPickerMode).toBeNull();
        gate.resolve();
        await flushUntil((): boolean => !chatsStore.getState().mutatingTargets);
        expect(requestChatCalls).toHaveLength(requestCountBeforeCancelMatrix);
        expect(chatsStore.getState().mutatingTargets).toBeFalse();
      }

      // resetRemovedChat（关闭 /init 移出受管群列表）同样在预备期中止预备且不重置在途 mutatingTargets。
      chatsStore.setState({
        selectedChatId: -100,
        activeTargetsModal: "deleteMessage",
        targetAddMenuOpen: true,
        mutatingTargets: false,
        preparingPickerMode: null,
        chatDetail: {
          chatId: -100,
          title: "Chat A",
          features: { init: true, translation: true } as never,
          botPermissions: { canDeleteMessages: true, grantedLabels: [] } as never,
        } as never,
      });
      let removedChatPrepareEntered: boolean = false;
      const removedChatPrepareGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      route("POST /api/picker/prepare", async (): Promise<Response> => {
        removedChatPrepareEntered = true;
        await removedChatPrepareGate.promise;
        return json({ ok: true, requestId: 404, preparedButtonId: "btn-removed-chat" });
      });
      route("POST /api/chats/feature", (): Response =>
        json({ ok: true, message: "init-off", removedFromList: true, detail: null })
      );
      chatsStore.getState().selectTargetAddMode("users");
      await flushUntil((): boolean => removedChatPrepareEntered);
      expect(chatsStore.getState().preparingPickerMode).toBe("users");
      expect(chatsStore.getState().mutatingTargets).toBeTrue();
      const disableInit: Promise<void> = chatsStore.getState().toggleFeature("init", false);
      useMiniAppStore.getState().resolveConfirm(true);
      await resolveWithFakeTimers(disableInit);
      expect(chatsStore.getState().preparingPickerMode).toBeNull();
      expect(chatsStore.getState().mutatingTargets).toBeTrue();
      removedChatPrepareGate.resolve();
      await flushUntil((): boolean => !chatsStore.getState().mutatingTargets);
      expect(requestChatCalls).toHaveLength(requestCountBeforeCancelMatrix);
      expect(chatsStore.getState().mutatingTargets).toBeFalse();

      // launch() 之后（preparingPickerMode === null），openTargetsModal / switchTargetsModalTab / closeTargetsModal / openMessages 不得中止后台轮询。
      chatsStore.setState({
        selectedChatId: -100,
        activeTargetsModal: "deleteMessage",
        targetAddMenuOpen: true,
        mutatingTargets: false,
        preparingPickerMode: null,
        chatDetail: {
          chatId: -100,
          title: "Chat A",
          features: { init: true, translation: true } as never,
          botPermissions: { canDeleteMessages: true, grantedLabels: [] } as never,
        } as never,
      });
      let chatPickerPolls: number = 0;
      route("POST /api/picker/prepare", (): Response =>
        json({ ok: true, requestId: 405, preparedButtonId: "btn-chat-bg" })
      );
      route("GET /api/picker/result", (): Response => {
        chatPickerPolls += 1;
        return json({
          result: chatPickerPolls < 2
            ? null
            : { requestId: 405, addedIds: [999], duplicateIds: [], summary: "bg-chat-ok" },
        });
      });
      chatsStore.getState().selectTargetAddMode("users");
      await flushUntil((): boolean => requestChatCalls.length === requestCountBeforeCancelMatrix + 1);
      expect(requestChatCalls).toHaveLength(requestCountBeforeCancelMatrix + 1);
      expect(chatsStore.getState().preparingPickerMode).toBeNull();
      requestChatCalls[requestCountBeforeCancelMatrix]!.cb(true);

      chatsStore.getState().switchTargetsModalTab("translate");
      chatsStore.getState().openTargetsModal("qa");
      chatsStore.getState().closeTargetsModal();
      chatsStore.getState().closeTargetAddMenu();
      chatsStore.getState().openMessages();
      await flushUntil((): boolean => jest.getTimerCount() > 0);
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS);
      await flushUntil((): boolean => chatPickerPolls === 1);
      await flushUntil((): boolean => jest.getTimerCount() > 0);
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS);
      await flushFakeTimersUntil(
        (): boolean => chatPickerPolls === 2 && useMiniAppStore.getState().toastText === "bg-chat-ok"
      );
      expect(chatPickerPolls).toBe(2);
      expect(useMiniAppStore.getState().toastText).toBe("bg-chat-ok");

      // launch() 后切换群或关闭详情同样不得中止后台结果轮询。
      chatsStore.setState({
        selectedChatId: -100,
        activeTargetsModal: "deleteMessage",
        targetAddMenuOpen: true,
        mutatingTargets: false,
        preparingPickerMode: null,
        chatDetail: {
          chatId: -100,
          title: "Chat A",
          features: { init: true, translation: true } as never,
          botPermissions: { canDeleteMessages: true, grantedLabels: [] } as never,
        } as never,
      });
      let crossChatPolls: number = 0;
      route("POST /api/picker/prepare", (): Response =>
        json({ ok: true, requestId: 406, preparedButtonId: "btn-chat-bg-2" })
      );
      route("GET /api/picker/result", (): Response => {
        crossChatPolls += 1;
        return json({
          result: crossChatPolls < 2
            ? null
            : { requestId: 406, addedIds: [1000], duplicateIds: [], summary: "bg-chat-cross-ok" },
        });
      });
      chatsStore.getState().selectTargetAddMode("users");
      await flushUntil((): boolean => requestChatCalls.length === requestCountBeforeCancelMatrix + 2);
      expect(requestChatCalls).toHaveLength(requestCountBeforeCancelMatrix + 2);
      requestChatCalls[requestCountBeforeCancelMatrix + 1]!.cb(true);
      chatsStore.getState().closeDetail();
      chatsStore.getState().selectChat(-200);
      await flushUntil((): boolean => jest.getTimerCount() > 0);
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS);
      await flushUntil((): boolean => crossChatPolls === 1);
      await flushUntil((): boolean => jest.getTimerCount() > 0);
      jest.advanceTimersByTime(MINI_APP_PICKER_POLL_INTERVAL_MS);
      await flushFakeTimersUntil(
        (): boolean =>
          crossChatPolls === 2 && useMiniAppStore.getState().toastText === "bg-chat-cross-ok"
      );
      expect(crossChatPolls).toBe(2);
      expect(useMiniAppStore.getState().toastText).toBe("bg-chat-cross-ok");
    } finally {
      identitiesStore.getState().cancelPendingPicker();
      chatsStore.getState().cancelPendingRefresh();
    }
  });

  test("pollSession 捕获 onResult 同步抛错与异步拒绝并经 notify 警告提示，不产生未处理拒绝", async () => {
    jest.useFakeTimers();
    const unhandledErrors: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandledErrors.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const controller = createMiniAppNativePickerController();
    try {
      route("GET /api/picker/result", (): Response =>
        json({
          result: {
            requestId: 501,
            summary: "PICKER_IMPORT_ADDED",
            addedIds: [42],
            duplicateIds: [],
          },
        })
      );

      // 1. onResult 异步拒绝：被 pollSession 捕获并走 notify(..., "warning", error)。
      let asyncCb: ((accepted: boolean) => void) | undefined;
      controller.launch({
        webApp: {
          requestChat: (_id: string, cb?: (accepted: boolean) => void): void => {
            asyncCb = cb;
          },
        },
        preparedButtonId: "btn-err-async",
        requestId: 501,
        onResult: async (): Promise<void> => {
          throw new Error("PICKER_CALLBACK_ASYNC_BOOM");
        },
      });
      asyncCb!(true);
      await flushFakeTimersUntil(
        (): boolean => useMiniAppStore.getState().toastText === "PICKER_CALLBACK_ASYNC_BOOM",
        MINI_APP_PICKER_POLL_INTERVAL_MS
      );
      expect(useMiniAppStore.getState().toastTone).toBe("warning");

      // 2. onResult 同步抛错：同样被 pollSession 捕获并走 notify(..., "warning", error)。
      useMiniAppStore.getState().clearToast();
      let syncCb: ((accepted: boolean) => void) | undefined;
      controller.launch({
        webApp: {
          requestChat: (_id: string, cb?: (accepted: boolean) => void): void => {
            syncCb = cb;
          },
        },
        preparedButtonId: "btn-err-sync",
        requestId: 501,
        onResult: (): void => {
          throw new Error("PICKER_CALLBACK_SYNC_BOOM");
        },
      });
      syncCb!(true);
      await flushFakeTimersUntil(
        (): boolean => useMiniAppStore.getState().toastText === "PICKER_CALLBACK_SYNC_BOOM",
        MINI_APP_PICKER_POLL_INTERVAL_MS
      );
      expect(useMiniAppStore.getState().toastTone).toBe("warning");

      await drainImmediate(12);
      expect(unhandledErrors).toHaveLength(0);
    } finally {
      controller.cancel();
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
