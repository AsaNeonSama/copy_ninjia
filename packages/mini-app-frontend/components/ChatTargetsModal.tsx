import { useCallback, useEffect, useRef } from "react";
import type React from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  MINI_APP_LANG_MENU_CLOSE_ANIMATION_MS,
  MINI_APP_TARGETS_MODAL_CLOSE_MS,
} from "../consts/miniApp/animation";
import { getMiniAppTranslations } from "../i18n";
import { useModalEscapeKey } from "../libs/useModalEscapeKey";
import { useMiniAppStore } from "../store/app";
import type { MiniAppUiStoreState } from "../store/app";
import type { MiniAppChatsStore, MiniAppChatsStoreState } from "../store/chats";
import type { ChatTargetsModalShellSlice } from "../types/chatTargets";
import type {
  MiniAppChatDetail,
  MiniAppChatTargetKind,
  MiniAppChatTargetsView,
} from "../types/miniApp/chats";
import type { MiniAppLanguage } from "../types/miniApp/ui";
import type { MiniAppTranslations } from "../types/miniAppI18n";
import { scrollModalBodyToTop } from "./animations/TabHeightSizer";
import type {
  MeasurableBodyElement,
  ScrollableModalBodyElement,
} from "./animations/TabHeightSizer";
import {
  useClosingSnapshot,
  useDelayedUnmount,
} from "./animations/useDelayedUnmount";
import type { DelayedUnmountState } from "./animations/useDelayedUnmount";
import { ChatTargetsModalDialog } from "./chatTargets/ChatTargetsModalDialog";
import {
  resolveChatTargetsModalPanelState,
  resolveTargetKindCounts,
  selectChatTargetsModalShellState,
  syncChatTargetsModalCloseReset,
} from "./chatTargets/selectors";
import type { SyncChatTargetsModalCloseResetOptions } from "./chatTargets/selectors";

export {
  resolveChatTargetsModalPanelState,
  resolveTargetKindCounts,
  syncChatTargetsModalCloseReset,
};
export type { SyncChatTargetsModalCloseResetOptions };

/** `ChatTargetsModal` 组件入参。 */
export interface ChatTargetsModalProps {
  /** `ChatsPage` 持有的受管群状态仓库实例。 */
  readonly store: MiniAppChatsStore;
}

/**
 * 渲染受管群详情页的「目标与问答」管理弹窗，支持查看、新增与删除问答对、删发言目标和翻译目标。
 * 外框消费 `ChatTargetsModalShellSlice`，顶部表单与列表子面板各自按切片订阅 `store`；关闭弹窗、离开详情或切群时保留快照完成退场动画，支持按下 `Escape` 键收起展开的语言下拉或关闭弹窗（确认弹窗打开或变更进行中时忽略），翻译语言下拉的外部点击遮罩与弹窗面板同级挂载于遮罩层内。
 *
 * @param props 组件属性
 * @returns React 节点或 `null`
 */
export function ChatTargetsModal({
  store,
}: ChatTargetsModalProps): React.JSX.Element | null {
  const language: MiniAppLanguage = useMiniAppStore(
    (s: MiniAppUiStoreState): MiniAppLanguage => s.language
  );
  const t: Readonly<MiniAppTranslations> = getMiniAppTranslations(language);

  const liveShellSlice: ChatTargetsModalShellSlice = useStore(
    store,
    useShallow(selectChatTargetsModalShellState)
  );
  const {
    activeTargetsModal,
    chatDetail,
    chatTargets,
    translateLangMenuOpen,
  }: ChatTargetsModalShellSlice = liveShellSlice;

  const modalBodyRef: React.RefObject<ScrollableModalBodyElement | null> =
    useRef<ScrollableModalBodyElement | null>(null);
  const sizerRef: React.RefObject<MeasurableBodyElement | null> =
    useRef<MeasurableBodyElement | null>(null);
  const paneRef: React.RefObject<MeasurableBodyElement | null> =
    useRef<MeasurableBodyElement | null>(null);
  const lastHeightRef: React.RefObject<number> = useRef<number>(0);
  const prevTabRef: React.RefObject<MiniAppChatTargetKind | null> =
    useRef<MiniAppChatTargetKind | null>(activeTargetsModal);
  const prevHadTargetsRef: React.RefObject<boolean> = useRef<boolean>(
    chatTargets !== null
  );
  const isModalActive: boolean =
    activeTargetsModal !== null && chatDetail !== null;
  const snapshotShell: ChatTargetsModalShellSlice = useClosingSnapshot(
    liveShellSlice,
    isModalActive
  );

  const {
    displayValue: displayModalKind,
    isClosing,
  }: Readonly<DelayedUnmountState<MiniAppChatTargetKind>> = useDelayedUnmount(
    isModalActive ? activeTargetsModal : null,
    MINI_APP_TARGETS_MODAL_CLOSE_MS
  );
  const displayChatDetail: MiniAppChatDetail | null = snapshotShell.chatDetail;
  const displayChatTargets: MiniAppChatTargetsView | null =
    snapshotShell.chatTargets;
  const displayLoadingTargets: boolean = snapshotShell.loadingTargets;
  const isLangMenuActive: boolean =
    isModalActive &&
    activeTargetsModal === "translate" &&
    translateLangMenuOpen;
  const {
    displayValue: displayLangBackdropOpen,
    isClosing: langBackdropClosing,
  }: Readonly<DelayedUnmountState<true>> = useDelayedUnmount(
    isLangMenuActive ? true : null,
    MINI_APP_LANG_MENU_CLOSE_ANIMATION_MS
  );

  const isModalOpen: boolean =
    displayModalKind !== null && displayChatDetail !== null;
  const handleEscape: () => boolean = useCallback((): boolean => {
    const currentState: MiniAppChatsStoreState = store.getState();
    const isBlockingMutation: boolean =
      currentState.mutatingTargets && currentState.preparingPickerMode === null;
    if (
      useMiniAppStore.getState().confirmModal !== null ||
      isBlockingMutation
    ) {
      return false;
    }
    if (currentState.translateLangMenuOpen) {
      currentState.closeTranslateLangMenu();
      return true;
    }
    currentState.closeTargetsModal();
    return true;
  }, [store]);
  useModalEscapeKey(isModalActive, handleEscape);
  useEffect((): void => {
    syncChatTargetsModalCloseReset({
      isModalOpen,
      prevTabRef,
      prevHadTargetsRef,
      lastHeightRef,
    });
  }, [isModalOpen]);

  const handleScrollToTop: () => void = useCallback((): void => {
    scrollModalBodyToTop(modalBodyRef.current);
  }, []);

  if (displayModalKind === null || displayChatDetail === null) {
    return null;
  }

  return (
    <ChatTargetsModalDialog
      store={store}
      state={liveShellSlice}
      snapshotState={snapshotShell}
      displayModalKind={displayModalKind}
      displayChatDetail={displayChatDetail}
      displayChatTargets={displayChatTargets}
      displayLoadingTargets={displayLoadingTargets}
      isClosing={isClosing}
      displayLangBackdropOpen={displayLangBackdropOpen}
      langBackdropClosing={langBackdropClosing}
      t={t}
      modalBodyRef={modalBodyRef}
      sizerRef={sizerRef}
      paneRef={paneRef}
      lastHeightRef={lastHeightRef}
      prevTabRef={prevTabRef}
      prevHadTargetsRef={prevHadTargetsRef}
      onScrollToTop={handleScrollToTop}
    />
  );
}
