/**
 * Mini App 实时状态页四象限拼块的测试参考实现：把四象限几何按参考盒尺寸实体化为像素多边形，并逐顶点计算内角、
 * 凹角、折点转角与最短边长度量，供 `statusQuadFlatValidator` 扁平短路校验器与布局生成器的等价性回归测试对照。
 */

import {
  STATUS_QUAD_HALF_GAP_PX,
  STATUS_QUAD_MIN_BEND_TURN_DEG,
  STATUS_QUAD_MIN_INTERIOR_ANGLE_DEG,
  STATUS_QUAD_MIN_SEGMENT_PX,
  STATUS_QUAD_OVERLAP_X_PX,
  STATUS_QUAD_OVERLAP_Y_PX,
} from "../../../packages/mini-app-frontend/consts/statusMosaic";
import type { StatusQuadMosaicGeometry } from "../../../packages/mini-app-frontend/libs/statusQuadGeometry";
import type { StatusQuadMosaicKnot } from "../../../packages/mini-app-frontend/types/statusMosaic";

/** 实体化后的单个多边形顶点坐标与折点标记（相对所在象限格的像素坐标）。 */
export interface StatusQuadMosaicPoint {
  /** 顶点相对所在象限格左边缘的横向像素坐标。 */
  readonly x: number;
  /** 顶点相对所在象限格上边缘的纵向像素坐标。 */
  readonly y: number;
  /** 是否为内侧分割线上的中间折点（仅中间折点要求满足最小转角约束）。 */
  readonly isBend: boolean;
}

/** 给定参考尺寸盒内实体化生成的四个象限多边形顶点序列（顺时针闭合）。 */
export interface StatusQuadMosaicPolygons {
  /** 左上象限（运行时间）的顺时针多边形顶点列表。 */
  readonly q1: readonly Readonly<StatusQuadMosaicPoint>[];
  /** 右上象限（CPU 负载）的顺时针多边形顶点列表。 */
  readonly q2: readonly Readonly<StatusQuadMosaicPoint>[];
  /** 左下象限（受管群统计）的顺时针多边形顶点列表。 */
  readonly q3: readonly Readonly<StatusQuadMosaicPoint>[];
  /** 右下象限（活跃会话）的顺时针多边形顶点列表。 */
  readonly q4: readonly Readonly<StatusQuadMosaicPoint>[];
}

/** 单个象限多边形在锐角、凹角、折点转角与最短边长上的几何校验度量结果。 */
export interface StatusQuadPolygonMetrics {
  /** 是否全部满足四象限拼块的新粗野主义直线几何约束。 */
  readonly valid: boolean;
  /** 全部顶点内角中的最小角度（度）。 */
  readonly minConvexAngleDeg: number;
  /** 全部凹顶点内角（大于 `180°`）中的最大角度（度，无凹顶点时为 `0`）。 */
  readonly maxReflexAngleDeg: number;
  /** 全部中间折点转角（`|180° - 内角|`）中的最小值（度，无中间折点时为 `180`）。 */
  readonly minBendTurnDeg: number;
  /** 全部多边形边长中的最短像素长度。 */
  readonly minSegmentPx: number;
}

/** 实体化接缝节点为像素顶点时的尺寸、遍历顺序、轴向与内缩方向配置。 */
interface KnotMaterializeOptions {
  /** 单个象限格的参考像素宽度。 */
  readonly boxWidthPx: number;
  /** 单个象限格的参考像素高度。 */
  readonly boxHeightPx: number;
  /** 是否逆序遍历 `knots` 数组。 */
  readonly reverse: boolean;
  /** 是否为横向接缝（`true` 沿 X 轴分布、`crossPx` 在 Y 轴；`false` 反之）。 */
  readonly horizontal: boolean;
  /** 垂直跨越坐标是否从终点侧向内扣减（`true` 用于左/上象限内边界，`false` 用于右/下象限内边界）。 */
  readonly fromEnd: boolean;
}

/**
 * 计算单节点沿所在象限跨度的绝对像素位置。
 *
 * @param knot 接缝控制节点
 * @param spanPx 所在象限沿该方向的像素总跨度
 * @returns 节点在该方向上的像素坐标
 */
function evaluateAlongPx(knot: Readonly<StatusQuadMosaicKnot>, spanPx: number): number {
  return (knot.pct / 100) * spanPx + knot.offsetPx;
}

/**
 * 按正序或逆序将接缝控制点直接实体化为像素多边形顶点，避免创建临时反转与映射数组。
 *
 * @param target 待追加多边形顶点的目标数组
 * @param knots 接缝控制节点只读列表
 * @param options 尺寸、遍历顺序、轴向与内缩方向配置
 */
function pushKnotMaterializedPoints(
  target: StatusQuadMosaicPoint[],
  knots: readonly Readonly<StatusQuadMosaicKnot>[],
  options: Readonly<KnotMaterializeOptions>
): void {
  const count: number = knots.length;
  const overlap: number = options.horizontal ? STATUS_QUAD_OVERLAP_Y_PX : STATUS_QUAD_OVERLAP_X_PX;
  const crossSpan: number = options.horizontal ? options.boxHeightPx : options.boxWidthPx;
  const alongSpan: number = options.horizontal ? options.boxWidthPx : options.boxHeightPx;
  for (let step: number = 0; step < count; step += 1) {
    const knot: Readonly<StatusQuadMosaicKnot> = knots[options.reverse ? count - 1 - step : step]!;
    const alongPx: number = evaluateAlongPx(knot, alongSpan);
    const crossPx: number = options.fromEnd
      ? crossSpan - (overlap - knot.crossPx + STATUS_QUAD_HALF_GAP_PX)
      : knot.crossPx + STATUS_QUAD_HALF_GAP_PX;
    target.push(
      options.horizontal
        ? { x: alongPx, y: crossPx, isBend: true }
        : { x: crossPx, y: alongPx, isBend: true }
    );
  }
}

/**
 * 将四象限核心几何定义按指定单格像素宽高实体化为四个顺时针闭合多边形顶点列表。
 *
 * @param geometry 四象限核心几何定义
 * @param boxWidthPx 单个象限格的参考像素宽度
 * @param boxHeightPx 单个象限格的参考像素高度
 * @returns 四个象限各自的顺时针多边形顶点集合
 */
export function materializeGeometryPolygons(
  geometry: Readonly<StatusQuadMosaicGeometry>,
  boxWidthPx: number,
  boxHeightPx: number
): StatusQuadMosaicPolygons {
  const overlapX: number = STATUS_QUAD_OVERLAP_X_PX;
  const overlapY: number = STATUS_QUAD_OVERLAP_Y_PX;
  const halfGap: number = STATUS_QUAD_HALF_GAP_PX;
  const { hubX, hubY, topSeam, bottomSeam, leftSeam, rightSeam }: Readonly<StatusQuadMosaicGeometry> = geometry;

  const q1: StatusQuadMosaicPoint[] = [
    { x: 0, y: 0, isBend: false },
    { x: boxWidthPx - (overlapX - topSeam.outerCrossPx + halfGap), y: 0, isBend: false },
  ];
  pushKnotMaterializedPoints(q1, topSeam.knots, { boxWidthPx, boxHeightPx, reverse: false, horizontal: false, fromEnd: true });
  q1.push({ x: boxWidthPx - (overlapX - hubX + halfGap), y: boxHeightPx - (overlapY - hubY + halfGap), isBend: false });
  pushKnotMaterializedPoints(q1, leftSeam.knots, { boxWidthPx, boxHeightPx, reverse: true, horizontal: true, fromEnd: true });
  q1.push({ x: 0, y: boxHeightPx - (overlapY - leftSeam.outerCrossPx + halfGap), isBend: false });

  const q2: StatusQuadMosaicPoint[] = [
    { x: topSeam.outerCrossPx + halfGap, y: 0, isBend: false },
    { x: boxWidthPx, y: 0, isBend: false },
    { x: boxWidthPx, y: boxHeightPx - (overlapY - rightSeam.outerCrossPx + halfGap), isBend: false },
  ];
  pushKnotMaterializedPoints(q2, rightSeam.knots, { boxWidthPx, boxHeightPx, reverse: true, horizontal: true, fromEnd: true });
  q2.push({ x: hubX + halfGap, y: boxHeightPx - (overlapY - hubY + halfGap), isBend: false });
  pushKnotMaterializedPoints(q2, topSeam.knots, { boxWidthPx, boxHeightPx, reverse: true, horizontal: false, fromEnd: false });

  const q3: StatusQuadMosaicPoint[] = [
    { x: 0, y: leftSeam.outerCrossPx + halfGap, isBend: false },
  ];
  pushKnotMaterializedPoints(q3, leftSeam.knots, { boxWidthPx, boxHeightPx, reverse: false, horizontal: true, fromEnd: false });
  q3.push({ x: boxWidthPx - (overlapX - hubX + halfGap), y: hubY + halfGap, isBend: false });
  pushKnotMaterializedPoints(q3, bottomSeam.knots, { boxWidthPx, boxHeightPx, reverse: false, horizontal: false, fromEnd: true });
  q3.push(
    { x: boxWidthPx - (overlapX - bottomSeam.outerCrossPx + halfGap), y: boxHeightPx, isBend: false },
    { x: 0, y: boxHeightPx, isBend: false }
  );

  const q4: StatusQuadMosaicPoint[] = [
    { x: hubX + halfGap, y: hubY + halfGap, isBend: false },
  ];
  pushKnotMaterializedPoints(q4, rightSeam.knots, { boxWidthPx, boxHeightPx, reverse: false, horizontal: true, fromEnd: false });
  q4.push(
    { x: boxWidthPx, y: rightSeam.outerCrossPx + halfGap, isBend: false },
    { x: boxWidthPx, y: boxHeightPx, isBend: false },
    { x: bottomSeam.outerCrossPx + halfGap, y: boxHeightPx, isBend: false }
  );
  pushKnotMaterializedPoints(q4, bottomSeam.knots, { boxWidthPx, boxHeightPx, reverse: true, horizontal: false, fromEnd: false });

  return { q1, q2, q3, q4 };
}

/**
 * 按顺时针顶点顺序评估单个多边形在内角、凹角、折点转角与最短边长上的几何合规性。
 *
 * @param points 顺时针排列的多边形顶点列表
 * @returns 各项几何度量极值及是否全部合规的汇总结果
 */
export function evaluateStatusQuadPolygon(
  points: readonly Readonly<StatusQuadMosaicPoint>[]
): StatusQuadPolygonMetrics {
  const count: number = points.length;
  if (count < 3) {
    return {
      valid: false,
      minConvexAngleDeg: 0,
      maxReflexAngleDeg: 360,
      minBendTurnDeg: 0,
      minSegmentPx: 0,
    };
  }
  const fullCircleDeg: number = 360;
  const halfCircleDeg: number = 180;
  const maxInteriorAngleDeg: number = fullCircleDeg - STATUS_QUAD_MIN_INTERIOR_ANGLE_DEG;
  let valid: boolean = true;
  let minConvexAngleDeg: number = fullCircleDeg;
  let maxReflexAngleDeg: number = 0;
  let minBendTurnDeg: number = halfCircleDeg;
  let minSegmentPx: number = Number.POSITIVE_INFINITY;

  for (let index: number = 0; index < count; index += 1) {
    const prev: Readonly<StatusQuadMosaicPoint> = points[index === 0 ? count - 1 : index - 1]!;
    const curr: Readonly<StatusQuadMosaicPoint> = points[index]!;
    const next: Readonly<StatusQuadMosaicPoint> = points[index === count - 1 ? 0 : index + 1]!;
    const ux: number = prev.x - curr.x;
    const uy: number = prev.y - curr.y;
    const vx: number = next.x - curr.x;
    const vy: number = next.y - curr.y;
    let deg: number = (Math.atan2(vx * uy - vy * ux, ux * vx + uy * vy) * halfCircleDeg) / Math.PI;
    if (deg <= 0) deg += fullCircleDeg;
    const segLen: number = Math.hypot(vx, vy);

    minConvexAngleDeg = Math.min(minConvexAngleDeg, deg);
    if (deg > halfCircleDeg) {
      maxReflexAngleDeg = Math.max(maxReflexAngleDeg, deg);
    }
    minSegmentPx = Math.min(minSegmentPx, segLen);

    if (
      !Number.isFinite(deg) ||
      !Number.isFinite(segLen) ||
      deg < STATUS_QUAD_MIN_INTERIOR_ANGLE_DEG ||
      deg > maxInteriorAngleDeg ||
      segLen < STATUS_QUAD_MIN_SEGMENT_PX
    ) {
      valid = false;
    }

    if (curr.isBend) {
      const turnDeg: number = Math.abs(halfCircleDeg - deg);
      minBendTurnDeg = Math.min(minBendTurnDeg, turnDeg);
      if (turnDeg < STATUS_QUAD_MIN_BEND_TURN_DEG) {
        valid = false;
      }
    }
  }

  return {
    valid,
    minConvexAngleDeg,
    maxReflexAngleDeg,
    minBendTurnDeg,
    minSegmentPx,
  };
}
