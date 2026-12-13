import { Fragment, memo, useCallback, useEffect, useRef, useState } from "react";
import type React from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { InlineNoticeCollapse } from "../components/animations/CollapseGrid";
import { LoadingDotsWave } from "../components/animations/LoadingDotsWave";
import { ConfigFileSelector } from "../components/ConfigFileSelector";
import { JsonCodeEditor } from "../components/JsonCodeEditor";
import { ConfigEditorSkeleton } from "../components/skeletons/ConfigEditorSkeleton";
import { MINI_APP_MIN_LOADING_MS } from "../consts/miniApp/ui";
import { getMiniAppTranslations } from "../i18n";
import type { MiniAppTranslations } from "../i18n";
import { useComponentStoreApi } from "../libs/componentStore";
import {
  AlertSvgIcon,
  CloseSvgIcon,
  CodeFormatSvgIcon,
  ConfigsSvgIcon,
  RefreshSvgIcon,
  SaveSvgIcon,
} from "../resource";
import { useMiniAppStore } from "../store/app";
import type { MiniAppUiStoreState } from "../store/app";
import {
  createConfigsStore,
  resolveActiveConfigFileName,
} from "../store/configs";
import type {
  MiniAppConfigsStore,
  MiniAppConfigsStoreState,
} from "../store/configs";
import type { MiniAppLanguage } from "../types/miniApp/ui";
import type {
  MiniAppConfigFileItem,
  MiniAppConfigFileName,
  MiniAppConfigScope,
} from "../types/miniAppConfigs";

/** `ConfigsPage` 配置编辑页面组件属性。 */
export interface ConfigsPageProps {
  /** 可选的状态仓库工厂（默认 `createConfigsStore`）。 */
  readonly storeFactory?: () => MiniAppConfigsStore;
}

/** 底部动作按钮显隐过渡骨架钩子入参。 */
interface ActionSkeletonTransitionOptions {
  /** 目标动作按钮当前是否满足可见条件（不含过渡骨架窗口）。 */
  readonly visible: boolean;
  /** 是否抑制显隐切换骨架（用于还原、保存或重启在途与完成后直接退场，避免三点波浪动效期间或结束后再闪骨架）。 */
  readonly suppressTransitions?: boolean;
}

/** 配置编辑页各细粒度自订阅分区的共享入参。 */
interface ConfigsSectionProps {
  /** 配置编辑页面独占状态仓库句柄。 */
  readonly store: MiniAppConfigsStore;
  /** 当前语言的界面文案字典。 */
  readonly t: Readonly<MiniAppTranslations>;
}

/** `ConfigsPage` 顶栏与整卡加载切换订阅的最小切片（隔离下拉展开、横幅切换与编辑草稿输入）。 */
interface ConfigsPageHeaderSlice {
  /** 当前激活的配置分组页签。 */
  readonly scope: MiniAppConfigScope;
  /** 是否正在拉取目录或文件内容。 */
  readonly loading: boolean;
  /** 格式化、还原、保存或服务重启是否处于在途忙碌态。 */
  readonly isActionSubmitting: boolean;
  /** 首次挂载拉取目录与文件动作。 */
  readonly loadInitialCatalogAndFile: () => Promise<void>;
  /** 刷新当前配置动作。 */
  readonly refreshCurrentConfig: () => Promise<void>;
  /** 切换动态/静态配置分组动作。 */
  readonly selectScope: (nextScope: MiniAppConfigScope) => Promise<void>;
}

/** 配置文件下拉选择器分区订阅的细粒度切片（隔离错误横幅与未改变脏状态的逐字输入）。 */
interface ConfigsFileSelectorSlice {
  /** 当前激活的配置分组页签。 */
  readonly scope: MiniAppConfigScope;
  /** 当前分组下的受管配置文件目录列表。 */
  readonly currentItems: readonly Readonly<MiniAppConfigFileItem>[];
  /** 当前选中的配置文件名。 */
  readonly activeFile: MiniAppConfigFileName;
  /** 当前文件在磁盘上是否已存在。 */
  readonly fileExists: boolean;
  /** 当前草稿是否相对已加载基准发生改动。 */
  readonly isDirty: boolean;
  /** 文件下拉菜单是否展开。 */
  readonly fileMenuOpen: boolean;
  /** 加载或动作提交期间是否禁用选择器。 */
  readonly isBusy: boolean;
  /** 切换文件下拉菜单展开状态动作。 */
  readonly toggleFileMenu: () => void;
  /** 关闭文件下拉菜单动作。 */
  readonly closeFileMenu: () => void;
  /** 切换目标配置文件动作。 */
  readonly selectFile: (fileName: MiniAppConfigFileName) => Promise<void>;
}

/** 折叠诊断错误横幅分区订阅的细粒度切片。 */
interface ConfigsErrorBannerSlice {
  /** 切页签或切文件时用于重置折叠容器的稳定键。 */
  readonly resetKey: string;
  /** 当前展示的错误诊断文案（无错误时为 `null`）。 */
  readonly errorBanner: string | null;
  /** 关闭错误诊断横幅动作。 */
  readonly dismissErrorBanner: () => void;
}

/** JSON 代码编辑器主体分区订阅的细粒度切片（隔离下拉菜单开关、错误横幅与目录快照）。 */
interface ConfigsEditorBodySlice {
  /** 当前激活的配置文件名。 */
  readonly activeFile: MiniAppConfigFileName;
  /** 编辑器当前草稿文本。 */
  readonly draftContent: string;
  /** 当前文件在磁盘上是否已存在。 */
  readonly fileExists: boolean;
  /** 动作提交期间是否禁用编辑区。 */
  readonly isActionSubmitting: boolean;
  /** 更新草稿文本动作。 */
  readonly setDraftContent: (value: string) => void;
}

/** 底部动作按钮行分区订阅的细粒度切片（逐字输入若不改变脏态或空白态则跳过重渲染）。 */
interface ConfigsActionsRowSlice {
  /** 是否正在提交保存。 */
  readonly saving: boolean;
  /** 是否正在执行格式化。 */
  readonly formatting: boolean;
  /** 是否正在执行还原修改。 */
  readonly resetting: boolean;
  /** 是否正在执行服务重启。 */
  readonly restarting: boolean;
  /** 当前草稿是否相对已加载基准发生改动。 */
  readonly isDirty: boolean;
  /** 当前草稿去除首尾空白后是否非空。 */
  readonly hasNonBlankDraft: boolean;
  /** 执行 JSON 格式化动作。 */
  readonly formatDraft: () => Promise<void>;
  /** 还原草稿至基准内容动作。 */
  readonly resetDraft: () => Promise<void>;
  /** 提交保存当前配置动作。 */
  readonly saveCurrentConfig: () => Promise<void>;
}

/**
 * 提取配置页顶栏与骨架切换所需的最小切片。
 *
 * @param state 配置仓库完整状态快照
 * @returns 顶栏与加载态切片
 */
function selectConfigsPageHeaderSlice(
  state: MiniAppConfigsStoreState
): ConfigsPageHeaderSlice {
  return {
    scope: state.scope,
    loading: state.loading,
    isActionSubmitting:
      state.saving || state.restarting || state.resetting || state.formatting,
    loadInitialCatalogAndFile: state.loadInitialCatalogAndFile,
    refreshCurrentConfig: state.refreshCurrentConfig,
    selectScope: state.selectScope,
  };
}

/**
 * 提取配置文件下拉选择器分区所需的细粒度切片。
 *
 * @param state 配置仓库完整状态快照
 * @returns 文件选择器切片
 */
function selectConfigsFileSelectorSlice(
  state: MiniAppConfigsStoreState
): ConfigsFileSelectorSlice {
  return {
    scope: state.scope,
    currentItems:
      state.scope === "dynamic" ? state.dynamicFiles : state.staticFiles,
    activeFile: resolveActiveConfigFileName(state),
    fileExists: state.fileExists,
    isDirty: state.draftContent !== state.loadedContent,
    fileMenuOpen: state.fileMenuOpen,
    isBusy:
      state.loading ||
      state.saving ||
      state.restarting ||
      state.resetting ||
      state.formatting,
    toggleFileMenu: state.toggleFileMenu,
    closeFileMenu: state.closeFileMenu,
    selectFile: state.selectFile,
  };
}

/**
 * 提取诊断错误横幅分区所需的细粒度切片。
 *
 * @param state 配置仓库完整状态快照
 * @returns 错误横幅切片
 */
function selectConfigsErrorBannerSlice(
  state: MiniAppConfigsStoreState
): ConfigsErrorBannerSlice {
  return {
    resetKey: `${state.scope}:${resolveActiveConfigFileName(state)}`,
    errorBanner: state.errorBanner,
    dismissErrorBanner: state.dismissErrorBanner,
  };
}

/**
 * 提取 JSON 代码编辑器主体分区所需的细粒度切片。
 *
 * @param state 配置仓库完整状态快照
 * @returns 代码编辑器主体切片
 */
function selectConfigsEditorBodySlice(
  state: MiniAppConfigsStoreState
): ConfigsEditorBodySlice {
  return {
    activeFile: resolveActiveConfigFileName(state),
    draftContent: state.draftContent,
    fileExists: state.fileExists,
    isActionSubmitting:
      state.saving || state.restarting || state.resetting || state.formatting,
    setDraftContent: state.setDraftContent,
  };
}

/**
 * 提取底部动作按钮行分区所需的细粒度切片。
 *
 * @param state 配置仓库完整状态快照
 * @returns 底部动作按钮切片
 */
function selectConfigsActionsRowSlice(
  state: MiniAppConfigsStoreState
): ConfigsActionsRowSlice {
  return {
    saving: state.saving,
    formatting: state.formatting,
    resetting: state.resetting,
    restarting: state.restarting,
    isDirty: state.draftContent !== state.loadedContent,
    hasNonBlankDraft: state.draftContent.trim().length > 0,
    formatDraft: state.formatDraft,
    resetDraft: state.resetDraft,
    saveCurrentConfig: state.saveCurrentConfig,
  };
}

/**
 * 在底部动作按钮显现（`false -> true`）或被动隐藏（`true -> false`）时同步开启一次最短骨架占位窗口：
 * 状态切换首帧即返回 `true` 以渲染对应尺寸骨架占位并在 `MINI_APP_MIN_LOADING_MS` 后结束过渡；
 * 持续保持同一可见态（如继续编辑、不改变脏状态的格式化或退回空白态前已隐藏）时不重复触发，窗内发生反向切换时立即重置并按新方向重新计时；
 * 当 `suppressTransitions` 为 `true` 或刚由 `true` 结束（还原、保存或重启在途及完成退场）时不触发且立即终止骨架；
 * 整卡切入加载态时所属分区卸载并自动清理计时器。
 *
 * @param options 按钮显隐状态与抑制控制项
 * @param options.visible 目标动作按钮当前是否满足可见条件
 * @param options.suppressTransitions 是否抑制显隐切换骨架（默认 `false`）
 * @returns 当前是否处于显现或隐藏骨架过渡窗口
 */
function useActionSkeletonTransition({
  visible,
  suppressTransitions = false,
}: Readonly<ActionSkeletonTransitionOptions>): boolean {
  const prevVisibleRef: React.RefObject<boolean> = useRef<boolean>(visible);
  const prevSuppressRef: React.RefObject<boolean> = useRef<boolean>(
    suppressTransitions
  );
  const epochRef: React.RefObject<number> = useRef<number>(0);
  const activeRef: React.RefObject<boolean> = useRef<boolean>(false);
  const [settledEpoch, setSettledEpoch]: [
    number,
    React.Dispatch<React.SetStateAction<number>>
  ] = useState<number>(0);

  const transitionedWithSuppression: boolean =
    suppressTransitions || prevSuppressRef.current;
  if (visible !== prevVisibleRef.current) {
    prevVisibleRef.current = visible;
    if (transitionedWithSuppression) {
      activeRef.current = false;
    } else {
      epochRef.current += 1;
      activeRef.current = true;
    }
  } else if (suppressTransitions) {
    activeRef.current = false;
  }
  prevSuppressRef.current = suppressTransitions;

  const currentEpoch: number = epochRef.current;
  const isTransitioning: boolean =
    activeRef.current && settledEpoch < currentEpoch;

  useEffect((): (() => void) | undefined => {
    if (!isTransitioning) {
      return undefined;
    }
    const targetEpoch: number = currentEpoch;
    const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      if (epochRef.current === targetEpoch) {
        activeRef.current = false;
      }
      setSettledEpoch(targetEpoch);
    }, MINI_APP_MIN_LOADING_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [currentEpoch, isTransitioning]);

  return isTransitioning;
}

/**
 * 按细粒度切片自订阅渲染受管配置文件下拉选择器，隔离菜单开合与主编辑器草稿重渲染。
 *
 * @param props 仓库句柄与文案字典
 * @returns React 节点
 */
function ConfigsFileSelectorSectionView({
  store,
  t,
}: ConfigsSectionProps): React.JSX.Element {
  const {
    scope,
    currentItems,
    activeFile,
    fileExists,
    isDirty,
    fileMenuOpen,
    isBusy,
    toggleFileMenu,
    closeFileMenu,
    selectFile,
  }: ConfigsFileSelectorSlice = useStore(
    store,
    useShallow(selectConfigsFileSelectorSlice)
  );
  const handleSelectFile: (fileName: MiniAppConfigFileName) => void =
    useCallback(
      (fileName: MiniAppConfigFileName): void => {
        void selectFile(fileName);
      },
      [selectFile]
    );

  return (
    <ConfigFileSelector
      scope={scope}
      items={currentItems}
      selectedFile={activeFile}
      fileExists={fileExists}
      isDirty={isDirty}
      menuOpen={fileMenuOpen}
      disabled={isBusy}
      t={t}
      onToggleMenu={toggleFileMenu}
      onCloseMenu={closeFileMenu}
      onSelectFile={handleSelectFile}
    />
  );
}

/** 仓库句柄与文案引用不变时跳过父级重渲染的配置文件下拉选择器分区。 */
const ConfigsFileSelectorSection: React.MemoExoticComponent<
  typeof ConfigsFileSelectorSectionView
> = memo(ConfigsFileSelectorSectionView);

/**
 * 按细粒度切片自订阅渲染折叠式语法/校验错误诊断横幅，避免横幅显隐牵动代码编辑器重渲染。
 *
 * @param props 仓库句柄与文案字典
 * @returns React 节点
 */
function ConfigsErrorBannerSectionView({
  store,
  t,
}: ConfigsSectionProps): React.JSX.Element {
  const {
    resetKey,
    errorBanner,
    dismissErrorBanner,
  }: ConfigsErrorBannerSlice = useStore(
    store,
    useShallow(selectConfigsErrorBannerSlice)
  );

  return (
    <InlineNoticeCollapse activeValue={errorBanner} resetKey={resetKey}>
      {(bannerText: string): React.JSX.Element => (
        <div className="configs-error-banner" role="alert">
          <div className="configs-error-banner-head">
            <span className="configs-error-banner-title">
              <AlertSvgIcon size={15} />
              <span>{t.configs.errorBannerTitle}</span>
            </span>
            <button
              type="button"
              className="btn icon-btn configs-error-dismiss-btn"
              aria-label={t.sidebarCloseAria}
              onClick={dismissErrorBanner}
            >
              <CloseSvgIcon size={13} />
            </button>
          </div>
          <pre className="configs-error-banner-detail">{bannerText}</pre>
        </div>
      )}
    </InlineNoticeCollapse>
  );
}

/** 仓库句柄与文案引用不变时跳过父级重渲染的错误诊断横幅分区。 */
const ConfigsErrorBannerSection: React.MemoExoticComponent<
  typeof ConfigsErrorBannerSectionView
> = memo(ConfigsErrorBannerSectionView);

/**
 * 按细粒度切片自订阅渲染缺失文件提示与 `JsonCodeEditor`，避免下拉菜单或横幅变化触发大文档高亮节点重协调。
 *
 * @param props 仓库句柄与文案字典
 * @returns React 节点
 */
function ConfigsEditorBodySectionView({
  store,
  t,
}: ConfigsSectionProps): React.JSX.Element {
  const {
    activeFile,
    draftContent,
    fileExists,
    isActionSubmitting,
    setDraftContent,
  }: ConfigsEditorBodySlice = useStore(
    store,
    useShallow(selectConfigsEditorBodySlice)
  );

  return (
    <Fragment>
      {!fileExists ? (
        <div className="configs-missing-file-hint">
          {t.configs.missingFileHint(activeFile)}
        </div>
      ) : null}

      <JsonCodeEditor
        fileName={activeFile}
        value={draftContent}
        fileExists={fileExists}
        disabled={isActionSubmitting}
        t={t}
        onChange={setDraftContent}
      />
    </Fragment>
  );
}

/** 仓库句柄与文案引用不变时跳过父级重渲染的 JSON 代码编辑器主体分区。 */
const ConfigsEditorBodySection: React.MemoExoticComponent<
  typeof ConfigsEditorBodySectionView
> = memo(ConfigsEditorBodySectionView);

/**
 * 按细粒度切片自订阅渲染底部格式化、还原修改与保存按钮行及其骨架占位过渡窗口。
 *
 * @param props 仓库句柄与文案字典
 * @returns React 节点
 */
function ConfigsActionsRowSectionView({
  store,
  t,
}: ConfigsSectionProps): React.JSX.Element {
  const {
    saving,
    formatting,
    resetting,
    restarting,
    isDirty,
    hasNonBlankDraft,
    formatDraft,
    resetDraft,
    saveCurrentConfig,
  }: ConfigsActionsRowSlice = useStore(
    store,
    useShallow(selectConfigsActionsRowSlice)
  );

  const handleFormatClick: () => void = useCallback((): void => {
    void formatDraft();
  }, [formatDraft]);
  const handleResetClick: () => void = useCallback((): void => {
    void resetDraft();
  }, [resetDraft]);
  const handleSaveClick: () => void = useCallback((): void => {
    void saveCurrentConfig();
  }, [saveCurrentConfig]);

  const isSaveSubmitting: boolean = saving || restarting;
  const isDismissSubmitting: boolean = isSaveSubmitting || resetting;
  const isActionSubmitting: boolean = isDismissSubmitting || formatting;
  const showResetButton: boolean = isDirty || resetting;
  const showSaveButton: boolean =
    (isDirty && hasNonBlankDraft) || isSaveSubmitting;
  const isResetTransitioning: boolean = useActionSkeletonTransition({
    visible: showResetButton,
    suppressTransitions: isDismissSubmitting,
  });
  const isSaveTransitioning: boolean = useActionSkeletonTransition({
    visible: showSaveButton,
    suppressTransitions: isDismissSubmitting,
  });

  return (
    <div className="configs-actions-row">
      <div className="configs-actions-secondary">
        <button
          type="button"
          className={`btn icon-btn configs-format-btn${formatting ? " is-loading" : ""}`}
          disabled={isActionSubmitting || (!formatting && !hasNonBlankDraft)}
          aria-busy={formatting}
          onClick={handleFormatClick}
        >
          {formatting ? (
            <LoadingDotsWave />
          ) : (
            <Fragment>
              <CodeFormatSvgIcon size={14} />
              <span>{t.configs.formatButton}</span>
            </Fragment>
          )}
        </button>
        {showResetButton || isResetTransitioning ? (
          isResetTransitioning && !resetting ? (
            <div
              className="skeleton-line config-skeleton-btn-sm"
              aria-busy="true"
              aria-hidden="true"
            />
          ) : (
            <button
              type="button"
              className={`btn icon-btn configs-reset-btn${resetting ? " is-loading" : ""}`}
              disabled={isActionSubmitting}
              aria-busy={resetting}
              onClick={handleResetClick}
            >
              {resetting ? (
                <LoadingDotsWave />
              ) : (
                <span>{t.configs.resetButton}</span>
              )}
            </button>
          )
        ) : null}
      </div>

      {showSaveButton || isSaveTransitioning ? (
        isSaveTransitioning && !isSaveSubmitting ? (
          <div
            className="skeleton-line config-skeleton-btn-primary"
            aria-busy="true"
            aria-hidden="true"
          />
        ) : (
          <button
            type="button"
            className={`btn primary icon-btn configs-save-btn${isSaveSubmitting ? " is-loading" : ""}`}
            disabled={isActionSubmitting}
            aria-busy={isSaveSubmitting}
            onClick={handleSaveClick}
          >
            {isSaveSubmitting ? (
              <LoadingDotsWave />
            ) : (
              <Fragment>
                <SaveSvgIcon size={14} />
                <span>{t.configs.saveButton}</span>
              </Fragment>
            )}
          </button>
        )
      ) : null}
    </div>
  );
}

/** 仓库句柄与文案引用不变时跳过父级重渲染的底部动作按钮行分区。 */
const ConfigsActionsRowSection: React.MemoExoticComponent<
  typeof ConfigsActionsRowSectionView
> = memo(ConfigsActionsRowSectionView);

/**
 * 渲染配置编辑顶层页面：
 * - 顶部固定单行展示「动态配置 / 静态配置」双子页签与刷新按钮，双页签保持一致高度；
 * - 下拉选择器切换受管白名单 JSON 配置文件，未保存切换时先经确认弹窗拦截；
 * - 主体自适应填满剩余窗口高度，加载态直接等高渲染骨架屏，就绪后渐入搭载主题自适应 JSON 词法高亮代码编辑器、折叠式校验诊断横幅、一键 2 空格格式化、还原修改与会话加密保存的主编辑卡片；
 * - 通过 `useComponentStoreApi` 与 `useShallow` 细粒度分区订阅隔离下拉菜单开合、错误横幅切换、编辑草稿逐字输入与底部动作按钮行重渲染；
 * - 未产生修改时隐藏「还原修改」与「保存」按钮；草稿发生修改使隐藏按钮显现，或因删改草稿及格式化对齐基准内容使按钮被动消失时，先各自以对应尺寸骨架占位播放 `MINI_APP_MIN_LOADING_MS` 扫光动画再落定（继续编辑或重复同态不触发）；点击「格式化」、「还原修改」或「保存」（及静态配置保存后的服务重启）在途期间对应按钮切换为电流扫光与三点波浪加载态，还原、保存或重启完成后直接退场移除不闪骨架，静态配置变更保存成功后主动弹窗询问是否立即执行 `systemctl restart copy-ninjia`。
 *
 * @param props 组件属性
 * @returns React 节点
 */
export function ConfigsPage({
  storeFactory = createConfigsStore,
}: ConfigsPageProps): React.JSX.Element {
  const language: MiniAppLanguage = useMiniAppStore(
    (state: MiniAppUiStoreState): MiniAppLanguage => state.language
  );
  const t: Readonly<MiniAppTranslations> = getMiniAppTranslations(language);
  const store: MiniAppConfigsStore = useComponentStoreApi(storeFactory);
  const {
    scope,
    loading,
    isActionSubmitting,
    loadInitialCatalogAndFile,
    refreshCurrentConfig,
    selectScope,
  }: ConfigsPageHeaderSlice = useStore(
    store,
    useShallow(selectConfigsPageHeaderSlice)
  );

  useEffect((): void => {
    void loadInitialCatalogAndFile();
  }, [loadInitialCatalogAndFile]);

  const handleSelectDynamicScope: () => void = useCallback((): void => {
    void selectScope("dynamic");
  }, [selectScope]);
  const handleSelectStaticScope: () => void = useCallback((): void => {
    void selectScope("static");
  }, [selectScope]);
  const handleRefreshClick: () => void = useCallback((): void => {
    void refreshCurrentConfig();
  }, [refreshCurrentConfig]);

  const isBusy: boolean = loading || isActionSubmitting;

  return (
    <section className="configs-page">
      <div className="subtabs-bar configs-subtabs-bar">
        <div className="subtabs-group">
          <button
            type="button"
            className={`subtab-btn ${scope === "dynamic" ? "active" : ""}`}
            disabled={isActionSubmitting}
            onClick={handleSelectDynamicScope}
          >
            <ConfigsSvgIcon size={14} />
            <span>{t.configs.dynamicTab}</span>
          </button>
          <button
            type="button"
            className={`subtab-btn ${scope === "static" ? "active" : ""}`}
            disabled={isActionSubmitting}
            onClick={handleSelectStaticScope}
          >
            <span>{t.configs.staticTab}</span>
          </button>
        </div>

        <button
          type="button"
          className="btn icon-btn"
          disabled={isBusy}
          onClick={handleRefreshClick}
        >
          <RefreshSvgIcon size={14} className={loading ? "spin-icon" : ""} />
          <span>{t.configs.refreshButton}</span>
        </button>
      </div>

      <ConfigsFileSelectorSection store={store} t={t} />
      <ConfigsErrorBannerSection store={store} t={t} />

      {loading ? (
        <ConfigEditorSkeleton />
      ) : (
        <div className="card configs-editor-card animate-fade-in">
          <ConfigsEditorBodySection store={store} t={t} />
          <ConfigsActionsRowSection store={store} t={t} />
        </div>
      )}
    </section>
  );
}
