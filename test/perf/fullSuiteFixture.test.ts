import { expect, test } from "bun:test";
import {
  buildAdPackBlacklistRows,
  buildAiMemorySnapshot,
  buildTemporaryAdBypassRows,
  buildWedMemberEntries,
  fixtureCounts,
} from "../../scripts/perf/fullSuite/fixture";
import {
  COLD_START_AD_PACK_BLACKLIST_ROWS,
  COLD_START_AI_MEMORY_CHATS,
  COLD_START_AI_MEMORY_MESSAGES,
  COLD_START_AI_MEMORY_SUMMARIES,
  COLD_START_TEMPORARY_AD_BYPASS_ROWS,
  COLD_START_WED_MEMBER_CHATS,
  COLD_START_WED_MEMBERS_PER_CHAT,
} from "../../scripts/perf/fullSuite/constants";
import {
  assertAdPackBlacklistKind,
  assertAdPackBlacklistPack,
} from "../../packages/database/codec/adPackBlacklist";
import { assertTemporaryAdBypassActivity } from "../../packages/database/codec/temporaryAdBypass";
import { parseAiMemorySnapshot } from "../../packages/libs/persistedSnapshotCodec";
import { parseWedMemberFile, serializeWedMemberEntries } from "../../packages/libs/wedMemberFile";
import type { AiMemorySnapshot } from "../../packages/types/aiChat/memory";

test("全量基准的满容量 AI 夹具通过生产恢复解码", (): void => {
  for (let index: number = 0; index < COLD_START_AI_MEMORY_CHATS; index++) {
    const snapshot: AiMemorySnapshot = parseAiMemorySnapshot(
      buildAiMemorySnapshot(index),
      `performance fixture:chat_states[${index}].ai_context`
    );
    expect(snapshot.buffer).toHaveLength(COLD_START_AI_MEMORY_MESSAGES);
    expect(snapshot.summaries).toHaveLength(COLD_START_AI_MEMORY_SUMMARIES);
    expect(snapshot.buffer[0]?.at).toBe("2026/01/01 09:00:00");
  }
});

test("全量基准的广告包黑名单、临时免检与 /wed 名册夹具通过生产解码与校验", (): void => {
  const adPacks = buildAdPackBlacklistRows();
  expect(adPacks).toHaveLength(COLD_START_AD_PACK_BLACKLIST_ROWS);
  let stickerCount: number = 0;
  let emojiCount: number = 0;
  for (const row of adPacks) {
    assertAdPackBlacklistKind(row.kind, "fixture:ad_pack_blacklists");
    assertAdPackBlacklistPack(row.pack, "fixture:ad_pack_blacklists");
    if (row.kind === "sticker") stickerCount += 1;
    else emojiCount += 1;
  }
  expect(stickerCount).toBeGreaterThan(0);
  expect(emojiCount).toBeGreaterThan(0);

  const temporaryRows = buildTemporaryAdBypassRows();
  expect(temporaryRows).toHaveLength(COLD_START_TEMPORARY_AD_BYPASS_ROWS);
  assertTemporaryAdBypassActivity(temporaryRows[0]!, "fixture:temporary_ad_bypass[0]");
  assertTemporaryAdBypassActivity(
    temporaryRows[temporaryRows.length - 1]!,
    "fixture:temporary_ad_bypass[last]"
  );

  const wedEntries: readonly number[] = buildWedMemberEntries(0);
  const parsedWed: Map<number, number> = parseWedMemberFile(
    JSON.parse(serializeWedMemberEntries(wedEntries)) as unknown,
    "fixture:memory/wed/-1002000000000.json"
  );
  expect(parsedWed.size).toBe(COLD_START_WED_MEMBERS_PER_CHAT);

  const counts = fixtureCounts();
  expect(counts.adPackBlacklistEntries).toBe(COLD_START_AD_PACK_BLACKLIST_ROWS);
  expect(counts.temporaryAdBypassEntries).toBe(COLD_START_TEMPORARY_AD_BYPASS_ROWS);
  expect(counts.wedMemberChats).toBe(COLD_START_WED_MEMBER_CHATS);
  expect(counts.wedMemberEntries).toBe(
    COLD_START_WED_MEMBER_CHATS * COLD_START_WED_MEMBERS_PER_CHAT
  );
  expect(counts.totpEnabled).toBeTrue();
});
