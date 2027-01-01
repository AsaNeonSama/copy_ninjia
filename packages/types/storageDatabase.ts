import type { Database } from "bun:sqlite";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { storageDatabaseSchema } from "../database/schema/storage";
import type { AdPackBlacklistCounts } from "./adPackBlacklist";
import type { StoredTemporaryAdBypassActivity } from "./temporaryAdBypass";

/** Drizzle 绑定 Bun SQLite 与共享运行时 schema 后的同步句柄。 */
export type StorageDatabase = BunSQLiteDatabase<typeof storageDatabaseSchema> & {
  $client: Database;
};

/** 黑白名单 JSONB 经 SQLite `json()` 规范化后的文本行。 */
export interface StoredIdentityPolicyRow {
  readonly id: number;
  readonly data: string;
}

/** 只投影黑白名单主键时使用的轻量数据库行。 */
export interface StoredIdentityIdRow {
  readonly id: number;
}

/** 待踢成员 JSONB 经 SQLite `json()` 规范化后的文本行。 */
export interface StoredPendingRemovalRow {
  readonly removalId: number;
  readonly data: string;
}

/** 生产启动分页读取的待踢行；data 为 null 表示存储形态或严格 JSONB 校验失败。 */
export interface StoredPendingRemovalStartupRow {
  readonly removalId: number;
  readonly data: string | null;
  readonly storageClass: string;
}

/** 群状态 JSONB 经 SQLite `json()` 规范化后的文本行。 */
export interface StoredChatStateRow {
  readonly chatId: number;
  readonly data: string;
}

/** 群问答表的一行。主键是 (chatId, q) 复合键，data 为载荷列。 */
export interface StoredChatQaRow {
  readonly chatId: number;
  readonly q: string;
  readonly data: string;
}

/** 广告包黑名单表的一行。主键是 `(kind, pack)` 复合键。 */
export interface StoredAdPackBlacklistRow {
  readonly kind: string;
  readonly pack: string;
}

/** SQLite 自身元数据表的一行。 */
export interface StoredStorageMetadataRow {
  readonly key: string;
  readonly data: string;
}

/** storage_metadata 中 time-zone 行的 JSON 正文；timeZone 为 Temporal 规范化后的 IANA 名。 */
export interface StorageTimeZoneMetadata {
  readonly timeZone: string;
}

/**
 * 生产启动恢复载荷；名单只取计数，群状态只恢复正文而不执行启动正确性校验。
 *
 * 不含 storage_metadata；元数据由 readStorageDatabaseSchemaMetadata 单独读取，早于业务表读取。
 */
export interface StorageDatabaseStartupRows {
  readonly permissionEntryCount: number;
  readonly blocklistEntryCount: number;
  readonly chatStates: readonly StoredChatStateRow[];
  readonly chatQa: readonly StoredChatQaRow[];
  readonly adPackBlacklistCounts: Readonly<AdPackBlacklistCounts>;
}

/** 事务缓冲中一项主键的最终 JSON 文本；null 表示删除。 */
export interface StorageDatabaseChange {
  readonly data: string | null;
}

/** 事务缓冲中一条广告包黑名单项的最终状态；`false` 表示删除该 `(kind, pack)`。 */
export interface StorageAdPackBlacklistChange {
  readonly blacklisted: boolean;
}

/** 一群 AI 上下文在事务缓冲中的最终快照文本；null 表示清空 `ai_context`。 */
export interface StorageAiContextChange {
  readonly snapshot: string | null;
}

/** Drizzle 迁移日志中用于严格识别部署谱系的一项。 */
export interface StorageDatabaseMigrationJournalEntry {
  readonly createdAt: number;
  readonly hash: string;
}

/** 一张 JSONB 表的 Drizzle data 声明及当前 SQLite 存储类型统计。 */
export interface StorageDatabaseJsonStorageRow {
  readonly tableName: string;
  readonly declaredType: string | null;
  readonly rowCount: number;
  readonly textRows: number;
  readonly blobRows: number;
  readonly invalidJsonbRows: number;
}

/**
 * 一条预编译的主键存在性查询；只用到按占位符取单行这一种调用。
 *
 * 占位符表与 Drizzle 的 `prepare().get()` 形参一致，为 `Record<string, unknown>`。
 * 本查询唯一的占位符是 `sql.placeholder("id")`。
 */
export interface StoredIdentityIdLookup {
  readonly get: (
    values: Record<string, unknown>
  ) => StoredIdentityIdRow | undefined;
}

/**
 * 一条预编译写语句；只用到按占位符执行这一种调用。占位符表照 Drizzle 的
 * `prepare().run()` 原样写成 `Record<string, unknown>`（同 StoredIdentityIdLookup）。
 */
interface StorageWriteStatement {
  readonly run: (values: Record<string, unknown>) => unknown;
}

/**
 * 统一事务提交用的整套预编译写语句，随连接一起存活：各业务表一条 upsert 与一条按主键
 * 删除，另有一条只改 `chat_states.ai_context` 的更新。
 */
export interface StorageDatabaseWriter {
  readonly database: StorageDatabase;
  readonly upsertWhitelist: StorageWriteStatement;
  readonly deleteWhitelist: StorageWriteStatement;
  readonly upsertBlocklist: StorageWriteStatement;
  readonly deleteBlocklist: StorageWriteStatement;
  readonly upsertTemporaryAdBypass: StorageWriteStatement;
  readonly deleteTemporaryAdBypass: StorageWriteStatement;
  readonly upsertRemoval: StorageWriteStatement;
  readonly deleteRemoval: StorageWriteStatement;
  readonly upsertChatState: StorageWriteStatement;
  readonly deleteChatState: StorageWriteStatement;
  readonly upsertChatQa: StorageWriteStatement;
  readonly deleteChatQa: StorageWriteStatement;
  readonly upsertAdPackBlacklist: StorageWriteStatement;
  readonly deleteAdPackBlacklist: StorageWriteStatement;
  readonly updateAiContext: StorageWriteStatement;
}

/**
 * `prepare().all()` 的读语句形态；占位值原样写成 `Record<string, unknown>`
 * （同 StoredIdentityIdLookup）。
 */
interface StorageReadStatement<TRow> {
  readonly all: (values?: Record<string, unknown>) => TRow[];
}

/**
 * `prepare().get()` 的按主键单行读语句形态；占位值原样写成 `Record<string, unknown>`。
 */
interface StorageReadByIdStatement<TRow> {
  readonly get: (values?: Record<string, unknown>) => TRow | undefined;
}

/**
 * 预热、容量闸与游标分页用的整套预编译读语句，随连接一起存活：三张身份表按 `ids` 占位
 * （JSON 数组文本，经 SQLite `json_each` 展开）批量读取，并各附一条 `WHERE id = :id` 单行快路径语句；
 * 黑白名单与广告包黑名单各提供首页与游标续页两条主键升序分页语句以保证 PK 索引查找；
 * 广告包黑名单表另提供按 `(kind, pack)` 单行快路径与按 `packs` JSON 数组批量查询语句；
 * 群状态表只读主键；群问答表提供按 `chat_id` 查询已提交问题主键的语句。
 */
export interface StorageDatabaseReader {
  readonly whitelistPolicies: StorageReadStatement<StoredIdentityPolicyRow>;
  readonly whitelistPolicyById: StorageReadByIdStatement<StoredIdentityPolicyRow>;
  readonly whitelistIdPageFirst: StorageReadStatement<StoredIdentityIdRow>;
  readonly whitelistIdPageAfter: StorageReadStatement<StoredIdentityIdRow>;
  readonly blocklistPolicies: StorageReadStatement<StoredIdentityPolicyRow>;
  readonly blocklistPolicyById: StorageReadByIdStatement<StoredIdentityPolicyRow>;
  readonly blocklistIdPageFirst: StorageReadStatement<StoredIdentityIdRow>;
  readonly blocklistIdPageAfter: StorageReadStatement<StoredIdentityIdRow>;
  readonly temporaryAdBypassActivities: StorageReadStatement<StoredTemporaryAdBypassActivity>;
  readonly temporaryAdBypassActivityById: StorageReadByIdStatement<StoredTemporaryAdBypassActivity>;
  readonly adPackBlacklistByKey: StorageReadByIdStatement<Pick<StoredAdPackBlacklistRow, "pack">>;
  readonly adPackBlacklistsByPacks: StorageReadStatement<Pick<StoredAdPackBlacklistRow, "pack">>;
  readonly adPackBlacklistPageFirst: StorageReadStatement<Pick<StoredAdPackBlacklistRow, "pack">>;
  readonly adPackBlacklistPageAfter: StorageReadStatement<Pick<StoredAdPackBlacklistRow, "pack">>;
  readonly chatStateIds: StorageReadStatement<Pick<StoredChatStateRow, "chatId">>;
  readonly chatQaQuestionsByChat: StorageReadStatement<Pick<StoredChatQaRow, "q">>;
}

/** 各身份关系各一条预编译语句，随连接一起存活。 */
export interface StoredIdentityIdLookups {
  readonly whitelist: StoredIdentityIdLookup;
  readonly blocklist: StoredIdentityIdLookup;
  readonly temporaryAdBypass: StoredIdentityIdLookup;
}
