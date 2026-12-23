import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TEST_DATA_ROOT } from "../../preloadEnv";

/**
 * 启动检查拒绝单群单日独立用户数越过硬上限的入群日志文件。这里只把上限
 * （JOIN_LOG_MAX_USERS_PER_CHAT_DAY）调小，其余常量与路径之外的实现全部是生产代码。
 */

const testRoot: string = mkdtempSync(join(TEST_DATA_ROOT, "join-log-capacity-test-"));
const joinLogDir: string = join(testRoot, "joinlog");
const realPaths = await import("../../../packages/consts/paths");
mock.module("../../../packages/consts/paths", () => ({ ...realPaths, JOIN_LOG_MEMORY_DIR: joinLogDir }));
const realJoinLogConsts = await import("../../../packages/consts/diskIO/joinLog");
mock.module("../../../packages/consts/diskIO/joinLog", () => ({
  ...realJoinLogConsts,
  JOIN_LOG_MAX_USERS_PER_CHAT_DAY: 2,
}));

const { inspectJoinLogFiles } = await import("../../../packages/workers/diskIO/joinLogRecovery");
const { serializeJoinLogSnapshotEntry } = await import("../../../packages/workers/diskIO/joinLogRecords");
const { getJoinLogFileCache } = await import("../../../packages/workers/diskIO/joinLogWrites");
const { AppendOnlyFileFormatError } = await import("../../../packages/workers/diskIO/appendOnlyDayFile");
const { resetJoinLogCacheForTest } = await import("../../../packages/cache/workers/diskIO/joinLog");
const { getDateKey, getDayStartTimestamp } = await import("../../../packages/libs/time");

afterEach((): void => {
  resetJoinLogCacheForTest();
  rmSync(joinLogDir, { recursive: true, force: true });
});

afterAll((): void => {
  resetJoinLogCacheForTest();
  rmSync(testRoot, { recursive: true, force: true });
});

test("同一用户重复入群按最新一条计，独立用户数越过上限才拒绝启动且不改文件", async () => {
  const baseAt: number = getDayStartTimestamp(Date.now());
  const today: string = getDateKey(baseAt);
  const path: string = join(joinLogDir, `-1001.${today}.json`);
  mkdirSync(joinLogDir, { recursive: true });
  const write = async (userIds: readonly number[]): Promise<string> => {
    const content: string = `{\n${userIds.map((userId: number, index: number): string =>
      serializeJoinLogSnapshotEntry({ userId, joinedAt: baseAt + index + 1 })).join(",\n")}\n}`;
    await Bun.write(path, content);
    return content;
  };

  await write([1, 2, 1]);
  await expect(inspectJoinLogFiles(today)).resolves.toMatchObject({ today });

  const rejected: string = await write([1, 2, 3]);
  await expect(inspectJoinLogFiles(today)).rejects.toThrow("at most 2 distinct users per chat day");
  expect(await Bun.file(path).text()).toBe(rejected);
});

test("接管文件时先于容量错误报出追加格式错误，空对象文件按 empty=true 接管", async () => {
  const baseAt: number = getDayStartTimestamp(Date.now());
  const today: string = getDateKey(baseAt);
  const path: string = join(joinLogDir, `-1001.${today}.json`);
  mkdirSync(joinLogDir, { recursive: true });

  await Bun.write(path, "{}");
  const emptyCache = await getJoinLogFileCache(-1001, today);
  expect(emptyCache.state.empty).toBeTrue();
  expect(emptyCache.latestByUser.size).toBe(0);

  resetJoinLogCacheForTest();
  // 非空单行 JSON（不以 `\n}` 结尾）同时超过容量上限：必须先报格式错误，再轮到容量检查。
  const nonCanonicalOverCapacity: string = JSON.stringify({
    [`${baseAt + 1}:1`]: { userId: 1, joinedAt: baseAt + 1 },
    [`${baseAt + 2}:2`]: { userId: 2, joinedAt: baseAt + 2 },
    [`${baseAt + 3}:3`]: { userId: 3, joinedAt: baseAt + 3 },
  });
  await Bun.write(path, nonCanonicalOverCapacity);
  await expect(getJoinLogFileCache(-1001, today)).rejects.toThrow(AppendOnlyFileFormatError);

  // 规范多行 JSON 但独立用户数超过容量上限：takeOverJoinLogFile 必须 fail-closed 拒绝接管且不改文件。
  resetJoinLogCacheForTest();
  const canonicalOverCapacity: string = `{\n${[1, 2, 3].map((userId: number, index: number): string =>
    serializeJoinLogSnapshotEntry({ userId, joinedAt: baseAt + index + 1 })).join(",\n")}\n}`;
  await Bun.write(path, canonicalOverCapacity);
  await expect(getJoinLogFileCache(-1001, today)).rejects.toThrow("at most 2 distinct users per chat day");
  expect(await Bun.file(path).text()).toBe(canonicalOverCapacity);
});
