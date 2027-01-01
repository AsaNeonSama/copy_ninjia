/**
 * Mini App 前端 `<90%` 生产模块覆盖率与共享加载器回归测试：
 * - `api/chats.ts`：`toggleMiniAppChatFeature` 与 `triggerMiniAppChatBatchKick` 的结构化业务错误归一化、字段缺省回退、非 Error/非法载荷透传与鉴权/过时令牌错误放行；
 * - `store/chatMutationActions.ts`：回溯时间窗防抖刷新（空群、过期序号、详情代次覆盖、普通失败与过时鉴权失败）、功能开关切走移出重载与异常、`runBatchKick` 确认窗竞态/移出重载/异常及 `pollRunningBatchKick` 守卫与完成通知；
 * - `store/adBlacklistsPreview.ts`：两阶段加载、零图包跳过二阶段、首/次阶段与加载更多失败/鉴权/过时令牌/中止竞态与 `retryPreview`；
 * - `libs/storeRequestHelpers.ts`：`createSequencedLoader` 与 `createClampedPageDeduplicator` 单槽/多槽队列与淘汰行为。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  toggleMiniAppChatFeature,
  triggerMiniAppChatBatchKick,
} from "../../packages/mini-app-frontend/api/chats";
import { VERBATIM_CONTEXT_MAX } from "../../packages/mini-app-frontend/consts/memory";
import {
  MINI_APP_BATCH_KICK_MAX_HOURS,
  MINI_APP_BATCH_KICK_MIN_HOURS,
  MINI_APP_BATCH_KICK_WINDOW_DEBOUNCE_MS,
  MINI_APP_MIN_LOADING_MS,
  MINI_APP_SESSION_TTL_MS,
} from "../../packages/mini-app-frontend/consts/miniApp";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import {
  createClampedPageDeduplicator,
  createSequencedLoader,
} from "../../packages/mini-app-frontend/libs/storeRequestHelpers";
import { createAdBlacklistsStore } from "../../packages/mini-app-frontend/store/adBlacklists";
import type { MiniAppAdBlacklistsStore } from "../../packages/mini-app-frontend/store/adBlacklists";
import { useMiniAppStore } from "../../packages/mini-app-frontend/store/app";
import { createChatsStore } from "../../packages/mini-app-frontend/store/chats";
import type { MiniAppChatsStore } from "../../packages/mini-app-frontend/store/chats";
import type {
  MiniAppAdBlacklistPreviewResponse,
  MiniAppChatDetail,
} from "../../packages/mini-app-frontend/types/miniApp";
import type { MiniAppTranslations } from "../../packages/mini-app-frontend/types/miniAppI18n";
import {
  jsonRes,
  seedTestMiniAppSession,
  TEST_ROTATED_SESSION_KEY,
} from "./helpers/encryptedFetchMock";
import {
  flushFakeTimersUntil,
  flushUntil,
  resolveWithFakeTimers,
} from "./helpers/fakeTimerFlush";
import { createEncryptedRouteFixture } from "./helpers/mountAndRouteFixtures";
import type { EncryptedRouteFixture } from "./helpers/mountAndRouteFixtures";

const zh: Readonly<MiniAppTranslations> = getMiniAppTranslations("zh");
const routeFixture: EncryptedRouteFixture = createEncryptedRouteFixture();

/** 构造受管群详情夹具。 */
function makeChatDetail(
  overrides: Partial<MiniAppChatDetail> = {}
): MiniAppChatDetail {
  return {
    chatId: -1001,
    title: "覆盖率测试群",
    isLockdownActive: false,
    quietRemainingMs: 0,
    lockdownRemainingMs: 0,
    activeSessions: { gag: 0, wed: false, verify: 0, qaSet: false },
    hotMessageCount: 2,
    hotMessageMax: VERBATIM_CONTEXT_MAX,
    qaPairCount: 0,
    deleteMessageTargetCount: 0,
    translateTargetCount: 0,
    joinedCountsByHour: Array.from(
      { length: MINI_APP_BATCH_KICK_MAX_HOURS },
      (_: unknown, idx: number): number => idx + 1
    ),
    batchKickRunning: false,
    lastBatchKickCompletion: null,
    features: {
      init: true,
      aiChat: true,
      translation: true,
      adDetect: false,
      floodControl: false,
      antiRaid: false,
      proxySend: false,
    },
    botPermissions: {
      canDeleteMessages: true,
      canRestrictMembers: true,
      canChangeInfo: false,
      grantedLabels: ["canDeleteMessages", "canRestrictMembers"],
    },
    ...overrides,
  };
}

/** 构造内容黑名单包预览响应夹具。 */
function makePreviewResponse(
  overrides: Partial<MiniAppAdBlacklistPreviewResponse> = {}
): MiniAppAdBlacklistPreviewResponse {
  return {
    kind: "sticker",
    pack: "ad_pack",
    title: "广告贴纸包",
    stickerType: "regular",
    totalCount: 2,
    offset: 0,
    nextOffset: 1,
    hasMore: true,
    items: [
      {
        fileUniqueId: "file-0",
        emoji: "🔥",
        format: "static",
        hasImage: true,
        imageDataUrl: null,
      },
    ],
    ...overrides,
  };
}

beforeEach((): void => {
  routeFixture.install({ unlocked: true });
});

afterEach((): void => {
  jest.useRealTimers();
  routeFixture.restore();
});

describe("api/chats.ts 与 store/chatMutationActions.ts 全分支覆盖", () => {
  test("toggleMiniAppChatFeature 与 triggerMiniAppChatBatchKick 覆盖结构化错误回退、非 Error/畸形载荷透传与过时令牌放行", async () => {
    const detail: MiniAppChatDetail = makeChatDetail();

    // 1. toggleMiniAppChatFeature：含 feature / configFile / detail 对象的结构化错误与缺省 feature / null detail 回退。
    routeFixture.route("POST /api/chats/feature", (): Response =>
      jsonRes(
        {
          ok: false,
          removedFromList: false,
          message: "FEATURE_CONFIG_NOT_READY",
          feature: "aiChat",
          configFile: "agent.json",
          detail,
        },
        400
      )
    );
    const structuredToggle = await toggleMiniAppChatFeature(-1001, "aiChat", true);
    expect(structuredToggle).toEqual({
      ok: false,
      removedFromList: false,
      message: "FEATURE_CONFIG_NOT_READY",
      feature: "aiChat",
      configFile: "agent.json",
      detail,
    });

    routeFixture.route("POST /api/chats/feature", (): Response =>
      jsonRes(
        {
          ok: false,
          removedFromList: true,
          message: "CHAT_NOT_INITIALIZED",
          detail: null,
        },
        400
      )
    );
    const fallbackToggle = await toggleMiniAppChatFeature(-1001, "adDetect", false);
    expect(fallbackToggle).toEqual({
      ok: false,
      removedFromList: true,
      message: "CHAT_NOT_INITIALIZED",
      feature: "adDetect",
      detail: null,
    });

    // 非法载荷（空白 message / 非布尔 removedFromList / 非 Error 异常）与鉴权错误均向上抛出。
    routeFixture.route("POST /api/chats/feature", (): Response =>
      jsonRes({ ok: false, removedFromList: "yes", message: "   " }, 500)
    );
    await expect(toggleMiniAppChatFeature(-1001, "aiChat", true)).rejects.toThrow();

    routeFixture.route("POST /api/chats/feature", (): Response =>
      jsonRes({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401)
    );
    await expect(toggleMiniAppChatFeature(-1001, "aiChat", true)).rejects.toThrow(
      "PASSWORD_REQUIRED"
    );

    // 2. triggerMiniAppChatBatchKick：含 detail 对象与缺省 hours/recordCount/null detail 的结构化错误归一化。
    routeFixture.install({ unlocked: true });
    routeFixture.route("POST /api/chats/batch-kick", (): Response =>
      jsonRes(
        {
          ok: false,
          outcome: "running",
          hours: 6,
          recordCount: 12,
          message: "BATCH_KICK_ALREADY_RUNNING",
          detail,
        },
        409
      )
    );
    const runningKick = await triggerMiniAppChatBatchKick(-1001, 6);
    expect(runningKick).toEqual({
      ok: false,
      outcome: "running",
      hours: 6,
      recordCount: 12,
      message: "BATCH_KICK_ALREADY_RUNNING",
      detail,
    });

    routeFixture.route("POST /api/chats/batch-kick", (): Response =>
      jsonRes(
        {
          ok: false,
          outcome: "notInitialized",
          message: "CHAT_NOT_INITIALIZED",
          detail: null,
        },
        400
      )
    );
    const fallbackKick = await triggerMiniAppChatBatchKick(-1001, 4);
    expect(fallbackKick).toEqual({
      ok: false,
      outcome: "notInitialized",
      hours: 4,
      recordCount: 0,
      message: "CHAT_NOT_INITIALIZED",
      detail: null,
    });

    // 未知 outcome 与过时令牌 401 均向上抛出。
    routeFixture.route("POST /api/chats/batch-kick", (): Response =>
      jsonRes({ ok: false, outcome: "unknownOutcome", message: "ERR" }, 400)
    );
    await expect(triggerMiniAppChatBatchKick(-1001, 4)).rejects.toThrow();

    const gate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
    const entered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    routeFixture.route("POST /api/chats/batch-kick", (): Promise<Response> => {
      entered.resolve();
      return gate.promise;
    });
    const staleKickPromise: Promise<unknown> = triggerMiniAppChatBatchKick(-1001, 3);
    await entered.promise;
    seedTestMiniAppSession(
      "b".repeat(64),
      Date.now() + MINI_APP_SESSION_TTL_MS,
      TEST_ROTATED_SESSION_KEY
    );
    gate.resolve(jsonRes({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401));
    await expect(staleKickPromise).rejects.toThrow("PASSWORD_REQUIRED");

    // 非 Error 抛错分支直接透传。
    const savedFetch: typeof fetch = globalThis.fetch;
    globalThis.fetch = (async (): Promise<Response> => {
      throw "non-error-throw";
    }) as unknown as typeof fetch;
    try {
      await expect(toggleMiniAppChatFeature(-1001, "aiChat", false)).rejects.toBe(
        "non-error-throw"
      );
      await expect(triggerMiniAppChatBatchKick(-1001, 2)).rejects.toBe(
        "non-error-throw"
      );
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  test("chatMutationActions 覆盖窗口防抖刷新、过期/切群竞态、功能开关异常与批量清理轮询完成通知", async () => {
    jest.useFakeTimers();

    const store: MiniAppChatsStore = createChatsStore();

    // 1. 未选群时 setBatchKickHours 仅归一化夹紧并保持 loadingWindowJoined=false。
    store.getState().setBatchKickHours(Number.NaN);
    expect(store.getState().batchKickHours).toBe(MINI_APP_BATCH_KICK_MIN_HOURS);
    expect(store.getState().loadingWindowJoined).toBeFalse();
    store.getState().setBatchKickHours(999);
    expect(store.getState().batchKickHours).toBe(MINI_APP_BATCH_KICK_MAX_HOURS);
    expect(store.getState().loadingWindowJoined).toBeFalse();

    // 2. 选群后触发窗口防抖刷新，在定时器触发前清空 selectedChatId -> 自动复位 loadingWindowJoined=false。
    store.setState({ selectedChatId: -1001, chatDetail: makeChatDetail() });
    store.getState().setBatchKickHours(5);
    expect(store.getState().loadingWindowJoined).toBeTrue();
    store.setState({ selectedChatId: null });
    jest.advanceTimersByTime(MINI_APP_BATCH_KICK_WINDOW_DEBOUNCE_MS);
    await flushUntil((): boolean => !store.getState().loadingWindowJoined);
    expect(store.getState().loadingWindowJoined).toBeFalse();

    // 3. 窗口刷新在途期间切群丢弃迟到响应、普通错误复位提示，以及切群后过时 401 转发鉴权重定向。
    const detailGate1: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
    const detailEntered1: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    routeFixture.route("GET /api/chats/detail", (): Promise<Response> => {
      detailEntered1.resolve();
      return detailGate1.promise;
    });
    store.setState({ selectedChatId: -1001, chatDetail: makeChatDetail({ title: "旧标题" }) });
    store.getState().setBatchKickHours(7);
    jest.advanceTimersByTime(MINI_APP_BATCH_KICK_WINDOW_DEBOUNCE_MS);
    await flushUntil((): boolean => store.getState().loadingWindowJoined);
    await detailEntered1.promise;

    // 期间切群使 reqId / selectedChatId 失配 -> 丢弃迟到响应。
    store.setState({ selectedChatId: -2002 });
    detailGate1.resolve(jsonRes({ detail: makeChatDetail({ chatId: -1001, title: "迟到详情" }) }));
    await flushUntil((): boolean => store.getState().chatDetail?.title === "旧标题");
    expect(store.getState().chatDetail?.title).toBe("旧标题");

    // 窗口刷新抛普通错误 -> 复位 loadingWindowJoined 并以 Toast 提示。
    routeFixture.route("GET /api/chats/detail", (): Response =>
      jsonRes({ error: "DETAIL_READ_FAILED" }, 500)
    );
    store.setState({ selectedChatId: -1001, chatDetail: makeChatDetail() });
    store.getState().setBatchKickHours(8);
    jest.advanceTimersByTime(MINI_APP_BATCH_KICK_WINDOW_DEBOUNCE_MS);
    await flushUntil((): boolean => !store.getState().loadingWindowJoined);
    expect(useMiniAppStore.getState().toastText).toContain("DETAIL_READ_FAILED");

    // 窗口刷新在途期间切换 selectedChatId 制造过时上下文，收到 401 后仍转发鉴权重定向。
    const detailGate2: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
    const detailEntered2: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    routeFixture.route("GET /api/chats/detail", (): Promise<Response> => {
      detailEntered2.resolve();
      return detailGate2.promise;
    });
    store.getState().setBatchKickHours(9);
    jest.advanceTimersByTime(MINI_APP_BATCH_KICK_WINDOW_DEBOUNCE_MS);
    await detailEntered2.promise;

    // 在途请求尚未返回时切换 selectedChatId，再返回 401 以覆盖过期分支的鉴权错误转发。
    store.setState({ selectedChatId: -9999 });
    detailGate2.resolve(jsonRes({ code: "PASSWORD_REQUIRED", error: "SESSION_EXPIRED" }, 401));
    await flushUntil((): boolean => useMiniAppStore.getState().gateState === "password");
    expect(useMiniAppStore.getState().gateState).toBe("password");

    // 4. toggleFeature：在途期间用户退出到列表（selectedChatId=null）且结果 removedFromList=true -> 自动重载列表；异常路径同样复位并通知。
    routeFixture.install({ unlocked: true });
    let listReloadCalls: number = 0;
    routeFixture.route("GET /api/chats", (): Response => {
      listReloadCalls += 1;
      return jsonRes({ items: [] });
    });
    const toggleGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
    const toggleEntered: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    routeFixture.route("POST /api/chats/feature", (): Promise<Response> => {
      toggleEntered.resolve();
      return toggleGate.promise;
    });
    store.setState({ selectedChatId: -1001, chatDetail: makeChatDetail() });
    const togglePending: Promise<void> = store.getState().toggleFeature("aiChat", false);
    await flushUntil((): boolean => store.getState().togglingFeature === "aiChat");
    await toggleEntered.promise;
    store.setState({ selectedChatId: null });
    toggleGate.resolve(
      jsonRes({
        ok: true,
        removedFromList: true,
        message: "CHAT_INIT_DISABLED",
        feature: "aiChat",
        detail: null,
      })
    );
    await resolveWithFakeTimers(togglePending, MINI_APP_MIN_LOADING_MS + 20);
    await flushFakeTimersUntil((): boolean => listReloadCalls === 1, MINI_APP_MIN_LOADING_MS + 20);
    expect(store.getState().togglingFeature).toBeNull();

    routeFixture.route("POST /api/chats/feature", (): Response =>
      jsonRes({ error: "TOGGLE_BOOM" }, 500)
    );
    store.setState({ selectedChatId: -1001, chatDetail: makeChatDetail() });
    await resolveWithFakeTimers(
      store.getState().toggleFeature("aiChat", true),
      MINI_APP_MIN_LOADING_MS + 20
    );
    expect(store.getState().togglingFeature).toBeNull();
    expect(useMiniAppStore.getState().toastText).toContain("TOGGLE_BOOM");

    // 5. runBatchKick：确认窗期间切换群导致早退；在途期间退回列表且返回 notInitialized 重载列表；接口抛错复位。
    store.setState({ selectedChatId: -1001, chatDetail: makeChatDetail(), batchKickHours: 3 });
    let kickCalls: number = 0;
    const kickGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
    routeFixture.route("POST /api/chats/batch-kick", (): Promise<Response> => {
      kickCalls += 1;
      return kickGate.promise;
    });
    const staleConfirmKick: Promise<void> = store.getState().runBatchKick();
    expect(useMiniAppStore.getState().confirmModal).not.toBeNull();
    store.setState({ selectedChatId: -2002 });
    useMiniAppStore.getState().resolveConfirm(true);
    await staleConfirmKick;
    expect(kickCalls).toBe(0);

    store.setState({ selectedChatId: -1001, chatDetail: makeChatDetail() });
    const removedKick: Promise<void> = store.getState().runBatchKick();
    useMiniAppStore.getState().resolveConfirm(true);
    await flushUntil((): boolean => kickCalls === 1);
    store.setState({ selectedChatId: null });
    const listBeforeKick: number = listReloadCalls;
    kickGate.resolve(
      jsonRes({
        ok: false,
        outcome: "notInitialized",
        hours: 3,
        recordCount: 0,
        message: "CHAT_NOT_INITIALIZED",
        detail: null,
      })
    );
    await removedKick;
    await flushFakeTimersUntil(
      (): boolean => listReloadCalls === listBeforeKick + 1,
      MINI_APP_MIN_LOADING_MS + 20
    );
    expect(store.getState().batchKickSubmitting).toBeFalse();

    routeFixture.route("POST /api/chats/batch-kick", (): Response =>
      jsonRes({ error: "BATCH_KICK_NET_ERR" }, 500)
    );
    store.setState({ selectedChatId: -1001, chatDetail: makeChatDetail() });
    const errKick: Promise<void> = store.getState().runBatchKick();
    useMiniAppStore.getState().resolveConfirm(true);
    await errKick;
    expect(store.getState().batchKickSubmitting).toBeFalse();
    expect(useMiniAppStore.getState().toastText).toContain("BATCH_KICK_NET_ERR");

    // 6. pollRunningBatchKick：非运行态早退、同代次并发去重、完成态汇总通知。
    store.setState({ selectedChatId: null, chatDetail: null });
    await store.getState().pollRunningBatchKick();

    const completion = {
      hours: 3,
      recordCount: 4,
      scanned: 4,
      kicked: 3,
      absent: 0,
      protected: 0,
      blocked: 0,
      forbidden: 1,
      failed: 0,
      aborted: false,
      unmanaged: false,
      completedAt: Date.now(),
    } as const;
    let pollCalls: number = 0;
    const pollGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
    routeFixture.route("GET /api/chats/detail", (): Promise<Response> => {
      pollCalls += 1;
      return pollGate.promise;
    });
    store.setState({
      selectedChatId: -1001,
      chatDetail: makeChatDetail({ batchKickRunning: true }),
      batchKickSubmitting: false,
    });
    const pollA: Promise<void> = store.getState().pollRunningBatchKick();
    const pollB: Promise<void> = store.getState().pollRunningBatchKick();
    await flushUntil((): boolean => pollCalls === 1);
    pollGate.resolve(
      jsonRes({
        detail: makeChatDetail({
          batchKickRunning: false,
          lastBatchKickCompletion: completion,
        }),
      })
    );
    await Promise.allSettled([pollA, pollB]);
    expect(pollCalls).toBe(1);
    expect(store.getState().chatDetail?.batchKickRunning).toBeFalse();
    expect(useMiniAppStore.getState().toastText).toBe(
      zh.chats.batchKickCompletedSummary(completion)
    );
  });
});

describe("store/adBlacklistsPreview.ts 与 libs/storeRequestHelpers.ts 全分支覆盖", () => {
  test("adBlacklistsPreview 覆盖零图包跳过二阶段、失败重试、加载更多追加/保留、切换中止与关闭清理", async () => {
    jest.useFakeTimers();
    const store: MiniAppAdBlacklistsStore = createAdBlacklistsStore();

    // 1. 零图包（hasImage: false）：仅拉取一次 metaOnly=1，跳过二阶段。
    const seenMetaFlags: string[] = [];
    routeFixture.route("GET /api/ad-blacklists/preview", (url: URL): Response => {
      seenMetaFlags.push(url.searchParams.get("metaOnly") ?? "0");
      return jsonRes(
        makePreviewResponse({
          pack: "empty_img_pack",
          hasMore: false,
          items: [
            {
              fileUniqueId: "empty-0",
              emoji: "✨",
              format: "video",
              hasImage: false,
              imageDataUrl: null,
            },
          ],
        })
      );
    });
    await store.getState().openPreview("empty_img_pack");
    expect(seenMetaFlags).toEqual(["1"]);
    expect(store.getState().previewLoadingMeta).toBeFalse();
    expect(store.getState().previewLoadingImages).toBeFalse();
    expect(store.getState().previewData?.pack).toBe("empty_img_pack");

    // 无更多页时 loadMorePreview 静默早退。
    await store.getState().loadMorePreview();
    expect(seenMetaFlags).toEqual(["1"]);

    // 2. 首阶段失败 -> 设置本地化 previewError；随后 retryPreview 走完两阶段加载，再执行 loadMorePreview 成功追加与失败保留。
    let phaseCalls: number = 0;
    routeFixture.route("GET /api/ad-blacklists/preview", (url: URL): Response => {
      phaseCalls += 1;
      const metaOnly: boolean = url.searchParams.get("metaOnly") === "1";
      const offset: number = Number(url.searchParams.get("offset") ?? "0");
      if (phaseCalls === 1) {
        return jsonRes({ error: "PREVIEW_UNAVAILABLE" }, 500);
      }
      if (metaOnly) {
        return jsonRes(makePreviewResponse({ totalCount: 3, offset: 0, nextOffset: 1, hasMore: true }));
      }
      if (offset === 0) {
        return jsonRes(
          makePreviewResponse({
            totalCount: 3,
            offset: 0,
            nextOffset: 1,
            hasMore: true,
            items: [
              {
                fileUniqueId: "file-0",
                emoji: "🔥",
                format: "static",
                hasImage: true,
                imageDataUrl: "data:image/webp;base64,AAA",
              },
            ],
          })
        );
      }
      if (offset === 1) {
        return jsonRes(
          makePreviewResponse({
            totalCount: 3,
            offset: 1,
            nextOffset: 2,
            hasMore: true,
            items: [
              {
                fileUniqueId: "file-1",
                emoji: "🎯",
                format: "static",
                hasImage: true,
                imageDataUrl: "data:image/webp;base64,BBB",
              },
            ],
          })
        );
      }
      return jsonRes({ error: "LOAD_MORE_FAILED" }, 500);
    });

    await store.getState().openPreview("ad_pack");
    expect(store.getState().previewError).toContain("PREVIEW_UNAVAILABLE");
    expect(store.getState().previewLoadingMeta).toBeFalse();

    await resolveWithFakeTimers(
      store.getState().retryPreview(),
      MINI_APP_MIN_LOADING_MS + 20
    );
    expect(store.getState().previewError).toBeNull();
    expect(store.getState().previewData?.items).toHaveLength(1);

    await resolveWithFakeTimers(
      store.getState().loadMorePreview(),
      MINI_APP_MIN_LOADING_MS + 20
    );
    expect(store.getState().previewData?.items).toHaveLength(2);
    expect(store.getState().previewLoadingMore).toBeFalse();

    // 下一页加载失败时保留已加载的 2 项并弹出 danger Toast。
    await resolveWithFakeTimers(
      store.getState().loadMorePreview(),
      MINI_APP_MIN_LOADING_MS + 20
    );
    expect(store.getState().previewData?.items).toHaveLength(2);
    expect(useMiniAppStore.getState().toastTone).toBe("danger");
    expect(useMiniAppStore.getState().toastText).toContain("LOAD_MORE_FAILED");

    // 3. 二阶段缩略图失败 -> 弹出 danger Toast 且保留元数据；closePreview 清空状态且 retryPreview 空目标早退。
    routeFixture.route("GET /api/ad-blacklists/preview", (url: URL): Response => {
      if (url.searchParams.get("metaOnly") === "1") {
        return jsonRes(makePreviewResponse({ hasMore: false }));
      }
      return jsonRes({ error: "IMAGE_FETCH_FAILED" }, 500);
    });
    await resolveWithFakeTimers(
      store.getState().openPreview("ad_pack"),
      MINI_APP_MIN_LOADING_MS + 20
    );
    expect(store.getState().previewLoadingImages).toBeFalse();
    expect(store.getState().previewData?.pack).toBe("ad_pack");
    expect(useMiniAppStore.getState().toastText).toContain("IMAGE_FETCH_FAILED");

    store.getState().closePreview();
    expect(store.getState().previewTarget).toBeNull();
    expect(store.getState().previewData).toBeNull();
    await store.getState().retryPreview();
    expect(store.getState().previewTarget).toBeNull();

    // 4. loadMorePreview 期间 closePreview：中止信号且丢弃迟到返回。
    routeFixture.route("GET /api/ad-blacklists/preview", (): Response =>
      jsonRes(makePreviewResponse({ hasMore: true, nextOffset: 1 }))
    );
    await resolveWithFakeTimers(
      store.getState().openPreview("ad_pack"),
      MINI_APP_MIN_LOADING_MS + 20
    );
    const moreGate: PromiseWithResolvers<Response> = Promise.withResolvers<Response>();
    let moreSignal: AbortSignal | undefined;
    routeFixture.route(
      "GET /api/ad-blacklists/preview",
      (_url: URL, _dec: RequestInit | undefined, rawInit: RequestInit | undefined): Promise<Response> => {
        moreSignal = rawInit?.signal ?? undefined;
        return moreGate.promise;
      }
    );
    const pendingMore: Promise<void> = store.getState().loadMorePreview();
    await flushUntil((): boolean => moreSignal !== undefined);
    store.getState().closePreview();
    expect(moreSignal?.aborted).toBeTrue();
    moreGate.resolve(jsonRes(makePreviewResponse({ offset: 1, hasMore: false })));
    await resolveWithFakeTimers(pendingMore, MINI_APP_MIN_LOADING_MS + 20);
    expect(store.getState().previewData).toBeNull();
  });

  test("createSequencedLoader 与 createClampedPageDeduplicator 覆盖序号作废、过期错误转发及单/多槽去重策略", async () => {
    const staleErrors: unknown[] = [];
    const loader = createSequencedLoader((error: unknown): void => {
      staleErrors.push(error);
    });
    expect(loader.current()).toBe(0);
    const seq1: number = loader.next();
    expect(seq1).toBe(1);
    expect(loader.isCurrent(seq1)).toBeTrue();
    loader.invalidate();
    expect(loader.isCurrent(seq1)).toBeFalse();

    const gateA: PromiseWithResolvers<string> = Promise.withResolvers<string>();
    const gateB: PromiseWithResolvers<string> = Promise.withResolvers<string>();
    const applied: string[] = [];
    const activeErrors: unknown[] = [];
    let finallyCount: number = 0;

    const runA: Promise<boolean> = loader.run<string>({
      silent: true,
      fetcher: (): Promise<string> => gateA.promise,
      onSuccess: (v: string): void => {
        applied.push(v);
      },
      onError: (err: unknown): void => {
        activeErrors.push(err);
      },
      onFinallyCurrent: (): void => {
        finallyCount += 1;
      },
    });
    const runB: Promise<boolean> = loader.run<string>({
      silent: true,
      fetcher: (): Promise<string> => gateB.promise,
      onSuccess: (v: string): void => {
        applied.push(v);
      },
      onError: (err: unknown): void => {
        activeErrors.push(err);
      },
      onFinallyCurrent: (): void => {
        finallyCount += 1;
      },
    });
    gateA.reject(new Error("STALE_ERR"));
    gateB.resolve("LATEST");
    expect(await runA).toBeFalse();
    expect(await runB).toBeTrue();
    expect(applied).toEqual(["LATEST"]);
    expect(activeErrors).toEqual([]);
    expect(staleErrors).toHaveLength(1);
    expect(finallyCount).toBe(1);

    // 单槽模式：失配即清空旧键。
    const single = createClampedPageDeduplicator();
    single.remember("k1");
    expect(single.consume("k2")).toBeFalse();
    expect(single.consume("k1")).toBeFalse();
    single.remember("k1");
    expect(single.consume("k1")).toBeTrue();

    // 多槽模式：重复登记刷新队尾、超容量 FIFO 淘汰最早项、clear 全清。
    const multi = createClampedPageDeduplicator({ maxKeys: 2 });
    multi.remember("a");
    multi.remember("b");
    multi.remember("a");
    multi.remember("c");
    expect(multi.consume("b")).toBeFalse();
    expect(multi.consume("a")).toBeTrue();
    expect(multi.consume("c")).toBeTrue();
    multi.remember("d");
    multi.clear();
    expect(multi.consume("d")).toBeFalse();
  });
});
