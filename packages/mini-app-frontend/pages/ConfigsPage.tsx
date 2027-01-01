import { useCallback, useEffect } from "react";
import type React from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { ConfigEditorSkeleton } from "../components/skeletons/ConfigEditorSkeleton";
import { getMiniAppTranslations } from "../i18n";
import type { MiniAppTranslations } from "../i18n";
import { useComponentStoreApi } from "../libs/componentStore";
import { ConfigsSvgIcon, RefreshSvgIcon } from "../resource";
import { useMiniAppStore } from "../store/app";
import type { MiniAppUiStoreState } from "../store/app";
import { createConfigsStore } from "../store/configs";
import type { MiniAppConfigsStore } from "../store/configs";
import type { MiniAppLanguage } from "../types/miniApp/ui";
import {
  ConfigsActionsRowSection,
  ConfigsEditorBodySection,
  ConfigsErrorBannerSection,
  ConfigsFileSelectorSection,
} from "./configs/ConfigsSections";
import { selectConfigsPageHeaderSlice } from "./configs/selectors";
import type { ConfigsPageHeaderSlice } from "./configs/selectors";

/** `ConfigsPage` 配置编辑页面组件属性。 */
export interface ConfigsPageProps {
  /** 可选的状态仓库工厂（默认 `createConfigsStore`）。 */
  readonly storeFactory?: () => MiniAppConfigsStore;
}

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
