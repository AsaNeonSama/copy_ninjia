import { createStore } from "zustand";
import type { StoreApi } from "zustand";
import { fetchMiniAppChatDetail, fetchMiniAppChats } from "../api/chats";
import {
  MINI_APP_BATCH_KICK_DEFAULT_HOURS,
  MINI_APP_CHATS_DEFAULT_PAGE_SIZE,
} from "../consts/miniApp/chats";
import { errorMessage } from "../libs/errorMessage";
import { waitMinimumLoadingDuration } from "../libs/loading";
import type {
  MiniAppChatDetail,
  MiniAppChatSummary,
  MiniAppChatTargetKind,
  MiniAppChatTargetsView,
  MiniAppFeatureKey,
  MiniAppTranslateLanguage,
} from "../types/miniApp/chats";
import type {
  MiniAppIdentityAddMode,
  MiniAppPickerSubjectKind,
} from "../types/miniApp/identities";
import { notifyMiniAppIfAuthError, useMiniAppStore } from "./app";
import { createChatMutationActions } from "./chatMutationActions";
import type { MiniAppChatMutationBundle } from "./chatMutationActions";
import { createChatTargetsActions } from "./chatTargetsActions";
import { createMiniAppNativePickerController } from "./nativePicker";
import type { MiniAppNativePickerController } from "./nativePicker";

/** `ChatsPage` 受管群列表与群详情的状态与动作接口。 */
export interface MiniAppChatsStoreState {
  /** 已启用 `/init` 的受管群摘要列表。 */
  readonly chats: readonly Readonly<MiniAppChatSummary>[];
  /** 是否正在加载群列表。 */
  readonly loadingList: boolean;
  /** 当前打开详情的群 ID（列表视图时为 `null`）。 */
  readonly selectedChatId: number | null;
  /** 当前打开的群详情快照。 */
  readonly chatDetail: MiniAppChatDetail | null;
  /** 是否正在加载群详情。 */
  readonly loadingDetail: boolean;
  /** 是否展开群详情顶部的「Bot 拥有以下 N 项管理员权限」标签列表（默认折叠为 `false`）。 */
  readonly botPermsExpanded: boolean;
  /** 正在切换的功能开关键（无切换时为 `null`）。 */
  readonly togglingFeature: MiniAppFeatureKey | null;
  /** 当前选中的 `/batch_kick` 回溯小时数（`1..24`）。 */
  readonly batchKickHours: number;
  /** 是否正在防抖或请求当前回溯时间窗口的实时进群人数。 */
  readonly loadingWindowJoined: boolean;
  /** 是否正在提交 `/batch_kick` 批量清理请求。 */
  readonly batchKickSubmitting: boolean;
  /** 是否正在展开群详情顶部「目标与问答」下拉菜单。 */
  readonly targetsMenuOpen: boolean;
  /** 当前打开的目标管理弹窗类别（未打开时为 `null`）。 */
  readonly activeTargetsModal: MiniAppChatTargetKind | null;
  /** 当前群的问答对、追着删目标与追着翻目标清单快照。 */
  readonly chatTargets: MiniAppChatTargetsView | null;
  /** 是否正在拉取目标管理清单。 */
  readonly loadingTargets: boolean;
  /**
   * 是否正在提交问答对、追着删目标或追着翻目标的增删请求，或正在预备 Telegram 原生选择器；
   * 作为目标写操作的互斥标记，只由发起方在结束时清除，切群、关闭详情与关闭弹窗均不重置。
   */
  readonly mutatingTargets: boolean;
  /** 正在预备 Telegram 原生选择器的模式键（`"users"` 或 `"channel"`；未预备时为 `null`）。 */
  readonly preparingPickerMode: MiniAppPickerSubjectKind | null;
  /** 是否展开问答对的触发问题与自动回答编辑面板（默认收起为 `false`）。 */
  readonly qaEditorOpen: boolean;
  /** 是否展开删发言目标或翻译目标的三选一添加面板（默认收起为 `false`）。 */
  readonly targetAddMenuOpen: boolean;
  /** 是否展开删发言目标或翻译目标按数字 ID 添加的内联输入框（默认收起为 `false`）。 */
  readonly targetIdFormOpen: boolean;
  /** 问答对表单的问题输入框内容。 */
  readonly qaQuestionInput: string;
  /** 问答对表单的答案输入框内容。 */
  readonly qaAnswerInput: string;
  /**
   * 「填入编辑」载入表单时的原问题；收起表单、保存成功或切换群而清空表单输入时一并置回 `null`。
   * 问题输入改得与它不同时，保存会按「同名覆盖」规则新增另一条问答对、原问答对保留，表单据此展示提示。
   */
  readonly qaEditSourceQuestion: string | null;
  /** 删发言目标输入框内容。 */
  readonly deleteTargetInput: string;
  /** 翻译目标输入框内容。 */
  readonly translateTargetInput: string;
  /** 翻译目标选中的目标语言。 */
  readonly translateLanguageInput: MiniAppTranslateLanguage;
  /** 是否展开翻译目标语言选择下拉菜单（默认收起为 `false`）。 */
  readonly translateLangMenuOpen: boolean;
  /** 是否正在查看当前群的热发言记录。 */
  readonly viewingMessages: boolean;
  /** 群列表当前页码（从 1 开始，渲染时夹到有效范围）。 */
  readonly chatPage: number;
  /** 群列表每页条数。 */
  readonly chatPageSize: number;

  /** 拉取群列表；只采纳最后一次发起的请求结果，成功提交返回 `true`，被覆盖或失败返回 `false`。 */
  readonly loadChatList: () => Promise<boolean>;
  /** 拉取指定群详情；只采纳最后一次发起的请求结果。 */
  readonly loadDetail: (chatId: number) => Promise<void>;
  /** 打开指定群的详情视图并加载详情；处于原生选择器预备期时同步中止预备。 */
  readonly selectChat: (chatId: number) => void;
  /** 关闭详情回到列表并重新加载群列表；处于原生选择器预备期时同步中止预备。 */
  readonly closeDetail: () => void;
  /** 进入当前群的热发言记录视图；处于原生选择器预备期时同步中止预备。 */
  readonly openMessages: () => void;
  /** 从热发言记录返回详情视图并重新加载详情。 */
  readonly closeMessages: () => void;
  /** 展开或收起群详情顶部的 Bot 管理员权限标签面板。 */
  readonly toggleBotPerms: () => void;
  /** 展开或收起群详情顶部的「目标与问答」下拉菜单。 */
  readonly toggleTargetsMenu: () => void;
  /** 关闭「目标与问答」下拉菜单。 */
  readonly closeTargetsMenu: () => void;
  /** 打开指定类别的目标管理弹窗；当前群已持有缓存清单时静默校验更新，未缓存时进入加载骨架态；处于原生选择器预备期时同步中止预备。 */
  readonly openTargetsModal: (kind: MiniAppChatTargetKind) => void;
  /** 在已打开的目标管理弹窗内切换类别标签并收起问答编辑器及目标添加菜单；处于原生选择器预备期时同步中止预备。 */
  readonly switchTargetsModalTab: (kind: MiniAppChatTargetKind) => void;
  /** 关闭目标管理弹窗；处于原生选择器预备期时同步中止预备。 */
  readonly closeTargetsModal: () => void;
  /** 拉取当前群的目标管理清单；传 `silent = true` 时保留现有列表静默刷新，不置 `loadingTargets`。 */
  readonly loadChatTargets: (silent?: boolean) => Promise<void>;
  /** 展开问答对的触发问题与自动回答编辑面板。 */
  readonly openQaEditor: () => void;
  /** 收起问答对编辑面板并清空输入框。 */
  readonly closeQaEditor: () => void;
  /** 校验当前目标面板前置条件（缺权限或未开翻译时发出警告提示），展开三选一添加面板并收起翻译语言菜单。 */
  readonly openTargetAddMenu: () => void;
  /** 收起删发言目标或翻译目标的三选一添加面板与内联表单；处于原生选择器预备期时同步中止预备。 */
  readonly closeTargetAddMenu: () => void;
  /** 选择删发言目标或翻译目标添加方式：按 ID 时展开/收起内联表单，按联系人或频道时唤起 Telegram 原生选择器。 */
  readonly selectTargetAddMode: (mode: MiniAppIdentityAddMode) => void;
  /** 更新问答对表单的问题输入。 */
  readonly setQaQuestionInput: (value: string) => void;
  /** 更新问答对表单的答案输入。 */
  readonly setQaAnswerInput: (value: string) => void;
  /** 将一条现有问答对填入表单供修改，并记下原问题供改动问题时提示。 */
  readonly fillQaPairForEdit: (q: string, a: string) => void;
  /** 更新删发言目标输入框内容。 */
  readonly setDeleteTargetInput: (value: string) => void;
  /** 更新翻译目标输入框内容。 */
  readonly setTranslateTargetInput: (value: string) => void;
  /** 更新翻译目标语言选择并收起语言下拉菜单。 */
  readonly setTranslateLanguageInput: (language: MiniAppTranslateLanguage) => void;
  /** 展开或收起翻译目标语言选择下拉菜单。 */
  readonly toggleTranslateLangMenu: () => void;
  /** 收起翻译目标语言选择下拉菜单。 */
  readonly closeTranslateLangMenu: () => void;
  /** 提交保存当前表单中的问答对。 */
  readonly submitQaPair: () => Promise<void>;
  /** 弹出确认后删除指定问题的问答对。 */
  readonly removeQaPair: (q: string) => Promise<void>;
  /** 提交新增删发言目标。 */
  readonly submitDeleteTarget: () => Promise<void>;
  /** 弹出确认后移除指定 ID 的删发言目标。 */
  readonly removeDeleteTarget: (targetId: number) => Promise<void>;
  /** 提交新增或更新翻译目标。 */
  readonly submitTranslateTarget: () => Promise<void>;
  /** 弹出确认后移除指定 ID 的翻译目标。 */
  readonly removeTranslateTarget: (targetId: number) => Promise<void>;
  /**
   * 切换当前群的单项功能开关（关闭 `/init` 前先弹出确认，请求期间保持对应功能行骨架屏最短展示时长）。
   * 响应返回时若用户已切到其他群则仅提示结果、不改写当前详情；停在群列表且该群已移出时刷新列表。
   * 该群移出列表需要重载时，仅在重载成功后提示结果；鉴权门禁已关闭时不提示。
   */
  readonly toggleFeature: (feature: MiniAppFeatureKey, enabled: boolean) => Promise<void>;
  /** 更新 `/batch_kick` 回溯小时数（夹紧在 `1..24` 区间）。 */
  readonly setBatchKickHours: (hours: number) => void;
  /**
   * 按当前选中的回溯小时数确认并触发 `/batch_kick` 批量清理。
   * 响应返回时若用户已切到其他群则仅提示结果、不改写当前详情；停在群列表且该群已移出时刷新列表。
   */
  readonly runBatchKick: () => Promise<void>;
  /** 在后台 `/batch_kick` 执行期间静默刷新当前群详情，检测服务端完成回调写入的结束状态；同一群同一详情代次至多一个在途请求。 */
  readonly pollRunningBatchKick: () => Promise<void>;
  /** 取消防抖中的回溯时间窗口进群人数刷新定时器、作废在途窗口详情请求并中止未完成的原生选择器轮询（供页面卸载清理使用）。 */
  readonly cancelPendingRefresh: () => void;
  /** 切换群列表页码并播放最短加载骨架动画。 */
  readonly setChatPage: (page: number) => void;
  /** 切换群列表每页条数、回到第 1 页并播放最短加载骨架动画。 */
  readonly setChatPageSize: (pageSize: number) => void;
  /** 卸载组件时作废在途列表/详情/目标请求并取消防抖定时器与选择器会话。 */
  readonly dispose: () => void;
}

/** 一个 `ChatsPage` 实例独占的状态仓库。 */
export type MiniAppChatsStore = StoreApi<MiniAppChatsStoreState>;

/**
 * 创建 `ChatsPage` 的状态仓库；组件挂载时创建、卸载即丢弃，生命周期与组件实例一致。
 *
 * @returns 新的受管群列表仓库
 */
export function createChatsStore(): MiniAppChatsStore {
  return createStore<MiniAppChatsStoreState>()(
    (
      set: (partial: Partial<MiniAppChatsStoreState>) => void,
      get: () => MiniAppChatsStoreState
    ): MiniAppChatsStoreState => {
      let listReqSeq: number = 0;
      let detailReqSeq: number = 0;
      let targetsReqSeq: number = 0;
      const pickerController: MiniAppNativePickerController =
        createMiniAppNativePickerController();

      const CLOSED_TARGETS_PANEL_RESET: Readonly<
        Pick<
          MiniAppChatsStoreState,
          | "targetsMenuOpen"
          | "activeTargetsModal"
          | "chatTargets"
          | "loadingTargets"
          | "preparingPickerMode"
          | "qaEditorOpen"
          | "targetAddMenuOpen"
          | "targetIdFormOpen"
          | "translateLangMenuOpen"
        >
      > = {
        targetsMenuOpen: false,
        activeTargetsModal: null,
        chatTargets: null,
        loadingTargets: false,
        preparingPickerMode: null,
        qaEditorOpen: false,
        targetAddMenuOpen: false,
        targetIdFormOpen: false,
        translateLangMenuOpen: false,
      };

      const cancelPreparingPickerIfActive = (): void => {
        if (get().preparingPickerMode !== null) {
          pickerController.cancel();
        }
      };

      const applyChatPagination = (
        partial: Pick<MiniAppChatsStoreState, "chatPage"> &
          Partial<Pick<MiniAppChatsStoreState, "chatPageSize">>
      ): void => {
        const reqId: number = ++listReqSeq;
        const startedAt: number = Date.now();
        set({ ...partial, loadingList: true });
        void (async (): Promise<void> => {
          await waitMinimumLoadingDuration(startedAt);
          if (reqId === listReqSeq) {
            set({ loadingList: false });
          }
        })();
      };

      /**
       * 以功能开关、目标增删或批量清理接口回传的最新详情覆盖当前群详情，并作废仍在途的详情读取
       * （`loadDetail`、`refreshWindowJoinedCount`、`pollRunningBatchKick`）：
       * 更早发出、其后才返回的读取结果被丢弃。调用方须先确认用户仍停留在该群。
       * @param detail 变更接口回传的群详情。
       */
      const applyMutationDetail = (detail: MiniAppChatDetail): void => {
        detailReqSeq += 1;
        set({ chatDetail: detail, loadingDetail: false });
      };

      const resetRemovedChat = (
        extra: Partial<MiniAppChatsStoreState> = {}
      ): void => {
        detailReqSeq += 1;
        targetsReqSeq += 1;
        cancelPreparingPickerIfActive();
        set({
          selectedChatId: null,
          chatDetail: null,
          loadingDetail: false,
          botPermsExpanded: false,
          ...CLOSED_TARGETS_PANEL_RESET,
          chats: [],
          loadingList: true,
          ...extra,
        });
      };

      const mutationBundle: MiniAppChatMutationBundle =
        createChatMutationActions({
          set,
          get,
          applyMutationDetail,
          currentDetailReqSeq: (): number => detailReqSeq,
          resetRemovedChat,
        });

      return {
        chats: [],
        loadingList: true,
        selectedChatId: null,
        chatDetail: null,
        loadingDetail: false,
        botPermsExpanded: false,
        togglingFeature: null,
        batchKickHours: MINI_APP_BATCH_KICK_DEFAULT_HOURS,
        loadingWindowJoined: false,
        batchKickSubmitting: false,
        mutatingTargets: false,
        ...CLOSED_TARGETS_PANEL_RESET,
        qaQuestionInput: "",
        qaAnswerInput: "",
        qaEditSourceQuestion: null,
        deleteTargetInput: "",
        translateTargetInput: "",
        translateLanguageInput: "ja",
        viewingMessages: false,
        chatPage: 1,
        chatPageSize: MINI_APP_CHATS_DEFAULT_PAGE_SIZE,

        loadChatList: async (): Promise<boolean> => {
          const reqId: number = ++listReqSeq;
          const startedAt: number = Date.now();
          set({ loadingList: true });
          try {
            const items: readonly Readonly<MiniAppChatSummary>[] = await fetchMiniAppChats();
            await waitMinimumLoadingDuration(startedAt);
            if (reqId !== listReqSeq) {
              return false;
            }
            set({ chats: items, loadingList: false });
            return true;
          } catch (error: unknown) {
            await waitMinimumLoadingDuration(startedAt);
            if (reqId !== listReqSeq) {
              notifyMiniAppIfAuthError(error);
              return false;
            }
            set({ loadingList: false });
            const message: string = errorMessage(error);
            useMiniAppStore.getState().notify(message, "info", error);
            return false;
          }
        },

        loadDetail: async (chatId: number): Promise<void> => {
          mutationBundle.cancelWindowJoinedRefresh();
          const reqId: number = ++detailReqSeq;
          const startedAt: number = Date.now();
          set({ loadingDetail: true, loadingWindowJoined: false });
          try {
            const detail: MiniAppChatDetail = await fetchMiniAppChatDetail(chatId);
            await waitMinimumLoadingDuration(startedAt);
            if (reqId !== detailReqSeq || get().selectedChatId !== chatId) {
              return;
            }
            set({ chatDetail: detail });
          } catch (error: unknown) {
            await waitMinimumLoadingDuration(startedAt);
            if (reqId !== detailReqSeq || get().selectedChatId !== chatId) {
              notifyMiniAppIfAuthError(error);
              return;
            }
            const message: string = errorMessage(error);
            useMiniAppStore.getState().notify(message, "info", error);
          } finally {
            if (reqId === detailReqSeq) {
              set({ loadingDetail: false });
            }
          }
        },

        selectChat: (chatId: number): void => {
          mutationBundle.cancelWindowJoinedRefresh();
          targetsReqSeq += 1;
          cancelPreparingPickerIfActive();
          set({
            selectedChatId: chatId,
            viewingMessages: false,
            chatDetail: null,
            botPermsExpanded: false,
            loadingWindowJoined: false,
            ...CLOSED_TARGETS_PANEL_RESET,
            qaQuestionInput: "",
            qaAnswerInput: "",
            qaEditSourceQuestion: null,
            deleteTargetInput: "",
            translateTargetInput: "",
            translateLanguageInput: "ja",
          });
          void get().loadDetail(chatId);
        },

        closeDetail: (): void => {
          mutationBundle.cancelWindowJoinedRefresh();
          detailReqSeq += 1;
          targetsReqSeq += 1;
          cancelPreparingPickerIfActive();
          set({
            selectedChatId: null,
            chatDetail: null,
            loadingDetail: false,
            botPermsExpanded: false,
            loadingWindowJoined: false,
            ...CLOSED_TARGETS_PANEL_RESET,
          });
          void get().loadChatList();
        },

        openMessages: (): void => {
          mutationBundle.cancelWindowJoinedRefresh();
          cancelPreparingPickerIfActive();
          set({
            viewingMessages: true,
            loadingWindowJoined: false,
            targetsMenuOpen: false,
            activeTargetsModal: null,
            preparingPickerMode: null,
            qaEditorOpen: false,
            targetAddMenuOpen: false,
            targetIdFormOpen: false,
            translateLangMenuOpen: false,
          });
        },

        closeMessages: (): void => {
          set({ viewingMessages: false });
          const chatId: number | null = get().selectedChatId;
          if (chatId !== null) {
            void get().loadDetail(chatId);
          }
        },

        toggleBotPerms: (): void => {
          set({ botPermsExpanded: !get().botPermsExpanded });
        },

        ...createChatTargetsActions({
          set,
          get,
          applyMutationDetail,
          nextTargetsReqSeq: (): number => {
            targetsReqSeq += 1;
            return targetsReqSeq;
          },
          currentTargetsReqSeq: (): number => targetsReqSeq,
          pickerController,
          cancelPreparingPickerIfActive,
        }),

        ...mutationBundle.actions,

        setChatPage: (page: number): void => {
          applyChatPagination({ chatPage: page });
        },

        setChatPageSize: (pageSize: number): void => {
          applyChatPagination({ chatPage: 1, chatPageSize: pageSize });
        },

        cancelPendingRefresh: (): void => {
          mutationBundle.cancelWindowJoinedRefresh();
          pickerController.cancel();
        },

        dispose: (): void => {
          listReqSeq += 1;
          detailReqSeq += 1;
          targetsReqSeq += 1;
          mutationBundle.cancelWindowJoinedRefresh();
          pickerController.cancel();
        },
      };
    }
  );
}
