/**
 * 真实 SQLite 磁盘故障注入测试（隔离临时数据根）：
 * 覆盖双连接 `SQLITE_BUSY` 写锁争用与解锁后单次提交、重试耗尽触发 fatal、
 * WAL checkpoint 阻塞、`SQLITE_READONLY` 启动拒绝与运行期写失败恢复，
 * 以及 `SQLITE_CORRUPT` 文件头与 B-tree 页损坏的启动拒绝和运行期写失败。
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pendingWhitelistWrites,
  resetStorageDatabaseCache,
  storageDatabaseHandle,
  storageWriteFatalReply,
  storageWriteFlushTimer,
  storageWriteRetry,
} from "../../packages/cache/workers/diskIO/storageDatabase";
import { STORAGE_WRITE_MAX_FAILURES } from "../../packages/consts/diskIO/business";
import { DEFAULT_WHITELIST_PERMISSIONS } from "../../packages/consts/whitelist";
import { encodeWhitelistEntryData } from "../../packages/database/codec/identity";
import {
  closeStorageDatabase,
  openStorageDatabase,
} from "../../packages/database/interact/connection";
import {
  readStoredIdentityIdPage,
  readStoredIdentityPolicies,
} from "../../packages/database/interact/identityPolicy";
import {
  assertStorageDatabaseIntegrity,
} from "../../packages/database/interact/inspection";
import {
  createStorageDatabase,
  readStorageDatabaseMigrationJournal,
} from "../../packages/database/interact/migration";
import { prepareStorageDatabaseReader } from "../../packages/database/interact/reader";
import {
  commitStorageDatabaseChanges,
  prepareStorageDatabaseWriter,
} from "../../packages/database/interact/transaction";
import { flushStorageDatabase } from "../../packages/workers/diskIO/storageDatabase/flush";
import { handleIdentityPolicyWrite } from "../../packages/workers/diskIO/storageDatabase/identityPolicy";
import { closeStorageDatabaseForShutdown } from "../../packages/workers/diskIO/storageDatabase/shutdown";
import type {
  IdentityPolicyWriteDiskMessage,
  IdentityStoragePersistedReply,
} from "../../packages/types/diskIO";
import type { StorageDatabase } from "../../packages/types/storageDatabase";

let tempRoots: string[] = [];
let openRawClients: Database[] = [];
let acknowledgements: IdentityStoragePersistedReply[] = [];

function reply(value: IdentityStoragePersistedReply): void {
  acknowledgements.push(value);
}

function createIsolatedWalDb(): string {
  const root: string = mkdtempSync(join(tmpdir(), "copy-ninjia-sqlite-fault-"));
  tempRoots.push(root);
  const dbPath: string = join(root, "storage.sqlite");
  createStorageDatabase(dbPath);
  const setup: Database = new Database(dbPath, { readwrite: true, strict: true });
  try {
    setup.run("PRAGMA journal_mode = WAL;");
    setup.run("PRAGMA synchronous = NORMAL;");
  } finally {
    setup.close(true);
  }
  return dbPath;
}

function trackRawClient(dbPath: string, readonly: boolean = false): Database {
  const client: Database = new Database(dbPath, {
    create: false,
    ...(readonly ? { readonly: true } : { readwrite: true }),
    strict: true,
    safeIntegers: false,
  });
  openRawClients.push(client);
  return client;
}

function whitelistWrite(id: number, revision: number): IdentityPolicyWriteDiskMessage {
  return {
    type: "identityPolicyWrite",
    table: "whitelist",
    id,
    data: encodeWhitelistEntryData({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: `User${id}`, lastName: "", username: `u${id}` },
    }),
    revision,
  };
}

function readWhitelistIdsFromDisk(dbPath: string): readonly number[] {
  const database: StorageDatabase = openStorageDatabase({ path: dbPath, readonly: true });
  try {
    return readStoredIdentityIdPage(prepareStorageDatabaseReader(database), "whitelist", {
      afterId: null,
      limit: 100,
    });
  } finally {
    closeStorageDatabase(database);
  }
}

beforeEach((): void => {
  acknowledgements = [];
  resetStorageDatabaseCache();
  storageWriteFatalReply.current = null;
});

afterEach((): void => {
  resetStorageDatabaseCache();
  storageWriteFatalReply.current = null;
  for (const client of openRawClients) {
    try {
      client.close(true);
    } catch {
      // 测试用例可能已主动关闭该连接。
    }
  }
  openRawClients = [];
  for (const root of tempRoots) {
    try {
      chmodSync(root, 0o700);
    } catch {
      // 目录可能已移除或保持默认权限。
    }
    rmSync(root, { recursive: true, force: true });
  }
  tempRoots = [];
});

describe("SQLite 真实磁盘故障注入", () => {
  test("双连接 SQLITE_BUSY 写锁争用：未提交写入绝不 ACK，解锁后单次提交并落盘", () => {
    const dbPath: string = createIsolatedWalDb();
    const workerDb: StorageDatabase = openStorageDatabase({ path: dbPath });
    workerDb.$client.run("PRAGMA busy_timeout = 0;");
    storageDatabaseHandle.current = workerDb;

    const locker: Database = trackRawClient(dbPath);
    const consoleError = spyOn(console, "error").mockImplementation((): void => {});
    let fatalCalls: number = 0;
    storageWriteFatalReply.current = (): void => {
      fatalCalls += 1;
    };

    try {
      locker.run("BEGIN IMMEDIATE;");
      handleIdentityPolicyWrite(whitelistWrite(101, 1), reply);

      expect(flushStorageDatabase(reply)).toBeFalse();
      expect(acknowledgements).toEqual([]);
      expect(pendingWhitelistWrites.get(101)?.revision).toBe(1);
      expect(storageWriteRetry.failures).toBe(1);
      expect(storageWriteRetry.signaled).toBeFalse();
      expect(storageWriteFlushTimer.current).not.toBeNull();
      expect(fatalCalls).toBe(0);
      expect(consoleError).toHaveBeenCalledTimes(1);
      const caughtError: unknown = consoleError.mock.calls[0]?.[1];
      expect(String(caughtError)).toMatch(/SQLITE_BUSY|database is locked/i);
      expect(readWhitelistIdsFromDisk(dbPath)).toEqual([]);

      // 另一连接释放写锁后，下一轮重试只提交一次且仅发一条 ACK。
      locker.run("ROLLBACK;");
      expect(flushStorageDatabase(reply)).toBeTrue();
      expect(storageWriteRetry.failures).toBe(0);
      expect(pendingWhitelistWrites.size).toBe(0);
      expect(acknowledgements).toEqual([{
        type: "identityStoragePersisted",
        writes: [{ table: "whitelist", id: 101, revision: 1 }],
        temporaryAdBypassWrites: [],
        chatStateWrites: [],
        chatQaWrites: [],
        adPackBlacklistWrites: [],
        removalWrites: [],
      }]);

      // 再次 flush 幂等，不重复确认。
      expect(flushStorageDatabase(reply)).toBeTrue();
      expect(acknowledgements).toHaveLength(1);
      expect(readWhitelistIdsFromDisk(dbPath)).toEqual([101]);
    } finally {
      consoleError.mockRestore();
    }
  });

  test("SQLITE_BUSY 持续争用达到 STORAGE_WRITE_MAX_FAILURES 后精确触发一次 fatal，且无未提交落盘", () => {
    const dbPath: string = createIsolatedWalDb();
    const workerDb: StorageDatabase = openStorageDatabase({ path: dbPath });
    workerDb.$client.run("PRAGMA busy_timeout = 0;");
    storageDatabaseHandle.current = workerDb;

    const locker: Database = trackRawClient(dbPath);
    const consoleError = spyOn(console, "error").mockImplementation((): void => {});
    let fatalCalls: number = 0;
    storageWriteFatalReply.current = (): void => {
      fatalCalls += 1;
    };

    try {
      locker.run("BEGIN IMMEDIATE;");
      handleIdentityPolicyWrite(whitelistWrite(202, 1), reply);

      for (let attempt: number = 1; attempt < STORAGE_WRITE_MAX_FAILURES; attempt += 1) {
        expect(flushStorageDatabase(reply)).toBeFalse();
        expect(fatalCalls).toBe(0);
        expect(storageWriteRetry.signaled).toBeFalse();
        expect(acknowledgements).toEqual([]);
      }

      expect(flushStorageDatabase(reply)).toBeFalse();
      expect(storageWriteRetry.failures).toBe(STORAGE_WRITE_MAX_FAILURES);
      expect(storageWriteRetry.signaled).toBeTrue();
      expect(fatalCalls).toBe(1);
      expect(acknowledgements).toEqual([]);

      // 超过阈值后不再重复触发 fatal。
      expect(flushStorageDatabase(reply)).toBeFalse();
      expect(fatalCalls).toBe(1);
      expect(acknowledgements).toEqual([]);

      locker.run("ROLLBACK;");
      expect(readWhitelistIdsFromDisk(dbPath)).toEqual([]);
    } finally {
      consoleError.mockRestore();
    }
  });

  test("WAL checkpoint 阻塞：并发写锁阻止停机提交与截断，并发读快照释放后可完整 checkpoint", async () => {
    const dbPath: string = createIsolatedWalDb();

    // 场景 A：并发写锁同时阻塞残余写提交与 TRUNCATE checkpoint。
    const firstWorkerDb: StorageDatabase = openStorageDatabase({ path: dbPath });
    firstWorkerDb.$client.run("PRAGMA busy_timeout = 0;");
    storageDatabaseHandle.current = firstWorkerDb;
    handleIdentityPolicyWrite(whitelistWrite(301, 1), reply);
    expect(flushStorageDatabase(reply)).toBeTrue();
    acknowledgements = [];

    const writeLocker: Database = trackRawClient(dbPath);
    const consoleError = spyOn(console, "error").mockImplementation((): void => {});
    try {
      writeLocker.run("BEGIN IMMEDIATE;");
      handleIdentityPolicyWrite(whitelistWrite(302, 1), reply);

      expect(closeStorageDatabaseForShutdown(reply)).toEqual({
        committed: false,
        checkpointBusy: true,
      });
      expect(acknowledgements).toEqual([]);
      expect(await Bun.file(`${dbPath}-wal`).exists()).toBeTrue();

      writeLocker.run("ROLLBACK;");
      writeLocker.close(true);
    } finally {
      consoleError.mockRestore();
    }
    expect(readWhitelistIdsFromDisk(dbPath)).toEqual([301]);

    // 场景 B：读事务钉住旧 WAL 快照时已提交写入保留、checkpoint 报 busy；读事务提交后截断成功。
    resetStorageDatabaseCache();
    const secondWorkerDb: StorageDatabase = openStorageDatabase({ path: dbPath });
    storageDatabaseHandle.current = secondWorkerDb;
    const reader: Database = trackRawClient(dbPath, true);
    reader.run("BEGIN;");
    reader.query("SELECT COUNT(*) FROM permission_list;").get();
    handleIdentityPolicyWrite(whitelistWrite(303, 1), reply);

    expect(closeStorageDatabaseForShutdown(reply)).toEqual({
      committed: true,
      checkpointBusy: true,
    });
    expect(acknowledgements).toHaveLength(1);
    expect(await Bun.file(`${dbPath}-wal`).exists()).toBeTrue();

    reader.run("COMMIT;");
    reader.close(true);

    const cleaner: Database = trackRawClient(dbPath);
    const checkpoint = cleaner
      .query<{ readonly busy: number; readonly log: number; readonly checkpointed: number }, []>(
        "PRAGMA wal_checkpoint(TRUNCATE);"
      )
      .get();
    expect(checkpoint?.busy).toBe(0);
    expect(readWhitelistIdsFromDisk(dbPath)).toEqual([301, 303]);
  });

  test("SQLITE_READONLY 区分只读连接拒绝写入、运行期 query_only 重试恢复与持久只读耗尽 fatal", () => {
    const dbPath: string = createIsolatedWalDb();
    const seedDb: StorageDatabase = openStorageDatabase({ path: dbPath });
    try {
      commitStorageDatabaseChanges(prepareStorageDatabaseWriter(seedDb), {
        whitelist: new Map([[401, { data: whitelistWrite(401, 1).data }]]),
        blocklist: new Map(),
        temporaryAdBypass: new Map(),
        removals: new Map(),
        chatStates: new Map(),
        chatQa: new Map(),
        adPackBlacklists: { sticker: new Map(), emoji: new Map() },
        aiContexts: new Map(),
      });
    } finally {
      closeStorageDatabase(seedDb);
    }

    // 1. 缺失库在启动打开阶段即被拒绝。
    const missingPath: string = join(tempRoots[0]!, "missing.sqlite");
    expect((): StorageDatabase => openStorageDatabase({
      path: missingPath,
      requireWritableAccess: true,
    })).toThrow(`${missingPath}: database file is missing; initialize current storage first.`);

    // 2. 非 root 环境下只读文件权限由 requireWritableAccess 在启动预检拒绝。
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      chmodSync(dbPath, 0o444);
      try {
        expect((): StorageDatabase => openStorageDatabase({
          path: dbPath,
          requireWritableAccess: true,
        })).toThrow(/not writable|EACCES|permission/i);
      } finally {
        chmodSync(dbPath, 0o644);
      }
    }

    // 3. 运行期连接切为只读（PRAGMA query_only = ON）触发真实 SQLITE_READONLY，恢复可写后单次提交。
    const workerDb: StorageDatabase = openStorageDatabase({ path: dbPath });
    storageDatabaseHandle.current = workerDb;
    const consoleError = spyOn(console, "error").mockImplementation((): void => {});
    try {
      workerDb.$client.run("PRAGMA query_only = ON;");
      handleIdentityPolicyWrite(whitelistWrite(402, 1), reply);
      expect(flushStorageDatabase(reply)).toBeFalse();
      expect(acknowledgements).toEqual([]);
      expect(storageWriteRetry.failures).toBe(1);
      expect(String(consoleError.mock.calls[0]?.[1])).toMatch(/SQLITE_READONLY|readonly/i);

      workerDb.$client.run("PRAGMA query_only = OFF;");
      expect(flushStorageDatabase(reply)).toBeTrue();
      expect(acknowledgements).toHaveLength(1);
      expect(readWhitelistIdsFromDisk(dbPath)).toEqual([401, 402]);
    } finally {
      consoleError.mockRestore();
    }

    // 4. 只读连接允许读取，但运行期写入持续报 SQLITE_READONLY 并在耗尽重试后触发 fatal。
    resetStorageDatabaseCache();
    acknowledgements = [];
    const readonlyDb: StorageDatabase = openStorageDatabase({ path: dbPath, readonly: true });
    storageDatabaseHandle.current = readonlyDb;
    const reader = prepareStorageDatabaseReader(readonlyDb);
    expect(readStoredIdentityPolicies(reader, "whitelist", [401]).map((row: { id: number }): number => row.id))
      .toEqual([401]);

    let fatalCalls: number = 0;
    storageWriteFatalReply.current = (): void => {
      fatalCalls += 1;
    };
    const readonlyErrorSpy = spyOn(console, "error").mockImplementation((): void => {});
    try {
      handleIdentityPolicyWrite(whitelistWrite(403, 1), reply);
      for (let attempt: number = 1; attempt <= STORAGE_WRITE_MAX_FAILURES; attempt += 1) {
        expect(flushStorageDatabase(reply)).toBeFalse();
      }
      expect(fatalCalls).toBe(1);
      expect(acknowledgements).toEqual([]);
      expect(String(readonlyErrorSpy.mock.calls[0]?.[1])).toMatch(/SQLITE_READONLY|readonly/i);
      expect(readWhitelistIdsFromDisk(dbPath)).toEqual([401, 402]);
    } finally {
      readonlyErrorSpy.mockRestore();
    }
  });

  test("SQLITE_CORRUPT 损坏输入在启动校验被拒绝，运行期遇到损坏页不发 ACK 并触发 fatal", async () => {
    // 1. 文件头损坏：启动读取谱系与完整性检查均直接拒绝。
    const badHeaderPath: string = createIsolatedWalDb();
    await Bun.write(badHeaderPath, "THIS-IS-NOT-A-SQLITE-DATABASE-FILE-CORRUPTED-HEADER-BYTES-0123456789");
    const badHeaderDb: StorageDatabase = openStorageDatabase({ path: badHeaderPath });
    try {
      expect((): void => assertStorageDatabaseIntegrity(badHeaderDb, badHeaderPath))
        .toThrow(/file is not a database|SQLITE_NOTADB|SQLITE_CORRUPT/i);
      expect((): unknown => readStorageDatabaseMigrationJournal(badHeaderDb, badHeaderPath))
        .toThrow(/file is not a database|SQLITE_NOTADB|SQLITE_CORRUPT/i);
    } finally {
      closeStorageDatabase(badHeaderDb);
    }

    // 2. 合法 SQLite 文件头但破坏表 B-tree 数据页：启动 PRAGMA integrity_check 拒绝。
    const corruptPageRoot: string = mkdtempSync(join(tmpdir(), "copy-ninjia-sqlite-corrupt-page-"));
    tempRoots.push(corruptPageRoot);
    const corruptPagePath: string = join(corruptPageRoot, "storage.sqlite");
    createStorageDatabase(corruptPagePath);
    const populator: StorageDatabase = openStorageDatabase({ path: corruptPagePath });
    try {
      const entries = new Map<number, { data: string }>();
      for (let id: number = 1; id <= 40; id += 1) {
        entries.set(id, { data: whitelistWrite(id, 1).data! });
      }
      commitStorageDatabaseChanges(prepareStorageDatabaseWriter(populator), {
        whitelist: entries,
        blocklist: new Map(),
        temporaryAdBypass: new Map(),
        removals: new Map(),
        chatStates: new Map(),
        chatQa: new Map(),
        adPackBlacklists: { sticker: new Map(), emoji: new Map() },
        aiContexts: new Map(),
      });
    } finally {
      closeStorageDatabase(populator);
    }

    const bytes: Uint8Array = await Bun.file(corruptPagePath).bytes();
    const pageSize: number = (bytes[16]! << 8) | bytes[17]!;
    expect(bytes.length).toBeGreaterThan(pageSize * 2);
    // 保留第 1 页文件头，破坏后续页的 B-tree 结构字节。
    for (let offset: number = pageSize; offset < bytes.length; offset += 1) {
      bytes[offset] = 0xff;
    }
    await Bun.write(corruptPagePath, bytes);

    const corruptPageDb: StorageDatabase = openStorageDatabase({ path: corruptPagePath });
    try {
      expect((): void => assertStorageDatabaseIntegrity(corruptPageDb, corruptPagePath))
        .toThrow(/SQLITE_CORRUPT|malformed|expected SQLite integrity_check to return exactly ok/i);
    } finally {
      closeStorageDatabase(corruptPageDb);
    }

    // 3. 运行期事务写入损坏主库失败且不 ACK，耗尽重试后触发 fatal。
    const runtimeCorruptDb: StorageDatabase = openStorageDatabase({ path: corruptPagePath });
    storageDatabaseHandle.current = runtimeCorruptDb;
    let fatalCalls: number = 0;
    storageWriteFatalReply.current = (): void => {
      fatalCalls += 1;
    };
    const corruptErrorSpy = spyOn(console, "error").mockImplementation((): void => {});
    try {
      pendingWhitelistWrites.set(999, { data: whitelistWrite(999, 1).data, revision: 1 });
      for (let attempt: number = 1; attempt <= STORAGE_WRITE_MAX_FAILURES; attempt += 1) {
        expect(flushStorageDatabase(reply)).toBeFalse();
      }
      expect(fatalCalls).toBe(1);
      expect(acknowledgements).toEqual([]);
      expect(String(corruptErrorSpy.mock.calls[0]?.[1])).toMatch(/SQLITE_CORRUPT|malformed/i);
    } finally {
      corruptErrorSpy.mockRestore();
    }
  });
});
