import { beforeEach, describe, expect, mock, test } from "bun:test";
import { loggerStub } from "../helpers/loggerMock";
import type { Message } from "grammy/types";
import type { IdentityPolicyCacheEntry } from "../../packages/types/identityStorage";
import type { TemporaryAdBypassActivity } from "../../packages/types/states/temporaryAdBypass";
import { TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD, TEMPORARY_AD_BYPASS_REQUIRED_DAYS } from "../../packages/consts/temporaryAdBypass";

const recorded: { readonly id: number; readonly now: number }[] = [];
const recordedForEntry: {
  readonly id: number;
  readonly entry: Readonly<IdentityPolicyCacheEntry> | undefined;
  readonly now: number;
}[] = [];
const permanentIds: Set<number> = new Set<number>();
const temporaryIds: Set<number> = new Set<number>();
const clearedIdentityIds: number[] = [];
const promotions: {
  readonly id: number;
  readonly meta: { readonly firstName: string; readonly lastName: string; readonly username: string };
}[] = [];
let readinessOk: boolean = true;
let grantOnRecord: boolean = false;
let promoteOnRecord: boolean = false;
let skipRecord: boolean = false;
let throwOnPromote: boolean = false;
/** 永久晋升写入与临时累计删除各自是否被持久化 Worker 收下；false 模拟入队被拒。 */
const persistence: { promotionQueued: boolean; temporaryCleared: boolean } = {
  promotionQueued: true,
  temporaryCleared: true,
};
const loggerError = mock((..._args: unknown[]): void => {});

function buildRecordedActivity(now: number): Readonly<TemporaryAdBypassActivity> {
  return grantOnRecord
    ? {
      adBypass: true,
      adBypassGrantedAt: now,
      qualifiedDays: promoteOnRecord ? TEMPORARY_AD_BYPASS_REQUIRED_DAYS : 1,
      sendCount: TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD + 1,
      countedAt: now,
      qualifiedAt: now,
    }
    : {
      adBypass: false,
      adBypassGrantedAt: null,
      qualifiedDays: 0,
      sendCount: TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD + 1,
      countedAt: now,
      qualifiedAt: null,
    };
}

mock.module("../../packages/config/readiness", () => ({
  adDetectConfigReadiness: (): { readonly ok: boolean } => ({ ok: readinessOk }),
}));
mock.module("../../packages/infra/identityPolicy/temporaryAdBypass", () => ({
  recordTemporaryAdBypassActivity: (
    id: number,
    now: number
  ): Readonly<TemporaryAdBypassActivity> | undefined => {
    recorded.push({ id, now });
    if (skipRecord) return undefined;
    if (grantOnRecord) temporaryIds.add(id);
    return buildRecordedActivity(now);
  },
  recordTemporaryAdBypassActivityForEntry: (
    id: number,
    entry: Readonly<IdentityPolicyCacheEntry> | undefined,
    now: number
  ): { readonly activity: Readonly<TemporaryAdBypassActivity>; readonly wasActive: boolean } | undefined => {
    recordedForEntry.push({ id, entry, now });
    if (skipRecord || entry?.blocklist !== null || entry?.temporaryAdBypass === undefined) {
      return undefined;
    }
    const wasActive: boolean = temporaryIds.has(id);
    if (grantOnRecord) temporaryIds.add(id);
    return { activity: buildRecordedActivity(now), wasActive };
  },
  hasActiveTemporaryAdBypassAt: (id: number): boolean => temporaryIds.has(id),
  clearTemporaryAdBypassActivity: (id: number): boolean => {
    temporaryIds.delete(id);
    return persistence.temporaryCleared;
  },
}));
mock.module("../../packages/infra/identityPolicy/whitelist", () => ({
  isWhitelisted: (id: number): boolean => permanentIds.has(id),
  promoteAdBypassWhitelistMembership: (
    id: number,
    meta: { readonly firstName: string; readonly lastName: string; readonly username: string }
  ): { readonly changed: boolean; readonly queued: boolean } => {
    if (throwOnPromote) {
      throw new Error("promotion failed");
    }
    promotions.push({ id, meta });
    permanentIds.add(id);
    return { changed: true, queued: persistence.promotionQueued };
  },
}));
mock.module("../../packages/infra/logger", () => ({ logger: loggerStub({ error: loggerError }) }));
mock.module("../../packages/antiRaid/workerBridge/controller", () => ({
  clearIdentityAdDetection: (identityId: number): boolean => {
    clearedIdentityIds.push(identityId);
    return true;
  },
}));

const { recordEligibleTemporaryAdBypassActivity } = await import(
  "../../packages/antiRaid/temporaryAdBypass"
);

/**
 * 以通过共同前置判定的消息事实调用累计入口；展示身份按夹具自己的 sender_chat / from 取，
 * 前置判定本身的用例在 test/workers/antiRaid/adDetectMain.test.ts。
 */
function record(input: Message, now: number): boolean {
  return recordEligibleTemporaryAdBypassActivity({
    message: input,
    botId: 999,
    now,
    senderId: input.sender_chat?.id ?? input.from!.id,
    senderChat: input.sender_chat,
  });
}

function message(overrides: Partial<Message> = {}): Message {
  return {
    message_id: 1,
    date: 1,
    chat: { id: -1_001, type: "supergroup", title: "群" },
    from: { id: 7, is_bot: false, first_name: "Alice" },
    text: "普通发言",
    ...overrides,
  } as Message;
}

beforeEach((): void => {
  recorded.length = 0;
  recordedForEntry.length = 0;
  permanentIds.clear();
  temporaryIds.clear();
  clearedIdentityIds.length = 0;
  promotions.length = 0;
  readinessOk = true;
  grantOnRecord = false;
  promoteOnRecord = false;
  skipRecord = false;
  throwOnPromote = false;
  persistence.promotionQueued = true;
  persistence.temporaryCleared = true;
  loggerError.mockClear();
});

describe("临时广告免检发言入口", () => {
  test("用户与频道马甲跨群都按实际展示身份计数", () => {
    expect(record(message(), 1_000)).toBeTrue();
    expect(record(message({
      sender_chat: { id: -2_001, type: "channel", title: "频道" },
    }), 2_000)).toBeTrue();

    expect(recorded).toEqual([
      { id: 7, now: 1_000 },
      { id: -2_001, now: 2_000 },
    ]);
  });

  test("连续第七个合格日写入永久广告免检并删除临时记录", () => {
    grantOnRecord = true;
    promoteOnRecord = true;

    expect(record(message(), 7_000)).toBeTrue();

    expect(promotions).toEqual([{
      id: 7,
      meta: { firstName: "Alice", lastName: "", username: "" },
    }]);
    expect(permanentIds.has(7)).toBeTrue();
    expect(temporaryIds.has(7)).toBeFalse();
    expect(loggerError).not.toHaveBeenCalled();
  });

  test.each([
    ["永久白名单写入入队被拒", { promotionQueued: false, temporaryCleared: true }],
    ["临时累计删除入队被拒", { promotionQueued: true, temporaryCleared: false }],
    ["两步都被拒", { promotionQueued: false, temporaryCleared: false }],
  ] as const)("晋升时%s：两步照样都尝试，点名该身份记一行错误，本条发言仍算计入", (
    _label: string,
    outcome: { readonly promotionQueued: boolean; readonly temporaryCleared: boolean }
  ) => {
    const promotedId: number = 80_001;
    grantOnRecord = true;
    promoteOnRecord = true;
    persistence.promotionQueued = outcome.promotionQueued;
    persistence.temporaryCleared = outcome.temporaryCleared;

    expect(record(message({ from: { id: promotedId, is_bot: false, first_name: "Bob" } }), 7_000)).toBeTrue();

    // 一步被拒不跳过另一步：未 ACK 最终值各自留在主线程等重放。
    expect(promotions.map((promotion: { readonly id: number }): number => promotion.id)).toEqual([promotedId]);
    expect(temporaryIds.has(promotedId)).toBeFalse();
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0]).toEqual([
      "Failed to queue complete temporary-whitelist promotion; retaining unacknowledged final values for replay.",
      { senderId: promotedId },
    ]);
  });

  test("达标发言晋升抛错时，同日后续发言仍重试晋升", () => {
    grantOnRecord = true;
    promoteOnRecord = true;
    throwOnPromote = true;

    expect(() => record(message(), 7_000)).toThrow("promotion failed");
    expect(permanentIds.has(7)).toBeFalse();
    expect(temporaryIds.has(7)).toBeTrue();

    throwOnPromote = false;
    expect(record(message(), 8_000)).toBeTrue();
    expect(promotions).toEqual([{
      id: 7,
      meta: { firstName: "Alice", lastName: "", username: "" },
    }]);
    expect(permanentIds.has(7)).toBeTrue();
    expect(temporaryIds.has(7)).toBeFalse();
  });

  test("刚进入临时广告免检时只推一次 Worker 旧状态清理", () => {
    grantOnRecord = true;

    expect(record(message(), 1_000)).toBeTrue();
    expect(record(message(), 2_000)).toBeTrue();

    expect(clearedIdentityIds).toEqual([7]);
  });

  test("永久白名单身份不累计", () => {
    permanentIds.add(7);
    expect(record(message(), 1_000)).toBeFalse();
    expect(recorded).toEqual([]);
  });

  test("未传 policyEntry 且底层拒绝累计（冷缺失或黑名单）时返回 false", () => {
    skipRecord = true;
    const context = {
      message: message(),
      botId: 999,
      now: 1_000,
      senderId: 7,
      senderChat: undefined,
      resolvedSenderStatus: undefined as "allowed" | "blocked" | "none" | undefined,
    };
    expect(recordEligibleTemporaryAdBypassActivity(context)).toBeFalse();
    expect(context.resolvedSenderStatus).toBeUndefined();
    expect(clearedIdentityIds).toEqual([]);
    expect(promotions).toEqual([]);
  });

  test("透传 policyEntry 快路径：null 冷缺失与不可计入条目返回 false，命中条目推进累计、首次免检清理并写入 resolvedSenderStatus", () => {
    // 1. policyEntry 为 null（调用方已查 LRU 且冷缺失）：直接返回 false，不触发任何二次查找。
    const coldContext = {
      message: message(),
      botId: 999,
      now: 1_000,
      senderId: 7,
      senderChat: undefined,
      policyEntry: null as IdentityPolicyCacheEntry | null,
      resolvedSenderStatus: undefined as "allowed" | "blocked" | "none" | undefined,
    };
    expect(recordEligibleTemporaryAdBypassActivity(coldContext)).toBeFalse();
    expect(recordedForEntry).toEqual([]);
    expect(recorded).toEqual([]);
    expect(coldContext.resolvedSenderStatus).toBeUndefined();

    // 2. policyEntry 命中但记录不可计入（例如黑名单条目）：返回 false，不写 resolvedSenderStatus。
    const blockedEntry: IdentityPolicyCacheEntry = {
      whitelist: null,
      blocklist: { blockedAt: "2026/04/01 00:00:00", meta: { firstName: "Bad", lastName: "", username: "" } },
      temporaryAdBypass: null,
    };
    const blockedContext = {
      message: message(),
      botId: 999,
      now: 1_500,
      senderId: 7,
      senderChat: undefined,
      policyEntry: blockedEntry,
      resolvedSenderStatus: undefined as "allowed" | "blocked" | "none" | undefined,
    };
    expect(recordEligibleTemporaryAdBypassActivity(blockedContext)).toBeFalse();
    expect(recordedForEntry).toHaveLength(1);
    expect(blockedContext.resolvedSenderStatus).toBeUndefined();

    // 3. 正常预热条目推进累计（未达免检阈值）-> resolvedSenderStatus = "none"。
    const cleanEntry: IdentityPolicyCacheEntry = {
      whitelist: null,
      blocklist: null,
      temporaryAdBypass: null,
    };
    const normalContext = {
      message: message(),
      botId: 999,
      now: 2_000,
      senderId: 7,
      senderChat: undefined,
      policyEntry: cleanEntry,
      resolvedSenderStatus: undefined as "allowed" | "blocked" | "none" | undefined,
    };
    expect(recordEligibleTemporaryAdBypassActivity(normalContext)).toBeTrue();
    expect(normalContext.resolvedSenderStatus).toBe("none");
    expect(clearedIdentityIds).toEqual([]);

    // 4. 首次达标授予临时免检 -> 仅首次调用 clearIdentityAdDetection，并回填 resolvedSenderStatus = "allowed"。
    grantOnRecord = true;
    const firstGrantContext = {
      message: message(),
      botId: 999,
      now: 3_000,
      senderId: 7,
      senderChat: undefined,
      policyEntry: cleanEntry,
      resolvedSenderStatus: undefined as "allowed" | "blocked" | "none" | undefined,
    };
    expect(recordEligibleTemporaryAdBypassActivity(firstGrantContext)).toBeTrue();
    expect(firstGrantContext.resolvedSenderStatus).toBe("allowed");
    expect(clearedIdentityIds).toEqual([7]);

    // 5. 已在免检态的同身份后续发言不重复清理 Worker，达晋升阈值时晋升永久白名单。
    promoteOnRecord = true;
    const promoteContext = {
      message: message(),
      botId: 999,
      now: 4_000,
      senderId: 7,
      senderChat: undefined,
      policyEntry: cleanEntry,
      resolvedSenderStatus: undefined as "allowed" | "blocked" | "none" | undefined,
    };
    expect(recordEligibleTemporaryAdBypassActivity(promoteContext)).toBeTrue();
    expect(promoteContext.resolvedSenderStatus).toBe("allowed");
    expect(clearedIdentityIds).toEqual([7]);
    expect(promotions).toHaveLength(1);
    expect(recorded).toEqual([]);
  });
});
