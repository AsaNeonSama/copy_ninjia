import type React from "react";
import { MINI_APP_CHAT_TARGET_KINDS } from "../../consts/miniApp/chats";
import { CloseSvgIcon, PlusSvgIcon, RefreshSvgIcon } from "../../resource";
import type { MiniAppChatsStore } from "../../store/chats";
import type { ChatTargetsModalShellSlice } from "../../types/chatTargets";
import type {
  MiniAppChatDetail,
  MiniAppChatTargetKind,
  MiniAppChatTargetsView,
} from "../../types/miniApp/chats";
import type { MiniAppTranslations } from "../../types/miniAppI18n";
import { CollapseGrid, TriggerCollapseGrid } from "../animations/CollapseGrid";
import {
  readElementBodyHeight,
  scrollModalBodyToTop,
  TabHeightSizer,
} from "../animations/TabHeightSizer";
import type {
  MeasurableBodyElement,
  ScrollableModalBodyElement,
} from "../animations/TabHeightSizer";
import {
  ConnectedChatTargetsMemberAddForm,
  ConnectedChatTargetsMemberPanels,
  ConnectedChatTargetsQaEditorForm,
  ConnectedChatTargetsQaPanel,
} from "./ConnectedTargetsPanels";
import {
  resolveChatTargetsModalPanelState,
  resolveTargetKindCounts,
} from "./selectors";

/** `ChatTargetsModalDialog` 对话框视图的属性参数：外框消费上层传入的外框切片，顶部表单与列表子面板经 `store` 按切片自订阅。 */
export interface ChatTargetsModalDialogProps {
  /** 受管群状态仓库实例。 */
  readonly store: MiniAppChatsStore;
  /** 当前实时弹窗外框切片。 */
  readonly state: ChatTargetsModalShellSlice;
  /** 关闭前捕获的弹窗外框快照切片。 */
  readonly snapshotState: ChatTargetsModalShellSlice;
  /** 当前展示的目标类别。 */
  readonly displayModalKind: MiniAppChatTargetKind;
  /** 当前展示的群详情快照。 */
  readonly displayChatDetail: Readonly<MiniAppChatDetail>;
  /** 当前展示的群目标管理清单快照。 */
  readonly displayChatTargets: Readonly<MiniAppChatTargetsView> | null;
  /** 当前展示的目标清单加载标记。 */
  readonly displayLoadingTargets: boolean;
  /** 弹窗是否正处于退场收起阶段。 */
  readonly isClosing: boolean;
  /** 语言下拉外部遮罩是否挂载。 */
  readonly displayLangBackdropOpen: true | null;
  /** 语言下拉外部遮罩是否处于退场阶段。 */
  readonly langBackdropClosing: boolean;
  /** 当前语言的翻译字典。 */
  readonly t: Readonly<MiniAppTranslations>;
  /** 弹窗滚动体节点引用。 */
  readonly modalBodyRef: React.RefObject<ScrollableModalBodyElement | null>;
  /** 高度过渡外层节点引用。 */
  readonly sizerRef: React.RefObject<MeasurableBodyElement | null>;
  /** 高度过渡内层面板节点引用。 */
  readonly paneRef: React.RefObject<MeasurableBodyElement | null>;
  /** 上一次记录的内容像素高度引用。 */
  readonly lastHeightRef: React.RefObject<number>;
  /** 上一次渲染的目标类别引用。 */
  readonly prevTabRef: React.RefObject<MiniAppChatTargetKind | null>;
  /** 上一次是否已加载目标数据的标记引用。 */
  readonly prevHadTargetsRef: React.RefObject<boolean>;
  /** 平滑滚动弹窗内容至顶部的回调。 */
  readonly onScrollToTop: () => void;
}

/**
 * 渲染受管群「目标与问答」弹窗的遮罩层、头部操作栏、标签栏、顶部折叠表单与目标列表面板。
 *
 * @param props 对话框展示状态与节点引用
 * @returns React 节点
 */
export function ChatTargetsModalDialog({
  store,
  state,
  snapshotState,
  displayModalKind,
  displayChatDetail,
  displayChatTargets,
  displayLoadingTargets,
  isClosing,
  displayLangBackdropOpen,
  langBackdropClosing,
  t,
  modalBodyRef,
  sizerRef,
  paneRef,
  lastHeightRef,
  prevTabRef,
  prevHadTargetsRef,
  onScrollToTop,
}: ChatTargetsModalDialogProps): React.JSX.Element {
  const {
    activeTargetsModal,
    openQaEditor,
    openTargetAddMenu,
    closeTranslateLangMenu,
    switchTargetsModalTab,
    closeTargetsModal,
    loadChatTargets,
  }: ChatTargetsModalShellSlice = state;

  const panelState: ChatTargetsModalShellSlice =
    resolveChatTargetsModalPanelState<ChatTargetsModalShellSlice>(
      state,
      snapshotState,
      isClosing
    );

  const [activeCount, activeMax]: readonly [number, number] =
    resolveTargetKindCounts(
      displayModalKind,
      displayChatDetail,
      displayChatTargets
    );
  const isTopFormOpen: boolean =
    displayModalKind === "qa"
      ? panelState.qaEditorOpen
      : panelState.targetAddMenuOpen;
  const openTopFormButtonLabel: string =
    displayModalKind === "qa"
      ? t.chats.qaOpenEditorButton
      : displayModalKind === "deleteMessage"
        ? t.chats.deleteTargetAddButton
        : t.chats.translateTargetAddButton;

  const isBlockingMutation: boolean =
    panelState.mutatingTargets && panelState.preparingPickerMode === null;

  return (
    <div
      className={`confirm-backdrop chat-targets-backdrop ${isClosing ? "closing" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-hidden={isClosing}
      aria-label={t.chats.targetsKindLabel[displayModalKind]}
      onClick={(): void => {
        if (!isBlockingMutation && !isClosing) {
          closeTargetsModal();
        }
      }}
    >
      {displayLangBackdropOpen !== null ? (
        <div
          className={`chat-targets-lang-backdrop ${langBackdropClosing ? "closing" : ""}`}
          aria-hidden="true"
          onClick={(event: React.SyntheticEvent<HTMLDivElement>): void => {
            event.stopPropagation();
            if (!langBackdropClosing) {
              closeTranslateLangMenu();
            }
          }}
        />
      ) : null}
      <div
        className={`chat-targets-modal ${isClosing ? "closing" : ""}`}
        onClick={(event: React.SyntheticEvent<HTMLDivElement>): void => {
          event.stopPropagation();
          if (panelState.translateLangMenuOpen) {
            closeTranslateLangMenu();
          }
        }}
      >
        <div className="chat-targets-modal-header">
          <div className="chat-targets-modal-header-main">
            <div className="chat-targets-modal-title">
              {t.chats.targetsKindLabel[displayModalKind]}
            </div>
            <div className="chat-targets-modal-sub">
              {t.chats.targetsModalSubtitle(
                displayChatDetail.title,
                activeCount,
                activeMax
              )}
            </div>
          </div>
          <div className="chat-targets-modal-header-actions">
            <button
              type="button"
              className="btn icon-btn"
              disabled={displayLoadingTargets || panelState.mutatingTargets}
              tabIndex={isClosing ? -1 : undefined}
              onClick={(): void => {
                if (isClosing) {
                  return;
                }
                void loadChatTargets(false);
              }}
            >
              <RefreshSvgIcon
                size={14}
                className={displayLoadingTargets ? "spin-icon" : ""}
              />
              <span>{t.chats.targetsRefreshButton}</span>
            </button>
            <button
              type="button"
              className="btn icon-btn"
              disabled={isBlockingMutation}
              tabIndex={isClosing ? -1 : undefined}
              aria-label={t.chats.targetsCloseButton}
              onClick={(): void => {
                if (!isClosing) {
                  closeTargetsModal();
                }
              }}
            >
              <CloseSvgIcon size={14} />
              <span>{t.chats.targetsCloseButton}</span>
            </button>
          </div>
        </div>

        <div className="chat-targets-tabs" role="tablist">
          {MINI_APP_CHAT_TARGET_KINDS.map(
            (kind: MiniAppChatTargetKind): React.JSX.Element => {
              const [count, max]: readonly [number, number] =
                resolveTargetKindCounts(
                  kind,
                  displayChatDetail,
                  displayChatTargets
                );
              const isActive: boolean = displayModalKind === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  disabled={isBlockingMutation}
                  tabIndex={isClosing ? -1 : undefined}
                  className={`chat-targets-tab ${isActive ? "active" : ""}`}
                  onClick={(): void => {
                    if (
                      isClosing ||
                      isBlockingMutation ||
                      kind === activeTargetsModal
                    ) {
                      return;
                    }
                    const currentHeight: number =
                      readElementBodyHeight(paneRef.current) ||
                      readElementBodyHeight(sizerRef.current);
                    if (currentHeight > 0) {
                      lastHeightRef.current = currentHeight;
                      if (sizerRef.current?.style !== undefined) {
                        sizerRef.current.style.overflow = "hidden";
                        sizerRef.current.style.transition = "none";
                        sizerRef.current.style.height = `${currentHeight}px`;
                      }
                    }
                    scrollModalBodyToTop(modalBodyRef.current);
                    switchTargetsModalTab(kind);
                  }}
                >
                  <span className="chat-targets-tab-label">
                    {t.chats.targetsKindLabel[kind]}
                  </span>
                  <span className="chat-targets-tab-count">
                    {`${count}/${max}`}
                  </span>
                </button>
              );
            }
          )}
        </div>

        <div
          ref={(el: ScrollableModalBodyElement | null): void => {
            modalBodyRef.current = el;
          }}
          className="chat-targets-modal-body"
        >
          <TabHeightSizer
            activeTab={displayModalKind}
            hasTargets={displayChatTargets !== null && !displayLoadingTargets}
            sizerRef={sizerRef}
            paneRef={paneRef}
            lastHeightRef={lastHeightRef}
            prevTabRef={prevTabRef}
            prevHadTargetsRef={prevHadTargetsRef}
            isClosing={isClosing}
          >
            <div className="chat-targets-qa-editor-shell">
              <TriggerCollapseGrid
                collapsed={isTopFormOpen}
                resetKey={displayModalKind}
                gridClassName="chat-targets-qa-trigger-collapse"
                innerClassName="chat-targets-qa-collapse-inner"
              >
                <button
                  type="button"
                  className="btn primary icon-btn chat-targets-qa-open-btn"
                  disabled={panelState.mutatingTargets}
                  tabIndex={isTopFormOpen || isClosing ? -1 : 0}
                  onClick={(): void => {
                    if (isClosing) {
                      return;
                    }
                    if (displayModalKind === "qa") {
                      openQaEditor();
                    } else {
                      openTargetAddMenu();
                    }
                  }}
                >
                  <PlusSvgIcon size={14} />
                  <span>{openTopFormButtonLabel}</span>
                </button>
              </TriggerCollapseGrid>

              <CollapseGrid
                expanded={isTopFormOpen}
                resetKey={displayModalKind}
                gridClassName="chat-targets-qa-collapse-grid"
                innerClassName="chat-targets-qa-collapse-inner"
                fadeInner
              >
                {displayModalKind === "qa" ? (
                  <ConnectedChatTargetsQaEditorForm
                    store={store}
                    isClosing={isClosing}
                    t={t}
                  />
                ) : (
                  <ConnectedChatTargetsMemberAddForm
                    kind={displayModalKind}
                    store={store}
                    isClosing={isClosing}
                    t={t}
                  />
                )}
              </CollapseGrid>
            </div>

            <div key={displayModalKind} className="chat-targets-tab-content">
              {displayModalKind === "qa" ? (
                <ConnectedChatTargetsQaPanel
                  store={store}
                  isClosing={isClosing}
                  t={t}
                  onScrollToTop={onScrollToTop}
                />
              ) : (
                <ConnectedChatTargetsMemberPanels
                  kind={displayModalKind}
                  chatDetail={displayChatDetail}
                  store={store}
                  isClosing={isClosing}
                  t={t}
                />
              )}
            </div>
          </TabHeightSizer>
        </div>
      </div>
    </div>
  );
}
