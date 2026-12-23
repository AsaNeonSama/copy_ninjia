/** `packages/mini-app-frontend/main.tsx` 启动挂载入口单测（WebApp ready/expand 与缺 `#root` fail-closed）。 */
import { describe, expect, mock, test } from "bun:test";
import { act, createElement } from "react";
import type { ReactElement } from "react";
import { collectNodeText, installMiniDom } from "../helpers/miniAppDom";
import type { MiniDomEnvironment, MiniDomNode } from "../helpers/miniAppDom";

mock.module("../../packages/mini-app-frontend/App", () => ({
  App: (): ReactElement => createElement("div", { id: "mini-app-boot-marker" }, "mounted"),
}));

describe("Mini App 前端入口挂载 (main.tsx)", () => {
  test("导入入口时调用 Telegram WebApp ready/expand 并渲染到 #root，缺 #root 时 fail-closed 抛错", async () => {
    const env: MiniDomEnvironment = installMiniDom();
    const ready = mock((): void => {});
    const expand = mock((): void => {});
    const globals: Record<string, unknown> = globalThis as unknown as Record<string, unknown>;
    const hadTelegram: boolean = "Telegram" in globals;
    const prevTelegram: unknown = globals.Telegram;
    globals.Telegram = { WebApp: { ready, expand } };

    const rootNode: MiniDomNode = env.document.createElement("div");
    rootNode.setAttribute("id", "root");
    env.document.body.appendChild(rootNode);

    let mountMiniApp!: () => void;
    try {
      await act(async (): Promise<void> => {
        const mod = await import("../../packages/mini-app-frontend/main");
        mountMiniApp = mod.mountMiniApp;
      });
      expect(ready).toHaveBeenCalledTimes(1);
      expect(expand).toHaveBeenCalledTimes(1);
      expect(collectNodeText(rootNode)).toContain("mounted");

      // 移除 #root 后再次调用必须 fail-closed 抛出明确错误。
      env.document.body.removeChild(rootNode);
      expect((): void => mountMiniApp()).toThrow("Mini App root element #root not found.");
    } finally {
      if (hadTelegram) globals.Telegram = prevTelegram;
      else delete globals.Telegram;
      env.restore();
    }
  });
});
