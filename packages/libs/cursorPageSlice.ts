/**
 * 基于有序游标的多趟切片收集纯函数（支持游标续读、页码多趟翻页、尾页夹紧与越界判定），供存储分页与 Mini App 视图层共用。
 */

import { totalPagesFor } from "./pagination";
import type { OverlaidCursorPage } from "./pagination";

/** `collectCursorPageSlice` 沿游标多趟翻页、夹紧尾页或处理越界页的通用入参。 */
export interface CollectCursorPageSliceParams<TKey> {
  /** 请求页码（已规范化，从 1 开始）。 */
  readonly requestedPage: number;
  /** 本次生效的每页条数（正整数）。 */
  readonly pageSize: number;
  /** 可选游标起点（提供非空值时进入游标模式，返回严格大于该游标的前 `pageSize` 项）。 */
  readonly afterCursor?: TKey | null;
  /** 为 `true` 时越界页码自动夹紧至 `[1, totalPages]`；为 `false` 时保留请求页码并标记 `outOfRange`。 */
  readonly clampPage?: boolean;
  /** 底层按游标冷读一页有序键的异步回调（`null` 表示首页）。 */
  readonly readPage: (cursor: TKey | null) => Promise<Readonly<OverlaidCursorPage<TKey>>>;
  /** 返回当前已知全表总条数的回调（在游标模式结束或页码模式未耗尽游标时用于汇总总条数下界）。 */
  readonly knownTotal: () => number;
  /** 键的严格升序比较函数（返回值 `< 0`、`0` 或 `> 0`）。 */
  readonly compare: (left: TKey, right: TKey) => number;
}

/** `collectCursorPageSlice` 返回的当前页切片及分页统计元数据。 */
export interface CollectedCursorPageSlice<TKey> {
  /** 当前页目标键列表（未夹紧且越界时为空）。 */
  readonly items: readonly TKey[];
  /** 生效页码（`clampPage: true` 时已夹紧至 `[1, totalPages]`）。 */
  readonly page: number;
  /** 每页条数。 */
  readonly pageSize: number;
  /** 当前已知或精确扫描得到的全表总条数。 */
  readonly total: number;
  /** 总页数（至少为 1）。 */
  readonly totalPages: number;
  /** 下一页续读游标键；无更多页或未夹紧越界时为 `null`。 */
  readonly nextCursor: TKey | null;
  /** 仅在 `clampPage: false` 且 `total > 0` 且请求页码超过 `totalPages` 时为 `true`。 */
  readonly outOfRange: boolean;
}

/**
 * 构造未夹紧模式下的越界空页结果。
 *
 * @param requestedPage 请求页码。
 * @param pageSize 每页条数。
 * @param total 当前总条数。
 * @returns `outOfRange: true` 的空切片。
 */
function outOfRangeCursorSlice<TKey>(
  requestedPage: number,
  pageSize: number,
  total: number
): Readonly<CollectedCursorPageSlice<TKey>> {
  return {
    items: [],
    page: requestedPage,
    pageSize,
    total,
    totalPages: totalPagesFor(total, pageSize),
    nextCursor: null,
    outOfRange: true,
  };
}

/**
 * 判断底层游标页是否已遍历完毕（显式 `done`、无续读游标，或续读游标未严格前进）。
 *
 * @param page 当前游标页。
 * @param previousCursor 发起本次读取时的起点游标。
 * @param compare 键的严格升序比较函数。
 * @returns 已无后续游标页时返回 `true`。
 */
function isCursorPageExhausted<TKey>(
  page: Readonly<OverlaidCursorPage<TKey>>,
  previousCursor: TKey | null,
  compare: (left: TKey, right: TKey) => number
): boolean {
  return (
    page.done ||
    page.nextCursor === null ||
    (previousCursor !== null && compare(page.nextCursor, previousCursor) <= 0)
  );
}

/**
 * 通过底层有序游标分块读取当前目标页切片（支持游标续读模式与页码多趟扫描模式）：
 * - 游标模式（`afterCursor` 非空）：自 `afterCursor` 起拉取至凑满 `pageSize` 或游标耗尽即停；
 * - 页码模式（`afterCursor` 为空）：单趟扫完时直接切片；多趟扫描时沿游标推进至覆盖目标页末或游标耗尽后再结算，
 *   并在 `clampPage: true` 耗尽越界时直接输出实时维护的末页切片，在 `clampPage: false` 越界时返回空切片与 `outOfRange: true`。
 *
 * @param params 页码/游标参数、底层读页回调、已知总数回调与升序比较函数。
 * @returns 当前页键列表及分页统计。
 */
export async function collectCursorPageSlice<TKey>({
  requestedPage,
  pageSize,
  afterCursor = null,
  clampPage = true,
  readPage,
  knownTotal,
  compare,
}: Readonly<CollectCursorPageSliceParams<TKey>>): Promise<
  Readonly<CollectedCursorPageSlice<TKey>>
> {
  if (afterCursor !== null) {
    const collected: TKey[] = [];
    let cursor: TKey = afterCursor;
    let sweep: Readonly<OverlaidCursorPage<TKey>>;
    while (true) {
      sweep = await readPage(cursor);
      for (const item of sweep.items) {
        collected.push(item);
      }
      if (
        collected.length >= pageSize ||
        isCursorPageExhausted(sweep, cursor, compare)
      ) {
        break;
      }
      cursor = sweep.nextCursor!;
    }
    const items: readonly TKey[] = collected.slice(0, pageSize);
    const sweepExhausted: boolean = isCursorPageExhausted(sweep, cursor, compare);
    const hasMore: boolean = collected.length > items.length || !sweepExhausted;
    const nextCursor: TKey | null =
      hasMore && items.length > 0 ? items[items.length - 1]! : null;
    const total: number = Math.max(knownTotal(), collected.length);
    return {
      items,
      page: requestedPage,
      pageSize,
      total,
      totalPages: totalPagesFor(total, pageSize),
      nextCursor,
      outOfRange: false,
    };
  }

  const firstSweep: Readonly<OverlaidCursorPage<TKey>> = await readPage(null);
  if (isCursorPageExhausted(firstSweep, null, compare)) {
    const total: number = firstSweep.items.length;
    const totalPages: number = totalPagesFor(total, pageSize);
    if (!clampPage && total > 0 && requestedPage > totalPages) {
      return outOfRangeCursorSlice(requestedPage, pageSize, total);
    }
    const page: number = clampPage
      ? Math.min(requestedPage, totalPages)
      : requestedPage;
    const offset: number = (page - 1) * pageSize;
    const items: readonly TKey[] = firstSweep.items.slice(offset, offset + pageSize);
    const hasMore: boolean = offset + items.length < total;
    return {
      items,
      page,
      pageSize,
      total,
      totalPages,
      nextCursor: hasMore && items.length > 0 ? items[items.length - 1]! : null,
      outOfRange: false,
    };
  }

  let page: number = requestedPage;
  let offset: number = (page - 1) * pageSize;
  const targetEnd: number = offset + pageSize;
  const sliceItems: TKey[] = [];
  let lastPageItems: TKey[] = [];
  let scanned: number = 0;
  let cursor: TKey | null = null;
  let currentSweep: Readonly<OverlaidCursorPage<TKey>> = firstSweep;
  let sweepExhausted: boolean;

  while (true) {
    for (const item of currentSweep.items) {
      if (clampPage) {
        if (scanned % pageSize === 0) {
          lastPageItems = [];
        }
        lastPageItems.push(item);
      }
      if (scanned >= offset && sliceItems.length < pageSize) {
        sliceItems.push(item);
      }
      scanned += 1;
    }
    sweepExhausted = isCursorPageExhausted(currentSweep, cursor, compare);
    if (scanned >= targetEnd || sweepExhausted) {
      break;
    }
    cursor = currentSweep.nextCursor!;
    currentSweep = await readPage(cursor);
  }

  let total: number;
  let totalPages: number;
  let finalItems: readonly TKey[] = sliceItems;
  if (sweepExhausted) {
    total = scanned;
    totalPages = totalPagesFor(total, pageSize);
    if (!clampPage && total > 0 && requestedPage > totalPages) {
      return outOfRangeCursorSlice(requestedPage, pageSize, total);
    }
    if (clampPage && page > totalPages) {
      page = totalPages;
      offset = (page - 1) * pageSize;
      finalItems = total === 0 ? [] : lastPageItems;
    }
  } else {
    total = Math.max(knownTotal(), scanned + 1);
    totalPages = totalPagesFor(total, pageSize);
  }
  const hasMore: boolean =
    offset + finalItems.length < total || !sweepExhausted;
  return {
    items: finalItems,
    page,
    pageSize,
    total,
    totalPages,
    nextCursor:
      hasMore && finalItems.length > 0 ? finalItems[finalItems.length - 1]! : null,
    outOfRange: false,
  };
}
