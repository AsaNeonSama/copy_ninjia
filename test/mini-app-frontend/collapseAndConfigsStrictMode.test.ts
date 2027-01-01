/**
 * Mini App 前端 `StrictMode` 真实挂载回归测试：
 * - `CollapseGrid`、`TriggerCollapseGrid` 与 `useFlipCollapseLayoutEffect` 派生关闭态在 `StrictMode`、中断切换、快速反向展开、上下文重置与独立触发器下的 `.flip-closing` 出现、移除与终态布局；
 * - `ConfigsPage` 底部动作按钮显隐骨架过渡在 `StrictMode` 下的窗内反向打断与保存抑制。
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, createElement, StrictMode } from "react";
import type React from "react";
import {
  CollapseGrid,
  TriggerCollapseGrid,
} from "../../packages/mini-app-frontend/components/animations/CollapseGrid";
import type { FlipClassList } from "../../packages/mini-app-frontend/components/animations/flipCollapse";
import {
  MINI_APP_FLIP_COLLAPSE_DURATION_MS,
  MINI_APP_MIN_LOADING_MS,
} from "../../packages/mini-app-frontend/consts/miniApp";
import {
  MINI_APP_DYNAMIC_CONFIG_FILES,
  MINI_APP_STATIC_CONFIG_FILES,
} from "../../packages/mini-app-frontend/consts/miniAppConfig";
import { getMiniAppTranslations } from "../../packages/mini-app-frontend/i18n";
import { ConfigsPage } from "../../packages/mini-app-frontend/pages/ConfigsPage";
import { createConfigsStore } from "../../packages/mini-app-frontend/store/configs";
import type { MiniAppConfigsStore } from "../../packages/mini-app-frontend/store/configs";
import type { MiniAppConfigFileItem } from "../../packages/mini-app-frontend/types/miniApp";
import type { MiniAppTranslations } from "../../packages/mini-app-frontend/types/miniAppI18n";
import {
  collectNodeText,
  findButtonByText,
  findElements,
  hasClass,
} from "../helpers/miniAppDom";
import type { MiniDomNode } from "../helpers/miniAppDom";
import { jsonRes } from "./helpers/encryptedFetchMock";
import { flushActFakeTimersUntil } from "./helpers/fakeTimerFlush";
import {
  createEncryptedRouteFixture,
  withMountedMiniDom,
} from "./helpers/mountAndRouteFixtures";
import type { EncryptedRouteFixture } from "./helpers/mountAndRouteFixtures";

const TEST_FRAME_MS: number = 16;
const zh: Readonly<MiniAppTranslations> = getMiniAppTranslations("zh");
const routeFixture: EncryptedRouteFixture = createEncryptedRouteFixture();

interface FakeAnimationFrames {
  readonly flush: (now: number) => void;
  readonly advanceTo: (now: number) => void;
  readonly pending: () => number;
  readonly restore: () => void;
}

function installFakeAnimationFrames(): FakeAnimationFrames {
  const host = globalThis as {
    requestAnimationFrame?: unknown;
    cancelAnimationFrame?: unknown;
  };
  const prevRequest: unknown = host.requestAnimationFrame;
  const prevCancel: unknown = host.cancelAnimationFrame;
  let queue: Map<number, (now: number) => void> = new Map<
    number,
    (now: number) => void
  >();
  let nextHandle: number = 1;
  let lastNow: number = 0;
  const flush = (now: number): void => {
    lastNow = now;
    const current: Map<number, (now: number) => void> = queue;
    queue = new Map<number, (now: number) => void>();
    for (const callback of current.values()) callback(now);
  };
  host.requestAnimationFrame = (callback: (now: number) => void): number => {
    const handle: number = nextHandle;
    nextHandle += 1;
    queue.set(handle, callback);
    return handle;
  };
  host.cancelAnimationFrame = (handle: number): void => {
    queue.delete(handle);
  };
  return {
    flush,
    advanceTo: (now: number): void => {
      for (
        let frameTime: number = lastNow + TEST_FRAME_MS;
        frameTime < now;
        frameTime += TEST_FRAME_MS
      ) {
        flush(frameTime);
      }
      flush(now);
    },
    pending: (): number => queue.size,
    restore: (): void => {
      host.requestAnimationFrame = prevRequest;
      host.cancelAnimationFrame = prevCancel;
    },
  };
}

function readPx(text: string | undefined): number {
  const match: RegExpExecArray | null = /(-?\d+(?:\.\d+)?)px/u.exec(text ?? "");
  return match?.[1] === undefined ? 0 : Number(match[1]);
}

function countClassNodes(container: MiniDomNode, className: string): number {
  return findElements(container, (node): boolean => hasClass(node, className))
    .length;
}

function findSaveButton(container: MiniDomNode): MiniDomNode | null {
  return (
    findElements(
      container,
      (node): boolean =>
        node.tagName === "BUTTON" &&
        hasClass(node, "configs-save-btn") &&
        collectNodeText(node).includes(zh.configs.saveButton)
    )[0] ?? null
  );
}

beforeEach((): void => {
  routeFixture.install();
});

afterEach((): void => {
  jest.useRealTimers();
  routeFixture.restore();
});

function installFlipDomInstrumentation(env: {
  readonly document: { createElement: (tag: string) => MiniDomNode };
}): void {
  const origCreateElement = env.document.createElement.bind(env.document);
  env.document.createElement = (tag: string): MiniDomNode => {
    const node: MiniDomNode = origCreateElement(tag);
    const datasetStore: Record<string, string> = {};
    const datasetProxy: Record<string, string> = new Proxy(datasetStore, {
      get: (
        target: Record<string, string>,
        prop: string | symbol
      ): string | undefined => {
        if (typeof prop !== "string") return undefined;
        if (Object.hasOwn(target, prop)) return target[prop];
        const kebab: string = prop.replace(
          /[A-Z]/gu,
          (ch: string): string => `-${ch.toLowerCase()}`
        );
        return node.getAttribute(`data-${kebab}`) ?? undefined;
      },
      set: (
        target: Record<string, string>,
        prop: string | symbol,
        value: string
      ): boolean => {
        if (typeof prop === "string") {
          target[prop] = String(value);
        }
        return true;
      },
      deleteProperty: (
        target: Record<string, string>,
        prop: string | symbol
      ): boolean => {
        if (typeof prop === "string") {
          delete target[prop];
        }
        return true;
      },
    });
    const readTokens = (): string[] =>
      (node.getAttribute("class") ?? "")
        .split(/\s+/u)
        .filter((token: string): boolean => token.length > 0);
    const writeTokens = (tokens: readonly string[]): void => {
      node.setAttribute("class", tokens.join(" "));
    };
    const classList: FlipClassList = {
      add: (...items: string[]): void => {
        const next: Set<string> = new Set<string>(readTokens());
        for (const item of items) next.add(item);
        writeTokens([...next]);
      },
      remove: (...items: string[]): void => {
        const next: Set<string> = new Set<string>(readTokens());
        for (const item of items) next.delete(item);
        writeTokens([...next]);
      },
      contains: (token: string): boolean => readTokens().includes(token),
    };
    Object.defineProperties(node, {
      classList: { configurable: true, value: classList },
      dataset: { configurable: true, value: datasetProxy },
      firstElementChild: {
        configurable: true,
        get: (): MiniDomNode | null =>
          node.childNodes.find(
            (child: MiniDomNode): boolean => child.nodeType === 1
          ) ?? null,
      },
      getBoundingClientRect: {
        configurable: true,
        value: (): { readonly top: number; readonly height: number } => {
          const inlineHeight: string = node.style.height ?? "";
          if (inlineHeight.endsWith("px")) {
            return { top: 40, height: Number.parseFloat(inlineHeight) };
          }
          if (node.getAttribute("data-flip-trigger") === "1") {
            const visible: boolean =
              !classList.contains("collapsed") ||
              classList.contains("flip-closing");
            return { top: 40, height: visible ? 46 : 0 };
          }
          if (classList.contains("chat-targets-qa-collapse-grid")) {
            const visible: boolean =
              classList.contains("expanded") ||
              classList.contains("flip-closing");
            return { top: 40, height: visible ? 180 : 0 };
          }
          if (classList.contains("chat-targets-qa-collapse-inner")) {
            return { top: 40, height: 180 };
          }
          return { top: 40, height: 0 };
        },
      },
    });
    return node;
  };
}

describe("StrictMode 派生状态与折叠动画 / 配置骨架真实挂载回归", () => {
  test("StrictMode 真实挂载 CollapseGrid 与 TriggerCollapseGrid：中断切换、快速反向展开与重置键切换下的 .flip-closing 出现、清除及终态布局", async () => {
    const frames: FakeAnimationFrames = installFakeAnimationFrames();
    try {
      await withMountedMiniDom(async ({ env, container, root }): Promise<void> => {
        installFlipDomInstrumentation(env);

        const PairedFixture = (props: {
          readonly open: boolean;
          readonly resetKey: string;
          readonly tick: number;
        }): React.JSX.Element =>
          createElement(
            StrictMode,
            null,
            createElement(
              "div",
              {
                className: "chat-targets-qa-editor-shell",
                "data-tick": String(props.tick),
              },
              createElement(TriggerCollapseGrid, {
                collapsed: props.open,
                resetKey: props.resetKey,
                gridClassName: "chat-targets-qa-trigger-collapse",
                innerClassName: "chat-targets-qa-collapse-inner",
                children: createElement("button", { type: "button" }, "打开"),
              }),
              createElement(CollapseGrid, {
                expanded: props.open,
                resetKey: props.resetKey,
                gridClassName: "chat-targets-qa-collapse-grid",
                innerClassName: "chat-targets-qa-collapse-inner",
                fadeInner: true,
                children: createElement("div", null, "表单内容"),
              })
            )
          );

        // 1. 初始挂载（收起态）：两侧均不挂 .flip-closing，无排队帧。
        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: false,
              resetKey: "qa",
              tick: 0,
            })
          );
        });
        const triggerNode: MiniDomNode = findElements(
          container,
          (el: MiniDomNode): boolean =>
            el.getAttribute("data-flip-trigger") === "1"
        )[0]!;
        const gridNode: MiniDomNode = findElements(
          container,
          (el: MiniDomNode): boolean =>
            hasClass(el, "chat-targets-qa-collapse-grid")
        )[0]!;
        const innerNode: MiniDomNode = findElements(
          gridNode,
          (el: MiniDomNode): boolean =>
            hasClass(el, "chat-targets-qa-collapse-inner")
        )[0]!;
        expect(hasClass(triggerNode, "collapsed")).toBeFalse();
        expect(hasClass(triggerNode, "flip-closing")).toBeFalse();
        expect(hasClass(gridNode, "expanded")).toBeFalse();
        expect(hasClass(gridNode, "flip-closing")).toBeFalse();
        expect(frames.pending()).toBe(0);

        // 2. 展开表单（open: false -> true）：触发器在提交首帧即带 .flip-closing，飞行中父级无关重渲染保持 .flip-closing，完成后清除。
        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: true,
              resetKey: "qa",
              tick: 0,
            })
          );
        });
        expect(hasClass(triggerNode, "collapsed")).toBeTrue();
        expect(hasClass(triggerNode, "flip-closing")).toBeTrue();
        expect(hasClass(gridNode, "expanded")).toBeTrue();
        expect(hasClass(gridNode, "flip-closing")).toBeFalse();
        expect(gridNode.style.marginTop).toBe("-46px");
        expect(gridNode.style.height).toBe("46px");
        expect(frames.pending()).toBe(1);

        act((): void => {
          frames.flush(1_000);
          frames.advanceTo(1_000 + MINI_APP_FLIP_COLLAPSE_DURATION_MS / 2);
        });
        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: true,
              resetKey: "qa",
              tick: 1,
            })
          );
        });
        expect(hasClass(triggerNode, "flip-closing")).toBeTrue();

        await act(async (): Promise<void> => {
          frames.advanceTo(1_000 + MINI_APP_FLIP_COLLAPSE_DURATION_MS);
        });
        expect(hasClass(triggerNode, "flip-closing")).toBeFalse();
        expect(hasClass(gridNode, "expanded")).toBeTrue();
        expect(hasClass(gridNode, "flip-closing")).toBeFalse();
        expect(gridNode.style.height).toBe("");
        expect(gridNode.style.marginTop).toBe("");
        expect(innerNode.style.transform).toBe("");
        expect(innerNode.style.opacity).toBe("");

        // 3. 收起表单（open: true -> false）中途无关重渲染保持 .flip-closing，随后半途快速反向展开续接进度并清除 .flip-closing。
        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: false,
              resetKey: "qa",
              tick: 1,
            })
          );
        });
        expect(hasClass(gridNode, "expanded")).toBeFalse();
        expect(hasClass(gridNode, "flip-closing")).toBeTrue();
        expect(hasClass(triggerNode, "flip-closing")).toBeFalse();
        expect(gridNode.style.height).toBe("180px");

        act((): void => {
          frames.flush(2_000);
          frames.advanceTo(2_000 + MINI_APP_FLIP_COLLAPSE_DURATION_MS / 2);
        });
        const midCloseHeightPx: number = readPx(gridNode.style.height);
        expect(midCloseHeightPx).toBeGreaterThan(46);
        expect(midCloseHeightPx).toBeLessThan(180);

        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: false,
              resetKey: "qa",
              tick: 2,
            })
          );
        });
        expect(hasClass(gridNode, "flip-closing")).toBeTrue();

        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: true,
              resetKey: "qa",
              tick: 2,
            })
          );
        });
        expect(hasClass(gridNode, "expanded")).toBeTrue();
        expect(hasClass(gridNode, "flip-closing")).toBeFalse();
        expect(hasClass(triggerNode, "collapsed")).toBeTrue();
        expect(hasClass(triggerNode, "flip-closing")).toBeTrue();
        expect(readPx(gridNode.style.height)).toBeCloseTo(midCloseHeightPx, 1);

        await act(async (): Promise<void> => {
          frames.flush(3_000);
          frames.advanceTo(3_000 + MINI_APP_FLIP_COLLAPSE_DURATION_MS);
        });
        expect(hasClass(triggerNode, "flip-closing")).toBeFalse();
        expect(hasClass(gridNode, "expanded")).toBeTrue();
        expect(gridNode.style.height).toBe("");
        expect(gridNode.style.marginTop).toBe("");
        expect(innerNode.style.transform).toBe("");

        // 4. 完整收起后终态：.flip-closing 移除且所有行内布局样式清空。
        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: false,
              resetKey: "qa",
              tick: 2,
            })
          );
        });
        expect(hasClass(gridNode, "flip-closing")).toBeTrue();
        await act(async (): Promise<void> => {
          frames.flush(4_000);
          frames.advanceTo(4_000 + MINI_APP_FLIP_COLLAPSE_DURATION_MS);
        });
        expect(hasClass(gridNode, "flip-closing")).toBeFalse();
        expect(hasClass(gridNode, "expanded")).toBeFalse();
        expect(gridNode.style.height).toBe("");
        expect(innerNode.style.transform).toBe("");
        expect(innerNode.style.pointerEvents).toBe("");

        // 5. 展开中途打断再收起，并在收起中途切换 resetKey：立即移除 .flip-closing 且清空排队帧。
        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: true,
              resetKey: "qa",
              tick: 3,
            })
          );
        });
        act((): void => {
          frames.flush(5_000);
          frames.advanceTo(5_000 + 32);
        });
        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: false,
              resetKey: "qa",
              tick: 3,
            })
          );
        });
        expect(hasClass(gridNode, "flip-closing")).toBeTrue();
        await act(async (): Promise<void> => {
          root.render(
            createElement(PairedFixture, {
              open: false,
              resetKey: "translate",
              tick: 3,
            })
          );
        });
        expect(hasClass(gridNode, "flip-closing")).toBeFalse();
        expect(hasClass(triggerNode, "flip-closing")).toBeFalse();
        expect(gridNode.style.height).toBe("");
        expect(frames.pending()).toBe(0);

        // 6. 独立挂载 TriggerCollapseGrid（无配对 CollapseGrid）收起后 passive effect 自动清除 .flip-closing。
        const StandaloneTrigger = (props: {
          readonly collapsed: boolean;
        }): React.JSX.Element =>
          createElement(
            StrictMode,
            null,
            createElement(TriggerCollapseGrid, {
              collapsed: props.collapsed,
              gridClassName: "standalone-trigger",
              innerClassName: "standalone-inner",
              children: createElement("button", { type: "button" }, "独立触发器"),
            })
          );
        await act(async (): Promise<void> => {
          root.render(createElement(StandaloneTrigger, { collapsed: false }));
        });
        await act(async (): Promise<void> => {
          root.render(createElement(StandaloneTrigger, { collapsed: true }));
        });
        const standaloneEl: MiniDomNode = findElements(
          container,
          (el: MiniDomNode): boolean => hasClass(el, "standalone-trigger")
        )[0]!;
        expect(hasClass(standaloneEl, "collapsed")).toBeTrue();
        expect(hasClass(standaloneEl, "flip-closing")).toBeFalse();
      });
    } finally {
      frames.restore();
    }
  });

  test("StrictMode 下 CollapseGrid 的 animateOnInitialExpand 首次展开完整播放，完成后依赖变化不重播且中途收起可续接", async () => {
    const frames: FakeAnimationFrames = installFakeAnimationFrames();
    try {
      await withMountedMiniDom(async ({ env, container, root }): Promise<void> => {
        installFlipDomInstrumentation(env);

        const InitialExpandFixture = (props: {
          readonly expanded: boolean;
          readonly animateOnInitialExpand: boolean;
          readonly fadeInner: boolean;
          readonly mountKey: string;
        }): React.JSX.Element =>
          createElement(
            StrictMode,
            null,
            createElement(CollapseGrid, {
              key: props.mountKey,
              expanded: props.expanded,
              animateOnInitialExpand: props.animateOnInitialExpand,
              fadeInner: props.fadeInner,
              gridClassName: "chat-targets-qa-collapse-grid",
              innerClassName: "chat-targets-qa-collapse-inner",
              children: createElement("div", null, "首次展开抽屉"),
            })
          );

        // 1. StrictMode 双重挂载后仍从 0px 启动首次展开过渡并推进至终态，完成后更改依赖不重播。
        await act(async (): Promise<void> => {
          root.render(
            createElement(InitialExpandFixture, {
              expanded: true,
              animateOnInitialExpand: true,
              fadeInner: false,
              mountKey: "initial-complete",
            })
          );
        });
        const gridNode: MiniDomNode = findElements(
          container,
          (el: MiniDomNode): boolean =>
            hasClass(el, "chat-targets-qa-collapse-grid")
        )[0]!;
        const innerNode: MiniDomNode = findElements(
          gridNode,
          (el: MiniDomNode): boolean =>
            hasClass(el, "chat-targets-qa-collapse-inner")
        )[0]!;
        const innerDataset: Record<string, string | undefined> = (
          innerNode as unknown as { readonly dataset: Record<string, string | undefined> }
        ).dataset;

        expect(hasClass(gridNode, "expanded")).toBeTrue();
        expect(gridNode.style.height).toBe("0px");
        expect(innerNode.style.transform).toBe("translate3d(0, -180px, 0)");
        expect(innerDataset.flipInFlight).toBe("1");
        expect(innerDataset.flipInterruptedProgress).toBeUndefined();
        expect(frames.pending()).toBe(1);

        act((): void => {
          frames.flush(1_000);
          frames.advanceTo(1_000 + MINI_APP_FLIP_COLLAPSE_DURATION_MS / 2);
        });
        const midExpandPx: number = readPx(gridNode.style.height);
        expect(midExpandPx).toBeGreaterThan(0);
        expect(midExpandPx).toBeLessThan(180);

        await act(async (): Promise<void> => {
          frames.advanceTo(1_000 + MINI_APP_FLIP_COLLAPSE_DURATION_MS);
        });
        expect(gridNode.style.height).toBe("");
        expect(innerNode.style.transform).toBe("");
        expect(innerDataset.flipInFlight).toBeUndefined();
        expect(frames.pending()).toBe(0);

        // 完成后仅改变 fadeInner 依赖，不再重复播放首次展开动画。
        await act(async (): Promise<void> => {
          root.render(
            createElement(InitialExpandFixture, {
              expanded: true,
              animateOnInitialExpand: true,
              fadeInner: true,
              mountKey: "initial-complete",
            })
          );
        });
        expect(gridNode.style.height).toBe("");
        expect(frames.pending()).toBe(0);

        // 2. StrictMode 首次展开中途切换为收起态：按当前进度平滑回缩，完成后移除 .flip-closing。
        await act(async (): Promise<void> => {
          root.render(
            createElement(InitialExpandFixture, {
              expanded: true,
              animateOnInitialExpand: true,
              fadeInner: false,
              mountKey: "initial-interrupt",
            })
          );
        });
        const interruptGrid: MiniDomNode = findElements(
          container,
          (el: MiniDomNode): boolean =>
            hasClass(el, "chat-targets-qa-collapse-grid")
        )[0]!;
        expect(interruptGrid.style.height).toBe("0px");
        act((): void => {
          frames.flush(2_000);
          frames.advanceTo(2_000 + MINI_APP_FLIP_COLLAPSE_DURATION_MS / 2);
        });
        const interruptedHeightPx: number = readPx(interruptGrid.style.height);
        expect(interruptedHeightPx).toBeGreaterThan(0);
        expect(interruptedHeightPx).toBeLessThan(180);

        await act(async (): Promise<void> => {
          root.render(
            createElement(InitialExpandFixture, {
              expanded: false,
              animateOnInitialExpand: true,
              fadeInner: false,
              mountKey: "initial-interrupt",
            })
          );
        });
        expect(hasClass(interruptGrid, "flip-closing")).toBeTrue();
        expect(readPx(interruptGrid.style.height)).toBeCloseTo(
          interruptedHeightPx,
          1
        );
        await act(async (): Promise<void> => {
          frames.flush(3_000);
          frames.advanceTo(3_000 + MINI_APP_FLIP_COLLAPSE_DURATION_MS);
        });
        expect(hasClass(interruptGrid, "flip-closing")).toBeFalse();
        expect(interruptGrid.style.height).toBe("");
        expect(frames.pending()).toBe(0);

        // 3. animateOnInitialExpand=false 时，StrictMode 初始展开直接落终态不排队帧。
        await act(async (): Promise<void> => {
          root.render(
            createElement(InitialExpandFixture, {
              expanded: true,
              animateOnInitialExpand: false,
              fadeInner: false,
              mountKey: "initial-disabled",
            })
          );
        });
        const staticGrid: MiniDomNode = findElements(
          container,
          (el: MiniDomNode): boolean =>
            hasClass(el, "chat-targets-qa-collapse-grid")
        )[0]!;
        expect(staticGrid.style.height).toBeUndefined();
        expect(frames.pending()).toBe(0);
      });
    } finally {
      frames.restore();
    }
  });

  test("StrictMode 下 ConfigsPage 底部动作按钮显隐骨架过渡支持窗内反向打断与保存抑制", async () => {
    routeFixture.route("GET /api/configs", (): Response =>
      jsonRes({
        ok: true,
        dynamicFiles: MINI_APP_DYNAMIC_CONFIG_FILES.map(
          (fileName): Readonly<MiniAppConfigFileItem> => ({
            scope: "dynamic",
            fileName,
            exists: true,
          })
        ),
        staticFiles: MINI_APP_STATIC_CONFIG_FILES.map(
          (fileName): Readonly<MiniAppConfigFileItem> => ({
            scope: "static",
            fileName,
            exists: true,
          })
        ),
      })
    );
    routeFixture.route("GET /api/configs/file", (): Response =>
      jsonRes({
        ok: true,
        scope: "dynamic",
        fileName: "ad_detect.json",
        exists: true,
        content: '{"enabled": true}\n',
      })
    );
    routeFixture.route("POST /api/configs/save", (): Response =>
      jsonRes({
        ok: true,
        scope: "dynamic",
        fileName: "ad_detect.json",
        requiresRestart: false,
      })
    );

    const store: MiniAppConfigsStore = createConfigsStore();
    jest.useFakeTimers();
    await withMountedMiniDom(async ({ container, root }): Promise<void> => {
      await act(async (): Promise<void> => {
        root.render(
          createElement(
            StrictMode,
            null,
            createElement(ConfigsPage, {
              storeFactory: (): MiniAppConfigsStore => store,
            })
          )
        );
      });
      await flushActFakeTimersUntil(
        (): boolean => !store.getState().loading,
        MINI_APP_MIN_LOADING_MS + 20
      );

      act((): void => {
        store.getState().setDraftContent('{"enabled": false}\n');
      });
      expect(countClassNodes(container, "config-skeleton-btn-sm")).toBe(1);
      expect(countClassNodes(container, "config-skeleton-btn-primary")).toBe(1);

      act((): void => {
        jest.advanceTimersByTime(Math.floor(MINI_APP_MIN_LOADING_MS / 2));
      });
      act((): void => {
        store.getState().setDraftContent("   ");
      });
      expect(countClassNodes(container, "config-skeleton-btn-sm")).toBe(1);
      expect(countClassNodes(container, "config-skeleton-btn-primary")).toBe(1);

      act((): void => {
        jest.advanceTimersByTime(Math.floor(MINI_APP_MIN_LOADING_MS / 2) + 20);
      });
      expect(countClassNodes(container, "config-skeleton-btn-sm")).toBe(0);
      expect(countClassNodes(container, "config-skeleton-btn-primary")).toBe(1);
      expect(findButtonByText(container, zh.configs.resetButton)).not.toBeNull();
      expect(findSaveButton(container)).toBeNull();

      act((): void => {
        jest.advanceTimersByTime(MINI_APP_MIN_LOADING_MS + 10);
      });
      expect(countClassNodes(container, "config-skeleton-btn-primary")).toBe(0);
      expect(findSaveButton(container)).toBeNull();

      act((): void => {
        store.getState().setDraftContent('{"enabled": false}\n');
      });
      expect(countClassNodes(container, "config-skeleton-btn-primary")).toBe(1);
      act((): void => {
        jest.advanceTimersByTime(MINI_APP_MIN_LOADING_MS + 10);
      });
      expect(findSaveButton(container)).not.toBeNull();

      act((): void => {
        findSaveButton(container)?.triggerClick();
      });
      await flushActFakeTimersUntil(
        (): boolean => !store.getState().saving,
        MINI_APP_MIN_LOADING_MS + 20
      );
      expect(countClassNodes(container, "config-skeleton-btn-sm")).toBe(0);
      expect(countClassNodes(container, "config-skeleton-btn-primary")).toBe(0);
      expect(findButtonByText(container, zh.configs.resetButton)).toBeNull();
      expect(findSaveButton(container)).toBeNull();
    });
  });
});
