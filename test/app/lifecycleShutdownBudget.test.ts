import { describe, expect, test } from "bun:test";
import { NORMAL_FLUSH_TIMEOUTS, SHUTDOWN_TOTAL_BUDGET_MS } from "../../packages/consts/lifecycle";
import { StateStore } from "../../packages/infra/storage/statePersistence";
import {
  installLifecycleFixtureHooks,
  lifecycleFixture as sharedFixture,
} from "../helpers/lifecycleFixture";
import type { FlushResult } from "../helpers/lifecycleFixture";

const {
  ApplicationLifecycle,
  advanceMonotonicTime,
  closeTranslate,
  drainAntiRaid,
  drainAvatarUpdates,
  drainTranslate,
  flushDiskIO,
  flushStateToDisk,
  getUpdates,
  loggerError,
  releaseSingleInstanceLock,
  setLastSeenUpdateId,
  terminateAntiRaid,
  terminateDiskIO,
  testDependencies,
  triggerDiskIOFatal,
} = sharedFixture;

installLifecycleFixtureHooks();

describe("停机时间预算", () => {
  test("Anti-Raid 与翻译按各自的专用预算排空", async () => {
    const lifecycle = new ApplicationLifecycle(testDependencies);
    await lifecycle.init();

    await lifecycle.dispose();

    expect(drainAntiRaid).toHaveBeenCalledWith(NORMAL_FLUSH_TIMEOUTS.antiRaidMs);
    expect(drainTranslate).toHaveBeenCalledWith(NORMAL_FLUSH_TIMEOUTS.translateMs);
    expect(closeTranslate).toHaveBeenCalledWith(NORMAL_FLUSH_TIMEOUTS.translateMs);
    expect(flushDiskIO).toHaveBeenCalledWith(NORMAL_FLUSH_TIMEOUTS.diskIOMs);
  });

  test("总截止耗尽后其余排空与 state flush 按零预算执行，终止步骤照常执行", async () => {
    drainAvatarUpdates.mockImplementationOnce(async (): Promise<FlushResult> => {
      advanceMonotonicTime(SHUTDOWN_TOTAL_BUDGET_MS);
      return "flushed";
    });
    const lifecycle = new ApplicationLifecycle(testDependencies);
    await lifecycle.init();

    await lifecycle.dispose();

    expect(drainAntiRaid).toHaveBeenCalledWith(0);
    expect(closeTranslate).toHaveBeenCalledWith(0);
    expect(flushDiskIO).toHaveBeenCalledWith(0);
    expect(flushStateToDisk).toHaveBeenCalledWith(0, true);
    expect(terminateAntiRaid).toHaveBeenCalledTimes(1);
    expect(terminateDiskIO).toHaveBeenCalledTimes(1);
  });

  test("总截止从停机请求起算，wait 与 dispose 两遍共用同一截止", async () => {
    const remainingMs: number = 1_000;
    const lifecycle = new ApplicationLifecycle(testDependencies);
    await lifecycle.init();

    triggerDiskIOFatal(new Error("disk unavailable"));
    advanceMonotonicTime(SHUTDOWN_TOTAL_BUDGET_MS - remainingMs);
    await lifecycle.wait();
    await lifecycle.dispose();

    expect(drainAntiRaid.mock.calls.map((args: unknown[]): unknown => args[0])).toEqual([remainingMs, remainingMs]);
  });

  test("总截止耗尽时真实 StateStore 不抛 RangeError，零预算跳过最终 offset 请求并正确判定结局", async () => {
    const store = new StateStore();
    let flushedInWait: boolean = false;
    const realStateDependencies = {
      ...testDependencies,
      flushStateToDisk: (timeoutMs: number, quiesce: boolean): Promise<FlushResult> => {
        if (!flushedInWait) {
          flushedInWait = true;
          // 落盘前置刚刚完成时总截止耗尽：offset 确认与随后 dispose 的 state flush 均落到零预算。
          advanceMonotonicTime(SHUTDOWN_TOTAL_BUDGET_MS);
        }
        return store.flush(timeoutMs, quiesce);
      },
    };
    const lifecycle = new ApplicationLifecycle(realStateDependencies);
    await lifecycle.init();
    setLastSeenUpdateId(42);

    await lifecycle.wait();
    await lifecycle.dispose();

    expect(getUpdates).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(releaseSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(loggerError).not.toHaveBeenCalledWith(
      "Shutdown owner threw during disposal:",
      expect.anything(),
      expect.anything()
    );
    expect(loggerError).toHaveBeenCalledWith(
      "Withholding the final Telegram offset because the shutdown budget is exhausted."
    );
    expect(loggerError).toHaveBeenCalledWith(
      "Shutdown drain/flush results:",
      expect.objectContaining({ state: "flushed", offsetConfirmed: false })
    );
  });

  test("启动中途收到信号即固定总截止，dispose 共享剩余预算并在零预算时照常终止已初始化 Worker", async () => {
    sharedFixture.botInit.mockImplementationOnce(async (): Promise<void> => {
      process.emit("SIGTERM");
      // 信号到达即固定 shutdownDeadline，后续启动步骤耗时计入同一总预算。
      advanceMonotonicTime(SHUTDOWN_TOTAL_BUDGET_MS);
    });
    const lifecycle = new ApplicationLifecycle(testDependencies);

    await lifecycle.run("main");

    expect(drainTranslate).toHaveBeenCalledWith(0);
    expect(closeTranslate).toHaveBeenCalledWith(0);
    expect(flushDiskIO).toHaveBeenCalledWith(0);
    expect(flushStateToDisk).toHaveBeenCalledWith(0, true);
    expect(terminateDiskIO).toHaveBeenCalledTimes(1);
    expect(terminateAntiRaid).not.toHaveBeenCalled();
    expect(getUpdates).not.toHaveBeenCalled();
    expect(releaseSingleInstanceLock).toHaveBeenCalledTimes(1);
  });

  test("启动中途（bot.init 期间）收到停机信号：只排空终止已初始化 owner，不启动后续 Worker 与轮询器", async () => {
    sharedFixture.botInit.mockImplementationOnce(async (): Promise<void> => {
      sharedFixture.calls.push("botInit");
      process.emit("SIGINT");
      process.emit("SIGTERM");
    });
    const lifecycle = new ApplicationLifecycle(testDependencies);

    await lifecycle.run("main");

    expect(sharedFixture.initTranslate).toHaveBeenCalledTimes(1);
    expect(sharedFixture.initDiskIO).toHaveBeenCalledTimes(1);
    expect(sharedFixture.initAiChat).not.toHaveBeenCalled();
    expect(testDependencies.initAntiRaid).not.toHaveBeenCalled();
    expect(testDependencies.startCronScheduler).not.toHaveBeenCalled();
    expect(testDependencies.startConfigReload).not.toHaveBeenCalled();
    expect(testDependencies.startMiniAppServer).not.toHaveBeenCalled();
    expect(testDependencies.sweepManagedBlocklistChats).not.toHaveBeenCalled();
    expect(testDependencies.runAcknowledgedUpdateBatches).not.toHaveBeenCalled();
    expect(testDependencies.enableWedMemberReview).not.toHaveBeenCalled();
    expect(sharedFixture.refreshAllChatTitles).not.toHaveBeenCalled();

    expect(drainTranslate).toHaveBeenCalledTimes(1);
    expect(closeTranslate).toHaveBeenCalledTimes(1);
    expect(flushDiskIO).toHaveBeenCalledTimes(1);
    expect(terminateDiskIO).toHaveBeenCalledTimes(1);
    expect(sharedFixture.flushAiMemory).not.toHaveBeenCalled();
    expect(sharedFixture.terminateAiChat).not.toHaveBeenCalled();
    expect(drainAntiRaid).not.toHaveBeenCalled();
    expect(terminateAntiRaid).not.toHaveBeenCalled();
    expect(flushStateToDisk).toHaveBeenCalledTimes(1);
    expect(releaseSingleInstanceLock).toHaveBeenCalledTimes(1);

    const signalLogs: unknown[][] = sharedFixture.loggerLog.mock.calls.filter(
      (args: unknown[]): boolean => args[0] === "Beginning graceful shutdown."
    );
    expect(signalLogs).toEqual([["Beginning graceful shutdown.", { signal: "SIGINT" }]]);
    expect(process.exitCode).toBe(0);
    await expect(lifecycle.init()).rejects.toThrow("Application lifecycle is already initialized");
  });

  test("启动首轮黑名单补扫期间收到停机信号：跳过 runner、成员复核与标题刷新，已启动全部 owner 照常排空释锁", async () => {
    sharedFixture.sweepManagedBlocklistChats.mockImplementationOnce(async (): Promise<void> => {
      sharedFixture.calls.push("sweepBlocklist");
      process.emit("SIGTERM");
    });
    const lifecycle = new ApplicationLifecycle(testDependencies);

    await lifecycle.run("main");

    expect(testDependencies.runAcknowledgedUpdateBatches).not.toHaveBeenCalled();
    expect(testDependencies.enableWedMemberReview).not.toHaveBeenCalled();
    expect(sharedFixture.refreshAllChatTitles).not.toHaveBeenCalled();
    expect(sharedFixture.loggerLog).not.toHaveBeenCalledWith("Bot started.", expect.anything());
    expect(drainAntiRaid).toHaveBeenCalledTimes(1);
    expect(sharedFixture.flushAiMemory).toHaveBeenCalledTimes(1);
    expect(flushDiskIO).toHaveBeenCalledTimes(1);
    expect(sharedFixture.terminateAiChat).toHaveBeenCalledTimes(1);
    expect(terminateAntiRaid).toHaveBeenCalledTimes(1);
    expect(terminateDiskIO).toHaveBeenCalledTimes(1);
    expect(testDependencies.stopMiniAppServer).toHaveBeenCalledTimes(1);
    expect(releaseSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
  });

  test("启动加载持久化数据期间 Disk I/O 报 fatal：中止后续启动、保留非零退出码并排空已初始化 owner", async () => {
    sharedFixture.loadPersistedData.mockImplementationOnce(async () => {
      triggerDiskIOFatal(new Error("disk died during startup"));
      return {
        wedMembers: new Map<number, Map<number, number>>(),
        aiMemories: new Map<number, string>(),
        stickerCatalogs: new Map<string, string>(),
        luckDay: null,
        luckReceiptSecret: { day: "2026-07-19", secret: "test-secret" },
        verifications: new Map<string, never>(),
        pendingBlockedRemovals: new Map(),
        blocklistEntryCount: 0,
        chatStates: new Map<number, never>(),
        chatQa: new Map<number, Map<string, string>>(),
        adPackBlacklistCounts: { sticker: 0, emoji: 0 },
        permissionEntryCount: 0,
      };
    });
    const lifecycle = new ApplicationLifecycle(testDependencies);

    await lifecycle.run("main");

    expect(sharedFixture.initTelegramClients).not.toHaveBeenCalled();
    expect(sharedFixture.initAiChat).not.toHaveBeenCalled();
    expect(testDependencies.runAcknowledgedUpdateBatches).not.toHaveBeenCalled();
    expect(terminateDiskIO).toHaveBeenCalledTimes(1);
    expect(releaseSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  test("创建 runner 同步边界内收到停机信号：立即停止 runner 且跳过成员复核与标题刷新", async () => {
    const lifecycle = new ApplicationLifecycle({
      ...testDependencies,
      runAcknowledgedUpdateBatches: (_bot: unknown, _updates: unknown) => {
        sharedFixture.calls.push("runUpdates");
        process.emit("SIGTERM");
        return {
          stop: sharedFixture.runnerStop,
          task: sharedFixture.runnerTask,
          activeTask: sharedFixture.runnerActiveTask,
          size: sharedFixture.runnerSize,
          abortActive: sharedFixture.runnerAbortActive,
          hasFailedUpdate: sharedFixture.runnerHasFailedUpdate,
        };
      },
    });

    await lifecycle.run("main");

    expect(sharedFixture.runnerStop).toHaveBeenCalledTimes(1);
    expect(testDependencies.enableWedMemberReview).not.toHaveBeenCalled();
    expect(sharedFixture.refreshAllChatTitles).not.toHaveBeenCalled();
    expect(releaseSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
  });
});
