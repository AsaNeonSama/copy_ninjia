import { describe, expect, test } from "bun:test";
import {
  canBypassFloodControlFromEntry,
  createFloodCandidate,
} from "../../packages/antiRaid/floodControl";
import type { IdentityPolicyCacheEntry } from "../../packages/types/identityStorage";
import { SUPER_ADMIN_USER_ID } from "../../packages/config/bot";
import { DEFAULT_WHITELIST_PERMISSIONS } from "../../packages/consts/whitelist";
import {
  TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD,
  TEMPORARY_AD_BYPASS_REQUIRED_DAYS,
} from "../../packages/consts/temporaryAdBypass";

/** 固定的主线程观测时刻；投递载荷原样带给 Worker 当窗口时刻。 */
const OBSERVED_AT: number = 1_700_000_000_000;

describe("刷屏计数的主线程豁免判定与候选构建", () => {
  test("canBypassFloodControlFromEntry 按超管直授与合并身份缓存条目判定防刷屏永久豁免", () => {
    expect(canBypassFloodControlFromEntry(SUPER_ADMIN_USER_ID, undefined)).toBeTrue();
    expect(canBypassFloodControlFromEntry(7, undefined)).toBeFalse();

    const fullWhitelistEntry: IdentityPolicyCacheEntry = {
      whitelist: {
        permissions: DEFAULT_WHITELIST_PERMISSIONS,
        meta: { firstName: "Vip", lastName: "", username: "" },
      },
      blocklist: null,
      temporaryAdBypass: null,
    };
    const restrictedWhitelistEntry: IdentityPolicyCacheEntry = {
      whitelist: {
        permissions: {
          ...DEFAULT_WHITELIST_PERMISSIONS,
          isCanBypassFloodControl: false,
        },
        meta: { firstName: "Limited", lastName: "", username: "" },
      },
      blocklist: null,
      temporaryAdBypass: null,
    };
    const tempBypassOnlyEntry: IdentityPolicyCacheEntry = {
      whitelist: null,
      blocklist: null,
      temporaryAdBypass: {
        adBypass: true,
        adBypassGrantedAt: 1,
        qualifiedDays: TEMPORARY_AD_BYPASS_REQUIRED_DAYS,
        sendCount: TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD + 1,
        countedAt: 1,
        qualifiedAt: 1,
      },
    };
    const blocklistOnlyEntry: IdentityPolicyCacheEntry = {
      whitelist: null,
      blocklist: {
        blockedAt: "2026/01/01 00:00:00",
        meta: { firstName: "Blocked", lastName: "", username: "" },
      },
      temporaryAdBypass: null,
    };

    expect(canBypassFloodControlFromEntry(7, fullWhitelistEntry)).toBeTrue();
    expect(canBypassFloodControlFromEntry(7, restrictedWhitelistEntry)).toBeFalse();
    expect(canBypassFloodControlFromEntry(7, tempBypassOnlyEntry)).toBeFalse();
    expect(canBypassFloodControlFromEntry(7, blocklistOnlyEntry)).toBeFalse();
  });

  test("createFloodCandidate 直接组装投递载荷：有用户名优先用 @username，昵称原样透传不清洗", () => {
    expect(createFloodCandidate(
      -1001,
      { id: 7, is_bot: false, first_name: "刷屏怪", username: "noisy" },
      OBSERVED_AT
    )).toEqual({
      type: "floodCandidate",
      chatId: -1001,
      userId: 7,
      observedAt: OBSERVED_AT,
      name: "@noisy",
    });

    expect(createFloodCandidate(
      -1001,
      { id: 8, is_bot: false, first_name: "无用户名" },
      OBSERVED_AT
    )).toEqual({
      type: "floodCandidate",
      chatId: -1001,
      userId: 8,
      observedAt: OBSERVED_AT,
      name: "无用户名",
    });

    const rawName: string = "\u202e刷屏  怪 ";
    expect(createFloodCandidate(
      -1001,
      { id: 9, is_bot: false, first_name: rawName },
      OBSERVED_AT
    ).name).toBe(rawName);

    expect(createFloodCandidate(
      -1001,
      { id: 10, is_bot: false, first_name: "" },
      OBSERVED_AT
    ).name).toBe("");
  });
});
