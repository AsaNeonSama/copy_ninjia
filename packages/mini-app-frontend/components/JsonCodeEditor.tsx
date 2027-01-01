import { Fragment, memo } from "react";
import type React from "react";
import type { JsonHighlightToken } from "../types/miniApp/ui";
import type { MiniAppConfigFileName } from "../types/miniAppConfigs";
import type { MiniAppTranslations } from "../types/miniAppI18n";
import { useJsonEditorDocument } from "./jsonCodeEditor/useJsonEditorDocument";
import type { UseJsonEditorDocumentResult } from "./jsonCodeEditor/useJsonEditorDocument";
import {
  computeJsonEditorScrollbarThumbMetrics,
  useJsonEditorScrollSync,
} from "./jsonCodeEditor/useJsonEditorScrollSync";
import type { UseJsonEditorScrollSyncResult } from "./jsonCodeEditor/useJsonEditorScrollSync";

export { computeJsonEditorScrollbarThumbMetrics };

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
  const {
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
  }: Readonly<UseJsonEditorScrollSyncResult> = useJsonEditorScrollSync({
    fileName,
    value,
    disabled,
  });

  const {
    tokens,
    validation,
    lineCount,
    byteLength,
    lineNumbers,
    errorLine,
    handleTextareaChange,
    handleKeyDown,
  }: Readonly<UseJsonEditorDocumentResult> = useJsonEditorDocument({
    fileName,
    value,
    disabled,
    textareaRef,
    onChange,
    onSyncScroll: syncScrollOffsets,
  });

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
            {...verticalScrollbarHandlers}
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
            {...horizontalScrollbarHandlers}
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
