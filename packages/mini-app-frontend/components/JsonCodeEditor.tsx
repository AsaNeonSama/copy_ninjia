import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import {
  MINI_APP_JSON_EDITOR_CORNER_CLEARANCE_PX,
  MINI_APP_JSON_EDITOR_DEBOUNCE_MS,
  MINI_APP_JSON_EDITOR_DEBOUNCE_THRESHOLD_CHARS,
  MINI_APP_JSON_EDITOR_MIN_THUMB_PERCENT,
  MINI_APP_JSON_EDITOR_SCROLLBAR_LANE_PX,
  MINI_APP_JSON_INDENT_TEXT,
} from "../consts/miniAppConfig";
import { encodeUtf8Bytes } from "../libs/crypto";
import {
  computeAxisScrollbarThumbMetrics,
  computeScrollbarPointerScrollOffset,
  engageScrollbarDragCapture,
  releaseScrollbarDragCapture,
  resolveScrollbarDragGrab,
} from "../libs/customScrollbar";
import type {
  AxisScrollbarThumbMetrics,
  AxisScrollbarThumbMetricsInput,
  CustomScrollbarAxis,
  CustomScrollbarThumbNode,
  CustomScrollbarTrackNode,
  ResolvedScrollbarDragGrab,
} from "../libs/customScrollbar";
import { readEventTargetValue } from "../libs/formatters";
import {
  tokenizeJsonForHighlight,
  validateJsonSyntax,
} from "../libs/jsonHighlight";
import type { JsonHighlightToken, JsonSyntaxValidationResult } from "../types/miniApp/ui";
import type { MiniAppConfigFileName } from "../types/miniAppConfigs";
import type { MiniAppTranslations } from "../types/miniAppI18n";
import { getFrameMotionHost } from "./animations/frameMotion";
import type { FrameMotionHost } from "./animations/frameMotion";

/** 支持纵横滚动偏移与滚动条内缩样式同步的编辑层容器最小接口。 */
interface ScrollSyncNode {
  /** 纵向滚动像素偏移。 */
  scrollTop: number;
  /** 横向滚动像素偏移。 */
  scrollLeft: number;
  /** 可选行内样式表（用于同步滚动条占用的右/底内缩宽度）。 */
  readonly style?: Record<string, string>;
}

/** 支持光标选区读写、滚动视口度量与滚动同步的 `<textarea>` 节点最小接口。 */
interface EditableTextareaNode extends ScrollSyncNode {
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

/** 正在进行中的滑条指针拖拽会话。 */
interface ActiveScrollbarDragState {
  /** 拖拽所属轴向。 */
  readonly axis: CustomScrollbarAxis;
  /** 捕获的指针 ID。 */
  readonly pointerId: number;
  /** 按下点相对滑块起点的像素抓取偏移。 */
  readonly grabOffsetPx: number;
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

/** 最近一次成功应用到编辑层与自定义滑条的滚动度量及样式快照，用于跳过无变化的 DOM 样式覆写。 */
interface AppliedScrollSyncSnapshot {
  /** 上次同步时的纵向滚动偏移（像素）。 */
  readonly scrollTop: number;
  /** 上次同步时的横向滚动偏移（像素）。 */
  readonly scrollLeft: number;
  /** 上次同步时的内容总高度（像素）。 */
  readonly scrollHeight: number;
  /** 上次同步时的内容总宽度（像素）。 */
  readonly scrollWidth: number;
  /** 上次同步时的可视高度（像素）。 */
  readonly clientHeight: number;
  /** 上次同步时的可视宽度（像素）。 */
  readonly clientWidth: number;
  /** 上次同步时的外盒高度（像素）。 */
  readonly offsetHeight: number;
  /** 上次同步时的外盒宽度（像素）。 */
  readonly offsetWidth: number;
  /** 上次同步时的原生纵向滚动条宽度（像素）。 */
  readonly sbW: number;
  /** 上次同步时的原生横向滚动条高度（像素）。 */
  readonly sbH: number;
  /** 上次同步时是否启用右侧自定义平行四边形滑条通道。 */
  readonly useCustomRightLane: boolean;
  /** 上次同步时是否启用底部自定义平行四边形滑条通道。 */
  readonly useCustomBottomLane: boolean;
  /** 上次同步时的纵向滑块高度百分比文本。 */
  readonly vSizeText: string;
  /** 上次同步时的纵向滑块起点偏移百分比文本。 */
  readonly vOffsetText: string;
  /** 上次同步时的横向滑块宽度百分比文本。 */
  readonly hSizeText: string;
  /** 上次同步时的横向滑块起点偏移百分比文本。 */
  readonly hOffsetText: string;
}

/** `JsonCodeEditor` 双层同步 JSON 语法高亮编辑器的属性参数。 */
export interface JsonCodeEditorProps {
  /** 当前编辑的目标配置文件名。 */
  readonly fileName: MiniAppConfigFileName;
  /** 编辑器当前 JSON 文本内容。 */
  readonly value: string;
  /** 当前配置文件在磁盘上是否已存在。 */
  readonly fileExists: boolean;
  /** 是否处于格式化、还原、保存或重启忙碌禁用态。 */
  readonly disabled: boolean;
  /** 当前语言的界面文案字典。 */
  readonly t: Readonly<MiniAppTranslations>;
  /** 文本内容变更回调。 */
  readonly onChange: (nextValue: string) => void;
}

/**
 * 渲染零外部依赖的主题自适应 JSON 语法高亮代码编辑器：
 * 1. 隐藏浏览器原生滚动条，在内容溢出时按轴向挂载带独立实心通道底色与右下角交汇互让间距的亮/暗双主题新粗野主义平行四边形纵横滑条，支持点击轨道跳转与按住滑块拖拽；
 * 2. 行号栏、底层 `<pre>` 词法着色层与顶层透明文字 `<textarea wrap="off">` 共享完全一致的等宽字体度量与内边距，按视口度量在滚动、内容变更及尺寸变化时 1:1 同步偏移与通道内缩；
 * 3. 对 JSON 键名、字符串值、数值、布尔值、`null`、花括号/方括号 `{}`/`[]`、冒号/逗号 `: ,` 及非法词法片段独立着色，并支持 `Tab` 键插入 2 空格缩进。
 *
 * @param props 组件属性
 * @returns React 节点
 */
function JsonCodeEditorView({
  fileName,
  value,
  fileExists,
  disabled,
  t,
  onChange,
}: JsonCodeEditorProps): React.JSX.Element {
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
  const activeDragRef: React.RefObject<ActiveScrollbarDragState | null> =
    useRef<ActiveScrollbarDragState | null>(null);
  const lastScrollSyncRef: React.RefObject<Readonly<AppliedScrollSyncSnapshot> | null> =
    useRef<Readonly<AppliedScrollSyncSnapshot> | null>(null);
  const prevFileNameRef: React.RefObject<MiniAppConfigFileName> =
    useRef<MiniAppConfigFileName>(fileName);
  const caretFrameRef: React.RefObject<number | null> =
    useRef<number | null>(null);

  const setGutterNode: (el: unknown) => void = useCallback((el: unknown): void => {
    gutterRef.current = el as ScrollSyncNode | null;
  }, []);
  const setCanvasNode: (el: unknown) => void = useCallback((el: unknown): void => {
    canvasRef.current = el as EditorCanvasNode | null;
  }, []);
  const setPreNode: (el: unknown) => void = useCallback((el: unknown): void => {
    preRef.current = el as ScrollSyncNode | null;
  }, []);
  const setTextareaNode: (el: unknown) => void = useCallback(
    (el: unknown): void => {
      const nextNode: EditableTextareaNode | null = el as EditableTextareaNode | null;
      if (textareaRef.current !== nextNode) {
        lastScrollSyncRef.current = null;
      }
      textareaRef.current = nextNode;
    },
    []
  );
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
      if (caretFrameRef.current !== null) {
        getFrameMotionHost().cancelAnimationFrame?.(caretFrameRef.current);
        caretFrameRef.current = null;
      }
    };
  }, [syncScrollOffsets]);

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

  const startScrollbarDrag: (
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
      event.preventDefault();
      event.stopPropagation();
      const track: CustomScrollbarTrackNode | null =
        axis === "v" ? vTrackRef.current : hTrackRef.current;
      const thumb: CustomScrollbarThumbNode | null =
        axis === "v" ? vThumbRef.current : hThumbRef.current;
      const clientCoord: number = axis === "v" ? event.clientY : event.clientX;
      const { grabOffsetPx, clickedThumbDirectly }: Readonly<ResolvedScrollbarDragGrab> =
        resolveScrollbarDragGrab({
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
        applyScrollbarPointer(axis, clientCoord, grabOffsetPx);
      }
    },
    [applyScrollbarPointer, disabled]
  );

  useEffect((): void => {
    if (!disabled || activeDragRef.current === null) {
      return;
    }
    const drag: ActiveScrollbarDragState = activeDragRef.current;
    activeDragRef.current = null;
    const track: CustomScrollbarTrackNode | null =
      drag.axis === "v" ? vTrackRef.current : hTrackRef.current;
    const thumb: CustomScrollbarThumbNode | null =
      drag.axis === "v" ? vThumbRef.current : hThumbRef.current;
    releaseScrollbarDragCapture(track, thumb, drag.pointerId);
  }, [disabled]);

  const moveScrollbarDrag: (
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
      applyScrollbarPointer(axis, clientCoord, drag.grabOffsetPx);
    },
    [applyScrollbarPointer, disabled]
  );

  const endScrollbarDrag: (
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
      const track: CustomScrollbarTrackNode | null =
        axis === "v" ? vTrackRef.current : hTrackRef.current;
      const thumb: CustomScrollbarThumbNode | null =
        axis === "v" ? vThumbRef.current : hThumbRef.current;
      releaseScrollbarDragCapture(track, thumb, event.pointerId);
    },
    []
  );

  const handleVPointerDown: (
    event: React.PointerEvent<HTMLDivElement>
  ) => void = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      startScrollbarDrag("v", event);
    },
    [startScrollbarDrag]
  );
  const handleVPointerMove: (
    event: React.PointerEvent<HTMLDivElement>
  ) => void = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      moveScrollbarDrag("v", event);
    },
    [moveScrollbarDrag]
  );
  const handleVPointerEnd: (
    event: React.PointerEvent<HTMLDivElement>
  ) => void = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      endScrollbarDrag("v", event);
    },
    [endScrollbarDrag]
  );
  const handleHPointerDown: (
    event: React.PointerEvent<HTMLDivElement>
  ) => void = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      startScrollbarDrag("h", event);
    },
    [startScrollbarDrag]
  );
  const handleHPointerMove: (
    event: React.PointerEvent<HTMLDivElement>
  ) => void = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      moveScrollbarDrag("h", event);
    },
    [moveScrollbarDrag]
  );
  const handleHPointerEnd: (
    event: React.PointerEvent<HTMLDivElement>
  ) => void = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      endScrollbarDrag("h", event);
    },
    [endScrollbarDrag]
  );
  const handleTextareaChange: (
    event: React.ChangeEvent<HTMLTextAreaElement>
  ) => void = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>): void => {
      onChange(readEventTargetValue(event));
    },
    [onChange]
  );

  const [debouncedValidation, setDebouncedValidation]: [
    Readonly<{ readonly fileName: MiniAppConfigFileName; readonly value: string }>,
    React.Dispatch<
      React.SetStateAction<
        Readonly<{ readonly fileName: MiniAppConfigFileName; readonly value: string }>
      >
    >
  ] = useState<Readonly<{ readonly fileName: MiniAppConfigFileName; readonly value: string }>>(
    (): Readonly<{ readonly fileName: MiniAppConfigFileName; readonly value: string }> => ({
      fileName,
      value,
    })
  );
  useEffect((): (() => void) | undefined => {
    if (value.length <= MINI_APP_JSON_EDITOR_DEBOUNCE_THRESHOLD_CHARS) {
      return undefined;
    }
    const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      setDebouncedValidation({ fileName, value });
    }, MINI_APP_JSON_EDITOR_DEBOUNCE_MS);
    timer?.unref?.();
    return (): void => {
      clearTimeout(timer);
    };
  }, [fileName, value]);
  // 顶层透明 `<textarea>` 与底层 `<pre>` 必须逐字同步以保证光标与可见文本对齐；仅对大文件语法校验做防抖，切文件或小文件立即同步。
  const effectiveValidationValue: string =
    value.length <= MINI_APP_JSON_EDITOR_DEBOUNCE_THRESHOLD_CHARS ||
    debouncedValidation.fileName !== fileName
      ? value
      : debouncedValidation.value;

  const tokens: readonly Readonly<JsonHighlightToken>[] = useMemo(
    (): readonly Readonly<JsonHighlightToken>[] => tokenizeJsonForHighlight(value),
    [value]
  );

  const validation: Readonly<JsonSyntaxValidationResult> = useMemo(
    (): Readonly<JsonSyntaxValidationResult> => validateJsonSyntax(effectiveValidationValue),
    [effectiveValidationValue]
  );

  const lineCount: number = useMemo((): number => {
    let count: number = 1;
    let pos: number = value.indexOf("\n");
    while (pos !== -1) {
      count += 1;
      pos = value.indexOf("\n", pos + 1);
    }
    return count;
  }, [value]);

  const byteLength: number = useMemo(
    (): number => encodeUtf8Bytes(value).byteLength,
    [value]
  );

  const lineNumbers: readonly number[] = useMemo((): readonly number[] => {
    const nums: number[] = [];
    for (let line: number = 1; line <= lineCount; line += 1) {
      nums.push(line);
    }
    return nums;
  }, [lineCount]);

  const errorLine: number | null =
    !validation.ok && !validation.empty ? validation.line : null;

  const handleKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void =
    useCallback(
      (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
        if (event.key !== "Tab" || disabled) {
          return;
        }
        event.preventDefault();
        const doc: {
          readonly execCommand?: (commandId: string, showUI?: boolean, value?: string) => boolean;
        } | undefined = (
          globalThis as {
            readonly document?: {
              readonly execCommand?: (commandId: string, showUI?: boolean, value?: string) => boolean;
            };
          }
        ).document;
        // 优先走浏览器原生 insertText 以保留撤销栈，宿主不支持时回退受控切片写入。
        if (typeof doc?.execCommand === "function") {
          try {
            if (doc.execCommand("insertText", false, MINI_APP_JSON_INDENT_TEXT)) {
              syncScrollOffsets();
              return;
            }
          } catch (_error: unknown) {
            // 宿主拒绝 execCommand 时回退受控写入
          }
        }
        const target: EditableTextareaNode =
          event.currentTarget as unknown as EditableTextareaNode;
        const start: number =
        typeof target.selectionStart === "number"
          ? target.selectionStart
          : value.length;
        const end: number =
        typeof target.selectionEnd === "number" ? target.selectionEnd : start;
        const nextValue: string = `${value.slice(0, start)}${MINI_APP_JSON_INDENT_TEXT}${value.slice(end)}`;
        const nextCaret: number = start + MINI_APP_JSON_INDENT_TEXT.length;
        onChange(nextValue);
        const host: FrameMotionHost = getFrameMotionHost();
        const scheduleFrame: ((cb: (now: number) => void) => number) | undefined =
          host.requestAnimationFrame;
        if (typeof scheduleFrame === "function") {
          if (caretFrameRef.current !== null) {
            host.cancelAnimationFrame?.(caretFrameRef.current);
          }
          caretFrameRef.current = scheduleFrame((): void => {
            caretFrameRef.current = null;
            textareaRef.current?.setSelectionRange?.(nextCaret, nextCaret);
            syncScrollOffsets();
          });
        } else {
          target.setSelectionRange?.(nextCaret, nextCaret);
        }
      },
      [disabled, onChange, syncScrollOffsets, value]
    );

  const isBlankNewFile: boolean = !fileExists && value.trim().length === 0;

  return (
    <div
      className={`json-editor-shell json-editor-frame ${errorLine !== null ? "has-syntax-error" : ""}`}
    >
      <div className="json-editor-header">
        <div className="json-editor-meta">
          <span className="json-editor-filename">{fileName}</span>
          <span className="json-editor-stats">
            {t.configs.lineStatsText(lineCount, byteLength)}
          </span>
        </div>
        <div className="json-editor-status">
          {isBlankNewFile ? (
            <span className="badge warn">{t.configs.fileMissingBadge}</span>
          ) : validation.ok ? (
            <span className="badge ok">{t.configs.syntaxValidBadge}</span>
          ) : validation.empty ? (
            <span className="badge warn">{t.configs.dirtyBadge}</span>
          ) : (
            <span className="badge warn">
              {t.configs.syntaxErrorBadge(validation.line, validation.column)}
            </span>
          )}
        </div>
      </div>

      <div className="json-editor-stage">
        <div
          ref={setGutterNode}
          className="json-editor-gutter"
          aria-hidden="true"
        >
          {lineNumbers.map((lineNum: number): React.JSX.Element => {
            const isErr: boolean = errorLine === lineNum;
            return (
              <div
                key={lineNum}
                className={`json-gutter-line ${isErr ? "is-error" : ""}`}
              >
                {lineNum}
              </div>
            );
          })}
        </div>

        <div ref={setCanvasNode} className="json-editor-canvas">
          <pre
            ref={setPreNode}
            className="json-editor-highlight"
            aria-hidden="true"
          >
            <code className="json-editor-code">
              {tokens.map(
                (
                  token: Readonly<JsonHighlightToken>,
                  idx: number
                ): React.JSX.Element =>
                  token.kind === "whitespace" ? (
                    <Fragment key={idx}>{token.text}</Fragment>
                  ) : (
                    <span
                      key={idx}
                      className={`json-tok json-tok-${token.kind}`}
                    >
                      {token.text}
                    </span>
                  )
              )}
              {value.endsWith("\n") ? " " : null}
            </code>
          </pre>

          <textarea
            ref={setTextareaNode}
            className="json-editor-textarea"
            value={value}
            disabled={disabled}
            wrap="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            aria-label={t.configs.editorAriaLabel(fileName)}
            placeholder={t.configs.editorPlaceholder}
            onChange={handleTextareaChange}
            onScroll={syncScrollOffsets}
            onKeyDown={handleKeyDown}
          />
        </div>

        <div
          ref={setVLaneNode}
          className="json-editor-scroll-lane json-editor-scroll-lane-v"
          aria-hidden="true"
        >
          <div
            ref={setVTrackNode}
            className="json-editor-scrollbar json-editor-scrollbar-v"
            onPointerDown={handleVPointerDown}
            onPointerMove={handleVPointerMove}
            onPointerUp={handleVPointerEnd}
            onPointerCancel={handleVPointerEnd}
            onLostPointerCapture={handleVPointerEnd}
          >
            <div
              ref={setVThumbNode}
              className="json-editor-scrollbar-thumb json-editor-scrollbar-thumb-v"
            />
          </div>
        </div>

        <div
          ref={setHLaneNode}
          className="json-editor-scroll-lane json-editor-scroll-lane-h"
          aria-hidden="true"
        >
          <div
            ref={setHTrackNode}
            className="json-editor-scrollbar json-editor-scrollbar-h"
            onPointerDown={handleHPointerDown}
            onPointerMove={handleHPointerMove}
            onPointerUp={handleHPointerEnd}
            onPointerCancel={handleHPointerEnd}
            onLostPointerCapture={handleHPointerEnd}
          >
            <div
              ref={setHThumbNode}
              className="json-editor-scrollbar-thumb json-editor-scrollbar-thumb-h"
            />
          </div>
        </div>
      </div>
    </div>
  );
}

/** 按属性浅比较跳过重渲染的主题自适应 JSON 语法高亮代码编辑器组件。 */
export const JsonCodeEditor: React.MemoExoticComponent<
  typeof JsonCodeEditorView
> = memo(JsonCodeEditorView);
