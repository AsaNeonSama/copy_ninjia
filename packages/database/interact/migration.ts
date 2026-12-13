import { lstatSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { IDENTITY_DATABASE_MIGRATIONS_DIR } from "../../consts/paths";
import { storageDatabaseSchema } from "../schema/storage";
import type {
  StorageDatabase,
  StorageDatabaseMigrationJournalEntry,
} from "../../types/storageDatabase";

/**
 * 清理建库或初始迁移中途失败留下的不完整 SQLite 数据库主文件及 rollback journal / WAL / SHM 旁路文件。
 * 清理失败时静默吞错，避免掩盖原始初始化或迁移异常。
 * @param path 目标 SQLite 数据库路径。
 */
export function removePartialStorageDatabaseFiles(path: string): void {
  for (const candidate of [path, `${path}-journal`, `${path}-wal`, `${path}-shm`]) {
    try {
      rmSync(candidate, { force: true });
    } catch {
      // 保留原始建库或迁移失败异常，不因清理失败覆盖根因。
    }
  }
}

/**
 * 创建新库并交给 Drizzle 内建 migrator 应用当前 schema 建表（生产启动不得调用）；目标目录项已存在（含悬空软链接）时拒绝覆盖。
 * 若建库或迁移中途失败，关闭连接并清理不完整数据库及 `-journal`/`-wal`/`-shm` 旁路文件后再抛出原异常。
 * @param path 新数据库文件的目标路径。
 */
export function createStorageDatabase(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(`${path}: target already exists; refusing to overwrite it.`);
  }
  let client: Database | null = null;
  try {
    client = new Database(path, {
      create: true,
      readwrite: true,
      strict: true,
      safeIntegers: false,
    });
    const database: StorageDatabase = drizzle({ client, schema: storageDatabaseSchema });
    migrate(database, { migrationsFolder: IDENTITY_DATABASE_MIGRATIONS_DIR });
  } catch (error: unknown) {
    if (client !== null) {
      try {
        client.close(false);
      } catch {
        // 保留原始建库/迁移异常，继续清理残留文件。
      }
      client = null;
    }
    removePartialStorageDatabaseFiles(path);
    throw error;
  } finally {
    client?.close(false);
  }
}

/**
 * 读取并严格校验 Drizzle 迁移谱系；启动据此拒绝未知历史。
 * @param database 共享存储数据库连接。
 * @param source 数据库来源路径标识，用于构造错误消息。
 * @returns 按 `created_at` 升序排列的迁移日志条目列表。
 */
export function readStorageDatabaseMigrationJournal(
  database: StorageDatabase,
  source: string
): readonly StorageDatabaseMigrationJournalEntry[] {
  const rows: StorageDatabaseMigrationJournalEntry[] = database.$client
    .query<StorageDatabaseMigrationJournalEntry, []>(
      "SELECT created_at AS createdAt, hash " +
      "FROM __drizzle_migrations ORDER BY created_at ASC;"
    )
    .all();
  for (const row of rows) {
    if (
      !Number.isSafeInteger(row.createdAt) ||
      row.createdAt < 1 ||
      !/^[a-f0-9]{64}$/.test(row.hash)
    ) {
      throw new Error(
        `${source}:__drizzle_migrations: expected positive timestamps and SHA-256 hashes.`
      );
    }
  }
  return rows;
}
