/**
 * Mini App API 服务端路由安全与分页边界加固测试：
 * - 搜索路径只读查询 Bot 发送者缓存，仅对最终分页 `items` 切片执行回填，避免全表扫描驱逐活跃群成员缓存；
 * - 白名单/黑名单列表 `query` 超出 `MINI_APP_IDENTITY_QUERY_MAX_LENGTH` 时返回 `400 INVALID_IDENTITY_PARAMS`；
 * - 分页在 `knownTotal` 滞后时补 `+1` 哨兵、表缩容时按 `scanned` 收紧 `total`、非单调 `nextCursor <= cursor` 及时终止；
 * - `setProxySendTarget` 串行化且先持久化旧目标再置位新目标，旧目标持久化失败或本群 `/init` 关闭时无双群脏态；
 * - `setBlocklistEntryMembership` 捕获写前/扇出异常返回 `BLOCKLIST_PERSIST_FAILED`，`handleMiniAppSharedMessage` 异常时仍记录完成态事件。
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Message } from "grammy/types";
import { BLOCKLIST_SWEEP_PAGE_SIZE } from "../../packages/consts/identityStorage";
import { MINI_APP_IDENTITY_QUERY_MAX_LENGTH } from "../../packages/consts/miniApp/features";
import { MINI_APP_DEFAULT_HOST } from "../../packages/consts/miniApp/http";
import { DEFAULT_WHITELIST_PERMISSIONS } from "../../packages/consts/whitelist";
import type { InstalledTelegramApi } from "../../packages/types/telegramWorker";
import { botPermissions } from "../helpers/botPermissions";
import {
  installMiniAppTestDiskIOMock,
  miniAppTestJoinLogState,
  miniAppTestWhitelistRows as whitelistRows,
  readIdentityIdPageMock,
  resetMiniAppTestDiskIOState,
} from "../helpers/miniAppInitData";

installMiniAppTestDiskIOMock();

const { blocklistSweepState } = await import("../../packages/cache/main/blocklist");
const { resetChatStateCache } = await import("../../packages/cache/main/chatState");
const {
  identityEntryCounts,
  resetIdentityStorageCache,
} = await import("../../packages/cache/main/identityStorage");
const {
  miniAppCompletedPickerResults,
  miniAppPendingPickers,
} = await import("../../packages/cache/main/miniApp");
const {
  identityById,
  senderUsernameCache,
  userCache,
} = await import("../../packages/cache/main/senderIdentity");
const { telegramApiState } = await import("../../packages/cache/perThread/telegramApi");
const { SUPER_ADMIN_USER_ID } = await import("../../packages/config/bot");
const { getChatState, getOrCreateChatState } = await import(
  "../../packages/infra/chatStateStorage"
);
const { logger } = await import("../../packages/infra/logger");
const {
  handleGetBlocklistRoute,
  handleGetWhitelistRoute,
} = await import("../../packages/mini-app-api-server/handlers/identities");
const { handleMiniAppSharedMessage } = await import(
  "../../packages/mini-app-api-server/picker/sharedMessage"
);
const { resolveSafeClientIp } = await import(
  "../../packages/mini-app-api-server/libs/request"
);
const { setManagedChatFeature } = await import(
  "../../packages/mini-app-api-server/view/chats/toggle"
);
const { setBlocklistEntryMembership } = await import(
  "../../packages/mini-app-api-server/view/identities/blocklist"
);
const { listWhitelistEntries } = await import(
  "../../packages/mini-app-api-server/view/identities/whitelist"
);

let loggerErrorSpy: ReturnType<typeof spyOn<typeof logger, "error">>;

beforeEach((): void => {
  loggerErrorSpy = spyOn(logger, "error").mockImplementation((): void => {});
});

afterEach((): void => {
  loggerErrorSpy.mockRestore();
  miniAppTestJoinLogState.onFlushDiskIODomain = undefined;
  resetMiniAppTestDiskIOState();
  resetIdentityStorageCache();
  resetChatStateCache();
  blocklistSweepState.clear();
  userCache.clear();
  senderUsernameCache.clear();
  identityById.clear();
  miniAppPendingPickers.clear();
  miniAppCompletedPickerResults.clear();
  telegramApiState.current = null;
});

describe("Mini App 服务端路由安全与分页边界加固", () => {
  test("搜索仅只读读取 Bot 缓存并只为最终分页切片回填，且列表接口拒绝超长 query", async () => {
    for (let i: number = 1; i <= 25; i += 1) {
      whitelistRows.set(500_000 + i, JSON.stringify({
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: `SearchHit${i}`, lastName: "", username: `hit_user_${i}` },
      }));
    }
    for (let i: number = 1; i <= 10; i += 1) {
      whitelistRows.set(600_000 + i, JSON.stringify({
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: `OtherRow${i}`, lastName: "", username: `other_user_${i}` },
      }));
    }

    const page = await listWhitelistEntries({ query: "SearchHit", page: 2, pageSize: 5 });
    expect(page.items.map((item): number => item.id)).toEqual([
      500_006, 500_007, 500_008, 500_009, 500_010,
    ]);
    // 非命中条目与非当页命中条目绝不写入 Bot 发送者缓存。
    expect(userCache.size).toBe(5);
    expect(identityById.has(500_001)).toBeFalse();
    expect(identityById.has(600_001)).toBeFalse();
    for (const id of [500_006, 500_007, 500_008, 500_009, 500_010]) {
      expect(identityById.has(id)).toBeTrue();
    }

    // 超长 query 返回 400 INVALID_IDENTITY_PARAMS。
    const tooLongQuery: string = "a".repeat(MINI_APP_IDENTITY_QUERY_MAX_LENGTH + 1);
    const wlRes: Response = await handleGetWhitelistRoute(
      new URL(`https://example.test/api/identities/whitelist?query=${tooLongQuery}`)
    );
    expect(wlRes.status).toBe(400);
    expect(await wlRes.json()).toEqual({ error: "INVALID_IDENTITY_PARAMS" });

    const blRes: Response = await handleGetBlocklistRoute(
      new URL(`https://example.test/api/identities/blocklist?q=${tooLongQuery}`)
    );
    expect(blRes.status).toBe(400);
    expect(await blRes.json()).toEqual({ error: "INVALID_IDENTITY_PARAMS" });
  });

  test("分页在 knownTotal 滞后时补 +1 哨兵、表缩容时收紧 total、非单调游标立即停止", async () => {
    const firstChunkCount: number = BLOCKLIST_SWEEP_PAGE_SIZE;
    const secondChunkCount: number = 10;
    for (let i: number = 1; i <= firstChunkCount + secondChunkCount; i += 1) {
      whitelistRows.set(700_000 + i, JSON.stringify({
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: `Row${i}`, lastName: "", username: "" },
      }));
    }
    const firstChunkIds: number[] = Array.from(
      { length: firstChunkCount },
      (_v: unknown, idx: number): number => 700_001 + idx
    );
    const secondChunkIds: number[] = Array.from(
      { length: secondChunkCount },
      (_v: unknown, idx: number): number => 700_001 + firstChunkCount + idx
    );
    const pageSize: number = 20;
    const firstNextPage: number = Math.floor(firstChunkCount / pageSize) + 1;

    // 1. firstSweep.done=false 且 knownTotal 滞后等于首页条数：
    //    (a) 请求超出滞后 knownTotal 的真实末页时不提前夹紧，沿游标扫描后返回真实页码与条目；
    //    (b) 游标仍未耗尽时按 scanned + 1 哨兵抬升 total 并返回下一页续读游标。
    identityEntryCounts.whitelist = firstChunkCount;
    readIdentityIdPageMock.mockImplementationOnce(async () => ({
      ids: firstChunkIds,
      nextCursor: firstChunkIds[firstChunkIds.length - 1]!,
      done: false,
    })).mockImplementationOnce(async () => ({
      ids: secondChunkIds,
      nextCursor: secondChunkIds[secondChunkIds.length - 1]!,
      done: true,
    }));
    const laggedNextPage = await listWhitelistEntries({
      page: firstNextPage + 1,
      pageSize,
    });
    expect(laggedNextPage.page).toBe(firstNextPage + 1);
    expect(laggedNextPage.total).toBe(firstChunkCount + secondChunkCount);
    expect(laggedNextPage.totalPages).toBe(firstNextPage + 1);
    expect(laggedNextPage.items.map((item): number => item.id)).toEqual(
      secondChunkIds.slice(-2)
    );
    expect(laggedNextPage.nextAfterId).toBeNull();

    const fullSecondChunkIds: number[] = Array.from(
      { length: firstChunkCount },
      (_v: unknown, idx: number): number => 700_001 + firstChunkCount + idx
    );
    identityEntryCounts.whitelist = firstChunkCount;
    readIdentityIdPageMock.mockImplementationOnce(async () => ({
      ids: firstChunkIds,
      nextCursor: firstChunkIds[firstChunkIds.length - 1]!,
      done: false,
    })).mockImplementationOnce(async () => ({
      ids: fullSecondChunkIds,
      nextCursor: fullSecondChunkIds[fullSecondChunkIds.length - 1]!,
      done: false,
    }));
    const laggedSentinelPage = await listWhitelistEntries({
      page: firstNextPage,
      pageSize,
    });
    expect(laggedSentinelPage.page).toBe(firstNextPage);
    expect(laggedSentinelPage.total).toBe(firstChunkCount * 2 + 1);
    expect(laggedSentinelPage.totalPages).toBe(Math.ceil((firstChunkCount * 2 + 1) / pageSize));
    expect(laggedSentinelPage.nextAfterId).toBe(
      laggedSentinelPage.items[laggedSentinelPage.items.length - 1]!.id
    );

    // 2. 表缩容：knownTotal 虚高，实际两块共 firstChunkCount + 7 条，请求远超大页码时夹紧至真实末页且不返回空页。
    const shrunkSecondChunk: number[] = secondChunkIds.slice(0, 7);
    const shrunkTotal: number = firstChunkCount + shrunkSecondChunk.length;
    const expectedShrunkPages: number = Math.ceil(shrunkTotal / pageSize);
    identityEntryCounts.whitelist = firstChunkCount + 500;
    readIdentityIdPageMock.mockImplementationOnce(async () => ({
      ids: firstChunkIds,
      nextCursor: firstChunkIds[firstChunkIds.length - 1]!,
      done: false,
    })).mockImplementationOnce(async () => ({
      ids: shrunkSecondChunk,
      nextCursor: shrunkSecondChunk[shrunkSecondChunk.length - 1]!,
      done: true,
    }));
    const shrunkPage = await listWhitelistEntries({ page: expectedShrunkPages + 5, pageSize });
    expect(shrunkPage.total).toBe(shrunkTotal);
    expect(shrunkPage.totalPages).toBe(expectedShrunkPages);
    expect(shrunkPage.page).toBe(expectedShrunkPages);
    expect(shrunkPage.items.length).toBeGreaterThan(0);
    expect(shrunkPage.nextAfterId).toBeNull();

    // 3. firstSweep.done=true 且 knownTotal 虚高时按真实条数收紧 total。
    identityEntryCounts.whitelist = 50;
    readIdentityIdPageMock.mockImplementationOnce(async () => ({
      ids: [700_001, 700_002, 700_003],
      nextCursor: 700_003,
      done: true,
    }));
    const singleShrunk = await listWhitelistEntries({ page: 3, pageSize: 5 });
    expect(singleShrunk.total).toBe(3);
    expect(singleShrunk.totalPages).toBe(1);
    expect(singleShrunk.page).toBe(1);
    expect(singleShrunk.items.map((item): number => item.id)).toEqual([700_001, 700_002, 700_003]);

    // 4. 非单调游标（nextCursor <= cursor）在搜索与分页循环中均安全终止不死循环。
    const identityStorageMod = await import("../../packages/infra/identityStorage");
    let nonMonotonicCalls: number = 0;
    const sweepSpy = spyOn(identityStorageMod, "readIdentitySweepPage").mockImplementation(
      async () => {
        nonMonotonicCalls += 1;
        return {
          ids: [700_001],
          nextCursor: 700_001,
          done: false,
        };
      }
    );
    try {
      const safeSearch = await listWhitelistEntries({ query: "Row1", page: 1, pageSize: 5 });
      expect(safeSearch.items.length).toBeGreaterThanOrEqual(1);
      expect(nonMonotonicCalls).toBe(2);
    } finally {
      sweepSpy.mockRestore();
    }
  });

  test("setProxySendTarget 先持久化旧目标再置位新目标并串行化并发切换，不留下双群脏态", async () => {
    const chatA: number = -1_009_400_001;
    const chatB: number = -1_009_400_002;
    const chatC: number = -1_009_400_003;
    for (const cid of [chatA, chatB, chatC]) {
      const state = getOrCreateChatState(cid);
      state.isInitEnabled = true;
      state.title = `Chat ${cid}`;
    }
    getOrCreateChatState(chatA).isProxySendEnabled = true;

    // 1. 持久化旧目标期间新目标尚未置位；若旧目标落盘抛错，新目标保持 false 无双群脏态。
    let observedNewTargetDuringOldFlush: boolean | undefined;
    miniAppTestJoinLogState.onFlushDiskIODomain = (): void => {
      observedNewTargetDuringOldFlush = getChatState(chatB).isProxySendEnabled;
      throw new Error("disk flush failed for old target");
    };
    await expect(
      setManagedChatFeature({ chatId: chatB, feature: "proxySend", enabled: true })
    ).rejects.toThrow("disk flush failed for old target");
    expect(observedNewTargetDuringOldFlush).toBeFalse();
    expect(getChatState(chatB).isProxySendEnabled).toBeFalse();

    // 2. 并发切换 B 与 C：串行化执行后有且仅有一个群保持 isProxySendEnabled=true。
    miniAppTestJoinLogState.onFlushDiskIODomain = undefined;
    getOrCreateChatState(chatA).isProxySendEnabled = true;
    const settled = await Promise.allSettled([
      setManagedChatFeature({ chatId: chatB, feature: "proxySend", enabled: true }),
      setManagedChatFeature({ chatId: chatC, feature: "proxySend", enabled: true }),
    ]);
    expect(settled[0].status === "fulfilled" && settled[0].value.ok).toBeTrue();
    expect(settled[1].status === "fulfilled" && settled[1].value.ok).toBeTrue();
    const enabledTargets: number[] = [chatA, chatB, chatC].filter(
      (cid: number): boolean => getChatState(cid).isProxySendEnabled === true
    );
    expect(enabledTargets).toEqual([chatC]);
  });

  test("黑名单成员变更捕获异常返回 BLOCKLIST_PERSIST_FAILED，选择器批处理异常时仍写入终态事件", async () => {
    const managedChatId: number = -1_009_400_099;
    const chatState = getOrCreateChatState(managedChatId);
    chatState.isInitEnabled = true;
    chatState.botPermissions = botPermissions({ canRestrictMembers: true });

    // 模拟跨群封禁调用内部意外抛错（通过破坏 managedChat 的 banChatMember 之外路径或预取/解析异常）。
    const crossChat = await import("../../packages/infra/blocklist/crossChatBan");
    const banSpy = spyOn(crossChat, "banBlockedIdentityInManagedChats").mockImplementationOnce(
      async (): Promise<number> => {
        throw new Error("unexpected fan-out crash");
      }
    );
    try {
      const result = await setBlocklistEntryMembership({
        id: 88_123,
        enabled: true,
        meta: { firstName: "CrashTarget", lastName: "", username: "" },
      });
      expect(result).toEqual({
        ok: false,
        changed: false,
        id: 88_123,
        message: "BLOCKLIST_PERSIST_FAILED",
      });
    } finally {
      banSpy.mockRestore();
    }

    // 选择器处理：单条目标导入抛出意外异常时仍写入完成态事件供前端轮询结束，不会永久挂死。
    const requestId: number = 99_777;
    miniAppPendingPickers.set(requestId, {
      requestId,
      preparedButtonId: "btn-99777",
      targetList: "blocklist",
      subjectKind: "users",
      createdAt: Date.now(),
    });
    const metadataMod = await import("../../packages/mini-app-api-server/view/identities/metadata");
    const cacheMetaSpy = spyOn(metadataMod, "cacheIdentityMetadataInBot").mockImplementationOnce(
      (): void => {
        throw new Error("unexpected metadata write failure");
      }
    );
    try {
      telegramApiState.current = {
        banChatMember: async (): Promise<boolean> => true,
      } as unknown as InstalledTelegramApi;
      const sharedMessage: Message = {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
        from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
        users_shared: {
          request_id: requestId,
          users: [
            { user_id: 88_201, first_name: "Broken" },
            { user_id: 88_202, first_name: "Healthy" },
          ],
        },
      } as unknown as Message;

      const event = await handleMiniAppSharedMessage(sharedMessage);
      expect(event).not.toBeNull();
      expect(miniAppPendingPickers.has(requestId)).toBeFalse();
      expect(miniAppCompletedPickerResults.get(requestId)).toEqual(event!);
      expect(event!.skippedIds).toContain(88_201);
      expect(event!.addedIds).toContain(88_202);
    } finally {
      cacheMetaSpy.mockRestore();
    }
  });

  test("resolveSafeClientIp 严格拒绝前导零 IPv4、非规范回环/未指定 IPv6 与畸形 ::ffff: 写法，并规范化合法十六进制 IPv4-mapped IPv6", () => {
    const req = (value: string): Request =>
      new Request("https://mini.example/api/status", {
        headers: { "cf-connecting-ip": value },
      });

    for (const bad of [
      "00.0.0.0",
      "000.0.0.0",
      "0.0.0.00",
      "::0:1",
      "0::1",
      "::0001",
      "::0.0.0.1",
      "::0",
      "0::0",
      "::0.0.0.0",
      "0:0:0:0:0:ffff:127.0.0.1",
      "::ffff:2001:db8::1",
      "::ffff: 1.2.3.4",
      "::ffff:2001:db8:0:0:0:0:0:1",
    ]) {
      expect(resolveSafeClientIp(req(bad))).toBe(MINI_APP_DEFAULT_HOST);
    }

    expect(resolveSafeClientIp(req("::ffff:c000:280"))).toBe("192.0.2.128");
    expect(resolveSafeClientIp(req("::ffff:198.51.100.7"))).toBe("198.51.100.7");
    expect(resolveSafeClientIp(req("[2001:db8::42]:8443"))).toBe("2001:db8::42");
  });
});
