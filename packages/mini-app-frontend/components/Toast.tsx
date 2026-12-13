import { useMemo } from "react";
import type React from "react";
import { MINI_APP_TOAST_CLOSE_ANIMATION_MS } from "../consts/miniApp/animation";
import { getMiniAppTranslations } from "../i18n";
import type { MiniAppTranslations } from "../i18n";
import { AlertSvgIcon, CloseSvgIcon, StatusSvgIcon } from "../resource";
import { useMiniAppStore } from "../store/app";
import type { MiniAppToastTone, MiniAppUiStoreState } from "../store/app";
import type { MiniAppLanguage } from "../types/miniApp/ui";
import { useDelayedUnmount } from "./animations/useDelayedUnmount";
import type { DelayedUnmountState } from "./animations/useDelayedUnmount";

/** Toast 淡出动画期间保留的文案、色调与展示序号快照。 */
interface RenderedToastSnapshot {
  /** 提示正文。 */
  readonly text: string;
  /** 提示色调。 */
  readonly tone: MiniAppToastTone;
  /** 递增展示序号。 */
  readonly seq: number;
}

/**
 * 渲染顶部 Toast 提示条：按递增 `toastSeq` 重播连续提示的进入动画，清空时保留快照播放退场动画，退场结束后卸载。
 *
 * @returns React 节点或 `null`
 */
export function Toast(): React.JSX.Element | null {
  const language: MiniAppLanguage = useMiniAppStore(
    (state: MiniAppUiStoreState): MiniAppLanguage => state.language
  );
  const toastText: string = useMiniAppStore(
    (state: MiniAppUiStoreState): string => state.toastText
  );
  const toastTone: MiniAppToastTone = useMiniAppStore(
    (state: MiniAppUiStoreState): MiniAppToastTone => state.toastTone
  );
  const toastSeq: number = useMiniAppStore(
    (state: MiniAppUiStoreState): number => state.toastSeq
  );
  const clearToast: () => void = useMiniAppStore(
    (state: MiniAppUiStoreState): (() => void) => state.clearToast
  );

  const activeToast: Readonly<RenderedToastSnapshot> | null = useMemo(
    (): Readonly<RenderedToastSnapshot> | null =>
      toastText.length > 0
        ? { text: toastText, tone: toastTone, seq: toastSeq }
        : null,
    [toastText, toastTone, toastSeq]
  );

  const {
    displayValue: displayToast,
    isClosing,
  }: Readonly<DelayedUnmountState<Readonly<RenderedToastSnapshot>>> =
    useDelayedUnmount(activeToast, MINI_APP_TOAST_CLOSE_ANIMATION_MS);

  if (displayToast === null) return null;
  const t: Readonly<MiniAppTranslations> = getMiniAppTranslations(language);
  const isWarnOrDanger: boolean =
    displayToast.tone === "warning" || displayToast.tone === "danger";
  return (
    <div
      key={displayToast.seq}
      className={`toast ${isClosing ? "closing" : "show"} toast-${displayToast.tone}`}
      role="status"
      aria-hidden={isClosing}
    >
      <span className="toast-badge" aria-hidden="true">
        {isWarnOrDanger
          ? <AlertSvgIcon size={14} />
          : <StatusSvgIcon size={14} />}
      </span>
      <span className="toast-text">{displayToast.text}</span>
      <button
        type="button"
        className="toast-close"
        disabled={isClosing}
        onClick={clearToast}
        aria-label={t.toastCloseAria}
      >
        <CloseSvgIcon size={14} />
      </button>
    </div>
  );
}
