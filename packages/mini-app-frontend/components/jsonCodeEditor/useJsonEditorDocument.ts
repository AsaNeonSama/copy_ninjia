import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import {
  MINI_APP_JSON_EDITOR_DEBOUNCE_MS,
  MINI_APP_JSON_EDITOR_DEBOUNCE_THRESHOLD_CHARS,
  MINI_APP_JSON_INDENT_TEXT,
} from "../../consts/miniAppConfig";
import { encodeUtf8Bytes } from "../../libs/crypto";
import { readEventTargetValue } from "../../libs/formatters";
import {
  tokenizeJsonForHighlight,
  validateJsonSyntax,
} from "../../libs/jsonHighlight";
import type {
  JsonHighlightToken,
  JsonSyntaxValidationResult,
} from "../../types/miniApp/ui";
import type { MiniAppConfigFileName } from "../../types/miniAppConfigs";
import { getFrameMotionHost } from "../animations/frameMotion";
import type { FrameMotionHost } from "../animations/frameMotion";
import type { EditableTextareaNode } from "./useJsonEditorScrollSync";

/** `useJsonEditorDocument` 词法着色、防抖语法校验与键盘缩进 Hook 的入参。 */
export interface UseJsonEditorDocumentOptions {
  /** 当前编辑的目标配置文件名。 */
  readonly fileName: MiniAppConfigFileName;
  /** 当前编辑器草稿文本。 */
  readonly value: string;
  /** 是否处于忙碌禁用态。 */
  readonly disabled: boolean;
  /** `<textarea>` 节点引用（用于 Tab 缩进后恢复光标选区）。 */
  readonly textareaRef: React.RefObject<EditableTextareaNode | null>;
  /** 文本变更回调。 */
  readonly onChange: (nextValue: string) => void;
  /** 滚动偏移同步回调。 */
  readonly onSyncScroll: () => void;
}

/** `useJsonEditorDocument` 返回的词法切片、统计指标与事件处理器。 */
export interface UseJsonEditorDocumentResult {
  readonly tokens: readonly Readonly<JsonHighlightToken>[];
  readonly validation: Readonly<JsonSyntaxValidationResult>;
  readonly lineCount: number;
  readonly byteLength: number;
  readonly lineNumbers: readonly number[];
  readonly errorLine: number | null;
  readonly handleTextareaChange: (
    event: React.ChangeEvent<HTMLTextAreaElement>
  ) => void;
  readonly handleKeyDown: (
    event: React.KeyboardEvent<HTMLTextAreaElement>
  ) => void;
}

/**
 * 派生 JSON 编辑器的词法高亮切片、大文件防抖语法校验、行号与 UTF-8 字节计数，并处理 `Tab` 缩进插入与光标帧恢复。
 *
 * @param options 当前文件、文本、禁用态、节点引用与变更回调
 * @returns 高亮词法、校验状态、统计数据与键盘/输入事件回调
 */
export function useJsonEditorDocument({
  fileName,
  value,
  disabled,
  textareaRef,
  onChange,
  onSyncScroll,
}: Readonly<UseJsonEditorDocumentOptions>): Readonly<UseJsonEditorDocumentResult> {
  const caretFrameRef: React.RefObject<number | null> =
    useRef<number | null>(null);

  useEffect((): (() => void) => {
    return (): void => {
      if (caretFrameRef.current !== null) {
        getFrameMotionHost().cancelAnimationFrame?.(caretFrameRef.current);
        caretFrameRef.current = null;
      }
    };
  }, []);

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
    (): Readonly<JsonSyntaxValidationResult> =>
      validateJsonSyntax(effectiveValidationValue),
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

  const handleTextareaChange: (
    event: React.ChangeEvent<HTMLTextAreaElement>
  ) => void = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>): void => {
      onChange(readEventTargetValue(event));
    },
    [onChange]
  );

  const handleKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void =
    useCallback(
      (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
        if (event.key !== "Tab" || disabled) {
          return;
        }
        event.preventDefault();
        const doc: {
          readonly execCommand?: (
            commandId: string,
            showUI?: boolean,
            value?: string
          ) => boolean;
        } | undefined = (
          globalThis as {
            readonly document?: {
              readonly execCommand?: (
                commandId: string,
                showUI?: boolean,
                value?: string
              ) => boolean;
            };
          }
        ).document;
        // 优先走浏览器原生 insertText 以保留撤销栈，宿主不支持时回退受控切片写入。
        if (typeof doc?.execCommand === "function") {
          try {
            if (doc.execCommand("insertText", false, MINI_APP_JSON_INDENT_TEXT)) {
              onSyncScroll();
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
            onSyncScroll();
          });
        } else {
          target.setSelectionRange?.(nextCaret, nextCaret);
        }
      },
      [disabled, onChange, onSyncScroll, textareaRef, value]
    );

  return {
    tokens,
    validation,
    lineCount,
    byteLength,
    lineNumbers,
    errorLine,
    handleTextareaChange,
    handleKeyDown,
  };
}
