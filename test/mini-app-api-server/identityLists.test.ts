/**
 * Mini App 白名单与黑名单列表、搜索的读取与 Bot 合并身份缓存隔离：条目直接冷读并在请求内局部持有，
 * 不读写 `identityPolicyCache`；名单规模超过 LRU 容量时搜索仍覆盖全部条目，本地未 ACK 最终值覆盖数据库结果。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  BLOCKLIST_SWEEP_PAGE_SIZE,
  IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES,
  IDENTITY_READ_CACHE_MAX_ENTRIES,
} from "../../packages/consts/identityStorage";
import { MINI_APP_IDENTITY_MAX_PAGE_SIZE } from "../../packages/consts/miniApp";
import { DEFAULT_WHITELIST_PERMISSIONS } from "../../packages/consts/whitelist";
import {
  installMiniAppTestDiskIOMock,
  miniAppTestBlocklistRows as blocklistRows,
  miniAppTestJoinLogState,
  miniAppTestWhitelistRows as whitelistRows,
  readIdentityIdPageMock,
  readIdentityPoliciesMock as readIdentityPolicies,
  resetMiniAppTestDiskIOState,
} from "../helpers/miniAppInitData";

installMiniAppTestDiskIOMock();

const { identityPolicyCache, resetIdentityStorageCache } = await import(
  "../../packages/cache/main/identityStorage"
);
const {
  identityById,
  senderUsernameCache,
  userCache,
} = await import("../../packages/cache/main/senderIdentity");
const {
  prefetchIdentityPolicies,
  queueIdentityPolicyWrite,
  readIdentityPolicyEntries,
} = await import("../../packages/infra/identityStorage");
const {
  resolveIdTarget,
  resolveUsernameTarget,
  updateCachedIdentity,
} = await import("../../packages/users/senderIdentity");
const { collectCursorPageSlice } = await import(
  "../../packages/libs/cursorPageSlice"
);
const { compareNumbersAscending } = await import(
  "../../packages/libs/pagination"
);
const { listIdentityPolicyPage } = await import(
  "../../packages/mini-app-api-server/view/identities/page"
);
const { listWhitelistEntries } = await import(
  "../../packages/mini-app-api-server/view/identities/whitelist"
);
const { listBlocklistEntries } = await import(
  "../../packages/mini-app-api-server/view/identities/blocklist"
);

/** 白名单夹具首个 ID；黑名单夹具紧随其后，两表互斥。 */
const WHITELIST_BASE_ID: number = 1_000_000;

/** 写入 `count` 条可被关键字 `member` 命中的白名单与黑名单夹具。 */
function seedLists(count: number): void {
  for (let offset: number = 0; offset < count; offset++) {
    whitelistRows.set(WHITELIST_BASE_ID + offset, JSON.stringify({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: `member${offset}`, lastName: "", username: "" },
    }));
    blocklistRows.set(WHITELIST_BASE_ID + count + offset, JSON.stringify({
      blockedAt: "2026/10/27 00:00:00",
      meta: { firstName: `member${offset}`, lastName: "", username: "" },
    }));
  }
}

beforeEach((): void => {
  resetMiniAppTestDiskIOState();
  resetIdentityStorageCache();
  userCache.clear();
  senderUsernameCache.clear();
  identityById.clear();
});

describe("Mini App 名单读取与 Bot 合并身份缓存隔离", () => {
  test("名单规模超过身份 LRU 容量时搜索仍返回全部匹配，列表与搜索都不读写 Bot 缓存", async () => {
    const count: number = IDENTITY_READ_CACHE_MAX_ENTRIES + BLOCKLIST_SWEEP_PAGE_SIZE;
    seedLists(count);
    const hotSenderId: number = 7;
    await prefetchIdentityPolicies([hotSenderId]);
    const cachedBefore: number = identityPolicyCache.size;

    const whitelistSearch = await listWhitelistEntries({ query: "member", pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE });
    const blocklistSearch = await listBlocklistEntries({ query: "member", pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE });
    const whitelistPage = await listWhitelistEntries({ page: 2, pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE });
    const blocklistPage = await listBlocklistEntries({ page: 2, pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE });

    expect(whitelistSearch.total).toBe(count);
    expect(blocklistSearch.total).toBe(count);
    expect(whitelistPage.items).toHaveLength(MINI_APP_IDENTITY_MAX_PAGE_SIZE);
    expect(whitelistPage.items[0]?.id).toBe(WHITELIST_BASE_ID + MINI_APP_IDENTITY_MAX_PAGE_SIZE);
    expect(blocklistPage.items).toHaveLength(MINI_APP_IDENTITY_MAX_PAGE_SIZE);
    expect(identityPolicyCache.size).toBe(cachedBefore);
    expect(identityPolicyCache.peek(hotSenderId)).toBeDefined();
    expect(identityPolicyCache.peek(WHITELIST_BASE_ID)).toBeUndefined();
  });

  test("直接冷读按预取分块上限分块，本地未 ACK 最终值覆盖数据库结果且不新增缓存条目", async () => {
    const ids: number[] = [];
    for (let id: number = 1; id <= IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES + 1; id++) ids.push(id);
    await readIdentityPolicyEntries(ids);
    expect(readIdentityPolicies).toHaveBeenCalledTimes(2);
    expect(readIdentityPolicies.mock.calls[0]![0]).toHaveLength(IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES);
    expect(identityPolicyCache.size).toBe(0);

    const removedId: number = 11;
    const addedId: number = 12;
    whitelistRows.set(removedId, JSON.stringify({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: "Removed", lastName: "", username: "" },
    }));
    await prefetchIdentityPolicies([removedId, addedId]);
    queueIdentityPolicyWrite("whitelist", removedId, null);
    queueIdentityPolicyWrite("blocklist", addedId, {
      blockedAt: "2026/10/27 00:00:00",
      meta: { firstName: "Added", lastName: "", username: "" },
    });
    const cachedBefore: number = identityPolicyCache.size;

    const entries = await readIdentityPolicyEntries([removedId, addedId, addedId]);
    expect(entries.whitelist.has(removedId)).toBeFalse();
    expect(entries.blocklist.get(addedId)?.meta.firstName).toBe("Added");
    expect(readIdentityPolicies.mock.calls.at(-1)![0]).toEqual([removedId, addedId]);
    expect(identityPolicyCache.size).toBe(cachedBefore);
  });

  test("Mini App 名单查询与 Bot 发送者缓存及未 ACK 增删写叠加双向同步，且不以旧用户名覆盖新持有人", async () => {
    const syncId: number = 2001;
    whitelistRows.set(syncId, JSON.stringify({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: "DbName", lastName: "", username: "db_user" },
    }));
    const page1 = await listWhitelistEntries({
      page: 1,
      pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE,
    });
    expect(page1.items[0]?.displayName).toBe("DbName");
    expect(page1.items[0]?.username).toBe("db_user");
    // DB 带非空 username 的条目回填至 Bot 的 senderIdentity 缓存
    expect(resolveIdTarget(syncId)).toEqual({
      id: syncId,
      username: "db_user",
      first_name: "DbName",
      last_name: undefined,
    });

    // Bot 侧收到新消息更新昵称与用户名后，API Server 列表读取自动同步最新值
    updateCachedIdentity({
      id: syncId,
      username: "live_bot_user",
      first_name: "LiveBotName",
      last_name: "Chan",
    });
    const page2 = await listWhitelistEntries({
      page: 1,
      pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE,
    });
    expect(page2.items[0]?.displayName).toBe("LiveBotName Chan");
    expect(page2.items[0]?.username).toBe("live_bot_user");

    // 若另一身份已接管旧用户名，读取 DB 中的旧条目不会冲掉新持有人的 username 缓存
    const newOwnerId: number = 2002;
    const staleEntryId: number = 2003;
    updateCachedIdentity({
      id: newOwnerId,
      username: "reassigned_alias",
      first_name: "NewOwner",
      last_name: undefined,
    });
    whitelistRows.set(staleEntryId, JSON.stringify({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: "StaleHolder", lastName: "", username: "reassigned_alias" },
    }));
    const page3 = await listWhitelistEntries({
      page: 1,
      pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE,
    });
    const staleItem = page3.items.find((item) => item.id === staleEntryId);
    expect(staleItem?.displayName).toBe("StaleHolder");
    expect(staleItem?.username).toBeUndefined();
    expect(resolveUsernameTarget("reassigned_alias")?.id).toBe(newOwnerId);

    // 列表读取 flush 期间并发排入且尚未收到落盘 ACK 的内存新增条目立即叠加在游标页中
    const pendingId: number = 2004;
    await prefetchIdentityPolicies([pendingId]);
    miniAppTestJoinLogState.onFlushDiskIODomain = (): void => {
      miniAppTestJoinLogState.onFlushDiskIODomain = undefined;
      queueIdentityPolicyWrite("whitelist", pendingId, {
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: "PendingMember", lastName: "", username: "pending_user" },
      });
    };
    const page4 = await listWhitelistEntries({
      page: 1,
      pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE,
    });
    expect(page4.items.some((item) => item.id === pendingId)).toBeTrue();
  });

  test("名单搜索支持 @ 前缀、纯数字 ID 与仅命中用户名三种情形（忽略大小写）", async () => {
    whitelistRows.set(3001, JSON.stringify({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: "AlphaDisplay", lastName: "", username: "secret_handle" },
    }));
    whitelistRows.set(3002, JSON.stringify({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: "BetaDisplay", lastName: "", username: "" },
    }));
    blocklistRows.set(4001, JSON.stringify({
      blockedAt: "2026/10/27 00:00:00",
      meta: { firstName: "GammaDisplay", lastName: "", username: "raid_channel" },
    }));

    // 1. @ 前缀搜索：命中 username 或剥离 @ 后的 displayName
    const byAtUsername = await listWhitelistEntries({ query: "@SECRET_HANDLE" });
    expect(byAtUsername.items.map((item) => item.id)).toEqual([3001]);

    const byAtDisplayName = await listWhitelistEntries({ query: "@betadisplay" });
    expect(byAtDisplayName.items.map((item) => item.id)).toEqual([3002]);

    const blockByAtUsername = await listBlocklistEntries({ query: "@RAID_CHANNEL" });
    expect(blockByAtUsername.items.map((item) => item.id)).toEqual([4001]);

    // 2. 纯数字 ID 搜索：displayName 与 username 均不含该数字串时仍按 ID 命中
    const byPureId = await listWhitelistEntries({ query: "3002" });
    expect(byPureId.items.map((item) => item.id)).toEqual([3002]);

    const blockByPureId = await listBlocklistEntries({ query: "4001" });
    expect(blockByPureId.items.map((item) => item.id)).toEqual([4001]);

    // 3. 仅命中用户名（不带 @，且 displayName 不包含该子串）
    const byUsernameOnly = await listWhitelistEntries({ query: "secret_handle" });
    expect(byUsernameOnly.items.map((item) => item.id)).toEqual([3001]);

    const blockByUsernameOnly = await listBlocklistEntries({ query: "raid_channel" });
    expect(blockByUsernameOnly.items.map((item) => item.id)).toEqual([4001]);
  });

  test("按关键词搜索跨页补扫时，整页被未 ACK 删除清空且 done=false 仍继续扫下一页", async () => {
    const baseId: number = 90_000;
    const totalRows: number = BLOCKLIST_SWEEP_PAGE_SIZE * 2 + 1;
    const survivorId: number = baseId + totalRows;
    const pendingDeleteIds: number[] = [];
    for (let offset: number = 1; offset <= totalRows; offset++) {
      const id: number = baseId + offset;
      whitelistRows.set(id, JSON.stringify({
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: {
          firstName: offset < totalRows ? `SweepPending${offset}` : "SweepSurvivor",
          lastName: "",
          username: "",
        },
      }));
      if (offset < totalRows) pendingDeleteIds.push(id);
    }
    await prefetchIdentityPolicies(pendingDeleteIds);

    let flushIndex: number = 0;
    miniAppTestJoinLogState.onFlushDiskIODomain = (): void => {
      const pageStart: number = flushIndex * BLOCKLIST_SWEEP_PAGE_SIZE;
      const pageEnd: number = pageStart + BLOCKLIST_SWEEP_PAGE_SIZE;
      flushIndex += 1;
      for (const id of pendingDeleteIds.slice(pageStart, pageEnd)) {
        queueIdentityPolicyWrite("whitelist", id, null);
      }
      if (flushIndex >= 2) {
        miniAppTestJoinLogState.onFlushDiskIODomain = undefined;
      }
    };
    readIdentityIdPageMock.mockClear();

    try {
      const searched = await listWhitelistEntries({
        query: "Sweep",
        page: 1,
        pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE,
      });
      expect(searched.total).toBe(1);
      expect(searched.items.map((item) => item.id)).toEqual([survivorId]);
      const cursors: readonly (number | null)[] = readIdentityIdPageMock.mock.calls.map(
        (call): number | null => call[1]
      );
      expect(cursors).toEqual([
        null,
        baseId + BLOCKLIST_SWEEP_PAGE_SIZE,
        baseId + BLOCKLIST_SWEEP_PAGE_SIZE * 2,
      ]);
    } finally {
      miniAppTestJoinLogState.onFlushDiskIODomain = undefined;
    }
  });

  test("游标分页（afterId）、跨页未 ACK 大 ID 过滤与多页扫描总量抬升均保持一致", async () => {
    const baseId: number = 200_000;
    const totalSeeded: number = BLOCKLIST_SWEEP_PAGE_SIZE + 4;
    for (let i: number = 1; i <= totalSeeded; i += 1) {
      whitelistRows.set(baseId + i, JSON.stringify({
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: `CursorMember${i}`, lastName: "", username: "" },
      }));
      blocklistRows.set(baseId + 10_000 + i, JSON.stringify({
        blockedAt: "2026/11/10 00:00:00",
        meta: { firstName: `BlockedCursor${i}`, lastName: "", username: "" },
      }));
    }

    // 1. afterId 游标分页：有下一页时返回 nextAfterId，末页返回 null。
    const firstCursorPage = await listWhitelistEntries({
      afterId: baseId,
      limit: 5,
    });
    expect(firstCursorPage.items.map((item) => item.id)).toEqual([
      baseId + 1,
      baseId + 2,
      baseId + 3,
      baseId + 4,
      baseId + 5,
    ]);
    expect(firstCursorPage.nextAfterId).toBe(baseId + 5);

    const lastCursorPage = await listWhitelistEntries({
      afterId: baseId + totalSeeded - 2,
      limit: 5,
    });
    expect(lastCursorPage.items.map((item) => item.id)).toEqual([
      baseId + totalSeeded - 1,
      baseId + totalSeeded,
    ]);
    expect(lastCursorPage.nextAfterId).toBeNull();

    const blockCursorPage = await listBlocklistEntries({
      afterId: baseId + 10_000 + totalSeeded - 1,
      limit: 5,
    });
    expect(blockCursorPage.items.map((item) => item.id)).toEqual([
      baseId + 10_000 + totalSeeded,
    ]);
    expect(blockCursorPage.nextAfterId).toBeNull();

    // 2. 非末页叠加未 ACK 写入时，大于当前页 nextCursor 的大 ID 不提前混入首页，直到翻至末页才出现；
    //    同时多页扫描的最后一页若实际扫描数大于持久化计数（stale knownTotal），自动抬升 total 与 totalPages。
    const highPendingId: number = baseId + 9_999;
    await prefetchIdentityPolicies([highPendingId]);
    miniAppTestJoinLogState.onFlushDiskIODomain = (): void => {
      miniAppTestJoinLogState.onFlushDiskIODomain = undefined;
      queueIdentityPolicyWrite("whitelist", highPendingId, {
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: "HighPending", lastName: "", username: "" },
      });
    };

    const pageOneWithPending = await listWhitelistEntries({
      page: 1,
      pageSize: 10,
    });
    expect(pageOneWithPending.items.some((item) => item.id === highPendingId)).toBeFalse();
    expect(pageOneWithPending.nextAfterId).toBe(baseId + 10);

    // 请求跨过多页（超出首个 sweep 页，触发多页推进循环且末尾扫描数包含尚未计入持久化 count 的 highPendingId）。
    const pageSize: number = MINI_APP_IDENTITY_MAX_PAGE_SIZE;
    const targetLastPage: number = Math.ceil(BLOCKLIST_SWEEP_PAGE_SIZE / pageSize);
    let deepFlushCount: number = 0;
    miniAppTestJoinLogState.onFlushDiskIODomain = (): void => {
      deepFlushCount += 1;
      if (deepFlushCount >= 2) {
        queueIdentityPolicyWrite("whitelist", highPendingId, {
          permissions: DEFAULT_WHITELIST_PERMISSIONS,
          meta: { firstName: "HighPending", lastName: "", username: "" },
        });
      }
    };
    try {
      const deepPage = await listWhitelistEntries({
        page: targetLastPage,
        pageSize,
      });
      expect(deepPage.items.some((item) => item.id === highPendingId)).toBeTrue();
      expect(deepPage.total).toBe(totalSeeded + 1);
      expect(deepPage.nextAfterId).toBeNull();
    } finally {
      miniAppTestJoinLogState.onFlushDiskIODomain = undefined;
    }
  });

  test("afterId 游标分页遇整块被未 ACK 删除盖住且 done=false 时跨块继续拉取，并维持 nextAfterId 与 total 一致", async () => {
    const baseId: number = 300_000;
    const deletedCount: number = BLOCKLIST_SWEEP_PAGE_SIZE * 2;
    const survivorCount: number = 4;
    const totalRows: number = deletedCount + survivorCount;
    const pendingDeleteIds: number[] = [];
    for (let offset: number = 1; offset <= totalRows; offset += 1) {
      const id: number = baseId + offset;
      whitelistRows.set(id, JSON.stringify({
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: {
          firstName: offset <= deletedCount ? `CursorDeleted${offset}` : `CursorSurvivor${offset - deletedCount}`,
          lastName: "",
          username: "",
        },
      }));
      if (offset <= deletedCount) pendingDeleteIds.push(id);
    }
    await prefetchIdentityPolicies(pendingDeleteIds);

    let flushIndex: number = 0;
    miniAppTestJoinLogState.onFlushDiskIODomain = (): void => {
      const pageStart: number = flushIndex * BLOCKLIST_SWEEP_PAGE_SIZE;
      const pageEnd: number = pageStart + BLOCKLIST_SWEEP_PAGE_SIZE;
      flushIndex += 1;
      for (const id of pendingDeleteIds.slice(pageStart, pageEnd)) {
        queueIdentityPolicyWrite("whitelist", id, null);
      }
      if (flushIndex >= 2) {
        miniAppTestJoinLogState.onFlushDiskIODomain = undefined;
      }
    };
    readIdentityIdPageMock.mockClear();

    try {
      const firstSurvivorId: number = baseId + deletedCount + 1;
      const secondSurvivorId: number = baseId + deletedCount + 2;
      const thirdSurvivorId: number = baseId + deletedCount + 3;
      const fourthSurvivorId: number = baseId + deletedCount + 4;

      const firstPage = await listWhitelistEntries({
        afterId: baseId,
        limit: 2,
      });
      expect(firstPage.items.map((item) => item.id)).toEqual([
        firstSurvivorId,
        secondSurvivorId,
      ]);
      expect(firstPage.nextAfterId).toBe(secondSurvivorId);
      expect(firstPage.total).toBeGreaterThanOrEqual(survivorCount);
      const cursors: readonly (number | null)[] = readIdentityIdPageMock.mock.calls.map(
        (call): number | null => call[1]
      );
      expect(cursors).toEqual([
        baseId,
        baseId + BLOCKLIST_SWEEP_PAGE_SIZE,
        baseId + BLOCKLIST_SWEEP_PAGE_SIZE * 2,
      ]);

      const secondPage = await listWhitelistEntries({
        afterId: secondSurvivorId,
        limit: 2,
      });
      expect(secondPage.items.map((item) => item.id)).toEqual([
        thirdSurvivorId,
        fourthSurvivorId,
      ]);
      expect(secondPage.nextAfterId).toBeNull();
    } finally {
      miniAppTestJoinLogState.onFlushDiskIODomain = undefined;
    }
  });

  test("搜索分页延迟至切片后仅对当页调用 toView，同时维持总数、页码夹紧与原始顺序", async () => {
    const baseId: number = 400_000;
    const matchCount: number = 35;
    for (let index: number = 1; index <= matchCount; index += 1) {
      whitelistRows.set(baseId + index, JSON.stringify({
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: `SliceTarget${index}`, lastName: "", username: "" },
      }));
    }
    for (let index: number = 1; index <= 5; index += 1) {
      whitelistRows.set(baseId + 1_000 + index, JSON.stringify({
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: `Unrelated${index}`, lastName: "", username: "" },
      }));
    }

    const calledIds: number[] = [];
    const secondPage = await listIdentityPolicyPage({
      table: "whitelist",
      params: { query: "SliceTarget", page: 2, pageSize: 10 },
      toView: (base, entry) => {
        calledIds.push(base.id);
        return { ...base, permissions: { ...entry.permissions } };
      },
    });
    expect(secondPage.total).toBe(matchCount);
    expect(secondPage.totalPages).toBe(4);
    expect(secondPage.page).toBe(2);
    expect(secondPage.whitelistTotal).toBe(matchCount + 5);
    expect(secondPage.nextAfterId).toBeNull();
    const expectedPage2Ids: number[] = Array.from(
      { length: 10 },
      (_unused: unknown, i: number): number => baseId + 11 + i
    );
    expect(secondPage.items.map((item) => item.id)).toEqual(expectedPage2Ids);
    expect(calledIds).toEqual(expectedPage2Ids);

    // 超出总页数时夹紧到末页，且仅对末页 5 条调用 toView。
    calledIds.length = 0;
    const clampedPage = await listIdentityPolicyPage({
      table: "whitelist",
      params: { query: "SliceTarget", page: 99, pageSize: 10 },
      toView: (base, entry) => {
        calledIds.push(base.id);
        return { ...base, permissions: { ...entry.permissions } };
      },
    });
    expect(clampedPage.total).toBe(matchCount);
    expect(clampedPage.page).toBe(4);
    const expectedLastPageIds: number[] = Array.from(
      { length: 5 },
      (_unused: unknown, i: number): number => baseId + 31 + i
    );
    expect(clampedPage.items.map((item) => item.id)).toEqual(expectedLastPageIds);
    expect(calledIds).toEqual(expectedLastPageIds);

    // 无命中时不调用 toView。
    calledIds.length = 0;
    const emptyPage = await listIdentityPolicyPage({
      table: "whitelist",
      params: { query: "NoMatchingIdentity", page: 1, pageSize: 10 },
      toView: (base, entry) => {
        calledIds.push(base.id);
        return { ...base, permissions: { ...entry.permissions } };
      },
    });
    expect(emptyPage.total).toBe(0);
    expect(emptyPage.totalPages).toBe(1);
    expect(emptyPage.page).toBe(1);
    expect(emptyPage.items).toEqual([]);
    expect(calledIds).toEqual([]);
  });

  test("名单基础展示字段会剥离 username 中的双向文本控制字符，仅含控制字符时折叠为 undefined", async () => {
    whitelistRows.set(500_001, JSON.stringify({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: {
        firstName: "BidiUser",
        lastName: "",
        username: "\u202Eclean_handle\u2066\u200F\u2069",
      },
    }));
    whitelistRows.set(500_002, JSON.stringify({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: {
        firstName: "GhostBidi",
        lastName: "",
        username: "\u202E \u2066\u2069 ",
      },
    }));
    blocklistRows.set(500_003, JSON.stringify({
      blockedAt: "2026/11/10 00:00:00",
      meta: {
        firstName: "BlockedBidi",
        lastName: "",
        username: "\u200Eblocked_alias\u202C",
      },
    }));

    const wlPage = await listWhitelistEntries({ page: 1, pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE });
    expect(wlPage.items.find((item) => item.id === 500_001)?.username).toBe("clean_handle");
    expect(wlPage.items.find((item) => item.id === 500_002)?.username).toBeUndefined();

    const blPage = await listBlocklistEntries({ page: 1, pageSize: MINI_APP_IDENTITY_MAX_PAGE_SIZE });
    expect(blPage.items.find((item) => item.id === 500_003)?.username).toBe("blocked_alias");

    const searched = await listWhitelistEntries({ query: "@clean_handle" });
    expect(searched.items.map((item) => item.id)).toEqual([500_001]);
  });

  test("collectCursorPageSlice 完整覆盖多趟尾页夹紧、未夹紧游标耗尽越界、总数归零与游标不推进保护", async () => {
    // 1. 多趟扫描 + clampPage=true + 陈旧偏高 knownTotal：耗尽后按实际条数夹紧至末页。
    const pages: readonly (readonly number[])[] = [[1, 2, 3], [4, 5]];
    const clampedTail = await collectCursorPageSlice({
      requestedPage: 5,
      pageSize: 2,
      clampPage: true,
      readPage: async (cursor: number | null) => {
        if (cursor === null) return { items: pages[0]!, nextCursor: 3, done: false };
        return { items: pages[1]!, nextCursor: 5, done: true };
      },
      knownTotal: (): number => 20,
      compare: compareNumbersAscending,
    });
    expect(clampedTail).toEqual({
      items: [5],
      page: 3,
      pageSize: 2,
      total: 5,
      totalPages: 3,
      nextCursor: null,
      outOfRange: false,
    });

    // 2. clampPage=true 且多趟扫描实际条数为 0（首趟与末趟全被删除清空）：夹紧至第 1 页空切片。
    const emptied = await collectCursorPageSlice({
      requestedPage: 3,
      pageSize: 2,
      clampPage: true,
      readPage: async (cursor: number | null) =>
        cursor === null
          ? { items: [], nextCursor: 10, done: false }
          : { items: [], nextCursor: 10, done: true },
      knownTotal: (): number => 10,
      compare: compareNumbersAscending,
    });
    expect(emptied).toEqual({
      items: [],
      page: 1,
      pageSize: 2,
      total: 0,
      totalPages: 1,
      nextCursor: null,
      outOfRange: false,
    });

    // 3. clampPage=false：单趟越界、停滞游标耗尽越界、以及扫完多趟发现越界均返回 outOfRange=true。
    const singleOut = await collectCursorPageSlice({
      requestedPage: 3,
      pageSize: 2,
      clampPage: false,
      readPage: async () => ({ items: [1, 2], nextCursor: 2, done: true }),
      knownTotal: (): number => 2,
      compare: compareNumbersAscending,
    });
    expect(singleOut.outOfRange).toBeTrue();
    expect(singleOut.items).toEqual([]);

    let multiReadCount: number = 0;
    const stalledOut = await collectCursorPageSlice({
      requestedPage: 5,
      pageSize: 2,
      clampPage: false,
      readPage: async () => {
        multiReadCount += 1;
        return { items: [1, 2], nextCursor: 2, done: false };
      },
      knownTotal: (): number => 4,
      compare: compareNumbersAscending,
    });
    expect(stalledOut).toEqual({
      items: [],
      page: 5,
      pageSize: 2,
      total: 4,
      totalPages: 2,
      nextCursor: null,
      outOfRange: true,
    });
    expect(multiReadCount).toBe(2);

    const lateOut = await collectCursorPageSlice({
      requestedPage: 3,
      pageSize: 2,
      clampPage: false,
      readPage: async (cursor: number | null) =>
        cursor === null
          ? { items: [1, 2], nextCursor: 2, done: false }
          : { items: [3], nextCursor: 3, done: true },
      knownTotal: (): number => 8,
      compare: compareNumbersAscending,
    });
    expect(lateOut).toEqual({
      items: [],
      page: 3,
      pageSize: 2,
      total: 3,
      totalPages: 2,
      nextCursor: null,
      outOfRange: true,
    });

    // 4. 非推进游标（nextCursor <= cursor）与未耗尽时 total 抬升保护。
    const stalled = await collectCursorPageSlice({
      requestedPage: 2,
      pageSize: 2,
      clampPage: true,
      readPage: async (cursor: number | null) =>
        cursor === null
          ? { items: [1, 2], nextCursor: 2, done: false }
          : { items: [3], nextCursor: 2, done: false },
      knownTotal: (): number => 10,
      compare: compareNumbersAscending,
    });
    expect(stalled).toEqual({
      items: [3],
      page: 2,
      pageSize: 2,
      total: 3,
      totalPages: 2,
      nextCursor: null,
      outOfRange: false,
    });
  });
});
