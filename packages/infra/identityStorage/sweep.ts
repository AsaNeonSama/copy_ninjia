import * as diskIO from "../diskIO";
import {
  identityEntryCounts,
  identityPolicyCache,
  identityWriteRevision,
  unacknowledgedIdentityWrites,
} from "../../cache/main/identityStorage";
import { BLOCKLIST_SWEEP_PAGE_SIZE } from
  "../../consts/identityStorage";
import {
  assertTelegramIdentityId,
  decodeBlocklistEntryData,
} from "../../database/codec/identity";
import {
  awaitCursorPageFlushBarrier,
  compareNumbersAscending,
  validateCursorPage,
} from "../../libs/pagination";
import {
  currentIdentityPolicyText,
  rawIdentityPolicyRows,
} from "./shared";
import type { DomainFlushOutcome } from "../../types/diskIO/replies";
import type { BlocklistEntryData, IdentityPolicyTable } from "../../types/identityPolicy";
import type {
  IdentityIdPage,
  IdentityPolicyRawReadResult,
} from "../../types/identityStorage";

/**
 * 是否至少存在一个黑名单身份；只读启动计数，不持有整表 ID。
 *
 * @returns 当前黑名单条目总数大于 `0` 时返回 `true`，否则返回 `false`。
 */
export function hasAnyBlockedIdentity(): boolean {
  return identityEntryCounts.blocklist > 0;
}

/**
 * 按稳定主键游标读取一页名单 ID：读取前提交该名单的事务，并确认 flush 发出前已登记的
 * 本地 revision 均已 ACK。flush 期间新排入的写（如并发 `/block`、回执驱动的销号计数）
 * 不属于这一批、不参与核对，由之后的读取叠加本地最终值覆盖。黑名单页供群级补扫，
 * 白名单页供 Mini App 分页列举。
 *
 * @param table 名单类型（白名单或黑名单）。
 * @param afterId 上一页末尾的身份 ID 游标；读取首页时传 `null`。
 * @returns 经事务落盘与契约校验后的名单 ID 游标页。
 */
export async function readIdentitySweepPage(
  table: IdentityPolicyTable,
  afterId: number | null
): Promise<IdentityIdPage> {
  const coveredRevision: number = identityWriteRevision.current;
  await awaitCursorPageFlushBarrier({
    pageLabel: "Identity ID page",
    scopeLabel: table,
    coveredRevision,
    flush: (): Promise<DomainFlushOutcome> => diskIO.flushDiskIODomain(table),
    unacknowledgedWrites: unacknowledgedIdentityWrites(table),
  });
  const page: IdentityIdPage = await diskIO.readIdentityIdPage(table, afterId);
  validateCursorPage({
    items: page.ids,
    afterCursor: afterId,
    nextCursor: page.nextCursor,
    done: page.done,
    pageSize: BLOCKLIST_SWEEP_PAGE_SIZE,
    pageLabel: "Identity ID page",
    nonFinalPageLabel: "identity ID page",
    assertKey: (id: number): void => assertTelegramIdentityId(id, "identity ID page"),
    compare: compareNumbersAscending,
  });
  return page;
}

/**
 * durable outbox flush 后复核一个有界处置页；迟到的本地最终值覆盖数据库旧值。
 *
 * @param ids 待复核是否仍在黑名单中的身份 ID 列表（最多 `BLOCKLIST_SWEEP_PAGE_SIZE` 条）。
 * @returns 当前仍处于黑名单中的身份 ID 只读列表。
 */
export async function retainCurrentlyBlockedIdentityIds(
  ids: readonly number[]
): Promise<readonly number[]> {
  if (ids.length > BLOCKLIST_SWEEP_PAGE_SIZE) {
    throw new Error(
      `Blocklist reconciliation accepts at most ${BLOCKLIST_SWEEP_PAGE_SIZE} IDs.`
    );
  }
  if (ids.length === 0) return [];
  const reply: IdentityPolicyRawReadResult = await diskIO.readIdentityPolicies(ids);
  const requested: Set<number> = new Set(ids);
  const rows: Map<number, string> = rawIdentityPolicyRows(
    reply.blocklist,
    requested,
    "blocklist"
  );
  const retained: number[] = [];
  for (const id of ids) {
    if (currentIdentityPolicyText("blocklist", id, rows.get(id)) !== null) {
      retained.push(id);
    }
  }
  return retained;
}

/**
 * 挑出当前黑名单条目带 participantInvalidCount 的身份，不回填 LRU。
 * 已缓存的只 peek，不改变淘汰顺序；冷缺失按页读库并叠加本地未 ACK 最终值。
 *
 * @param ids 待检查是否带有非空 `participantInvalidCount` 的身份 ID 列表。
 * @returns 当前仍在黑名单且 `participantInvalidCount !== undefined` 的身份 ID 只读列表。
 */
export async function retainParticipantInvalidBlocklistIds(
  ids: readonly number[]
): Promise<readonly number[]> {
  const retained: number[] = [];
  const cold: number[] = [];
  for (const id of ids) {
    const cached: Readonly<BlocklistEntryData> | null | undefined =
      identityPolicyCache.peek(id)?.blocklist;
    if (cached === undefined) cold.push(id);
    else if (cached?.participantInvalidCount !== undefined) retained.push(id);
  }
  for (
    let index: number = 0;
    index < cold.length;
    index += BLOCKLIST_SWEEP_PAGE_SIZE
  ) {
    const chunk: readonly number[] =
      cold.slice(index, index + BLOCKLIST_SWEEP_PAGE_SIZE);
    const reply: IdentityPolicyRawReadResult = await diskIO.readIdentityPolicies(chunk);
    const rows: Map<number, string> = rawIdentityPolicyRows(
      reply.blocklist,
      new Set(chunk),
      "blocklist"
    );
    for (const id of chunk) {
      const text: string | null = currentIdentityPolicyText("blocklist", id, rows.get(id));
      if (
        text !== null &&
        decodeBlocklistEntryData(text, `blocklist_entries[${id}].data`)
          .participantInvalidCount !== undefined
      ) {
        retained.push(id);
      }
    }
  }
  return retained;
}
