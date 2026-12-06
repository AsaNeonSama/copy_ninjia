import { memo, useEffect, useState } from "react";
import type React from "react";
import { MINI_APP_SEARCH_DEBOUNCE_MS } from "../consts/miniApp/ui";
import { readEventTargetValue } from "../libs/formatters";
import { CloseSvgIcon, SearchSvgIcon } from "../resource";

/** `DebouncedSearchInput` 防抖搜索输入框组件的属性参数。 */
export interface DebouncedSearchInputProps {
  /** 当前受控输入值。 */
  readonly value: string;
  /** 输入框占位提示文案。 */
  readonly placeholder: string;
  /** 清空按钮的无障碍 `aria-label` 文案。 */
  readonly clearAriaLabel: string;
  /** 可选的最大允许输入字符数。 */
  readonly maxLength?: number;
  /** 输入内容变化回调（含 IME 组合结束时的同步写入）。 */
  readonly onChange: (nextValue: string) => void;
  /** 防抖到期或非组合态按下回车时提交已裁剪搜索词的回调。 */
  readonly onCommit: (trimmedValue: string) => void;
  /** 点击清空按钮时重置搜索状态的回调。 */
  readonly onClear: () => void;
}

/**
 * 渲染支持 IME 组合态防抖、回车立即提交与防失焦清空按钮的搜索输入框。
 *
 * @param props 搜索框受控值、文案、可选长度上限与事件回调
 * @returns React 节点
 */
function DebouncedSearchInputView({
  value,
  placeholder,
  clearAriaLabel,
  maxLength,
  onChange,
  onCommit,
  onClear,
}: DebouncedSearchInputProps): React.JSX.Element {
  const [isComposing, setIsComposing]: [
    boolean,
    React.Dispatch<React.SetStateAction<boolean>>
  ] = useState<boolean>(false);

  useEffect((): (() => void) | undefined => {
    if (isComposing) {
      return undefined;
    }
    const trimmed: string = value.trim();
    const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      onCommit(trimmed);
    }, MINI_APP_SEARCH_DEBOUNCE_MS);
    return (): void => {
      clearTimeout(timer);
    };
  }, [isComposing, onCommit, value]);

  return (
    <div className="search-input-wrap">
      <SearchSvgIcon size={16} className="search-input-icon" />
      <input
        type="text"
        inputMode="text"
        lang=""
        maxLength={maxLength}
        className="search-input"
        value={value}
        onCompositionStart={(): void => {
          setIsComposing(true);
        }}
        onCompositionEnd={(
          event: React.CompositionEvent<HTMLInputElement>
        ): void => {
          setIsComposing(false);
          onChange(readEventTargetValue(event));
        }}
        onChange={(event: React.ChangeEvent<HTMLInputElement>): void => {
          onChange(readEventTargetValue(event));
        }}
        onKeyDown={(event: React.KeyboardEvent<HTMLInputElement>): void => {
          if (event.key === "Enter" && !isComposing) {
            event.preventDefault();
            onCommit(value.trim());
          }
        }}
        placeholder={placeholder}
      />
      {value.length > 0
        ? (
          <button
            type="button"
            className="search-clear-btn"
            aria-label={clearAriaLabel}
            onMouseDown={(
              event: React.MouseEvent<HTMLButtonElement>
            ): void => {
              event.preventDefault();
            }}
            onClick={(): void => {
              setIsComposing(false);
              onClear();
            }}
          >
            <CloseSvgIcon size={14} />
          </button>
        )
        : null}
    </div>
  );
}

/** 供名单与内容黑名单页共用的防抖搜索输入框组件（属性未变时跳过重渲染）。 */
export const DebouncedSearchInput: React.MemoExoticComponent<
  typeof DebouncedSearchInputView
> = memo(DebouncedSearchInputView);
