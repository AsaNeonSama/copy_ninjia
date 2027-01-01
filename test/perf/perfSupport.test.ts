/**
 * `scripts/perf/` 支撑模块单测：覆盖 `joinLogSupport.ts`、`hotPaths/scenarioRegistry.ts`
 * 与 `hotPaths/scenarios.ts` 纯夹具与参数校验逻辑。
 */
import { describe, expect, test } from "bun:test";
import {
  OVERFLOW,
  aggregate,
  capacityChecksum,
  createAppendFixture,
  createCapacityFixture,
  createRecords,
  parseOperation,
  parseVariant,
} from "../../scripts/perf/joinLogSupport";
import type { ChildResult } from "../../scripts/perf/joinLogSupport";
import {
  REGISTERED_SCENARIO_NAMES,
  createScenario,
  isRegisteredScenarioName,
} from "../../scripts/perf/hotPaths/scenarioRegistry";
import { createAdJoinNameDedupScenario } from "../../scripts/perf/hotPaths/adDetectScenarios";
import { adDetectConfigReadinessCache } from "../../packages/cache/main/configReadiness";
import { HOT_PATH_PROFILE_SCENARIOS } from "../../packages/consts/performance";
import type { ConfigReadiness } from "../../packages/types/config";
import type { Scenario } from "../../scripts/perf/hotPaths/types";

describe("scripts/perf/joinLogSupport", () => {
  test("createRecords / createAppendFixture / createCapacityFixture / capacityChecksum 构造一致夹具", () => {
    const records = createRecords(5);
    expect(records.size).toBe(5);
    expect(records.get(1)?.userId).toBe(1);
    expect(records.get(5)?.joinedAt).toBe(1_800_000_000_005);

    const appendFixture = createAppendFixture();
    expect(appendFixture.batch.length).toBeGreaterThan(0);
    expect(appendFixture.batchCount).toBeGreaterThan(0);

    const capacityFixture = createCapacityFixture(10, 3);
    expect(capacityFixture.capacity).toBe(10);
    expect(capacityFixture.records.size).toBe(10);
    expect(capacityFixture.incoming).toHaveLength(3);
    expect(capacityFixture.incoming[0]!.userId).toBe(11);

    const fullRecords = createRecords(OVERFLOW + 5);
    expect(capacityChecksum(fullRecords, 5)).toBe(fullRecords.size + 1 + 2 + 4 + 8);
  });

  test("aggregate 计算多样本中位数与极值，parseOperation / parseVariant 校验合法与非法入参", () => {
    const makeSample = (elapsedMs: number, heapDelta: number): ChildResult => ({
      operation: "capacity",
      variant: "current",
      bunVersion: Bun.version,
      bunRevision: Bun.revision,
      recordCount: 100,
      overflow: 10,
      warmupRecordCount: 20,
      elapsedMs,
      heapDeltaBeforeGc: heapDelta,
      extraMemoryDeltaBeforeGc: heapDelta / 2,
      objectDeltaBeforeGc: 5,
      retainedHeapDelta: 10,
      retainedExtraMemoryDelta: 2,
      retainedObjectDelta: 1,
      checksum: 42,
    });
    const summary = aggregate([makeSample(30, 300), makeSample(10, 100), makeSample(20, 200)]);
    expect(summary.operation).toBe("capacity");
    expect(summary.variant).toBe("current");
    expect(summary.samples).toBe(3);
    expect(summary.medianElapsedMs).toBe(20);
    expect(summary.minElapsedMs).toBe(10);
    expect(summary.maxElapsedMs).toBe(30);
    expect(summary.medianHeapDeltaBeforeGc).toBe(200);

    expect(parseOperation("snapshot")).toBe("snapshot");
    expect(parseOperation("capacity")).toBe("capacity");
    expect(parseOperation("append-accounting")).toBe("append-accounting");
    expect((): string => parseOperation("unknown")).toThrow("snapshot, capacity or append-accounting");
    expect((): string => parseOperation(undefined)).toThrow("snapshot, capacity or append-accounting");

    expect(parseVariant("baseline")).toBe("baseline");
    expect(parseVariant("current")).toBe("current");
    expect((): string => parseVariant("other")).toThrow("baseline or current");
    expect((): string => parseVariant(undefined)).toThrow("baseline or current");
  });
});

describe("scripts/perf/hotPaths/scenarioRegistry 与核心纯场景", () => {
  test("全部 HOT_PATH_PROFILE_SCENARIOS 均已注册，非法场景名被拒绝", () => {
    expect(REGISTERED_SCENARIO_NAMES.length).toBeGreaterThanOrEqual(HOT_PATH_PROFILE_SCENARIOS.length);
    for (const name of HOT_PATH_PROFILE_SCENARIOS) {
      expect(isRegisteredScenarioName(name)).toBeTrue();
    }
    expect(isRegisteredScenarioName(undefined)).toBeFalse();
    expect(isRegisteredScenarioName("non-existent-scenario")).toBeFalse();
  });

  test("全部已注册的纯内存热路径场景均支持最小迭代执行与 reset 清理", async () => {
    const skipped: ReadonlySet<string> = new Set([
      "storage-sqlite-flush",
    ]);

    for (const name of REGISTERED_SCENARIO_NAMES) {
      if (skipped.has(name)) continue;
      const scenario: Scenario = createScenario(name);
      try {
        expect(scenario.iterations).toBeGreaterThan(0);
        scenario.reset?.();
        scenario.prepare?.();
        const checksum: number = await scenario.run(2);
        expect(Number.isFinite(checksum)).toBeTrue();
      } finally {
        scenario.reset?.();
      }
    }
  });

  test("createAdJoinNameDedupScenario 在 prepare 前调用 reset 不覆写既有 readiness，prepare 后 reset 精确还原", () => {
    const originalReadiness: ConfigReadiness | null = adDetectConfigReadinessCache.current;
    const preExisting: ConfigReadiness = {
      ok: false,
      failure: {
        file: "config/dynamic/ad_detect.json",
        reason: "pre-existing readiness sentinel",
      },
    };
    const externalAfterReset: ConfigReadiness = { ok: true };
    const readCurrent = (): ConfigReadiness | null => adDetectConfigReadinessCache.current;
    try {
      adDetectConfigReadinessCache.current = preExisting;
      const scenario: Scenario = createAdJoinNameDedupScenario();

      // 先行 reset 不得把既有 readiness 覆写为 null。
      scenario.reset?.();
      expect(readCurrent()).toBe(preExisting);

      // prepare 保存首次快照并置位就绪态；重复 prepare 不覆盖已保存的原始快照。
      scenario.prepare?.();
      expect(readCurrent()).toEqual({ ok: true });
      scenario.prepare?.();
      expect(readCurrent()).toEqual({ ok: true });

      // reset 精确还原原始 readiness，并清除保存标志。
      scenario.reset?.();
      expect(readCurrent()).toBe(preExisting);

      // 再次在无 prepare 状态下调用 reset，不得覆写之后写入的缓存值。
      adDetectConfigReadinessCache.current = externalAfterReset;
      scenario.reset?.();
      expect(readCurrent()).toBe(externalAfterReset);
    } finally {
      adDetectConfigReadinessCache.current = originalReadiness;
    }
  });
});
