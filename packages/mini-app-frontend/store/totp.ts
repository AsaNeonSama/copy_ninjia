import { createStore } from "zustand";
import type { StoreApi } from "zustand";
import {
  deleteMiniAppTotp,
  enableMiniAppTotp,
  fetchMiniAppTotpStatus,
  setupMiniAppTotp,
} from "../api/totp";
import { getMiniAppTranslations } from "../i18n";
import { errorMessage } from "../libs/errorMessage";
import { waitMinimumLoadingDuration } from "../libs/loading";
import { createSequencedLoader } from "../libs/storeRequestHelpers";
import type { SequencedLoader } from "../libs/storeRequestHelpers";
import type {
  MiniAppTotpMutationResponse,
  MiniAppTotpSetupResponse,
  MiniAppTotpStatusView,
} from "../types/miniAppTotp";
import { notifyMiniAppIfAuthError, useMiniAppStore } from "./app";

/** `TotpPage` 验证器管理的状态与动作接口。 */
export interface MiniAppTotpStoreState {
  /** 最近一次拉取的验证器状态摘要。 */
  readonly totpStatus: Readonly<MiniAppTotpStatusView> | null;
  /** 待确认绑定的新密钥与二维码（未在绑定流程中时为 `null`）。 */
  readonly setupData: Readonly<MiniAppTotpSetupResponse> | null;
  /** 6 位动态码输入框当前值。 */
  readonly codeInput: string;
  /** 是否有生成、绑定或删除操作在进行。 */
  readonly busy: boolean;
  /** 是否正在拉取验证器状态。 */
  readonly loadingStatus: boolean;

  /** 拉取验证器状态并同步根 store 的登录模式；只采纳最后一次发起的请求结果。 */
  readonly loadTotpStatus: () => Promise<void>;
  /** 生成新的待确认密钥与二维码，进入绑定流程。 */
  readonly startSetup: () => Promise<void>;
  /** 更新动态码输入框（调用方先过滤为最多 6 位数字）。 */
  readonly setCodeInput: (value: string) => void;
  /** 退出绑定流程并清空输入。 */
  readonly cancelSetup: () => void;
  /** 校验 6 位动态码并激活或替换验证器，成功提交时推进状态请求序号作废在途 `loadTotpStatus` 并同步根 store 的登录模式；服务端回报待绑定密钥已作废（`TOTP_SETUP_EXPIRED`）时收起二维码与输入。 */
  readonly verifyEnable: () => Promise<void>;
  /** 确认后删除验证器、推进状态请求序号作废在途 `loadTotpStatus` 并恢复密码登录。 */
  readonly deleteTotp: () => Promise<void>;
  /** 卸载组件时作废在途验证器状态查询。 */
  readonly dispose: () => void;
}

/** 一个 `TotpPage` 实例独占的状态仓库。 */
export type MiniAppTotpStore = StoreApi<MiniAppTotpStoreState>;

/**
 * 创建 `TotpPage` 的状态仓库；组件挂载时创建、卸载即丢弃，生命周期与组件实例一致。
 *
 * @returns 新的验证器管理仓库
 */
export function createTotpStore(): MiniAppTotpStore {
  return createStore<MiniAppTotpStoreState>()(
    (
      set: (partial: Partial<MiniAppTotpStoreState>) => void,
      get: () => MiniAppTotpStoreState
    ): MiniAppTotpStoreState => {
      const statusLoader: Readonly<SequencedLoader> = createSequencedLoader(
        notifyMiniAppIfAuthError
      );

      return {
        totpStatus: null,
        setupData: null,
        codeInput: "",
        busy: false,
        loadingStatus: true,

        loadTotpStatus: async (): Promise<void> => {
          await statusLoader.run<Readonly<MiniAppTotpStatusView>>({
            onStart: (): void => {
              set({ loadingStatus: true });
            },
            fetcher: fetchMiniAppTotpStatus,
            onSuccess: (next: Readonly<MiniAppTotpStatusView>): void => {
              set({ totpStatus: next, loadingStatus: false });
              useMiniAppStore
                .getState()
                .setAuthMode(next.enabled ? "totp" : "password");
            },
            onError: (error: unknown): void => {
              set({ loadingStatus: false });
              useMiniAppStore.getState().notify(errorMessage(error), "info", error);
            },
          });
        },

        startSetup: async (): Promise<void> => {
          if (get().busy) return;
          const startedAt: number = Date.now();
          set({ busy: true });
          try {
            const res: Readonly<MiniAppTotpSetupResponse> = await setupMiniAppTotp();
            await waitMinimumLoadingDuration(startedAt);
            set({ setupData: res, codeInput: "", busy: false });
          } catch (error: unknown) {
            await waitMinimumLoadingDuration(startedAt);
            set({ busy: false });
            useMiniAppStore.getState().notify(errorMessage(error), "info", error);
          } finally {
            if (get().busy) {
              set({ busy: false });
            }
          }
        },

        setCodeInput: (value: string): void => {
          set({ codeInput: value });
        },

        cancelSetup: (): void => {
          set({ setupData: null, codeInput: "" });
        },

        verifyEnable: async (): Promise<void> => {
          if (get().busy) return;
          const trimmed: string = get().codeInput.trim();
          if (!/^\d{6}$/u.test(trimmed)) {
            useMiniAppStore.getState().notify(
              getMiniAppTranslations(useMiniAppStore.getState().language).gate.totpEmptyHint
            );
            return;
          }
          const startedAt: number = Date.now();
          set({ busy: true });
          try {
            const res: Readonly<MiniAppTotpMutationResponse> =
              await enableMiniAppTotp(trimmed);
            statusLoader.invalidate();
            await waitMinimumLoadingDuration(startedAt);
            statusLoader.invalidate();
            set({
              totpStatus: res.status,
              setupData: null,
              codeInput: "",
              busy: false,
              loadingStatus: false,
            });
            useMiniAppStore
              .getState()
              .setAuthMode(res.status.enabled ? "totp" : "password");
            useMiniAppStore.getState().notify(res.message, "info", res);
          } catch (error: unknown) {
            await waitMinimumLoadingDuration(startedAt);
            const message: string = errorMessage(error);
            set(
              message === "TOTP_SETUP_EXPIRED"
                ? { busy: false, loadingStatus: false, setupData: null, codeInput: "" }
                : { busy: false, loadingStatus: false }
            );
            useMiniAppStore.getState().notify(message, "info", error);
          } finally {
            if (get().busy || get().loadingStatus) {
              set({ busy: false, loadingStatus: false });
            }
          }
        },

        deleteTotp: async (): Promise<void> => {
          if (get().busy) return;
          const confirmed: boolean = await useMiniAppStore
            .getState()
            .requestConfirm(
              getMiniAppTranslations(useMiniAppStore.getState().language).totp.confirmDeleteTotp,
              "danger"
            );
          if (!confirmed || get().busy) return;
          const prevStatus: Readonly<MiniAppTotpStatusView> | null = get().totpStatus;
          statusLoader.invalidate();
          const startedAt: number = Date.now();
          set({ busy: true, loadingStatus: true, totpStatus: null });
          try {
            const res: Readonly<MiniAppTotpMutationResponse> =
              await deleteMiniAppTotp();
            statusLoader.invalidate();
            await waitMinimumLoadingDuration(startedAt);
            statusLoader.invalidate();
            set({
              totpStatus: res.status,
              setupData: null,
              codeInput: "",
              busy: false,
              loadingStatus: false,
            });
            useMiniAppStore.getState().setAuthMode("password");
            useMiniAppStore.getState().notify(res.message, "info", res);
          } catch (error: unknown) {
            await waitMinimumLoadingDuration(startedAt);
            set({ totpStatus: prevStatus, busy: false, loadingStatus: false });
            useMiniAppStore.getState().notify(errorMessage(error), "info", error);
          } finally {
            if (get().busy || get().loadingStatus) {
              set({ busy: false, loadingStatus: false });
            }
          }
        },

        dispose: (): void => {
          statusLoader.invalidate();
        },
      };
    }
  );
}
