import type React from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  CHAT_QA_MAX_PER_CHAT,
  DELETE_MESSAGE_CHAT_TARGET_MAX,
  TRANSLATE_CHAT_USER_LIMIT,
} from "../../consts/miniApp/chats";
import type {
  MiniAppChatsStore,
  MiniAppChatsStoreState,
} from "../../store/chats";
import type {
  ChatTargetsMemberAddFormSlice,
  ChatTargetsMemberPanelsSlice,
  ChatTargetsModalShellSlice,
  ChatTargetsQaEditorFormSlice,
  ChatTargetsQaPanelSlice,
} from "../../types/chatTargets";
import type {
  MiniAppChatDetail,
  MiniAppChatTargetKind,
  MiniAppChatTargetsView,
} from "../../types/miniApp/chats";
import { useClosingSnapshot } from "../animations/useDelayedUnmount";

/**
 * 计算指定目标类别在当前群中的已配置条数与容量上限。
 *
 * @param kind 目标类别键
 * @param detail 当前群详情
 * @param targets 当前群目标管理清单（尚未加载完成时为 `null`）
 * @returns `[当前条数, 容量上限]` 元组
 */
export function resolveTargetKindCounts(
  kind: MiniAppChatTargetKind,
  detail: Readonly<MiniAppChatDetail>,
  targets: Readonly<MiniAppChatTargetsView> | null
): readonly [number, number] {
  switch (kind) {
    case "qa":
      return [
        targets !== null ? targets.qaItems.length : detail.qaPairCount,
        targets?.qaMax ?? CHAT_QA_MAX_PER_CHAT,
      ];
    case "deleteMessage":
      return [
        targets !== null
          ? targets.deleteMessageTargets.length
          : detail.deleteMessageTargetCount,
        targets?.deleteMessageMax ?? DELETE_MESSAGE_CHAT_TARGET_MAX,
      ];
    case "translate":
      return [
        targets !== null
          ? targets.translateTargets.length
          : detail.translateTargetCount,
        targets?.translateMax ?? TRANSLATE_CHAT_USER_LIMIT,
      ];
  }
}

/**
 * 生成目标弹窗子面板在激活态或退场过渡期的视图状态：激活态直接返回实时 `state`；
 * 退场期间返回关闭前捕获的表单与列表快照，并将 `translateLangMenuOpen` 置为 `false`。
 *
 * @param state 当前实时 store 状态切片
 * @param snapshotState 关闭前最后一次有效展开态捕获的快照切片
 * @param isClosing 当前弹窗是否处于退场过渡期
 * @returns 供弹窗外框或子面板渲染使用的状态切片
 */
export function resolveChatTargetsModalPanelState<
  T extends { readonly translateLangMenuOpen: boolean }
>(state: T, snapshotState: T, isClosing: boolean): T {
  if (!isClosing) {
    return state;
  }
  return {
    ...snapshotState,
    translateLangMenuOpen: false,
  };
}

/** `syncChatTargetsModalCloseReset` 关闭卸载后重置高度记录引用的参数接口。 */
export interface SyncChatTargetsModalCloseResetOptions {
  /** 弹窗当前是否处于激活或退场挂载阶段。 */
  readonly isModalOpen: boolean;
  /** 上一次渲染的目标类别引用。 */
  readonly prevTabRef: React.RefObject<MiniAppChatTargetKind | null>;
  /** 上一次是否已加载目标数据的标记引用。 */
  readonly prevHadTargetsRef: React.RefObject<boolean>;
  /** 上一次记录的内容像素高度引用。 */
  readonly lastHeightRef: React.RefObject<number>;
}

/**
 * 在目标弹窗退场动画完成卸载后清空 `TabHeightSizer` 的上次标签、注水标志与高度记录引用。
 *
 * @param options 弹窗挂载标志与高度记录引用
 */
export function syncChatTargetsModalCloseReset({
  isModalOpen,
  prevTabRef,
  prevHadTargetsRef,
  lastHeightRef,
}: SyncChatTargetsModalCloseResetOptions): void {
  if (!isModalOpen) {
    prevTabRef.current = null;
    prevHadTargetsRef.current = false;
    lastHeightRef.current = 0;
  }
}

/**
 * 从受管群仓库提取弹窗外框渲染所需切片。
 *
 * @param state 受管群完整状态快照
 * @returns 弹窗外框切片
 */
export function selectChatTargetsModalShellState(
  state: MiniAppChatsStoreState
): ChatTargetsModalShellSlice {
  return {
    activeTargetsModal: state.activeTargetsModal,
    chatDetail: state.chatDetail,
    chatTargets: state.chatTargets,
    loadingTargets: state.loadingTargets,
    mutatingTargets: state.mutatingTargets,
    preparingPickerMode: state.preparingPickerMode,
    translateLangMenuOpen: state.translateLangMenuOpen,
    qaEditorOpen: state.qaEditorOpen,
    targetAddMenuOpen: state.targetAddMenuOpen,
    openQaEditor: state.openQaEditor,
    openTargetAddMenu: state.openTargetAddMenu,
    closeTranslateLangMenu: state.closeTranslateLangMenu,
    switchTargetsModalTab: state.switchTargetsModalTab,
    closeTargetsModal: state.closeTargetsModal,
    loadChatTargets: state.loadChatTargets,
  };
}

/**
 * 从受管群仓库提取问答对折叠编辑表单切片。
 *
 * @param state 受管群完整状态快照
 * @returns 问答对编辑表单切片
 */
export function selectQaEditorFormSlice(
  state: MiniAppChatsStoreState
): ChatTargetsQaEditorFormSlice {
  return {
    chatTargets: state.chatTargets,
    mutatingTargets: state.mutatingTargets,
    qaEditorOpen: state.qaEditorOpen,
    qaQuestionInput: state.qaQuestionInput,
    qaAnswerInput: state.qaAnswerInput,
    qaEditSourceQuestion: state.qaEditSourceQuestion,
    closeQaEditor: state.closeQaEditor,
    setQaQuestionInput: state.setQaQuestionInput,
    setQaAnswerInput: state.setQaAnswerInput,
    submitQaPair: state.submitQaPair,
  };
}

/**
 * 从受管群仓库提取成员目标折叠添加表单切片。
 *
 * @param state 受管群完整状态快照
 * @returns 成员目标添加表单切片
 */
export function selectMemberAddFormSlice(
  state: MiniAppChatsStoreState
): ChatTargetsMemberAddFormSlice {
  return {
    mutatingTargets: state.mutatingTargets,
    preparingPickerMode: state.preparingPickerMode,
    targetAddMenuOpen: state.targetAddMenuOpen,
    targetIdFormOpen: state.targetIdFormOpen,
    deleteTargetInput: state.deleteTargetInput,
    translateTargetInput: state.translateTargetInput,
    translateLanguageInput: state.translateLanguageInput,
    translateLangMenuOpen: state.translateLangMenuOpen,
    closeTargetAddMenu: state.closeTargetAddMenu,
    selectTargetAddMode: state.selectTargetAddMode,
    setDeleteTargetInput: state.setDeleteTargetInput,
    setTranslateTargetInput: state.setTranslateTargetInput,
    setTranslateLanguageInput: state.setTranslateLanguageInput,
    toggleTranslateLangMenu: state.toggleTranslateLangMenu,
    submitDeleteTarget: state.submitDeleteTarget,
    submitTranslateTarget: state.submitTranslateTarget,
  };
}

/**
 * 从受管群仓库提取问答对列表面板切片。
 *
 * @param state 受管群完整状态快照
 * @returns 问答对列表切片
 */
export function selectQaPanelSlice(
  state: MiniAppChatsStoreState
): ChatTargetsQaPanelSlice {
  return {
    chatTargets: state.chatTargets,
    loadingTargets: state.loadingTargets,
    mutatingTargets: state.mutatingTargets,
    fillQaPairForEdit: state.fillQaPairForEdit,
    removeQaPair: state.removeQaPair,
  };
}

/**
 * 从受管群仓库提取成员目标列表面板切片。
 *
 * @param state 受管群完整状态快照
 * @returns 成员目标列表切片
 */
export function selectMemberPanelsSlice(
  state: MiniAppChatsStoreState
): ChatTargetsMemberPanelsSlice {
  return {
    chatTargets: state.chatTargets,
    loadingTargets: state.loadingTargets,
    mutatingTargets: state.mutatingTargets,
    removeDeleteTarget: state.removeDeleteTarget,
    removeTranslateTarget: state.removeTranslateTarget,
  };
}

/**
 * 按切片浅比较订阅受管群仓库；激活态返回实时切片，退场期间返回关闭前缓存的最后一次激活态切片。
 *
 * @param store 受管群状态仓库实例
 * @param selector 模块级切片选择器
 * @param isClosing 弹窗是否正处于退场收起阶段
 * @returns 激活态返回实时切片，退场期间返回关闭前最后一次激活态切片
 */
export function useRetainedPanelSlice<T>(
  store: MiniAppChatsStore,
  selector: (state: MiniAppChatsStoreState) => T,
  isClosing: boolean
): T {
  const liveSlice: T = useStore(store, useShallow(selector));
  return useClosingSnapshot(liveSlice, !isClosing);
}
