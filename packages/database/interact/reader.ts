import { and, asc, eq, gt, sql } from "drizzle-orm";
import { adPackBlacklists } from "../schema/adPackBlacklist";
import { chatQa } from "../schema/chatQa";
import { chatStates } from "../schema/chatState";
import { blocklistEntries, permissionList } from "../schema/identityPolicy";
import { jsonbTextProjection } from "../schema/jsonb";
import { temporaryAdBypassEntries } from "../schema/temporaryAdBypass";
import type { SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { StorageDatabase, StorageDatabaseReader } from "../../types/storageDatabase";

/**
 * 生成列值属于指定 JSON 数组占位符展开集合的 SQL 条件。
 * @param column 待匹配的主键列定义。
 * @param placeholderName SQL 占位符名称（如 `"ids"` 或 `"packs"`）。
 * @returns `column IN (SELECT value FROM json_each(:placeholderName))` 的 SQL 片段。
 */
function valueInPlaceholderList(column: SQLiteColumn, placeholderName: string): SQL {
  return sql`${column} IN (SELECT value FROM json_each(${sql.placeholder(placeholderName)}))`;
}

/**
 * 为指定数据库连接预编译名单批量/单行与主键游标分页读取、临时广告免检批量/单行读取、
 * 广告包黑名单单行/批量与主键游标分页读取、群状态主键读取以及单群问答问题主键读取语句。
 * @param database 共享存储数据库连接。
 * @returns 绑定到该连接的预编译读取语句句柄集合。
 */
export function prepareStorageDatabaseReader(database: StorageDatabase): StorageDatabaseReader {
  return {
    whitelistPolicies: database
      .select({ id: permissionList.id, data: jsonbTextProjection(permissionList.data) })
      .from(permissionList)
      .where(valueInPlaceholderList(permissionList.id, "ids"))
      .prepare(),
    whitelistPolicyById: database
      .select({ id: permissionList.id, data: jsonbTextProjection(permissionList.data) })
      .from(permissionList)
      .where(eq(permissionList.id, sql.placeholder("id")))
      .prepare(),
    whitelistIdPageFirst: database
      .select({ id: permissionList.id })
      .from(permissionList)
      .orderBy(asc(permissionList.id))
      .limit(sql.placeholder("limit"))
      .prepare(),
    whitelistIdPageAfter: database
      .select({ id: permissionList.id })
      .from(permissionList)
      .where(gt(permissionList.id, sql.placeholder("afterId")))
      .orderBy(asc(permissionList.id))
      .limit(sql.placeholder("limit"))
      .prepare(),
    blocklistPolicies: database
      .select({ id: blocklistEntries.id, data: jsonbTextProjection(blocklistEntries.data) })
      .from(blocklistEntries)
      .where(valueInPlaceholderList(blocklistEntries.id, "ids"))
      .prepare(),
    blocklistPolicyById: database
      .select({ id: blocklistEntries.id, data: jsonbTextProjection(blocklistEntries.data) })
      .from(blocklistEntries)
      .where(eq(blocklistEntries.id, sql.placeholder("id")))
      .prepare(),
    blocklistIdPageFirst: database
      .select({ id: blocklistEntries.id })
      .from(blocklistEntries)
      .orderBy(asc(blocklistEntries.id))
      .limit(sql.placeholder("limit"))
      .prepare(),
    blocklistIdPageAfter: database
      .select({ id: blocklistEntries.id })
      .from(blocklistEntries)
      .where(gt(blocklistEntries.id, sql.placeholder("afterId")))
      .orderBy(asc(blocklistEntries.id))
      .limit(sql.placeholder("limit"))
      .prepare(),
    temporaryAdBypassActivities: database.select().from(temporaryAdBypassEntries)
      .where(valueInPlaceholderList(temporaryAdBypassEntries.id, "ids"))
      .prepare(),
    temporaryAdBypassActivityById: database.select().from(temporaryAdBypassEntries)
      .where(eq(temporaryAdBypassEntries.id, sql.placeholder("id")))
      .prepare(),
    adPackBlacklistByKey: database
      .select({ pack: adPackBlacklists.pack })
      .from(adPackBlacklists)
      .where(
        and(
          eq(adPackBlacklists.kind, sql.placeholder("kind")),
          eq(adPackBlacklists.pack, sql.placeholder("pack"))
        )
      )
      .prepare(),
    adPackBlacklistsByPacks: database
      .select({ pack: adPackBlacklists.pack })
      .from(adPackBlacklists)
      .where(
        and(
          eq(adPackBlacklists.kind, sql.placeholder("kind")),
          valueInPlaceholderList(adPackBlacklists.pack, "packs")
        )
      )
      .prepare(),
    adPackBlacklistPageFirst: database
      .select({ pack: adPackBlacklists.pack })
      .from(adPackBlacklists)
      .where(eq(adPackBlacklists.kind, sql.placeholder("kind")))
      .orderBy(asc(adPackBlacklists.pack))
      .limit(sql.placeholder("limit"))
      .prepare(),
    adPackBlacklistPageAfter: database
      .select({ pack: adPackBlacklists.pack })
      .from(adPackBlacklists)
      .where(
        and(
          eq(adPackBlacklists.kind, sql.placeholder("kind")),
          gt(adPackBlacklists.pack, sql.placeholder("afterPack"))
        )
      )
      .orderBy(asc(adPackBlacklists.pack))
      .limit(sql.placeholder("limit"))
      .prepare(),
    chatStateIds: database.select({ chatId: chatStates.chatId }).from(chatStates).prepare(),
    chatQaQuestionsByChat: database
      .select({ q: chatQa.q })
      .from(chatQa)
      .where(eq(chatQa.chatId, sql.placeholder("chatId")))
      .prepare(),
  };
}
