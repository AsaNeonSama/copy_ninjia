import { Fragment, memo, useCallback, useEffect, useState } from "react";
import type React from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { InlineNoticeCollapse } from "../../components/animations/CollapseGrid";
import { LoadingDotsWave } from "../../components/animations/LoadingDotsWave";
import { ConfigFileSelector } from "../../components/ConfigFileSelector";
import { JsonCodeEditor } from "../../components/JsonCodeEditor";
import { MINI_APP_MIN_LOADING_MS } from "../../consts/miniApp/ui";
import {
  AlertSvgIcon,
  CloseSvgIcon,
  CodeFormatSvgIcon,
  SaveSvgIcon,
} from "../../resource";
import type { MiniAppConfigFileName } from "../../types/miniAppConfigs";
import {
  selectConfigsActionsRowSlice,
  selectConfigsEditorBodySlice,
  selectConfigsErrorBannerSlice,
  selectConfigsFileSelectorSlice,
} from "./selectors";
import type {
  ConfigsActionsRowSlice,
  ConfigsEditorBodySlice,
  ConfigsErrorBannerSlice,
  ConfigsFileSelectorSlice,
  ConfigsSectionProps,
} from "./selectors";

/** 底部动作按钮显隐过渡骨架钩子入参。 */
interface ActionSkeletonTransitionOptions {
  /** 目标动作按钮当前是否满足可见条件（不含过渡骨架窗口）。 */
  readonly visible: boolean;
  /** 是否抑制显隐切换骨架（用于还原、保存或重启在途与完成后直接退场，避免三点波浪动效期间或结束后再闪骨架）。 */
  readonly suppressTransitions?: boolean;
}

/** 底部动作按钮显隐过渡骨架钩子的不可变派生状态。 */
interface ActionSkeletonTransitionState {
  /** 上一次渲染记录的目标可见性。 */
  readonly prevVisible: boolean;
  /** 上一次渲染记录的抑制切换标志。 */
  readonly prevSuppress: boolean;
  /** 当前过渡窗口代际序号（每次有效显隐切换递增）。 */
  readonly epoch: number;
  /** 当前是否处于显现或隐藏骨架占位过渡窗口。 */
  readonly active: boolean;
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
  const [state, setState]: [
    ActionSkeletonTransitionState,
    React.Dispatch<React.SetStateAction<ActionSkeletonTransitionState>>
  ] = useState<ActionSkeletonTransitionState>(
    (): ActionSkeletonTransitionState => ({
      prevVisible: visible,
      prevSuppress: suppressTransitions,
      epoch: 0,
      active: false,
    })
  );

  let effectiveState: ActionSkeletonTransitionState = state;
  if (
    visible !== state.prevVisible ||
    suppressTransitions !== state.prevSuppress
  ) {
    const transitionedWithSuppression: boolean =
      suppressTransitions || state.prevSuppress;
    let nextEpoch: number = state.epoch;
    let nextActive: boolean = state.active;
    if (visible !== state.prevVisible) {
      if (transitionedWithSuppression) {
        nextActive = false;
      } else {
        nextEpoch = state.epoch + 1;
        nextActive = true;
      }
    } else if (suppressTransitions) {
      nextActive = false;
    }
    effectiveState = {
      prevVisible: visible,
      prevSuppress: suppressTransitions,
      epoch: nextEpoch,
      active: nextActive,
    };
    setState(effectiveState);
  }

  const currentEpoch: number = effectiveState.epoch;
  const isTransitioning: boolean = effectiveState.active;

  useEffect((): (() => void) | undefined => {
    if (!isTransitioning) {
      return undefined;
    }
    const targetEpoch: number = currentEpoch;
    const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      setState(
        (prev: ActionSkeletonTransitionState): ActionSkeletonTransitionState =>
          prev.epoch === targetEpoch && prev.active
            ? { ...prev, active: false }
            : prev
      );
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
export const ConfigsFileSelectorSection: React.MemoExoticComponent<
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
export const ConfigsErrorBannerSection: React.MemoExoticComponent<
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
export const ConfigsEditorBodySection: React.MemoExoticComponent<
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
export const ConfigsActionsRowSection: React.MemoExoticComponent<
  typeof ConfigsActionsRowSectionView
> = memo(ConfigsActionsRowSectionView);
