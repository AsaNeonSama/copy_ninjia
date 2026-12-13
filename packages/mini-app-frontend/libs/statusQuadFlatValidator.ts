/** 实时状态页顶部四象限拼块的扁平类型化顶点暂存缓冲与全参考盒短路几何校验模块。 */

import {
  STATUS_QUAD_CHECK_BOX_HEIGHTS_PX,
  STATUS_QUAD_CHECK_BOX_WIDTHS_PX,
  STATUS_QUAD_HALF_GAP_PX,
  STATUS_QUAD_MIN_BEND_TURN_DEG,
  STATUS_QUAD_MIN_INTERIOR_ANGLE_DEG,
  STATUS_QUAD_MIN_SEGMENT_PX,
  STATUS_QUAD_OVERLAP_X_PX,
  STATUS_QUAD_OVERLAP_Y_PX,
} from "../consts/statusMosaic";
import type { StatusQuadMosaicKnot } from "../types/statusMosaic";
import type { StatusQuadMosaicGeometry } from "./statusQuadGeometry";

/** `passesAllReferenceBoxes` 复用的扁平类型化单象限顶点暂存缓冲，避免几何校验循环中的逐顶点对象与数组分配。 */
export interface StatusQuadPolygonScratch {
  /** 顺时针顶点横坐标暂存数组（像素）。 */
  readonly xs: Float64Array;
  /** 顺时针顶点纵坐标暂存数组（像素）。 */
  readonly ys: Float64Array;
  /** 顺时针顶点折点标记暂存数组（`1` 为接缝中间折点，`0` 为外角或中心枢纽顶点）。 */
  readonly isBend: Uint8Array;
}

/**
 * 按所需最小顶点数分配单象限扁平类型化暂存缓冲（容量下限为 `16`）。
 *
 * @param minCapacity 所需最小顶点容量（缺省为 `16`）
 * @returns 新分配的只读句柄暂存缓冲
 */
export function createStatusQuadPolygonScratch(
  minCapacity: number = 16
): Readonly<StatusQuadPolygonScratch> {
  const capacity: number = Math.max(16, minCapacity);
  return {
    xs: new Float64Array(capacity),
    ys: new Float64Array(capacity),
    isBend: new Uint8Array(capacity),
  };
}

/**
 * 将第 1 象限在指定参考盒尺寸下的顺时针顶点直接写入扁平类型化暂存缓冲。
 *
 * @param scratch 目标顶点暂存缓冲（容量须不少于 `4 + topSeam.knots.length + leftSeam.knots.length`）
 * @param geometry 四象限核心几何定义
 * @param boxIndex 参考盒尺寸数组下标
 * @returns 写入的顶点总数
 */
function writeQ1FlatPolygon(
  scratch: Readonly<StatusQuadPolygonScratch>,
  geometry: Readonly<StatusQuadMosaicGeometry>,
  boxIndex: number
): number {
  const boxWidthPx: number = STATUS_QUAD_CHECK_BOX_WIDTHS_PX[boxIndex]!;
  const boxHeightPx: number = STATUS_QUAD_CHECK_BOX_HEIGHTS_PX[boxIndex]!;
  const overlapX: number = STATUS_QUAD_OVERLAP_X_PX;
  const overlapY: number = STATUS_QUAD_OVERLAP_Y_PX;
  const halfGap: number = STATUS_QUAD_HALF_GAP_PX;
  const { xs, ys, isBend }: Readonly<StatusQuadPolygonScratch> = scratch;
  const { hubX, hubY, topSeam, leftSeam }: Readonly<StatusQuadMosaicGeometry> = geometry;

  let writeIndex: number = 0;
  xs[writeIndex] = 0;
  ys[writeIndex] = 0;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  xs[writeIndex] = boxWidthPx - (overlapX - topSeam.outerCrossPx + halfGap);
  ys[writeIndex] = 0;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  for (const knot of topSeam.knots) {
    xs[writeIndex] = boxWidthPx - (overlapX - knot.crossPx + halfGap);
    ys[writeIndex] = (knot.pct / 100) * boxHeightPx + knot.offsetPx;
    isBend[writeIndex] = 1;
    writeIndex += 1;
  }

  xs[writeIndex] = boxWidthPx - (overlapX - hubX + halfGap);
  ys[writeIndex] = boxHeightPx - (overlapY - hubY + halfGap);
  isBend[writeIndex] = 0;
  writeIndex += 1;

  const leftKnots: readonly Readonly<StatusQuadMosaicKnot>[] = leftSeam.knots;
  for (let step: number = leftKnots.length - 1; step >= 0; step -= 1) {
    const knot: Readonly<StatusQuadMosaicKnot> = leftKnots[step]!;
    xs[writeIndex] = (knot.pct / 100) * boxWidthPx + knot.offsetPx;
    ys[writeIndex] = boxHeightPx - (overlapY - knot.crossPx + halfGap);
    isBend[writeIndex] = 1;
    writeIndex += 1;
  }

  xs[writeIndex] = 0;
  ys[writeIndex] = boxHeightPx - (overlapY - leftSeam.outerCrossPx + halfGap);
  isBend[writeIndex] = 0;
  return writeIndex + 1;
}

/**
 * 将第 2 象限在指定参考盒尺寸下的顺时针顶点直接写入扁平类型化暂存缓冲。
 *
 * @param scratch 目标顶点暂存缓冲（容量须不少于 `4 + rightSeam.knots.length + topSeam.knots.length`）
 * @param geometry 四象限核心几何定义
 * @param boxIndex 参考盒尺寸数组下标
 * @returns 写入的顶点总数
 */
function writeQ2FlatPolygon(
  scratch: Readonly<StatusQuadPolygonScratch>,
  geometry: Readonly<StatusQuadMosaicGeometry>,
  boxIndex: number
): number {
  const boxWidthPx: number = STATUS_QUAD_CHECK_BOX_WIDTHS_PX[boxIndex]!;
  const boxHeightPx: number = STATUS_QUAD_CHECK_BOX_HEIGHTS_PX[boxIndex]!;
  const overlapY: number = STATUS_QUAD_OVERLAP_Y_PX;
  const halfGap: number = STATUS_QUAD_HALF_GAP_PX;
  const { xs, ys, isBend }: Readonly<StatusQuadPolygonScratch> = scratch;
  const { hubX, hubY, topSeam, rightSeam }: Readonly<StatusQuadMosaicGeometry> = geometry;

  let writeIndex: number = 0;
  xs[writeIndex] = topSeam.outerCrossPx + halfGap;
  ys[writeIndex] = 0;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  xs[writeIndex] = boxWidthPx;
  ys[writeIndex] = 0;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  xs[writeIndex] = boxWidthPx;
  ys[writeIndex] = boxHeightPx - (overlapY - rightSeam.outerCrossPx + halfGap);
  isBend[writeIndex] = 0;
  writeIndex += 1;

  const rightKnots: readonly Readonly<StatusQuadMosaicKnot>[] = rightSeam.knots;
  for (let step: number = rightKnots.length - 1; step >= 0; step -= 1) {
    const knot: Readonly<StatusQuadMosaicKnot> = rightKnots[step]!;
    xs[writeIndex] = (knot.pct / 100) * boxWidthPx + knot.offsetPx;
    ys[writeIndex] = boxHeightPx - (overlapY - knot.crossPx + halfGap);
    isBend[writeIndex] = 1;
    writeIndex += 1;
  }

  xs[writeIndex] = hubX + halfGap;
  ys[writeIndex] = boxHeightPx - (overlapY - hubY + halfGap);
  isBend[writeIndex] = 0;
  writeIndex += 1;

  const topKnots: readonly Readonly<StatusQuadMosaicKnot>[] = topSeam.knots;
  for (let step: number = topKnots.length - 1; step >= 0; step -= 1) {
    const knot: Readonly<StatusQuadMosaicKnot> = topKnots[step]!;
    xs[writeIndex] = knot.crossPx + halfGap;
    ys[writeIndex] = (knot.pct / 100) * boxHeightPx + knot.offsetPx;
    isBend[writeIndex] = 1;
    writeIndex += 1;
  }
  return writeIndex;
}

/**
 * 将第 3 象限在指定参考盒尺寸下的顺时针顶点直接写入扁平类型化暂存缓冲。
 *
 * @param scratch 目标顶点暂存缓冲（容量须不少于 `4 + leftSeam.knots.length + bottomSeam.knots.length`）
 * @param geometry 四象限核心几何定义
 * @param boxIndex 参考盒尺寸数组下标
 * @returns 写入的顶点总数
 */
function writeQ3FlatPolygon(
  scratch: Readonly<StatusQuadPolygonScratch>,
  geometry: Readonly<StatusQuadMosaicGeometry>,
  boxIndex: number
): number {
  const boxWidthPx: number = STATUS_QUAD_CHECK_BOX_WIDTHS_PX[boxIndex]!;
  const boxHeightPx: number = STATUS_QUAD_CHECK_BOX_HEIGHTS_PX[boxIndex]!;
  const overlapX: number = STATUS_QUAD_OVERLAP_X_PX;
  const halfGap: number = STATUS_QUAD_HALF_GAP_PX;
  const { xs, ys, isBend }: Readonly<StatusQuadPolygonScratch> = scratch;
  const { hubX, hubY, bottomSeam, leftSeam }: Readonly<StatusQuadMosaicGeometry> = geometry;

  let writeIndex: number = 0;
  xs[writeIndex] = 0;
  ys[writeIndex] = leftSeam.outerCrossPx + halfGap;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  for (const knot of leftSeam.knots) {
    xs[writeIndex] = (knot.pct / 100) * boxWidthPx + knot.offsetPx;
    ys[writeIndex] = knot.crossPx + halfGap;
    isBend[writeIndex] = 1;
    writeIndex += 1;
  }

  xs[writeIndex] = boxWidthPx - (overlapX - hubX + halfGap);
  ys[writeIndex] = hubY + halfGap;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  for (const knot of bottomSeam.knots) {
    xs[writeIndex] = boxWidthPx - (overlapX - knot.crossPx + halfGap);
    ys[writeIndex] = (knot.pct / 100) * boxHeightPx + knot.offsetPx;
    isBend[writeIndex] = 1;
    writeIndex += 1;
  }

  xs[writeIndex] = boxWidthPx - (overlapX - bottomSeam.outerCrossPx + halfGap);
  ys[writeIndex] = boxHeightPx;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  xs[writeIndex] = 0;
  ys[writeIndex] = boxHeightPx;
  isBend[writeIndex] = 0;
  return writeIndex + 1;
}

/**
 * 将第 4 象限在指定参考盒尺寸下的顺时针顶点直接写入扁平类型化暂存缓冲。
 *
 * @param scratch 目标顶点暂存缓冲（容量须不少于 `4 + rightSeam.knots.length + bottomSeam.knots.length`）
 * @param geometry 四象限核心几何定义
 * @param boxIndex 参考盒尺寸数组下标
 * @returns 写入的顶点总数
 */
function writeQ4FlatPolygon(
  scratch: Readonly<StatusQuadPolygonScratch>,
  geometry: Readonly<StatusQuadMosaicGeometry>,
  boxIndex: number
): number {
  const boxWidthPx: number = STATUS_QUAD_CHECK_BOX_WIDTHS_PX[boxIndex]!;
  const boxHeightPx: number = STATUS_QUAD_CHECK_BOX_HEIGHTS_PX[boxIndex]!;
  const halfGap: number = STATUS_QUAD_HALF_GAP_PX;
  const { xs, ys, isBend }: Readonly<StatusQuadPolygonScratch> = scratch;
  const { hubX, hubY, bottomSeam, rightSeam }: Readonly<StatusQuadMosaicGeometry> = geometry;

  let writeIndex: number = 0;
  xs[writeIndex] = hubX + halfGap;
  ys[writeIndex] = hubY + halfGap;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  for (const knot of rightSeam.knots) {
    xs[writeIndex] = (knot.pct / 100) * boxWidthPx + knot.offsetPx;
    ys[writeIndex] = knot.crossPx + halfGap;
    isBend[writeIndex] = 1;
    writeIndex += 1;
  }

  xs[writeIndex] = boxWidthPx;
  ys[writeIndex] = rightSeam.outerCrossPx + halfGap;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  xs[writeIndex] = boxWidthPx;
  ys[writeIndex] = boxHeightPx;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  xs[writeIndex] = bottomSeam.outerCrossPx + halfGap;
  ys[writeIndex] = boxHeightPx;
  isBend[writeIndex] = 0;
  writeIndex += 1;

  const bottomKnots: readonly Readonly<StatusQuadMosaicKnot>[] = bottomSeam.knots;
  for (let step: number = bottomKnots.length - 1; step >= 0; step -= 1) {
    const knot: Readonly<StatusQuadMosaicKnot> = bottomKnots[step]!;
    xs[writeIndex] = knot.crossPx + halfGap;
    ys[writeIndex] = (knot.pct / 100) * boxHeightPx + knot.offsetPx;
    isBend[writeIndex] = 1;
    writeIndex += 1;
  }
  return writeIndex;
}

/**
 * 基于扁平类型化顶点缓冲短路校验单个顺时针多边形的内角、凹角、折点转角与最短边长约束；
 * 边长先以平方和快判，仅在溢出或阈值邻域回退 `Math.hypot`，遇首个违规顶点立即返回 `false`。
 *
 * @param scratch 已填充顶点坐标与折点标记的暂存缓冲
 * @param count 有效顶点数量
 * @returns 全部顶点与边均满足几何约束时返回 `true`
 */
function isValidFlatPolygon(
  scratch: Readonly<StatusQuadPolygonScratch>,
  count: number
): boolean {
  if (count < 3) {
    return false;
  }
  const { xs, ys, isBend }: Readonly<StatusQuadPolygonScratch> = scratch;
  const fullCircleDeg: number = 360;
  const halfCircleDeg: number = 180;
  const maxInteriorAngleDeg: number = fullCircleDeg - STATUS_QUAD_MIN_INTERIOR_ANGLE_DEG;
  const minSegmentSq: number = STATUS_QUAD_MIN_SEGMENT_PX * STATUS_QUAD_MIN_SEGMENT_PX;
  const minSegmentSqEps: number = minSegmentSq * 1e-11;
  const minSegmentSqLow: number = minSegmentSq - minSegmentSqEps;
  const minSegmentSqHigh: number = minSegmentSq + minSegmentSqEps;

  for (let index: number = 0; index < count; index += 1) {
    const prevIndex: number = index === 0 ? count - 1 : index - 1;
    const nextIndex: number = index === count - 1 ? 0 : index + 1;
    const currX: number = xs[index]!;
    const currY: number = ys[index]!;
    const ux: number = xs[prevIndex]! - currX;
    const uy: number = ys[prevIndex]! - currY;
    const vx: number = xs[nextIndex]! - currX;
    const vy: number = ys[nextIndex]! - currY;

    const segSq: number = vx * vx + vy * vy;
    if (!(segSq >= minSegmentSqLow)) {
      return false;
    }
    if (!Number.isFinite(segSq) || segSq <= minSegmentSqHigh) {
      const segLen: number = Math.hypot(vx, vy);
      if (!Number.isFinite(segLen) || segLen < STATUS_QUAD_MIN_SEGMENT_PX) {
        return false;
      }
    }

    let deg: number = (Math.atan2(vx * uy - vy * ux, ux * vx + uy * vy) * halfCircleDeg) / Math.PI;
    if (deg <= 0) {
      deg += fullCircleDeg;
    }
    if (
      !Number.isFinite(deg) ||
      deg < STATUS_QUAD_MIN_INTERIOR_ANGLE_DEG ||
      deg > maxInteriorAngleDeg
    ) {
      return false;
    }

    if (isBend[index] === 1) {
      const turnDeg: number = Math.abs(halfCircleDeg - deg);
      if (turnDeg < STATUS_QUAD_MIN_BEND_TURN_DEG) {
        return false;
      }
    }
  }
  return true;
}

/**
 * 核对候选四象限几何定义在所有参考尺寸盒下的四个多边形是否全部满足几何约束；
 * 使用扁平类型化暂存缓冲与逐象限、逐顶点短路校验，未传入缓冲或缓冲容量不足时按最大折点数动态分配。
 *
 * @param geometry 候选四象限核心几何定义
 * @param scratch 可选外部复用暂存缓冲（调用方可跨多轮采样复用）
 * @returns 全部参考尺寸下全部四个象限均合法时返回 `true`
 */
export function passesAllReferenceBoxes(
  geometry: Readonly<StatusQuadMosaicGeometry>,
  scratch?: Readonly<StatusQuadPolygonScratch>
): boolean {
  const pairCount: number = Math.min(
    STATUS_QUAD_CHECK_BOX_WIDTHS_PX.length,
    STATUS_QUAD_CHECK_BOX_HEIGHTS_PX.length
  );
  const topLen: number = geometry.topSeam.knots.length;
  const bottomLen: number = geometry.bottomSeam.knots.length;
  const leftLen: number = geometry.leftSeam.knots.length;
  const rightLen: number = geometry.rightSeam.knots.length;
  const maxPairKnots: number = Math.max(
    topLen + leftLen,
    rightLen + topLen,
    leftLen + bottomLen,
    rightLen + bottomLen
  );
  const requiredCapacity: number = Math.max(16, 4 + maxPairKnots);
  const activeScratch: Readonly<StatusQuadPolygonScratch> =
    scratch !== undefined &&
    scratch.xs.length >= requiredCapacity &&
    scratch.ys.length >= requiredCapacity &&
    scratch.isBend.length >= requiredCapacity
      ? scratch
      : createStatusQuadPolygonScratch(requiredCapacity);

  for (let boxIndex: number = 0; boxIndex < pairCount; boxIndex += 1) {
    if (
      !isValidFlatPolygon(activeScratch, writeQ1FlatPolygon(activeScratch, geometry, boxIndex)) ||
      !isValidFlatPolygon(activeScratch, writeQ2FlatPolygon(activeScratch, geometry, boxIndex)) ||
      !isValidFlatPolygon(activeScratch, writeQ3FlatPolygon(activeScratch, geometry, boxIndex)) ||
      !isValidFlatPolygon(activeScratch, writeQ4FlatPolygon(activeScratch, geometry, boxIndex))
    ) {
      return false;
    }
  }
  return true;
}
