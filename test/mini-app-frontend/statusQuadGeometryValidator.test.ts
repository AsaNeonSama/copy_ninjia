/**
 * Mini App 实时状态页四象限几何扁平暂存短路校验器（`passesAllReferenceBoxes` / `createStatusQuadPolygonScratch`）等价性与边界回归测试。
 */

import { describe, expect, test } from "bun:test";
import {
  STATUS_QUAD_CHECK_BOX_HEIGHTS_PX,
  STATUS_QUAD_CHECK_BOX_WIDTHS_PX,
  STATUS_QUAD_MIN_SEGMENT_PX,
} from "../../packages/mini-app-frontend/consts/statusMosaic";
import {
  createStatusQuadPolygonScratch,
  passesAllReferenceBoxes,
} from "../../packages/mini-app-frontend/libs/statusQuadFlatValidator";
import type { StatusQuadPolygonScratch } from "../../packages/mini-app-frontend/libs/statusQuadFlatValidator";
import type { StatusQuadMosaicGeometry } from "../../packages/mini-app-frontend/libs/statusQuadGeometry";
import {
  DEFAULT_STATUS_QUAD_MOSAIC,
  generateStatusQuadMosaic,
} from "../../packages/mini-app-frontend/libs/statusQuadMosaic";
import type {
  StatusQuadMosaicKnot,
  StatusQuadMosaicLayout,
} from "../../packages/mini-app-frontend/types/statusMosaic";
import {
  evaluateStatusQuadPolygon,
  materializeGeometryPolygons,
} from "./helpers/statusQuadReference";
import type { StatusQuadMosaicPolygons } from "./helpers/statusQuadReference";

function referencePassesAllReferenceBoxes(
  geometry: Readonly<StatusQuadMosaicGeometry>
): boolean {
  const pairCount: number = Math.min(
    STATUS_QUAD_CHECK_BOX_WIDTHS_PX.length,
    STATUS_QUAD_CHECK_BOX_HEIGHTS_PX.length
  );
  for (let index: number = 0; index < pairCount; index += 1) {
    const polygons: StatusQuadMosaicPolygons = materializeGeometryPolygons(
      geometry,
      STATUS_QUAD_CHECK_BOX_WIDTHS_PX[index]!,
      STATUS_QUAD_CHECK_BOX_HEIGHTS_PX[index]!
    );
    if (
      !evaluateStatusQuadPolygon(polygons.q1).valid ||
      !evaluateStatusQuadPolygon(polygons.q2).valid ||
      !evaluateStatusQuadPolygon(polygons.q3).valid ||
      !evaluateStatusQuadPolygon(polygons.q4).valid
    ) {
      return false;
    }
  }
  return true;
}

describe("四象限扁平暂存短路校验器等价性与边界保护", () => {
  test("passesAllReferenceBoxes 与实体化参考校验在合法、各象限违规、NaN、溢出、边长边界及超 16 顶点场景下完全恒等", () => {
    const sharedScratch: Readonly<StatusQuadPolygonScratch> = createStatusQuadPolygonScratch();
    expect(passesAllReferenceBoxes(DEFAULT_STATUS_QUAD_MOSAIC)).toBeTrue();
    expect(passesAllReferenceBoxes(DEFAULT_STATUS_QUAD_MOSAIC, sharedScratch)).toBeTrue();

    const manyKnots: readonly Readonly<StatusQuadMosaicKnot>[] = Array.from(
      { length: 10 },
      (_: unknown, idx: number): Readonly<StatusQuadMosaicKnot> => ({
        pct: 8 + idx * 8,
        offsetPx: 0,
        crossPx: idx % 2 === 0 ? 12 : 20,
      })
    );

    const edgeCases: readonly Readonly<StatusQuadMosaicGeometry>[] = [
      // Q1/Q2 顶部短边失败
      {
        ...DEFAULT_STATUS_QUAD_MOSAIC,
        topSeam: {
          outerCrossPx: 25,
          knots: [
            { pct: 28, offsetPx: 0, crossPx: 25 },
            { pct: 28, offsetPx: 5, crossPx: 14 },
          ],
        },
      },
      // Q3/Q4 底部接缝折点转角过小
      {
        ...DEFAULT_STATUS_QUAD_MOSAIC,
        bottomSeam: {
          outerCrossPx: 14,
          knots: [{ pct: 50, offsetPx: 0, crossPx: 14.2 }],
        },
      },
      // Q2/Q4 右侧接缝短边失败
      {
        ...DEFAULT_STATUS_QUAD_MOSAIC,
        rightSeam: {
          outerCrossPx: 8.5,
          knots: [
            { pct: 36, offsetPx: 0, crossPx: 19.5 },
            { pct: 36, offsetPx: 2, crossPx: 8.5 },
          ],
        },
      },
      // NaN 坐标必须安全拒绝（验证 !(segSq >= minSegmentSqLow)）
      {
        ...DEFAULT_STATUS_QUAD_MOSAIC,
        hubX: Number.NaN,
      },
      // Infinity 坐标必须安全拒绝
      {
        ...DEFAULT_STATUS_QUAD_MOSAIC,
        hubY: Number.POSITIVE_INFINITY,
      },
      // 极大有限坐标触发平方和溢出至 Infinity 时回退 Math.hypot
      {
        ...DEFAULT_STATUS_QUAD_MOSAIC,
        topSeam: {
          outerCrossPx: 1e200,
          knots: DEFAULT_STATUS_QUAD_MOSAIC.topSeam.knots,
        },
      },
      // 精确位于 STATUS_QUAD_MIN_SEGMENT_PX 边界及边界下侧触发 Math.hypot 复核
      {
        ...DEFAULT_STATUS_QUAD_MOSAIC,
        topSeam: {
          outerCrossPx: 25,
          knots: [
            { pct: 0, offsetPx: STATUS_QUAD_MIN_SEGMENT_PX, crossPx: 25 },
            { pct: 0, offsetPx: STATUS_QUAD_MIN_SEGMENT_PX * 2, crossPx: 14 },
          ],
        },
      },
      {
        ...DEFAULT_STATUS_QUAD_MOSAIC,
        topSeam: {
          outerCrossPx: 25,
          knots: [
            { pct: 0, offsetPx: STATUS_QUAD_MIN_SEGMENT_PX - 1e-12, crossPx: 25 },
            { pct: 0, offsetPx: STATUS_QUAD_MIN_SEGMENT_PX * 2, crossPx: 14 },
          ],
        },
      },
      // 单象限顶点数超过默认 16 容量（4 + 10 + 10 = 24）：动态扩容且不越界
      {
        ...DEFAULT_STATUS_QUAD_MOSAIC,
        topSeam: { outerCrossPx: 20, knots: manyKnots },
        leftSeam: { outerCrossPx: 16, knots: manyKnots },
      },
    ];

    for (const candidate of edgeCases) {
      const expected: boolean = referencePassesAllReferenceBoxes(candidate);
      expect(passesAllReferenceBoxes(candidate)).toBe(expected);
      expect(passesAllReferenceBoxes(candidate, sharedScratch)).toBe(expected);
    }

    for (let draw: number = 0; draw < 50; draw += 1) {
      const layout: StatusQuadMosaicLayout = generateStatusQuadMosaic();
      expect(passesAllReferenceBoxes(layout)).toBeTrue();
      expect(passesAllReferenceBoxes(layout, sharedScratch)).toBeTrue();
      expect(referencePassesAllReferenceBoxes(layout)).toBeTrue();
    }
  });
});
