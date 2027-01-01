/**
 * Mini App 前端组件测试共用的真实挂载 DOM、事件派发与加密路由夹具：
 * - `withMountedMiniDom` 统一安装 `MiniDomEnvironment`、挂载并自动卸载 `react-dom/client` `Root`；
 * - `dispatchMiniDomEvent` 与角色/标签查询辅助函数通过 React 根容器原生事件委托触发真实交互；
 * - `createEncryptedRouteFixture` 封装 `Map<string, RouteHandler>` + `wrapEncryptedTestFetch` 的路由注册、清理与还原。
 */

import { act } from "react";
import type { Root } from "react-dom/client";
import { clearMiniAppSessionToken } from "../../../packages/mini-app-frontend/libs/credentials";
import { resetMiniAppStoreForTest, useMiniAppStore } from "../../../packages/mini-app-frontend/store/app";
import type { MiniAppLanguage } from "../../../packages/mini-app-frontend/types/miniApp";
import {
  collectNodeText,
  findElements,
  installMiniDom,
} from "../../helpers/miniAppDom";
import type { MiniDomEnvironment, MiniDomNode } from "../../helpers/miniAppDom";
import {
  jsonRes,
  seedTestMiniAppSession,
  TEST_SESSION_KEY,
  wrapEncryptedTestFetch,
} from "./encryptedFetchMock";

/** 真实挂载回调接收的最小 DOM 上下文。 */
export interface MountedMiniDomContext {
  /** 已安装的最小 DOM 环境句柄。 */
  readonly env: MiniDomEnvironment;
  /** React 挂载根容器节点。 */
  readonly container: MiniDomNode;
  /** `react-dom/client` 根渲染实例。 */
  readonly root: Root;
}

/**
 * 在受管最小 DOM 环境下挂载 React 根容器并在回调结束后统一在 `act` 内卸载与还原全局环境。
 *
 * @param run 接收最小 DOM 环境、挂载容器与 `Root` 实例的测试回调
 * @returns 回调执行结果的 Promise
 */
export async function withMountedMiniDom<T>(
  run: (ctx: Readonly<MountedMiniDomContext>) => Promise<T> | T
): Promise<T> {
  const env: MiniDomEnvironment = installMiniDom();
  (env.document as unknown as { oninput: null }).oninput = null;
  const winRecord: Record<string, unknown> = env.document.defaultView as Record<
    string,
    unknown
  >;
  winRecord.document = env.document;
  winRecord.self = winRecord;
  winRecord.top = {};
  if (!("CompositionEvent" in winRecord)) {
    winRecord.CompositionEvent = function CompositionEvent(): void {};
  }
  const origCreateElement = env.document.createElement.bind(env.document);
  env.document.createElement = (tag: string): MiniDomNode => {
    const node: MiniDomNode = origCreateElement(tag);
    const upperTag: string = tag.toUpperCase();
    if (upperTag === "INPUT" || upperTag === "TEXTAREA") {
      let rawValue: string = node.value;
      Object.defineProperty(node, "__miniDomSetRawValue", {
        configurable: true,
        enumerable: false,
        value: (nextValue: string): void => {
          rawValue = nextValue;
        },
      });
      Object.defineProperty(node, "value", {
        configurable: true,
        enumerable: true,
        get: (): string => rawValue,
        set: (nextValue: string): void => {
          rawValue = String(nextValue ?? "");
        },
      });
      Object.defineProperty(node, "attachEvent", {
        configurable: true,
        enumerable: false,
        value: (): void => {},
      });
      Object.defineProperty(node, "detachEvent", {
        configurable: true,
        enumerable: false,
        value: (): void => {},
      });
      if (upperTag === "INPUT") {
        Object.defineProperty(node, "type", {
          configurable: true,
          enumerable: true,
          get: (): string => node.getAttribute("type") ?? "text",
          set: (nextType: string): void => {
            node.setAttribute("type", String(nextType));
          },
        });
      }
    }
    return node;
  };
  const { createRoot } = await import("react-dom/client");
  const container: MiniDomNode = env.document.createElement("div");
  const root: Root = createRoot(container as unknown as Element);
  try {
    return await run({ env, container, root });
  } finally {
    await act(async (): Promise<void> => {
      root.unmount();
    });
    env.restore();
  }
}

/**
 * 模拟浏览器用户输入更新 `<input>` / `<textarea>` 的底层值并派发原生 `"input"` 事件，
 * 使 React `ChangeEventPlugin` 按真实值变化追踪机制触发受控 `onChange`。
 *
 * @param target 目标输入框或文本域节点
 * @param nextValue 新的输入文本
 * @returns 已派发的 `"input"` 事件对象
 */
export function typeIntoMiniDomInput(
  target: MiniDomNode,
  nextValue: string
): DispatchedMiniDomEvent {
  dispatchMiniDomEvent(target, "focusin");
  const rawSetter: unknown = (
    target as unknown as Record<string, unknown>
  ).__miniDomSetRawValue;
  if (typeof rawSetter === "function") {
    (rawSetter as (val: string) => void)(nextValue);
  } else {
    target.value = nextValue;
  }
  const inputEvent: DispatchedMiniDomEvent = dispatchMiniDomEvent(target, "input");
  dispatchMiniDomEvent(target, "keyup");
  return inputEvent;
}

/** 经 `dispatchMiniDomEvent` 派发并可观测 `defaultPrevented` 状态的事件对象。 */
export interface DispatchedMiniDomEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly target: MiniDomNode;
  currentTarget: MiniDomNode | MiniDomEnvironment["document"];
  defaultPrevented: boolean;
  readonly preventDefault: () => void;
  readonly stopPropagation: () => void;
  readonly stopImmediatePropagation: () => void;
  readonly [key: string]: unknown;
}

/**
 * 在最小 DOM 节点上构造并冒泡派发原生事件（经 `addEventListener` 命中 React 19 事件委托或节点/文档监听器）。
 *
 * @param target 事件派发目标节点
 * @param type DOM 事件类型名（如 `"click"`、`"pointerdown"`、`"mousemove"`、`"mouseout"`、`"change"`、`"input"`、`"keydown"`、`"compositionstart"`、`"compositionend"`）
 * @param extra 可选的附加事件字段（如 `clientX`、`clientY`、`key`、`data`、`relatedTarget`）
 * @returns 已派发的事件对象（可检查 `defaultPrevented`）
 */
export function dispatchMiniDomEvent(
  target: MiniDomNode,
  type: string,
  extra: Readonly<Record<string, unknown>> = {}
): DispatchedMiniDomEvent {
  let stopped: boolean = false;
  const event: DispatchedMiniDomEvent = {
    ...extra,
    type,
    bubbles: extra.bubbles !== false,
    cancelable: true,
    target,
    currentTarget: target,
    defaultPrevented: false,
    preventDefault(): void {
      event.defaultPrevented = true;
    },
    stopPropagation(): void {
      stopped = true;
    },
    stopImmediatePropagation(): void {
      stopped = true;
    },
  };
  let cursor: MiniDomNode | null = target;
  while (cursor !== null && !stopped) {
    event.currentTarget = cursor;
    const listeners: ReadonlySet<unknown> | undefined = cursor.listenersOf(type);
    if (listeners !== undefined) {
      for (const listener of [...listeners]) {
        if (typeof listener === "function") {
          (listener as (ev: DispatchedMiniDomEvent) => void)(event);
        }
      }
    }
    if (!event.bubbles) {
      break;
    }
    cursor = cursor.parentNode;
  }
  if (!stopped && event.bubbles) {
    event.currentTarget = target.ownerDocument;
    target.ownerDocument.dispatchListeners(type, event);
  }
  return event;
}

/**
 * 按无障碍角色（显式 `role` 属性或原生隐式标签角色）及可选名称片段查询子树内所有匹配元素。
 *
 * @param root 查询子树根节点
 * @param role 目标无障碍角色（如 `"button"`、`"textbox"`、`"menuitemradio"`、`"menu"`、`"dialog"`）
 * @param name 可选的无障碍名称片段（匹配 `aria-label` 或子树可见文本）
 * @returns 命中的最小 DOM 节点数组
 */
export function findElementsByRole(
  root: MiniDomNode,
  role: string,
  name?: string
): MiniDomNode[] {
  return findElements(root, (node: MiniDomNode): boolean => {
    const explicitRole: string | null = node.getAttribute("role");
    let matchedRole: boolean = explicitRole === role;
    if (!matchedRole && explicitRole === null) {
      const tag: string = node.tagName.toUpperCase();
      if (role === "button") {
        matchedRole = tag === "BUTTON";
      } else if (role === "textbox") {
        matchedRole =
          tag === "TEXTAREA" ||
          (tag === "INPUT" &&
            (node.getAttribute("type") === null ||
              node.getAttribute("type") === "text"));
      }
    }
    if (!matchedRole) {
      return false;
    }
    if (name === undefined) {
      return true;
    }
    const ariaLabel: string = node.getAttribute("aria-label") ?? "";
    const text: string = collectNodeText(node);
    return ariaLabel.includes(name) || text.includes(name);
  });
}

/**
 * 按 `aria-label` 精确或包含匹配查找子树内的第一个元素节点。
 *
 * @param root 查询子树根节点
 * @param label `aria-label` 文本片段
 * @returns 命中的首个节点；未找到时返回 `null`
 */
export function findElementByLabelText(
  root: MiniDomNode,
  label: string
): MiniDomNode | null {
  return (
    findElements(
      root,
      (node: MiniDomNode): boolean =>
        (node.getAttribute("aria-label") ?? "").includes(label)
    )[0] ?? null
  );
}

/** 加密路由夹具的单个路由处理函数签名。 */
export type EncryptedRouteHandler = (
  url: URL,
  decryptedInit: RequestInit | undefined,
  rawInit: RequestInit | undefined
) => Response | Promise<Response>;

/** `createEncryptedRouteFixture` 安装测试环境时的可选配置。 */
export interface InstallEncryptedRouteFixtureOptions {
  /** 注入的 64 位十六进制测试会话令牌（默认 64 个 `"a"`）。 */
  readonly sessionToken?: string;
  /** 会话有效期毫秒数（默认 `600_000`）。 */
  readonly ttlMs?: number;
  /** 注入的 256-bit 会话密钥十六进制串（默认 `TEST_SESSION_KEY`）。 */
  readonly sessionKey?: string;
  /** 是否同时注入 `globalThis.Telegram.WebApp.initData`（默认 `true`）。 */
  readonly injectTelegramInitData?: boolean;
  /** 是否同步重置根 store 并设置语言（默认 `"zh"`）。 */
  readonly language?: MiniAppLanguage;
  /** 是否将根 store 设为已解锁态（默认 `false`）。 */
  readonly unlocked?: boolean;
}

/** 共享加密路由测试夹具句柄。 */
export interface EncryptedRouteFixture {
  /** 当前注册的 `"METHOD /path"` -> 处理函数表。 */
  readonly routes: Map<string, EncryptedRouteHandler>;
  /** 每次命中的请求日志（`"METHOD /path?query"`）。 */
  readonly fetchLog: string[];
  /** 注册单条 `"METHOD /path"` 路由处理函数。 */
  readonly route: (key: string, handler: EncryptedRouteHandler) => void;
  /** 安装 `globalThis.fetch` 加密替身、测试会话与根 store 状态（供 `beforeEach` 调用）。 */
  readonly install: (
    options?: Readonly<InstallEncryptedRouteFixtureOptions>
  ) => void;
  /** 还原原始 `fetch`、`Telegram` 全局量与会话/根 store 状态（供 `afterEach` 调用）。 */
  readonly restore: () => void;
}

/**
 * 创建 Mini App 前端集成测试共用的加密路由夹具，统一 `wrapEncryptedTestFetch` 分发、请求日志与环境清理。
 *
 * @returns 加密路由夹具句柄
 */
export function createEncryptedRouteFixture(): EncryptedRouteFixture {
  const routes: Map<string, EncryptedRouteHandler> = new Map<
    string,
    EncryptedRouteHandler
  >();
  const fetchLog: string[] = [];
  let savedFetch: typeof fetch | null = null;
  let injectedTelegram: boolean = false;

  return {
    routes,
    fetchLog,
    route: (key: string, handler: EncryptedRouteHandler): void => {
      routes.set(key, handler);
    },
    install: (
      options?: Readonly<InstallEncryptedRouteFixtureOptions>
    ): void => {
      routes.clear();
      fetchLog.length = 0;
      if (savedFetch === null) {
        savedFetch = globalThis.fetch;
      }
      const injectTelegram: boolean = options?.injectTelegramInitData ?? true;
      injectedTelegram = injectTelegram;
      if (injectTelegram) {
        (globalThis as { Telegram?: unknown }).Telegram = {
          WebApp: { initData: "signed-superadmin-initdata" },
        };
      }
      const ttlMs: number = options?.ttlMs ?? 600_000;
      const expiresAt: number = Date.now() + ttlMs;
      seedTestMiniAppSession(
        options?.sessionToken ?? "a".repeat(64),
        expiresAt,
        options?.sessionKey ?? TEST_SESSION_KEY
      );
      globalThis.fetch = wrapEncryptedTestFetch(
        (
          url: URL,
          decryptedInit: RequestInit | undefined,
          rawInit: RequestInit | undefined
        ): Response | Promise<Response> => {
          const method: string = (rawInit?.method ?? "GET").toUpperCase();
          const key: string = `${method} ${url.pathname}`;
          fetchLog.push(`${key}${url.search}`);
          const handler: EncryptedRouteHandler | undefined = routes.get(key);
          if (handler === undefined) {
            return jsonRes({ error: `Unhandled ${key}` }, 404);
          }
          return handler(url, decryptedInit, rawInit);
        }
      );
      resetMiniAppStoreForTest();
      if (options?.unlocked === true) {
        useMiniAppStore.setState({
          gateState: "unlocked",
          sessionExpiresAt: expiresAt,
        });
      }
      useMiniAppStore.getState().setLanguage(options?.language ?? "zh");
    },
    restore: (): void => {
      if (savedFetch !== null) {
        globalThis.fetch = savedFetch;
        savedFetch = null;
      }
      if (injectedTelegram) {
        Reflect.deleteProperty(globalThis, "Telegram");
        injectedTelegram = false;
      }
      routes.clear();
      fetchLog.length = 0;
      clearMiniAppSessionToken();
      resetMiniAppStoreForTest();
    },
  };
}
