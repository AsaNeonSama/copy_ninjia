import type React from "react";
import type { MiniAppChatsStore } from "../../store/chats";
import type {
  ChatTargetsMemberAddFormSlice,
  ChatTargetsMemberPanelsSlice,
  ChatTargetsQaEditorFormSlice,
  ChatTargetsQaPanelSlice,
} from "../../types/chatTargets";
import type { MiniAppChatDetail } from "../../types/miniApp/chats";
import type { MiniAppTranslations } from "../../types/miniAppI18n";
import {
  ChatTargetsMemberAddForm,
  ChatTargetsMemberPanels,
} from "../ChatTargetsMemberPanels";
import {
  ChatTargetsQaEditorForm,
  ChatTargetsQaPanel,
} from "../ChatTargetsQaPanel";
import {
  resolveChatTargetsModalPanelState,
  selectMemberAddFormSlice,
  selectMemberPanelsSlice,
  selectQaEditorFormSlice,
  selectQaPanelSlice,
  useRetainedPanelSlice,
} from "./selectors";

/** 连接态子面板共用的仓库与退场状态属性。 */
export interface ConnectedTargetsPanelBaseProps {
  /** 受管群状态仓库实例。 */
  readonly store: MiniAppChatsStore;
  /** 弹窗是否正处于退场收起阶段。 */
  readonly isClosing: boolean;
  /** 当前语言的翻译字典。 */
  readonly t: Readonly<MiniAppTranslations>;
}

/** 成员目标折叠添加表单连接组件入参。 */
export interface ConnectedChatTargetsMemberAddFormProps
  extends ConnectedTargetsPanelBaseProps {
  /** 成员目标类别。 */
  readonly kind: "deleteMessage" | "translate";
}

/** 问答对列表面板连接组件入参。 */
export interface ConnectedChatTargetsQaPanelProps
  extends ConnectedTargetsPanelBaseProps {
  /** 点击编辑后平滑滚动弹窗内容区至顶部的回调。 */
  readonly onScrollToTop: () => void;
}

/** 成员目标列表面板连接组件入参。 */
export interface ConnectedChatTargetsMemberPanelsProps
  extends ConnectedTargetsPanelBaseProps {
  /** 成员目标类别。 */
  readonly kind: "deleteMessage" | "translate";
  /** 当前展示的群详情快照。 */
  readonly chatDetail: Readonly<MiniAppChatDetail>;
}

/**
 * 仅订阅问答对编辑表单切片的轻量连接包装器（退场期间沿用最近一次激活态切片）。
 *
 * @param props 仓库与退场状态属性
 * @returns React 节点
 */
export function ConnectedChatTargetsQaEditorForm({
  store,
  isClosing,
  t,
}: ConnectedTargetsPanelBaseProps): React.JSX.Element {
  const panelState: ChatTargetsQaEditorFormSlice = useRetainedPanelSlice(
    store,
    selectQaEditorFormSlice,
    isClosing
  );
  return (
    <ChatTargetsQaEditorForm state={panelState} isClosing={isClosing} t={t} />
  );
}

/**
 * 仅订阅成员目标添加表单切片的轻量连接包装器（退场期间沿用最近一次激活态切片并关闭翻译语言下拉）。
 *
 * @param props 目标类别、仓库与退场状态属性
 * @returns React 节点
 */
export function ConnectedChatTargetsMemberAddForm({
  kind,
  store,
  isClosing,
  t,
}: ConnectedChatTargetsMemberAddFormProps): React.JSX.Element {
  const retainedSlice: ChatTargetsMemberAddFormSlice = useRetainedPanelSlice(
    store,
    selectMemberAddFormSlice,
    isClosing
  );
  const panelState: ChatTargetsMemberAddFormSlice =
    resolveChatTargetsModalPanelState(retainedSlice, retainedSlice, isClosing);
  return (
    <ChatTargetsMemberAddForm
      kind={kind}
      state={panelState}
      isClosing={isClosing}
      t={t}
    />
  );
}

/**
 * 仅订阅问答对列表切片的轻量连接包装器（退场期间沿用最近一次激活态切片）。
 *
 * @param props 仓库、退场状态与置顶滚动回调
 * @returns React 节点
 */
export function ConnectedChatTargetsQaPanel({
  store,
  isClosing,
  t,
  onScrollToTop,
}: ConnectedChatTargetsQaPanelProps): React.JSX.Element {
  const panelState: ChatTargetsQaPanelSlice = useRetainedPanelSlice(
    store,
    selectQaPanelSlice,
    isClosing
  );
  return (
    <ChatTargetsQaPanel
      state={panelState}
      isClosing={isClosing}
      t={t}
      onScrollToTop={onScrollToTop}
    />
  );
}

/**
 * 仅订阅成员目标列表切片的轻量连接包装器（退场期间沿用最近一次激活态切片）。
 *
 * @param props 目标类别、群详情、仓库与退场状态属性
 * @returns React 节点
 */
export function ConnectedChatTargetsMemberPanels({
  kind,
  chatDetail,
  store,
  isClosing,
  t,
}: ConnectedChatTargetsMemberPanelsProps): React.JSX.Element {
  const panelState: ChatTargetsMemberPanelsSlice = useRetainedPanelSlice(
    store,
    selectMemberPanelsSlice,
    isClosing
  );
  return (
    <ChatTargetsMemberPanels
      kind={kind}
      chatDetail={chatDetail}
      state={panelState}
      isClosing={isClosing}
      t={t}
    />
  );
}
