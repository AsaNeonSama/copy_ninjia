/**
 * 列表分页参数规范化、游标页组装/叠加、契约校验与未确认写入刷盘屏障纯函数，供存储分页与 Mini App 视图层共用。
 */

import type { DomainFlushOutcome } from "../types/diskIO/replies";

/**
 * 将请求每页条数裁剪为 `[1, maxPageSize]` 闭区间内的整数；非有限数值回落至 `defaultPageSize`。
 *
 * @param rawPageSize 请求传入的每页条数（可缺省）。
 * @param defaultPageSize 缺省或非有限值时采用的默认每页条数。
 * @param maxPageSize 允许的单页最大条数。
 * @returns 规范化后的每页条数。
 */
export function clampPageSize(
  rawPageSize: number | undefined,
  defaultPageSize: number,
  maxPageSize: number
): number {
  const effective: number =
    rawPageSize !== undefined && Number.isFinite(rawPageSize)
      ? Math.trunc(rawPageSize)
      : defaultPageSize;
  return Math.min(maxPageSize, Math.max(1, effective));
}

/**
 * 将请求页码规范化为不小于 `1` 的整数；缺省或非有限值回落为 `1`。
 *
 * @param rawPage 请求传入的页码（可缺省）。
 * @returns 至少为 `1` 的整数页码。
 */
export function clampRequestedPage(rawPage: number | undefined): number {
  if (rawPage === undefined || !Number.isFinite(rawPage)) {
    return 1;
  }
  return Math.max(1, Math.trunc(rawPage));
}

/**
 * 计算给定总条数与每页条数对应的总页数（至少为 `1`）。
 *
 * @param total 总条数。
 * @param pageSize 正整数每页条数。
 * @returns 至少为 `1` 的总页数。
 */
export function totalPagesFor(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
}

/** 游标分页叠加未确认本地写入所需的通用入参。 */
export interface OverlayCursorPageParams<TKey, TPending> {
  /** 本次游标读取返回的已持久化有序键列表。 */
  readonly items: readonly TKey[];
  /** 游标起点键（不含）；首页为 `null`。 */
  readonly afterCursor: TKey | null;
  /** 底层游标页返回的下一页游标。 */
  readonly nextCursor: TKey | null;
  /** 是否已到达游标末尾页。 */
  readonly done: boolean;
  /** 本地尚未收到落盘 ACK 的增量写入表。 */
  readonly pendingWrites: ReadonlyMap<TKey, TPending>;
  /** 判断单条未确认写入是否为删除操作。 */
  readonly isDeleted: (change: TPending) => boolean;
  /** 键的严格升序比较函数（返回值 `< 0`、`0` 或 `> 0`）。 */
  readonly compare: (left: TKey, right: TKey) => number;
}

/** 叠加未确认本地写入后的有序游标分页结果。 */
export interface OverlaidCursorPage<TKey> {
  /** 合并并按升序重排后的当前页键列表。 */
  readonly items: readonly TKey[];
  /** 合并后的下一页游标键。 */
  readonly nextCursor: TKey | null;
  /** 是否已到达末尾页。 */
  readonly done: boolean;
}

/**
 * 将磁盘游标页与尚未收到落盘 ACK 的本地增删写入叠加合并，确保并发增删立即可见且游标严格递增。
 *
 * @param params 游标页原始结果、未确认写入表、删除判定与升序比较函数。
 * @returns 合并后的游标页；无未确认写入时直接复用原 `items`。
 */
export function overlayCursorPage<TKey, TPending>({
  items,
  afterCursor,
  nextCursor,
  done,
  pendingWrites,
  isDeleted,
  compare,
}: Readonly<OverlayCursorPageParams<TKey, TPending>>): Readonly<OverlaidCursorPage<TKey>> {
  if (pendingWrites.size === 0) {
    return { items, nextCursor, done };
  }
  const mergedSet: Set<TKey> = new Set<TKey>(items);
  for (const [key, change] of pendingWrites) {
    if (isDeleted(change)) {
      mergedSet.delete(key);
      continue;
    }
    if (afterCursor !== null && compare(key, afterCursor) <= 0) continue;
    if (!done && nextCursor !== null && compare(key, nextCursor) > 0) continue;
    mergedSet.add(key);
  }
  const merged: TKey[] = [...mergedSet].sort(compare);
  return {
    items: merged,
    nextCursor: done
      ? (merged.length === 0 ? afterCursor : merged[merged.length - 1]!)
      : nextCursor,
    done,
  };
}

/**
 * 按数值大小严格升序比较两个数字键。
 *
 * @param left 左侧数值。
 * @param right 右侧数值。
 * @returns 升序比较结果（`-1`、`0` 或 `1`）。
 */
export function compareNumbersAscending(left: number, right: number): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * 按 UTF-16 码元（ASCII 字典序）严格升序比较两个字符串键。
 *
 * @param left 左侧字符串。
 * @param right 右侧字符串。
 * @returns 升序比较结果（`-1`、`0` 或 `1`）。
 */
export function compareStringsAscending(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** `buildEffectiveCursorPage` 合并已提交页与事务缓冲未提交变更所需的入参。 */
export interface BuildEffectiveCursorPageParams<TKey, TPending> {
  /** 游标起点键（不含）；首屏传 `null`。 */
  readonly afterCursor: TKey | null;
  /** 单页固定条数上限。 */
  readonly pageSize: number;
  /** 未提交事务缓冲条目数硬顶；超出时拒绝扩大底表查询上限并抛出错误。 */
  readonly maxPendingDelta: number;
  /** 缓冲超限报错中的增量名称（例如 `"whitelist"` 或 `"ad pack blacklist sticker"`）。 */
  readonly pendingDeltaLabel: string;
  /** 缓冲超限报错中的分页类别词（例如 `"sweep"` 或 `"blacklist"`）。 */
  readonly pageKindLabel: string;
  /** 当前事务缓冲中的未提交写入表。 */
  readonly pendingWrites: ReadonlyMap<TKey, TPending>;
  /** 按计算出的扩大上限读取已提交有序键页的回调（保持本模块零 I/O）。 */
  readonly readStoredPage: (limit: number) => readonly TKey[];
  /** 判断单条未提交写入是否为删除操作。 */
  readonly isDeleted: (pending: TPending) => boolean;
  /** 键的严格升序比较函数（返回值 `< 0`、`0` 或 `> 0`）。 */
  readonly compare: (left: TKey, right: TKey) => number;
}

/**
 * 读取已提交游标页并叠加事务缓冲中的未提交增删，输出定长有序游标页。
 *
 * 当未提交缓冲条目数超过 `maxPendingDelta` 时拒绝扩大底表查询上限并抛出异常，
 * 避免在调用方未先 flush 时无界扫描底层表。
 *
 * @param params 游标起点、页大小、缓冲上限、未提交表、底表读页回调与比较/删除判定函数。
 * @returns 叠加未提交变更并按固定页大小截断后的游标页。
 */
export function buildEffectiveCursorPage<TKey, TPending>({
  afterCursor,
  pageSize,
  maxPendingDelta,
  pendingDeltaLabel,
  pageKindLabel,
  pendingWrites,
  readStoredPage,
  isDeleted,
  compare,
}: Readonly<BuildEffectiveCursorPageParams<TKey, TPending>>): Readonly<OverlaidCursorPage<TKey>> {
  if (pendingWrites.size > maxPendingDelta) {
    throw new Error(
      `Pending ${pendingDeltaLabel} delta exceeds ${maxPendingDelta} entries; ` +
      `refusing to expand a ${pageKindLabel} page.`
    );
  }
  const storedKeys: readonly TKey[] = readStoredPage(pageSize + pendingWrites.size + 1);
  const candidates: Set<TKey> = new Set();
  for (const key of storedKeys) {
    const pending: TPending | undefined = pendingWrites.get(key);
    if (pending === undefined || !isDeleted(pending)) {
      candidates.add(key);
    }
  }
  for (const [key, pending] of pendingWrites) {
    if (!isDeleted(pending) && (afterCursor === null || compare(key, afterCursor) > 0)) {
      candidates.add(key);
    }
  }
  const ordered: TKey[] = [...candidates].sort(compare);
  const done: boolean = ordered.length <= pageSize;
  const items: TKey[] = done ? ordered : ordered.slice(0, pageSize);
  return {
    items,
    nextCursor: items.length === 0 ? afterCursor : items[items.length - 1]!,
    done,
  };
}

/** `validateCursorPage` 校验游标分页回包契约的入参。 */
export interface ValidateCursorPageParams<TKey> {
  /** 回传的当前页键列表。 */
  readonly items: readonly TKey[];
  /** 请求传入的游标起点键（不含）；首页为 `null`。 */
  readonly afterCursor: TKey | null;
  /** 回传的下一页续读游标键。 */
  readonly nextCursor: TKey | null;
  /** 回传的是否末页标记。 */
  readonly done: boolean;
  /** 固定页大小上限（非末页必须恰好填满该长度）。 */
  readonly pageSize: number;
  /** 报错文案中的分页主体名称（首字母大写，如 `"Identity ID page"` 或 `"Ad pack blacklist page"`）。 */
  readonly pageLabel: string;
  /** 报错文案中非末页提示使用的小写起首名称（如 `"identity ID page"` 或 `"ad pack blacklist page"`）。 */
  readonly nonFinalPageLabel: string;
  /** 单条键的领域形态断言回调。 */
  readonly assertKey: (key: TKey) => void;
  /** 键的严格升序比较函数（返回值 `< 0`、`0` 或 `> 0`）。 */
  readonly compare: (left: TKey, right: TKey) => number;
}

/**
 * 校验游标分页回包是否满足固定页大小、单键合法性、严格升序与续读游标自洽契约。
 *
 * @param params 待校验页数据、游标起点、页大小、错误文案标签、键校验与比较函数。
 */
export function validateCursorPage<TKey>({
  items,
  afterCursor,
  nextCursor,
  done,
  pageSize,
  pageLabel,
  nonFinalPageLabel,
  assertKey,
  compare,
}: Readonly<ValidateCursorPageParams<TKey>>): void {
  if (items.length > pageSize) {
    throw new Error(`${pageLabel} exceeds ${pageSize} entries.`);
  }
  let previous: TKey | null = afterCursor;
  for (const key of items) {
    assertKey(key);
    if (previous !== null && compare(key, previous) <= 0) {
      throw new Error(`${pageLabel} must be strictly ordered after its cursor.`);
    }
    previous = key;
  }
  const expectedCursor: TKey | null = items.length === 0
    ? afterCursor
    : items[items.length - 1]!;
  if (nextCursor !== expectedCursor) {
    throw new Error(`${pageLabel} returned an inconsistent next cursor.`);
  }
  if (!done && items.length !== pageSize) {
    throw new Error(`A non-final ${nonFinalPageLabel} must fill the fixed page size.`);
  }
}

/** 带单调递增修订号的未确认写入最小结构。 */
export interface RevisionedUnacknowledgedWrite {
  /** 本次写入分配的单调递增 revision。 */
  readonly revision: number;
}

/**
 * 统计未确认写入集合中 `revision <= coveredRevision` 的条目数。
 *
 * @param unacknowledgedWrites 当前尚未收到 durable ACK 的写入记录集合。
 * @param coveredRevision 本次刷新发起前捕获的写入 revision 上界。
 * @returns `revision <= coveredRevision` 且仍未收到确认的写入条数。
 */
export function countUnacknowledgedWritesThrough(
  unacknowledgedWrites: Iterable<RevisionedUnacknowledgedWrite>,
  coveredRevision: number
): number {
  let count: number = 0;
  for (const write of unacknowledgedWrites) {
    if (write.revision <= coveredRevision) count++;
  }
  return count;
}

/** `awaitCursorPageFlushBarrier` 刷新领域并核验刷新前本地写入均已 ACK 的入参。 */
export interface CursorPageFlushBarrierParams {
  /** 报错文案中的分页主体名称（如 `"Identity ID page"` 或 `"Ad pack blacklist page"`）。 */
  readonly pageLabel: string;
  /** 报错文案中的子域名称（如表名或黑名单种类）。 */
  readonly scopeLabel: string;
  /** 发起刷新前捕获的最新本地写入 revision 上界。 */
  readonly coveredRevision: number;
  /** 执行底层领域刷盘的异步回调；仅通过回调注入 I/O，保持本模块零 I/O。 */
  readonly flush: () => Promise<DomainFlushOutcome>;
  /** 刷新完成后用于核对残留未 ACK 写入的只读映射。 */
  readonly unacknowledgedWrites: ReadonlyMap<unknown, RevisionedUnacknowledgedWrite>;
}

/**
 * 执行游标分页读取前的刷盘屏障：先触发指定领域落盘，再核验发起刷盘前已登记的本地写入
 * （`revision <= coveredRevision`）全部已收到 durable ACK；刷盘期间新排入的并发写不阻塞本页。
 *
 * @param params 分页文案标签、刷新前 revision 上界、刷盘回调与未确认写入表。
 */
export async function awaitCursorPageFlushBarrier({
  pageLabel,
  scopeLabel,
  coveredRevision,
  flush,
  unacknowledgedWrites,
}: Readonly<CursorPageFlushBarrierParams>): Promise<void> {
  const outcome: DomainFlushOutcome = await flush();
  if (outcome.result !== "flushed") {
    throw new Error(`${pageLabel} flush for ${scopeLabel} ${outcome.result}.`);
  }
  const unacknowledged: number = countUnacknowledgedWritesThrough(
    unacknowledgedWrites.values(),
    coveredRevision
  );
  if (unacknowledged !== 0) {
    throw new Error(
      `${pageLabel} flush for ${scopeLabel} left ${unacknowledged} unacknowledged write(s).`
    );
  }
}
