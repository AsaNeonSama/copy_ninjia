import { describe, expect, jest, test } from "bun:test";
import {
  RUNNER_CANCELLATION_SETTLEMENT_TIMEOUT_MS,
  RUNNER_DRAIN_TIMEOUT_MS,
} from "../../packages/consts/lifecycle";
import {
  drainAcknowledgedUpdateRunner,
  quiesceLifecycleMaintenance,
  waitForLifecycleBackgroundMaintenance,
} from "../../packages/app/lifecycle/maintenance";
import type { AcknowledgedUpdateRunner } from "../../packages/types/lifecycle";
import {
  installLifecycleFixtureHooks,
  lifecycleFixture as sharedFixture,
} from "../helpers/lifecycleFixture";

const {
  abortChatTitleRefresh,
  advanceMonotonicTime,
  calls,
  loggerError,
  quiesceAvatarUpdates,
  quiesceBlocklistSweepScheduler,
  quiesceChatTitleRefresh,
  quiesceConfigReload,
  quiesceCronScheduler,
  quiesceDeferredCommandRuntime,
  quiesceGagRuntime,
  quiesceTranslate,
  quiesceWedRuntime,
  testDependencies,
} = sharedFixture;

installLifecycleFixtureHooks();

function runnerStub(overrides: Partial<AcknowledgedUpdateRunner> = {}): AcknowledgedUpdateRunner {
  return {
    stop: async (): Promise<void> => {},
    task: async (): Promise<void> => {},
    activeTask: (): Promise<void> | null => null,
    size: (): number => 0,
    abortActive: (): number => 0,
    hasFailedUpdate: (): boolean => false,
    ...overrides,
  };
}

describe("app/lifecycle/maintenance", () => {
  test("quiesceLifecycleMaintenance 按固定顺序关闭全部维护入口，单项抛错不阻断其余入口", () => {
    expect(quiesceLifecycleMaintenance(testDependencies)).toBeTrue();
    expect(calls).toEqual([
      "quiesceAvatar",
      "quiesceTitles",
      "quiesceTranslate",
      "quiesceGag",
      "quiesceWed",
      "quiesceDeferredCommands",
      "quiesceCron",
      "quiesceBlocklistScheduler",
      "quiesceConfigReload",
    ]);

    calls.length = 0;
    const translateError: Error = new Error("translate quiesce failed");
    const cronError: Error = new Error("cron quiesce failed");
    quiesceTranslate.mockImplementationOnce((): never => { throw translateError; });
    quiesceCronScheduler.mockImplementationOnce((): never => { throw cronError; });

    expect(quiesceLifecycleMaintenance(testDependencies)).toBeFalse();
    expect(quiesceAvatarUpdates).toHaveBeenCalledTimes(2);
    expect(quiesceChatTitleRefresh).toHaveBeenCalledTimes(2);
    expect(quiesceGagRuntime).toHaveBeenCalledTimes(2);
    expect(quiesceWedRuntime).toHaveBeenCalledTimes(2);
    expect(quiesceDeferredCommandRuntime).toHaveBeenCalledTimes(2);
    expect(quiesceBlocklistSweepScheduler).toHaveBeenCalledTimes(2);
    expect(quiesceConfigReload).toHaveBeenCalledTimes(2);
    expect(loggerError).toHaveBeenCalledWith(
      "Shutdown owner quiesce threw during shutdown:",
      { owner: "translate" },
      translateError
    );
    expect(loggerError).toHaveBeenCalledWith(
      "Shutdown owner quiesce threw during shutdown:",
      { owner: "cron" },
      cronError
    );
  });

  test("drainAcknowledgedUpdateRunner 在空载与顺序结算的多条在途任务下返回 drained", async () => {
    let abortCalls: number = 0;
    const emptyResult = await drainAcknowledgedUpdateRunner(
      runnerStub({
        abortActive: (): number => {
          abortCalls++;
          return 0;
        },
      }),
      testDependencies
    );
    expect(emptyResult).toBe("drained");
    expect(abortCalls).toBe(0);

    const first: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const second: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const tasks: Promise<void>[] = [first.promise, second.promise];
    const runner: AcknowledgedUpdateRunner = runnerStub({
      size: (): number => tasks.length,
      activeTask: (): Promise<void> | null => tasks[0] ?? null,
    });

    const draining = drainAcknowledgedUpdateRunner(runner, testDependencies, {
      runnerDrainMs: 5_000,
      runnerCancelMs: 5_000,
    });
    await Bun.sleep(0);
    tasks.shift();
    first.resolve();
    await Bun.sleep(0);
    tasks.shift();
    second.resolve();

    await expect(draining).resolves.toBe("drained");
    expect(loggerError).not.toHaveBeenCalled();
  });

  test("drainAcknowledgedUpdateRunner 在 size>0 但缺少 activeTask 或句柄未变化时中止空转并转入取消路径", async () => {
    let activeCount: number = 1;
    let aborted: boolean = false;
    const nullTaskRunner: AcknowledgedUpdateRunner = runnerStub({
      size: (): number => activeCount,
      activeTask: (): Promise<void> | null => null,
      abortActive: (): number => {
        aborted = true;
        activeCount = 0;
        return 1;
      },
    });
    await expect(
      drainAcknowledgedUpdateRunner(nullTaskRunner, testDependencies, {
        runnerDrainMs: 1_000,
        runnerCancelMs: 1_000,
      })
    ).resolves.toBe("aborted");
    expect(aborted).toBeTrue();

    // 已决议句柄但 size 未归零且返回同一 Promise 引用：不空转，超时转入取消后返回 unsettled。
    const settledSameTask: Promise<void> = Promise.resolve();
    const stuckRunner: AcknowledgedUpdateRunner = runnerStub({
      size: (): number => 1,
      activeTask: (): Promise<void> | null => settledSameTask,
      abortActive: (): number => 1,
    });
    await expect(
      drainAcknowledgedUpdateRunner(stuckRunner, testDependencies, {
        runnerDrainMs: 1_000,
        runnerCancelMs: 1_000,
      })
    ).resolves.toBe("unsettled");
    expect(loggerError).toHaveBeenCalledWith(
      "Active updates ignored shutdown cancellation; forcing a failed process exit after best-effort flush.",
      { activeUpdates: 1, timeoutMs: 1_000 }
    );
  });

  test("drainAcknowledgedUpdateRunner 默认预算超时后区分已响应取消（aborted）与无视取消（unsettled）", async () => {
    jest.useFakeTimers();
    try {
      const pending: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      let count: number = 1;
      const cancelableRunner: AcknowledgedUpdateRunner = runnerStub({
        size: (): number => count,
        activeTask: (): Promise<void> | null => (count > 0 ? pending.promise : null),
        abortActive: (): number => {
          count = 0;
          pending.resolve();
          return 1;
        },
      });
      const abortedPromise = drainAcknowledgedUpdateRunner(cancelableRunner, testDependencies);
      await Promise.resolve();
      advanceMonotonicTime(RUNNER_DRAIN_TIMEOUT_MS);
      jest.advanceTimersByTime(RUNNER_DRAIN_TIMEOUT_MS);
      await expect(abortedPromise).resolves.toBe("aborted");
      expect(loggerError).toHaveBeenCalledWith(
        "Shutdown drain timed out with active updates; aborting them and withholding their Telegram offset.",
        { activeUpdates: 1, timeoutMs: RUNNER_DRAIN_TIMEOUT_MS }
      );

      loggerError.mockClear();
      const neverSettled: Promise<void> = new Promise<void>(() => {});
      const ignoringRunner: AcknowledgedUpdateRunner = runnerStub({
        size: (): number => 2,
        activeTask: (): Promise<void> | null => neverSettled,
        abortActive: (): number => 2,
      });
      const unsettledPromise = drainAcknowledgedUpdateRunner(ignoringRunner, testDependencies);
      await Promise.resolve();
      advanceMonotonicTime(RUNNER_DRAIN_TIMEOUT_MS);
      jest.advanceTimersByTime(RUNNER_DRAIN_TIMEOUT_MS);
      await Promise.resolve();
      await Promise.resolve();
      advanceMonotonicTime(RUNNER_CANCELLATION_SETTLEMENT_TIMEOUT_MS);
      jest.advanceTimersByTime(RUNNER_CANCELLATION_SETTLEMENT_TIMEOUT_MS);
      await expect(unsettledPromise).resolves.toBe("unsettled");
      expect(loggerError).toHaveBeenCalledWith(
        "Active updates ignored shutdown cancellation; forcing a failed process exit after best-effort flush.",
        { activeUpdates: 2, timeoutMs: RUNNER_CANCELLATION_SETTLEMENT_TIMEOUT_MS }
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test("waitForLifecycleBackgroundMaintenance 覆盖非正预算立即取消、预算内结算与超时取消", async () => {
    const neverSettled: Promise<void> = new Promise<void>(() => {});
    await expect(waitForLifecycleBackgroundMaintenance(neverSettled, 0, testDependencies))
      .resolves.toBeFalse();
    expect(abortChatTitleRefresh).toHaveBeenCalledTimes(1);
    expect(loggerError).toHaveBeenCalledWith(
      "Skipping unfinished chat title refresh during emergency disposal; aborted it."
    );

    abortChatTitleRefresh.mockClear();
    loggerError.mockClear();
    await expect(waitForLifecycleBackgroundMaintenance(neverSettled, -5, testDependencies))
      .resolves.toBeFalse();
    expect(abortChatTitleRefresh).toHaveBeenCalledTimes(1);

    abortChatTitleRefresh.mockClear();
    loggerError.mockClear();
    const fast: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const waitingFast = waitForLifecycleBackgroundMaintenance(fast.promise, 1_000, testDependencies);
    fast.resolve();
    await expect(waitingFast).resolves.toBeTrue();
    expect(abortChatTitleRefresh).not.toHaveBeenCalled();
    expect(loggerError).not.toHaveBeenCalled();

    jest.useFakeTimers();
    try {
      const slow = waitForLifecycleBackgroundMaintenance(neverSettled, 500, testDependencies);
      jest.advanceTimersByTime(500);
      await expect(slow).resolves.toBeFalse();
      expect(abortChatTitleRefresh).toHaveBeenCalledTimes(1);
      expect(loggerError).toHaveBeenCalledWith(
        "Chat title refresh did not settle within budget and was aborted.",
        { timeoutMs: 500 }
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
