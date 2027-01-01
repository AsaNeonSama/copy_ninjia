import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type React from "react";
import {
  MINI_APP_INLINE_NOTICE_GRID_CLASS_NAME,
  MINI_APP_INLINE_NOTICE_INNER_CLASS_NAME,
} from "../../consts/animation";
import { MINI_APP_FLIP_COLLAPSE_CONTENT_RETAIN_MS } from "../../consts/miniApp/animation";
import { useFlipCollapseLayoutEffect } from "./flipCollapse";
import type {
  FlipAnimatableElement,
  FlipFollowScrollResolver,
  UseFlipCollapseLayoutEffectResult,
} from "./flipCollapse";
import { useDelayedUnmount } from "./useDelayedUnmount";
import type { DelayedUnmountState } from "./useDelayedUnmount";

/** `CollapseGrid` 展开/收起过渡容器组件的属性参数。 */
export interface CollapseGridProps {
  /** 是否处于展开态（为 `true` 时附加 `.expanded` 类名，否则设置 `aria-hidden="true"`）。 */
  readonly expanded: boolean;
  /** 外层 CSS Grid 容器类名。 */
  readonly gridClassName: string;
  /** 内层裁剪容器类名（定义 `overflow: hidden; min-height: 0`）。 */
  readonly innerClassName: string;
  /** 面板上下文重置键（如弹窗当前激活的 Tab 键）：该键变化时直接同步新状态，不触发折叠动画。 */
  readonly resetKey?: string | null;
  /** 是否同步对内层节点执行透明度过渡（缺省按容器类名自动判定）。 */
  readonly fadeInner?: boolean;
  /** 首次挂载即处于展开态时是否从零高播放展开过渡（缺省 `false`）。 */
  readonly animateOnInitialExpand?: boolean;
  /** 可选的外层网格容器节点引用（供父组件读取实时几何位置与飞行态标志）。 */
  readonly containerRef?: React.RefObject<FlipAnimatableElement | null>;
  /** 展开起始时解析同帧视口跟滚目标的回调（入参为外层网格节点与展开完成后的高度）。 */
  readonly resolveFollowScroll?: FlipFollowScrollResolver;
  /** 收起起始时解析同帧视口滚动目标的回调（入参为外层网格节点与将收掉的高度）。 */
  readonly resolveCollapseScroll?: FlipFollowScrollResolver;
  /** 折叠面板内部子节点。 */
  readonly children: React.ReactNode;
}

/**
 * 通用折叠展开/收起包装组件：在绘制前单次测量目标高度，由单一帧时钟逐帧同步驱动外层 `height`、内层 `translate3d`/`opacity` 及可选视口跟滚。
 *
 * @param props 展开状态、外层/内层类名、上下文重置键、透明度过渡标志、首次展开动画标志、视口滚动解析回调与子节点
 * @returns React 节点
 */
export function CollapseGrid({
  expanded,
  gridClassName,
  innerClassName,
  resetKey,
  fadeInner,
  animateOnInitialExpand,
  containerRef,
  resolveFollowScroll,
  resolveCollapseScroll,
  children,
}: CollapseGridProps): React.JSX.Element {
  const {
    gridRef,
    innerRef,
    isClosing,
  }: UseFlipCollapseLayoutEffectResult = useFlipCollapseLayoutEffect({
    expanded,
    resetKey,
    fadeInner,
    animateOnInitialExpand,
    gridRef: containerRef,
    resolveFollowScroll,
    resolveCollapseScroll,
  });
  return (
    <div
      ref={gridRef}
      className={`${gridClassName} ${expanded ? "expanded" : ""}${isClosing ? " flip-closing" : ""}`}
      aria-hidden={!expanded}
    >
      <div
        ref={innerRef}
        className={innerClassName}
      >
        {children}
      </div>
    </div>
  );
}

/** `InlineNoticeCollapse` 页内提示横幅/操作结果/进度提示统一折叠包装组件的属性参数。 */
export interface InlineNoticeCollapseProps<T> {
  /** 当前激活的提示数据（关闭态传入 `null`，收起飞行期间自动保留上一份非空快照直至动画结束）。 */
  readonly activeValue: T | null;
  /** 可选上下文切换键（切换时直接同步状态而不播放跨上下文折叠动画）。 */
  readonly resetKey?: string | number | null;
  /** 首次挂载即有非空值时是否播放展开过渡（缺省 `false`）。 */
  readonly animateOnInitialExpand?: boolean;
  /** 根据当前展示快照渲染内部提示节点的渲染函数。 */
  readonly children: (value: T) => React.ReactNode;
}

/**
 * 为页内错误横幅、批量操作结果卡片与上传进度提示提供统一的折叠展开/收起过渡与延迟卸载包装组件。
 *
 * @param props 当前提示值、可选上下文重置键、首次展开动画标志与渲染回调
 * @returns React 节点
 */
export function InlineNoticeCollapse<T>({
  activeValue,
  resetKey,
  animateOnInitialExpand = false,
  children,
}: InlineNoticeCollapseProps<T>): React.JSX.Element {
  const normalizedResetKey: string | null | undefined =
    typeof resetKey === "number" ? String(resetKey) : resetKey;
  const { displayValue }: Readonly<DelayedUnmountState<T>> = useDelayedUnmount(
    activeValue,
    MINI_APP_FLIP_COLLAPSE_CONTENT_RETAIN_MS,
    normalizedResetKey ?? undefined
  );
  return (
    <CollapseGrid
      expanded={activeValue !== null}
      gridClassName={MINI_APP_INLINE_NOTICE_GRID_CLASS_NAME}
      innerClassName={MINI_APP_INLINE_NOTICE_INNER_CLASS_NAME}
      resetKey={normalizedResetKey}
      fadeInner
      animateOnInitialExpand={animateOnInitialExpand}
    >
      {displayValue !== null ? children(displayValue) : null}
    </CollapseGrid>
  );
}

/** `TriggerCollapseGrid` 触发按钮逆向折叠容器组件的属性参数。 */
export interface TriggerCollapseGridProps {
  /** 是否已收起触发器（为 `true` 时附加 `.collapsed` 类名并设置 `aria-hidden="true"`）。 */
  readonly collapsed: boolean;
  /** 外层 CSS Grid 触发器折叠类名。 */
  readonly gridClassName: string;
  /** 内层裁剪容器类名。 */
  readonly innerClassName: string;
  /** 面板上下文重置键（如弹窗当前激活的 Tab 键）：该键变化时直接同步新状态，不触发折叠动画。 */
  readonly resetKey?: string | null;
  /** 触发按钮子节点。 */
  readonly children: React.ReactNode;
}

/** `TriggerCollapseGrid` 渲染期按 `collapsed` 与 `resetKey` 派生 `.flip-closing` 类名的不可变状态快照。 */
interface TriggerCollapseRenderState {
  /** 上一次渲染记录的收起状态。 */
  readonly prevCollapsed: boolean;
  /** 上一次渲染记录的上下文重置键。 */
  readonly prevResetKey: string | null;
  /** 当前是否处于收起过渡飞行期。 */
  readonly closing: boolean;
}

/**
 * 触发按钮逆向折叠容器组件：与下方编辑表单互换时，由配对的 `CollapseGrid` 统一协同驱动交叉滑动与高度过渡。
 *
 * @param props 收起状态、外层/内层类名、可选上下文重置键与触发按钮子节点
 * @returns React 节点
 */
export function TriggerCollapseGrid({
  collapsed,
  gridClassName,
  innerClassName,
  resetKey = null,
  children,
}: TriggerCollapseGridProps): React.JSX.Element {
  const triggerRef: React.RefObject<FlipAnimatableElement | null> =
    useRef<FlipAnimatableElement | null>(null);
  const transitionOwnedClosingRef: React.RefObject<boolean> =
    useRef<boolean>(false);
  const [renderState, setRenderState]: [
    TriggerCollapseRenderState,
    React.Dispatch<React.SetStateAction<TriggerCollapseRenderState>>
  ] = useState<TriggerCollapseRenderState>(
    (): TriggerCollapseRenderState => ({
      prevCollapsed: collapsed,
      prevResetKey: resetKey,
      closing: false,
    })
  );

  let isClosing: boolean = renderState.closing && collapsed;
  if (renderState.prevResetKey !== resetKey) {
    isClosing = false;
    setRenderState({
      prevCollapsed: collapsed,
      prevResetKey: resetKey,
      closing: false,
    });
  } else if (renderState.prevCollapsed !== collapsed) {
    const nextClosing: boolean = !renderState.prevCollapsed && collapsed;
    isClosing = nextClosing;
    setRenderState({
      prevCollapsed: collapsed,
      prevResetKey: resetKey,
      closing: nextClosing,
    });
  }

  const hasDomDocument: boolean =
    (globalThis as { readonly document?: unknown }).document !== undefined;
  const useIsoLayoutEffect: typeof useEffect = hasDomDocument
    ? useLayoutEffect
    : useEffect;

  useIsoLayoutEffect((): (() => void) | undefined => {
    const triggerEl: FlipAnimatableElement | null = triggerRef.current;
    if (triggerEl === null) {
      return undefined;
    }
    const handleClosingChange = (nextClosing: boolean): void => {
      transitionOwnedClosingRef.current = nextClosing;
      setRenderState(
        (prev: TriggerCollapseRenderState): TriggerCollapseRenderState =>
          prev.closing === nextClosing ? prev : { ...prev, closing: nextClosing }
      );
    };
    triggerEl.onFlipTriggerClosingChange = handleClosingChange;
    return (): void => {
      transitionOwnedClosingRef.current = false;
      if (triggerEl.onFlipTriggerClosingChange === handleClosingChange) {
        delete triggerEl.onFlipTriggerClosingChange;
      }
    };
  }, []);

  useEffect((): void => {
    if (!isClosing) {
      transitionOwnedClosingRef.current = false;
      return;
    }
    if (!transitionOwnedClosingRef.current) {
      setRenderState(
        (prev: TriggerCollapseRenderState): TriggerCollapseRenderState =>
          prev.closing ? { ...prev, closing: false } : prev
      );
    }
  }, [collapsed, isClosing, resetKey]);

  return (
    <div
      ref={triggerRef}
      data-flip-trigger="1"
      className={`${gridClassName} ${collapsed ? "collapsed" : ""}${isClosing ? " flip-closing" : ""}`}
      aria-hidden={collapsed}
    >
      <div className={innerClassName}>
        {children}
      </div>
    </div>
  );
}
