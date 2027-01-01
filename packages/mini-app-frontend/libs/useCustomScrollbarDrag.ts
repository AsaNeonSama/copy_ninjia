import { useCallback, useEffect, useMemo, useRef } from "react";
import type React from "react";
import {
  engageScrollbarDragCapture,
  releaseScrollbarDragCapture,
  resolveScrollbarDragGrab,
} from "./customScrollbar";
import type {
  CustomScrollbarAxis,
  CustomScrollbarThumbNode,
  CustomScrollbarTrackNode,
  ResolvedScrollbarDragGrab,
} from "./customScrollbar";

/** 单轴自定义滚动条轨道与滑块的 DOM 节点对。 */
export interface CustomScrollbarNodePair {
  /** 自定义滚动条轨道节点。 */
  readonly track: CustomScrollbarTrackNode | null;
  /** 自定义滚动条滑块节点。 */
  readonly thumb: CustomScrollbarThumbNode | null;
}

/** 单个自定义滚动条轨道的 React 指针事件处理器集合。 */
export interface CustomScrollbarPointerHandlers {
  /** 指针按下轨道或滑块时开启拖拽捕获并按需点击跳转。 */
  readonly onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
  /** 指针移动时按记录的抓取偏移同步滚动容器位置。 */
  readonly onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
  /** 指针抬起时结束当前拖拽并释放指针捕获。 */
  readonly onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void;
  /** 指针被系统取消时结束当前拖拽并释放指针捕获。 */
  readonly onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void;
  /** 轨道失去指针捕获时收尾清理拖拽态。 */
  readonly onLostPointerCapture: (
    event: React.PointerEvent<HTMLDivElement>
  ) => void;
}

/** `useCustomScrollbarDrag` 共享自定义滚动条拖拽 Hook 的配置参数。 */
export interface UseCustomScrollbarDragOptions {
  /** 是否禁用拖拽交互（变为 `true` 时立即中止在途拖拽并释放指针捕获）。 */
  readonly disabled: boolean;
  /** 按轴向解析对应的自定义滚动条轨道与滑块 DOM 节点。 */
  readonly resolveNodes: (
    axis: CustomScrollbarAxis
  ) => Readonly<CustomScrollbarNodePair>;
  /** 根据轴向、指针视口坐标与按下时抓取偏移更新滚动容器位置。 */
  readonly onApplyPointer: (
    axis: CustomScrollbarAxis,
    clientCoord: number,
    grabOffsetPx: number
  ) => void;
}

/** `useCustomScrollbarDrag` 返回的纵/横轴指针事件绑定与主动取消函数。 */
export interface UseCustomScrollbarDragResult {
  /** 纵向自定义滚动条轨道的指针事件处理器集合。 */
  readonly verticalHandlers: Readonly<CustomScrollbarPointerHandlers>;
  /** 横向自定义滚动条轨道的指针事件处理器集合。 */
  readonly horizontalHandlers: Readonly<CustomScrollbarPointerHandlers>;
  /** 主动终止当前进行中的拖拽会话并释放指针捕获。 */
  readonly cancelDrag: () => void;
}

/** 正在进行中的滑条指针拖拽会话。 */
interface ActiveScrollbarDragState {
  /** 拖拽所属轴向。 */
  readonly axis: CustomScrollbarAxis;
  /** 捕获的指针 ID。 */
  readonly pointerId: number;
  /** 按下点相对滑块起点的像素抓取偏移。 */
  readonly grabOffsetPx: number;
}

/**
 * 为自定义平行四边形滚动条提供跨组件复用的指针按下跳转、拖拽跟随、禁用自动释放与卸载清理逻辑；
 * 同时支持单纵轴（`ConfigFileSelector`）与纵横双轴（`JsonCodeEditor`）滚动容器。
 *
 * @param options 禁用标志、轨道/滑块节点解析函数与滚动偏移应用回调
 * @returns 纵/横轴指针事件绑定与主动取消函数
 */
export function useCustomScrollbarDrag({
  disabled,
  resolveNodes,
  onApplyPointer,
}: Readonly<UseCustomScrollbarDragOptions>): Readonly<UseCustomScrollbarDragResult> {
  const activeDragRef: React.RefObject<ActiveScrollbarDragState | null> =
    useRef<ActiveScrollbarDragState | null>(null);

  const cancelDrag: () => void = useCallback((): void => {
    const drag: ActiveScrollbarDragState | null = activeDragRef.current;
    if (drag === null) {
      return;
    }
    activeDragRef.current = null;
    const { track, thumb }: Readonly<CustomScrollbarNodePair> = resolveNodes(
      drag.axis
    );
    releaseScrollbarDragCapture(track, thumb, drag.pointerId);
  }, [resolveNodes]);

  useEffect((): void => {
    if (disabled) {
      cancelDrag();
    }
  }, [cancelDrag, disabled]);

  useEffect((): (() => void) => cancelDrag, [cancelDrag]);

  const startDrag: (
    axis: CustomScrollbarAxis,
    event: React.PointerEvent<HTMLDivElement>
  ) => void = useCallback(
    (
      axis: CustomScrollbarAxis,
      event: React.PointerEvent<HTMLDivElement>
    ): void => {
      if (disabled) {
        return;
      }
      cancelDrag();
      event.preventDefault();
      event.stopPropagation();
      const { track, thumb }: Readonly<CustomScrollbarNodePair> =
        resolveNodes(axis);
      const clientCoord: number = axis === "v" ? event.clientY : event.clientX;
      const {
        grabOffsetPx,
        clickedThumbDirectly,
      }: Readonly<ResolvedScrollbarDragGrab> = resolveScrollbarDragGrab({
        clientCoord,
        thumbRect: thumb?.getBoundingClientRect?.(),
        axis,
      });
      activeDragRef.current = {
        axis,
        pointerId: event.pointerId,
        grabOffsetPx,
      };
      engageScrollbarDragCapture(track, thumb, event.pointerId);
      if (!clickedThumbDirectly) {
        onApplyPointer(axis, clientCoord, grabOffsetPx);
      }
    },
    [cancelDrag, disabled, onApplyPointer, resolveNodes]
  );

  const moveDrag: (
    axis: CustomScrollbarAxis,
    event: React.PointerEvent<HTMLDivElement>
  ) => void = useCallback(
    (
      axis: CustomScrollbarAxis,
      event: React.PointerEvent<HTMLDivElement>
    ): void => {
      if (disabled) {
        return;
      }
      const drag: ActiveScrollbarDragState | null = activeDragRef.current;
      if (drag?.axis !== axis || drag.pointerId !== event.pointerId) {
        return;
      }
      event.preventDefault();
      const clientCoord: number = axis === "v" ? event.clientY : event.clientX;
      onApplyPointer(axis, clientCoord, drag.grabOffsetPx);
    },
    [disabled, onApplyPointer]
  );

  const endDrag: (
    axis: CustomScrollbarAxis,
    event: React.PointerEvent<HTMLDivElement>
  ) => void = useCallback(
    (
      axis: CustomScrollbarAxis,
      event: React.PointerEvent<HTMLDivElement>
    ): void => {
      const drag: ActiveScrollbarDragState | null = activeDragRef.current;
      if (drag?.axis !== axis || drag.pointerId !== event.pointerId) {
        return;
      }
      activeDragRef.current = null;
      const { track, thumb }: Readonly<CustomScrollbarNodePair> =
        resolveNodes(axis);
      releaseScrollbarDragCapture(track, thumb, event.pointerId);
    },
    [resolveNodes]
  );

  const verticalHandlers: Readonly<CustomScrollbarPointerHandlers> = useMemo(
    (): Readonly<CustomScrollbarPointerHandlers> => {
      const handleEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
        endDrag("v", event);
      };
      return {
        onPointerDown: (event: React.PointerEvent<HTMLDivElement>): void => {
          startDrag("v", event);
        },
        onPointerMove: (event: React.PointerEvent<HTMLDivElement>): void => {
          moveDrag("v", event);
        },
        onPointerUp: handleEnd,
        onPointerCancel: handleEnd,
        onLostPointerCapture: handleEnd,
      };
    },
    [endDrag, moveDrag, startDrag]
  );

  const horizontalHandlers: Readonly<CustomScrollbarPointerHandlers> = useMemo(
    (): Readonly<CustomScrollbarPointerHandlers> => {
      const handleEnd = (event: React.PointerEvent<HTMLDivElement>): void => {
        endDrag("h", event);
      };
      return {
        onPointerDown: (event: React.PointerEvent<HTMLDivElement>): void => {
          startDrag("h", event);
        },
        onPointerMove: (event: React.PointerEvent<HTMLDivElement>): void => {
          moveDrag("h", event);
        },
        onPointerUp: handleEnd,
        onPointerCancel: handleEnd,
        onLostPointerCapture: handleEnd,
      };
    },
    [endDrag, moveDrag, startDrag]
  );

  return {
    verticalHandlers,
    horizontalHandlers,
    cancelDrag,
  };
}
