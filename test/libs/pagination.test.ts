/**
 * `packages/libs/pagination.ts` 与 `packages/libs/stickerPackNames.ts`、
 * `packages/libs/messageDeletion.ts` 公共纯函数单元测试。
 */
import { describe, expect, test } from "bun:test";
import { TELEGRAM_DELETE_MESSAGES_BATCH_MAX } from "../../packages/consts/telegram";
import { deleteMessageIdBatches } from "../../packages/libs/messageDeletion";
import {
  awaitCursorPageFlushBarrier,
  buildEffectiveCursorPage,
  clampPageSize,
  clampRequestedPage,
  compareNumbersAscending,
  compareStringsAscending,
  countUnacknowledgedWritesThrough,
  overlayCursorPage,
  totalPagesFor,
  validateCursorPage,
} from "../../packages/libs/pagination";
import type { DomainFlushOutcome } from "../../packages/types/diskIO/replies";
import {
  collectValidStickerPackNames,
  deduplicatePreservingOrder,
} from "../../packages/libs/stickerPackNames";

describe("libs/pagination", () => {
  test("clampPageSize / clampRequestedPage / totalPagesFor 准确处理缺省、非有限值与边界裁剪", () => {
    expect(clampPageSize(undefined, 20, 100)).toBe(20);
    expect(clampPageSize(Number.NaN, 20, 100)).toBe(20);
    expect(clampPageSize(0, 20, 100)).toBe(1);
    expect(clampPageSize(-10, 20, 100)).toBe(1);
    expect(clampPageSize(25.9, 20, 100)).toBe(25);
    expect(clampPageSize(999, 20, 100)).toBe(100);

    expect(clampRequestedPage(undefined)).toBe(1);
    expect(clampRequestedPage(Number.NaN)).toBe(1);
    expect(clampRequestedPage(0)).toBe(1);
    expect(clampRequestedPage(-3)).toBe(1);
    expect(clampRequestedPage(4.8)).toBe(4);

    expect(totalPagesFor(0, 20)).toBe(1);
    expect(totalPagesFor(1, 20)).toBe(1);
    expect(totalPagesFor(20, 20)).toBe(1);
    expect(totalPagesFor(21, 20)).toBe(2);
  });

  test("overlayCursorPage 正确叠加未确认增删并保持游标边界与升序", () => {
    const compareNumbers = (left: number, right: number): number => left - right;
    const baseItems: readonly number[] = [10, 20, 30];

    // 无未确认写入时直接复用原列表。
    const untouched = overlayCursorPage({
      items: baseItems,
      afterCursor: 5,
      nextCursor: 30,
      done: false,
      pendingWrites: new Map<number, boolean>(),
      isDeleted: (alive: boolean): boolean => !alive,
      compare: compareNumbers,
    });
    expect(untouched.items).toBe(baseItems);
    expect(untouched.nextCursor).toBe(30);

    // 非末页：忽略 <= afterCursor 与 > nextCursor 的新增，删掉已删除项，保留落在本页区间的项。
    const midPage = overlayCursorPage({
      items: baseItems,
      afterCursor: 5,
      nextCursor: 30,
      done: false,
      pendingWrites: new Map<number, boolean>([
        [3, true],
        [5, true],
        [15, true],
        [20, false],
        [35, true],
      ]),
      isDeleted: (alive: boolean): boolean => !alive,
      compare: compareNumbers,
    });
    expect(midPage).toEqual({
      items: [10, 15, 30],
      nextCursor: 30,
      done: false,
    });

    // 末页：纳入 > afterCursor 的尾部新增并更新 nextCursor；全删空时游标回退到 afterCursor。
    const tailPage = overlayCursorPage({
      items: [10],
      afterCursor: 5,
      nextCursor: 10,
      done: true,
      pendingWrites: new Map<number, boolean>([
        [10, false],
        [25, true],
      ]),
      isDeleted: (alive: boolean): boolean => !alive,
      compare: compareNumbers,
    });
    expect(tailPage).toEqual({ items: [25], nextCursor: 25, done: true });

    const emptiedTail = overlayCursorPage({
      items: [10],
      afterCursor: 5,
      nextCursor: 10,
      done: true,
      pendingWrites: new Map<number, boolean>([[10, false]]),
      isDeleted: (alive: boolean): boolean => !alive,
      compare: compareNumbers,
    });
    expect(emptiedTail).toEqual({ items: [], nextCursor: 5, done: true });
  });

  test("compareNumbersAscending 与 compareStringsAscending 提供严格升序比较", () => {
    expect(compareNumbersAscending(-10, 5)).toBe(-1);
    expect(compareNumbersAscending(5, 5)).toBe(0);
    expect(compareNumbersAscending(9, -1)).toBe(1);
    expect(compareStringsAscending("Alpha", "Beta")).toBe(-1);
    expect(compareStringsAscending("Alpha", "Alpha")).toBe(0);
    expect(compareStringsAscending("beta", "Beta")).toBe(1);
  });

  test("buildEffectiveCursorPage 合并未提交增删、按固定页大小截断并拦截超限缓冲", () => {
    const seenLimits: number[] = [];
    const pending = new Map<number, string | null>([
      [2, null],
      [4, "new-4"],
      [5, "new-5"],
      [1, "before-cursor"],
    ]);
    const page = buildEffectiveCursorPage({
      afterCursor: 1,
      pageSize: 2,
      maxPendingDelta: 4,
      pendingDeltaLabel: "whitelist",
      pageKindLabel: "sweep",
      pendingWrites: pending,
      readStoredPage: (limit: number): readonly number[] => {
        seenLimits.push(limit);
        return [2, 3, 6];
      },
      isDeleted: (value: string | null): boolean => value === null,
      compare: compareNumbersAscending,
    });
    expect(seenLimits).toEqual([2 + 4 + 1]);
    expect(page).toEqual({ items: [3, 4], nextCursor: 4, done: false });

    const finalPage = buildEffectiveCursorPage({
      afterCursor: 4,
      pageSize: 2,
      maxPendingDelta: 4,
      pendingDeltaLabel: "whitelist",
      pageKindLabel: "sweep",
      pendingWrites: new Map<number, string | null>([[6, null]]),
      readStoredPage: (): readonly number[] => [6],
      isDeleted: (value: string | null): boolean => value === null,
      compare: compareNumbersAscending,
    });
    expect(finalPage).toEqual({ items: [], nextCursor: 4, done: true });

    let readCalled: boolean = false;
    expect(() =>
      buildEffectiveCursorPage({
        afterCursor: null,
        pageSize: 2,
        maxPendingDelta: 1,
        pendingDeltaLabel: "ad pack blacklist sticker",
        pageKindLabel: "blacklist",
        pendingWrites: new Map<string, boolean>([
          ["Pack_A", true],
          ["Pack_B", true],
        ]),
        readStoredPage: (): readonly string[] => {
          readCalled = true;
          return [];
        },
        isDeleted: (blacklisted: boolean): boolean => !blacklisted,
        compare: compareStringsAscending,
      })
    ).toThrow(
      "Pending ad pack blacklist sticker delta exceeds 1 entries; refusing to expand a blacklist page."
    );
    expect(readCalled).toBeFalse();
  });

  test("validateCursorPage 严格核对页大小、键校验、升序、续读游标与非末页满页契约", () => {
    const valid = (): void =>
      validateCursorPage({
        items: ["Pack_A", "Pack_B"],
        afterCursor: null,
        nextCursor: "Pack_B",
        done: false,
        pageSize: 2,
        pageLabel: "Ad pack blacklist page",
        nonFinalPageLabel: "ad pack blacklist page",
        assertKey: (pack: string): void => {
          if (pack.length === 0) throw new Error("empty pack");
        },
        compare: compareStringsAscending,
      });
    expect(valid).not.toThrow();

    expect(() =>
      validateCursorPage({
        items: ["Pack_A", "Pack_B", "Pack_C"],
        afterCursor: null,
        nextCursor: "Pack_C",
        done: true,
        pageSize: 2,
        pageLabel: "Ad pack blacklist page",
        nonFinalPageLabel: "ad pack blacklist page",
        assertKey: (): void => {},
        compare: compareStringsAscending,
      })
    ).toThrow("Ad pack blacklist page exceeds 2 entries.");

    expect(() =>
      validateCursorPage({
        items: [""],
        afterCursor: null,
        nextCursor: "",
        done: true,
        pageSize: 2,
        pageLabel: "Ad pack blacklist page",
        nonFinalPageLabel: "ad pack blacklist page",
        assertKey: (pack: string): void => {
          if (pack.length === 0) throw new Error("invalid pack");
        },
        compare: compareStringsAscending,
      })
    ).toThrow("invalid pack");

    expect(() =>
      validateCursorPage({
        items: [5],
        afterCursor: 5,
        nextCursor: 5,
        done: true,
        pageSize: 2,
        pageLabel: "Identity ID page",
        nonFinalPageLabel: "identity ID page",
        assertKey: (): void => {},
        compare: compareNumbersAscending,
      })
    ).toThrow("Identity ID page must be strictly ordered after its cursor.");

    expect(() =>
      validateCursorPage({
        items: [6, 7],
        afterCursor: 5,
        nextCursor: 6,
        done: true,
        pageSize: 2,
        pageLabel: "Identity ID page",
        nonFinalPageLabel: "identity ID page",
        assertKey: (): void => {},
        compare: compareNumbersAscending,
      })
    ).toThrow("Identity ID page returned an inconsistent next cursor.");

    expect(() =>
      validateCursorPage({
        items: [6],
        afterCursor: 5,
        nextCursor: 6,
        done: false,
        pageSize: 2,
        pageLabel: "Identity ID page",
        nonFinalPageLabel: "identity ID page",
        assertKey: (): void => {},
        compare: compareNumbersAscending,
      })
    ).toThrow("A non-final identity ID page must fill the fixed page size.");
  });

  test("countUnacknowledgedWritesThrough 与 awaitCursorPageFlushBarrier 只拦截覆盖 revision 内的未确认写入", async () => {
    const writes = new Map<number, { readonly revision: number }>([
      [1, { revision: 2 }],
      [2, { revision: 3 }],
      [3, { revision: 4 }],
    ]);
    expect(countUnacknowledgedWritesThrough(writes.values(), 3)).toBe(2);

    // 刷盘期间清除覆盖 revision 内的旧写入、同时新增更高 revision 写入：屏障通过。
    await expect(
      awaitCursorPageFlushBarrier({
        pageLabel: "Identity ID page",
        scopeLabel: "blocklist",
        coveredRevision: 3,
        flush: async (): Promise<DomainFlushOutcome> => {
          writes.delete(1);
          writes.delete(2);
          writes.set(4, { revision: 5 });
          return { result: "flushed" };
        },
        unacknowledgedWrites: writes,
      })
    ).resolves.toBeUndefined();

    // 刷盘未成功时抛出精确文案。
    await expect(
      awaitCursorPageFlushBarrier({
        pageLabel: "Ad pack blacklist page",
        scopeLabel: "sticker",
        coveredRevision: 5,
        flush: async (): Promise<DomainFlushOutcome> => ({ result: "failed" }),
        unacknowledgedWrites: writes,
      })
    ).rejects.toThrow("Ad pack blacklist page flush for sticker failed.");

    // 刷盘后仍残留 <= coveredRevision 的未确认写入时拒绝。
    await expect(
      awaitCursorPageFlushBarrier({
        pageLabel: "Ad pack blacklist page",
        scopeLabel: "sticker",
        coveredRevision: 5,
        flush: async (): Promise<DomainFlushOutcome> => ({ result: "flushed" }),
        unacknowledgedWrites: writes,
      })
    ).rejects.toThrow("Ad pack blacklist page flush for sticker left 2 unacknowledged write(s).");
  });
});

describe("libs/stickerPackNames 与 libs/messageDeletion", () => {
  test("deduplicatePreservingOrder 与 collectValidStickerPackNames 保序去重、裁剪并过滤候选", () => {
    expect(deduplicatePreservingOrder(["b", "a", "b", "c", "a"])).toEqual(["b", "a", "c"]);
    expect(
      collectValidStickerPackNames(["  Pack_One  ", "bad pack!", "Pack_One", "Pack_Two"], {
        trim: true,
      })
    ).toEqual(["Pack_One", "Pack_Two"]);
    expect(
      collectValidStickerPackNames(["Pack_One", "Pack_Two", "Pack_One"], {
        allowed: new Set<string>(["Pack_One"]),
      })
    ).toEqual(["Pack_One"]);
  });

  test("deleteMessageIdBatches 单批透传原数组，超上限分批调用并统计失败批次数", async () => {
    expect(await deleteMessageIdBatches([], async (): Promise<boolean> => false)).toBe(0);

    const small: readonly number[] = [1, 2, 3];
    const seenSmall: (readonly number[])[] = [];
    expect(
      await deleteMessageIdBatches(small, async (batch: readonly number[]): Promise<boolean> => {
        seenSmall.push(batch);
        return true;
      })
    ).toBe(0);
    expect(seenSmall).toHaveLength(1);
    expect(seenSmall[0]).toBe(small);

    const large: number[] = Array.from(
      { length: TELEGRAM_DELETE_MESSAGES_BATCH_MAX + 5 },
      (_: unknown, index: number): number => index + 1
    );
    const sizes: number[] = [];
    let call: number = 0;
    const failed: number = await deleteMessageIdBatches(
      large,
      async (batch: readonly number[]): Promise<boolean> => {
        sizes.push(batch.length);
        call += 1;
        return call === 1;
      }
    );
    expect(sizes).toEqual([TELEGRAM_DELETE_MESSAGES_BATCH_MAX, 5]);
    expect(failed).toBe(1);
  });
});
