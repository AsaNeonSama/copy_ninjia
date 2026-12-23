/** 自定义平行四边形滚动条轴向（纵向 `"v"` 或横向 `"h"`）。 */
export type CustomScrollbarAxis = "v" | "h";

/** 自定义滚动条轨道或滑块的视口矩形最小度量接口（单纵轴组件可省略 `left` / `width`）。 */
export interface CustomScrollbarRect {
  /** 元素左侧视口横坐标（横向滚动条使用）。 */
  readonly left?: number;
  /** 元素顶部视口纵坐标。 */
  readonly top: number;
  /** 元素外盒像素宽度（横向滚动条使用）。 */
  readonly width?: number;
  /** 元素外盒像素高度。 */
  readonly height: number;
}

/** 自定义滚动条轨道 DOM 节点最小接口。 */
export interface CustomScrollbarTrackNode {
  /** 可选行内样式表（用于同步显隐与角位互让间距）。 */
  readonly style?: Record<string, string>;
  /** 读取轨道当前视口矩形。 */
  readonly getBoundingClientRect?: () => CustomScrollbarRect;
  /** 判定轨道当前是否持有指定指针 ID 的捕获权。 */
  readonly hasPointerCapture?: (pointerId: number) => boolean;
  /** 捕获指定指针 ID。 */
  readonly setPointerCapture?: (pointerId: number) => void;
  /** 释放已捕获指针 ID。 */
  readonly releasePointerCapture?: (pointerId: number) => void;
}

/** 自定义滚动条滑块 DOM 节点最小接口。 */
export interface CustomScrollbarThumbNode {
  /** 行内样式表（直接同步滑块百分比跨度与偏移，避免滚动触发 React 重渲染）。 */
  readonly style?: Record<string, string>;
  /** 读取滑块当前视口矩形。 */
  readonly getBoundingClientRect?: () => CustomScrollbarRect;
  /** 类名列表（拖拽期间切换 `.dragging` 强调态）。 */
  readonly classList?: Readonly<{
    readonly add?: (token: string) => void;
    readonly remove?: (token: string) => void;
  }>;
}

/** 单轴矩形在当前轴向上的起点与跨度像素度量。 */
export interface AxisRectSpan {
  /** 轴向起点视口坐标（纵向取 `top`，横向取 `left`）。 */
  readonly start: number;
  /** 轴向像素跨度（纵向取 `height`，横向取 `width`）。 */
  readonly span: number;
}

/** `computeAxisScrollbarThumbMetrics` 计算单轴滑块几何的入参。 */
export interface AxisScrollbarThumbMetricsInput {
  /** 当前轴向滚动偏移像素（`scrollTop` 或 `scrollLeft`）。 */
  readonly scrollOffset: number;
  /** 当前轴向内容总像素长度（`scrollHeight` 或 `scrollWidth`）。 */
  readonly scrollSize: number;
  /** 当前轴向可视窗口像素长度（`clientHeight` 或 `clientWidth`）。 */
  readonly clientSize: number;
  /** 滑块长度占轨道的最小百分比下限。 */
  readonly minThumbPercent: number;
  /** 判定内容溢出的像素容差（默认 `0`；编辑器传 `1` 消除亚像素抖动）。 */
  readonly overflowTolerancePx?: number;
}

/** 单轴自定义滚动条的溢出状态与滑块百分比尺寸。 */
export interface AxisScrollbarThumbMetrics {
  /** 内容是否超出可视窗口。 */
  readonly overflow: boolean;
  /** 滑块占轨道总长度的百分比（`minThumbPercent`–`100`）。 */
  readonly sizePercent: number;
  /** 滑块起点占轨道总长度的百分比偏移（`0`–`100 - sizePercent`）。 */
  readonly offsetPercent: number;
}

/** `resolveScrollbarDragGrab` 判定按下点抓取偏移的入参。 */
export interface ResolveScrollbarDragGrabInput {
  /** 按下时刻当前轴向的指针视口坐标（纵向 `clientY`，横向 `clientX`）。 */
  readonly clientCoord: number;
  /** 滑块当前视口矩形（不可用时为 `undefined`）。 */
  readonly thumbRect: CustomScrollbarRect | undefined;
  /** 当前拖拽轴向。 */
  readonly axis: CustomScrollbarAxis;
}

/** 指针按下轨道或滑块后的抓取偏移与直点命中结果。 */
export interface ResolvedScrollbarDragGrab {
  /** 按下点相对滑块起点的抓取像素偏移（点击空白轨道时取滑块半长居中跳转）。 */
  readonly grabOffsetPx: number;
  /** 指针是否直接落在滑块范围内（直点滑块不立即跳位）。 */
  readonly clickedThumbDirectly: boolean;
}

/** `computeScrollbarPointerScrollOffset` 根据指针位置换算目标滚动偏移的入参。 */
export interface ComputeScrollbarPointerScrollInput {
  /** 当前滚动条轴向。 */
  readonly axis: CustomScrollbarAxis;
  /** 当前轴向指针视口坐标（纵向 `clientY`，横向 `clientX`）。 */
  readonly clientCoord: number;
  /** 拖拽开始时记录的相对滑块起点抓取偏移像素。 */
  readonly grabOffsetPx: number;
  /** 滚动条轨道节点。 */
  readonly track: CustomScrollbarTrackNode | null;
  /** 滚动条滑块节点。 */
  readonly thumb: CustomScrollbarThumbNode | null;
  /** 容器当前轴向滚动偏移像素。 */
  readonly scrollOffset: number;
  /** 容器当前轴向内容总像素长度。 */
  readonly scrollSize: number;
  /** 容器当前轴向可视窗口像素长度。 */
  readonly clientSize: number;
  /** 滑块长度占轨道的最小百分比下限。 */
  readonly minThumbPercent: number;
  /** 判定溢出的像素容差（默认 `0`）。 */
  readonly overflowTolerancePx?: number;
}

/**
 * 读取视口矩形在指定轴向上的起点坐标与像素跨度。
 *
 * @param rect 元素视口矩形
 * @param axis 目标轴向（`"v"` 取 `top`/`height`，`"h"` 取 `left`/`width`）
 * @returns 轴向起点与跨度像素
 */
export function readAxisRectSpan(
  rect: CustomScrollbarRect | undefined,
  axis: CustomScrollbarAxis
): Readonly<AxisRectSpan> {
  if (rect === undefined) {
    return { start: 0, span: 0 };
  }
  return axis === "v"
    ? { start: rect.top, span: rect.height }
    : { start: rect.left ?? 0, span: rect.width ?? 0 };
}

/**
 * 根据滚动容器单轴几何计算自定义滚动条的溢出状态、滑块百分比跨度与百分比偏移。
 *
 * @param input 单轴滚动偏移、内容总跨度、可视跨度与最小滑块比例
 * @returns 溢出标记与滑块百分比几何
 */
export function computeAxisScrollbarThumbMetrics({
  scrollOffset,
  scrollSize,
  clientSize,
  minThumbPercent,
  overflowTolerancePx = 0,
}: AxisScrollbarThumbMetricsInput): Readonly<AxisScrollbarThumbMetrics> {
  if (clientSize <= 0 || scrollSize <= clientSize + overflowTolerancePx) {
    return {
      overflow: false,
      sizePercent: 100,
      offsetPercent: 0,
    };
  }
  const sizePercent: number = Math.min(
    100,
    Math.max(minThumbPercent, (clientSize / scrollSize) * 100)
  );
  const maxScroll: number = scrollSize - clientSize;
  const clampedRatio: number = Math.min(
    1,
    Math.max(0, scrollOffset / maxScroll)
  );
  return {
    overflow: true,
    sizePercent,
    offsetPercent: clampedRatio * (100 - sizePercent),
  };
}

/**
 * 判定指针按下轨道时是否直接点中滑块，并计算后续拖拽期间保持不变的相对抓取偏移像素。
 *
 * @param input 按下坐标、滑块矩形与轴向
 * @returns 抓取偏移像素与是否直点滑块标记
 */
export function resolveScrollbarDragGrab({
  clientCoord,
  thumbRect,
  axis,
}: ResolveScrollbarDragGrabInput): Readonly<ResolvedScrollbarDragGrab> {
  const { start, span }: Readonly<AxisRectSpan> = readAxisRectSpan(
    thumbRect,
    axis
  );
  if (
    thumbRect !== undefined &&
    span > 0 &&
    clientCoord >= start &&
    clientCoord <= start + span
  ) {
    return {
      grabOffsetPx: clientCoord - start,
      clickedThumbDirectly: true,
    };
  }
  return {
    grabOffsetPx: span / 2,
    clickedThumbDirectly: false,
  };
}

/**
 * 将自定义滚动条上的指针视口坐标映射为容器的目标单轴滚动偏移像素；
 * 当内容未溢出或轨道尚未测量出有效跨度时返回 `null`。
 *
 * @param input 轴向、指针坐标、抓取偏移、轨道/滑块节点与容器滚动几何
 * @returns 目标 `scrollTop` / `scrollLeft` 像素值，不可滚动时返回 `null`
 */
export function computeScrollbarPointerScrollOffset({
  axis,
  clientCoord,
  grabOffsetPx,
  track,
  thumb,
  scrollOffset,
  scrollSize,
  clientSize,
  minThumbPercent,
  overflowTolerancePx = 0,
}: ComputeScrollbarPointerScrollInput): number | null {
  if (
    track?.getBoundingClientRect === undefined ||
    scrollSize <= clientSize ||
    clientSize <= 0
  ) {
    return null;
  }
  const { start: trackOriginPx, span: trackSpanPx }: Readonly<AxisRectSpan> =
    readAxisRectSpan(track.getBoundingClientRect(), axis);
  if (trackSpanPx <= 0) {
    return null;
  }
  const metrics: Readonly<AxisScrollbarThumbMetrics> =
    computeAxisScrollbarThumbMetrics({
      scrollOffset,
      scrollSize,
      clientSize,
      minThumbPercent,
      overflowTolerancePx,
    });
  const measuredThumbSpanPx: number = readAxisRectSpan(
    thumb?.getBoundingClientRect?.(),
    axis
  ).span;
  const thumbSpanPx: number =
    measuredThumbSpanPx > 0
      ? measuredThumbSpanPx
      : (trackSpanPx * metrics.sizePercent) / 100;
  const movableSpanPx: number = Math.max(1, trackSpanPx - thumbSpanPx);
  const desiredOffsetPx: number = Math.min(
    movableSpanPx,
    Math.max(0, clientCoord - trackOriginPx - grabOffsetPx)
  );
  return (desiredOffsetPx / movableSpanPx) * (scrollSize - clientSize);
}

/**
 * 为自定义滚动条开启指针捕获并在滑块节点上挂载 `.dragging` 强调类。
 *
 * @param track 轨道节点
 * @param thumb 滑块节点
 * @param pointerId 当前捕获的指针 ID
 */
export function engageScrollbarDragCapture(
  track: CustomScrollbarTrackNode | null,
  thumb: CustomScrollbarThumbNode | null,
  pointerId: number
): void {
  try {
    track?.setPointerCapture?.(pointerId);
  } catch (_error: unknown) {
    // 指针已结束或目标节点失效时忽略 DOMException，保持拖拽清理流程可控。
  }
  thumb?.classList?.add?.("dragging");
}

/**
 * 释放自定义滚动条的指针捕获并移除滑块节点上的 `.dragging` 强调类；
 * 释放前先校验 `hasPointerCapture` 并隔离浏览器隐式失焦抛出的 `NotFoundError`。
 *
 * @param track 轨道节点
 * @param thumb 滑块节点
 * @param pointerId 已捕获的指针 ID
 */
export function releaseScrollbarDragCapture(
  track: CustomScrollbarTrackNode | null,
  thumb: CustomScrollbarThumbNode | null,
  pointerId: number
): void {
  try {
    const canRelease: boolean =
      track?.hasPointerCapture === undefined ||
      track.hasPointerCapture(pointerId);
    if (canRelease) {
      track?.releasePointerCapture?.(pointerId);
    }
  } catch (_error: unknown) {
    // 指针捕获已被浏览器隐式释放时忽略异常，继续清理拖拽态。
  }
  thumb?.classList?.remove?.("dragging");
}
