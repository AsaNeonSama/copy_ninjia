/**
 * 连接级预编译读语句：结果与按 id 列表现拼的 `inArray` 查询逐行一致，
 * 同一连接上整套语句只 prepare 一次。
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inArray } from "drizzle-orm";
import { storageDatabaseHandle } from "../../packages/cache/workers/diskIO/storageDatabase";
import { DEFAULT_WHITELIST_PERMISSIONS } from "../../packages/consts/whitelist";
import {
  AD_PACK_BLACKLIST_READ_CHUNK_MAX_ENTRIES,
  IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES,
} from "../../packages/consts/identityStorage";
import { encodeChatQaData } from "../../packages/database/codec/chatQa";
import { encodeChatStateData } from "../../packages/database/codec/chatState";
import {
  encodeBlocklistEntryData,
  encodeWhitelistEntryData,
} from "../../packages/database/codec/identity";
import {
  readStoredAdPackBlacklistMatches,
  readStoredAdPackBlacklistPage,
} from "../../packages/database/interact/adPackBlacklist";
import { readStoredChatQaQuestions } from "../../packages/database/interact/chatQa";
import { readStoredChatStateIds } from "../../packages/database/interact/chatState";
import { closeStorageDatabase, openStorageDatabase } from "../../packages/database/interact/connection";
import {
  readStoredIdentityIdPage,
  readStoredIdentityPolicies,
} from "../../packages/database/interact/identityPolicy";
import { createStorageDatabase } from "../../packages/database/interact/migration";
import { prepareStorageDatabaseReader } from "../../packages/database/interact/reader";
import { readStoredTemporaryAdBypassActivities } from "../../packages/database/interact/temporaryAdBypass";
import {
  commitStorageDatabaseChanges,
  prepareStorageDatabaseWriter,
} from "../../packages/database/interact/transaction";
import { chatStates } from "../../packages/database/schema/chatState";
import { blocklistEntries, permissionList } from "../../packages/database/schema/identityPolicy";
import { jsonbTextProjection } from "../../packages/database/schema/jsonb";
import { temporaryAdBypassEntries } from "../../packages/database/schema/temporaryAdBypass";
import { requireStorageDatabaseReader } from "../../packages/workers/diskIO/storageDatabase/context";
import { chatStateOf } from "../helpers/chatState";
import type { StorageDatabase, StorageDatabaseChange, StorageDatabaseReader } from
  "../../packages/types/storageDatabase";
import type { TemporaryAdBypassGrantedActivity } from "../../packages/types/states/temporaryAdBypass";

/** 正负、大小量级都覆盖：用户 id、频道马甲 id 与接近安全整数的极值。 */
const WHITELIST_IDS: readonly number[] = [1, 7, 42, 777_000_001, -1_001_234_567_890, 9_007_199_254_740_000];
const BLOCKLIST_IDS: readonly number[] = [2, 11, 12, 888_000_002, -1_009_876_543_210];
const BYPASS_IDS: readonly number[] = [3, 21, 22, 999_000_003];
const CHAT_IDS: readonly number[] = [-1_001, -1_002, -1_003];
const ABSENT_IDS: readonly number[] = [5, 6, -77, 123_456_789];

let temporaryRoot: string;
let databasePath: string;
let database: StorageDatabase;

function bypassActivity(id: number): TemporaryAdBypassGrantedActivity & { readonly id: number } {
  return {
    id, adBypass: true, adBypassGrantedAt: 1_000,
    qualifiedDays: 1, sendCount: 8 + (id % 5), countedAt: 3_000, qualifiedAt: 2_000,
  };
}

function policyChanges(
  ids: readonly number[],
  encode: (id: number) => string
): ReadonlyMap<number, StorageDatabaseChange> {
  return new Map(ids.map((id: number): [number, StorageDatabaseChange] => [id, { data: encode(id) }]));
}

beforeEach((): void => {
  temporaryRoot = mkdtempSync(join(tmpdir(), "copy-ninjia-storage-reader-"));
  databasePath = join(temporaryRoot, "storage.sqlite");
  createStorageDatabase(databasePath);
  database = openStorageDatabase({ path: databasePath });
  commitStorageDatabaseChanges(prepareStorageDatabaseWriter(database), {
    whitelist: policyChanges(WHITELIST_IDS, (id: number): string => encodeWhitelistEntryData({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: `白${id}`, lastName: "", username: `w${Math.abs(id)}` },
    })),
    blocklist: policyChanges(BLOCKLIST_IDS, (id: number): string => encodeBlocklistEntryData({
      meta: { firstName: `黑${id}`, lastName: "", username: `b${Math.abs(id)}` },
      blockedAt: "2026/01/01 00:00:00",
    })),
    temporaryAdBypass: new Map(BYPASS_IDS.map((id: number) => [id, { activity: bypassActivity(id), revision: 1 }])),
    removals: new Map(),
    chatStates: new Map(CHAT_IDS.map((chatId: number): [number, StorageDatabaseChange] =>
      [chatId, { data: encodeChatStateData(chatStateOf({ isAIChatEnabled: true })) }])),
    chatQa: new Map([
      [-1_001, new Map<string, StorageDatabaseChange>([
        ["怎么入群？", { data: encodeChatQaData("看置顶", "test:chat_qa") }],
        ["怎么退群？", { data: encodeChatQaData("点退出", "test:chat_qa") }],
      ])],
      [-1_002, new Map<string, StorageDatabaseChange>([
        ["怎么入群？", { data: encodeChatQaData("另一群答案", "test:chat_qa") }],
      ])],
    ]),
    adPackBlacklists: {
      sticker: new Map([
        ["StickerSpam_1", { blacklisted: true }],
        ["StickerSpam_2", { blacklisted: true }],
        ["StickerSpam_3", { blacklisted: true }],
      ]),
      emoji: new Map([
        ["EmojiSpam_1", { blacklisted: true }],
        ["EmojiSpam_2", { blacklisted: true }],
      ]),
    },
    aiContexts: new Map(),
  });
});

afterEach((): void => {
  storageDatabaseHandle.current = null;
  closeStorageDatabase(database);
  rmSync(temporaryRoot, { recursive: true, force: true });
});

/** 被测 id 批次：命中、缺失、重复、乱序与混合。 */
function idBatches(stored: readonly number[]): readonly (readonly number[])[] {
  return [
    stored,
    [...stored].reverse(),
    ABSENT_IDS,
    [stored[0]!, stored[0]!, ...ABSENT_IDS, ...stored],
    [stored[stored.length - 1]!],
    [ABSENT_IDS[0]!],
  ];
}

describe("database/interact/reader 预编译读语句", () => {
  test("名单批量读取与 inArray 现拼查询逐行一致", () => {
    const reader: StorageDatabaseReader = prepareStorageDatabaseReader(database);
    for (const ids of idBatches(WHITELIST_IDS)) {
      expect(readStoredIdentityPolicies(reader, "whitelist", ids)).toEqual(database
        .select({ id: permissionList.id, data: jsonbTextProjection(permissionList.data) })
        .from(permissionList).where(inArray(permissionList.id, [...ids])).all());
    }
    for (const ids of idBatches(BLOCKLIST_IDS)) {
      expect(readStoredIdentityPolicies(reader, "blocklist", ids)).toEqual(database
        .select({ id: blocklistEntries.id, data: jsonbTextProjection(blocklistEntries.data) })
        .from(blocklistEntries).where(inArray(blocklistEntries.id, [...ids])).all());
    }
  });

  test("临时免检批量读取与 inArray 现拼查询逐行一致", () => {
    const reader: StorageDatabaseReader = prepareStorageDatabaseReader(database);
    for (const ids of idBatches(BYPASS_IDS)) {
      expect(readStoredTemporaryAdBypassActivities(reader, ids)).toEqual(database.select()
        .from(temporaryAdBypassEntries).where(inArray(temporaryAdBypassEntries.id, [...ids])).all());
    }
  });

  test("满批次上限的 id 列表照常读取", () => {
    const reader: StorageDatabaseReader = prepareStorageDatabaseReader(database);
    const ids: number[] = Array.from(
      { length: IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES },
      (_unused: unknown, index: number): number => index + 1
    );
    expect(readStoredIdentityPolicies(reader, "whitelist", ids).map((row: { id: number }): number => row.id))
      .toEqual(WHITELIST_IDS.filter((id: number): boolean => id >= 1 && id <= ids.length));
  });

  test("群状态主键读取与整表查询一致", () => {
    expect(readStoredChatStateIds(prepareStorageDatabaseReader(database)))
      .toEqual(database.select({ chatId: chatStates.chatId }).from(chatStates).all());
  });

  test("广告包黑名单单键与批量预编译读取准确命中对应种类", () => {
    const reader: StorageDatabaseReader = prepareStorageDatabaseReader(database);
    expect(readStoredAdPackBlacklistMatches(reader, "sticker", [])).toEqual([]);
    expect(readStoredAdPackBlacklistMatches(reader, "sticker", ["StickerSpam_1"])).toEqual([
      "StickerSpam_1",
    ]);
    expect(readStoredAdPackBlacklistMatches(reader, "sticker", ["EmojiSpam_1"])).toEqual([]);
    expect(
      [...readStoredAdPackBlacklistMatches(reader, "sticker", [
        "StickerSpam_2",
        "MissingPack",
        "StickerSpam_1",
        "EmojiSpam_1",
      ])].sort()
    ).toEqual(["StickerSpam_1", "StickerSpam_2"]);
    expect(
      readStoredAdPackBlacklistMatches(reader, "emoji", ["EmojiSpam_1", "StickerSpam_1"])
    ).toEqual(["EmojiSpam_1"]);

    const maxPacks: readonly string[] = Array.from(
      { length: AD_PACK_BLACKLIST_READ_CHUNK_MAX_ENTRIES },
      (_unused: unknown, index: number): string => index === 0 ? "StickerSpam_1" : `MissingPack_${index}`
    );
    expect(readStoredAdPackBlacklistMatches(reader, "sticker", maxPacks)).toEqual(["StickerSpam_1"]);
    expect((): readonly string[] => readStoredAdPackBlacklistMatches(
      reader,
      "sticker",
      [...maxPacks, "OverflowPack"]
    )).toThrow(`Ad pack blacklist reads accept at most ${AD_PACK_BLACKLIST_READ_CHUNK_MAX_ENTRIES} packs.`);
  });

  test("Worker 连接上整套读语句只 prepare 一次，之后每次读取复用", () => {
    storageDatabaseHandle.current = database;
    const prepare = spyOn(database.$client, "prepare");
    try {
      const first: StorageDatabaseReader = requireStorageDatabaseReader();
      const preparedCount: number = prepare.mock.calls.length;
      expect(preparedCount).toBeGreaterThan(0);
      for (let round: number = 0; round < 3; round++) {
        expect(requireStorageDatabaseReader()).toBe(first);
        readStoredIdentityPolicies(first, "whitelist", WHITELIST_IDS);
        readStoredIdentityPolicies(first, "whitelist", [WHITELIST_IDS[0]!]);
        readStoredIdentityPolicies(first, "blocklist", BLOCKLIST_IDS);
        readStoredIdentityPolicies(first, "blocklist", [BLOCKLIST_IDS[0]!]);
        readStoredTemporaryAdBypassActivities(first, BYPASS_IDS);
        readStoredTemporaryAdBypassActivities(first, [BYPASS_IDS[0]!]);
        readStoredChatStateIds(first);
        readStoredAdPackBlacklistMatches(first, "sticker", ["StickerSpam_1"]);
        readStoredAdPackBlacklistMatches(first, "sticker", ["StickerSpam_1", "StickerSpam_2"]);
        readStoredIdentityIdPage(first, "whitelist", { afterId: null, limit: 2 });
        readStoredIdentityIdPage(first, "whitelist", { afterId: 1, limit: 2 });
        readStoredIdentityIdPage(first, "blocklist", { afterId: null, limit: 2 });
        readStoredIdentityIdPage(first, "blocklist", { afterId: 2, limit: 2 });
        readStoredAdPackBlacklistPage(first, "sticker", { afterPack: null, limit: 2 });
        readStoredAdPackBlacklistPage(first, "sticker", { afterPack: "StickerSpam_1", limit: 2 });
        readStoredChatQaQuestions(first, -1_001);
      }
      expect(prepare.mock.calls.length).toBe(preparedCount);
    } finally {
      prepare.mockRestore();
    }
  });

  test("分页与群问答预编译语句覆盖游标边界、空页与连接关闭重开", () => {
    const sortedWhitelist: readonly number[] = [...WHITELIST_IDS].sort((a: number, b: number): number => a - b);
    const sortedBlocklist: readonly number[] = [...BLOCKLIST_IDS].sort((a: number, b: number): number => a - b);
    const reader: StorageDatabaseReader = prepareStorageDatabaseReader(database);

    expect(readStoredIdentityIdPage(reader, "whitelist", { afterId: null, limit: 2 }))
      .toEqual(sortedWhitelist.slice(0, 2));
    expect(readStoredIdentityIdPage(reader, "whitelist", { afterId: sortedWhitelist[1]!, limit: 3 }))
      .toEqual(sortedWhitelist.slice(2, 5));
    expect(readStoredIdentityIdPage(reader, "whitelist", { afterId: sortedWhitelist[sortedWhitelist.length - 1]!, limit: 2 }))
      .toEqual([]);
    expect(readStoredIdentityIdPage(reader, "whitelist", { afterId: null, limit: 0 })).toEqual([]);
    expect(readStoredIdentityIdPage(reader, "blocklist", { afterId: null, limit: 2 }))
      .toEqual(sortedBlocklist.slice(0, 2));
    expect(readStoredIdentityIdPage(reader, "blocklist", { afterId: sortedBlocklist[1]!, limit: 10 }))
      .toEqual(sortedBlocklist.slice(2));
    expect(readStoredIdentityIdPage(reader, "blocklist", { afterId: sortedBlocklist[sortedBlocklist.length - 1]!, limit: 2 }))
      .toEqual([]);

    expect(readStoredAdPackBlacklistPage(reader, "sticker", { afterPack: null, limit: 2 }))
      .toEqual(["StickerSpam_1", "StickerSpam_2"]);
    expect(readStoredAdPackBlacklistPage(reader, "sticker", { afterPack: "StickerSpam_2", limit: 2 }))
      .toEqual(["StickerSpam_3"]);
    expect(readStoredAdPackBlacklistPage(reader, "sticker", { afterPack: "StickerSpam_3", limit: 2 }))
      .toEqual([]);
    expect(readStoredAdPackBlacklistPage(reader, "emoji", { afterPack: null, limit: 1 }))
      .toEqual(["EmojiSpam_1"]);
    expect(readStoredAdPackBlacklistPage(reader, "emoji", { afterPack: "EmojiSpam_1", limit: 5 }))
      .toEqual(["EmojiSpam_2"]);
    expect(readStoredAdPackBlacklistPage(reader, "emoji", { afterPack: null, limit: 0 }))
      .toEqual([]);

    expect(readStoredChatQaQuestions(reader, -1_001).map((row: { q: string }): string => row.q).sort())
      .toEqual(["怎么入群？", "怎么退群？"].sort());
    expect(readStoredChatQaQuestions(reader, -1_002)).toEqual([{ q: "怎么入群？" }]);
    expect(readStoredChatQaQuestions(reader, -9_999)).toEqual([]);

    // 验证新连接重新 prepare 后同样可用，旧连接上的缓存不串用。
    storageDatabaseHandle.current = database;
    const oldWorkerReader: StorageDatabaseReader = requireStorageDatabaseReader();
    closeStorageDatabase(database);
    database = openStorageDatabase({ path: databasePath });
    storageDatabaseHandle.current = database;
    const newWorkerReader: StorageDatabaseReader = requireStorageDatabaseReader();
    expect(newWorkerReader).not.toBe(oldWorkerReader);
    expect(readStoredIdentityIdPage(newWorkerReader, "whitelist", { afterId: null, limit: 10 }))
      .toEqual(sortedWhitelist);
    expect(readStoredAdPackBlacklistPage(newWorkerReader, "sticker", { afterPack: "StickerSpam_1", limit: 10 }))
      .toEqual(["StickerSpam_2", "StickerSpam_3"]);
    expect(readStoredChatQaQuestions(newWorkerReader, -1_002)).toEqual([{ q: "怎么入群？" }]);
  });

  test("分页与群问答预编译语句的查询计划走主键索引查找", () => {
    const plans: readonly string[] = [
      "SELECT id FROM permission_list WHERE id > ?1 ORDER BY id ASC LIMIT ?2",
      "SELECT id FROM blocklist_entries WHERE id > ?1 ORDER BY id ASC LIMIT ?2",
      "SELECT pack FROM ad_pack_blacklists WHERE kind = ?1 AND pack > ?2 ORDER BY pack ASC LIMIT ?3",
      "SELECT q FROM chat_qa WHERE chat_id = ?1",
    ].map((query: string): string =>
      database.$client
        .query<{ readonly detail: string }, []>(`EXPLAIN QUERY PLAN ${query}`)
        .all()
        .map((row: { readonly detail: string }): string => row.detail)
        .join(" | ")
    );
    for (const detail of plans) {
      expect(detail).toContain("SEARCH");
      expect(detail).not.toContain("USE TEMP B-TREE");
    }
  });
});
