import type { DiskIODomain } from "../../packages/types/diskIO/replies";
import { diskIOReplyStub, diskIOStub } from "../helpers/diskIOMock";
import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  DEFAULT_WHITELIST_PERMISSIONS,
  NON_WHITELIST_PERMISSIONS,
  TEMPORARY_AD_BYPASS_PERMISSIONS,
  WHITELIST_PERMISSION_KEYS,
} from "../../packages/consts/whitelist";
import { DAY_MS } from "../../packages/consts/time";
import { SUPER_ADMIN_USER_ID } from "../../packages/config/bot";
import type {
  DiskBusinessMessage,
  IdentityStoragePersistedReply,
} from "../../packages/types/diskIO";
import { identityFieldView } from "../helpers/identityCacheView";
import type { IdentityFieldView } from "../helpers/identityCacheView";

const whitelistField: IdentityFieldView<"whitelist"> = identityFieldView("whitelist");
const blocklistField: IdentityFieldView<"blocklist"> = identityFieldView("blocklist");
const temporaryAdBypassField: IdentityFieldView<"temporaryAdBypass"> = identityFieldView("temporaryAdBypass");

const diskMessages: DiskBusinessMessage[] = [];
const persistedListeners: ((reply: IdentityStoragePersistedReply) => void)[] = [];
/** Worker 放弃自愈、恢复缓冲顶到硬顶或同步拒收时，postDiskIO 返回 false。 */
let acceptDiskMessages: boolean = true;
const flushDiskIODomain = mock(
  async (domain: DiskIODomain) => {
    const writes: { table: "whitelist" | "blocklist"; id: number; revision: number }[] = [];
    for (const message of diskMessages) {
      if (message.type !== "identityPolicyWrite" || message.table !== domain) continue;
      writes.push({ table: message.table, id: message.id, revision: message.revision });
    }
    for (const listener of persistedListeners) {
      listener({
        type: "identityStoragePersisted",
        writes,
        temporaryAdBypassWrites: [],
        chatStateWrites: [],
        chatQaWrites: [],
        adPackBlacklistWrites: [],
        removalWrites: [],
      });
    }
    return { result: "flushed" as const };
  }
);

mock.module("../../packages/infra/diskIO", () => (diskIOStub({
  isDiskIOInitialized: (): boolean => false,
  onDiskIORespawn: (): void => {},
  onDiskIOReply: diskIOReplyStub({
    identityStoragePersisted: (listener: (reply: IdentityStoragePersistedReply) => void): void => {
      persistedListeners.push(listener);
    },
  }),
  relayLogMessage: (): boolean => true,
  postDiskIO: (message: DiskBusinessMessage): boolean => {
    diskMessages.push(message);
    return acceptDiskMessages;
  },
  flushDiskIODomain,
})));

const {
  resetIdentityStorageCache,
  unacknowledgedWhitelistWrites,
} = await import("../../packages/cache/main/identityStorage");
const { confirmIdentityPolicyPersisted } = await import("../../packages/infra/identityStorage");

const {
  enableAllWhitelistPermissions,
  getEffectiveWhitelistPermissions,
  getWhitelistPermissionQueryView,
  hasWhitelistPermission,
  isWhitelisted,
  promoteAdBypassWhitelistMembership,
  setWhitelistMembership,
  setWhitelistPermission,
} = await import("../../packages/infra/identityPolicy/whitelist");
const { isProtectedFromAdDisposal } = await import(
  "../../packages/antiRaid/memberFacts"
);
const { seedMissingIdentity: seedMissing } = await import("../helpers/identityStorage");

beforeEach(() => {
  diskMessages.length = 0;
  acceptDiskMessages = true;
  resetIdentityStorageCache();
  flushDiskIODomain.mockClear();
});

describe("SQLite 白名单运行时视图", () => {
  test("超级管理员由身份直接持有全部权限，不需要数据库条目", () => {
    expect(isWhitelisted(SUPER_ADMIN_USER_ID)).toBeTrue();
    expect(getEffectiveWhitelistPermissions(SUPER_ADMIN_USER_ID)).toEqual(
      expect.objectContaining({ isCanBlock: true, isCanUnBlock: true, isCanClearContext: true })
    );
  });

  test("清理上下文权限默认关闭，单独授予和撤销不依赖其他权限", () => {
    seedMissing(7);
    whitelistField.set(7, {
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: "Member", lastName: "", username: "" },
    });
    expect(hasWhitelistPermission(7, "isCanClearContext")).toBeFalse();
    setWhitelistPermission({ id: 7, key: "isCanClearContext", value: true });
    expect(hasWhitelistPermission(7, "isCanClearContext")).toBeTrue();
    enableAllWhitelistPermissions(7);
    setWhitelistPermission({ id: 7, key: "isCanClearContext", value: false });
    expect(hasWhitelistPermission(7, "isCanClearContext")).toBeFalse();
    expect(hasWhitelistPermission(SUPER_ADMIN_USER_ID, "isCanClearContext")).toBeTrue();
  });

  test("冷缺失与负缓存都按白名单外处理", () => {
    expect(isWhitelisted(7)).toBeFalse();
    expect(getWhitelistPermissionQueryView(7)).toBe(NON_WHITELIST_PERMISSIONS);
    expect(Object.values(getWhitelistPermissionQueryView(7)).every(
      (value: boolean): boolean => value === false
    )).toBeTrue();
    whitelistField.set(7, null);
    expect(isWhitelisted(7)).toBeFalse();
    expect(getWhitelistPermissionQueryView(7)).toBe(NON_WHITELIST_PERMISSIONS);
    expect(hasWhitelistPermission(7, "isCanMute")).toBeFalse();
    expect(diskMessages).toEqual([]);
  });

  test("上一东京日达标的临时广告免检只取得广告检测豁免", () => {
    const now: number = Date.now();
    seedMissing(7);
    temporaryAdBypassField.set(7, {
      adBypass: true,
      adBypassGrantedAt: now - DAY_MS,
      qualifiedDays: 7,
      sendCount: 8,
      countedAt: now - DAY_MS,
      qualifiedAt: now - DAY_MS,
    });

    expect(isWhitelisted(7)).toBeFalse();
    expect(isProtectedFromAdDisposal(SUPER_ADMIN_USER_ID, now)).toBeTrue();
    expect(isProtectedFromAdDisposal(7, now)).toBeTrue();
    expect(getEffectiveWhitelistPermissions(7)).toBe(TEMPORARY_AD_BYPASS_PERMISSIONS);
    expect(getWhitelistPermissionQueryView(7)).toBe(TEMPORARY_AD_BYPASS_PERMISSIONS);
    expect(hasWhitelistPermission(7, "isCanViewBotStatus")).toBeFalse();
    expect(hasWhitelistPermission(7, "isCanBypassAdDetection")).toBeTrue();
    expect(hasWhitelistPermission(7, "isCanBypassFloodControl")).toBeFalse();
    expect(hasWhitelistPermission(7, "isCanMute")).toBeFalse();
    for (const key of WHITELIST_PERMISSION_KEYS) {
      expect(hasWhitelistPermission(7, key))
        .toBe(key === "isCanBypassAdDetection");
    }

    temporaryAdBypassField.set(7, {
      adBypass: true,
      adBypassGrantedAt: now - 2 * DAY_MS,
      qualifiedDays: 1,
      sendCount: 8,
      countedAt: now - 2 * DAY_MS,
      qualifiedAt: now - 2 * DAY_MS,
    });
    expect(isProtectedFromAdDisposal(7, now)).toBeFalse();
    expect(getEffectiveWhitelistPermissions(7)).toBeUndefined();

    temporaryAdBypassField.set(7, null);
    expect(isWhitelisted(7)).toBeFalse();
    expect(isProtectedFromAdDisposal(7, now)).toBeFalse();
    expect(getEffectiveWhitelistPermissions(7)).toBeUndefined();
  });

  test("广告保护读口保护超级管理员、永久白名单与未过期临时广告免检", () => {
    seedMissing(9);
    whitelistField.set(9, {
      permissions: { ...DEFAULT_WHITELIST_PERMISSIONS, isCanBypassAdDetection: false },
      meta: { firstName: "Permanent", lastName: "", username: "" },
    });
    expect(isWhitelisted(9)).toBeTrue();
    expect(hasWhitelistPermission(9, "isCanBypassAdDetection")).toBeFalse();
    expect(isProtectedFromAdDisposal(9)).toBeTrue();

    seedMissing(10);
    whitelistField.set(10, {
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: "Bypass", lastName: "", username: "" },
    });
    expect(isProtectedFromAdDisposal(10)).toBeTrue();

    const now: number = Date.now();
    seedMissing(11);
    temporaryAdBypassField.set(11, {
      adBypass: true,
      adBypassGrantedAt: now,
      qualifiedDays: 1,
      sendCount: 8,
      countedAt: now,
      qualifiedAt: now,
    });
    expect(isProtectedFromAdDisposal(11, now)).toBeTrue();
    expect(isProtectedFromAdDisposal(11, now + 2 * DAY_MS)).toBeFalse();

    seedMissing(12);
    temporaryAdBypassField.set(12, {
      adBypass: false,
      adBypassGrantedAt: null,
      qualifiedDays: 0,
      sendCount: 1,
      countedAt: now,
      qualifiedAt: null,
    });
    expect(isProtectedFromAdDisposal(12, now)).toBeFalse();

    seedMissing(13);
    expect(isProtectedFromAdDisposal(13, now)).toBeFalse();
    expect(isProtectedFromAdDisposal(14, now)).toBeFalse();
  });

  test("新增成员写入完整默认权限和 Telegram meta", async () => {
    seedMissing(7);
    const result = await setWhitelistMembership({
      id: 7,
      enabled: true,
      meta: { firstName: "天才", lastName: "猫", username: "genius" },
    });

    expect(result).toEqual({ changed: true, permissions: DEFAULT_WHITELIST_PERMISSIONS });
    expect(result.permissions?.isCanWhiteOther).toBeFalse();
    expect(whitelistField.peek(7)).toEqual({
      permissions: DEFAULT_WHITELIST_PERMISSIONS,
      meta: { firstName: "天才", lastName: "猫", username: "genius" },
    });
    expect(diskMessages.at(-1)).toEqual(expect.objectContaining({
      type: "identityPolicyWrite",
      table: "whitelist",
      id: 7,
      revision: 1,
    }));
    expect(unacknowledgedWhitelistWrites.get(7)?.revision).toBe(1);
  });

  test("连续七日晋升只写入广告检测豁免权限", () => {
    seedMissing(8);

    expect(promoteAdBypassWhitelistMembership(8, {
      firstName: "Alice",
      lastName: "",
      username: "alice",
    })).toEqual({ changed: true, queued: true });
    expect(whitelistField.peek(8)).toEqual({
      permissions: TEMPORARY_AD_BYPASS_PERMISSIONS,
      meta: { firstName: "Alice", lastName: "", username: "alice" },
    });
    for (const key of WHITELIST_PERMISSION_KEYS) {
      expect(hasWhitelistPermission(8, key))
        .toBe(key === "isCanBypassAdDetection");
    }
  });

  test("未在白名单的身份提供 meta 时，单项 true 仅开启该项、all 全开、单项 false 幂等不写库", () => {
    seedMissing(20);
    const createdSingle = setWhitelistPermission({
      id: 20,
      key: "isCanMute",
      value: true,
      meta: { firstName: "Solo", lastName: "User", username: "solo_user" },
    });
    expect(createdSingle.changed).toBeTrue();
    for (const key of WHITELIST_PERMISSION_KEYS) {
      expect(createdSingle.permissions[key]).toBe(key === "isCanMute");
      expect(hasWhitelistPermission(20, key)).toBe(key === "isCanMute");
    }
    expect(whitelistField.peek(20)).toEqual({
      permissions: { ...NON_WHITELIST_PERMISSIONS, isCanMute: true },
      meta: { firstName: "Solo", lastName: "User", username: "solo_user" },
    });
    expect(diskMessages).toHaveLength(1);

    seedMissing(21);
    const noopFalse = setWhitelistPermission({
      id: 21,
      key: "isCanMute",
      value: false,
      meta: { firstName: "Noop", lastName: "", username: "" },
    });
    expect(noopFalse).toEqual({
      changed: false,
      permissions: NON_WHITELIST_PERMISSIONS,
    });
    expect(whitelistField.peek(21)).toBeNull();
    expect(isWhitelisted(21)).toBeFalse();
    expect(diskMessages).toHaveLength(1);

    seedMissing(22);
    const createdAll = enableAllWhitelistPermissions(22, {
      firstName: "All",
      lastName: "",
      username: "all_user",
    });
    expect(createdAll.changed).toBeTrue();
    for (const key of WHITELIST_PERMISSION_KEYS) {
      expect(createdAll.permissions[key]).toBeTrue();
    }
    expect(whitelistField.peek(22)?.meta).toEqual({
      firstName: "All",
      lastName: "",
      username: "all_user",
    });
    expect(diskMessages).toHaveLength(2);
  });

  test("未在白名单的身份省略 meta 时抛错，黑名单身份设 true/all 拒绝且设 false 幂等不写库", () => {
    seedMissing(23);
    expect(() => setWhitelistPermission({ id: 23, key: "isCanMute", value: true }))
      .toThrow("does not exist");
    expect(() => setWhitelistPermission({ id: 23, key: "isCanMute", value: false }))
      .toThrow("does not exist");
    expect(() => enableAllWhitelistPermissions(23))
      .toThrow("does not exist");
    expect(whitelistField.peek(23)).toBeNull();
    expect(diskMessages).toEqual([]);

    blocklistField.set(23, {
      blockedAt: "2026/08/11 00:00:00",
      meta: { firstName: "Blocked", lastName: "", username: "" },
    });
    expect(() => setWhitelistPermission({
      id: 23,
      key: "isCanMute",
      value: true,
      meta: { firstName: "Blocked", lastName: "", username: "" },
    })).toThrow("both whitelist and blocklist");
    expect(() => enableAllWhitelistPermissions(23, {
      firstName: "Blocked",
      lastName: "",
      username: "",
    })).toThrow("both whitelist and blocklist");
    expect(setWhitelistPermission({
      id: 23,
      key: "isCanMute",
      value: false,
      meta: { firstName: "Blocked", lastName: "", username: "" },
    })).toEqual({
      changed: false,
      permissions: NON_WHITELIST_PERMISSIONS,
    });
    expect(whitelistField.peek(23)).toBeNull();
    expect(diskMessages).toEqual([]);
  });

  test("新增缺 meta 或目标仍在黑名单时拒绝，不发布半份内存状态", () => {
    seedMissing(7);
    expect(() => setWhitelistMembership({ id: 7, enabled: true })).toThrow("metadata");
    blocklistField.set(7, {
      blockedAt: "2026/08/11 00:00:00",
      meta: { firstName: "Blocked", lastName: "", username: "" },
    });
    expect(() => setWhitelistMembership({
      id: 7,
      enabled: true,
      meta: { firstName: "Blocked", lastName: "", username: "" },
    })).toThrow("both whitelist and blocklist");
    expect(whitelistField.peek(7)).toBeNull();
  });

  test("单项与全开修改保留 meta，并用新 revision 覆盖未 ACK 最终值", async () => {
    seedMissing(7);
    await setWhitelistMembership({
      id: 7,
      enabled: true,
      meta: { firstName: "Alice", lastName: "", username: "alice" },
    });
    const changed = await setWhitelistPermission({ id: 7, key: "isCanMute", value: true });
    expect(changed.changed).toBeTrue();
    expect(whitelistField.peek(7)?.meta.username).toBe("alice");
    const all = await enableAllWhitelistPermissions(7);
    expect(all.changed).toBeTrue();
    expect(Object.values(all.permissions).every((value: boolean): boolean => value)).toBeTrue();
    expect(all.permissions.isCanWhiteOther).toBeTrue();
    expect(unacknowledgedWhitelistWrites.get(7)?.revision).toBe(3);
  });

  test("重复值幂等，删除发布负缓存并排队 tombstone", async () => {
    seedMissing(7);
    await setWhitelistMembership({
      id: 7,
      enabled: true,
      meta: { firstName: "Alice", lastName: "", username: "alice" },
    });
    expect((await setWhitelistPermission({
      id: 7,
      key: "isCanMute",
      value: DEFAULT_WHITELIST_PERMISSIONS.isCanMute,
    })).changed).toBeFalse();
    const removed = await setWhitelistMembership({ id: 7, enabled: false });
    expect(removed).toEqual({ changed: true, permissions: undefined });
    expect(whitelistField.peek(7)).toBeNull();
    expect(unacknowledgedWhitelistWrites.get(7)?.data).toBeNull();
    expect((await setWhitelistMembership({ id: 7, enabled: false })).changed).toBeFalse();
  });
});

describe("落盘投递被拒收时不得回执成功", () => {
  test("三条写入路径都抛错，交给命令的 mutationFailed 分支如实回执", async () => {
    seedMissing(7);
    acceptDiskMessages = false;
    // queueIdentityPolicyWrite 的返回值不得被忽略。
    expect(() => setWhitelistMembership({
      id: 7,
      enabled: true,
      meta: { firstName: "Alice", lastName: "", username: "alice" },
    })).toThrow("persistence Worker rejected it");

    acceptDiskMessages = true;
    setWhitelistMembership({
      id: 7,
      enabled: true,
      meta: { firstName: "Alice", lastName: "", username: "alice" },
    });
    acceptDiskMessages = false;
    expect(() => setWhitelistPermission({
      id: 7,
      key: "isCanMute",
      value: !DEFAULT_WHITELIST_PERMISSIONS.isCanMute,
    })).toThrow("persistence Worker rejected it");
    expect(() => enableAllWhitelistPermissions(7)).toThrow("persistence Worker rejected it");
    expect(() => setWhitelistMembership({ id: 7, enabled: false }))
      .toThrow("persistence Worker rejected it");
  });

  test("幂等命中不产生任何投递，因此也不会被拒收路径误伤", () => {
    seedMissing(7);
    setWhitelistMembership({
      id: 7,
      enabled: true,
      meta: { firstName: "Alice", lastName: "", username: "alice" },
    });
    diskMessages.length = 0;
    acceptDiskMessages = false;
    expect(setWhitelistPermission({
      id: 7,
      key: "isCanMute",
      value: DEFAULT_WHITELIST_PERMISSIONS.isCanMute,
    }).changed).toBeFalse();
    expect(diskMessages).toEqual([]);
  });

  test("投递失败后按同一值重试会补投未 ACK revision 并等事务确认", async () => {
    seedMissing(7);
    acceptDiskMessages = false;
    expect(() => setWhitelistMembership({
      id: 7,
      enabled: true,
      meta: { firstName: "Alice", lastName: "", username: "alice" },
    })).toThrow("persistence Worker rejected it");

    acceptDiskMessages = true;
    const retry = setWhitelistMembership({ id: 7, enabled: true });
    expect(retry.changed).toBeFalse();
    await expect(confirmIdentityPolicyPersisted("whitelist", 7, true)).resolves.toBeUndefined();

    expect(diskMessages).toHaveLength(2);
    expect(flushDiskIODomain).toHaveBeenCalledWith("whitelist");
    expect(unacknowledgedWhitelistWrites.has(7)).toBeFalse();
  });
});
