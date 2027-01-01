import type { MiniAppTranslations } from "../../i18n";
import { resolveActiveConfigFileName } from "../../store/configs";
import type {
  MiniAppConfigsStore,
  MiniAppConfigsStoreState,
} from "../../store/configs";
import type {
  MiniAppConfigFileItem,
  MiniAppConfigFileName,
  MiniAppConfigScope,
} from "../../types/miniAppConfigs";

/** 配置编辑页各细粒度自订阅分区的共享入参。 */
export interface ConfigsSectionProps {
  /** 配置编辑页面独占状态仓库句柄。 */
  readonly store: MiniAppConfigsStore;
  /** 当前语言的界面文案字典。 */
  readonly t: Readonly<MiniAppTranslations>;
}

/** `ConfigsPage` 顶栏与整卡加载切换订阅的最小切片（隔离下拉展开、横幅切换与编辑草稿输入）。 */
export interface ConfigsPageHeaderSlice {
  readonly scope: MiniAppConfigScope;
  readonly loading: boolean;
  readonly isActionSubmitting: boolean;
  readonly loadInitialCatalogAndFile: () => Promise<void>;
  readonly refreshCurrentConfig: () => Promise<void>;
  readonly selectScope: (nextScope: MiniAppConfigScope) => Promise<void>;
}

/** 配置文件下拉选择器分区订阅的细粒度切片（隔离错误横幅与未改变脏状态的逐字输入）。 */
export interface ConfigsFileSelectorSlice {
  readonly scope: MiniAppConfigScope;
  readonly currentItems: readonly Readonly<MiniAppConfigFileItem>[];
  readonly activeFile: MiniAppConfigFileName;
  readonly fileExists: boolean;
  readonly isDirty: boolean;
  readonly fileMenuOpen: boolean;
  readonly isBusy: boolean;
  readonly toggleFileMenu: () => void;
  readonly closeFileMenu: () => void;
  readonly selectFile: (fileName: MiniAppConfigFileName) => Promise<void>;
}

/** 折叠诊断错误横幅分区订阅的细粒度切片。 */
export interface ConfigsErrorBannerSlice {
  readonly resetKey: string;
  readonly errorBanner: string | null;
  readonly dismissErrorBanner: () => void;
}

/** JSON 代码编辑器主体分区订阅的细粒度切片（隔离下拉菜单开关、错误横幅与目录快照）。 */
export interface ConfigsEditorBodySlice {
  readonly activeFile: MiniAppConfigFileName;
  readonly draftContent: string;
  readonly fileExists: boolean;
  readonly isActionSubmitting: boolean;
  readonly setDraftContent: (value: string) => void;
}

/** 底部动作按钮行分区订阅的细粒度切片（逐字输入若不改变脏态或空白态则跳过重渲染）。 */
export interface ConfigsActionsRowSlice {
  readonly saving: boolean;
  readonly formatting: boolean;
  readonly resetting: boolean;
  readonly restarting: boolean;
  readonly isDirty: boolean;
  readonly hasNonBlankDraft: boolean;
  readonly formatDraft: () => Promise<void>;
  readonly resetDraft: () => Promise<void>;
  readonly saveCurrentConfig: () => Promise<void>;
}

/**
 * 提取配置页顶栏与骨架切换所需的最小切片。
 *
 * @param state 配置仓库完整状态快照
 * @returns 顶栏与加载态切片
 */
export function selectConfigsPageHeaderSlice(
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
export function selectConfigsFileSelectorSlice(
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
export function selectConfigsErrorBannerSlice(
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
export function selectConfigsEditorBodySlice(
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
export function selectConfigsActionsRowSlice(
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
