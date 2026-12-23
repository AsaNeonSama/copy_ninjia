import { Component } from "react";
import type React from "react";
import { MINI_APP_TAB_HEIGHT_TRANSITION } from "../../consts/animation";
import { MINI_APP_TAB_HEIGHT_CLEANUP_MS } from "../../consts/miniApp/animation";
import { MINI_APP_CHAT_TARGET_KINDS } from "../../consts/miniApp/chats";
import type { MiniAppChatTargetKind } from "../../types/miniApp/chats";

/** 支持读取像素高度并写入行内高度过渡样式的折叠面板或弹窗内容容器最小 DOM 接口。 */
export interface MeasurableBodyElement {
  /** 读取元素几何矩形信息（优先读取保留亚像素精度的真实高度）。 */
  readonly getBoundingClientRect?: () => {
    readonly height: number;
  };
  /** 元素包含边框与内边距的像素高度。 */
  readonly offsetHeight?: number;
  /** 元素内容总像素高度（不受外层 `height: 0` 裁切影响）。 */
  readonly scrollHeight?: number;
  /** 写入元素属性（用于在切入动画结束后移除滑动方向类名）。 */
  readonly setAttribute?: (qualifiedName: string, value: string) => void;
  /** 行内样式对象。 */
  readonly style?: {
    height: string;
    overflow: string;
    transition: string;
  };
}

/** 弹窗滚动容器 `scrollTo` 调用参数接口。 */
export interface ModalScrollToParams {
  /** 目标纵向偏移量。 */
  readonly top: number;
  /** 滚动动画行为。 */
  readonly behavior: "smooth" | "auto";
}

/** 支持平滑滚动至顶部的弹窗内容滚动容器最小 DOM 接口。 */
export interface ScrollableModalBodyElement {
  /** 当前纵向滚动偏移量。 */
  scrollTop?: number;
  /** 平滑滚动至指定坐标。 */
  readonly scrollTo?: (options: ModalScrollToParams) => void;
}

/**
 * 读取折叠面板或弹窗内容容器的当前像素高度（优先取 `getBoundingClientRect().height` 保留亚像素精度，
 * 回退取 `offsetHeight` 或 `scrollHeight`，在非真实 DOM 测试环境下安全返回 `0`）。
 *
 * @param element 内容容器 DOM 节点
 * @returns 像素高度
 */
export function readElementBodyHeight(
  element: MeasurableBodyElement | null
): number {
  if (element === null) return 0;
  if (typeof element.getBoundingClientRect === "function") {
    const rectHeight: number = element.getBoundingClientRect().height;
    if (Number.isFinite(rectHeight) && rectHeight > 0) {
      return rectHeight;
    }
  }
  const offset: number = element.offsetHeight ?? 0;
  if (offset > 0) return offset;
  return element.scrollHeight ?? 0;
}

/**
 * 将弹窗内部滚动容器平滑上滑至顶部（优先调用 `scrollTo({ top: 0, behavior: "smooth" })`，降级时置 `scrollTop = 0`）。
 *
 * @param element 弹窗内部滚动容器节点
 */
export function scrollModalBodyToTop(
  element: ScrollableModalBodyElement | null
): void {
  if (element === null) return;
  if (typeof element.scrollTop === "number" && element.scrollTop <= 0) {
    return;
  }
  if (typeof element.scrollTo === "function") {
    element.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  if (typeof element.scrollTop === "number") {
    element.scrollTop = 0;
  }
}

/** `TabHeightSizer` 弹窗标签页切换高度过渡容器的属性参数。 */
export interface TabHeightSizerProps {
  /** 当前激活的目标类别（关闭时为 `null`）。 */
  readonly activeTab: MiniAppChatTargetKind | null;
  /** 目标数据是否已加载完成。 */
  readonly hasTargets: boolean;
  /** 外层高度过渡容器节点引用。 */
  readonly sizerRef: React.RefObject<MeasurableBodyElement | null>;
  /** 内层面板节点引用。 */
  readonly paneRef: React.RefObject<MeasurableBodyElement | null>;
  /** 上一次记录的内容像素高度引用。 */
  readonly lastHeightRef: React.RefObject<number>;
  /** 上一次渲染的目标类别引用。 */
  readonly prevTabRef: React.RefObject<MiniAppChatTargetKind | null>;
  /** 上一次是否已加载目标数据的标记引用。 */
  readonly prevHadTargetsRef: React.RefObject<boolean>;
  /** 弹窗是否正处于退场收起阶段（从 `true` 切回 `false` 的快速重开场景用于重置高度过渡引用）。 */
  readonly isClosing?: boolean;
  /** 当前标签页内部渲染内容。 */
  readonly children: React.ReactNode;
}

/**
 * 根据前后激活的目标管理标签类别计算面板切换滑动方向类名（向右切入或向左切入）。
 *
 * @param prevTab 上一次激活的标签类别
 * @param activeTab 当前激活的标签类别
 * @returns 方向动画类名（无切换方向时返回空字符串）
 */
export function resolveTabSlideDirectionClass(
  prevTab: MiniAppChatTargetKind | null,
  activeTab: MiniAppChatTargetKind | null
): string {
  if (prevTab === null || activeTab === null || prevTab === activeTab) {
    return "";
  }
  const prevIndex: number = MINI_APP_CHAT_TARGET_KINDS.indexOf(prevTab);
  const nextIndex: number = MINI_APP_CHAT_TARGET_KINDS.indexOf(activeTab);
  if (prevIndex < 0 || nextIndex < 0 || prevIndex === nextIndex) {
    return "";
  }
  return nextIndex > prevIndex ? "tab-slide-forward" : "tab-slide-backward";
}

/** `syncTabHeightTransitionEffect` 同步标签页高度过渡副作用的参数接口。 */
export interface SyncTabHeightTransitionEffectOptions {
  /** 当前激活的目标类别（关闭时为 `null`）。 */
  readonly activeTab: MiniAppChatTargetKind | null;
  /** 目标数据是否已加载完成。 */
  readonly hasTargets: boolean;
  /** 外层高度过渡容器节点引用。 */
  readonly sizerRef: React.RefObject<MeasurableBodyElement | null>;
  /** 内层面板节点引用。 */
  readonly paneRef: React.RefObject<MeasurableBodyElement | null>;
  /** 上一次记录的内容像素高度引用。 */
  readonly lastHeightRef: React.RefObject<number>;
  /** 上一次渲染的目标类别引用。 */
  readonly prevTabRef: React.RefObject<MiniAppChatTargetKind | null>;
  /** 上一次是否已加载目标数据的标记引用。 */
  readonly prevHadTargetsRef: React.RefObject<boolean>;
  /** 当前切入方向类名引用（过渡到期清理时同步清空并从内层面板移除方向类）。 */
  readonly lastDirectionRef?: { current: string };
}

/**
 * 清除高度过渡的行内样式，恢复容器自适应高度。
 * @param element 高度过渡容器。
 */
function clearTabHeightStyles(element: MeasurableBodyElement | null): void {
  if (element?.style === undefined) return;
  element.style.height = "";
  element.style.overflow = "";
  element.style.transition = "";
}

/**
 * 同步弹窗标签页切换或首次注水完成时的前后像素高度，写入基于 `MINI_APP_TAB_HEIGHT_TRANSITION` 的行内 `height` 过渡，
 * 并在 `MINI_APP_TAB_HEIGHT_CLEANUP_MS` 后清除行内 `height` / `overflow` / `transition` 与切入方向类名，恢复自适应高度及主绘制层驻留。
 *
 * @param options 标签页状态与容器节点引用
 * @returns 清理函数或 `undefined`
 */
export function syncTabHeightTransitionEffect({
  activeTab,
  hasTargets,
  sizerRef,
  paneRef,
  lastHeightRef,
  prevTabRef,
  prevHadTargetsRef,
  lastDirectionRef,
}: SyncTabHeightTransitionEffectOptions): (() => void) | undefined {
  const clearSlideDirection = (): void => {
    if (lastDirectionRef !== undefined && lastDirectionRef.current !== "") {
      lastDirectionRef.current = "";
    }
    paneRef.current?.setAttribute?.("class", "chat-targets-tab-pane");
  };
  if (activeTab === null) {
    prevTabRef.current = null;
    prevHadTargetsRef.current = false;
    lastHeightRef.current = 0;
    clearSlideDirection();
    return undefined;
  }
  const prevTab: MiniAppChatTargetKind | null = prevTabRef.current;
  const prevHadTargets: boolean = prevHadTargetsRef.current;
  prevTabRef.current = activeTab;
  prevHadTargetsRef.current = hasTargets;

  const nextHeight: number = readElementBodyHeight(paneRef.current);
  const prevHeight: number = lastHeightRef.current;
  if (nextHeight > 0) {
    lastHeightRef.current = nextHeight;
  }
  const tabChanged: boolean = prevTab !== null && prevTab !== activeTab;
  const targetsHydrated: boolean = !prevHadTargets && hasTargets;
  const sizerEl: MeasurableBodyElement | null = sizerRef.current;
  if (
    (tabChanged || targetsHydrated) &&
    sizerEl?.style !== undefined &&
    prevHeight > 0 &&
    nextHeight > 0 &&
    prevHeight !== nextHeight
  ) {
    sizerEl.style.overflow = "hidden";
    sizerEl.style.transition = "none";
    sizerEl.style.height = `${prevHeight}px`;
    void sizerEl.offsetHeight;
    sizerEl.style.transition = MINI_APP_TAB_HEIGHT_TRANSITION;
    sizerEl.style.height = `${nextHeight}px`;
    const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      clearTabHeightStyles(sizerEl);
      clearSlideDirection();
    }, MINI_APP_TAB_HEIGHT_CLEANUP_MS);
    return (): void => {
      clearTimeout(timer);
      clearTabHeightStyles(sizerEl);
    };
  }
  if (tabChanged || targetsHydrated) {
    clearTabHeightStyles(sizerEl);
  }
  if (tabChanged && (lastDirectionRef?.current ?? "") !== "") {
    const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      clearSlideDirection();
    }, MINI_APP_TAB_HEIGHT_CLEANUP_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }
  return undefined;
}

/** 在 React 提交 DOM 前采样当前高度，提交后启动过渡并清理上一次过渡。 */
class TabHeightTransition extends Component<TabHeightSizerProps, object, number> {
  private readonly lastDirectionRef: { current: string } = { current: "" };
  private cleanup: (() => void) | undefined;

  private readonly setSizerNode = (element: MeasurableBodyElement | null): void => {
    this.props.sizerRef.current = element;
  };

  private readonly setPaneNode = (element: MeasurableBodyElement | null): void => {
    this.props.paneRef.current = element;
  };

  /** 挂载后测量首个面板并记录初始高度。 */
  public override componentDidMount(): void {
    this.syncTransition();
  }

  /**
   * 切换页签时在 DOM 提交前读取当前可见高度，优先取在途过渡容器的高度。
   * @param previous 上一次已提交的属性。
   * @returns 可见高度，未切换或无法测量时返回 0。
   */
  public override getSnapshotBeforeUpdate(previous: TabHeightSizerProps): number {
    const { activeTab, sizerRef, paneRef }: TabHeightSizerProps = this.props;
    if (previous.activeTab === null || activeTab === null || previous.activeTab === activeTab) return 0;
    const sizer: MeasurableBodyElement | null = sizerRef.current;
    const inFlightHeight: number = (sizer?.style?.height ?? "") === "" ? 0 : readElementBodyHeight(sizer);
    return inFlightHeight > 0 ? inFlightHeight : readElementBodyHeight(paneRef.current);
  }

  /**
   * DOM 提交后执行页签或数据加载过渡，重开弹窗时先复位过渡状态。
   * @param previous 上一次已提交的属性。
   * @param _state React 传入的上一份组件状态。
   * @param previousHeight 提交前测得的可见高度。
   */
  public override componentDidUpdate(previous: TabHeightSizerProps, _state: object, previousHeight: number): void {
    const { activeTab, hasTargets, isClosing, sizerRef, lastHeightRef, prevTabRef, prevHadTargetsRef }: TabHeightSizerProps =
      this.props;
    const reopened: boolean = previous.isClosing === true && isClosing !== true;
    if (!reopened && previous.activeTab === activeTab && previous.hasTargets === hasTargets) return;
    if (reopened) {
      clearTabHeightStyles(sizerRef.current);
      prevTabRef.current = activeTab;
      prevHadTargetsRef.current = hasTargets;
      lastHeightRef.current = 0;
    } else if (previousHeight > 0) {
      lastHeightRef.current = previousHeight;
    }
    this.syncTransition();
  }

  /** 卸载时结束在途过渡并取消清理定时器。 */
  public override componentWillUnmount(): void {
    this.cleanup?.();
  }

  /** 结束上一段过渡，应用当前方向类并同步提交后的高度。 */
  private syncTransition(): void {
    this.cleanup?.();
    const { activeTab, paneRef, prevTabRef }: TabHeightSizerProps = this.props;
    const direction: string = resolveTabSlideDirectionClass(prevTabRef.current, activeTab);
    this.lastDirectionRef.current = direction;
    paneRef.current?.setAttribute?.("class", `chat-targets-tab-pane ${direction}`.trim());
    this.cleanup = syncTabHeightTransitionEffect({
      ...this.props,
      lastDirectionRef: this.lastDirectionRef,
    });
  }

  /**
   * 渲染外层高度容器与内层页签内容。
   * @returns 容器节点。
   */
  public override render(): React.JSX.Element {
    return (
      <div ref={this.setSizerNode} className="chat-targets-body-sizer">
        <div ref={this.setPaneNode} className="chat-targets-tab-pane">
          {this.props.children}
        </div>
      </div>
    );
  }
}

/**
 * 弹窗标签页高度过渡容器。
 * @param props 高度过渡容器属性。
 * @returns React 节点。
 */
export function TabHeightSizer(props: TabHeightSizerProps): React.JSX.Element {
  return <TabHeightTransition {...props} />;
}
