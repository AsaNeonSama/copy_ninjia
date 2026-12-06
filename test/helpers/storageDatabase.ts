/** 共享 SQLite 存储测试夹具：WAL 模式开启与 `ad_pack_blacklists` 全表回读。 */

import { asc } from "drizzle-orm";
import {
  closeStorageDatabase,
  openStorageDatabase,
} from "../../packages/database/interact/connection";
import { adPackBlacklists } from "../../packages/database/schema/adPackBlacklist";
import type {
  StorageDatabase,
  StoredAdPackBlacklistRow,
} from "../../packages/types/storageDatabase";

/**
 * 打开指定路径的共享存储数据库，设置 WAL 模式后关闭连接（供停机与真实线程测试复用）。
 *
 * @param path SQLite 数据库文件的路径。
 */
export function enableStorageDatabaseWal(path: string): void {
  const database: StorageDatabase = openStorageDatabase({ path });
  try {
    database.$client.run("PRAGMA journal_mode = WAL;");
  } finally {
    closeStorageDatabase(database);
  }
}

/**
 * 读取 `ad_pack_blacklists` 全表已提交行（按 `(kind, pack)` 升序；供测试与冷迁移核验使用）。
 *
 * @param database 共享存储数据库连接。
 * @returns `ad_pack_blacklists` 表中的全部原始行列表。
 */
export function readStoredAdPackBlacklists(
  database: StorageDatabase
): readonly StoredAdPackBlacklistRow[] {
  return database
    .select({
      kind: adPackBlacklists.kind,
      pack: adPackBlacklists.pack,
    })
    .from(adPackBlacklists)
    .orderBy(asc(adPackBlacklists.kind), asc(adPackBlacklists.pack))
    .all();
}
