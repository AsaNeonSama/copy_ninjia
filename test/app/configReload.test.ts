import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { loggerStub } from "../helpers/loggerMock";
import { cpSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { waitUntil } from "../helpers/waitUntil";
import type {
  AdDetectConfig,
  AgentDeploymentConfig,
  ConfigReadiness,
  HotDeploymentConfigChanges,
  MoodConfig,
  StickerConfig,
} from "../../packages/types/config";

const syncAiChatConfig = mock((_changes: HotDeploymentConfigChanges): boolean => true);
const resumeAiChat = mock((): void => {});
const syncAntiRaidAgentConfig = mock((): void => {});
const reconcileCronSchedule = mock((): void => {});
const loggerLog = mock((..._args: unknown[]): void => {});
const loggerWarn = mock((..._args: unknown[]): void => {});
const loggerError = mock((..._args: unknown[]): void => {});
const TEST_DEBOUNCE_MS: number = 100;
const TEST_REWATCH_RETRY_DELAYS_MS: readonly number[] = [50, 50];

let reconcileRoundCount: number = 0;
let latestRunnerIdlePromise: Promise<void> = Promise.resolve();
const reconcileWaiters: Set<() => void> = new Set<() => void>();

function notifyReconcileWaiters(): void {
  for (const resolve of [...reconcileWaiters]) resolve();
}

/** 等待 `createLatestValueRunner` 完成至少达到 `targetCount` 轮热重载对账（零墙钟睡眠）。 */
function waitForReconcileRounds(targetCount: number): Promise<void> {
  if (reconcileRoundCount >= targetCount) return Promise.resolve();
  return new Promise<void>((resolve: () => void): void => {
    const check = (): void => {
      if (reconcileRoundCount >= targetCount) {
        reconcileWaiters.delete(check);
        resolve();
      }
    };
    reconcileWaiters.add(check);
  });
}

const { createLatestValueRunner: originalCreateLatestValueRunner } =
  await import("../../packages/libs/latestValueRunner");

mock.module("../../packages/aiChat", () => ({ resumeAiChat, syncAiChatConfig }));
mock.module("../../packages/antiRaid", () => ({ syncAntiRaidAgentConfig }));
mock.module("../../packages/cron/scheduler", () => ({ reconcileCronSchedule }));
mock.module("../../packages/infra/logger", () => ({
  logger: loggerStub({ info: loggerLog, warn: loggerWarn, error: loggerError }),
}));
mock.module("../../packages/consts/configReload", () => ({
  CONFIG_RELOAD_DEBOUNCE_MS: TEST_DEBOUNCE_MS,
  CONFIG_RELOAD_REWATCH_RETRY_DELAYS_MS: TEST_REWATCH_RETRY_DELAYS_MS,
}));
mock.module("../../packages/libs/latestValueRunner", () => ({
  createLatestValueRunner: <T>(consume: (value: T) => Promise<void>) => {
    const runner = originalCreateLatestValueRunner<T>(async (value: T): Promise<void> => {
      try {
        await consume(value);
      } finally {
        reconcileRoundCount += 1;
        notifyReconcileWaiters();
      }
    });
    return {
      push(value: T): Promise<void> {
        const active: Promise<void> = runner.push(value);
        latestRunnerIdlePromise = active.catch((): void => {});
        return active;
      },
    };
  },
}));

const { quiesceConfigReload, startConfigReload } = await import("../../packages/app/configReload");
const { configReloadRuntime } = await import("../../packages/cache/main/configReload");
const {
  agentDeploymentConfigCache,
  defaultAdDetectConfigCache,
  defaultMoodConfigCache,
  defaultStickerConfigCache,
} = await import("../../packages/cache/perThread/config");
const { adDetectConfigReadinessCache, aiChatConfigReadinessCache } = await import("../../packages/cache/main/configReadiness");
const {
  AD_DETECT_CONFIG_PATH,
  AGENT_CONFIG_PATH,
  CRON_CONFIG_PATH,
  DYNAMIC_CONFIG_DIR,
  MOOD_CONFIG_PATH,
  STATIC_CONFIG_DIR,
  STICKERS_CONFIG_PATH,
} = await import("../../packages/consts/paths");
const { cronConfigCache } = await import("../../packages/cache/main/cron");

const originalAgentText: string = await Bun.file(AGENT_CONFIG_PATH).text();
const originalMoodText: string = await Bun.file(MOOD_CONFIG_PATH).text();
const originalStickerText: string = await Bun.file(STICKERS_CONFIG_PATH).text();
const originalAdSampleText: string = await Bun.file(AD_DETECT_CONFIG_PATH).text();
const originalCronText: string = await Bun.file(CRON_CONFIG_PATH).text();
const originalAgent: AgentDeploymentConfig | null = agentDeploymentConfigCache.current;
const originalCron = cronConfigCache.current;
const originalMood: MoodConfig | null = defaultMoodConfigCache.current;
const originalStickers: StickerConfig | null = defaultStickerConfigCache.current;
const originalAdSamples: AdDetectConfig | null = defaultAdDetectConfigCache.current;

/** 让一份合法心情表的档位名随编号变化，便于区分每一轮。 */
function moodDocument(label: string): string {
  return `${JSON.stringify({ moods: [{ name: label, weight: 100, instruction: `${label}。` }] })}\n`;
}

/** 启动热重载监听并确定性等待首轮启动对账完成（事件屏障，无墙钟睡眠）。 */
async function startAndWaitForInitialReconcile(): Promise<void> {
  const before: number = reconcileRoundCount;
  startConfigReload();
  await waitForReconcileRounds(before + 1);
}

/** 在重建目录监听前挂载同步观察钩子，消除 rename 与重建对账完成之间的 TOCTOU 竞态。 */
function armReattachReconcileObserver(): {
  readonly waitForReattachAndReconcile: () => Promise<void>;
  readonly dispose: () => void;
} {
  let reattachBaseline: number | null = null;
  loggerLog.mockImplementation((...args: unknown[]): void => {
    if (
      reattachBaseline === null &&
      args[0] === "Re-attached the deployment config watcher." &&
      (args[1] as { directory?: string } | undefined)?.directory === DYNAMIC_CONFIG_DIR
    ) {
      reattachBaseline = reconcileRoundCount;
    }
  });
  return {
    waitForReattachAndReconcile: async (): Promise<void> => {
      expect(await waitUntil((): boolean => reattachBaseline !== null)).toBe(true);
      await waitForReconcileRounds(reattachBaseline! + 1);
      await latestRunnerIdlePromise;
    },
    dispose: (): void => {
      loggerLog.mockImplementation((..._args: unknown[]): void => {});
    },
  };
}

beforeEach((): void => {
  syncAiChatConfig.mockClear();
  resumeAiChat.mockClear();
  resumeAiChat.mockImplementation((): void => {});
  syncAntiRaidAgentConfig.mockClear();
  reconcileCronSchedule.mockClear();
  loggerLog.mockClear();
  loggerLog.mockImplementation((..._args: unknown[]): void => {});
  loggerWarn.mockClear();
  loggerError.mockClear();
});

afterEach(async (): Promise<void> => {
  quiesceConfigReload();
  // 执行器跨启停保留：排空本用例在途的那一轮（关闸后读完即丢弃），免得它在下一用例
  // 重新开闸后才落地、改写下一用例的 holder。
  await configReloadRuntime.runner?.push(null);
  await Bun.write(AGENT_CONFIG_PATH, originalAgentText);
  await Bun.write(MOOD_CONFIG_PATH, originalMoodText);
  await Bun.write(STICKERS_CONFIG_PATH, originalStickerText);
  await Bun.write(AD_DETECT_CONFIG_PATH, originalAdSampleText);
  await Bun.write(CRON_CONFIG_PATH, originalCronText);
  agentDeploymentConfigCache.current = originalAgent;
  cronConfigCache.current = originalCron;
  defaultMoodConfigCache.current = originalMood;
  defaultStickerConfigCache.current = originalStickers;
  defaultAdDetectConfigCache.current = originalAdSamples;
  aiChatConfigReadinessCache.current = { ok: true };
  adDetectConfigReadinessCache.current = { ok: true };
});

/** 读取当前发布的结论；holder 为空视作测试前置被破坏。 */
function published(cache: { current: ConfigReadiness | null }): ConfigReadiness {
  if (cache.current === null) throw new Error("readiness was never published");
  return cache.current;
}

afterAll((): void => {
  quiesceConfigReload();
});

describe("config/dynamic/ 目录监听", () => {
  test("启动时对账一轮；内容未变时不分发也不记日志", async () => {
    await startAndWaitForInitialReconcile();
    expect(syncAiChatConfig).not.toHaveBeenCalled();
    expect(syncAntiRaidAgentConfig).not.toHaveBeenCalled();
    expect(loggerLog).not.toHaveBeenCalled();
    expect(loggerWarn).not.toHaveBeenCalled();
    expect(loggerError).not.toHaveBeenCalled();
    expect(configReloadRuntime.watcher).not.toBeNull();
  });

  test("文件改动在防抖后替换主线程快照并只分发给持有副本的 Worker", async () => {
    await startAndWaitForInitialReconcile();
    const before: number = reconcileRoundCount;
    await Bun.write(MOOD_CONFIG_PATH, moodDocument("平静"));

    await waitForReconcileRounds(before + 1);
    expect(syncAiChatConfig).toHaveBeenCalledTimes(1);
    const changes: HotDeploymentConfigChanges = syncAiChatConfig.mock.calls[0]![0];
    expect(changes.mood).toBe(true);
    expect(changes.stickers).toBe(false);
    expect(changes.aiAgent).toBe(false);
    expect(defaultMoodConfigCache.current?.moods[0]?.name).toBe("平静");
    expect(syncAntiRaidAgentConfig).not.toHaveBeenCalled();
    expect(loggerLog).toHaveBeenCalledWith("Reloaded deployment config.", { path: MOOD_CONFIG_PATH });
  });

  test("config/static/ 下的改动不在监听范围内，不武装防抖", async () => {
    await startAndWaitForInitialReconcile();
    const probe: string = join(STATIC_CONFIG_DIR, "reload-probe.json");
    await Bun.write(probe, "{}\n");
    try {
      expect(configReloadRuntime.debounceTimer).toBeNull();
      // 随后往被监听的 dynamic/ 写一份与现行快照等价的哨兵事件，走完一轮真实 inotify 对账屏障。
      const before: number = reconcileRoundCount;
      await Bun.write(MOOD_CONFIG_PATH, originalMoodText);
      await waitForReconcileRounds(before + 1);
    } finally {
      await rm(probe, { force: true });
    }
    expect(syncAiChatConfig).not.toHaveBeenCalled();
    expect(loggerLog).not.toHaveBeenCalled();
    expect(loggerError).not.toHaveBeenCalled();
  });

  test("连续写入合并到防抖窗口之后，只应用最后一份内容", async () => {
    await startAndWaitForInitialReconcile();
    const before: number = reconcileRoundCount;
    for (let index: number = 0; index < 5; index++) {
      await Bun.write(MOOD_CONFIG_PATH, moodDocument(`档位${index}`));
    }

    await waitForReconcileRounds(before + 1);
    expect(defaultMoodConfigCache.current?.moods[0]?.name).toBe("档位4");
    expect(configReloadRuntime.debounceTimer).toBeNull();
    expect(syncAiChatConfig).toHaveBeenCalledTimes(1);
  });

  test("非法内容被拒绝并记错误日志，修好之后照常生效", async () => {
    await startAndWaitForInitialReconcile();
    const beforeInvalid: number = reconcileRoundCount;
    await Bun.write(STICKERS_CONFIG_PATH, "{\"packs\": [\"bad name\"]}\n");

    await waitForReconcileRounds(beforeInvalid + 1);
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError.mock.calls[0]).toEqual([
      "Rejected a runtime deployment config change; keeping the last validated snapshot.",
      { reason: `${STICKERS_CONFIG_PATH}: $.packs[0] must be a valid Telegram sticker pack short name.` },
    ]);
    expect(syncAiChatConfig).not.toHaveBeenCalled();

    const beforeValid: number = reconcileRoundCount;
    await Bun.write(STICKERS_CONFIG_PATH, "{\"packs\": [\"NewPack_1\"]}\n");
    await waitForReconcileRounds(beforeValid + 1);
    expect(syncAiChatConfig).toHaveBeenCalledTimes(1);
    expect(syncAiChatConfig.mock.calls[0]![0].stickers).toBe(true);
  });

  test("删除 AI 前提文件立即关闭 AI 闲聊并同步降级变更给 Worker；恢复文件后先恢复 Worker 再发布可用", async () => {
    await startAndWaitForInitialReconcile();
    const beforeDelete: number = reconcileRoundCount;
    await Bun.file(MOOD_CONFIG_PATH).delete();

    await waitForReconcileRounds(beforeDelete + 1);
    expect(published(aiChatConfigReadinessCache)).toEqual({
      ok: false,
      failure: {
        file: "config/dynamic/mood.json",
        reason: `${MOOD_CONFIG_PATH}: $ must be a readable valid JSON document.`,
      },
    });
    expect(defaultMoodConfigCache.current).toBeNull();
    expect(syncAiChatConfig).toHaveBeenCalledTimes(1);
    expect(syncAiChatConfig.mock.calls[0]![0]).toMatchObject({ aiAgent: false, mood: true, stickers: false });
    expect(resumeAiChat).not.toHaveBeenCalled();
    expect(loggerLog).toHaveBeenCalledWith("Deployment config was removed.", { path: MOOD_CONFIG_PATH });
    expect(loggerWarn).toHaveBeenCalledWith(
      "AI chat became unavailable after a deployment config reload; the AI Worker stays idle.",
      {
        file: "config/dynamic/mood.json",
        reason: `${MOOD_CONFIG_PATH}: $ must be a readable valid JSON document.`,
      }
    );

    syncAiChatConfig.mockClear();
    let readyWhileResuming: boolean | undefined;
    resumeAiChat.mockImplementation((): void => {
      readyWhileResuming = published(aiChatConfigReadinessCache).ok;
    });
    const beforeRestore: number = reconcileRoundCount;
    await Bun.write(MOOD_CONFIG_PATH, moodDocument("回来了"));

    await waitForReconcileRounds(beforeRestore + 1);
    expect(published(aiChatConfigReadinessCache).ok).toBe(true);
    expect(resumeAiChat).toHaveBeenCalledTimes(1);
    expect(readyWhileResuming).toBe(false);
    expect(syncAiChatConfig).not.toHaveBeenCalled();
    expect(loggerLog).toHaveBeenCalledWith("AI chat became available after a deployment config reload.");
  });

  test("仍不可用且失败在同一文件时沿用已发布的结论，但仍向运行中 Worker 同步变更领域", async () => {
    await startAndWaitForInitialReconcile();
    const beforeDelete: number = reconcileRoundCount;
    await Bun.file(MOOD_CONFIG_PATH).delete();
    await waitForReconcileRounds(beforeDelete + 1);
    expect(published(aiChatConfigReadinessCache).ok).toBe(false);
    const unavailable: ConfigReadiness = published(aiChatConfigReadinessCache);
    syncAiChatConfig.mockClear();

    const beforeStickers: number = reconcileRoundCount;
    await Bun.write(STICKERS_CONFIG_PATH, "{\"packs\": [\"NewPack_1\"]}\n");
    await waitForReconcileRounds(beforeStickers + 1);
    expect(loggerLog.mock.calls.some((call: unknown[]): boolean =>
      call[0] === "Reloaded deployment config." &&
      (call[1] as { path?: string } | undefined)?.path === STICKERS_CONFIG_PATH
    )).toBe(true);

    expect(aiChatConfigReadinessCache.current).toBe(unavailable);
    expect(resumeAiChat).not.toHaveBeenCalled();
    expect(syncAiChatConfig).toHaveBeenCalledTimes(1);
    expect(syncAiChatConfig.mock.calls[0]![0]).toMatchObject({ aiAgent: false, mood: false, stickers: true });
  });

  test("同轮删除 mood.json 并更新 agent.json，以及降级期间再次更新 agent.json 都会同步至运行中的 Worker", async () => {
    await startAndWaitForInitialReconcile();
    const parsedAgent = JSON.parse(originalAgentText) as { agent: { text: { model: string } } };
    const updatedOnce: string = `${JSON.stringify({
      ...parsedAgent,
      agent: {
        ...parsedAgent.agent,
        text: { ...parsedAgent.agent.text, model: "degraded-model-1" },
      },
    })}\n`;
    const beforeFirst: number = reconcileRoundCount;
    await Bun.file(MOOD_CONFIG_PATH).delete();
    await Bun.write(AGENT_CONFIG_PATH, updatedOnce);

    await waitForReconcileRounds(beforeFirst + 1);
    expect(published(aiChatConfigReadinessCache).ok).toBe(false);
    expect(syncAiChatConfig.mock.calls[0]![0]).toMatchObject({ aiAgent: true, mood: true, stickers: false });
    expect(agentDeploymentConfigCache.current?.text.model).toBe("degraded-model-1");

    syncAiChatConfig.mockClear();
    const updatedTwice: string = `${JSON.stringify({
      ...parsedAgent,
      agent: {
        ...parsedAgent.agent,
        text: { ...parsedAgent.agent.text, model: "degraded-model-2" },
      },
    })}\n`;
    const beforeSecond: number = reconcileRoundCount;
    await Bun.write(AGENT_CONFIG_PATH, updatedTwice);
    await waitForReconcileRounds(beforeSecond + 1);
    expect(published(aiChatConfigReadinessCache).ok).toBe(false);
    expect(syncAiChatConfig.mock.calls[0]![0]).toMatchObject({ aiAgent: true, mood: false, stickers: false });
    expect(agentDeploymentConfigCache.current?.text.model).toBe("degraded-model-2");
  });

  test("恢复 Worker 失败时保持不可用并记错误日志，下一次事件重试", async () => {
    await startAndWaitForInitialReconcile();
    const beforeDelete: number = reconcileRoundCount;
    await Bun.file(MOOD_CONFIG_PATH).delete();
    await waitForReconcileRounds(beforeDelete + 1);
    expect(published(aiChatConfigReadinessCache).ok).toBe(false);

    resumeAiChat.mockImplementation((): void => {
      throw new Error("worker refused");
    });
    const beforeFirstRetry: number = reconcileRoundCount;
    await Bun.write(MOOD_CONFIG_PATH, moodDocument("第一次"));
    await waitForReconcileRounds(beforeFirstRetry + 1);
    expect(loggerError.mock.calls[0]![0]).toBe(
      "AI chat could not resume after a deployment config reload; it stays unavailable until the next config change:"
    );
    expect(published(aiChatConfigReadinessCache).ok).toBe(false);

    resumeAiChat.mockImplementation((): void => {});
    const beforeSecondRetry: number = reconcileRoundCount;
    await Bun.write(STICKERS_CONFIG_PATH, "{\"packs\": [\"NewPack_1\"]}\n");
    await waitForReconcileRounds(beforeSecondRetry + 1);
    expect(published(aiChatConfigReadinessCache).ok).toBe(true);
    expect(resumeAiChat).toHaveBeenCalledTimes(2);
  });

  test("删除与恢复广告示例都会切换广告检测可用性并重投 Anti-Raid", async () => {
    await startAndWaitForInitialReconcile();
    const beforeDelete: number = reconcileRoundCount;
    await Bun.file(AD_DETECT_CONFIG_PATH).delete();

    await waitForReconcileRounds(beforeDelete + 1);
    const adReadiness = published(adDetectConfigReadinessCache);
    expect(adReadiness).toMatchObject({ ok: false, failure: { file: "config/dynamic/ad_detect.json" } });
    if (!adReadiness.ok) {
      expect(loggerWarn).toHaveBeenCalledWith(
        "Ad detection became unavailable after a deployment config reload.",
        { file: adReadiness.failure.file, reason: adReadiness.failure.reason }
      );
    }
    expect(syncAntiRaidAgentConfig).toHaveBeenCalledTimes(1);
    expect(published(aiChatConfigReadinessCache).ok).toBe(true);

    const beforeRestore: number = reconcileRoundCount;
    await Bun.write(AD_DETECT_CONFIG_PATH, originalAdSampleText);
    await waitForReconcileRounds(beforeRestore + 1);
    expect(published(adDetectConfigReadinessCache).ok).toBe(true);
    expect(syncAntiRaidAgentConfig).toHaveBeenCalledTimes(2);
    expect(loggerLog).toHaveBeenCalledWith("Ad detection became available after a deployment config reload.");
  });

  test("cron.json 变化后对账定时任务；其它文件变化不碰调度", async () => {
    await startAndWaitForInitialReconcile();
    const beforeMood: number = reconcileRoundCount;
    await Bun.write(MOOD_CONFIG_PATH, moodDocument("平静"));
    await waitForReconcileRounds(beforeMood + 1);
    expect(syncAiChatConfig).toHaveBeenCalledTimes(1);
    expect(reconcileCronSchedule).not.toHaveBeenCalled();

    const beforeCron: number = reconcileRoundCount;
    await Bun.write(CRON_CONFIG_PATH, `${JSON.stringify([{
      name: "daily",
      chat_id: [-1001],
      cron: "0 9 * * *",
      actions: [{ type: "send_message", payload: { content: "hi" } }],
    }])}\n`);
    await waitForReconcileRounds(beforeCron + 1);
    expect(reconcileCronSchedule).toHaveBeenCalledTimes(1);
    expect(cronConfigCache.current?.[0]?.name).toBe("daily");
  });

  test("dynamic/ 出现非白名单条目时整轮拒绝且所有快照保持不变，条目移除后下一次事件正常应用", async () => {
    await startAndWaitForInitialReconcile();
    const unexpected: string = join(DYNAMIC_CONFIG_DIR, ".mood.json.swp");
    const beforeInvalid: number = reconcileRoundCount;
    await Bun.write(unexpected, "swap-content");
    await Bun.write(MOOD_CONFIG_PATH, moodDocument("暂缓生效"));
    try {
      await waitForReconcileRounds(beforeInvalid + 1);
      expect(loggerError.mock.calls[0]).toEqual([
        "Rejected a runtime deployment config change; keeping the last validated snapshot.",
        { reason: expect.stringContaining(`${unexpected}: $ must be absent`) },
      ]);
      expect(defaultMoodConfigCache.current).toBe(originalMood);
      expect(syncAiChatConfig).not.toHaveBeenCalled();
      expect(loggerLog).not.toHaveBeenCalled();
      expect(loggerWarn).not.toHaveBeenCalled();

      const beforeCleanup: number = reconcileRoundCount;
      await rm(unexpected, { force: true });
      await waitForReconcileRounds(beforeCleanup + 1);
      expect(defaultMoodConfigCache.current?.moods[0]?.name).toBe("暂缓生效");
      expect(syncAiChatConfig).toHaveBeenCalledTimes(1);
      expect(loggerLog).toHaveBeenCalledWith("Reloaded deployment config.", { path: MOOD_CONFIG_PATH });
    } finally {
      await rm(unexpected, { force: true });
    }
  });

  test("停止后不再接纳事件，watcher 与 timer 均已释放", async () => {
    await startAndWaitForInitialReconcile();
    const activeWatcher = configReloadRuntime.watcher!;
    const closeSpy = spyOn(activeWatcher, "close");
    try {
      quiesceConfigReload();
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(configReloadRuntime.accepting).toBeFalse();
      expect(configReloadRuntime.watcher).toBeNull();
      expect(configReloadRuntime.debounceTimer).toBeNull();

      await Bun.write(MOOD_CONFIG_PATH, moodDocument("停机后"));
      activeWatcher.emit("change", "change", "mood.json");
      await Promise.resolve();
      expect(configReloadRuntime.debounceTimer).toBeNull();
      expect(syncAiChatConfig).not.toHaveBeenCalled();
      expect(defaultMoodConfigCache.current).toBe(originalMood);
    } finally {
      closeSpy.mockRestore();
    }
  });
});

describe("config/dynamic/ 监听的失效与关闸", () => {
  test("watcher 运行中出错时记错误日志并关闭，本进程不再热重载", async () => {
    await startAndWaitForInitialReconcile();
    const watcher = configReloadRuntime.watcher;
    expect(watcher).not.toBeNull();
    const error: Error = new Error("inotify limit reached");

    watcher!.emit("error", error);

    expect(loggerError).toHaveBeenCalledWith(
      "Deployment config watcher failed; runtime config reload stays off until restart:",
      error
    );
    expect(configReloadRuntime.watcher).toBeNull();
  });

  test("动态配置目录不可监听时只记错误日志，不建立 watcher", async () => {
    const movedRoot: string = `${DYNAMIC_CONFIG_DIR}.moved`;
    await rename(DYNAMIC_CONFIG_DIR, movedRoot);
    try {
      startConfigReload();
      expect(configReloadRuntime.watcher).toBeNull();
      expect(loggerError.mock.calls[0]![0]).toBe(
        "Deployment config watcher could not start; runtime config reload stays off until restart:"
      );
    } finally {
      await rename(movedRoot, DYNAMIC_CONFIG_DIR);
    }
  });

  test("目录被整体替换后关闭旧 watcher 重新监听，新目录里的改动照常生效", async () => {
    await startAndWaitForInitialReconcile();
    const replacement: string = `${DYNAMIC_CONFIG_DIR}.new`;
    const retired: string = `${DYNAMIC_CONFIG_DIR}.old`;
    cpSync(DYNAMIC_CONFIG_DIR, replacement, { recursive: true });
    const reattachObserver = armReattachReconcileObserver();
    try {
      await rename(DYNAMIC_CONFIG_DIR, retired);
      await rename(replacement, DYNAMIC_CONFIG_DIR);
      try {
        await reattachObserver.waitForReattachAndReconcile();

        const beforeWrite: number = reconcileRoundCount;
        await Bun.write(MOOD_CONFIG_PATH, moodDocument("换目录后"));

        await waitForReconcileRounds(beforeWrite + 1);
        expect(defaultMoodConfigCache.current?.moods[0]?.name).toBe("换目录后");
        expect(loggerError).not.toHaveBeenCalled();
      } finally {
        await rm(retired, { recursive: true, force: true });
      }
    } finally {
      reattachObserver.dispose();
    }
  });

  test("目录暂缺时退避重试且只记一次错误，恢复后重新监听并对账", async () => {
    await startAndWaitForInitialReconcile();
    const movedRoot: string = `${DYNAMIC_CONFIG_DIR}.away`;
    const unavailable: string =
      "Deployment config directory is unavailable after it was replaced; retrying the watcher with backoff:";
    const reattachObserver = armReattachReconcileObserver();
    try {
      await rename(DYNAMIC_CONFIG_DIR, movedRoot);
      try {
        expect(await waitUntil((): boolean => configReloadRuntime.rewatchAttempts === TEST_REWATCH_RETRY_DELAYS_MS.length - 1)).toBe(true);
        const timerAtCap: ReturnType<typeof setTimeout> | null = configReloadRuntime.rewatchTimer;
        expect(await waitUntil(
          (): boolean => configReloadRuntime.rewatchTimer !== null && configReloadRuntime.rewatchTimer !== timerAtCap
        )).toBe(true);
        expect(configReloadRuntime.watcher).toBeNull();
      } finally {
        await rename(movedRoot, DYNAMIC_CONFIG_DIR);
      }
      await reattachObserver.waitForReattachAndReconcile();
      expect(configReloadRuntime.watcher).not.toBeNull();
      expect(configReloadRuntime.rewatchAttempts).toBe(0);
      expect(loggerError.mock.calls.filter((args: unknown[]): boolean => args[0] === unavailable)).toHaveLength(1);

      const beforeWrite: number = reconcileRoundCount;
      await Bun.write(MOOD_CONFIG_PATH, moodDocument("恢复后"));
      await waitForReconcileRounds(beforeWrite + 1);
      expect(defaultMoodConfigCache.current?.moods[0]?.name).toBe("恢复后");
    } finally {
      reattachObserver.dispose();
    }
  });

  test("关闸撤销待执行的重建监听", async () => {
    await startAndWaitForInitialReconcile();
    const movedRoot: string = `${DYNAMIC_CONFIG_DIR}.away`;
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout");
    try {
      await rename(DYNAMIC_CONFIG_DIR, movedRoot);
      try {
        expect(await waitUntil((): boolean => configReloadRuntime.rewatchTimer !== null)).toBe(true);
        const scheduledRewatch: ReturnType<typeof setTimeout> = configReloadRuntime.rewatchTimer!;
        quiesceConfigReload();
        expect(clearTimeoutSpy).toHaveBeenCalledWith(scheduledRewatch);
        expect(configReloadRuntime.rewatchTimer).toBeNull();
        expect(configReloadRuntime.rewatchAttempts).toBe(0);
        expect(configReloadRuntime.accepting).toBeFalse();
      } finally {
        await rename(movedRoot, DYNAMIC_CONFIG_DIR);
      }
    } finally {
      clearTimeoutSpy.mockRestore();
    }
    expect(configReloadRuntime.watcher).toBeNull();
    expect(configReloadRuntime.rewatchTimer).toBeNull();
  });

  test("关闸清掉等待中的防抖 timer，之后的文件改动不再分发", async () => {
    await startAndWaitForInitialReconcile();
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout");
    try {
      await Bun.write(MOOD_CONFIG_PATH, moodDocument("关闸前"));
      expect(await waitUntil((): boolean => configReloadRuntime.debounceTimer !== null)).toBe(true);
      const scheduledDebounce: ReturnType<typeof setTimeout> = configReloadRuntime.debounceTimer!;

      quiesceConfigReload();

      expect(clearTimeoutSpy).toHaveBeenCalledWith(scheduledDebounce);
      expect(configReloadRuntime.debounceTimer).toBeNull();
      expect(configReloadRuntime.watcher).toBeNull();
      expect(configReloadRuntime.accepting).toBeFalse();
      expect(syncAiChatConfig).not.toHaveBeenCalled();
    } finally {
      clearTimeoutSpy.mockRestore();
    }
  });
});
