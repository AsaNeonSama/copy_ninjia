import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { JOIN_LOG_REOPEN_RETRY_MS } from "../../../packages/consts/diskIO/joinLog";
import { DAY_MS } from "../../../packages/consts/time";
import { writeFileEntries } from "../../../packages/workers/diskIO/joinLogWrites";
import {
  currentFile,
  datedFile,
  flushJoinLogBuffer,
  getDateKey,
  handleJoinLogMessage,
  joinLogBuffer,
  joinLogRetryAt,
  joinMessage,
  readJoinLog,
  todayAt,
  todayMidnight,
} from "./joinLogFixture";

describe("diskIO/joinLogFiles 超前日期内存缓冲合并", (): void => {
  test("本机时钟落后跨午夜时，readJoinLog 合并内存 aheadEntries 并保持过滤、去重、排序与失败传播", async (): Promise<void> => {
    const nextMidnight: number = todayMidnight() + DAY_MS;
    const beforeMidnight: number = nextMidnight - 60_000;
    const afterMidnightEarly: number = nextMidnight + 10_000;
    const afterMidnightLate: number = nextMidnight + 30_000;
    const outsideWindowAfter: number = nextMidnight + 90_000;
    const readSince: number = nextMidnight - 120_000;
    const readNow: number = nextMidnight + 60_000;

    // 同一用户跨午夜重复入群：盘上今日记录 + 内存超前日期记录；另加其他群与窗口外记录。
    await handleJoinLogMessage(joinMessage(-1001, 42, beforeMidnight));
    await handleJoinLogMessage(joinMessage(-1001, 43, beforeMidnight + 5_000));
    await handleJoinLogMessage(joinMessage(-1001, 44, afterMidnightEarly));
    await handleJoinLogMessage(joinMessage(-1001, 42, afterMidnightLate));
    await handleJoinLogMessage(joinMessage(-1001, 45, outsideWindowAfter));
    await handleJoinLogMessage(joinMessage(-2002, 99, afterMidnightEarly));

    const records = await readJoinLog({
      type: "readJoinLog",
      requestId: 77,
      chatId: -1001,
      since: readSince,
      now: readNow,
    });
    expect(records).toEqual([
      { userId: 43, joinedAt: beforeMidnight + 5_000 },
      { userId: 44, joinedAt: afterMidnightEarly },
      { userId: 42, joinedAt: afterMidnightLate },
    ]);
    // aheadEntries 仍留在缓冲内，不提前创建未来日文件。
    expect(await Bun.file(datedFile(-1001, getDateKey(afterMidnightEarly))).exists()).toBeFalse();
    expect(joinLogBuffer.entries.length).toBe(4);

    // 若窗口覆盖的今日文件落盘失败，即使存在内存 aheadEntries 也必须向上抛错，不得静默忽略。
    const brokenPath: string = currentFile(-3003);
    mkdirSync(brokenPath, { recursive: true });
    const consoleError = spyOn(console, "error").mockImplementation((): void => {});
    try {
      await handleJoinLogMessage(joinMessage(-3003, 51, beforeMidnight));
      await handleJoinLogMessage(joinMessage(-3003, 52, afterMidnightEarly));
      await expect(readJoinLog({
        type: "readJoinLog",
        requestId: 78,
        chatId: -3003,
        since: readSince,
        now: readNow,
      })).rejects.toThrow(`Failed to flush pending join logs for chat -3003 on ${getDateKey()} before reading.`);
    } finally {
      consoleError.mockRestore();
      rmSync(brokenPath, { recursive: true, force: true });
    }
  });

  test("进程内退避使用单调时钟 performance.now()：不受墙钟回拨干扰，到期才常规重试，停机/显式刷盘强制跳过退避", async (): Promise<void> => {
    const wallNow: number = todayAt();
    const day: string = getDateKey();
    const key: string = `-1001:${day}`;
    const path: string = currentFile(-1001);
    mkdirSync(path, { recursive: true });
    const error = spyOn(console, "error").mockImplementation((): void => {});
    const monotonic = spyOn(performance, "now").mockReturnValue(1_000);
    const wallClock = spyOn(Date, "now").mockReturnValue(wallNow);
    try {
      const entry = { sequence: 1, chatId: -1001, day, record: { userId: 42, joinedAt: wallNow } };
      expect(await writeFileEntries({ chatId: -1001, day, entries: [entry] })).toBeFalse();
      expect(joinLogRetryAt.get(key)).toBe(1_000 + JOIN_LOG_REOPEN_RETRY_MS);

      // 故障恢复后，墙钟向后大幅回拨不应提前破坏单调时钟退避窗口。
      rmSync(path, { recursive: true, force: true });
      wallClock.mockReturnValue(wallNow - 10 * 60_000);
      monotonic.mockReturnValue(1_000 + JOIN_LOG_REOPEN_RETRY_MS - 1);
      expect(await writeFileEntries({ chatId: -1001, day, entries: [entry] })).toBeFalse();
      expect(await Bun.file(path).exists()).toBeFalse();

      // 单调时钟越过退避截止后常规重试立即成功并清除退避记录。
      monotonic.mockReturnValue(1_000 + JOIN_LOG_REOPEN_RETRY_MS);
      expect(await writeFileEntries({ chatId: -1001, day, entries: [entry] })).toBeTrue();
      expect(joinLogRetryAt.get(key)).toBeUndefined();
      expect(JSON.parse(await Bun.file(path).text())).toEqual({
        [`${wallNow}:42`]: { userId: 42, joinedAt: wallNow },
      });

      // 处于活跃退避窗口内时，常规 flushJoinLogBuffer(false) 保持退避；显式/停机 flushJoinLogBuffer() 强制跳过退避落盘。
      const secondPath: string = currentFile(-2002);
      const secondKey: string = `-2002:${day}`;
      mkdirSync(secondPath, { recursive: true });
      wallClock.mockReturnValue(wallNow);
      monotonic.mockReturnValue(5_000);
      await handleJoinLogMessage(joinMessage(-2002, 99, wallNow));
      expect(await flushJoinLogBuffer(false)).toBeFalse();
      expect(joinLogRetryAt.get(secondKey)).toBe(5_000 + JOIN_LOG_REOPEN_RETRY_MS);

      rmSync(secondPath, { recursive: true, force: true });
      monotonic.mockReturnValue(5_500);
      expect(await flushJoinLogBuffer(false)).toBeFalse();
      expect(await Bun.file(secondPath).exists()).toBeFalse();

      expect(await flushJoinLogBuffer()).toBeTrue();
      expect(joinLogRetryAt.get(secondKey)).toBeUndefined();
      expect(joinLogBuffer.entries).toHaveLength(0);
      expect(JSON.parse(await Bun.file(secondPath).text())).toEqual({
        [`${wallNow}:99`]: { userId: 99, joinedAt: wallNow },
      });
    } finally {
      wallClock.mockRestore();
      monotonic.mockRestore();
      error.mockRestore();
    }
  });
});
