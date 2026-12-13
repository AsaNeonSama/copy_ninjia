import { Fragment, memo, useEffect } from "react";
import type React from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { CollapseGrid } from "../components/animations/CollapseGrid";
import { ChatFeatureListCard } from "../components/ChatFeatureListCard";
import { ChatJoinCleanCard } from "../components/ChatJoinCleanCard";
import { ChatTargetsMenuButtonList } from "../components/ChatTargetsMenuButtonList";
import { ChatTargetsModal } from "../components/ChatTargetsModal";
import { ManagedChatList } from "../components/ManagedChatList";
import { MessagesView } from "../components/MessagesView";
import { PaginationBar } from "../components/PaginationBar";
import { ChatDetailSkeleton } from "../components/skeletons/ChatDetailSkeleton";
import { ListSkeletonRows } from "../components/skeletons/ListSkeletonRows";
import { LoadingBox } from "../components/skeletons/LoadingBox";
import {
  MINI_APP_BATCH_KICK_POLL_INTERVAL_MS,
  MINI_APP_CHATS_DEFAULT_PAGE_SIZE,
  MINI_APP_CHATS_PAGE_SIZE_OPTIONS,
} from "../consts/miniApp/chats";
import { getMiniAppTranslations } from "../i18n";
import type { MiniAppTranslations } from "../i18n";
import { useComponentStoreApi } from "../libs/componentStore";
import { truncateDisplayText } from "../libs/formatters";
import {
  isMiniAppForeground,
  subscribeMiniAppForeground,
} from "../libs/telegram";
import {
  ArrowLeftSvgIcon,
  ChatsSvgIcon,
  ChevronDownSvgIcon,
  IdentitiesSvgIcon,
  RefreshSvgIcon,
} from "../resource";
import { useMiniAppStore } from "../store/app";
import type { MiniAppUiStoreState } from "../store/app";
import { createChatsStore } from "../store/chats";
import type { MiniAppChatsStore, MiniAppChatsStoreState } from "../store/chats";
import type { MiniAppChatDetail, MiniAppChatSummary } from "../types/miniApp/chats";
import type { MiniAppLanguage } from "../types/miniApp/ui";

/** `BotPermTagGrid` 已授予 Bot 权限标签网格的属性参数（与 `botPermsExpanded` 隔离，按标签数组与翻译字典浅比较跳过重渲染）。 */
interface BotPermTagGridProps {
  /** 已授予的 Bot 权限标识数组。 */
  readonly grantedLabels: readonly string[];
  /** 当前语言的翻译字典。 */
  readonly t: Readonly<MiniAppTranslations>;
}

/**
 * 渲染已授予的 Bot 权限标签网格。
 *
 * @param props 权限标识数组与翻译字典
 * @returns React 节点
 */
function BotPermTagGridView({
  grantedLabels,
  t,
}: BotPermTagGridProps): React.JSX.Element {
  return (
    <div className="bot-perm-tag-grid">
      {grantedLabels.map(
        (rawLabel: string): React.JSX.Element => (
          <span key={rawLabel} className="bot-perm-tag">
            <span className="bot-perm-tag-dot" />
            <span className="bot-perm-tag-text">
              {t.chats.botPermLabel(rawLabel)}
            </span>
          </span>
        )
      )}
    </div>
  );
}

/** 按属性浅比较跳过重渲染的 Bot 权限标签网格组件。 */
const BotPermTagGrid: React.MemoExoticComponent<typeof BotPermTagGridView> =
  memo(BotPermTagGridView);

/** `ChatOverviewCard` 群概览与 Bot 权限折叠卡片的属性参数。 */
interface ChatOverviewCardProps {
  /** 当前群详情快照。 */
  readonly chatDetail: Readonly<MiniAppChatDetail>;
  /** Bot 权限面板是否处于展开状态。 */
  readonly botPermsExpanded: boolean;
  /** 当前语言的翻译字典。 */
  readonly t: Readonly<MiniAppTranslations>;
  /** 切换 Bot 权限面板展开/收起的回调。 */
  readonly onToggleBotPerms: () => void;
}

/**
 * 渲染群详情页顶部的群标题、统计摘要与可折叠 Bot 权限卡片（与目标弹窗及表单输入状态隔离）。
 *
 * @param props 群详情、权限展开态、翻译字典与切换回调
 * @returns React 节点
 */
function ChatOverviewCardView({
  chatDetail,
  botPermsExpanded,
  t,
  onToggleBotPerms,
}: ChatOverviewCardProps): React.JSX.Element {
  return (
    <div className="card">
      <div className="card-title">
        <span className="chat-title-ellipsis" title={chatDetail.title}>
          {truncateDisplayText(chatDetail.title, 20)}
        </span>
        <span className={`badge ${chatDetail.features.init ? "ok" : "warn"}`}>
          {chatDetail.features.init ? "/init ON" : "/init OFF"}
        </span>
      </div>
      <div className="row-sub" style={{ marginBottom: "10px" }}>
        {t.chats.detailStatsLine(chatDetail)}
      </div>
      {chatDetail.botPermissions === null
        ? (
          <div className="bot-perm-status-box">
            <span>{t.chats.botPermProbing}</span>
          </div>
        )
        : chatDetail.botPermissions.grantedLabels.length === 0
          ? (
            <div className="bot-perm-status-box">
              <span>{t.chats.botPermNone}</span>
            </div>
          )
          : (
            <div
              className={`bot-perm-granted-box ${botPermsExpanded ? "expanded" : ""}`}
            >
              <button
                type="button"
                className="bot-perm-granted-toggle"
                aria-expanded={botPermsExpanded}
                onClick={onToggleBotPerms}
              >
                <span className="bot-perm-granted-head-main">
                  <IdentitiesSvgIcon size={14} />
                  <span className="bot-perm-granted-title">
                    {t.chats.botPermGrantedTitle(
                      chatDetail.botPermissions.grantedLabels.length
                    )}
                  </span>
                </span>
                <span
                  className="bot-perm-chevron-pill"
                  aria-hidden="true"
                >
                  <ChevronDownSvgIcon
                    size={14}
                    className={`chevron-icon ${botPermsExpanded ? "rotated" : ""}`}
                  />
                </span>
              </button>
              <CollapseGrid
                expanded={botPermsExpanded}
                gridClassName="bot-perm-collapse-grid"
                innerClassName="bot-perm-collapse-inner"
              >
                <BotPermTagGrid
                  grantedLabels={chatDetail.botPermissions.grantedLabels}
                  t={t}
                />
              </CollapseGrid>
            </div>
          )}
    </div>
  );
}

/** 按属性浅比较跳过重渲染的群概览与 Bot 权限折叠卡片组件。 */
const ChatOverviewCard: React.MemoExoticComponent<typeof ChatOverviewCardView> =
  memo(ChatOverviewCardView);

/** `ChatsPage` 组件属性。 */
export interface ChatsPageProps {
  /** 可选的状态仓库工厂（默认 `createChatsStore`）。 */
  readonly storeFactory?: () => MiniAppChatsStore;
}

/** `ChatsPage` 主视图订阅的受管群列表与详情状态切片（不含目标弹窗内部草稿与批量清理滑块输入）。 */
type ChatsPageViewSlice = Pick<
  MiniAppChatsStoreState,
  | "chats"
  | "loadingList"
  | "selectedChatId"
  | "chatDetail"
  | "loadingDetail"
  | "botPermsExpanded"
  | "togglingFeature"
  | "targetsMenuOpen"
  | "chatTargets"
  | "viewingMessages"
  | "chatPage"
  | "chatPageSize"
  | "loadChatList"
  | "selectChat"
  | "closeDetail"
  | "openMessages"
  | "closeMessages"
  | "toggleBotPerms"
  | "toggleTargetsMenu"
  | "closeTargetsMenu"
  | "openTargetsModal"
  | "toggleFeature"
  | "pollRunningBatchKick"
  | "cancelPendingRefresh"
  | "setChatPage"
  | "setChatPageSize"
>;

/**
 * 从受管群状态仓库提取 `ChatsPage` 主视图所需字段。
 *
 * @param state 受管群完整状态快照
 * @returns `ChatsPage` 主视图切片
 */
function selectChatsPageViewState(
  state: MiniAppChatsStoreState
): ChatsPageViewSlice {
  return {
    chats: state.chats,
    loadingList: state.loadingList,
    selectedChatId: state.selectedChatId,
    chatDetail: state.chatDetail,
    loadingDetail: state.loadingDetail,
    botPermsExpanded: state.botPermsExpanded,
    togglingFeature: state.togglingFeature,
    targetsMenuOpen: state.targetsMenuOpen,
    chatTargets: state.chatTargets,
    viewingMessages: state.viewingMessages,
    chatPage: state.chatPage,
    chatPageSize: state.chatPageSize,
    loadChatList: state.loadChatList,
    selectChat: state.selectChat,
    closeDetail: state.closeDetail,
    openMessages: state.openMessages,
    closeMessages: state.closeMessages,
    toggleBotPerms: state.toggleBotPerms,
    toggleTargetsMenu: state.toggleTargetsMenu,
    closeTargetsMenu: state.closeTargetsMenu,
    openTargetsModal: state.openTargetsModal,
    toggleFeature: state.toggleFeature,
    pollRunningBatchKick: state.pollRunningBatchKick,
    cancelPendingRefresh: state.cancelPendingRefresh,
    setChatPage: state.setChatPage,
    setChatPageSize: state.setChatPageSize,
  };
}

/**
 * 受管群管理页面：展示已启用 `/init` 的群列表、单群详细状态、进群统计与批量清理、功能开关及热 256 条发言记录。
 * 群内「目标与问答」弹窗与页面主体同级常驻挂载于顶层 `<Fragment>` 下，离开详情页时保留退场过渡。
 *
 * @param props 组件属性
 * @returns React 节点
 */
export function ChatsPage({
  storeFactory = createChatsStore,
}: ChatsPageProps): React.JSX.Element {
  const language: MiniAppLanguage = useMiniAppStore(
    (state: MiniAppUiStoreState): MiniAppLanguage => state.language
  );
  const t: Readonly<MiniAppTranslations> = getMiniAppTranslations(language);
  const store: MiniAppChatsStore = useComponentStoreApi(storeFactory);
  const {
    chats,
    loadingList,
    selectedChatId,
    chatDetail,
    loadingDetail,
    botPermsExpanded,
    togglingFeature,
    targetsMenuOpen,
    chatTargets,
    viewingMessages,
    chatPage,
    chatPageSize,
    loadChatList,
    selectChat,
    closeDetail,
    openMessages,
    closeMessages,
    toggleBotPerms,
    toggleTargetsMenu,
    closeTargetsMenu,
    openTargetsModal,
    toggleFeature,
    pollRunningBatchKick,
    cancelPendingRefresh,
    setChatPage,
    setChatPageSize,
  }: ChatsPageViewSlice = useStore(store, useShallow(selectChatsPageViewState));

  useEffect((): (() => void) => {
    void loadChatList();
    return (): void => {
      cancelPendingRefresh();
    };
  }, [loadChatList, cancelPendingRefresh]);

  const batchKickRunning: boolean = chatDetail?.batchKickRunning === true;
  useEffect((): (() => void) | undefined => {
    if (selectedChatId === null || viewingMessages || !batchKickRunning) {
      return undefined;
    }
    const triggerPoll = (): void => {
      if (!isMiniAppForeground()) {
        return;
      }
      void pollRunningBatchKick();
    };
    const timer: ReturnType<typeof setInterval> = setInterval(
      triggerPoll,
      MINI_APP_BATCH_KICK_POLL_INTERVAL_MS
    );
    const unsubscribeForeground: () => void = subscribeMiniAppForeground(triggerPoll);
    return (): void => {
      clearInterval(timer);
      unsubscribeForeground();
    };
  }, [selectedChatId, viewingMessages, batchKickRunning, pollRunningBatchKick]);

  let pageContent: React.JSX.Element;
  if (selectedChatId !== null && viewingMessages) {
    pageContent = (
      <MessagesView
        chatId={selectedChatId}
        onBack={closeMessages}
      />
    );
  } else if (selectedChatId !== null) {
    pageContent = (
      <section className="animate-fade-in">
        <div className="toolbar chat-detail-toolbar">
          <button
            type="button"
            className="btn icon-btn"
            onClick={closeDetail}
          >
            <ArrowLeftSvgIcon size={14} />
            <span>{t.chats.closeDetailButton}</span>
          </button>
          <div className="chat-detail-toolbar-right">
            <button
              type="button"
              className="btn primary icon-btn"
              onClick={openMessages}
            >
              <ChatsSvgIcon size={14} />
              <span>{t.chats.viewMessagesButton}</span>
            </button>
            <ChatTargetsMenuButtonList
              targetsMenuOpen={targetsMenuOpen}
              chatDetail={chatDetail}
              chatTargets={chatTargets}
              t={t}
              onToggleMenu={toggleTargetsMenu}
              onCloseMenu={closeTargetsMenu}
              onSelectTargetKind={openTargetsModal}
            />
          </div>
        </div>

        {loadingDetail && chatDetail === null
          ? <ChatDetailSkeleton />
          : null}

        {chatDetail !== null
          ? (
            <Fragment>
              <ChatOverviewCard
                chatDetail={chatDetail}
                botPermsExpanded={botPermsExpanded}
                t={t}
                onToggleBotPerms={toggleBotPerms}
              />

              <ChatJoinCleanCard chatDetail={chatDetail} store={store} />

              <ChatFeatureListCard
                chatDetail={chatDetail}
                togglingFeature={togglingFeature}
                language={language}
                t={t}
                onToggleFeature={toggleFeature}
              />
            </Fragment>
          )
          : null}
      </section>
    );
  } else {
    const totalChats: number = chats.length;
    const totalChatPages: number = Math.max(1, Math.ceil(totalChats / chatPageSize));
    const safeChatPage: number = Math.min(totalChatPages, Math.max(1, chatPage));
    const pagedChats: readonly Readonly<MiniAppChatSummary>[] = chats.slice(
      (safeChatPage - 1) * chatPageSize,
      safeChatPage * chatPageSize
    );

    pageContent = (
      <section className="animate-fade-in">
        <div className="toolbar">
          <span className="toolbar-hint">
            <span className="toolbar-icon-badge">
              <ChatsSvgIcon size={16} />
            </span>
            <span>{t.chats.sectionTitle(totalChats)}</span>
          </span>
          <button
            type="button"
            className="btn icon-btn"
            disabled={loadingList}
            onClick={(): void => {
              void loadChatList();
            }}
          >
            <RefreshSvgIcon size={14} className={loadingList ? "spin-icon" : ""} />
            <span>{t.chats.refreshButton}</span>
          </button>
        </div>

        <div className="card identity-list-card">
          {loadingList
            ? (
              <LoadingBox>
                <ListSkeletonRows count={MINI_APP_CHATS_DEFAULT_PAGE_SIZE} />
              </LoadingBox>
            )
            : null}

          {!loadingList && chats.length === 0
            ? <div className="empty">{t.chats.emptyChatsHint}</div>
            : null}

          {!loadingList && chats.length > 0
            ? (
              <ManagedChatList
                chats={pagedChats}
                t={t}
                onSelectChat={selectChat}
              />
            )
            : null}

          <PaginationBar
            page={safeChatPage}
            totalPages={totalChatPages}
            total={totalChats}
            pageSize={chatPageSize}
            pageSizeOptions={MINI_APP_CHATS_PAGE_SIZE_OPTIONS}
            disabled={loadingList}
            onPageChange={setChatPage}
            onPageSizeChange={setChatPageSize}
          />
        </div>
      </section>
    );
  }

  return (
    <Fragment>
      {pageContent}
      <ChatTargetsModal store={store} />
    </Fragment>
  );
}
