/**
 * Mini App 前端组件真实挂载交互覆盖测试：
 * - `ChatTargetsQaPanel.tsx`（列表加载骨架、空态、编辑/删除回调、表单输入、重命名提示、提交/取消及退场屏蔽）；
 * - `PrefsBar.tsx`（语言球标菜单展开/点击遮罩退场关闭/语种切换与明暗主题切换）；
 * - `DebouncedSearchInput.tsx`（防抖提交、回车即提交、完整 IME 组合序列 `compositionstart -> input -> Enter -> compositionend` 与防失焦清空按钮）；
 * - `useModalEscapeKey.ts`（启用/禁用、非 Escape 忽略、`onEscape` 返回 `false`、已消费事件拦截与叠加弹窗优先级）；
 * - `useCustomScrollbarDrag.ts`（双轴轨道点击跳转、滑块直点拖拽、禁用自动释放与卸载清理）；
 * - `JsonCodeEditor` + `useJsonEditorDocument.ts`（受控输入、大文件防抖语法校验、`Tab` 缩进 `execCommand` 与受控切片回退、光标 `rAF` 恢复/取消与无 `rAF` 同步回退）。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, createElement, Fragment, useRef } from "react";
import type React from "react";
import {
  ChatTargetsQaEditorForm,
  ChatTargetsQaPanel,
} from "../../packages/mini-app-frontend/components/ChatTargetsQaPanel";
import { DebouncedSearchInput } from "../../packages/mini-app-frontend/components/DebouncedSearchInput";
import { JsonCodeEditor } from "../../packages/mini-app-frontend/components/JsonCodeEditor";
import { PrefsBar } from "../../packages/mini-app-frontend/components/PrefsBar";
import {
  CHAT_QA_ANSWER_MAX_CHARS,
  CHAT_QA_MAX_PER_CHAT,
  CHAT_QA_QUESTION_MAX_CHARS,
  DELETE_MESSAGE_CHAT_TARGET_MAX,
  MINI_APP_LANG_MENU_CLOSE_ANIMATION_MS,
  MINI_APP_SEARCH_DEBOUNCE_MS,
  TRANSLATE_CHAT_USER_LIMIT,
} from "../../packages/mini-app-frontend/consts/miniApp";
import {
  MINI_APP_JSON_EDITOR_DEBOUNCE_MS,
  MINI_APP_JSON_EDITOR_DEBOUNCE_THRESHOLD_CHARS,
} from "../../packages/mini-app-frontend/consts/miniAppConfig";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import type {
  CustomScrollbarAxis,
  CustomScrollbarThumbNode,
  CustomScrollbarTrackNode,
} from "../../packages/mini-app-frontend/libs/customScrollbar";
import { useCustomScrollbarDrag } from "../../packages/mini-app-frontend/libs/useCustomScrollbarDrag";
import { useModalEscapeKey } from "../../packages/mini-app-frontend/libs/useModalEscapeKey";
import {
  resetMiniAppStoreForTest,
  useMiniAppStore,
} from "../../packages/mini-app-frontend/store/app";
import type {
  ChatTargetsQaEditorFormSlice,
  ChatTargetsQaPanelSlice,
} from "../../packages/mini-app-frontend/types/chatTargets";
import type { MiniAppTranslations } from "../../packages/mini-app-frontend/types/miniAppI18n";
import {
  collectNodeText,
  findButtonByText,
  findElements,
  hasClass,
} from "../helpers/miniAppDom";
import type { MiniDomNode } from "../helpers/miniAppDom";
import {
  dispatchMiniDomEvent,
  findElementByLabelText,
  findElementsByRole,
  typeIntoMiniDomInput,
  withMountedMiniDom,
} from "./helpers/mountAndRouteFixtures";

const zh: Readonly<MiniAppTranslations> = getMiniAppTranslations("zh");

beforeEach((): void => {
  resetMiniAppStoreForTest();
  useMiniAppStore.getState().setLanguage("zh");
});

afterEach((): void => {
  jest.useRealTimers();
  resetMiniAppStoreForTest();
});

describe("Mini App 前端组件真实挂载交互覆盖", () => {
  test("ChatTargetsQaPanel 与 ChatTargetsQaEditorForm 真实挂载交互：加载态、空态、编辑/删除、输入、重命名提示、提交/取消及退场屏蔽", async () => {
    const edited: (readonly [string, string])[] = [];
    const removed: string[] = [];
    let scrolledToTop: number = 0;
    const questionInputs: string[] = [];
    const answerInputs: string[] = [];
    let submitted: number = 0;
    let closedEditor: number = 0;

    const sampleTargets = {
      chatId: -1001,
      qaItems: [{ q: "早上好", a: "杂鱼早安♡" }],
      qaMax: CHAT_QA_MAX_PER_CHAT,
      qaQuestionMaxChars: CHAT_QA_QUESTION_MAX_CHARS,
      qaAnswerMaxChars: CHAT_QA_ANSWER_MAX_CHARS,
      deleteMessageTargets: [],
      deleteMessageMax: DELETE_MESSAGE_CHAT_TARGET_MAX,
      translateTargets: [],
      translateMax: TRANSLATE_CHAT_USER_LIMIT,
      isTranslationEnabled: true,
    } as const;

    const makePanelState = (
      overrides: Partial<ChatTargetsQaPanelSlice> = {}
    ): ChatTargetsQaPanelSlice => ({
      chatTargets: sampleTargets,
      loadingTargets: false,
      mutatingTargets: false,
      fillQaPairForEdit: (q: string, a: string): void => {
        edited.push([q, a]);
      },
      removeQaPair: async (q: string): Promise<void> => {
        removed.push(q);
      },
      ...overrides,
    });

    const makeFormState = (
      overrides: Partial<ChatTargetsQaEditorFormSlice> = {}
    ): ChatTargetsQaEditorFormSlice => ({
      chatTargets: sampleTargets,
      mutatingTargets: false,
      qaEditorOpen: true,
      qaQuestionInput: "新触发词",
      qaAnswerInput: "新回答",
      qaEditSourceQuestion: "早上好",
      closeQaEditor: (): void => {
        closedEditor += 1;
      },
      setQaQuestionInput: (value: string): void => {
        questionInputs.push(value);
      },
      setQaAnswerInput: (value: string): void => {
        answerInputs.push(value);
      },
      submitQaPair: async (): Promise<void> => {
        submitted += 1;
      },
      ...overrides,
    });

    await withMountedMiniDom(async ({ container, root }): Promise<void> => {
      // 1. 列表加载态与空态。
      await act(async (): Promise<void> => {
        root.render(
          createElement(ChatTargetsQaPanel, {
            state: makePanelState({ loadingTargets: true }),
            t: zh,
          })
        );
      });
      expect(
        findElements(container, (el): boolean => hasClass(el, "chat-targets-skeleton-row"))
          .length
      ).toBeGreaterThan(0);

      await act(async (): Promise<void> => {
        root.render(
          createElement(ChatTargetsQaPanel, {
            state: makePanelState({
              chatTargets: { ...sampleTargets, qaItems: [] },
            }),
            t: zh,
          })
        );
      });
      expect(collectNodeText(container)).toContain(zh.chats.qaEmptyHint);

      // 2. 有条目列表：点击编辑与删除，以及 isClosing=true 时忽略点击。
      await act(async (): Promise<void> => {
        root.render(
          createElement(ChatTargetsQaPanel, {
            state: makePanelState(),
            t: zh,
            onScrollToTop: (): void => {
              scrolledToTop += 1;
            },
          })
        );
      });
      const editBtn: MiniDomNode | null = findButtonByText(container, zh.chats.qaEditButton);
      const deleteBtn: MiniDomNode | null = findButtonByText(container, zh.chats.qaDeleteButton);
      expect(editBtn).not.toBeNull();
      expect(deleteBtn).not.toBeNull();
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(editBtn!, "click");
        dispatchMiniDomEvent(deleteBtn!, "click");
      });
      expect(edited).toEqual([["早上好", "杂鱼早安♡"]]);
      expect(scrolledToTop).toBe(1);
      expect(removed).toEqual(["早上好"]);

      await act(async (): Promise<void> => {
        root.render(
          createElement(ChatTargetsQaPanel, {
            state: makePanelState(),
            isClosing: true,
            t: zh,
            onScrollToTop: (): void => {
              scrolledToTop += 1;
            },
          })
        );
      });
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(findButtonByText(container, zh.chats.qaEditButton)!, "click");
        dispatchMiniDomEvent(findButtonByText(container, zh.chats.qaDeleteButton)!, "click");
      });
      expect(edited).toHaveLength(1);
      expect(removed).toHaveLength(1);

      // 3. 编辑表单：重命名保留原条提示、问题/答案输入、提交/取消及 isClosing 屏蔽。
      await act(async (): Promise<void> => {
        root.render(
          createElement(ChatTargetsQaEditorForm, {
            state: makeFormState(),
            t: zh,
          })
        );
      });
      expect(
        findElements(container, (el): boolean => hasClass(el, "chat-targets-field-note"))
      ).toHaveLength(1);
      const [questionInput, answerInput]: MiniDomNode[] = findElementsByRole(
        container,
        "textbox"
      );
      expect(questionInput).toBeDefined();
      expect(answerInput).toBeDefined();
      await act(async (): Promise<void> => {
        typeIntoMiniDomInput(questionInput!, "午安");
        typeIntoMiniDomInput(answerInput!, "杂鱼午安");
        dispatchMiniDomEvent(findButtonByText(container, zh.chats.qaSaveButton)!, "click");
        dispatchMiniDomEvent(findButtonByText(container, zh.chats.qaCancelEditButton)!, "click");
      });
      expect(questionInputs).toEqual(["午安"]);
      expect(answerInputs).toEqual(["杂鱼午安"]);
      expect(submitted).toBe(1);
      expect(closedEditor).toBe(1);

      // isClosing=true 时表单输入、提交与取消全部静默忽略。
      await act(async (): Promise<void> => {
        root.render(
          createElement(ChatTargetsQaEditorForm, {
            state: makeFormState({ mutatingTargets: false }),
            isClosing: true,
            t: zh,
          })
        );
      });
      const [closingQ, closingA]: MiniDomNode[] = findElementsByRole(container, "textbox");
      await act(async (): Promise<void> => {
        typeIntoMiniDomInput(closingQ!, "被忽略问题");
        typeIntoMiniDomInput(closingA!, "被忽略答案");
        dispatchMiniDomEvent(findButtonByText(container, zh.chats.qaSaveButton)!, "click");
        dispatchMiniDomEvent(findButtonByText(container, zh.chats.qaCancelEditButton)!, "click");
      });
      expect(questionInputs).toHaveLength(1);
      expect(answerInputs).toHaveLength(1);
      expect(submitted).toBe(1);
      expect(closedEditor).toBe(1);
    });
  });

  test("PrefsBar 真实挂载交互：语言菜单展开、点击遮罩退场与屏蔽、切换语种及明暗主题切换", async () => {
    jest.useFakeTimers();
    await withMountedMiniDom(async ({ container, root }): Promise<void> => {
      await act(async (): Promise<void> => {
        root.render(createElement(PrefsBar));
      });

      const langTrigger: MiniDomNode | null = findElementByLabelText(
        container,
        zh.languageMenuAria
      );
      expect(langTrigger).not.toBeNull();
      expect(langTrigger!.getAttribute("aria-expanded")).toBe("false");

      // 打开语言下拉菜单，核对 3 项 menuitemradio 与选中态。
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(langTrigger!, "click");
      });
      expect(useMiniAppStore.getState().langMenuOpen).toBeTrue();
      const menuItems: MiniDomNode[] = findElementsByRole(container, "menuitemradio");
      expect(menuItems).toHaveLength(3);
      expect(
        menuItems.find((item): boolean => item.getAttribute("aria-checked") === "true")
      ).toBeDefined();

      // 点击遮罩进入退场关闭窗口，窗口内再次点击遮罩不抛错，到期后菜单卸载。
      const backdrop: MiniDomNode = findElements(
        container,
        (el): boolean => hasClass(el, "lang-menu-backdrop")
      )[0]!;
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(backdrop, "click");
      });
      expect(useMiniAppStore.getState().langMenuOpen).toBeFalse();
      expect(hasClass(backdrop, "closing")).toBeTrue();
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(backdrop, "click");
        jest.advanceTimersByTime(MINI_APP_LANG_MENU_CLOSE_ANIMATION_MS + 10);
      });
      expect(findElementsByRole(container, "menu")).toHaveLength(0);

      // 重新展开并选择日语，确认根 store 语言更新并收起菜单。
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(langTrigger!, "click");
      });
      const jaOption: MiniDomNode | undefined = findElementsByRole(
        container,
        "menuitemradio",
        getMiniAppTranslations("ja").languageLabel
      )[0];
      expect(jaOption).toBeDefined();
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(jaOption!, "click");
      });
      expect(useMiniAppStore.getState().language).toBe("ja");
      expect(useMiniAppStore.getState().langMenuOpen).toBeFalse();

      // 点击明暗主题按钮在 dark / light 间切换。
      const initialTheme = useMiniAppStore.getState().theme;
      const themeBtn: MiniDomNode = findElements(
        container,
        (el): boolean => hasClass(el, "theme-toggle-btn")
      )[0]!;
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(themeBtn, "click");
      });
      expect(useMiniAppStore.getState().theme).not.toBe(initialTheme);
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(themeBtn, "click");
      });
      expect(useMiniAppStore.getState().theme).toBe(initialTheme);
    });
  });

  test("DebouncedSearchInput 真实挂载交互：防抖提交、非组合态回车、完整 IME 组合序列与防失焦清空按钮", async () => {
    jest.useFakeTimers();
    const changes: string[] = [];
    const commits: string[] = [];
    let clears: number = 0;

    await withMountedMiniDom(async ({ container, root }): Promise<void> => {
      const renderSearch = async (val: string): Promise<void> => {
        await act(async (): Promise<void> => {
          root.render(
            createElement(DebouncedSearchInput, {
              value: val,
              placeholder: "搜索用户",
              clearAriaLabel: "清空搜索",
              maxLength: 64,
              onChange: (nextVal: string): void => {
                changes.push(nextVal);
              },
              onCommit: (trimmed: string): void => {
                commits.push(trimmed);
              },
              onClear: (): void => {
                clears += 1;
              },
            })
          );
        });
      };

      await renderSearch("");
      const inputEl: MiniDomNode = findElementsByRole(container, "textbox")[0]!;

      // 1. 普通输入与防抖提交。
      await act(async (): Promise<void> => {
        typeIntoMiniDomInput(inputEl, "  alice  ");
      });
      expect(changes).toEqual(["  alice  "]);
      await renderSearch("  alice  ");
      commits.length = 0;

      await act(async (): Promise<void> => {
        jest.advanceTimersByTime(MINI_APP_SEARCH_DEBOUNCE_MS - 1);
      });
      expect(commits).toEqual([]);
      await act(async (): Promise<void> => {
        jest.advanceTimersByTime(1);
      });
      expect(commits).toEqual(["alice"]);

      // 2. 非组合态按 Enter 立即提交并阻止默认行为。
      commits.length = 0;
      let enterEvent = dispatchMiniDomEvent(inputEl, "keydown", { key: "Enter" });
      expect(enterEvent.defaultPrevented).toBeTrue();
      expect(commits).toEqual(["alice"]);

      // 3. 完整 IME 组合序列：compositionstart 期间暂停防抖与回车提交，compositionend 后恢复同步与防抖提交。
      commits.length = 0;
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(inputEl, "compositionstart");
      });
      await renderSearch("ni");
      await act(async (): Promise<void> => {
        enterEvent = dispatchMiniDomEvent(inputEl, "keydown", { key: "Enter" });
        jest.advanceTimersByTime(MINI_APP_SEARCH_DEBOUNCE_MS * 2);
      });
      expect(enterEvent.defaultPrevented).toBeFalse();
      expect(commits).toEqual([]);

      await act(async (): Promise<void> => {
        inputEl.value = "你好";
        dispatchMiniDomEvent(inputEl, "compositionend");
      });
      expect(changes.at(-1)).toBe("你好");
      await renderSearch("你好");
      await act(async (): Promise<void> => {
        jest.advanceTimersByTime(MINI_APP_SEARCH_DEBOUNCE_MS);
      });
      expect(commits).toEqual(["你好"]);

      // 4. 清空按钮：mousedown 阻止默认失焦，click 复位组合态并触发 onClear。
      const clearBtn: MiniDomNode | null = findElementByLabelText(container, "清空搜索");
      expect(clearBtn).not.toBeNull();
      const mousedownEvent = dispatchMiniDomEvent(clearBtn!, "mousedown");
      expect(mousedownEvent.defaultPrevented).toBeTrue();
      await act(async (): Promise<void> => {
        dispatchMiniDomEvent(clearBtn!, "click");
      });
      expect(clears).toBe(1);
    });
  });

  test("useModalEscapeKey 真实挂载交互：启用/禁用、非 Escape 忽略、返回 false 不阻止默认、已消费拦截与叠加弹窗优先", async () => {
    const events: string[] = [];

    const ModalProbe = (props: {
      readonly bottomEnabled: boolean;
      readonly bottomConsume: boolean;
      readonly topEnabled: boolean;
      readonly topConsume: boolean;
    }): React.JSX.Element => {
      useModalEscapeKey(props.topEnabled, (): boolean => {
        events.push("top");
        return props.topConsume;
      });
      useModalEscapeKey(props.bottomEnabled, (): boolean => {
        events.push("bottom");
        return props.bottomConsume;
      });
      return createElement(Fragment, null, createElement("div", null, "modal-probe"));
    };

    await withMountedMiniDom(async ({ env, root }): Promise<void> => {
      const dispatchDocKey = (key: string, defaultPrevented: boolean = false) => {
        const ev = {
          key,
          defaultPrevented,
          preventDefault(): void {
            ev.defaultPrevented = true;
          },
        };
        env.document.dispatchListeners("keydown", ev);
        return ev;
      };

      await act(async (): Promise<void> => {
        root.render(
          createElement(ModalProbe, {
            bottomEnabled: false,
            bottomConsume: true,
            topEnabled: false,
            topConsume: true,
          })
        );
      });
      expect(dispatchDocKey("Escape").defaultPrevented).toBeFalse();
      expect(events).toEqual([]);

      // 顶层与底层同时启用：顶层消费 Escape 后调用 preventDefault，底层不再触发。
      await act(async (): Promise<void> => {
        root.render(
          createElement(ModalProbe, {
            bottomEnabled: true,
            bottomConsume: true,
            topEnabled: true,
            topConsume: true,
          })
        );
      });
      expect(dispatchDocKey("Enter").defaultPrevented).toBeFalse();
      expect(events).toEqual([]);

      expect(dispatchDocKey("Escape").defaultPrevented).toBeTrue();
      expect(events).toEqual(["top"]);

      // 顶层返回 false（例如阻塞提交中）时不调用 preventDefault，继续交由底层处理。
      events.length = 0;
      await act(async (): Promise<void> => {
        root.render(
          createElement(ModalProbe, {
            bottomEnabled: true,
            bottomConsume: false,
            topEnabled: true,
            topConsume: false,
          })
        );
      });
      expect(dispatchDocKey("Escape").defaultPrevented).toBeFalse();
      expect(events).toEqual(["top", "bottom"]);

      // 已提前 defaultPrevented=true 的 Escape 不触发任何回调。
      events.length = 0;
      dispatchDocKey("Escape", true);
      expect(events).toEqual([]);
    });
  });

  test("useCustomScrollbarDrag 覆盖纵横双轴点击跳转、滑块直点拖拽、禁用释放与卸载清理", async () => {
    const applied: (readonly [CustomScrollbarAxis, number, number])[] = [];
    const capturedIds: number[] = [];
    const releasedIds: number[] = [];
    const draggingTokens: Set<string> = new Set<string>();

    const makeTrack = (): CustomScrollbarTrackNode => ({
      hasPointerCapture: (id: number): boolean => capturedIds.includes(id),
      setPointerCapture: (id: number): void => {
        capturedIds.push(id);
      },
      releasePointerCapture: (id: number): void => {
        releasedIds.push(id);
      },
    });
    const makeThumb = (): CustomScrollbarThumbNode => ({
      getBoundingClientRect: (): { left: number; top: number; width: number; height: number } => ({
        left: 100,
        top: 50,
        width: 40,
        height: 40,
      }),
      classList: {
        add: (token: string): void => {
          draggingTokens.add(token);
        },
        remove: (token: string): void => {
          draggingTokens.delete(token);
        },
      },
    });

    let latestHandlers: ReturnType<typeof useCustomScrollbarDrag> | null = null;
    const DragProbe = (props: { readonly disabled: boolean }): React.JSX.Element => {
      const vTrackRef = useRef<CustomScrollbarTrackNode>(makeTrack());
      const vThumbRef = useRef<CustomScrollbarThumbNode>(makeThumb());
      const hTrackRef = useRef<CustomScrollbarTrackNode>(makeTrack());
      const hThumbRef = useRef<CustomScrollbarThumbNode>(makeThumb());
      latestHandlers = useCustomScrollbarDrag({
        disabled: props.disabled,
        resolveNodes: (axis: CustomScrollbarAxis) => ({
          track: axis === "v" ? vTrackRef.current : hTrackRef.current,
          thumb: axis === "v" ? vThumbRef.current : hThumbRef.current,
        }),
        onApplyPointer: (
          axis: CustomScrollbarAxis,
          clientCoord: number,
          grabOffsetPx: number
        ): void => {
          applied.push([axis, clientCoord, grabOffsetPx]);
        },
      });
      return createElement("div", null, "drag-probe");
    };

    const makePointerEv = (pointerId: number, clientX: number, clientY: number) =>
      ({
        pointerId,
        clientX,
        clientY,
        preventDefault: (): void => {},
        stopPropagation: (): void => {},
      }) as unknown as React.PointerEvent<HTMLDivElement>;

    await withMountedMiniDom(async ({ root }): Promise<void> => {
      await act(async (): Promise<void> => {
        root.render(createElement(DragProbe, { disabled: false }));
      });
      expect(latestHandlers).not.toBeNull();

      // 纵向点击空白轨道（clientY=10 < thumb top=50）立即跳转并开始拖拽。
      latestHandlers!.verticalHandlers.onPointerDown(makePointerEv(1, 0, 10));
      expect(applied).toEqual([["v", 10, 20]]);
      expect(draggingTokens.has("dragging")).toBeTrue();
      latestHandlers!.verticalHandlers.onPointerMove(makePointerEv(1, 0, 30));
      expect(applied.at(-1)).toEqual(["v", 30, 20]);
      latestHandlers!.verticalHandlers.onPointerUp(makePointerEv(1, 0, 30));
      expect(releasedIds).toContain(1);
      expect(draggingTokens.has("dragging")).toBeFalse();

      // 横向直接点中滑块（clientX=115 in [100, 140]）不立即跳位，移动时按 grabOffset=15 跟随；随后 disabled=true 自动释放。
      applied.length = 0;
      latestHandlers!.horizontalHandlers.onPointerDown(makePointerEv(2, 115, 0));
      expect(applied).toEqual([]);
      latestHandlers!.horizontalHandlers.onPointerMove(makePointerEv(2, 145, 0));
      expect(applied).toEqual([["h", 145, 15]]);

      await act(async (): Promise<void> => {
        root.render(createElement(DragProbe, { disabled: true }));
      });
      expect(releasedIds).toContain(2);
      expect(draggingTokens.has("dragging")).toBeFalse();

      // 禁用期间忽略指针按下与移动。
      applied.length = 0;
      latestHandlers!.verticalHandlers.onPointerDown(makePointerEv(3, 0, 10));
      latestHandlers!.verticalHandlers.onPointerMove(makePointerEv(3, 0, 20));
      expect(applied).toEqual([]);
    });
  });

  test("JsonCodeEditor 与 useJsonEditorDocument 覆盖输入变更、大文件防抖校验、Tab execCommand/受控回退及 rAF 光标恢复与取消", async () => {
    jest.useFakeTimers();
    const values: string[] = [];
    const rafGlobals = globalThis as {
      requestAnimationFrame?: (cb: (now: number) => void) => number;
      cancelAnimationFrame?: (id: number) => void;
    };
    const origRaf = rafGlobals.requestAnimationFrame;
    const origCancelRaf = rafGlobals.cancelAnimationFrame;

    try {
      await withMountedMiniDom(async ({ env, container, root }): Promise<void> => {
        const renderEditor = async (
          value: string,
          disabled: boolean = false
        ): Promise<void> => {
          await act(async (): Promise<void> => {
            root.render(
              createElement(JsonCodeEditor, {
                fileName: "ad_detect.json",
                value,
                fileExists: true,
                disabled,
                onChange: (nextValue: string): void => {
                  values.push(nextValue);
                },
                t: zh,
              })
            );
          });
        };

        await renderEditor('{\n"a": 1\n}');
        const textarea: MiniDomNode = findElements(
          container,
          (node: MiniDomNode): boolean => node.tagName === "TEXTAREA"
        )[0]!;
        const selectionCalls: readonly [number, number][] = [];
        Object.defineProperty(textarea, "selectionStart", {
          configurable: true,
          writable: true,
          value: 2,
        });
        Object.defineProperty(textarea, "selectionEnd", {
          configurable: true,
          writable: true,
          value: 2,
        });
        Object.defineProperty(textarea, "setSelectionRange", {
          configurable: true,
          value: (start: number, end: number): void => {
            (selectionCalls as [number, number][]).push([start, end]);
          },
        });

        // 1. 普通受控输入更新回调。
        await act(async (): Promise<void> => {
          typeIntoMiniDomInput(textarea, '{\n"b": 2\n}');
        });
        expect(values.at(-1)).toBe('{\n"b": 2\n}');
        await renderEditor('{\n"b": 2\n}');

        // 2. 非 Tab 键与 disabled=true 均直接忽略。
        const nonTabEv = dispatchMiniDomEvent(textarea, "keydown", { key: "a" });
        expect(nonTabEv.defaultPrevented).toBeFalse();

        await renderEditor('{\n"b": 2\n}', true);
        const disabledTabEv = dispatchMiniDomEvent(textarea, "keydown", {
          key: "Tab",
        });
        expect(disabledTabEv.defaultPrevented).toBeFalse();
        await renderEditor('{\n"b": 2\n}', false);

        // 3. document.execCommand("insertText") 成功时保留原生路径且不触发受控回退。
        let execCalls: number = 0;
        (
          env.document as unknown as {
            execCommand?: (cmd: string, showUi?: boolean, val?: string) => boolean;
          }
        ).execCommand = (cmd: string): boolean => {
          execCalls += 1;
          return cmd === "insertText";
        };
        values.length = 0;
        const execTabEv = dispatchMiniDomEvent(textarea, "keydown", { key: "Tab" });
        expect(execTabEv.defaultPrevented).toBeTrue();
        expect(execCalls).toBe(1);
        expect(values).toEqual([]);

        // 4. execCommand 抛错时回退受控切片写入，并走 requestAnimationFrame 恢复光标；连续两次 Tab 取消前一次帧回调。
        (
          env.document as unknown as {
            execCommand?: () => boolean;
          }
        ).execCommand = (): boolean => {
          throw new Error("execCommand unsupported");
        };
        const scheduledFrames: Map<number, () => void> = new Map<number, () => void>();
        const cancelledFrames: number[] = [];
        let nextFrameId: number = 1;
        rafGlobals.requestAnimationFrame = (cb: (now: number) => void): number => {
          const id: number = nextFrameId++;
          scheduledFrames.set(id, (): void => {
            cb(0);
          });
          return id;
        };
        rafGlobals.cancelAnimationFrame = (id: number): void => {
          cancelledFrames.push(id);
          scheduledFrames.delete(id);
        };

        await act(async (): Promise<void> => {
          dispatchMiniDomEvent(textarea, "keydown", { key: "Tab" });
          dispatchMiniDomEvent(textarea, "keydown", { key: "Tab" });
        });
        expect(values).toEqual(['{\n  "b": 2\n}', '{\n  "b": 2\n}']);
        expect(cancelledFrames).toEqual([1]);
        expect(scheduledFrames.has(2)).toBeTrue();
        scheduledFrames.get(2)?.();
        expect(selectionCalls.at(-1)).toEqual([4, 4]);

        // 5. 无 requestAnimationFrame 时同步调用 setSelectionRange。
        delete rafGlobals.requestAnimationFrame;
        await act(async (): Promise<void> => {
          dispatchMiniDomEvent(textarea, "keydown", { key: "Tab" });
        });
        expect(selectionCalls.length).toBeGreaterThanOrEqual(2);

        // 6. 大于防抖阈值的 JSON 文本延迟到期后更新语法错误诊断行。
        const largeInvalid: string = `{"pad":"${"x".repeat(
          MINI_APP_JSON_EDITOR_DEBOUNCE_THRESHOLD_CHARS + 32
        )}",`;
        await renderEditor(largeInvalid);
        await act(async (): Promise<void> => {
          jest.advanceTimersByTime(MINI_APP_JSON_EDITOR_DEBOUNCE_MS + 10);
        });
        expect(collectNodeText(container)).toContain("1");

        // 7. 卸载时若存在未执行的光标恢复帧回调，清理函数必须主动 cancelAnimationFrame。
        rafGlobals.requestAnimationFrame = (cb: (now: number) => void): number => {
          const id: number = nextFrameId++;
          scheduledFrames.set(id, (): void => {
            cb(0);
          });
          return id;
        };
        await act(async (): Promise<void> => {
          dispatchMiniDomEvent(textarea, "keydown", { key: "Tab" });
        });
        const pendingUnmountFrameId: number = nextFrameId - 1;
        await act(async (): Promise<void> => {
          root.unmount();
        });
        expect(cancelledFrames).toContain(pendingUnmountFrameId);
      });
    } finally {
      if (origRaf !== undefined) {
        rafGlobals.requestAnimationFrame = origRaf;
      } else {
        delete rafGlobals.requestAnimationFrame;
      }
      if (origCancelRaf !== undefined) {
        rafGlobals.cancelAnimationFrame = origCancelRaf;
      } else {
        delete rafGlobals.cancelAnimationFrame;
      }
    }
  });
});
