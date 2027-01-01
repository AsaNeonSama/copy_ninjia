/**
 * `useCustomScrollbarDrag` 多点触控与重叠 `pointerdown` 回归测试：
 * 验证跨轴多指按下、同轴重叠按下与同步 `lostpointercapture` 重入时，旧轨道释放指针捕获且滑块清除 `.dragging`。
 */

import { describe, expect, test } from "bun:test";
import { act, createElement, useRef } from "react";
import type React from "react";
import type {
  CustomScrollbarAxis,
  CustomScrollbarThumbNode,
  CustomScrollbarTrackNode,
} from "../../packages/mini-app-frontend/libs/customScrollbar";
import { useCustomScrollbarDrag } from "../../packages/mini-app-frontend/libs/useCustomScrollbarDrag";
import type { UseCustomScrollbarDragResult } from "../../packages/mini-app-frontend/libs/useCustomScrollbarDrag";
import { withMountedMiniDom } from "./helpers/mountAndRouteFixtures";

interface RecordedAxisNodes {
  readonly track: CustomScrollbarTrackNode;
  readonly thumb: CustomScrollbarThumbNode;
  readonly activeCaptures: Set<number>;
  readonly releasedIds: number[];
  readonly thumbClasses: Set<string>;
}

function createRecordedAxisNodes(options?: {
  readonly onRelease?: (pointerId: number) => void;
}): RecordedAxisNodes {
  const activeCaptures: Set<number> = new Set<number>();
  const releasedIds: number[] = [];
  const thumbClasses: Set<string> = new Set<string>();
  const track: CustomScrollbarTrackNode = {
    hasPointerCapture: (pointerId: number): boolean => activeCaptures.has(pointerId),
    setPointerCapture: (pointerId: number): void => {
      activeCaptures.add(pointerId);
    },
    releasePointerCapture: (pointerId: number): void => {
      activeCaptures.delete(pointerId);
      releasedIds.push(pointerId);
      options?.onRelease?.(pointerId);
    },
  };
  const thumb: CustomScrollbarThumbNode = {
    getBoundingClientRect: (): {
      readonly left: number;
      readonly top: number;
      readonly width: number;
      readonly height: number;
    } => ({
      left: 100,
      top: 50,
      width: 40,
      height: 40,
    }),
    classList: {
      add: (token: string): void => {
        thumbClasses.add(token);
      },
      remove: (token: string): void => {
        thumbClasses.delete(token);
      },
    },
  };
  return { track, thumb, activeCaptures, releasedIds, thumbClasses };
}

function createPointerEvent(
  pointerId: number,
  clientX: number,
  clientY: number
): React.PointerEvent<HTMLDivElement> {
  return {
    pointerId,
    clientX,
    clientY,
    preventDefault: (): void => {},
    stopPropagation: (): void => {},
  } as unknown as React.PointerEvent<HTMLDivElement>;
}

describe("useCustomScrollbarDrag 重叠指针与多点触控回归", () => {
  test("跨轴多指按下与同轴重叠 pointerdown 先释放旧捕获并清除旧滑块 .dragging，旧指针后续事件不干扰新拖拽", async () => {
    const applied: (readonly [CustomScrollbarAxis, number, number])[] = [];
    const vertical: RecordedAxisNodes = createRecordedAxisNodes();
    const horizontal: RecordedAxisNodes = createRecordedAxisNodes();
    let latestHandlers: Readonly<UseCustomScrollbarDragResult> | null = null;

    const DragProbe = (props: { readonly disabled: boolean }): React.JSX.Element => {
      const vRef: React.RefObject<RecordedAxisNodes> = useRef<RecordedAxisNodes>(vertical);
      const hRef: React.RefObject<RecordedAxisNodes> = useRef<RecordedAxisNodes>(horizontal);
      latestHandlers = useCustomScrollbarDrag({
        disabled: props.disabled,
        resolveNodes: (axis: CustomScrollbarAxis) => {
          const target: RecordedAxisNodes = axis === "v" ? vRef.current : hRef.current;
          return { track: target.track, thumb: target.thumb };
        },
        onApplyPointer: (
          axis: CustomScrollbarAxis,
          clientCoord: number,
          grabOffsetPx: number
        ): void => {
          applied.push([axis, clientCoord, grabOffsetPx]);
        },
      });
      return createElement("div", null, "scrollbar-drag-probe");
    };

    await withMountedMiniDom(async ({ root }): Promise<void> => {
      await act(async (): Promise<void> => {
        root.render(createElement(DragProbe, { disabled: false }));
      });
      expect(latestHandlers).not.toBeNull();

      // 1. 跨轴重叠：先按下纵轴（pointerId=1），未释放前再按下横轴（pointerId=2）。
      latestHandlers!.verticalHandlers.onPointerDown(createPointerEvent(1, 0, 60));
      expect(vertical.activeCaptures.has(1)).toBeTrue();
      expect(vertical.thumbClasses.has("dragging")).toBeTrue();

      latestHandlers!.horizontalHandlers.onPointerDown(createPointerEvent(2, 115, 0));
      expect(vertical.activeCaptures.has(1)).toBeFalse();
      expect(vertical.releasedIds).toEqual([1]);
      expect(vertical.thumbClasses.has("dragging")).toBeFalse();
      expect(horizontal.activeCaptures.has(2)).toBeTrue();
      expect(horizontal.thumbClasses.has("dragging")).toBeTrue();

      // 旧指针（pointerId=1）迟到的 move / up / lostpointercapture 不影响当前横轴拖拽。
      applied.length = 0;
      latestHandlers!.verticalHandlers.onPointerMove(createPointerEvent(1, 0, 90));
      latestHandlers!.verticalHandlers.onPointerUp(createPointerEvent(1, 0, 90));
      latestHandlers!.verticalHandlers.onLostPointerCapture(createPointerEvent(1, 0, 90));
      expect(applied).toEqual([]);
      expect(horizontal.activeCaptures.has(2)).toBeTrue();
      expect(horizontal.thumbClasses.has("dragging")).toBeTrue();

      latestHandlers!.horizontalHandlers.onPointerMove(createPointerEvent(2, 150, 0));
      expect(applied).toEqual([["h", 150, 15]]);
      latestHandlers!.horizontalHandlers.onPointerUp(createPointerEvent(2, 150, 0));
      expect(horizontal.activeCaptures.has(2)).toBeFalse();
      expect(horizontal.releasedIds).toEqual([2]);
      expect(horizontal.thumbClasses.has("dragging")).toBeFalse();

      // 2. 同轴重叠：纵轴连续收到 pointerId=10 与 pointerId=11（未先收到 lostpointercapture）。
      latestHandlers!.verticalHandlers.onPointerDown(createPointerEvent(10, 0, 60));
      latestHandlers!.verticalHandlers.onPointerDown(createPointerEvent(11, 0, 70));
      expect(vertical.releasedIds).toEqual([1, 10]);
      expect(vertical.activeCaptures.has(10)).toBeFalse();
      expect(vertical.activeCaptures.has(11)).toBeTrue();
      expect(vertical.thumbClasses.has("dragging")).toBeTrue();

      // 旧指针 10 抬起不得误清指针 11 的拖拽状态。
      latestHandlers!.verticalHandlers.onPointerUp(createPointerEvent(10, 0, 60));
      expect(vertical.activeCaptures.has(11)).toBeTrue();
      expect(vertical.thumbClasses.has("dragging")).toBeTrue();

      latestHandlers!.verticalHandlers.onPointerUp(createPointerEvent(11, 0, 80));
      expect(vertical.activeCaptures.has(11)).toBeFalse();
      expect(vertical.releasedIds).toEqual([1, 10, 11]);
      expect(vertical.thumbClasses.has("dragging")).toBeFalse();

      // 3. 禁用状态切换释放正在进行的拖拽，禁用后忽略新的 pointerdown。
      latestHandlers!.verticalHandlers.onPointerDown(createPointerEvent(20, 0, 60));
      expect(vertical.activeCaptures.has(20)).toBeTrue();
      await act(async (): Promise<void> => {
        root.render(createElement(DragProbe, { disabled: true }));
      });
      expect(vertical.activeCaptures.has(20)).toBeFalse();
      expect(vertical.releasedIds).toEqual([1, 10, 11, 20]);
      expect(vertical.thumbClasses.has("dragging")).toBeFalse();

      applied.length = 0;
      latestHandlers!.horizontalHandlers.onPointerDown(createPointerEvent(21, 10, 0));
      expect(horizontal.activeCaptures.size).toBe(0);
      expect(horizontal.thumbClasses.has("dragging")).toBeFalse();
      expect(applied).toEqual([]);
    });
  });

  test("释放旧捕获时同步触发 lostpointercapture 重入不会破坏新拖拽会话或重复释放", async () => {
    let latestHandlers: Readonly<UseCustomScrollbarDragResult> | null = null;
    const vertical: RecordedAxisNodes = createRecordedAxisNodes({
      onRelease: (pointerId: number): void => {
        latestHandlers?.verticalHandlers.onLostPointerCapture(
          createPointerEvent(pointerId, 0, 60)
        );
      },
    });
    const horizontal: RecordedAxisNodes = createRecordedAxisNodes();

    const ReentrantProbe = (): React.JSX.Element => {
      latestHandlers = useCustomScrollbarDrag({
        disabled: false,
        resolveNodes: (axis: CustomScrollbarAxis) =>
          axis === "v"
            ? { track: vertical.track, thumb: vertical.thumb }
            : { track: horizontal.track, thumb: horizontal.thumb },
        onApplyPointer: (): void => {},
      });
      return createElement("div", null, "reentrant-probe");
    };

    await withMountedMiniDom(async ({ root }): Promise<void> => {
      await act(async (): Promise<void> => {
        root.render(createElement(ReentrantProbe));
      });
      latestHandlers!.verticalHandlers.onPointerDown(createPointerEvent(1, 0, 60));
      latestHandlers!.horizontalHandlers.onPointerDown(createPointerEvent(2, 115, 0));

      expect(vertical.releasedIds).toEqual([1]);
      expect(vertical.activeCaptures.size).toBe(0);
      expect(vertical.thumbClasses.has("dragging")).toBeFalse();
      expect(horizontal.activeCaptures.has(2)).toBeTrue();
      expect(horizontal.thumbClasses.has("dragging")).toBeTrue();
    });
  });
});
