import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES } from
  "../../packages/consts/antiRaid/blocklist";
import { DEFAULT_WHITELIST_PERMISSIONS } from
  "../../packages/consts/whitelist";
import { getTimeZone } from "../../packages/config/time";
import {
  encodeBlocklistEntryData,
  encodePendingBlockedRemovalData,
  encodeWhitelistEntryData,
} from "../../packages/database/codec/identity";
import {
  closeStorageDatabase,
  openStorageDatabase,
} from "../../packages/database/interact/connection";
import { bootstrapStorageDatabase } from
  "../../packages/database/interact/initialization";
import { assertStoredIdentityPolicies } from
  "../../packages/database/interact/inspection";
import { decodeStoredPendingRemovals } from
  "../../packages/database/validation/storageRows";
import type { PendingBlockedRemoval } from "../../packages/types/blocklist";
import type {
  StorageDatabase,
  StoredPendingRemovalRow,
} from "../../packages/types/storageDatabase";

const SOURCE: string = "memory/storage.db";
const tempDirs: string[] = [];

afterEach((): void => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function withBootstrappedDatabase(run: (database: StorageDatabase, path: string) => void): void {
  const directory: string = mkdtempSync(join(tmpdir(), "copy-ninjia-storage-rows-"));
  tempDirs.push(directory);
  const path: string = join(directory, "storage.sqlite");
  bootstrapStorageDatabase(path, getTimeZone());
  const database: StorageDatabase = openStorageDatabase({
    path,
    requireWritableAccess: true,
  });
  try {
    run(database, path);
  } finally {
    closeStorageDatabase(database);
  }
}

function pendingRemoval(removalId: number): PendingBlockedRemoval {
  return {
    params: {
      chatId: -1_001,
      probeMembership: true,
      removalId,
    },
    createdAt: 1_000,
    attempts: 0,
    lastFailure: null,
  };
}

function storedPendingRemovals(count: number): readonly StoredPendingRemovalRow[] {
  return Array.from(
    { length: count },
    (_value: unknown, index: number): StoredPendingRemovalRow => {
      const removalId: number = index + 1;
      return {
        removalId,
        data: encodePendingBlockedRemovalData(
          pendingRemoval(removalId),
          `${SOURCE}:pending_blocked_removals[${removalId}].data`
        ),
      };
    }
  );
}

describe("SQLite 持久化行启动校验", () => {
  test("待踢 outbox 解码不再用运行时容量硬顶拒绝启动恢复", () => {
    const rows: readonly StoredPendingRemovalRow[] = storedPendingRemovals(
      BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES + 1
    );

    expect(decodeStoredPendingRemovals(rows, SOURCE).values).toHaveLength(
      BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES + 1
    );
  });

  test("assertStoredIdentityPolicies 校验三张身份表并在错误冷路径保留精确表行来源", () => {
    const meta = { firstName: "Ada", lastName: "L", username: "ada" } as const;
    const validWhitelist: string = encodeWhitelistEntryData({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta,
    });
    const validBlocklist: string = encodeBlocklistEntryData({
      blockedAt: "2026/08/27 12:00:00",
      meta,
    });

    withBootstrappedDatabase((database: StorageDatabase, path: string): void => {
      database.$client.run("INSERT INTO permission_list (id, policy) VALUES (11, jsonb(?1));", [validWhitelist]);
      database.$client.run("INSERT INTO blocklist_entries (id, data) VALUES (12, jsonb(?1));", [validBlocklist]);
      database.$client.run(
        "INSERT INTO temporary_ad_bypass_entries (id, ad_bypass, ad_bypass_granted_at, qualified_days, send_count, counted_at, qualified_at) VALUES (13, 0, NULL, 0, 1, 1000, NULL);"
      );
      expect((): void => assertStoredIdentityPolicies(database, path)).not.toThrow();

      // permission_list 非法主键与非法载荷
      database.$client.run("INSERT INTO permission_list (id, policy) VALUES (0, jsonb(?1));", [validWhitelist]);
      expect((): void => assertStoredIdentityPolicies(database, path))
        .toThrow(`${path}:permission_list[0].policy: $.id must be`);
      database.$client.run("DELETE FROM permission_list WHERE id = 0;");

      database.$client.run(
        "UPDATE permission_list SET policy = jsonb(?1) WHERE id = 11;",
        [JSON.stringify({ permissions: { ...DEFAULT_WHITELIST_PERMISSIONS, isCanMute: "yes" }, meta })]
      );
      expect((): void => assertStoredIdentityPolicies(database, path))
        .toThrow(`${path}:permission_list[11].policy: $.permissions.isCanMute must be a boolean.`);
      database.$client.run("UPDATE permission_list SET policy = jsonb(?1) WHERE id = 11;", [validWhitelist]);

      // blocklist_entries 非法主键与非法载荷
      database.$client.run("INSERT INTO blocklist_entries (id, data) VALUES (0, jsonb(?1));", [validBlocklist]);
      expect((): void => assertStoredIdentityPolicies(database, path))
        .toThrow(`${path}:blocklist_entries[0].data: $.id must be`);
      database.$client.run("DELETE FROM blocklist_entries WHERE id = 0;");

      database.$client.run(
        "UPDATE blocklist_entries SET data = jsonb(?1) WHERE id = 12;",
        [JSON.stringify({ blockedAt: "2026/02/29 00:00:00", meta })]
      );
      expect((): void => assertStoredIdentityPolicies(database, path))
        .toThrow(`${path}:blocklist_entries[12].data: $.blockedAt must be`);
      database.$client.run("UPDATE blocklist_entries SET data = jsonb(?1) WHERE id = 12;", [validBlocklist]);

      // temporary_ad_bypass_entries 非法主键、非法 ad_bypass 布尔整数与非法活动字段
      database.$client.run("PRAGMA ignore_check_constraints = ON;");
      database.$client.run(
        "INSERT INTO temporary_ad_bypass_entries (id, ad_bypass, ad_bypass_granted_at, qualified_days, send_count, counted_at, qualified_at) VALUES (0, 0, NULL, 0, 1, 1000, NULL);"
      );
      expect((): void => assertStoredIdentityPolicies(database, path))
        .toThrow(`${path}:temporary_ad_bypass_entries[0]: $.id must be`);
      database.$client.run("DELETE FROM temporary_ad_bypass_entries WHERE id = 0;");

      database.$client.run("UPDATE temporary_ad_bypass_entries SET ad_bypass = 2 WHERE id = 13;");
      expect((): void => assertStoredIdentityPolicies(database, path))
        .toThrow(`${path}:temporary_ad_bypass_entries[13].ad_bypass: expected SQLite integer 0 or 1.`);
      database.$client.run("UPDATE temporary_ad_bypass_entries SET ad_bypass = 0 WHERE id = 13;");

      database.$client.run("UPDATE temporary_ad_bypass_entries SET send_count = -1 WHERE id = 13;");
      expect((): void => assertStoredIdentityPolicies(database, path))
        .toThrow(`${path}:temporary_ad_bypass_entries[13]: $.send_count must be a positive safe integer.`);
      database.$client.run("PRAGMA ignore_check_constraints = OFF;");
    });
  });
});
