import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import { chatStates } from "../../../packages/database/schema/chatState";
import { blocklistEntries, permissionList } from "../../../packages/database/schema/identityPolicy";
import { pendingBlockedRemovals } from "../../../packages/database/schema/pendingRemoval";
import { temporaryAdBypassEntries } from "../../../packages/database/schema/temporaryAdBypass";
import {
  BLOCKLIST_REMOVAL_HYDRATION_PAGE_SIZE,
  BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES,
} from "../../../packages/consts/antiRaid/blocklist";
import {
  IDENTITY_DATABASE_DIRECTORY_MODE,
  IDENTITY_DATABASE_FILE_MODE,
  IDENTITY_WRITE_BATCH_MAX_ENTRIES,
} from "../../../packages/consts/identityStorage";
import { STATE_MANAGED_CHAT_LIMIT } from "../../../packages/consts/storage";
import {
  DATABASE_DIR,
  IDENTITY_DATABASE_PATH,
} from "../../../packages/consts/paths";
import {
  clearStorageBusinessTables,
  seedStorageDatabase,
} from "../../../scripts/fixtures/storageDatabase";
import { putIdentityPolicyRow } from "../../helpers/identityPolicyRows";
import {
  readStorageDatabasePendingRemovalPage,
} from "../../../packages/database/interact/inspection";
import {
  closeStorageDatabase,
  openStorageDatabase,
} from "../../../packages/database/interact/connection";
import { encodeChatStateData } from "../../../packages/database/codec/chatState";
import type {
  StorageDatabase,
  StoredPendingRemovalStartupRow,
} from "../../../packages/types/storageDatabase";
import {
  encodeBlocklistEntryData,
  encodePendingBlockedRemovalData,
} from "../../../packages/database/codec/identity";
import {
  pendingBlocklistWrites,
  pendingChatStateWrites,
  pendingRemovalWrites,
  pendingTemporaryAdBypassWrites,
  pendingWhitelistWrites,
  rejectedStorageDomains,
  removalRowTargets,
  resetStorageDatabaseCache,
  storagePendingBudgets,
} from "../../../packages/cache/workers/diskIO/storageDatabase";
import { handleTemporaryAdBypassWrite } from
  "../../../packages/workers/diskIO/storageDatabase/temporaryAdBypass";
import { handleChatStateWrite } from
  "../../../packages/workers/diskIO/storageDatabase/chatState";
import { flushStorageDatabase } from
  "../../../packages/workers/diskIO/storageDatabase/flush";
import { setStorageFlushHold } from
  "../../../packages/workers/diskIO/storageDatabase/flushHold";
import {
  hydrateStorageDatabase,
  whitelistWrite,
} from "../../helpers/storageDatabaseHydration";
import {
  handleIdentityPolicyWrite,
  readIdentityPolicies,
} from "../../../packages/workers/diskIO/storageDatabase/identityPolicy";
import { handleBlocklistRemovalWrite } from
  "../../../packages/workers/diskIO/storageDatabase/pendingRemoval";
import type { PendingBlockedRemoval } from "../../../packages/types/blocklist";
import type {
  BlocklistRemovalWriteDiskMessage,
  ChatStateWriteDiskMessage,
  IdentityStoragePersistedReply,
  IdentityPolicyWriteDiskMessage,
  TemporaryAdBypassWriteDiskMessage,
} from "../../../packages/types/diskIO";
import { chatStateOf } from "../../helpers/chatState";

const META: Readonly<{ firstName: string; lastName: string; username: string }> = {
  firstName: "本天才才不是雑魚喵~",
  lastName: "",
  username: "copy_ninjia_bot",
};
const acknowledgements: IdentityStoragePersistedReply[] = [];
/** 诊断文案里的表名，取自 Drizzle schema 定义。 */
const PERMISSION_LIST_TABLE: string = getTableName(permissionList);
const BLOCKLIST_ENTRIES_TABLE: string = getTableName(blocklistEntries);
const TEMPORARY_AD_BYPASS_TABLE: string = getTableName(temporaryAdBypassEntries);
const PENDING_REMOVALS_TABLE: string = getTableName(pendingBlockedRemovals);
const CHAT_STATES_TABLE: string = getTableName(chatStates);

function reply(value: IdentityStoragePersistedReply): void {
  acknowledgements.push(value);
}

function clearBusinessTables(): void {
  resetStorageDatabaseCache();
  const database: StorageDatabase = openStorageDatabase({ path: IDENTITY_DATABASE_PATH });
  clearStorageBusinessTables(database);
  closeStorageDatabase(database);
}

function blocklistWrite(id: number, revision: number): IdentityPolicyWriteDiskMessage {
  return {
    type: "identityPolicyWrite",
    table: "blocklist",
    id,
    data: encodeBlocklistEntryData({
      blockedAt: "2026/08/11 00:00:00",
      meta: META,
    }),
    revision,
  };
}

function removal(removalId: number, userIds: readonly number[] = [7]): PendingBlockedRemoval {
  return {
    params: {
      chatId: -1001,
      probeMembership: false,
      userIds: [...userIds],
      removalId,
    },
    createdAt: 1_000,
    attempts: 0,
    lastFailure: null,
  };
}

/** 补扫形态：不冻结 id 列表，落盘校验改看名单里还有没有有效身份。 */
function sweepRemoval(removalId: number): PendingBlockedRemoval {
  return {
    params: {
      chatId: -1001,
      probeMembership: true,
      removalId,
    },
    createdAt: 1_000,
    attempts: 0,
    lastFailure: null,
  };
}

/** 一行待踢任务的最终值写入；value 为 null 表示删除这一行。 */
function removalWrite(
  removalId: number,
  value: PendingBlockedRemoval | null,
  revision: number
): BlocklistRemovalWriteDiskMessage {
  return {
    type: "blocklistRemovalWrite",
    removalId,
    data: value === null ? null : JSON.stringify(value),
    revision,
  };
}

function blocklistTombstone(id: number, revision: number): IdentityPolicyWriteDiskMessage {
  return { type: "identityPolicyWrite", table: "blocklist", id, data: null, revision };
}

function chatStateWrite(
  chatId: number,
  revision: number,
  proxyEnabled: boolean = false
): ChatStateWriteDiskMessage {
  return {
    type: "chatStateWrite",
    chatId,
    data: encodeChatStateData(chatStateOf({
      isInitEnabled: true,
      ...(proxyEnabled ? { isProxySendEnabled: true } : {}),
    })),
    revision,
  };
}

beforeEach(() => {
  acknowledgements.length = 0;
  clearBusinessTables();
  hydrateStorageDatabase();
});

describe("DiskIO Worker SQLite 身份存储", () => {
  test("数据库文件由 owner 读写，启动只恢复计数和待踢行", async () => {
    expect((await Bun.file(IDENTITY_DATABASE_PATH).stat()).mode & 0o777).toBe(IDENTITY_DATABASE_FILE_MODE);
    // 隔离测试进程未必属于临时根目录的 group，内核可清除 setgid；这里只验证 owner/group 权限位。
    expect((await Bun.file(DATABASE_DIR).stat()).mode & 0o777).toBe(
      IDENTITY_DATABASE_DIRECTORY_MODE & 0o777
    );
    expect(hydrateStorageDatabase()).toEqual({
      blocklistEntryCount: 0,
      permissionEntryCount: 0,
      pendingBlockedRemovals: new Map(),
      chatStates: new Map(),
      chatQa: new Map(),
      adPackBlacklistCounts: { sticker: 0, emoji: 0 },
    });
  });

  test("未提交最终值参与读取，显式 flush 后才发送精确 revision ACK", () => {
    handleIdentityPolicyWrite(whitelistWrite(7, 1), reply);
    const before = readIdentityPolicies({
      type: "readIdentityPolicies",
      requestId: 1,
      ids: [7],
    });
    expect(before.whitelist).toHaveLength(1);
    expect(acknowledgements).toHaveLength(0);

    expect(flushStorageDatabase(reply)).toBeTrue();
    expect(acknowledgements).toEqual([{
      type: "identityStoragePersisted",
      writes: [{ table: "whitelist", id: 7, revision: 1 }],
      temporaryAdBypassWrites: [],
      chatStateWrites: [],
      chatQaWrites: [],
      adPackBlacklistWrites: [],
      removalWrites: [],
    }]);
    resetStorageDatabaseCache();
    expect(hydrateStorageDatabase().permissionEntryCount).toBe(1);
  });

  test("黑白两表分别计到批次上限；任一满批时同一事务提交当时全部变化", () => {
    for (let index: number = 1; index < IDENTITY_WRITE_BATCH_MAX_ENTRIES; index++) {
      handleIdentityPolicyWrite(whitelistWrite(index, index), reply);
      handleIdentityPolicyWrite(blocklistWrite(-index, 10_000 + index), reply);
    }
    expect(pendingWhitelistWrites.size).toBe(IDENTITY_WRITE_BATCH_MAX_ENTRIES - 1);
    expect(pendingBlocklistWrites.size).toBe(IDENTITY_WRITE_BATCH_MAX_ENTRIES - 1);
    expect(acknowledgements).toHaveLength(0);

    handleIdentityPolicyWrite(
      whitelistWrite(IDENTITY_WRITE_BATCH_MAX_ENTRIES, IDENTITY_WRITE_BATCH_MAX_ENTRIES),
      reply
    );

    expect(pendingWhitelistWrites.size).toBe(0);
    expect(pendingBlocklistWrites.size).toBe(0);
    expect(acknowledgements).toHaveLength(1);
    expect(acknowledgements[0]!.writes).toHaveLength(
      IDENTITY_WRITE_BATCH_MAX_ENTRIES * 2 - 1
    );
    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.permissionEntryCount).toBe(IDENTITY_WRITE_BATCH_MAX_ENTRIES);
    expect(restored.blocklistEntryCount).toBe(IDENTITY_WRITE_BATCH_MAX_ENTRIES - 1);
  });

  test("待踢行写入与名单写入共用事务，并在 durable 后按 (removalId, revision) 精确 ACK", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9), 4), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    expect(acknowledgements.at(-1)).toEqual({
      type: "identityStoragePersisted",
      writes: [{ table: "blocklist", id: 7, revision: 1 }],
      temporaryAdBypassWrites: [],
      chatStateWrites: [],
      chatQaWrites: [],
      adPackBlacklistWrites: [],
      removalWrites: [{ removalId: 9, revision: 4 }],
    });

    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.blocklistEntryCount).toBe(1);
    expect(restored.pendingBlockedRemovals).toEqual(new Map([[9, removal(9)]]));
  });

  test("删除行先于 tombstone 到达时，tombstone 触发的满批提交仍满足启动引用约束", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9), 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    for (let index: number = 1; index < IDENTITY_WRITE_BATCH_MAX_ENTRIES; index++) {
      handleIdentityPolicyWrite(blocklistWrite(1_000 + index, 1 + index), reply);
    }
    acknowledgements.length = 0;

    handleBlocklistRemovalWrite(removalWrite(9, null, 2), reply);
    expect(acknowledgements).toHaveLength(0);
    handleIdentityPolicyWrite(blocklistTombstone(7, 1_000), reply);

    // tombstone 是第 IDENTITY_WRITE_BATCH_MAX_ENTRIES 条黑名单变化，就地提交；先到的删除行随同一事务落盘。
    expect(acknowledgements).toHaveLength(1);
    expect(acknowledgements[0]!.removalWrites).toEqual([{ removalId: 9, revision: 2 }]);
    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.pendingBlockedRemovals.size).toBe(0);
    expect(restored.blocklistEntryCount).toBe(IDENTITY_WRITE_BATCH_MAX_ENTRIES - 1);
  });

  test("镜像重放区间内 tombstone 先于删除行到达也不被引用校验拒绝、凑满批次也不提交，关标记后同一事务落盘", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9), 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    acknowledgements.length = 0;

    // Worker 重建后的重放顺序：黑名单写入（DISK_IO_RESPAWN_PRIORITIES.BLOCKLIST）先于待踢行（其后一位）。
    setStorageFlushHold(true, reply);
    for (let index: number = 1; index < IDENTITY_WRITE_BATCH_MAX_ENTRIES; index++) {
      handleIdentityPolicyWrite(blocklistWrite(1_000 + index, 1 + index), reply);
    }
    handleIdentityPolicyWrite(blocklistTombstone(7, 1_000), reply);
    expect(pendingBlocklistWrites.size).toBe(IDENTITY_WRITE_BATCH_MAX_ENTRIES);
    expect(acknowledgements).toHaveLength(0);
    handleBlocklistRemovalWrite(removalWrite(9, null, 2), reply);
    expect(acknowledgements).toHaveLength(0);

    setStorageFlushHold(false, reply);
    expect(acknowledgements).toHaveLength(1);
    expect(acknowledgements[0]!.removalWrites).toEqual([{ removalId: 9, revision: 2 }]);
    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.pendingBlockedRemovals.size).toBe(0);
    expect(restored.blocklistEntryCount).toBe(IDENTITY_WRITE_BATCH_MAX_ENTRIES - 1);
  });

  test("镜像重放区间内待踢行先于黑名单身份到达也允许，解除暂挂后同一事务落盘且冷启动校验通过", () => {
    setStorageFlushHold(true, reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9, [7]), 1), reply);
    handleBlocklistRemovalWrite(removalWrite(10, sweepRemoval(10), 1), reply);
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    expect(acknowledgements).toHaveLength(0);

    expect(setStorageFlushHold(false, reply)).toBeNull();
    expect(flushStorageDatabase(reply)).toBeTrue();
    expect(acknowledgements).toHaveLength(1);
    expect(acknowledgements[0]!.writes).toEqual([{ table: "blocklist", id: 7, revision: 1 }]);
    expect(acknowledgements[0]!.removalWrites).toEqual([
      { removalId: 9, revision: 1 },
      { removalId: 10, revision: 1 },
    ]);

    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.blocklistEntryCount).toBe(1);
    expect(restored.pendingBlockedRemovals).toEqual(new Map([
      [9, removal(9, [7])],
      [10, sweepRemoval(10)],
    ]));
  });

  test("镜像重放缺失待踢删除时解除暂挂拒绝并回滚黑名单与待踢写入、恢复预算与索引，磁盘保持合法可冷启动", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9, [7]), 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    acknowledgements.length = 0;

    setStorageFlushHold(true, reply);
    handleIdentityPolicyWrite(blocklistTombstone(7, 2), reply);
    handleIdentityPolicyWrite(whitelistWrite(100, 1), reply);

    const errorSpy = spyOn(console, "error").mockImplementation((): void => {});
    try {
      expect(setStorageFlushHold(false, reply)).toEqual({
        type: "recoveryReplayFailed",
        domain: "blocklistRemovalOutbox",
        error: expect.stringContaining("absent from the effective blocklist"),
      });
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }

    expect(pendingBlocklistWrites.size).toBe(0);
    expect(pendingRemovalWrites.size).toBe(0);
    expect(rejectedStorageDomains.has("blocklist")).toBeTrue();
    expect(rejectedStorageDomains.has("blocklistRemovalOutbox")).toBeTrue();
    expect(storagePendingBudgets.blocklist as unknown as { entries: number; bytes: number })
      .toMatchObject({ entries: 0, bytes: 0 });
    expect(storagePendingBudgets.blocklistRemovalOutbox as unknown as { entries: number; bytes: number })
      .toMatchObject({ entries: 0, bytes: 0 });
    expect(acknowledgements).toHaveLength(0);
    expect(pendingWhitelistWrites.has(100)).toBeTrue();
    expect(removalRowTargets.get(9)).toEqual({ probeMembership: false, userIds: [7] });

    // 后续提交只落无关的白名单写入，黑名单与待踢行保持上一次合法磁盘状态。
    expect(flushStorageDatabase(reply)).toBeTrue();
    expect(acknowledgements).toEqual([{
      type: "identityStoragePersisted",
      writes: [{ table: "whitelist", id: 100, revision: 1 }],
      temporaryAdBypassWrites: [],
      chatStateWrites: [],
      chatQaWrites: [],
      adPackBlacklistWrites: [],
      removalWrites: [],
    }]);

    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.blocklistEntryCount).toBe(1);
    expect(restored.permissionEntryCount).toBe(1);
    expect(restored.pendingBlockedRemovals).toEqual(new Map([[9, removal(9, [7])]]));
  });

  test("镜像重放删掉最后一条被补扫行引用的黑名单身份时解除暂挂拒绝并回滚，冷启动复核通过", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleBlocklistRemovalWrite(removalWrite(9, sweepRemoval(9), 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    acknowledgements.length = 0;

    setStorageFlushHold(true, reply);
    handleIdentityPolicyWrite(blocklistTombstone(7, 2), reply);

    const errorSpy = spyOn(console, "error").mockImplementation((): void => {});
    try {
      expect(setStorageFlushHold(false, reply)).toEqual({
        type: "recoveryReplayFailed",
        domain: "blocklistRemovalOutbox",
        error: expect.stringContaining("requires at least one effective blocklist entry"),
      });
    } finally {
      errorSpy.mockRestore();
    }

    expect(pendingBlocklistWrites.size).toBe(0);
    expect(pendingRemovalWrites.size).toBe(0);
    expect(acknowledgements).toHaveLength(0);
    expect(flushStorageDatabase(reply)).toBeTrue();

    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.blocklistEntryCount).toBe(1);
    expect(restored.pendingBlockedRemovals).toEqual(new Map([[9, sweepRemoval(9)]]));
  });

  test("解除暂挂复核失败时从 SQLite 重建 removalRowTargets 而非清空，且阻止黑名单回滚导致白名单跨表冲突", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9, [7]), 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    acknowledgements.length = 0;

    setStorageFlushHold(true, reply);
    handleBlocklistRemovalWrite(removalWrite(9, null, 2), reply);
    handleBlocklistRemovalWrite(removalWrite(10, removal(10, [8]), 1), reply);
    handleIdentityPolicyWrite(blocklistTombstone(7, 2), reply);
    handleIdentityPolicyWrite(whitelistWrite(7, 1), reply);

    const errorSpy = spyOn(console, "error").mockImplementation((): void => {});
    try {
      expect(setStorageFlushHold(false, reply)).toEqual({
        type: "recoveryReplayFailed",
        domain: "blocklistRemovalOutbox",
        error: expect.stringContaining("absent from the effective blocklist"),
      });
    } finally {
      errorSpy.mockRestore();
    }

    expect(removalRowTargets.has(9)).toBeTrue();
    expect(removalRowTargets.has(10)).toBeFalse();
    expect(pendingWhitelistWrites.size).toBe(0);
    expect(rejectedStorageDomains.has("whitelist")).toBeTrue();
    // removalRowTargets 已恢复为磁盘上的第 9 行，因此解除暂挂后删除 7 仍被当场拒绝。
    expect(() => handleIdentityPolicyWrite(blocklistTombstone(7, 3), reply))
      .toThrow("still frozen in pending removal row 9");

    expect(flushStorageDatabase(reply)).toBeTrue();
    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.blocklistEntryCount).toBe(1);
    expect(restored.permissionEntryCount).toBe(0);
    expect(restored.pendingBlockedRemovals).toEqual(new Map([[9, removal(9, [7])]]));
  });

  test("关闭提交暂缓时未达批次阈值则不提交，保留定时提交", () => {
    setStorageFlushHold(true, reply);
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    setStorageFlushHold(false, reply);
    expect(acknowledgements).toHaveLength(0);
    expect(pendingBlocklistWrites.size).toBe(1);
    expect(flushStorageDatabase(reply)).toBeTrue();
    expect(acknowledgements).toHaveLength(1);
  });

  test("黑名单删除时仍有指名行冻结该身份：当场拒绝；行先改掉再删名单才通过", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleIdentityPolicyWrite(blocklistWrite(8, 2), reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9), 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    acknowledgements.length = 0;

    expect(() => handleIdentityPolicyWrite(blocklistTombstone(7, 3), reply))
      .toThrow("still frozen in pending removal row 9");
    expect(pendingBlocklistWrites.size).toBe(0);

    handleBlocklistRemovalWrite(removalWrite(9, null, 2), reply);
    handleIdentityPolicyWrite(blocklistTombstone(7, 3), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.pendingBlockedRemovals.size).toBe(0);
    expect(restored.blocklistEntryCount).toBe(1);
  });

  test("删掉最后一个黑名单身份时仍留补扫行：当场拒绝；名单还有人时允许", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleIdentityPolicyWrite(blocklistWrite(8, 2), reply);
    handleBlocklistRemovalWrite(removalWrite(9, sweepRemoval(9), 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();

    handleIdentityPolicyWrite(blocklistTombstone(7, 3), reply);
    expect(() => handleIdentityPolicyWrite(blocklistTombstone(8, 4), reply))
      .toThrow("would leave pending sweep rows without any blocklist entry");

    handleBlocklistRemovalWrite(removalWrite(9, null, 2), reply);
    handleIdentityPolicyWrite(blocklistTombstone(8, 4), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    resetStorageDatabaseCache();
    expect(hydrateStorageDatabase().blocklistEntryCount).toBe(0);
  });

  test("待踢启动恢复按 removal_id 分页读取并在页间继续", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    for (let removalId: number = 1; removalId <= BLOCKLIST_REMOVAL_HYDRATION_PAGE_SIZE + 1; removalId++) {
      handleBlocklistRemovalWrite(removalWrite(removalId, removal(removalId), removalId), reply);
    }
    expect(flushStorageDatabase(reply)).toBeTrue();

    resetStorageDatabaseCache();
    const database: StorageDatabase = openStorageDatabase({
      path: IDENTITY_DATABASE_PATH,
    });
    const firstPage: readonly StoredPendingRemovalStartupRow[] =
      readStorageDatabasePendingRemovalPage(database, null);
    expect(firstPage).toHaveLength(BLOCKLIST_REMOVAL_HYDRATION_PAGE_SIZE);
    expect(firstPage[0]?.removalId).toBe(1);
    expect(firstPage.at(-1)?.removalId).toBe(
      BLOCKLIST_REMOVAL_HYDRATION_PAGE_SIZE
    );
    const secondPage: readonly StoredPendingRemovalStartupRow[] =
      readStorageDatabasePendingRemovalPage(
        database,
        firstPage.at(-1)!.removalId
      );
    expect(secondPage).toHaveLength(1);
    expect(secondPage[0]?.removalId).toBe(
      BLOCKLIST_REMOVAL_HYDRATION_PAGE_SIZE + 1
    );
    closeStorageDatabase(database);

    const restored: ReturnType<typeof hydrateStorageDatabase> =
      hydrateStorageDatabase();
    expect(restored.pendingBlockedRemovals).toHaveLength(
      BLOCKLIST_REMOVAL_HYDRATION_PAGE_SIZE + 1
    );
  });

  test("待踢行数达到 outbox 硬顶后拒收新行（改写已有行照常），启动恢复在超过硬顶时拒绝启动", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    for (let removalId: number = 1; removalId <= BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES; removalId++) {
      handleBlocklistRemovalWrite(removalWrite(removalId, removal(removalId), removalId), reply);
    }
    expect(flushStorageDatabase(reply)).toBeTrue();

    resetStorageDatabaseCache();
    expect(hydrateStorageDatabase().pendingBlockedRemovals).toHaveLength(
      BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES
    );
    const extraId: number = BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES + 1;
    expect((): void => handleBlocklistRemovalWrite(removalWrite(extraId, removal(extraId), extraId), reply))
      .toThrow(`expected at most ${BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES} rows.`);
    handleBlocklistRemovalWrite(removalWrite(1, { ...removal(1), attempts: 1 }, extraId + 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    resetStorageDatabaseCache();
    expect(hydrateStorageDatabase().pendingBlockedRemovals).toHaveLength(BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES);

    resetStorageDatabaseCache();
    const database: StorageDatabase = openStorageDatabase({ path: IDENTITY_DATABASE_PATH });
    database.$client.query("INSERT INTO pending_blocked_removals (removal_id, data) VALUES (?, jsonb(?))")
      .run(extraId, encodePendingBlockedRemovalData(removal(extraId), "test"));
    closeStorageDatabase(database);

    resetStorageDatabaseCache();
    expect((): ReturnType<typeof hydrateStorageDatabase> => hydrateStorageDatabase())
      .toThrow(
        `${IDENTITY_DATABASE_PATH}:${PENDING_REMOVALS_TABLE}: ` +
        `expected at most ${BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES} rows.`
      );
  });

  test("待踢损坏 BLOB 在整表存储形态闸被拒绝", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9), 4), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();

    resetStorageDatabaseCache();
    const database: StorageDatabase = openStorageDatabase({
      path: IDENTITY_DATABASE_PATH,
    });
    database.$client.exec(
      "PRAGMA ignore_check_constraints=ON; " +
      "UPDATE pending_blocked_removals SET data = x'ff' WHERE removal_id = 9; " +
      "PRAGMA ignore_check_constraints=OFF;"
    );
    closeStorageDatabase(database);

    expect(() => hydrateStorageDatabase()).toThrow(
      `${IDENTITY_DATABASE_PATH}:${PENDING_REMOVALS_TABLE}.data: ` +
      "expected a BLOB column containing only strict SQLite JSONB."
    );
  });

  test("待踢行只能引用同一事务最终视图中的黑名单身份", () => {
    expect(() => handleBlocklistRemovalWrite(removalWrite(9, removal(9), 4), reply))
      .toThrow("absent from the effective blocklist");
    expect(acknowledgements).toHaveLength(0);
  });

  test("补扫行要求名单里至少还有一个有效身份，否则拒绝落盘", () => {
    // 补扫（probeMembership）不冻结 id 列表，任务语义是「拿当前名单扫这个群」；名单已空时直接拒绝。
    expect(() => handleBlocklistRemovalWrite(removalWrite(9, sweepRemoval(9), 4), reply))
      .toThrow("requires at least one effective blocklist entry");
    expect(acknowledgements).toHaveLength(0);

    // 名单里有人之后，同一条补扫可以正常落盘。
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleBlocklistRemovalWrite(removalWrite(9, sweepRemoval(9), 4), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    resetStorageDatabaseCache();
    expect(hydrateStorageDatabase().pendingBlockedRemovals)
      .toEqual(new Map([[9, sweepRemoval(9)]]));
  });

  test("行写入的 removalId 与 revision 都必须是正安全整数", () => {
    for (const revision of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => handleBlocklistRemovalWrite(removalWrite(9, null, revision), reply))
        .toThrow("revision must be a positive safe integer");
    }
    for (const removalId of [0, -1, 1.5, Number.NaN]) {
      expect(() => handleBlocklistRemovalWrite(removalWrite(removalId, null, 1), reply))
        .toThrow("removal_id must be a positive safe integer");
    }
    expect(acknowledgements).toHaveLength(0);
  });

  test("行主键与 params.removalId 不一致时拒绝", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    expect(() => handleBlocklistRemovalWrite(removalWrite(9, removal(10), 4), reply))
      .toThrow("does not match params.removalId");
  });

  test("同一行迟到的旧 revision 不覆盖更新值；删除写入落成删除行", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9), 4), reply);
    handleBlocklistRemovalWrite(removalWrite(10, removal(10), 5), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    resetStorageDatabaseCache();
    expect(hydrateStorageDatabase().pendingBlockedRemovals.size).toBe(2);

    // 9 号销账：删除写入落成删除行；之后迟到的旧 revision 不把它写回来。
    handleBlocklistRemovalWrite(removalWrite(9, null, 7), reply);
    handleBlocklistRemovalWrite(removalWrite(9, removal(9), 6), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    expect(acknowledgements.at(-1)!.removalWrites).toEqual([{ removalId: 9, revision: 7 }]);

    resetStorageDatabaseCache();
    expect(hydrateStorageDatabase().pendingBlockedRemovals)
      .toEqual(new Map([[10, removal(10)]]));
  });

  test("同一主键迟到 revision 不能覆盖更新值，删除也覆盖数据库冷读", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 2), reply);
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    expect(pendingBlocklistWrites.get(7)?.revision).toBe(2);
    flushStorageDatabase(reply);

    handleIdentityPolicyWrite({
      type: "identityPolicyWrite",
      table: "blocklist",
      id: 7,
      data: null,
      revision: 3,
    }, reply);
    const pendingDelete = readIdentityPolicies({
      type: "readIdentityPolicies",
      requestId: 2,
      ids: [7],
    });
    expect(pendingDelete.blocklist).toEqual([]);
  });

  test("同一事务允许先删黑名单再加入白名单，最终两表保持互斥", () => {
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    handleIdentityPolicyWrite({
      type: "identityPolicyWrite",
      table: "blocklist",
      id: 7,
      data: null,
      revision: 2,
    }, reply);
    handleIdentityPolicyWrite(whitelistWrite(7, 3), reply);
    // 同表迟到旧值在跨表互斥校验前丢弃，不干扰已经排队的黑转白。
    handleIdentityPolicyWrite(blocklistWrite(7, 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();

    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.blocklistEntryCount).toBe(0);
    expect(restored.permissionEntryCount).toBe(1);
  });

  test("已提交行的跨表互斥两个方向都拒绝，不靠未提交视图兜底", () => {
    // 覆盖「已经落库」分支：pending 里没有这个主键时，互斥校验查数据库（hasStoredIdentityPolicy，由 assertOppositePolicyAbsent 调用）；上一条「同一事务先删后加」走未提交视图。
    handleIdentityPolicyWrite(blocklistWrite(11, 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    expect((): void => handleIdentityPolicyWrite(whitelistWrite(11, 2), reply))
      .toThrow(`Identity 11 cannot exist in both ${PERMISSION_LIST_TABLE} and ${BLOCKLIST_ENTRIES_TABLE}.`);

    // 反方向同样拒绝。
    handleIdentityPolicyWrite(whitelistWrite(12, 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    expect((): void => handleIdentityPolicyWrite(blocklistWrite(12, 2), reply))
      .toThrow(`Identity 12 cannot exist in both ${PERMISSION_LIST_TABLE} and ${BLOCKLIST_ENTRIES_TABLE}.`);

    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.blocklistEntryCount).toBe(1);
    expect(restored.permissionEntryCount).toBe(1);
  });

  test("同一窗口里尚未提交的跨表写同样互斥，被拒的写不进入待提交视图", () => {
    handleIdentityPolicyWrite(whitelistWrite(5, 1), reply);
    expect((): void => handleIdentityPolicyWrite(blocklistWrite(5, 2), reply))
      .toThrow(`Identity 5 cannot exist in both ${PERMISSION_LIST_TABLE} and ${BLOCKLIST_ENTRIES_TABLE}.`);
    handleIdentityPolicyWrite(blocklistWrite(6, 1), reply);
    expect((): void => handleIdentityPolicyWrite(whitelistWrite(6, 2), reply))
      .toThrow(`Identity 6 cannot exist in both ${PERMISSION_LIST_TABLE} and ${BLOCKLIST_ENTRIES_TABLE}.`);
    expect([...pendingWhitelistWrites.keys()]).toEqual([5]);
    expect([...pendingBlocklistWrites.keys()]).toEqual([6]);

    expect(flushStorageDatabase(reply)).toBeTrue();
    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.blocklistEntryCount).toBe(1);
    expect(restored.permissionEntryCount).toBe(1);
  });

  test("黑名单写与临时广告免检累计互斥：两侧都只在待提交视图里时同样拒绝", () => {
    const now: number = Date.now();
    const bypass = (id: number, revision: number): TemporaryAdBypassWriteDiskMessage => ({
      type: "temporaryAdBypassWrite",
      id,
      revision,
      activity: {
        adBypass: false,
        adBypassGrantedAt: null,
        qualifiedDays: 0,
        sendCount: 1,
        countedAt: now,
        qualifiedAt: null,
      },
    });
    handleTemporaryAdBypassWrite(bypass(21, 1), reply);
    expect((): void => handleIdentityPolicyWrite(blocklistWrite(21, 1), reply))
      .toThrow(`Identity 21 cannot exist in ${BLOCKLIST_ENTRIES_TABLE} and ${TEMPORARY_AD_BYPASS_TABLE}.`);
    handleIdentityPolicyWrite(blocklistWrite(22, 1), reply);
    expect((): void => handleTemporaryAdBypassWrite(bypass(22, 1), reply))
      .toThrow(`Identity 22 cannot exist in ${TEMPORARY_AD_BYPASS_TABLE} and ${BLOCKLIST_ENTRIES_TABLE}.`);
    expect(pendingBlocklistWrites.has(21)).toBeFalse();
    expect(pendingTemporaryAdBypassWrites.has(22)).toBeFalse();

    // 墓碑不算存在：同一窗口里先把累计写成墓碑，再拉黑同一身份是合法的。
    handleTemporaryAdBypassWrite({ type: "temporaryAdBypassWrite", id: 21, revision: 2, activity: null }, reply);
    expect((): void => handleIdentityPolicyWrite(blocklistWrite(21, 2), reply)).not.toThrow();

    // 已被 rev2 墓碑覆盖并列入黑名单后，迟到的 rev1 非空累计按过期直接忽略：不抛错、不覆盖、不额外扣预算。
    const budgetBefore = storagePendingBudgets.temporaryAdBypass as unknown as {
      readonly entries: number;
      readonly bytes: number;
    };
    const entriesBefore: number = budgetBefore.entries;
    const bytesBefore: number = budgetBefore.bytes;
    expect((): void => handleTemporaryAdBypassWrite(bypass(21, 1), reply)).not.toThrow();
    expect(pendingTemporaryAdBypassWrites.get(21)).toEqual({ activity: null, revision: 2 });
    expect(budgetBefore.entries).toBe(entriesBefore);
    expect(budgetBefore.bytes).toBe(bytesBefore);
  });

  test("群状态达到托管群上限时自动事务提交并精确 ACK，再多一个群在 Worker owner 再次拒绝", () => {
    for (let index: number = 0; index < STATE_MANAGED_CHAT_LIMIT; index++) {
      handleChatStateWrite(chatStateWrite(-1_000 - index, 1), reply);
    }

    expect(pendingChatStateWrites.size).toBe(0);
    expect(acknowledgements).toHaveLength(1);
    expect(acknowledgements[0]?.writes).toEqual([]);
    expect(acknowledgements[0]?.chatStateWrites).toHaveLength(
      STATE_MANAGED_CHAT_LIMIT
    );

    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.chatStates).toHaveLength(STATE_MANAGED_CHAT_LIMIT);
    expect(() => handleChatStateWrite(chatStateWrite(-9_999, 1), reply))
      .toThrow(`must contain at most ${STATE_MANAGED_CHAT_LIMIT} chats`);

    handleChatStateWrite({
      type: "chatStateWrite",
      chatId: -1_000,
      data: null,
      revision: 2,
    }, reply);
    handleChatStateWrite(chatStateWrite(-9_999, 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();

    resetStorageDatabaseCache();
    const afterReplacement = hydrateStorageDatabase();
    expect(afterReplacement.chatStates).toHaveLength(STATE_MANAGED_CHAT_LIMIT);
    expect(afterReplacement.chatStates.has(-1_000)).toBeFalse();
    expect(afterReplacement.chatStates.has(-9_999)).toBeTrue();
  });

  test("代理目标唯一性覆盖数据库与未提交最终视图，删除旧目标后才允许替换", () => {
    handleChatStateWrite(chatStateWrite(-1_001, 1, true), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();

    expect(() => handleChatStateWrite(chatStateWrite(-1_002, 1, true), reply))
      .toThrow("at most one active proxy send target");
    handleChatStateWrite({
      type: "chatStateWrite",
      chatId: -1_001,
      data: null,
      revision: 2,
    }, reply);
    handleChatStateWrite(chatStateWrite(-1_002, 1, true), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();

    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.chatStates.has(-1_001)).toBeFalse();
    expect(restored.chatStates.get(-1_002)?.isProxySendEnabled).toBeTrue();
  });

  // 代理目标唯一性的归纳校验见 docs/cn/04-invariants.md「至多一个代理发送目标」。
  test("满载的普通写入不影响已有代理目标，再开第二个仍当场拒绝", () => {
    handleChatStateWrite(chatStateWrite(-1_001, 1, true), reply);
    for (let index: number = 0; index < STATE_MANAGED_CHAT_LIMIT - 1; index++) {
      handleChatStateWrite(chatStateWrite(-4_000 - index, 1), reply);
    }
    expect(flushStorageDatabase(reply)).toBeTrue();

    resetStorageDatabaseCache();
    const restored = hydrateStorageDatabase();
    expect(restored.chatStates).toHaveLength(STATE_MANAGED_CHAT_LIMIT);
    expect(restored.chatStates.get(-1_001)?.isProxySendEnabled).toBeTrue();

    expect(() => handleChatStateWrite(chatStateWrite(-4_000, 2, true), reply))
      .toThrow("at most one active proxy send target");
  });

  test("群状态启动恢复拒绝超容量与重复代理目标", () => {
    resetStorageDatabaseCache();
    const database: StorageDatabase = openStorageDatabase({ path: IDENTITY_DATABASE_PATH });
    seedStorageDatabase(database, {
      metadata: [],
      whitelist: [],
      blocklist: [],
      removals: [],
      chatStates: Array.from(
        { length: STATE_MANAGED_CHAT_LIMIT + 1 },
        (_value: unknown, index: number) => ({
          chatId: -2_000 - index,
          data: encodeChatStateData(chatStateOf({ isInitEnabled: true })),
        })
      ),
    });
    closeStorageDatabase(database);
    expect((): ReturnType<typeof hydrateStorageDatabase> => hydrateStorageDatabase())
      .toThrow(`${CHAT_STATES_TABLE} must contain at most ${STATE_MANAGED_CHAT_LIMIT} chats`);

    clearBusinessTables();
    const second: StorageDatabase = openStorageDatabase({ path: IDENTITY_DATABASE_PATH });
    seedStorageDatabase(second, {
      metadata: [],
      whitelist: [],
      blocklist: [],
      removals: [],
      chatStates: [
        { chatId: -3_001, data: encodeChatStateData(chatStateOf({ isProxySendEnabled: true })) },
        { chatId: -3_002, data: encodeChatStateData(chatStateOf({ isProxySendEnabled: true })) },
      ],
    });
    closeStorageDatabase(second);
    expect((): ReturnType<typeof hydrateStorageDatabase> => hydrateStorageDatabase())
      .toThrow(`${CHAT_STATES_TABLE} must contain at most one active proxy send target`);
  });

  test("启动严格解码身份策略并拒绝跨表交集", () => {
    resetStorageDatabaseCache();
    const database: StorageDatabase = openStorageDatabase({
      path: IDENTITY_DATABASE_PATH,
    });
    putIdentityPolicyRow({ database, table: "whitelist", id: 7, data: "{}" });
    database.$client.exec(
      "PRAGMA ignore_check_constraints=ON; " +
      "UPDATE permission_list SET policy = x'00' WHERE id = 7; " +
      "PRAGMA ignore_check_constraints=OFF;"
    );
    const black: IdentityPolicyWriteDiskMessage = blocklistWrite(7, 2);
    putIdentityPolicyRow({
      database,
      table: "blocklist",
      id: 7,
      data: black.data!,
    });
    closeStorageDatabase(database);

    expect((): ReturnType<typeof hydrateStorageDatabase> => hydrateStorageDatabase())
      .toThrow(`${PERMISSION_LIST_TABLE}/${BLOCKLIST_ENTRIES_TABLE}[$.id]: expected disjoint primary keys`);
  });
});
