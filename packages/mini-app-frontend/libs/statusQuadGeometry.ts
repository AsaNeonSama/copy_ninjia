/** 实时状态页顶部四象限拼块的坐标量化、CSS `polygon(...)` 格式化与布局位移计算模块。 */

import {
  STATUS_QUAD_HALF_GAP_PX,
  STATUS_QUAD_OVERLAP_X_PX,
  STATUS_QUAD_OVERLAP_Y_PX,
} from "../consts/statusMosaic";
import type {
  StatusQuadMosaicKnot,
  StatusQuadMosaicLayout,
  StatusQuadMosaicSeam,
} from "../types/statusMosaic";

/** 未格式化 CSS `polygon(...)` 字符串的四象限核心几何定义。 */
export interface StatusQuadMosaicGeometry {
  /** 中心十字枢纽横向基准像素坐标。 */
  readonly hubX: number;
  /** 中心十字枢纽纵向基准像素坐标。 */
  readonly hubY: number;
  /** 上半部分纵向接缝定义。 */
  readonly topSeam: Readonly<StatusQuadMosaicSeam>;
  /** 下半部分纵向接缝定义。 */
  readonly bottomSeam: Readonly<StatusQuadMosaicSeam>;
  /** 左半部分横向接缝定义。 */
  readonly leftSeam: Readonly<StatusQuadMosaicSeam>;
  /** 右半部分横向接缝定义。 */
  readonly rightSeam: Readonly<StatusQuadMosaicSeam>;
}

/** 接缝中间节点转换为 CSS 顶点时的方向配置。 */
interface KnotEmitOptions {
  /** 是否逆序遍历 `knots` 数组。 */
  readonly reverse: boolean;
  /** 是否为横向接缝（`true` 沿 X 轴分布、`crossPx` 在 Y 轴；`false` 反之）。 */
  readonly horizontal: boolean;
  /** 垂直跨越坐标是否从 `100%` 终点侧向内扣减（`true` 用于左/上象限内边界，`false` 用于右/下象限内边界）。 */
  readonly fromEnd: boolean;
}

/**
 * 将数值四舍五入到十分位（0.1px / 0.1%），确保 CSS 文本输出与几何校验使用完全一致的量化坐标。
 *
 * @param value 待量化的原始数值
 * @returns 量化到 `0.1` 精度且消除 `-0` 的数值
 */
export function roundTenth(value: number): number {
  const rounded: number = Math.round(value * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}

/**
 * 将数值格式化为十分位精度的 CSS 数字文本（整数省略小数位，非整数固定保留一位）。
 *
 * @param value 待格式化的数值
 * @returns CSS 数字字符串
 */
function formatCssNumber(value: number): string {
  const rounded: number = roundTenth(value);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * 将相对 `0` 侧边界的正像素偏移格式化为 CSS 坐标片段。
 *
 * @param offsetPx 相对起始边界的正像素偏移
 * @returns `"<n>px"` 格式的 CSS 坐标片段
 */
function formatFromStartPx(offsetPx: number): string {
  return `${formatCssNumber(offsetPx)}px`;
}

/**
 * 将相对 `100%` 终点边界向内回退的正像素偏移格式化为 CSS `calc(...)` 坐标片段。
 *
 * @param insetPx 相对 `100%` 边界向内收缩的正像素偏移量
 * @returns `"calc(100% - <n>px)"` 格式的 CSS 坐标片段
 */
function formatFromEndPx(insetPx: number): string {
  return `calc(100% - ${formatCssNumber(insetPx)}px)`;
}

/**
 * 将接缝控制点沿接缝主轴方向的坐标格式化为 CSS 百分比、`px` 或 `calc(...)` 表达式。
 *
 * @param knot 接缝控制节点
 * @returns 适用于 CSS `polygon(...)` 的沿接缝坐标字符串
 */
function formatAlongCoord(knot: Readonly<StatusQuadMosaicKnot>): string {
  const pct: number = roundTenth(knot.pct);
  const offsetPx: number = roundTenth(knot.offsetPx);
  if (offsetPx === 0) return `${formatCssNumber(pct)}%`;
  if (pct === 0) return `${formatCssNumber(offsetPx)}px`;
  return offsetPx > 0
    ? `calc(${formatCssNumber(pct)}% + ${formatCssNumber(offsetPx)}px)`
    : `calc(${formatCssNumber(pct)}% - ${formatCssNumber(-offsetPx)}px)`;
}

/**
 * 按正序或逆序将接缝控制点直接追加为 CSS 顶点字符串，避免创建临时反转与映射数组。
 *
 * @param target 待追加 CSS 顶点串的目标数组
 * @param knots 接缝控制节点只读列表
 * @param options 遍历顺序、轴向与内缩方向配置
 */
function pushKnotCssPoints(
  target: string[],
  knots: readonly Readonly<StatusQuadMosaicKnot>[],
  options: Readonly<KnotEmitOptions>
): void {
  const count: number = knots.length;
  const overlap: number = options.horizontal ? STATUS_QUAD_OVERLAP_Y_PX : STATUS_QUAD_OVERLAP_X_PX;
  for (let step: number = 0; step < count; step += 1) {
    const knot: Readonly<StatusQuadMosaicKnot> = knots[options.reverse ? count - 1 - step : step]!;
    const along: string = formatAlongCoord(knot);
    const cross: string = options.fromEnd
      ? formatFromEndPx(overlap - knot.crossPx + STATUS_QUAD_HALF_GAP_PX)
      : formatFromStartPx(knot.crossPx + STATUS_QUAD_HALF_GAP_PX);
    target.push(options.horizontal ? `${along} ${cross}` : `${cross} ${along}`);
  }
}

/**
 * 由四象限几何参数与签名组装完整的 `StatusQuadMosaicLayout`（含 4 段 CSS `polygon(...)` 字符串）。
 *
 * @param geometry 枢纽坐标与四条接缝定义
 * @param signature 四条接缝模式与极性的组合签名
 * @returns 完整的四象限拼块布局对象
 */
export function buildStatusQuadLayout(
  geometry: Readonly<StatusQuadMosaicGeometry>,
  signature: string
): StatusQuadMosaicLayout {
  const overlapX: number = STATUS_QUAD_OVERLAP_X_PX;
  const overlapY: number = STATUS_QUAD_OVERLAP_Y_PX;
  const halfGap: number = STATUS_QUAD_HALF_GAP_PX;
  const { hubX, hubY, topSeam, bottomSeam, leftSeam, rightSeam }: Readonly<StatusQuadMosaicGeometry> = geometry;

  const q1Points: string[] = [
    "0 0",
    `${formatFromEndPx(overlapX - topSeam.outerCrossPx + halfGap)} 0`,
  ];
  pushKnotCssPoints(q1Points, topSeam.knots, { reverse: false, horizontal: false, fromEnd: true });
  q1Points.push(`${formatFromEndPx(overlapX - hubX + halfGap)} ${formatFromEndPx(overlapY - hubY + halfGap)}`);
  pushKnotCssPoints(q1Points, leftSeam.knots, { reverse: true, horizontal: true, fromEnd: true });
  q1Points.push(`0 ${formatFromEndPx(overlapY - leftSeam.outerCrossPx + halfGap)}`);

  const q2Points: string[] = [
    `${formatFromStartPx(topSeam.outerCrossPx + halfGap)} 0`,
    "100% 0",
    `100% ${formatFromEndPx(overlapY - rightSeam.outerCrossPx + halfGap)}`,
  ];
  pushKnotCssPoints(q2Points, rightSeam.knots, { reverse: true, horizontal: true, fromEnd: true });
  q2Points.push(`${formatFromStartPx(hubX + halfGap)} ${formatFromEndPx(overlapY - hubY + halfGap)}`);
  pushKnotCssPoints(q2Points, topSeam.knots, { reverse: true, horizontal: false, fromEnd: false });

  const q3Points: string[] = [
    `0 ${formatFromStartPx(leftSeam.outerCrossPx + halfGap)}`,
  ];
  pushKnotCssPoints(q3Points, leftSeam.knots, { reverse: false, horizontal: true, fromEnd: false });
  q3Points.push(`${formatFromEndPx(overlapX - hubX + halfGap)} ${formatFromStartPx(hubY + halfGap)}`);
  pushKnotCssPoints(q3Points, bottomSeam.knots, { reverse: false, horizontal: false, fromEnd: true });
  q3Points.push(
    `${formatFromEndPx(overlapX - bottomSeam.outerCrossPx + halfGap)} 100%`,
    "0 100%"
  );

  const q4Points: string[] = [
    `${formatFromStartPx(hubX + halfGap)} ${formatFromStartPx(hubY + halfGap)}`,
  ];
  pushKnotCssPoints(q4Points, rightSeam.knots, { reverse: false, horizontal: true, fromEnd: false });
  q4Points.push(
    `100% ${formatFromStartPx(rightSeam.outerCrossPx + halfGap)}`,
    "100% 100%",
    `${formatFromStartPx(bottomSeam.outerCrossPx + halfGap)} 100%`
  );
  pushKnotCssPoints(q4Points, bottomSeam.knots, { reverse: true, horizontal: false, fromEnd: false });

  return {
    q1Clip: `polygon(${q1Points.join(", ")})`,
    q2Clip: `polygon(${q2Points.join(", ")})`,
    q3Clip: `polygon(${q3Points.join(", ")})`,
    q4Clip: `polygon(${q4Points.join(", ")})`,
    hubX,
    hubY,
    topSeam,
    bottomSeam,
    leftSeam,
    rightSeam,
    signature,
  };
}

/**
 * 计算两套四象限几何定义之间在中心枢纽位置与四条接缝外端交叉坐标上的累计像素位移。
 *
 * @param first 候选四象限几何定义
 * @param second 对比参照四象限几何定义
 * @returns 中心枢纽欧氏距离与四条接缝外端跨度绝对差之和（像素）
 */
export function computeGeometryDeltaPx(
  first: Readonly<StatusQuadMosaicGeometry>,
  second: Readonly<StatusQuadMosaicGeometry>
): number {
  return (
    Math.hypot(first.hubX - second.hubX, first.hubY - second.hubY) +
    Math.abs(first.topSeam.outerCrossPx - second.topSeam.outerCrossPx) +
    Math.abs(first.bottomSeam.outerCrossPx - second.bottomSeam.outerCrossPx) +
    Math.abs(first.leftSeam.outerCrossPx - second.leftSeam.outerCrossPx) +
    Math.abs(first.rightSeam.outerCrossPx - second.rightSeam.outerCrossPx)
  );
}
