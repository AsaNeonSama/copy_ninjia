import { useCallback, useEffect, useRef } from "react";
import type React from "react";
import {
  MINI_APP_JSON_EDITOR_CORNER_CLEARANCE_PX,
  MINI_APP_JSON_EDITOR_MIN_THUMB_PERCENT,
  MINI_APP_JSON_EDITOR_SCROLLBAR_LANE_PX,
} from "../../consts/miniAppConfig";
import {
  computeAxisScrollbarThumbMetrics,
  computeScrollbarPointerScrollOffset,
} from "../../libs/customScrollbar";
import type {
  AxisScrollbarThumbMetrics,
  AxisScrollbarThumbMetricsInput,
  CustomScrollbarAxis,
  CustomScrollbarThumbNode,
  CustomScrollbarTrackNode,
} from "../../libs/customScrollbar";
import { useCustomScrollbarDrag } from "../../libs/useCustomScrollbarDrag";
import type {
  CustomScrollbarNodePair,
  CustomScrollbarPointerHandlers,
  UseCustomScrollbarDragResult,
} from "../../libs/useCustomScrollbarDrag";
import type { MiniAppConfigFileName } from "../../types/miniAppConfigs";

/** 支持纵横滚动偏移与滚动条内缩样式同步的编辑层容器最小接口。 */
export interface ScrollSyncNode {
  /** 纵向滚动像素偏移。 */
  scrollTop: number;
  /** 横向滚动像素偏移。 */
  scrollLeft: number;
  /** 可选行内样式表（用于同步滚动条占用的右/底内缩宽度）。 */
  readonly style?: Record<string, string>;
}

/** 支持光标选区读写、滚动视口度量与滚动同步的 `<textarea>` 节点最小接口。 */
export interface EditableTextareaNode extends ScrollSyncNode {
  /** 当前编辑区文本值。 */
  readonly value: string;
  /** 外盒像素宽度（含纵向原生滚动条）。 */
  readonly offsetWidth?: number;
  /** 内容可视区像素宽度（不含纵向原生滚动条）。 */
  readonly clientWidth?: number;
  /** 内容总横向像素宽度。 */
  readonly scrollWidth?: number;
  /** 外盒像素高度（含横向原生滚动条）。 */
  readonly offsetHeight?: number;
  /** 内容可视区像素高度（不含横向原生滚动条）。 */
  readonly clientHeight?: number;
  /** 内容总纵向像素高度。 */
  readonly scrollHeight?: number;
  /** 光标选区起始字符下标。 */
  readonly selectionStart?: number;
  /** 光标选区结束字符下标。 */
  readonly selectionEnd?: number;
  /** 更新光标选区起止位置。 */
  readonly setSelectionRange?: (start: number, end: number) => void;
}

/** 编辑画布外框节点最小接口。 */
interface EditorCanvasNode {
  /** 行内样式表（用于在显示自定义平行四边形滑条时预留右/底通道）。 */
  readonly style?: Record<string, string>;
}

/** `ResizeObserver` 实例最小接口。 */
interface EditorResizeObserverInstance {
  /** 订阅目标元素的盒尺寸变化。 */
  readonly observe: (target: unknown) => void;
  /** 取消全部尺寸监听。 */
  readonly disconnect: () => void;
}

/** `ResizeObserver` 构造器最小签名。 */
type EditorResizeObserverConstructor = new (
  callback: () => void
) => EditorResizeObserverInstance;

/** 浏览器窗口与尺寸观察器全局宿主最小接口。 */
interface EditorResizeHost {
  readonly window?: Readonly<{
    readonly addEventListener?: (type: string, listener: () => void) => void;
    readonly removeEventListener?: (type: string, listener: () => void) => void;
  }>;
  readonly ResizeObserver?: EditorResizeObserverConstructor;
}

/** 最近一次成功应用到编辑层与自定义滑条的滚动度量及样式快照，用于跳过无变化的 DOM 样式覆写。 */
interface AppliedScrollSyncSnapshot {
  readonly scrollTop: number;
  readonly scrollLeft: number;
  readonly scrollHeight: number;
  readonly scrollWidth: number;
  readonly clientHeight: number;
  readonly clientWidth: number;
  readonly offsetHeight: number;
  readonly offsetWidth: number;
  readonly sbW: number;
  readonly sbH: number;
  readonly useCustomRightLane: boolean;
  readonly useCustomBottomLane: boolean;
  readonly vSizeText: string;
  readonly vOffsetText: string;
  readonly hSizeText: string;
  readonly hOffsetText: string;
}

/** `useJsonEditorScrollSync` 编辑器滚动同步与双轴自定义滑条 Hook 的入参。 */
export interface UseJsonEditorScrollSyncOptions {
  /** 当前编辑的目标配置文件名（切文件时归零滚动位置）。 */
  readonly fileName: MiniAppConfigFileName;
  /** 当前编辑器草稿文本（变更后重新对齐滚动条几何）。 */
  readonly value: string;
  /** 编辑器是否处于禁用态。 */
  readonly disabled: boolean;
}

/** `useJsonEditorScrollSync` 返回的 DOM 回调引用、同步函数与自定义滑条事件集合。 */
export interface UseJsonEditorScrollSyncResult {
  readonly textareaRef: React.RefObject<EditableTextareaNode | null>;
  readonly setGutterNode: (el: unknown) => void;
  readonly setCanvasNode: (el: unknown) => void;
  readonly setPreNode: (el: unknown) => void;
  readonly setTextareaNode: (el: unknown) => void;
  readonly setVLaneNode: (el: unknown) => void;
  readonly setHLaneNode: (el: unknown) => void;
  readonly setVTrackNode: (el: unknown) => void;
  readonly setVThumbNode: (el: unknown) => void;
  readonly setHTrackNode: (el: unknown) => void;
  readonly setHThumbNode: (el: unknown) => void;
  readonly syncScrollOffsets: () => void;
  readonly verticalScrollbarHandlers: Readonly<CustomScrollbarPointerHandlers>;
  readonly horizontalScrollbarHandlers: Readonly<CustomScrollbarPointerHandlers>;
}

/**
 * 按 `MINI_APP_JSON_EDITOR_MIN_THUMB_PERCENT` 最小滑块比例与 1 像素溢出容差，计算 JSON 编辑器单轴平行四边形滑条的
 * 显隐状态、滑块百分比跨度与百分比偏移。
 *
 * @param input 单轴滚动偏移、内容总跨度与可视跨度
 * @returns 溢出标记与滑块百分比几何
 */
export function computeJsonEditorScrollbarThumbMetrics({
  scrollOffset,
  scrollSize,
  clientSize,
}: Pick<
  AxisScrollbarThumbMetricsInput,
  "scrollOffset" | "scrollSize" | "clientSize"
>): Readonly<AxisScrollbarThumbMetrics> {
  return computeAxisScrollbarThumbMetrics({
    scrollOffset,
    scrollSize,
    clientSize,
    minThumbPercent: MINI_APP_JSON_EDITOR_MIN_THUMB_PERCENT,
    overflowTolerancePx: 1,
  });
}

/**
 * 协调 JSON 编辑器的行号栏、高亮 `<pre>`、透明 `<textarea>` 滚动偏移同步、尺寸观测及双轴自定义滚动条拖拽。
 *
 * @param options 当前文件名、文本内容与禁用态
 * @returns 节点回调引用、同步方法与双轴滑条事件处理器
 */
export function useJsonEditorScrollSync({
  fileName,
  value,
  disabled,
}: Readonly<UseJsonEditorScrollSyncOptions>): Readonly<UseJsonEditorScrollSyncResult> {
  const gutterRef: React.RefObject<ScrollSyncNode | null> =
    useRef<ScrollSyncNode | null>(null);
  const canvasRef: React.RefObject<EditorCanvasNode | null> =
    useRef<EditorCanvasNode | null>(null);
  const preRef: React.RefObject<ScrollSyncNode | null> =
    useRef<ScrollSyncNode | null>(null);
  const textareaRef: React.RefObject<EditableTextareaNode | null> =
    useRef<EditableTextareaNode | null>(null);
  const vLaneRef: React.RefObject<EditorCanvasNode | null> =
    useRef<EditorCanvasNode | null>(null);
  const hLaneRef: React.RefObject<EditorCanvasNode | null> =
    useRef<EditorCanvasNode | null>(null);
  const vTrackRef: React.RefObject<CustomScrollbarTrackNode | null> =
    useRef<CustomScrollbarTrackNode | null>(null);
  const vThumbRef: React.RefObject<CustomScrollbarThumbNode | null> =
    useRef<CustomScrollbarThumbNode | null>(null);
  const hTrackRef: React.RefObject<CustomScrollbarTrackNode | null> =
    useRef<CustomScrollbarTrackNode | null>(null);
  const hThumbRef: React.RefObject<CustomScrollbarThumbNode | null> =
    useRef<CustomScrollbarThumbNode | null>(null);
  const lastScrollSyncRef: React.RefObject<Readonly<AppliedScrollSyncSnapshot> | null> =
    useRef<Readonly<AppliedScrollSyncSnapshot> | null>(null);
  const prevFileNameRef: React.RefObject<MiniAppConfigFileName> =
    useRef<MiniAppConfigFileName>(fileName);

  const setGutterNode: (el: unknown) => void = useCallback((el: unknown): void => {
    gutterRef.current = el as ScrollSyncNode | null;
  }, []);
  const setCanvasNode: (el: unknown) => void = useCallback((el: unknown): void => {
    canvasRef.current = el as EditorCanvasNode | null;
  }, []);
  const setPreNode: (el: unknown) => void = useCallback((el: unknown): void => {
    preRef.current = el as ScrollSyncNode | null;
  }, []);
  const setTextareaNode: (el: unknown) => void = useCallback((el: unknown): void => {
    const nextNode: EditableTextareaNode | null = el as EditableTextareaNode | null;
    if (textareaRef.current !== nextNode) {
      lastScrollSyncRef.current = null;
    }
    textareaRef.current = nextNode;
  }, []);
  const setVLaneNode: (el: unknown) => void = useCallback((el: unknown): void => {
    vLaneRef.current = el as EditorCanvasNode | null;
  }, []);
  const setHLaneNode: (el: unknown) => void = useCallback((el: unknown): void => {
    hLaneRef.current = el as EditorCanvasNode | null;
  }, []);
  const setVTrackNode: (el: unknown) => void = useCallback((el: unknown): void => {
    vTrackRef.current = el as CustomScrollbarTrackNode | null;
  }, []);
  const setVThumbNode: (el: unknown) => void = useCallback((el: unknown): void => {
    vThumbRef.current = el as CustomScrollbarThumbNode | null;
  }, []);
  const setHTrackNode: (el: unknown) => void = useCallback((el: unknown): void => {
    hTrackRef.current = el as CustomScrollbarTrackNode | null;
  }, []);
  const setHThumbNode: (el: unknown) => void = useCallback((el: unknown): void => {
    hThumbRef.current = el as CustomScrollbarThumbNode | null;
  }, []);

  const syncScrollOffsets: () => void = useCallback((): void => {
    const textarea: EditableTextareaNode | null = textareaRef.current;
    if (textarea === null) return;
    const scrollTop: number = textarea.scrollTop;
    const scrollLeft: number = textarea.scrollLeft;
    const scrollHeight: number = textarea.scrollHeight ?? 0;
    const scrollWidth: number = textarea.scrollWidth ?? 0;
    const clientHeight: number = textarea.clientHeight ?? 0;
    const clientWidth: number = textarea.clientWidth ?? 0;
    const offsetHeight: number = textarea.offsetHeight ?? 0;
    const offsetWidth: number = textarea.offsetWidth ?? 0;

    const prev: Readonly<AppliedScrollSyncSnapshot> | null = lastScrollSyncRef.current;
    if (
      prev?.scrollTop === scrollTop &&
      prev.scrollLeft === scrollLeft &&
      prev.scrollHeight === scrollHeight &&
      prev.scrollWidth === scrollWidth &&
      prev.clientHeight === clientHeight &&
      prev.clientWidth === clientWidth &&
      prev.offsetHeight === offsetHeight &&
      prev.offsetWidth === offsetWidth
    ) {
      return;
    }

    const rawSbW: number = offsetWidth - clientWidth;
    const rawSbH: number = offsetHeight - clientHeight;
    const sbW: number = rawSbW > 0 ? rawSbW : 0;
    const sbH: number = rawSbH > 0 ? rawSbH : 0;

    const vMetrics: Readonly<AxisScrollbarThumbMetrics> =
      computeJsonEditorScrollbarThumbMetrics({
        scrollOffset: scrollTop,
        scrollSize: scrollHeight,
        clientSize: clientHeight,
      });
    const hMetrics: Readonly<AxisScrollbarThumbMetrics> =
      computeJsonEditorScrollbarThumbMetrics({
        scrollOffset: scrollLeft,
        scrollSize: scrollWidth,
        clientSize: clientWidth,
      });

    const useCustomRightLane: boolean = sbW === 0 && vMetrics.overflow;
    const useCustomBottomLane: boolean = sbH === 0 && hMetrics.overflow;
    const vSizeText: string = `${vMetrics.sizePercent.toFixed(2)}%`;
    const vOffsetText: string = `${vMetrics.offsetPercent.toFixed(2)}%`;
    const hSizeText: string = `${hMetrics.sizePercent.toFixed(2)}%`;
    const hOffsetText: string = `${hMetrics.offsetPercent.toFixed(2)}%`;

    const rightLaneChanged: boolean =
      prev?.useCustomRightLane !== useCustomRightLane;
    const bottomLaneChanged: boolean =
      prev?.useCustomBottomLane !== useCustomBottomLane;

    const canvas: EditorCanvasNode | null = canvasRef.current;
    if (canvas?.style !== undefined) {
      if (rightLaneChanged) {
        canvas.style.right = useCustomRightLane
          ? `${MINI_APP_JSON_EDITOR_SCROLLBAR_LANE_PX}px`
          : "0px";
      }
      if (bottomLaneChanged) {
        canvas.style.bottom = useCustomBottomLane
          ? `${MINI_APP_JSON_EDITOR_SCROLLBAR_LANE_PX}px`
          : "0px";
      }
    }

    const pre: ScrollSyncNode | null = preRef.current;
    if (pre !== null) {
      if (pre.style !== undefined) {
        if (prev?.sbW !== sbW) {
          pre.style.right = `${sbW}px`;
        }
        if (prev?.sbH !== sbH) {
          pre.style.bottom = `${sbH}px`;
        }
      }
      if (prev?.scrollTop !== scrollTop) {
        pre.scrollTop = scrollTop;
      }
      if (prev?.scrollLeft !== scrollLeft) {
        pre.scrollLeft = scrollLeft;
      }
    }

    const gutter: ScrollSyncNode | null = gutterRef.current;
    if (gutter !== null) {
      if (gutter.style !== undefined && (prev?.sbH !== sbH || bottomLaneChanged)) {
        const gutterBottomPx: number =
          sbH > 0
            ? sbH
            : useCustomBottomLane
              ? MINI_APP_JSON_EDITOR_SCROLLBAR_LANE_PX
              : 0;
        gutter.style.bottom = `${gutterBottomPx}px`;
      }
      if (prev?.scrollTop !== scrollTop) {
        gutter.scrollTop = scrollTop;
      }
    }

    const vLane: EditorCanvasNode | null = vLaneRef.current;
    if (vLane?.style !== undefined && rightLaneChanged) {
      vLane.style.display = useCustomRightLane ? "block" : "none";
    }
    const vTrack: CustomScrollbarTrackNode | null = vTrackRef.current;
    if (vTrack?.style !== undefined && bottomLaneChanged) {
      vTrack.style.bottom = useCustomBottomLane
        ? `${MINI_APP_JSON_EDITOR_CORNER_CLEARANCE_PX}px`
        : "6px";
    }
    const vThumb: CustomScrollbarThumbNode | null = vThumbRef.current;
    if (vThumb?.style !== undefined) {
      if (prev?.vSizeText !== vSizeText) {
        vThumb.style.height = vSizeText;
      }
      if (prev?.vOffsetText !== vOffsetText) {
        vThumb.style.top = vOffsetText;
      }
    }

    const hLane: EditorCanvasNode | null = hLaneRef.current;
    if (hLane?.style !== undefined) {
      if (bottomLaneChanged) {
        hLane.style.display = useCustomBottomLane ? "block" : "none";
      }
      if (rightLaneChanged) {
        hLane.style.right = useCustomRightLane
          ? `${MINI_APP_JSON_EDITOR_SCROLLBAR_LANE_PX}px`
          : "0px";
      }
    }
    const hThumb: CustomScrollbarThumbNode | null = hThumbRef.current;
    if (hThumb?.style !== undefined) {
      if (prev?.hSizeText !== hSizeText) {
        hThumb.style.width = hSizeText;
      }
      if (prev?.hOffsetText !== hOffsetText) {
        hThumb.style.left = hOffsetText;
      }
    }

    lastScrollSyncRef.current = {
      scrollTop,
      scrollLeft,
      scrollHeight,
      scrollWidth,
      clientHeight,
      clientWidth,
      offsetHeight,
      offsetWidth,
      sbW,
      sbH,
      useCustomRightLane,
      useCustomBottomLane,
      vSizeText,
      vOffsetText,
      hSizeText,
      hOffsetText,
    };
  }, []);

  useEffect((): void => {
    if (prevFileNameRef.current !== fileName) {
      prevFileNameRef.current = fileName;
      if (textareaRef.current !== null) {
        textareaRef.current.scrollTop = 0;
        textareaRef.current.scrollLeft = 0;
      }
    }
    syncScrollOffsets();
  }, [fileName, syncScrollOffsets, value]);

  useEffect((): (() => void) => {
    const resizeHost: EditorResizeHost =
      globalThis as unknown as EditorResizeHost;
    resizeHost.window?.addEventListener?.("resize", syncScrollOffsets);
    let observer: EditorResizeObserverInstance | null = null;
    if (
      typeof resizeHost.ResizeObserver === "function" &&
      textareaRef.current !== null
    ) {
      observer = new resizeHost.ResizeObserver(syncScrollOffsets);
      observer.observe(textareaRef.current);
    }
    return (): void => {
      resizeHost.window?.removeEventListener?.("resize", syncScrollOffsets);
      observer?.disconnect();
    };
  }, [syncScrollOffsets]);

  const resolveNodes: (
    axis: CustomScrollbarAxis
  ) => Readonly<CustomScrollbarNodePair> = useCallback(
    (axis: CustomScrollbarAxis): Readonly<CustomScrollbarNodePair> => ({
      track: axis === "v" ? vTrackRef.current : hTrackRef.current,
      thumb: axis === "v" ? vThumbRef.current : hThumbRef.current,
    }),
    []
  );

  const applyScrollbarPointer: (
    axis: CustomScrollbarAxis,
    clientCoord: number,
    grabOffsetPx: number
  ) => void = useCallback(
    (
      axis: CustomScrollbarAxis,
      clientCoord: number,
      grabOffsetPx: number
    ): void => {
      const textarea: EditableTextareaNode | null = textareaRef.current;
      if (textarea === null) {
        return;
      }
      const nextScrollOffset: number | null =
        computeScrollbarPointerScrollOffset({
          axis,
          clientCoord,
          grabOffsetPx,
          track: axis === "v" ? vTrackRef.current : hTrackRef.current,
          thumb: axis === "v" ? vThumbRef.current : hThumbRef.current,
          scrollOffset: axis === "v" ? textarea.scrollTop : textarea.scrollLeft,
          scrollSize:
            axis === "v"
              ? (textarea.scrollHeight ?? 0)
              : (textarea.scrollWidth ?? 0),
          clientSize:
            axis === "v"
              ? (textarea.clientHeight ?? 0)
              : (textarea.clientWidth ?? 0),
          minThumbPercent: MINI_APP_JSON_EDITOR_MIN_THUMB_PERCENT,
          overflowTolerancePx: 1,
        });
      if (nextScrollOffset === null) {
        return;
      }
      if (axis === "v") {
        textarea.scrollTop = nextScrollOffset;
      } else {
        textarea.scrollLeft = nextScrollOffset;
      }
      syncScrollOffsets();
    },
    [syncScrollOffsets]
  );

  const {
    verticalHandlers: verticalScrollbarHandlers,
    horizontalHandlers: horizontalScrollbarHandlers,
  }: Readonly<UseCustomScrollbarDragResult> = useCustomScrollbarDrag({
    disabled,
    resolveNodes,
    onApplyPointer: applyScrollbarPointer,
  });

  return {
    textareaRef,
    setGutterNode,
    setCanvasNode,
    setPreNode,
    setTextareaNode,
    setVLaneNode,
    setHLaneNode,
    setVTrackNode,
    setVThumbNode,
    setHTrackNode,
    setHThumbNode,
    syncScrollOffsets,
    verticalScrollbarHandlers,
    horizontalScrollbarHandlers,
  };
}
