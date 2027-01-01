/**
 * `packages/libs/cursorPageSlice.ts` 单元测试：
 * 覆盖游标续读模式、单趟/多趟页码扫描、低估与高估 `knownTotal`、尾页夹紧、越界判定与停滞游标保护。
 */
import { describe, expect, test } from "bun:test";
import { collectCursorPageSlice } from "../../packages/libs/cursorPageSlice";
import { compareNumbersAscending } from "../../packages/libs/pagination";
import type { OverlaidCursorPage } from "../../packages/libs/pagination";

/** 构造按固定块大小返回游标页的测试 `readPage` 回调与读取计数器。 */
function createChunkedReader(
  chunks: readonly (readonly number[])[]
): {
  readonly readPage: (cursor: number | null) => Promise<Readonly<OverlaidCursorPage<number>>>;
  readonly reads: () => number;
} {
  let count: number = 0;
  let chunkIndex: number = 0;
  return {
    readPage: async (cursor: number | null): Promise<Readonly<OverlaidCursorPage<number>>> => {
      count += 1;
      if (cursor === null) chunkIndex = 0;
      const items: readonly number[] = chunks[chunkIndex] ?? [];
      const done: boolean = chunkIndex >= chunks.length - 1;
      const nextCursor: number | null =
        items.length > 0 ? items[items.length - 1]! : cursor;
      chunkIndex += 1;
      return { items, nextCursor, done };
    },
    reads: (): number => count,
  };
}

describe("libs/cursorPageSlice", () => {
  test("clampPage=false 且 knownTotal 低估实际条数时，不提前误报 outOfRange，推进至目标页或游标耗尽后结算", async () => {
    // 实际 4 个游标块共 7 条，首块 2 条且 done=false，knownTotal 瞬时低估为 2。
    const midReader = createChunkedReader([[1, 2], [3, 4], [5, 6], [7]]);
    const validMidPage = await collectCursorPageSlice({
      requestedPage: 3,
      pageSize: 2,
      clampPage: false,
      readPage: midReader.readPage,
      knownTotal: (): number => 2,
      compare: compareNumbersAscending,
    });
    expect(validMidPage).toEqual({
      items: [5, 6],
      page: 3,
      pageSize: 2,
      total: 7,
      totalPages: 4,
      nextCursor: 6,
      outOfRange: false,
    });
    expect(midReader.reads()).toBe(3);

    // 请求精确末页（第 4 页）：推进至耗尽并返回实际第 4 页，不误报越界。
    const tailReader = createChunkedReader([[1, 2], [3, 4], [5, 6], [7]]);
    const validLastPage = await collectCursorPageSlice({
      requestedPage: 4,
      pageSize: 2,
      clampPage: false,
      readPage: tailReader.readPage,
      knownTotal: (): number => 1,
      compare: compareNumbersAscending,
    });
    expect(validLastPage).toEqual({
      items: [7],
      page: 4,
      pageSize: 2,
      total: 7,
      totalPages: 4,
      nextCursor: null,
      outOfRange: false,
    });
    expect(tailReader.reads()).toBe(4);

    // 真正超出实际末页（第 5 页）：扫完整个游标流后再返回精确 total=7、totalPages=4 与 outOfRange=true。
    const outReader = createChunkedReader([[1, 2], [3, 4], [5, 6], [7]]);
    const realOutOfRange = await collectCursorPageSlice({
      requestedPage: 5,
      pageSize: 2,
      clampPage: false,
      readPage: outReader.readPage,
      knownTotal: (): number => 2,
      compare: compareNumbersAscending,
    });
    expect(realOutOfRange).toEqual({
      items: [],
      page: 5,
      pageSize: 2,
      total: 7,
      totalPages: 4,
      nextCursor: null,
      outOfRange: true,
    });
    expect(outReader.reads()).toBe(4);
  });

  test("clampPage=true 且 knownTotal 低估实际条数时，不提前向下夹紧，页内直接命中且超尾夹紧到真实末页", async () => {
    // 请求第 3 页（总 7 条共 4 页，knownTotal 仅报 2）：不得被提前夹紧到第 2 页。
    const inRangeReader = createChunkedReader([[1, 2], [3, 4], [5, 6], [7]]);
    const page3 = await collectCursorPageSlice({
      requestedPage: 3,
      pageSize: 2,
      clampPage: true,
      readPage: inRangeReader.readPage,
      knownTotal: (): number => 2,
      compare: compareNumbersAscending,
    });
    expect(page3).toEqual({
      items: [5, 6],
      page: 3,
      pageSize: 2,
      total: 7,
      totalPages: 4,
      nextCursor: 6,
      outOfRange: false,
    });
    expect(inRangeReader.reads()).toBe(3);

    // 请求第 9 页（超出真实末页第 4 页，knownTotal 仅报 2）：扫至游标耗尽后夹紧到真实末页 [7]。
    const overTailReader = createChunkedReader([[1, 2], [3, 4], [5, 6], [7]]);
    const clampedToRealTail = await collectCursorPageSlice({
      requestedPage: 9,
      pageSize: 2,
      clampPage: true,
      readPage: overTailReader.readPage,
      knownTotal: (): number => 2,
      compare: compareNumbersAscending,
    });
    expect(clampedToRealTail).toEqual({
      items: [7],
      page: 4,
      pageSize: 2,
      total: 7,
      totalPages: 4,
      nextCursor: null,
      outOfRange: false,
    });
    expect(overTailReader.reads()).toBe(4);

    // 真实末页恰好满页（6 条、pageSize=2、共 3 页）时，超尾夹紧返回完整末页 [5, 6]。
    const fullTailReader = createChunkedReader([[1, 2, 3], [4, 5, 6]]);
    const clampedFullTail = await collectCursorPageSlice({
      requestedPage: 10,
      pageSize: 2,
      clampPage: true,
      readPage: fullTailReader.readPage,
      knownTotal: (): number => 1,
      compare: compareNumbersAscending,
    });
    expect(clampedFullTail).toEqual({
      items: [5, 6],
      page: 3,
      pageSize: 2,
      total: 6,
      totalPages: 3,
      nextCursor: null,
      outOfRange: false,
    });
  });

  test("覆盖游标续读模式、单趟耗尽、多趟清空与高估 knownTotal 场景", async () => {
    // 1. 游标续读模式（afterCursor 非空）：跨块凑满 pageSize 后立即停扫。
    const cursorReader = createChunkedReader([[11], [12, 13], [14]]);
    const cursorSlice = await collectCursorPageSlice({
      requestedPage: 1,
      pageSize: 2,
      afterCursor: 10,
      readPage: cursorReader.readPage,
      knownTotal: (): number => 1,
      compare: compareNumbersAscending,
    });
    expect(cursorSlice).toEqual({
      items: [11, 12],
      page: 1,
      pageSize: 2,
      total: 3,
      totalPages: 2,
      nextCursor: 12,
      outOfRange: false,
    });
    expect(cursorReader.reads()).toBe(2);

    // 2. 多趟全空 + clampPage=false：total=0 不标记 outOfRange。
    const emptyUnclamped = await collectCursorPageSlice({
      requestedPage: 3,
      pageSize: 2,
      clampPage: false,
      readPage: async (cursor: number | null): Promise<Readonly<OverlaidCursorPage<number>>> =>
        cursor === null
          ? { items: [], nextCursor: 10, done: false }
          : { items: [], nextCursor: 10, done: true },
      knownTotal: (): number => 4,
      compare: compareNumbersAscending,
    });
    expect(emptyUnclamped).toEqual({
      items: [],
      page: 3,
      pageSize: 2,
      total: 0,
      totalPages: 1,
      nextCursor: null,
      outOfRange: false,
    });

    // 3. 高估 knownTotal 且首块即满足目标页：不继续多扫，沿用高估 knownTotal。
    const overKnownReader = createChunkedReader([[1, 2, 3], [4, 5]]);
    const page1 = await collectCursorPageSlice({
      requestedPage: 1,
      pageSize: 2,
      clampPage: true,
      readPage: overKnownReader.readPage,
      knownTotal: (): number => 20,
      compare: compareNumbersAscending,
    });
    expect(page1).toEqual({
      items: [1, 2],
      page: 1,
      pageSize: 2,
      total: 20,
      totalPages: 10,
      nextCursor: 2,
      outOfRange: false,
    });
    expect(overKnownReader.reads()).toBe(1);
  });
});
