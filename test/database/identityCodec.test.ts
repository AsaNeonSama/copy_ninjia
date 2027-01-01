import { describe, expect, test } from "bun:test";
import {
  decodeBlocklistEntryData,
  decodePendingBlockedRemovalData,
  decodeWhitelistEntryData,
  encodeBlocklistEntryData,
  encodePendingBlockedRemovalData,
  encodeWhitelistEntryData,
} from "../../packages/database/codec/identity";
import { BLOCKLIST_PARTICIPANT_INVALID_LIMIT } from "../../packages/consts/antiRaid/blocklist";
import { DEFAULT_WHITELIST_PERMISSIONS } from "../../packages/consts/whitelist";
import { InputValidationError } from "../../packages/libs/inputValidation";
import type { PendingBlockedRemoval } from "../../packages/types/blocklist";
import type { BlocklistEntryData, WhitelistEntryData } from "../../packages/types/identityPolicy";

function pendingRemovalJson(chatId: number): string {
  return JSON.stringify({
    params: {
      chatId,
      probeMembership: true,
      removalId: 1,
    },
    createdAt: 1_000,
    attempts: 0,
    lastFailure: null,
  });
}

describe("identity codec", () => {
  test("待踢 outbox 的 chatId 只接受 Telegram 群或频道负 ID", () => {
    const decoded: PendingBlockedRemoval = decodePendingBlockedRemovalData(
      pendingRemovalJson(-1001),
      "pending_blocked_removals[1].data"
    );
    expect(decoded.params.chatId).toBe(-1001);

    expect((): PendingBlockedRemoval => decodePendingBlockedRemovalData(
      pendingRemovalJson(1001),
      "pending_blocked_removals[1].data"
    )).toThrow("$.params.chatId");
    expect((): PendingBlockedRemoval => decodePendingBlockedRemovalData(
      pendingRemovalJson(0),
      "pending_blocked_removals[1].data"
    )).toThrow("$.params.chatId");
  });

  test("encodeBlocklistEntryData 对缺省与显式 undefined 可选字段产出逐字节一致 JSON 并拒绝非法数值", () => {
    const meta: BlocklistEntryData["meta"] = { firstName: "Ada", lastName: "", username: "ada" };
    const omitted: string = encodeBlocklistEntryData({
      blockedAt: "2026/01/15 12:00:00",
      meta,
    });
    const explicitUndefined: string = encodeBlocklistEntryData({
      blockedAt: "2026/01/15 12:00:00",
      meta,
      participantInvalidCount: undefined,
    });
    expect(explicitUndefined).toBe(omitted);
    expect(omitted).not.toContain("participantInvalidCount");
    expect(decodeBlocklistEntryData(omitted, "blocklist")).toEqual({
      blockedAt: "2026/01/15 12:00:00",
      meta,
    });

    const withCount: string = encodeBlocklistEntryData({
      blockedAt: "2026/01/15 12:00:00",
      meta,
      participantInvalidCount: BLOCKLIST_PARTICIPANT_INVALID_LIMIT - 1,
    });
    expect(decodeBlocklistEntryData(withCount, "blocklist")).toEqual({
      blockedAt: "2026/01/15 12:00:00",
      meta,
      participantInvalidCount: BLOCKLIST_PARTICIPANT_INVALID_LIMIT - 1,
    });

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, BLOCKLIST_PARTICIPANT_INVALID_LIMIT]) {
      expect((): string => encodeBlocklistEntryData({
        blockedAt: "2026/01/15 12:00:00",
        meta,
        participantInvalidCount: invalid,
      })).toThrow(InputValidationError);
      expect((): string => encodeBlocklistEntryData({
        blockedAt: "2026/01/15 12:00:00",
        meta,
        participantInvalidCount: invalid,
      })).toThrow("$.participantInvalidCount");
    }
  });

  test("encodePendingBlockedRemovalData 对缺省与显式 undefined 可选字段一致，拒绝非法数值与重复身份", () => {
    const baseFrozen: PendingBlockedRemoval = {
      params: {
        chatId: -1001,
        probeMembership: false,
        userIds: [11, 22],
        removalId: 3,
      },
      createdAt: 1_000,
      attempts: 0,
      lastFailure: null,
    };
    const withUndefinedOptionals: PendingBlockedRemoval = {
      params: {
        chatId: -1001,
        probeMembership: false,
        userIds: [11, 22],
        removalId: 3,
        joinedAt: undefined,
        announcementMessageId: undefined,
      },
      createdAt: 1_000,
      attempts: 0,
      lastFailure: null,
    };
    const encodedBase: string = encodePendingBlockedRemovalData(baseFrozen);
    const encodedExplicit: string = encodePendingBlockedRemovalData(withUndefinedOptionals);
    expect(encodedExplicit).toBe(encodedBase);
    expect(encodedBase).not.toContain("joinedAt");
    expect(encodedBase).not.toContain("announcementMessageId");
    expect(decodePendingBlockedRemovalData(encodedBase, "outbox")).toEqual(baseFrozen);

    const withBothOptionals: PendingBlockedRemoval = {
      ...baseFrozen,
      params: {
        chatId: -1001,
        probeMembership: false,
        userIds: [11],
        removalId: 4,
        joinedAt: 0,
        announcementMessageId: 55,
      },
    };
    expect(decodePendingBlockedRemovalData(encodePendingBlockedRemovalData(withBothOptionals), "outbox"))
      .toEqual(withBothOptionals);

    // 重复 ID（长度 2 与长度 >= 3 分支）均拒绝。
    for (const duplicateIds of [[11, 11], [11, 22, 11]]) {
      expect((): string => encodePendingBlockedRemovalData({
        ...baseFrozen,
        params: { chatId: -1001, probeMembership: false, userIds: duplicateIds, removalId: 5 },
      })).toThrow("$.params.userIds");
    }

    // 非法数值均拒绝。
    expect((): string => encodePendingBlockedRemovalData({ ...baseFrozen, createdAt: -1 })).toThrow("$.createdAt");
    expect((): string => encodePendingBlockedRemovalData({ ...baseFrozen, attempts: 1.5 })).toThrow("$.attempts");
    expect((): string => encodePendingBlockedRemovalData({
      ...baseFrozen,
      params: { chatId: -1001, probeMembership: false, userIds: [11], removalId: 0 },
    })).toThrow("$.params.removalId");
    expect((): string => encodePendingBlockedRemovalData({
      ...baseFrozen,
      params: { chatId: -1001, probeMembership: false, userIds: [11], removalId: 5, joinedAt: -1 },
    })).toThrow("$.params.joinedAt");
    expect((): string => encodePendingBlockedRemovalData({
      ...baseFrozen,
      params: { chatId: -1001, probeMembership: false, userIds: [11], removalId: 5, announcementMessageId: 0 },
    })).toThrow("$.params.announcementMessageId");
  });

  test("三个编码器均只读取一次输入属性并序列化规范干净对象，getter 变异无法污染落盘字节", () => {
    let blockedAtReads: number = 0;
    let firstNameReads: number = 0;
    const mutatingBlocklist: BlocklistEntryData = {
      get blockedAt(): string {
        blockedAtReads++;
        return blockedAtReads === 1 ? "2026/01/15 12:00:00" : "CORRUPTED";
      },
      meta: {
        get firstName(): string {
          firstNameReads++;
          return firstNameReads === 1 ? "Ada" : "MUTATED";
        },
        lastName: "",
        username: "ada",
      },
    };
    const encodedBlock: string = encodeBlocklistEntryData(mutatingBlocklist);
    expect(blockedAtReads).toBe(1);
    expect(firstNameReads).toBe(1);
    expect(decodeBlocklistEntryData(encodedBlock, "blocklist")).toEqual({
      blockedAt: "2026/01/15 12:00:00",
      meta: { firstName: "Ada", lastName: "", username: "ada" },
    });

    let permReads: number = 0;
    const mutatingWhitelist: WhitelistEntryData = {
      permissions: {
        ...DEFAULT_WHITELIST_PERMISSIONS,
        get isCanMute(): boolean {
          permReads++;
          return permReads === 1 ? true : ("bad" as unknown as boolean);
        },
      },
      meta: { firstName: "Ada", lastName: "", username: "ada" },
    };
    const encodedWhite: string = encodeWhitelistEntryData(mutatingWhitelist);
    expect(permReads).toBe(1);
    expect(decodeWhitelistEntryData(encodedWhite, "whitelist").permissions.isCanMute).toBeTrue();

    let userIdReads: number = 0;
    let createdAtReads: number = 0;
    const mutatingUserIds: number[] = [];
    Object.defineProperty(mutatingUserIds, 0, {
      enumerable: true,
      get(): number {
        userIdReads++;
        return userIdReads === 1 ? 42 : 0;
      },
    });
    const mutatingRemoval: PendingBlockedRemoval = {
      params: {
        chatId: -1001,
        probeMembership: false,
        userIds: mutatingUserIds,
        removalId: 7,
      },
      get createdAt(): number {
        createdAtReads++;
        return createdAtReads === 1 ? 5_000 : -999;
      },
      attempts: 0,
      lastFailure: null,
    };
    const encodedRemoval: string = encodePendingBlockedRemovalData(mutatingRemoval);
    expect(userIdReads).toBe(1);
    expect(createdAtReads).toBe(1);
    expect(decodePendingBlockedRemovalData(encodedRemoval, "outbox")).toEqual({
      params: {
        chatId: -1001,
        probeMembership: false,
        userIds: [42],
        removalId: 7,
      },
      createdAt: 5_000,
      attempts: 0,
      lastFailure: null,
    });
  });
});
