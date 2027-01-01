import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  flushBuffer,
  loggerFileState,
  loggerReopenState,
  resetLogCache,
} from "../../../packages/cache/workers/diskIO/logs";
import { logRelaySink } from "../../../packages/cache/perThread/logger";
import { adoptLogLevel, getLogLevel } from "../../../packages/config/logLevel";
import { LOG_REOPEN_RETRY_MS } from "../../../packages/consts/diskIO/appendOnly";
import { LOG_LEVELS } from "../../../packages/consts/logger";
import { LOGS_DIR, TMP_FILE_SUFFIX } from "../../../packages/consts/paths";
import { logger } from "../../../packages/infra/logger";
import { formatLogTimestamp, getDateKey, getDayStartTimestamp } from "../../../packages/libs/time";
import { queueDiskIOWorkerMessage } from "../../../packages/workers/diskIOWorker";
import {
  adoptLogFiles,
  flushLogBuffer,
  handleLogMessage,
  inspectLogFiles,
  maintainLogFiles,
  maintainLogRetention,
} from "../../../packages/workers/diskIO/logFiles";
import { serializeDayFileEntry } from "../../../packages/workers/diskIO/appendOnlyDayFile";
import type { LogEnvelope, LogLevel, LogMessage } from "../../../packages/types/diskIO/messages";
import type { DiskIOReply } from "../../../packages/types/diskIO/replies";

/**
 * 单领域恢复的测试编排：按生产 handleDiskIOStartupLoad 的顺序跑
 * inspect -> adopt -> maintenance（见 workers/diskIO/startup.ts），收成一个调用。
 */
async function initLogFiles(): Promise<void> {
  const inspection = await inspectLogFiles();
  adoptLogFiles(inspection);
  await maintainLogFiles(inspection);
}

beforeEach(() => {
  rmSync(LOGS_DIR, { recursive: true, force: true });
  mkdirSync(LOGS_DIR, { recursive: true });
  resetLogCache();
});

afterEach(() => {
  resetLogCache();
  rmSync(LOGS_DIR, { recursive: true, force: true });
});

describe("diskIO/logFiles 启动恢复", () => {
  test("成功初始化会接管当天文件并清理旧日志和孤儿临时文件", async () => {
    const today: string = getDateKey();
    const stalePath: string = join(LOGS_DIR, "2000-01-01.json");
    const tempPath: string = join(LOGS_DIR, `orphan${TMP_FILE_SUFFIX}`);
    await Bun.write(stalePath, "{}");
    await Bun.write(tempPath, "partial");

    await initLogFiles();

    expect(loggerFileState.current?.day).toBe(today);
    expect(await Bun.file(stalePath).exists()).toBeFalse();
    expect(await Bun.file(tempPath).exists()).toBeFalse();
  });

  test("inspect 不规范化或清理，adopt 与 maintenance 分阶段生效", async () => {
    const today: string = getDateKey();
    const todayPath: string = join(LOGS_DIR, `${today}.json`);
    const stalePath: string = join(LOGS_DIR, "2000-01-01.json");
    const tempPath: string = join(LOGS_DIR, `orphan${TMP_FILE_SUFFIX}`);
    const original: string = '{"entry":{"level":"error","message":"boom"}}';
    await Bun.write(todayPath, original);
    await Bun.write(stalePath, "{}");
    await Bun.write(tempPath, "partial");

    const inspection = await inspectLogFiles();
    expect(await Bun.file(todayPath).text()).toBe(original);
    expect(await Bun.file(stalePath).exists()).toBeTrue();
    expect(await Bun.file(tempPath).exists()).toBeTrue();

    adoptLogFiles(inspection);
    expect((await Bun.file(todayPath).text()).endsWith("\n}")).toBeTrue();
    expect(await Bun.file(stalePath).exists()).toBeTrue();
    expect(await Bun.file(tempPath).exists()).toBeTrue();

    await maintainLogFiles(inspection);
    expect(await Bun.file(stalePath).exists()).toBeFalse();
    expect(await Bun.file(tempPath).exists()).toBeFalse();
  });

  test("当前日志文件结构不兼容时阻止接管并保留原文件及旧日日志", async () => {
    const today: string = getDateKey();
    const todayPath: string = join(LOGS_DIR, `${today}.json`);
    const stalePath: string = join(LOGS_DIR, "2000-01-01.json");
    const original: string = "[{\"bad\":\"shape\"}]";
    await Bun.write(todayPath, original);
    await Bun.write(stalePath, "{}");

    await expect(initLogFiles()).rejects.toThrow("must contain a top-level JSON object");
    expect(await Bun.file(todayPath).text()).toBe(original);
    expect(await Bun.file(stalePath).exists()).toBeTrue();
    expect(loggerFileState.current).toBeNull();
  });

  test("当前日志记录 schema 不兼容时阻止接管且不规范化原文件", async () => {
    const today: string = getDateKey();
    const todayPath: string = join(LOGS_DIR, `${today}.json`);
    const stalePath: string = join(LOGS_DIR, "2000-01-01.json");
    const original: string = '{"entry":{"level":"error","message":42}}';
    await Bun.write(todayPath, original);
    await Bun.write(stalePath, "{}");

    await expect(initLogFiles()).rejects.toThrow("entry[0] must be a log record");
    expect(await Bun.file(todayPath).text()).toBe(original);
    expect(await Bun.file(stalePath).exists()).toBeTrue();
    expect(loggerFileState.current).toBeNull();
  });

  test("非法日志条目的敏感键不进入异常", async () => {
    const today: string = getDateKey();
    const secret: string = "private-token-marker";
    await Bun.write(join(LOGS_DIR, `${today}.json`), JSON.stringify({ [secret]: { level: "error", message: 42 } }));
    const error: unknown = await inspectLogFiles().catch((caught: unknown): unknown => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("entry[0]");
    expect((error as Error).message).not.toContain(secret);
  });

  test("日志先进入内存批次，显式 flush 落盘并保留结构化参数", async () => {
    await initLogFiles();
    const timestamp: number = Date.UTC(2026, 6, 23, 12, 34, 56, 789);
    const day: string = getDateKey(timestamp);

    handleLogMessage({ type: "log", id: crypto.randomUUID(), timestamp, level: "error", args: ["request failed", { code: 503 }, "retrying"] });
    expect(flushBuffer.entries).toHaveLength(1);

    expect(await flushLogBuffer()).toBeTrue();
    expect(flushBuffer.entries).toHaveLength(0);
    const parsed = JSON.parse(await Bun.file(join(LOGS_DIR, `${day}.json`)).text()) as Record<string, {
      level: string;
      message: string;
      args?: unknown[];
    }>;
    const records = Object.values(parsed);
    expect(records).toHaveLength(1);
    expect(records[0]).toEqual({
      level: "error",
      message: "request failed retrying",
      args: [{ code: 503 }],
    });
  });

  test("整批重投时同一条日志沿用主线程生成的 id，已写入的条目解析后仍只有一条", async () => {
    await initLogFiles();
    const timestamp: number = Date.UTC(2026, 6, 23, 23, 59, 59, 999);
    const day: string = getDateKey(timestamp);
    const envelope: LogEnvelope = { type: "log", id: crypto.randomUUID(), timestamp, level: "error", args: ["crossing midnight"] };

    handleLogMessage(envelope);
    expect(await flushLogBuffer()).toBeTrue();
    handleLogMessage(envelope);
    expect(await flushLogBuffer()).toBeTrue();

    const parsed = JSON.parse(await Bun.file(join(LOGS_DIR, `${day}.json`)).text()) as Record<string, object>;
    expect(Object.keys(parsed)).toHaveLength(1);
    expect(Object.keys(parsed)[0]!.endsWith(`_${envelope.id}`)).toBeTrue();
  });

  test("参数全是字符串时记录里不写 args 键", async () => {
    await initLogFiles();
    const timestamp: number = Date.UTC(2026, 6, 23, 12, 34, 56, 789);
    const day: string = getDateKey(timestamp);

    handleLogMessage({ type: "log", id: crypto.randomUUID(), timestamp, level: "info", args: ["bot", "started"] });
    expect(await flushLogBuffer()).toBeTrue();
    const parsed = JSON.parse(await Bun.file(join(LOGS_DIR, `${day}.json`)).text()) as Record<string, object>;
    const records = Object.values(parsed);
    expect(records).toHaveLength(1);
    expect(Object.keys(records[0]!)).toEqual(["level", "message"]);
    expect(records[0]).toEqual({ level: "info", message: "bot started" });
  });

  test("每日维护先提交日志缓冲，再清理新出现的临时与过期文件", async () => {
    await initLogFiles();
    const stalePath: string = join(LOGS_DIR, "2000-01-01.json");
    const tempPath: string = join(LOGS_DIR, `after-start${TMP_FILE_SUFFIX}`);
    await Bun.write(stalePath, "{}");
    await Bun.write(tempPath, "partial");
    const timestamp: number = Date.now();
    handleLogMessage({ type: "log", id: crypto.randomUUID(), timestamp, level: "error", args: ["daily maintenance"] });

    await maintainLogRetention();

    expect(flushBuffer.entries).toHaveLength(0);
    expect(await Bun.file(join(LOGS_DIR, `${getDateKey(timestamp)}.json`)).exists()).toBeTrue();
    expect(await Bun.file(stalePath).exists()).toBeFalse();
    expect(await Bun.file(tempPath).exists()).toBeFalse();
  });

  test("临时与过期文件删不掉时静默跳过，其余照删、维护不抛", async () => {
    await initLogFiles();
    const stuckTempPath: string = join(LOGS_DIR, `stuck${TMP_FILE_SUFFIX}`);
    const stuckStalePath: string = join(LOGS_DIR, "2000-01-02.json");
    const tempPath: string = join(LOGS_DIR, `other${TMP_FILE_SUFFIX}`);
    const stalePath: string = join(LOGS_DIR, "2000-01-01.json");
    // 目录形态的同名条目 unlink 必然 EISDIR，模拟权限等删除失败。
    mkdirSync(stuckTempPath);
    mkdirSync(stuckStalePath);
    await Bun.write(tempPath, "partial");
    await Bun.write(stalePath, "{}");

    await maintainLogRetention();

    expect(existsSync(stuckTempPath)).toBeTrue();
    expect(existsSync(stuckStalePath)).toBeTrue();
    expect(await Bun.file(tempPath).exists()).toBeFalse();
    expect(await Bun.file(stalePath).exists()).toBeFalse();
  });

  test("批次写入遇到不兼容文件时失败并重置游标，原文件保持不变", async () => {
    const today: string = getDateKey();
    const todayPath: string = join(LOGS_DIR, `${today}.json`);
    const original: string = "[]";
    await Bun.write(todayPath, original);
    flushBuffer.entries.push({
      day: today,
      text: serializeDayFileEntry("entry", { level: "error", message: "boom" }),
    });

    expect(await flushLogBuffer()).toBeFalse();
    expect(flushBuffer.entries).toHaveLength(0);
    expect(loggerFileState.current).toBeNull();
    expect(await Bun.file(todayPath).text()).toBe(original);
  });

  test("追加失败后按退避间隔才重开日文件，而不是每次 flush 都整文件重读", async () => {
    const today: string = getDateKey();
    const todayPath: string = join(LOGS_DIR, `${today}.json`);
    await Bun.write(todayPath, "[]");
    flushBuffer.entries.push({ day: today, text: serializeDayFileEntry("a", { level: "error", message: "boom" }) });
    expect(await flushLogBuffer()).toBeFalse();
    expect(loggerReopenState.retryAt).toBeGreaterThan(0);

    // 文件此刻已经修好，但仍在退避窗口内：这一批照样丢弃，不去重开。
    await Bun.write(todayPath, "{}");
    flushBuffer.entries.push({ day: today, text: serializeDayFileEntry("b", { level: "error", message: "again" }) });
    expect(await flushLogBuffer()).toBeFalse();
    expect(await Bun.file(todayPath).text()).toBe("{}");

    // 退避到期后才重试；接管成功即清掉退避标记。
    loggerReopenState.retryAt = performance.now() - 1;
    flushBuffer.entries.push({ day: today, text: serializeDayFileEntry("c", { level: "error", message: "recovered" }) });
    expect(await flushLogBuffer()).toBeTrue();
    expect(loggerReopenState.retryAt).toBe(0);
    expect(Object.keys(JSON.parse(await Bun.file(todayPath).text()) as Record<string, unknown>)).toEqual(["c"]);
  });

  test("退避时钟回拨超过退避窗口时视为窗口已结束，下一批立即重开日文件", async () => {
    const today: string = getDateKey();
    const todayPath: string = join(LOGS_DIR, `${today}.json`);
    await Bun.write(todayPath, "[]");
    flushBuffer.entries.push({ day: today, text: serializeDayFileEntry("a", { level: "error", message: "boom" }) });
    expect(await flushLogBuffer()).toBeFalse();
    const retryAt: number = loggerReopenState.retryAt;
    await Bun.write(todayPath, "{}");

    const clock = spyOn(performance, "now").mockReturnValue(retryAt - LOG_REOPEN_RETRY_MS - 1);
    try {
      flushBuffer.entries.push({ day: today, text: serializeDayFileEntry("b", { level: "error", message: "recovered" }) });
      expect(await flushLogBuffer()).toBeTrue();
    } finally {
      clock.mockRestore();
    }
    expect(loggerReopenState.retryAt).toBe(0);
    expect(Object.keys(JSON.parse(await Bun.file(todayPath).text()) as Record<string, unknown>)).toEqual(["b"]);
  });

  test("日志恢复校验接受全部四种 LOG_LEVELS，并拒绝未知 level 枚举", async () => {
    const today: string = getDateKey();
    const todayPath: string = join(LOGS_DIR, `${today}.json`);
    const validEntries: Record<string, { level: LogLevel; message: string }> = Object.fromEntries(
      LOG_LEVELS.map((level: LogLevel, index: number): [string, { level: LogLevel; message: string }] => [
        `entry_${index}`,
        { level, message: `ok-${level}` },
      ])
    );
    await Bun.write(todayPath, JSON.stringify(validEntries));

    await initLogFiles();
    expect(loggerFileState.current?.day).toBe(today);
    expect(Object.keys(JSON.parse(await Bun.file(todayPath).text()) as Record<string, unknown>)).toEqual(
      Object.keys(validEntries)
    );

    resetLogCache();
    await Bun.write(todayPath, JSON.stringify({ invalid_entry: { level: "debug", message: "bad-level" } }));
    await expect(inspectLogFiles()).rejects.toThrow("entry[0] must be a log record");
  });

  test("端到端按四个 log_level 阈值过滤后经 logRelaySink 与 Disk I/O 落盘写入对应级别记录", async () => {
    const previousLogLevel: LogLevel = getLogLevel();
    const previousRelaySink: typeof logRelaySink.current = logRelaySink.current;
    const workerGlobal = globalThis as typeof globalThis & { postMessage?: (message: unknown) => void };
    const originalPostMessage: ((message: unknown) => void) | undefined = workerGlobal.postMessage;
    const replies: DiskIOReply[] = [];
    const consoleSpies = {
      info: spyOn(console, "info").mockImplementation((): void => {}),
      warn: spyOn(console, "warn").mockImplementation((): void => {}),
      error: spyOn(console, "error").mockImplementation((): void => {}),
    };
    workerGlobal.postMessage = (message: unknown): void => {
      replies.push(message as DiskIOReply);
    };

    try {
      for (const [thresholdIndex, threshold] of LOG_LEVELS.entries()) {
        resetLogCache();
        rmSync(LOGS_DIR, { recursive: true, force: true });
        mkdirSync(LOGS_DIR, { recursive: true });
        await initLogFiles();

        const capturedLogs: LogEnvelope[] = [];
        logRelaySink.current = (message: LogMessage): boolean => {
          capturedLogs.push({ type: "log", id: crypto.randomUUID(), ...message });
          return true;
        };

        adoptLogLevel(threshold);
        for (const level of LOG_LEVELS) {
          logger[level](`e2e-${threshold}-${level}`);
        }

        const expectedLevels: readonly LogLevel[] = LOG_LEVELS.slice(thresholdIndex);
        expect(capturedLogs).toHaveLength(expectedLevels.length);
        const batchId: number = thresholdIndex + 1;
        await queueDiskIOWorkerMessage({
          type: "diagnosticBatch",
          batchId,
          messages: capturedLogs,
        });
        expect(replies.at(-1)).toEqual({ type: "diagnosticBatchAccepted", batchId });

        const day: string = getDateKey(capturedLogs[0]!.timestamp);
        const parsed = JSON.parse(await Bun.file(join(LOGS_DIR, `${day}.json`)).text()) as Record<
          string,
          { readonly level: LogLevel; readonly message: string }
        >;
        const onDisk: [LogLevel, string][] = Object.values(parsed).map(
          (record: { readonly level: LogLevel; readonly message: string }): [LogLevel, string] => [
            record.level,
            record.message,
          ]
        );
        expect(onDisk).toEqual(
          expectedLevels.map((level: LogLevel): [LogLevel, string] => [level, `e2e-${threshold}-${level}`])
        );
      }
    } finally {
      adoptLogLevel(previousLogLevel);
      logRelaySink.current = previousRelaySink;
      if (originalPostMessage === undefined) {
        Reflect.deleteProperty(globalThis, "postMessage");
      } else {
        workerGlobal.postMessage = originalPostMessage;
      }
      consoleSpies.info.mockRestore();
      consoleSpies.warn.mockRestore();
      consoleSpies.error.mockRestore();
    }
  });

  test("maintainLogRetention 在日志刷盘失败时抛错且不清理旧日志，刷盘成功后清理旧日志与孤儿临时文件", async () => {
    const today: string = getDateKey();
    const todayPath: string = join(LOGS_DIR, `${today}.json`);
    const stalePath: string = join(LOGS_DIR, "2000-01-01.json");
    const tempPath: string = join(LOGS_DIR, `orphan${TMP_FILE_SUFFIX}`);
    await Bun.write(todayPath, "[]");
    await Bun.write(stalePath, "{}");
    await Bun.write(tempPath, "partial");

    flushBuffer.entries.push({
      day: today,
      text: serializeDayFileEntry("retention-fail", { level: "error", message: "blocked" }),
    });
    await expect(maintainLogRetention()).rejects.toThrow(
      "Failed to flush logs before daily retention maintenance."
    );
    expect(existsSync(stalePath)).toBeTrue();
    expect(existsSync(tempPath)).toBeTrue();

    // 修复当日文件并清除退避后，每日维护先落盘再清理孤儿临时文件与过期日志。
    await Bun.write(todayPath, "{}");
    loggerReopenState.retryAt = 0;
    flushBuffer.entries.push({
      day: today,
      text: serializeDayFileEntry("retention-ok", { level: "info", message: "flushed" }),
    });
    await maintainLogRetention();
    expect(existsSync(stalePath)).toBeFalse();
    expect(existsSync(tempPath)).toBeFalse();
    expect(Object.keys(JSON.parse(await Bun.file(todayPath).text()) as Record<string, unknown>)).toEqual([
      "retention-ok",
    ]);
  });

  test("flushLogBuffer 跨午夜按日拆批落盘，handleLogMessage 保留多个字符串与多个非字符串结构化参数", async () => {
    const dayStart: number = getDayStartTimestamp(Date.now());
    const beforeMidnight: number = dayStart - 1_000;
    const afterMidnight: number = dayStart + 1_000;
    const previousDay: string = getDateKey(beforeMidnight);
    const currentDay: string = getDateKey(afterMidnight);
    expect(previousDay).not.toBe(currentDay);

    handleLogMessage({
      type: "log",
      id: "before-midnight",
      level: "warn",
      timestamp: beforeMidnight,
      args: ["first", "second", { chatId: -1001 }, { retry: 2 }, 7],
    });
    handleLogMessage({
      type: "log",
      id: "after-midnight",
      level: "info",
      timestamp: afterMidnight,
      args: ["next-day-entry"],
    });

    expect(await flushLogBuffer()).toBeTrue();

    const prevRecords = Object.values(
      JSON.parse(await Bun.file(join(LOGS_DIR, `${previousDay}.json`)).text()) as Record<string, unknown>
    );
    expect(prevRecords).toEqual([{
      level: "warn",
      message: "first second",
      args: [{ chatId: -1001 }, { retry: 2 }, 7],
    }]);

    const nextRecords = Object.values(
      JSON.parse(await Bun.file(join(LOGS_DIR, `${currentDay}.json`)).text()) as Record<string, unknown>
    );
    expect(nextRecords).toEqual([{
      level: "info",
      message: "next-day-entry",
    }]);
  });

  test("无 structuredArgs 快路径与 serializeDayFileEntry 逐字节一致（换行、引号、控制字符、代理对、非 ASCII）", async () => {
    await initLogFiles();
    const timestamp: number = Date.UTC(2026, 6, 23, 12, 34, 56, 789);
    const logTimestamp: string = formatLogTimestamp(timestamp);
    const cases: readonly { readonly id: string; readonly level: LogLevel; readonly args: readonly string[] }[] = [
      { id: "empty", level: "info", args: [] },
      { id: "quotes-and-slash", level: "operation", args: ['say "hi" \\ / \'ok\''] },
      { id: "newlines", level: "warn", args: ["line1\nline2\r\nline3\rline4"] },
      {
        id: "controls",
        level: "error",
        args: ["\u0000\u0001\u0008\u0009\u000b\u000c\u001f\u007f"],
      },
      {
        id: "surrogates-and-unicode",
        level: "info",
        args: ["中文日本語🚀𠮷", "lone:\ud800:\udfff", "sep:\u2028:\u2029"],
      },
      {
        id: 'key-"special"\\id\n1',
        level: "warn",
        args: ["multi", "part", "message"],
      },
    ];

    for (const item of cases) {
      flushBuffer.entries = [];
      handleLogMessage({
        type: "log",
        id: item.id,
        level: item.level,
        timestamp,
        args: [...item.args],
      });
      const actual: string = flushBuffer.entries[0]!.text;
      const expected: string = serializeDayFileEntry(`${logTimestamp}_${item.id}`, {
        level: item.level,
        message: item.args.join(" "),
        args: undefined,
      });
      const encoder: TextEncoder = new TextEncoder();
      expect(actual).toBe(expected);
      expect(encoder.encode(actual)).toEqual(encoder.encode(expected));
    }

    // 同时核对整批真正写入日文件后的磁盘字节完全可解析且还原每条消息。
    flushBuffer.entries = [];
    for (const item of cases) {
      handleLogMessage({
        type: "log",
        id: item.id,
        level: item.level,
        timestamp,
        args: [...item.args],
      });
    }
    expect(await flushLogBuffer()).toBeTrue();
    const day: string = getDateKey(timestamp);
    const onDisk: Record<string, { level: LogLevel; message: string; args?: unknown[] }> = JSON.parse(
      await Bun.file(join(LOGS_DIR, `${day}.json`)).text()
    ) as Record<string, { level: LogLevel; message: string; args?: unknown[] }>;
    expect(Object.keys(onDisk)).toHaveLength(cases.length);
    for (const item of cases) {
      const record = onDisk[`${logTimestamp}_${item.id}`];
      expect(record).toEqual({
        level: item.level,
        message: item.args.join(" "),
      });
      expect("args" in record!).toBeFalse();
    }
  });
});
