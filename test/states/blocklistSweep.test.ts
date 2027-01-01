import { describe, expect, test } from "bun:test";
import {
  BLOCKLIST_SWEEP_RETRY_INTERVAL_MS,
  BLOCKLIST_SWEEP_RETRY_MAX_INTERVAL_MS,
} from "../../packages/consts/antiRaid/blocklist";
import {
  nextFailedSweeps,
  reduceEarliestSweepRetryAt,
  sweepRetryDelayMs,
  transitionBlocklistSweep,
} from "../../packages/states/blocklistSweep";
import type { BlocklistSweepRecord } from "../../packages/types/blocklist";
import type { BlocklistSweepTransition } from "../../packages/types/states/blocklistSweep";

function expectChanged(transition: BlocklistSweepTransition): BlocklistSweepRecord {
  expect(transition.changed).toBeTrue();
  if (!transition.changed) throw new Error("Expected changed transition.");
  return transition.next;
}

describe("states/blocklistSweep 纯状态核", () => {
  test("退避延迟按连续失败次数线性放大并封顶，封顶后 nextFailedSweeps 不再增长", () => {
    expect(sweepRetryDelayMs(0)).toBe(BLOCKLIST_SWEEP_RETRY_INTERVAL_MS);
    expect(sweepRetryDelayMs(1)).toBe(BLOCKLIST_SWEEP_RETRY_INTERVAL_MS * 2);
    expect(nextFailedSweeps(0)).toBe(1);

    const saturatingCount: number = Math.ceil(
      BLOCKLIST_SWEEP_RETRY_MAX_INTERVAL_MS / BLOCKLIST_SWEEP_RETRY_INTERVAL_MS
    ) - 1;
    expect(sweepRetryDelayMs(saturatingCount)).toBe(BLOCKLIST_SWEEP_RETRY_MAX_INTERVAL_MS);
    expect(nextFailedSweeps(saturatingCount)).toBe(saturatingCount);
    expect(sweepRetryDelayMs(saturatingCount + 10)).toBe(BLOCKLIST_SWEEP_RETRY_MAX_INTERVAL_MS);
    expect(nextFailedSweeps(saturatingCount + 10)).toBe(saturatingCount + 10);
  });

  test("restorePermissionBlocked 与 restoreActiveSweep 保持权限闩锁优先级与聚合边界", () => {
    const blocked: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(undefined, {
        type: "restorePermissionBlocked",
        createdAt: 5_000,
        attempts: 2,
      })
    );
    expect(blocked).toEqual({
      removalId: null,
      sweptAt: null,
      nextRetryAt: 5_000,
      resweepRequested: false,
      failedSweeps: 2,
      permissionBlocked: true,
    });

    // 同群多条 missing-permission 记录聚合最早 createdAt 与最大 attempts。
    const merged: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(blocked, {
        type: "restorePermissionBlocked",
        createdAt: 3_000,
        attempts: 5,
      })
    );
    expect(merged.nextRetryAt).toBe(3_000);
    expect(merged.failedSweeps).toBe(5);
    expect(merged.permissionBlocked).toBeTrue();

    // 已被权限闩锁阻塞时，restoreActiveSweep 不覆盖闩锁。
    expect(transitionBlocklistSweep(merged, {
      type: "restoreActiveSweep",
      removalId: 11,
      createdAt: 1_000,
      attempts: 0,
    })).toEqual({ changed: false });

    // 未被权限闩锁阻塞时，restoreActiveSweep 重建在途补扫。
    const restored: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(undefined, {
        type: "restoreActiveSweep",
        removalId: 11,
        createdAt: 2_000,
        attempts: 3,
      })
    );
    expect(restored).toEqual({
      removalId: 11,
      sweptAt: null,
      nextRetryAt: 2_000,
      resweepRequested: false,
      failedSweeps: 3,
      permissionBlocked: false,
    });
  });

  test("claim、markResweepRequested、deferReplayedSweep 与 releaseClaim 按 removalId 精确推进", () => {
    const claimed: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(undefined, { type: "claim", removalId: 7, now: 1_000 })
    );
    expect(claimed).toEqual({
      removalId: 7,
      sweptAt: null,
      nextRetryAt: 1_000 + sweepRetryDelayMs(0),
      resweepRequested: false,
      failedSweeps: 0,
      permissionBlocked: false,
    });

    expect(transitionBlocklistSweep(undefined, { type: "markResweepRequested" }))
      .toEqual({ changed: false });
    const marked: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(claimed, { type: "markResweepRequested" })
    );
    expect(marked.resweepRequested).toBeTrue();

    // 不匹配的 removalId 不改动退避或释放占位。
    expect(transitionBlocklistSweep(marked, {
      type: "deferReplayedSweep",
      removalId: 99,
      now: 10_000,
    })).toEqual({ changed: false });
    expect(transitionBlocklistSweep(marked, {
      type: "releaseClaim",
      removalId: 99,
    })).toEqual({ changed: false });

    // 匹配的 removalId 重放时仅向未来推进 nextRetryAt，不倒退。
    const deferred: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(marked, {
        type: "deferReplayedSweep",
        removalId: 7,
        now: 10_000,
      })
    );
    expect(deferred.nextRetryAt).toBe(10_000 + sweepRetryDelayMs(0));

    const notRegressed: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(deferred, {
        type: "deferReplayedSweep",
        removalId: 7,
        now: 2_000,
      })
    );
    expect(notRegressed.nextRetryAt).toBe(deferred.nextRetryAt);

    const released: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(deferred, { type: "releaseClaim", removalId: 7 })
    );
    expect(released.removalId).toBeNull();
    expect(released.resweepRequested).toBeTrue();
  });

  test("requestResweep、attemptFailed、permissionBlocked 与 permissionRestored 保持闩锁不变量", () => {
    // 无记录时 requestResweep 记为欠扫且 resweepRequested=false。
    const freshResweep: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(undefined, { type: "requestResweep", nextRetryAt: 5_000 })
    );
    expect(freshResweep).toEqual({
      removalId: null,
      sweptAt: null,
      nextRetryAt: 5_000,
      resweepRequested: false,
      failedSweeps: 0,
      permissionBlocked: false,
    });

    // 在途认领期间 requestResweep 置位 resweepRequested 并保留 removalId 与 failedSweeps。
    const inFlight: BlocklistSweepRecord = {
      removalId: 12,
      sweptAt: null,
      nextRetryAt: 6_000,
      resweepRequested: false,
      failedSweeps: 2,
      permissionBlocked: false,
    };
    const requestedDuringFlight: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(inFlight, { type: "requestResweep", nextRetryAt: 7_000 })
    );
    expect(requestedDuringFlight).toEqual({
      removalId: 12,
      sweptAt: null,
      nextRetryAt: 7_000,
      resweepRequested: true,
      failedSweeps: 2,
      permissionBlocked: false,
    });

    // 权限拒绝置位闩锁；已被闩锁时 requestResweep 忽略，attemptFailed 保留闩锁。
    const blockedFromEmpty: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(undefined, { type: "permissionBlocked", now: 8_000 })
    );
    expect(blockedFromEmpty).toEqual({
      removalId: null,
      sweptAt: null,
      nextRetryAt: 8_000,
      resweepRequested: false,
      failedSweeps: 0,
      permissionBlocked: true,
    });
    expect(transitionBlocklistSweep(blockedFromEmpty, { type: "requestResweep", nextRetryAt: 9_000 }))
      .toEqual({ changed: false });

    const failedWhileBlocked: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(blockedFromEmpty, {
        type: "attemptFailed",
        failedSweeps: 1,
        now: 10_000,
      })
    );
    expect(failedWhileBlocked).toEqual({
      removalId: null,
      sweptAt: null,
      nextRetryAt: 10_000 + sweepRetryDelayMs(1),
      resweepRequested: false,
      failedSweeps: 2,
      permissionBlocked: true,
    });

    // 权限恢复清零失败计数并解除闩锁；未处于闩锁时 permissionRestored 为空操作。
    const restored: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(failedWhileBlocked, { type: "permissionRestored", now: 12_000 })
    );
    expect(restored).toEqual({
      removalId: null,
      sweptAt: null,
      nextRetryAt: 12_000,
      resweepRequested: false,
      failedSweeps: 0,
      permissionBlocked: false,
    });
    expect(transitionBlocklistSweep(restored, { type: "permissionRestored", now: 13_000 }))
      .toEqual({ changed: false });
  });

  test("settleOutcome 区分匹配在途补扫与非匹配批次、成功清零与需重扫/失败推进退避", () => {
    const active: BlocklistSweepRecord = {
      removalId: 20,
      sweptAt: null,
      nextRetryAt: 50_000,
      resweepRequested: false,
      failedSweeps: 2,
      permissionBlocked: false,
    };

    // 干净完成：清零 failedSweeps 并记录 sweptAt。
    const clean: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(active, {
        type: "settleOutcome",
        removalId: 20,
        complete: true,
        permissionDenied: false,
        targetIsAdmin: false,
        now: 60_000,
      })
    );
    expect(clean).toEqual({
      removalId: null,
      sweptAt: 60_000,
      nextRetryAt: 50_000,
      resweepRequested: false,
      failedSweeps: 0,
      permissionBlocked: false,
    });

    // 期间收到 resweepRequested 或遇到目标为管理员：即使 complete=true 仍保留 sweptAt=null 并递增 failedSweeps。
    const owesAfterAdmin: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(active, {
        type: "settleOutcome",
        removalId: 20,
        complete: true,
        permissionDenied: false,
        targetIsAdmin: true,
        now: 60_000,
      })
    );
    expect(owesAfterAdmin.sweptAt).toBeNull();
    expect(owesAfterAdmin.failedSweeps).toBe(3);

    const owesAfterFlag: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep({ ...active, resweepRequested: true }, {
        type: "settleOutcome",
        removalId: 20,
        complete: true,
        permissionDenied: false,
        targetIsAdmin: false,
        now: 60_000,
      })
    );
    expect(owesAfterFlag.sweptAt).toBeNull();
    expect(owesAfterFlag.resweepRequested).toBeFalse();
    expect(owesAfterFlag.failedSweeps).toBe(3);

    // 权限拒绝后的在途补扫结算：保留已置位的 permissionBlocked 并释放 removalId。
    const blockedActive: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(active, { type: "permissionBlocked", now: 60_000 })
    );
    const settledBlocked: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(blockedActive, {
        type: "settleOutcome",
        removalId: 20,
        complete: false,
        permissionDenied: true,
        targetIsAdmin: false,
        now: 60_000,
      })
    );
    expect(settledBlocked.removalId).toBeNull();
    expect(settledBlocked.permissionBlocked).toBeTrue();
    expect(settledBlocked.failedSweeps).toBe(3);

    // 非匹配 removalId（指名冻结批次）：未完成或目标为管理员且非权限拒绝时请求补扫；完成且无管理员目标或权限拒绝时无变化。
    const frozenRetry: BlocklistSweepRecord = expectChanged(
      transitionBlocklistSweep(clean, {
        type: "settleOutcome",
        removalId: 99,
        complete: false,
        permissionDenied: false,
        targetIsAdmin: false,
        now: 70_000,
      })
    );
    expect(frozenRetry.sweptAt).toBeNull();
    expect(frozenRetry.nextRetryAt).toBe(70_000 + sweepRetryDelayMs(0));

    expect(transitionBlocklistSweep(clean, {
      type: "settleOutcome",
      removalId: 99,
      complete: true,
      permissionDenied: false,
      targetIsAdmin: false,
      now: 70_000,
    })).toEqual({ changed: false });

    expect(transitionBlocklistSweep(clean, {
      type: "settleOutcome",
      removalId: 99,
      complete: false,
      permissionDenied: true,
      targetIsAdmin: false,
      now: 70_000,
    })).toEqual({ changed: false });
  });

  test("reduceEarliestSweepRetryAt 仅选择槽位空闲的最小 nextRetryAt", () => {
    const records: readonly BlocklistSweepRecord[] = [
      { removalId: 1, sweptAt: null, nextRetryAt: 100, resweepRequested: false, failedSweeps: 0, permissionBlocked: false },
      { removalId: null, sweptAt: 50, nextRetryAt: 100, resweepRequested: false, failedSweeps: 0, permissionBlocked: false },
      { removalId: null, sweptAt: null, nextRetryAt: 100, resweepRequested: false, failedSweeps: 0, permissionBlocked: true },
      { removalId: null, sweptAt: null, nextRetryAt: 500, resweepRequested: false, failedSweeps: 0, permissionBlocked: false },
      { removalId: null, sweptAt: null, nextRetryAt: 250, resweepRequested: false, failedSweeps: 1, permissionBlocked: false },
      { removalId: null, sweptAt: null, nextRetryAt: 400, resweepRequested: false, failedSweeps: 0, permissionBlocked: false },
    ];
    let earliest: number | null = null;
    for (const record of records) {
      earliest = reduceEarliestSweepRetryAt(earliest, record);
    }
    expect(earliest).toBe(250);
  });
});
