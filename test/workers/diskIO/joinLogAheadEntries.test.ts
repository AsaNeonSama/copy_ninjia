import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { DAY_MS } from "../../../packages/consts/time";
import {
  currentFile,
  datedFile,
  getDateKey,
  handleJoinLogMessage,
  joinLogBuffer,
  joinMessage,
  readJoinLog,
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
});
