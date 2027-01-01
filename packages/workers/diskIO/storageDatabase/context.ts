/**
 * Disk I/O Worker 独占 SQLite 连接访问、连接级预编译语句缓存与错误定位路径辅助函数。
 */
import { storageDatabaseHandle, storageDatabaseReaders } from "../../../cache/workers/diskIO/storageDatabase";
import { IDENTITY_DATABASE_PATH } from "../../../consts/paths";
import { prepareStorageDatabaseReader } from "../../../database/interact/reader";
import { storageRowSource } from "../../../database/validation/storageRows";
import type { StorageDatabase, StorageDatabaseReader } from "../../../types/storageDatabase";

/**
 * 返回 Disk I/O Worker 独占连接；hydrate 前调用一律视为生命周期错误。
 * @returns 已打开的共享 SQLite 数据库连接。
 */
export function requireStorageDatabase(): StorageDatabase {
  const database: StorageDatabase | null = storageDatabaseHandle.current;
  if (database === null) {
    throw new Error(`${IDENTITY_DATABASE_PATH}: database must be loaded before use.`);
  }
  return database;
}

/**
 * 按当前独占连接读取或构建连接级预编译语句缓存；同一连接首次调用时由 prepare 构造并写入 WeakMap，之后直接复用。
 * @param cache 以数据库连接为键的连接级 WeakMap 缓存。
 * @param prepare 首次访问当前连接时的预编译语句构造方法。
 * @returns 当前数据库连接对应的预编译语句集合。
 */
export function perConnection<T>(
  cache: WeakMap<StorageDatabase, T>,
  prepare: (database: StorageDatabase) => T
): T {
  const database: StorageDatabase = requireStorageDatabase();
  const cached: T | undefined = cache.get(database);
  if (cached !== undefined) return cached;
  const prepared: T = prepare(database);
  cache.set(database, prepared);
  return prepared;
}

/**
 * 取独占连接上的整套预编译读语句；同一连接首次调用时建好挂进连接级缓存，之后复用。
 * @returns 当前连接的预编译读取语句集合。
 */
export function requireStorageDatabaseReader(): StorageDatabaseReader {
  return perConnection(storageDatabaseReaders, prepareStorageDatabaseReader);
}

/**
 * 统一生成当前部署数据库业务行的安全来源路径。
 * @param table 业务表名。
 * @param id 行主键值。
 * @returns 用于错误报告的 `<dbPath>:<table>[<id>]` 来源标识。
 */
export function storageSource(table: string, id: number | string): string {
  return storageRowSource(IDENTITY_DATABASE_PATH, table, id);
}

/**
 * 校验写消息携带的 revision 为正安全整数。
 * @param revision 待校验的版本号。
 * @param source 错误报告使用的行来源路径。
 */
export function assertPositiveRevision(revision: number, source: string): void {
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error(`${source}: revision must be a positive safe integer.`);
  }
}

/** 带可空 `data` 删除墓碑的待提交写入项最小约束。 */
export interface PendingNullableDataWrite {
  /** 待提交载荷文本；`null` 表示删除该主键。 */
  readonly data: string | null;
}

/**
 * 将已提交主键集合与待提交事务缓冲（`data === null` 视为删除墓碑）叠加为当前有效主键集合。
 * @param committed 已提交到 SQLite 的只读主键集合。
 * @param pending 待提交的事务缓冲映射；无待提交项时传 `undefined`。
 * @returns 叠加未提交变更后的有效主键集合。
 */
export function overlayEffectiveKeys<K>(
  committed: ReadonlySet<K>,
  pending: ReadonlyMap<K, PendingNullableDataWrite> | undefined
): Set<K> {
  const keys: Set<K> = new Set<K>(committed);
  if (pending !== undefined) {
    for (const [key, write] of pending) {
      if (write.data === null) keys.delete(key);
      else keys.add(key);
    }
  }
  return keys;
}

/**
 * 结合已提交主键集合与待提交事务缓冲（`data === null` 视为删除墓碑），以 O(1)+O(pending)
 * 计算写入 `incomingKey`（非删除）后的有效主键总数，避免为单次写入容量校验重建完整 `Set`。
 * @param committed 已提交到 SQLite 的只读主键集合。
 * @param pending 待提交的事务缓冲映射；无待提交项时传 `undefined`。
 * @param incomingKey 本次待写入（`data !== null`）的目标主键。
 * @returns 写入该主键后的有效主键总数。
 */
export function countEffectiveKeysAfterUpsert<K>(
  committed: ReadonlySet<K>,
  pending: ReadonlyMap<K, PendingNullableDataWrite> | undefined,
  incomingKey: K
): number {
  let count: number = committed.size;
  let incomingAlreadyEffective: boolean = committed.has(incomingKey);
  if (pending !== undefined) {
    for (const [key, write] of pending) {
      const inCommitted: boolean = committed.has(key);
      if (write.data === null) {
        if (inCommitted) count -= 1;
        if (key === incomingKey) incomingAlreadyEffective = false;
      } else {
        if (!inCommitted) count += 1;
        if (key === incomingKey) incomingAlreadyEffective = true;
      }
    }
  }
  return incomingAlreadyEffective ? count : count + 1;
}
