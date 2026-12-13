import { useEffect } from "react";

/** 支持监听全局 `keydown` 以响应 `Escape` 键关闭弹窗的事件最小接口。 */
interface KeydownEventLike {
  /** 按键标识名。 */
  readonly key?: string;
  /** 事件是否已被更顶层弹窗消费。 */
  readonly defaultPrevented?: boolean;
  /** 标记事件已消费，避免下层弹窗重复关闭。 */
  readonly preventDefault?: () => void;
}

/** 支持注册与移除 `keydown` 事件监听的文档宿主最小接口。 */
interface KeydownDocumentHost {
  readonly addEventListener?: (
    type: "keydown",
    listener: (event: KeydownEventLike) => void
  ) => void;
  readonly removeEventListener?: (
    type: "keydown",
    listener: (event: KeydownEventLike) => void
  ) => void;
}

/**
 * 在弹窗处于激活态时监听文档级 `Escape` 按键事件并触发关闭回调；
 * 已被顶层弹窗调用 `preventDefault()` 消费的事件不再向下穿透。
 *
 * @param enabled 当前弹窗是否处于可响应 `Escape` 关闭的激活状态
 * @param onEscape 命中未消费的 `Escape` 键时执行的关闭回调；返回 `false` 表示本次未消费事件
 */
export function useModalEscapeKey(
  enabled: boolean,
  onEscape: () => boolean | void
): void {
  useEffect((): (() => void) | undefined => {
    if (!enabled) {
      return undefined;
    }
    const doc: KeydownDocumentHost | undefined = (
      globalThis as { readonly document?: KeydownDocumentHost }
    ).document;
    if (typeof doc?.addEventListener !== "function") {
      return undefined;
    }
    const handleKeyDown = (event: KeydownEventLike): void => {
      if (event.key !== "Escape" || event.defaultPrevented === true) {
        return;
      }
      if (onEscape() !== false) {
        event.preventDefault?.();
      }
    };
    doc.addEventListener("keydown", handleKeyDown);
    return (): void => {
      doc.removeEventListener?.("keydown", handleKeyDown);
    };
  }, [enabled, onEscape]);
}
