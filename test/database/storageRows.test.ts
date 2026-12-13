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
import {
  assertStoredAdPackBlacklists,
  assertStoredIdentityPolicies,
} from "../../packages/database/interact/inspection";
import {
  assertPendingRemovalBlocklistReferences,
  decodeStoredPendingRemovals,
} from "../../packages/database/validation/storageRows";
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

  test("待踢 outbox 解码拒绝非正安全整数 removal_id 及与主键不匹配的 params.removalId", () => {
    const validPayload: string = encodePendingBlockedRemovalData(
      pendingRemoval(1),
      `${SOURCE}:pending_blocked_removals[1].data`
    );
    for (const invalidId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect((): void => {
        decodeStoredPendingRemovals([{ removalId: invalidId, data: validPayload }], SOURCE);
      }).toThrow(`${SOURCE}:pending_blocked_removals[${invalidId}].data: removal_id must be a positive safe integer.`);
    }

    expect((): void => {
      decodeStoredPendingRemovals([{ removalId: 2, data: validPayload }], SOURCE);
    }).toThrow(`${SOURCE}:pending_blocked_removals[2].data: params.removalId must equal the row primary key.`);
  });

  test("assertPendingRemovalBlocklistReferences 拦截空黑名单的探测清扫与失效冻结用户引用", () => {
    withBootstrappedDatabase((database: StorageDatabase, path: string): void => {
      const probeMap: ReadonlyMap<number, PendingBlockedRemoval> = new Map([
        [1, pendingRemoval(1)],
      ]);
      expect((): void => {
        assertPendingRemovalBlocklistReferences(database, probeMap, path);
      }).toThrow(`${path}:pending_blocked_removals[1].data: sweep requires at least one blocklist entry.`);

      const frozenMap: ReadonlyMap<number, PendingBlockedRemoval> = new Map([
        [2, {
          params: {
            chatId: -1_001,
            probeMembership: false,
            userIds: [12, 99],
            removalId: 2,
          },
          createdAt: 1_000,
          attempts: 0,
          lastFailure: null,
        }],
      ]);
      const validBlocklist: string = encodeBlocklistEntryData({
        blockedAt: "2026/08/27 12:00:00",
        meta: { firstName: "Ada", lastName: "L", username: "ada" },
      });
      database.$client.run("INSERT INTO blocklist_entries (id, data) VALUES (12, jsonb(?1));", [validBlocklist]);

      expect((): void => {
        assertPendingRemovalBlocklistReferences(database, probeMap, path);
      }).not.toThrow();
      expect((): void => {
        assertPendingRemovalBlocklistReferences(database, frozenMap, path);
      }).toThrow(`${path}:pending_blocked_removals[2].data: frozen userIds must all exist in blocklist_entries.`);
    });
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

  test("assertStoredAdPackBlacklists 合法行通过并在错误冷路径保留精确表行来源", () => {
    withBootstrappedDatabase((database: StorageDatabase, path: string): void => {
      database.$client.run(
        "INSERT INTO ad_pack_blacklists (kind, pack) VALUES ('sticker', 'ValidPack_1'), ('emoji', 'ValidEmoji_2');"
      );
      expect((): void => assertStoredAdPackBlacklists(database, path)).not.toThrow();

      database.$client.run("PRAGMA ignore_check_constraints = ON;");
      database.$client.run(
        "INSERT INTO ad_pack_blacklists (kind, pack) VALUES ('invalid', 'Pack_1');"
      );
      expect((): void => assertStoredAdPackBlacklists(database, path))
        .toThrow(`${path}:ad_pack_blacklists[invalid:Pack_1]: $.kind must be`);
      database.$client.run("DELETE FROM ad_pack_blacklists WHERE kind = 'invalid';");

      database.$client.run(
        "INSERT INTO ad_pack_blacklists (kind, pack) VALUES ('sticker', 'bad-pack');"
      );
      expect((): void => assertStoredAdPackBlacklists(database, path))
        .toThrow(`${path}:ad_pack_blacklists[sticker:bad-pack]: $.pack must be`);
      database.$client.run("PRAGMA ignore_check_constraints = OFF;");
    });
  });
});
