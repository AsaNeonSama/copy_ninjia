import { describe, expect, test } from "bun:test";
import { installTokyoFixtureTimeZone } from "../helpers/fixtureTimeZone";
import {
  DAY_MS,
  LOCAL_DAY_RELATION_EXPIRED,
  LOCAL_DAY_RELATION_NEXT_QUALIFIED,
  LOCAL_DAY_RELATION_PAST,
  LOCAL_DAY_RELATION_SAME,
} from "../../packages/consts/time";
import {
  TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD,
  TEMPORARY_AD_BYPASS_REQUIRED_DAYS,
} from "../../packages/consts/temporaryAdBypass";
import { resolveLocalDayRelation } from "../../packages/libs/time";
import {
  advanceTemporaryAdBypassActivity,
  isTemporaryAdBypassActive,
  isTemporaryAdBypassActivityRetained,
  shouldPromoteToPermanentBypass,
} from "../../packages/states/temporaryAdBypass";
import type { LocalDayRelation } from "../../packages/types/time";
import type { TemporaryAdBypassActivity } from
  "../../packages/types/states/temporaryAdBypass";

installTokyoFixtureTimeZone();

const FIRST_DAY_AT: number = new Date("2026-08-01T12:00:00+09:00").getTime();
const QUALIFYING_MESSAGE_COUNT: number = TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD + 1;
const FIRST_QUALIFIED_AT: number = FIRST_DAY_AT + TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD;

function dayRelationFor(
  activity: Readonly<TemporaryAdBypassActivity>,
  now: number
): LocalDayRelation {
  return resolveLocalDayRelation(now, activity.countedAt, activity.qualifiedAt);
}

function advanceAt(
  current: Readonly<TemporaryAdBypassActivity> | null,
  now: number
): Readonly<TemporaryAdBypassActivity> {
  if (current === null || now < current.countedAt) {
    return advanceTemporaryAdBypassActivity(current, now);
  }
  return advanceTemporaryAdBypassActivity(current, now, dayRelationFor(current, now));
}

function isActiveAt(
  activity: Readonly<TemporaryAdBypassActivity>,
  now: number
): boolean {
  return isTemporaryAdBypassActive(activity, dayRelationFor(activity, now));
}

function isRetainedAt(
  activity: Readonly<TemporaryAdBypassActivity>,
  now: number
): boolean {
  return isTemporaryAdBypassActivityRetained(activity, dayRelationFor(activity, now));
}

function recordMessages(
  current: Readonly<TemporaryAdBypassActivity> | null,
  startAt: number,
  count: number
): Readonly<TemporaryAdBypassActivity> {
  let activity: Readonly<TemporaryAdBypassActivity> | null = current;
  for (let index: number = 0; index < count; index++) {
    activity = advanceAt(activity, startAt + index);
  }
  if (activity === null) throw new Error("recorded activity must exist");
  return activity;
}

describe("临时广告免检连续日状态机", () => {
  test("单日超过发言门槛只累计一次合格日", () => {
    const atThreshold: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD
    );
    expect(atThreshold).toMatchObject({
      sendCount: TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD,
      qualifiedDays: 0,
      qualifiedAt: null,
      adBypass: false,
    });

    const qualified: Readonly<TemporaryAdBypassActivity> =
      advanceAt(atThreshold, FIRST_QUALIFIED_AT);
    expect(qualified).toMatchObject({
      sendCount: QUALIFYING_MESSAGE_COUNT,
      qualifiedDays: 1,
      qualifiedAt: FIRST_QUALIFIED_AT,
      adBypass: true,
      adBypassGrantedAt: FIRST_QUALIFIED_AT,
    });
    expect(isActiveAt(qualified, FIRST_QUALIFIED_AT)).toBeTrue();

    const extraMessage: Readonly<TemporaryAdBypassActivity> =
      advanceAt(qualified, FIRST_QUALIFIED_AT + 1);
    expect(extraMessage).toBe(qualified);
  });

  test("当天达标后同日发言原样返回入参并冻结计数时刻", () => {
    const qualified: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      QUALIFYING_MESSAGE_COUNT
    );
    expect(qualified.countedAt).toBe(FIRST_QUALIFIED_AT);
    expect(qualified.qualifiedAt).toBe(FIRST_QUALIFIED_AT);

    let activity: Readonly<TemporaryAdBypassActivity> = qualified;
    for (let index: number = 1; index <= 64; index++) {
      activity = advanceAt(activity, FIRST_QUALIFIED_AT + index);
      expect(activity).toBe(qualified);
    }
    expect(isActiveAt(activity, FIRST_QUALIFIED_AT + 64)).toBeTrue();

    // 冻结值留在严格解码器与 SQLite CHECK 的合法域内。
    expect(activity).toEqual({
      adBypass: true,
      adBypassGrantedAt: FIRST_QUALIFIED_AT,
      qualifiedDays: 1,
      sendCount: QUALIFYING_MESSAGE_COUNT,
      countedAt: FIRST_QUALIFIED_AT,
      qualifiedAt: FIRST_QUALIFIED_AT,
    });
  });

  test("冻结期内墙钟回拨以达标时刻为重建阈值", () => {
    const qualified: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      QUALIFYING_MESSAGE_COUNT
    );
    // 回拨到达标之后：countedAt 冻结在达标那条发言上，按同日继续，不重建。
    expect(advanceAt(qualified, FIRST_QUALIFIED_AT))
      .toBe(qualified);

    // 回拨到达标之前：仍重建计数时间轴，同时保留已授予的成员关系。
    expect(advanceAt(qualified, FIRST_QUALIFIED_AT - 1)).toEqual({
      adBypass: true,
      adBypassGrantedAt: FIRST_QUALIFIED_AT - 1,
      qualifiedDays: 0,
      sendCount: 1,
      countedAt: FIRST_QUALIFIED_AT - 1,
      qualifiedAt: null,
    });
  });

  test("连续合格的配置时区自然日达到永久广告免检晋升门槛", () => {
    let activity: Readonly<TemporaryAdBypassActivity> | null = null;
    for (let day: number = 0; day < TEMPORARY_AD_BYPASS_REQUIRED_DAYS; day++) {
      activity = recordMessages(activity, FIRST_DAY_AT + day * DAY_MS, QUALIFYING_MESSAGE_COUNT);
      expect(shouldPromoteToPermanentBypass(activity)).toBe(day === TEMPORARY_AD_BYPASS_REQUIRED_DAYS - 1);
    }
    if (activity === null) throw new Error("qualified activity must exist");

    expect(activity).toMatchObject({
      adBypass: true,
      qualifiedDays: TEMPORARY_AD_BYPASS_REQUIRED_DAYS,
      sendCount: QUALIFYING_MESSAGE_COUNT,
      adBypassGrantedAt: FIRST_QUALIFIED_AT,
    });
    expect(isActiveAt(activity, activity.countedAt)).toBeTrue();
  });

  test("中间一天未超过发言门槛会在下一日重新累计连续日", () => {
    let activity: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      QUALIFYING_MESSAGE_COUNT
    );
    activity = recordMessages(activity, FIRST_DAY_AT + DAY_MS, TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD);
    activity = recordMessages(activity, FIRST_DAY_AT + 2 * DAY_MS, QUALIFYING_MESSAGE_COUNT);

    expect(activity).toMatchObject({
      adBypass: true,
      qualifiedDays: 1,
      sendCount: QUALIFYING_MESSAGE_COUNT,
      adBypassGrantedAt: FIRST_QUALIFIED_AT + 2 * DAY_MS,
    });
  });

  test("上一东京日达标时相邻日即使间隔超过 24 小时仍延续", () => {
    const qualified: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      QUALIFYING_MESSAGE_COUNT
    );
    const nextDayLate: number = new Date("2026-08-02T23:59:00+09:00").getTime();
    expect(nextDayLate - qualified.countedAt).toBeGreaterThan(DAY_MS);
    expect(isActiveAt(qualified, nextDayLate)).toBeTrue();

    const retained: Readonly<TemporaryAdBypassActivity> =
      advanceAt(
        qualified,
        nextDayLate
      );
    expect(qualified.adBypass).toBeTrue();
    if (!qualified.adBypass) throw new Error("expected granted temporary ad bypass");
    expect(retained).toEqual({
      adBypass: true,
      adBypassGrantedAt: qualified.adBypassGrantedAt,
      qualifiedDays: 1,
      sendCount: 1,
      countedAt: nextDayLate,
      qualifiedAt: null,
    });
    expect(isActiveAt(retained, nextDayLate)).toBeTrue();
  });

  test("上一东京日未达标或跳日时撤销临时成员关系并重新累计", () => {
    const unqualified: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD
    );
    const restarted: Readonly<TemporaryAdBypassActivity> =
      advanceAt(
        unqualified,
        unqualified.countedAt + DAY_MS + 1
      );
    expect(restarted).toEqual({
      adBypass: false,
      adBypassGrantedAt: null,
      qualifiedDays: 0,
      sendCount: 1,
      countedAt: unqualified.countedAt + DAY_MS + 1,
      qualifiedAt: null,
    });

    const qualified: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      QUALIFYING_MESSAGE_COUNT
    );
    const afterSkippedDay: number = FIRST_DAY_AT + 2 * DAY_MS;
    expect(isActiveAt(qualified, afterSkippedDay)).toBeFalse();
    expect(advanceAt(qualified, afterSkippedDay)).toEqual({
      adBypass: false,
      adBypassGrantedAt: null,
      qualifiedDays: 0,
      sendCount: 1,
      countedAt: afterSkippedDay,
      qualifiedAt: null,
    });
  });

  test("日期读取边界区分当天累计、上一日达标和失效旧行", () => {
    const qualified: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      QUALIFYING_MESSAGE_COUNT
    );
    expect(isRetainedAt(
      qualified,
      FIRST_QUALIFIED_AT
    )).toBeTrue();
    expect(isRetainedAt(
      qualified,
      FIRST_DAY_AT + DAY_MS
    )).toBeTrue();
    expect(isRetainedAt(
      qualified,
      FIRST_DAY_AT + 2 * DAY_MS
    )).toBeFalse();
    const unqualified: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD
    );
    expect(isRetainedAt(
      unqualified,
      FIRST_DAY_AT + DAY_MS
    )).toBeFalse();
  });

  test("墙钟回拨时重建计数时间轴并保留已授予资格", () => {
    const current: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      1
    );
    const active: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      QUALIFYING_MESSAGE_COUNT
    );
    expect(isActiveAt(active, active.countedAt)).toBeTrue();
    expect(isActiveAt(active, FIRST_DAY_AT - 1)).toBeTrue();
    expect(advanceAt(active, FIRST_DAY_AT - 1)).toEqual({
      adBypass: true,
      adBypassGrantedAt: FIRST_DAY_AT - 1,
      qualifiedDays: 0,
      sendCount: 1,
      countedAt: FIRST_DAY_AT - 1,
      qualifiedAt: null,
    });
    expect(advanceAt(current, FIRST_DAY_AT - 1)).toEqual({
      adBypass: false,
      adBypassGrantedAt: null,
      qualifiedDays: 0,
      sendCount: 1,
      countedAt: FIRST_DAY_AT - 1,
      qualifiedAt: null,
    });
  });

  test("十万条同日发言保持单次合格日和冻结后的稳定计数", () => {
    const activity: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      100_000
    );
    expect(activity).toMatchObject({
      adBypass: true,
      qualifiedDays: 1,
      sendCount: QUALIFYING_MESSAGE_COUNT,
      countedAt: FIRST_QUALIFIED_AT,
      qualifiedAt: FIRST_QUALIFIED_AT,
    });
  });

  test("非法时间戳与缺失或非法自然日关系枚举一律显式抛错，非法内存组合在编译期被判别联合阻止", () => {
    const validActivity: Readonly<TemporaryAdBypassActivity> = recordMessages(
      null,
      FIRST_DAY_AT,
      1
    );
    expect(isTemporaryAdBypassActivityRetained(validActivity, LOCAL_DAY_RELATION_SAME)).toBeTrue();
    expect(isTemporaryAdBypassActivityRetained(validActivity, LOCAL_DAY_RELATION_PAST)).toBeTrue();
    expect(isTemporaryAdBypassActivityRetained(validActivity, LOCAL_DAY_RELATION_NEXT_QUALIFIED)).toBeTrue();
    expect(isTemporaryAdBypassActivityRetained(validActivity, LOCAL_DAY_RELATION_EXPIRED)).toBeFalse();

    for (const invalidNow of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect((): boolean =>
        isRetainedAt(validActivity, invalidNow)
      ).toThrow(RangeError);
      expect((): Readonly<TemporaryAdBypassActivity> =>
        advanceTemporaryAdBypassActivity(validActivity, invalidNow)
      ).toThrow(RangeError);
    }

    expect((): Readonly<TemporaryAdBypassActivity> =>
      advanceTemporaryAdBypassActivity(validActivity, FIRST_DAY_AT + 1)
    ).toThrow(RangeError);
    for (const badRelation of [-1, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY] as const) {
      expect((): boolean =>
        isTemporaryAdBypassActivityRetained(validActivity, badRelation as LocalDayRelation)
      ).toThrow(RangeError);
      expect((): Readonly<TemporaryAdBypassActivity> =>
        advanceTemporaryAdBypassActivity(validActivity, FIRST_DAY_AT + 1, badRelation as LocalDayRelation)
      ).toThrow(RangeError);
    }

    const assertDiscriminatedUnionRejectsInvalidCombinations = (): void => {
      // @ts-expect-error adBypass 为 true 时 adBypassGrantedAt 不可为 null
      const missingGrant: Readonly<TemporaryAdBypassActivity> = {
        adBypass: true,
        adBypassGrantedAt: null,
        qualifiedDays: 1,
        sendCount: QUALIFYING_MESSAGE_COUNT,
        countedAt: FIRST_DAY_AT,
        qualifiedAt: FIRST_DAY_AT,
      };
      // @ts-expect-error adBypass 为 false 时 adBypassGrantedAt 必须为 null
      const spuriousGrant: Readonly<TemporaryAdBypassActivity> = {
        adBypass: false,
        adBypassGrantedAt: FIRST_DAY_AT,
        qualifiedDays: 0,
        sendCount: 1,
        countedAt: FIRST_DAY_AT,
        qualifiedAt: null,
      };
      void missingGrant;
      void spuriousGrant;
    };
    void assertDiscriminatedUnionRejectsInvalidCombinations;
  });
});
