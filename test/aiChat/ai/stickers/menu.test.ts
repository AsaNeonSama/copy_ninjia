import { beforeEach, describe, expect, mock, test } from "bun:test";
import { loggerStub } from "../../../helpers/loggerMock";
import { settleTestBatch } from "../../../helpers/common";

/**
 * 贴纸包菜单的记忆化（packages/workers/aiChat/ai/tools/stickers.ts 的 buildStickerPackMenu）。
 *
 * 菜单的两个输入——贴纸集合缓存与画面描述目录——均为无 TTL 的进程内缓存。
 */
const getStickerSetMock = mock(async (_pack: string): Promise<any> => null);
const loggerError = mock((..._args: unknown[]): void => {});

mock.module("../../../../packages/infra/logger", () => ({
  logger: loggerStub({ error: loggerError }),
}));

const realSets = { ...(await import("../../../../packages/workers/aiChat/ai/stickers/sets")) };
mock.module("../../../../packages/workers/aiChat/ai/stickers/sets", () => ({
  ...realSets,
  getStickerSet: getStickerSetMock,
}));
mock.module("../../../../packages/config/stickers", () => ({
  getStickerConfig: (): { packs: readonly string[] } => ({ packs: ["pack_a"] }),
  stickerPacksForRecovery: (): readonly string[] => ["pack_a"],
}));

const {
  buildStickerPackMenu,
  buildStickerToolDefinitions,
} = await import("../../../../packages/workers/aiChat/ai/tools/stickers");
const { catalogs } = await import("../../../../packages/cache/workers/aiChat/stickers/catalog");
const {
  invalidateStickerMenu,
  stickerMenuCache,
  stickerMenuInflight,
  stickerMenuRevision,
} = await import("../../../../packages/cache/workers/aiChat/stickers/menu");
const { aiChatWorkerAbortController } = await import(
  "../../../../packages/cache/workers/aiChat/worker"
);

function sticker(fileUniqueId: string): any {
  return { file_id: `id-${fileUniqueId}`, file_unique_id: fileUniqueId, emoji: "😂", is_animated: false, is_video: false };
}

beforeEach(() => {
  getStickerSetMock.mockReset();
  loggerError.mockClear();
  getStickerSetMock.mockImplementation(async () => ({ title: "猫猫包", stickers: [sticker("a1")] }));
  catalogs.clear();
  catalogs.set("pack_a", new Map([["a1", { emoji: "😂", description: "一只猫大笑" }]]));
  stickerMenuCache.current = null;
  stickerMenuInflight.current = null;
  stickerMenuRevision.current = 0;
  aiChatWorkerAbortController.current = new AbortController();
});

describe("贴纸包菜单的记忆化", () => {
  test("输入没变时复用同一份菜单，不再重新拉取与重建", async () => {
    const first = await buildStickerPackMenu();
    expect(first).toHaveLength(1);
    expect(getStickerSetMock).toHaveBeenCalledTimes(1);

    const second = await buildStickerPackMenu();

    // 复用同一份对象引用，不是内容相等的新对象。
    expect(second).toBe(first);
    expect(getStickerSetMock).toHaveBeenCalledTimes(1);
  });

  test("目录或贴纸集合变化后重建", async () => {
    const first = await buildStickerPackMenu();
    catalogs.get("pack_a")!.set("a2", { emoji: "😭", description: "一只猫哭泣" });
    getStickerSetMock.mockImplementation(async () => ({ title: "猫猫包", stickers: [sticker("a1"), sticker("a2")] }));
    invalidateStickerMenu();

    const second = await buildStickerPackMenu();

    expect(second).not.toBe(first);
    expect(second[0]!.stickers).toHaveLength(2);
    expect(getStickerSetMock).toHaveBeenCalledTimes(2);
  });

  test("冷启动时并发的几轮回复共用同一次构建", async () => {
    const [first, second, third] = await settleTestBatch([
      buildStickerPackMenu(),
      buildStickerPackMenu(),
      buildStickerPackMenu(),
    ]);

    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(getStickerSetMock).toHaveBeenCalledTimes(1);
  });

  test("防御性 rejection 按包名留痕，不把 allSettled 变成静默吞错", async () => {
    const failure: Error = new Error("unexpected sticker fetch rejection");
    getStickerSetMock.mockRejectedValueOnce(failure);

    expect(await buildStickerPackMenu()).toEqual([]);
    expect(loggerError).toHaveBeenCalledWith(
      "Unexpected sticker menu fetch rejection:",
      { pack: "pack_a" },
      failure
    );
  });

  test("构建期间又失效时不落缓存，下一次取会重建", async () => {
    const pending = buildStickerPackMenu();
    invalidateStickerMenu();
    await pending;

    expect(stickerMenuCache.current).toBeNull();
    await buildStickerPackMenu();
    expect(getStickerSetMock).toHaveBeenCalledTimes(2);
  });

  test("一轮回复取消只停止自身等待，不中止共享菜单构建", async () => {
    let release!: () => void;
    const gate: Promise<void> = new Promise<void>((resolve: () => void): void => {
      release = resolve;
    });
    getStickerSetMock.mockImplementation(async (): Promise<any> => {
      await gate;
      return { title: "猫猫包", stickers: [sticker("a1")] };
    });
    const controller: AbortController = new AbortController();

    const cancelled: Promise<readonly any[]> = buildStickerPackMenu(controller.signal);
    const live: Promise<readonly any[]> = buildStickerPackMenu();
    expect(getStickerSetMock).toHaveBeenCalledWith(
      "pack_a",
      undefined,
      aiChatWorkerAbortController.current.signal
    );

    controller.abort(new DOMException("reply invalidated", "AbortError"));
    expect(await cancelled).toEqual([]);
    expect(aiChatWorkerAbortController.current.signal.aborted).toBeFalse();

    release();
    const menu: readonly any[] = await live;
    expect(menu).toHaveLength(1);
    expect(stickerMenuCache.current?.menu).toBe(menu);
  });

  test("同菜单版本跨轮复用 WeakMap 缓存的只读工具定义，空菜单直接返回 null", async () => {
    expect(buildStickerToolDefinitions([])).toBeNull();

    const firstMenu = await buildStickerPackMenu();
    const firstDefs = buildStickerToolDefinitions(firstMenu);
    expect(firstDefs).not.toBeNull();
    expect(firstDefs?.revision).toBe(0);

    const secondMenu = await buildStickerPackMenu();
    expect(secondMenu).toBe(firstMenu);
    const secondDefs = buildStickerToolDefinitions(secondMenu);
    expect(secondDefs).toBe(firstDefs);
    expect(secondDefs!.view).toBe(firstDefs!.view);
    expect(secondDefs!.send).toBe(firstDefs!.send);
  });

  test("目录刷新失效后新菜单重建工具定义，旧轮次仍持有旧菜单对应的工具定义", async () => {
    const oldMenu = await buildStickerPackMenu();
    const oldDefs = buildStickerToolDefinitions(oldMenu);
    expect(oldDefs).not.toBeNull();
    expect(oldDefs!.view.description).toContain("1 枚");

    catalogs.get("pack_a")!.set("a2", { emoji: "😭", description: "一只猫哭泣" });
    getStickerSetMock.mockImplementation(async () => ({
      title: "猫猫包",
      stickers: [sticker("a1"), sticker("a2")],
    }));
    invalidateStickerMenu();

    const freshMenu = await buildStickerPackMenu();
    const freshDefs = buildStickerToolDefinitions(freshMenu);
    expect(freshDefs).not.toBeNull();
    expect(freshDefs).not.toBe(oldDefs);
    expect(freshDefs!.revision).toBe(1);
    expect(freshDefs!.view.description).toContain("2 枚");
    expect(freshDefs!.view).not.toBe(oldDefs!.view);
    expect(freshDefs!.send).not.toBe(oldDefs!.send);

    // 旧轮次仍持有 oldMenu 引用时继续命中旧定义，与 oldMenu 一致且不被新菜单污染。
    const reusedOldDefs = buildStickerToolDefinitions(oldMenu);
    expect(reusedOldDefs).toBe(oldDefs);
    expect(reusedOldDefs!.view).toBe(oldDefs!.view);
    expect(reusedOldDefs!.send).toBe(oldDefs!.send);
  });
});
