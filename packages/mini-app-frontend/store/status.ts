import { createStore } from "zustand";
import type { StoreApi } from "zustand";
import {
  classifyMiniAppAuthError,
  isSuppressedStaleMiniAppAuthError,
} from "../api/authError";
import { fetchMiniAppMood } from "../api/mood";
import { switchMiniAppMood } from "../api/moodSwitch";
import { fetchMiniAppStatus } from "../api/status";
import {
  MINI_APP_STATUS_POLL_INTERVAL_MS,
  MINI_APP_STATUS_SNAPSHOT_HOLD_AFTER_TOGGLE_MS,
} from "../consts/miniApp/ui";
import { STATUS_QUAD_HISTORY_MAX } from "../consts/statusMosaic";
import { extractServerNoticeParams, getMiniAppTranslations } from "../i18n";
import { errorMessage } from "../libs/errorMessage";
import { waitMinimumLoadingDuration } from "../libs/loading";
import { generateStatusQuadMosaic } from "../libs/statusQuadMosaic";
import { isMiniAppForeground, subscribeMiniAppForeground } from "../libs/telegram";
import type {
  MiniAppMoodMutationResult,
  MiniAppMoodView,
  MiniAppStatusView,
} from "../types/miniApp/status";
import type { StatusQuadMosaicLayout } from "../types/statusMosaic";
import { notifyMiniAppIfAuthError, useMiniAppStore } from "./app";

/** `StatusPage` 实时状态看板的状态与动作接口。 */
export interface MiniAppStatusStoreState {
  /** 最近一次成功拉取的运行状态快照。 */
  readonly status: MiniAppStatusView | null;
  /** 是否处于挂载后的首次加载中。 */
  readonly loading: boolean;
  /** 是否处于手动刷新中。 */
  readonly refreshing: boolean;
  /** 最近一次拉取失败的错误说明（成功后清空）。 */
  readonly errorText: string | null;
  /** 各子系统折叠面板的展开状态表（默认全部收起）。 */
  readonly expandedCapKeys: Readonly<Record<string, boolean>>;
  /** 当前全局生效的 AI 情绪名（未激活或不可用时为 `null`）。 */
  readonly currentMood: string | null;
  /** 是否正在请求切换全局 AI 情绪。 */
  readonly switchingMood: boolean;
  /** 当前页面进入或手动刷新周期生效的四象限随机折线拼块布局（骨架屏与加载完成态共享，后台轮询期间保持不变）。 */
  readonly quadMosaic: Readonly<StatusQuadMosaicLayout>;
  /** 最近若干轮已生效的四象限随机折线拼块布局历史（按时间升序，最多保留 `STATUS_QUAD_HISTORY_MAX` 条，供手动刷新排重与位移校验）。 */
  readonly quadMosaicHistory: readonly Readonly<StatusQuadMosaicLayout>[];

  /**
   * 查询当前全局 AI 情绪（只采纳最后一次情绪查询或切换的结果；异常不影响主状态看板）。
   * 首次加载或手动刷新的状态请求仍在途时先暂存结果，待状态结算时一并提交；其余时机直接写入。
   */
  readonly loadMood: () => Promise<void>;
  /**
   * 拉取状态快照；只采纳最后一次发起的请求结果，成功时通知根 store 状态已就绪，并在结算时合并提交暂存情绪与加载标志。
   * 手动刷新（`showErrorToast`）时基于 `quadMosaicHistory` 重抽不与最近历史重复且位移达标的 `quadMosaic`、追加更新滑动历史窗口，并在首次加载或手动刷新时保证骨架屏最短展示时长，同时重查情绪并以 Toast 报错；后台轮询（`showErrorToast === false`）在手动刷新进行中时直接跳过以避免提前清除 `refreshing`，否则保持现有 `quadMosaic` 与 `quadMosaicHistory` 不变。
   * 成功取得的快照若落在 `toggleCapability` 开启的暂缓时段内，等该时段结束后再写入；被新会话取代的滞后旧令牌鉴权错误不写入 `errorText`。
   */
  readonly loadStatus: (showErrorToast: boolean) => Promise<void>;
  /**
   * 开始前台轮询：前台时立即拉取一次，每次响应结算后间隔 `MINI_APP_STATUS_POLL_INTERVAL_MS` 再拉；
   * 页面隐藏或 Mini App 被最小化时不再排期，回到前台且无排期与在途请求时立即补拉。重复调用先清理旧轮询。
   */
  readonly startPolling: () => void;
  /** 停止轮询、注销前台状态订阅并推进状态与情绪请求序号以作废在途读取（供页面卸载清理使用）。 */
  readonly stopPolling: () => void;
  /**
   * 切换指定子系统折叠面板的展开状态，并开启 `MINI_APP_STATUS_SNAPSHOT_HOLD_AFTER_TOGGLE_MS` 的快照暂缓窗口（连续切换以最后一次为准）。
   */
  readonly toggleCapability: (capKey: string) => void;
  /** 重抽全局 AI 情绪并以 Toast 回报结果（在途时忽略重入）；切换成功后推进情绪序号以作废更早发起的在途情绪查询。 */
  readonly switchMood: () => Promise<void>;
}

/** 一个 `StatusPage` 实例独占的状态仓库。 */
export type MiniAppStatusStore = StoreApi<MiniAppStatusStoreState>;

/**
 * 创建 `StatusPage` 的状态仓库；组件挂载时创建、卸载即丢弃，生命周期与组件实例一致。
 *
 * @returns 新的实时状态看板仓库
 */
export function createStatusStore(): MiniAppStatusStore {
  return createStore<MiniAppStatusStoreState>()(
    (
      set: (partial: Partial<MiniAppStatusStoreState>) => void,
      get: () => MiniAppStatusStoreState
    ): MiniAppStatusStoreState => {
      let hasSnapshot: boolean = false;
      let requestSeq: number = 0;
      let moodReqSeq: number = 0;
      let skeletonLoadReqId: number = 0;
      let hasPendingMood: boolean = false;
      let pendingMood: string | null = null;
      let pollGeneration: number = 0;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let pollInFlight: boolean = false;
      let unsubscribeForeground: (() => void) | null = null;
      let snapshotHoldUntilMs: number = 0;

      const waitSnapshotHold = async (): Promise<void> => {
        let remainingMs: number = Math.round(snapshotHoldUntilMs - performance.now());
        while (remainingMs > 0) {
          const delayMs: number = remainingMs;
          await new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, delayMs);
          });
          remainingMs = Math.round(snapshotHoldUntilMs - performance.now());
        }
      };

      const clearPollTimer = (): void => {
        if (pollTimer !== null) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
      };

      const clearPollingLoop = (): void => {
        pollGeneration += 1;
        pollInFlight = false;
        clearPollTimer();
        unsubscribeForeground?.();
        unsubscribeForeground = null;
      };

      const pollOnce = async (generation: number): Promise<void> => {
        pollInFlight = true;
        await get().loadStatus(false);
        if (generation !== pollGeneration) return;
        pollInFlight = false;
        if (!isMiniAppForeground()) return;
        pollTimer = setTimeout((): void => {
          pollTimer = null;
          void pollOnce(generation);
        }, MINI_APP_STATUS_POLL_INTERVAL_MS);
      };

      const onForegroundChange = (): void => {
        if (!isMiniAppForeground()) {
          clearPollTimer();
          return;
        }
        if (pollTimer === null && !pollInFlight) {
          void pollOnce(pollGeneration);
        }
      };

      const initialMosaic: StatusQuadMosaicLayout = generateStatusQuadMosaic();

      return {
        status: null,
        loading: true,
        refreshing: false,
        errorText: null,
        expandedCapKeys: {},
        currentMood: null,
        switchingMood: false,
        quadMosaic: initialMosaic,
        quadMosaicHistory: [initialMosaic],

        loadMood: async (): Promise<void> => {
          const reqId: number = ++moodReqSeq;
          try {
            const moodView: MiniAppMoodView = await fetchMiniAppMood();
            if (reqId !== moodReqSeq) {
              return;
            }
            const nextMood: string | null =
              moodView.available && moodView.currentMood !== null
                ? moodView.currentMood
                : null;
            if (skeletonLoadReqId !== 0) {
              pendingMood = nextMood;
              hasPendingMood = true;
              return;
            }
            set({ currentMood: nextMood });
          } catch (error: unknown) {
            // 会话失效或锁定时立即通知根仓库锁定控制台，其余情绪查询异常不阻塞主状态看板。
            notifyMiniAppIfAuthError(error);
          }
        },

        loadStatus: async (showErrorToast: boolean): Promise<void> => {
          if (!showErrorToast && get().refreshing) {
            return;
          }
          const reqId: number = ++requestSeq;
          const startedAt: number = Date.now();
          const shouldWaitMin: boolean = showErrorToast || !hasSnapshot;
          if (shouldWaitMin) {
            skeletonLoadReqId = reqId;
          }
          if (showErrorToast) {
            const prevHistory: readonly Readonly<StatusQuadMosaicLayout>[] =
              get().quadMosaicHistory;
            const nextMosaic: StatusQuadMosaicLayout = generateStatusQuadMosaic({
              previousHistory: prevHistory,
            });
            set({
              refreshing: true,
              quadMosaic: nextMosaic,
              quadMosaicHistory: [...prevHistory, nextMosaic].slice(
                -STATUS_QUAD_HISTORY_MAX
              ),
            });
            void get().loadMood();
          }
          try {
            const next: MiniAppStatusView = await fetchMiniAppStatus();
            if (shouldWaitMin) {
              await waitMinimumLoadingDuration(startedAt);
            }
            await waitSnapshotHold();
            if (reqId !== requestSeq) {
              return;
            }
            hasSnapshot = true;
            skeletonLoadReqId = 0;
            const nextMood: string | null = hasPendingMood ? pendingMood : get().currentMood;
            hasPendingMood = false;
            set({
              status: next,
              currentMood: nextMood,
              errorText: null,
              loading: false,
              ...(showErrorToast ? { refreshing: false } : {}),
            });
            useMiniAppStore.getState().setStatusReady(true);
          } catch (error: unknown) {
            if (shouldWaitMin) {
              await waitMinimumLoadingDuration(startedAt);
            }
            if (reqId !== requestSeq) {
              notifyMiniAppIfAuthError(error);
              return;
            }
            skeletonLoadReqId = 0;
            const rawMessage: string = errorMessage(error);
            const nextMood: string | null = hasPendingMood ? pendingMood : get().currentMood;
            hasPendingMood = false;
            if (isSuppressedStaleMiniAppAuthError(rawMessage, error)) {
              set({
                currentMood: nextMood,
                loading: false,
                ...(showErrorToast ? { refreshing: false } : {}),
              });
              return;
            }
            const localized: string = getMiniAppTranslations(
              useMiniAppStore.getState().language
            ).serverNotice(rawMessage, extractServerNoticeParams(error));
            set({
              currentMood: nextMood,
              errorText: localized,
              loading: false,
              ...(showErrorToast ? { refreshing: false } : {}),
            });
            if (showErrorToast || classifyMiniAppAuthError(rawMessage, error) !== null) {
              useMiniAppStore.getState().notify(rawMessage, "info", error);
            }
          }
        },

        startPolling: (): void => {
          clearPollingLoop();
          unsubscribeForeground = subscribeMiniAppForeground(onForegroundChange);
          if (isMiniAppForeground()) {
            void pollOnce(pollGeneration);
          }
        },

        stopPolling: (): void => {
          clearPollingLoop();
          requestSeq += 1;
          moodReqSeq += 1;
          skeletonLoadReqId = 0;
          hasPendingMood = false;
        },

        toggleCapability: (capKey: string): void => {
          const prev: Readonly<Record<string, boolean>> = get().expandedCapKeys;
          set({ expandedCapKeys: { ...prev, [capKey]: prev[capKey] !== true } });
          snapshotHoldUntilMs =
            performance.now() + MINI_APP_STATUS_SNAPSHOT_HOLD_AFTER_TOGGLE_MS;
        },

        switchMood: async (): Promise<void> => {
          if (get().switchingMood) {
            return;
          }
          const startedAt: number = Date.now();
          set({ switchingMood: true });
          try {
            const result: MiniAppMoodMutationResult = await switchMiniAppMood();
            const switchSeq: number =
              result.ok && result.currentMood !== null ? ++moodReqSeq : -1;
            if (switchSeq !== -1) {
              hasPendingMood = false;
            }
            await waitMinimumLoadingDuration(startedAt);
            if (result.ok && result.currentMood !== null && switchSeq === moodReqSeq) {
              hasPendingMood = false;
              set({ currentMood: result.currentMood, switchingMood: false });
            } else {
              set({ switchingMood: false });
            }
            useMiniAppStore.getState().notify(result.message, "info", result);
          } catch (error: unknown) {
            await waitMinimumLoadingDuration(startedAt);
            set({ switchingMood: false });
            const message: string = errorMessage(error);
            useMiniAppStore.getState().notify(message, "info", error);
          }
        },
      };
    }
  );
}
