/** `scripts/checkCoverageMetrics.ts` 实测覆盖率解析、子进程调用与 `packages/<domain>/` 分目录覆盖率下限门禁测试。 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PACKAGE_DIRECTORY_COVERAGE_FLOOR,
  collectPackageDirectoryFloorProblems,
  measuredCoverageMetrics,
  runCoverageMetricsCheck,
} from "../../scripts/checkCoverageMetrics";
import type { CoverageMetrics } from "../../scripts/conventions/coverageMetrics";
import { declaredCoverageMetrics } from "../../scripts/conventions/coverageMetrics";

const UTF8_ENCODER: TextEncoder = new TextEncoder();
const PROJECT_ROOT: string = join(import.meta.dir, "../..");

/** `mockSpawnSyncResult` 构造模拟子进程返回值的入参。 */
interface MockSpawnResultOptions {
  /** 子进程退出码（默认 0）。 */
  readonly exitCode?: number;
  /** 标准输出文本（默认空串）。 */
  readonly stdout?: string;
  /** 标准错误文本（默认空串）。 */
  readonly stderr?: string;
}

/** 构造供 `Bun.spawnSync` 替身返回的最小同步子进程结果对象。 */
function mockSpawnSyncResult({
  exitCode = 0,
  stdout = "",
  stderr = "",
}: MockSpawnResultOptions = {}): Bun.SyncSubprocess<"pipe", "pipe"> {
  return {
    exitCode,
    success: exitCode === 0,
    signalCode: null,
    stdout: UTF8_ENCODER.encode(stdout) as Buffer,
    stderr: UTF8_ENCODER.encode(stderr) as Buffer,
    resourceUsage: undefined,
  } as unknown as Bun.SyncSubprocess<"pipe", "pipe">;
}

/** 构造一份完整的 `bun test --coverage --coverage-reporter=text` 样例输出。 */
function buildCoverageReport(
  rows: readonly string[],
  metrics: CoverageMetrics = {
    tests: 1_234,
    files: 120,
    expectCalls: 45_678,
    functionPercent: 98.1,
    linePercent: 98.4,
  }
): string {
  return [
    "--------------------------------------------|---------|---------|-------------------",
    "File                                        | % Funcs | % Lines | Uncovered Line #s",
    "--------------------------------------------|---------|---------|-------------------",
    `All files                                   |   ${metrics.functionPercent.toFixed(2)} |   ${metrics.linePercent.toFixed(2)} |`,
    ...rows,
    "--------------------------------------------|---------|---------|-------------------",
    "",
    ` ${metrics.tests} pass`,
    " 0 fail",
    ` ${metrics.expectCalls.toLocaleString("en-US")} expect() calls`,
    `Ran ${metrics.tests} tests across ${metrics.files} files. [12.34s]`,
  ].join("\n");
}

const temporaryRoots: string[] = [];

afterEach((): void => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("measuredCoverageMetrics 与 packages/<domain>/ 分目录覆盖率下限", (): void => {
  test("正常退出且全部分目录达标时解析摘要，且子进程命令不携带 --randomize", (): void => {
    const capturedCalls: {
      readonly cmd: readonly string[];
      readonly cwd: string | undefined;
      readonly stdout: unknown;
      readonly stderr: unknown;
    }[] = [];
    const stderrReport: string = buildCoverageReport([
      " index.ts                                   |  100.00 |  100.00 |",
      " packages/app/lifecycle.ts                  |   96.00 |   98.00 | 42",
      " packages/infra/diskIO.ts                   |   99.00 |   99.50 | 18",
      " scripts/perf/fullSuite.ts                  |   12.00 |   20.00 | 1-80",
    ]);
    const spawnSpy = spyOn(Bun, "spawnSync").mockImplementation(((options: unknown): Bun.SyncSubprocess<"pipe", "pipe"> => {
      const opts = options as {
        readonly cmd: readonly string[];
        readonly cwd?: string;
        readonly stdout?: unknown;
        readonly stderr?: unknown;
      };
      capturedCalls.push({
        cmd: opts.cmd,
        cwd: opts.cwd,
        stdout: opts.stdout,
        stderr: opts.stderr,
      });
      return mockSpawnSyncResult({ exitCode: 0, stdout: "ok\n", stderr: stderrReport });
    }) as typeof Bun.spawnSync);

    const tempRoot: string = mkdtempSync(join(tmpdir(), "copy-ninjia-check-cov-"));
    temporaryRoots.push(tempRoot);
    try {
      const measured: CoverageMetrics = measuredCoverageMetrics(tempRoot);
      expect(measured).toEqual({
        tests: 1_234,
        files: 120,
        expectCalls: 45_678,
        functionPercent: 98.1,
        linePercent: 98.4,
      });
      expect(capturedCalls).toHaveLength(1);
      expect(capturedCalls[0]).toEqual({
        cmd: [Bun.argv[0]!, "test", "--isolate", "--coverage", "--coverage-reporter=text"],
        cwd: tempRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(capturedCalls[0]?.cmd).not.toContain("--randomize");
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("子进程在 FORCE_COLOR=1 下输出 ANSI 着色文本时仍可正常剥除并解析", (): void => {
    const coloredStderr: string = buildCoverageReport([
      " \u001b[36mpackages/app/lifecycle.ts\u001b[0m                  | \u001b[32m  96.00\u001b[0m | \u001b[32m  98.00\u001b[0m | 42",
    ]).replace("All files", "\u001b[1mAll files\u001b[0m");
    const spawnSpy = spyOn(Bun, "spawnSync").mockImplementationOnce(((): Bun.SyncSubprocess<"pipe", "pipe"> =>
      mockSpawnSyncResult({ exitCode: 0, stdout: "\u001b[32mok\u001b[0m\n", stderr: coloredStderr })) as typeof Bun.spawnSync);

    try {
      expect(measuredCoverageMetrics(PROJECT_ROOT)).toEqual({
        tests: 1_234,
        files: 120,
        expectCalls: 45_678,
        functionPercent: 98.1,
        linePercent: 98.4,
      });
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("子进程以非零退出码结束时立即拒绝", (): void => {
    const spawnSpy = spyOn(Bun, "spawnSync").mockImplementation(((): Bun.SyncSubprocess<"pipe", "pipe"> =>
      mockSpawnSyncResult({
        exitCode: 1,
        stderr: buildCoverageReport([" packages/app/a.ts | 100.00 | 100.00 |"]),
      })) as typeof Bun.spawnSync);

    try {
      expect((): void => { measuredCoverageMetrics(PROJECT_ROOT); })
        .toThrow("bun test --coverage failed; fix the suite before syncing the metrics.");
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("子进程退出码为 0 但缺少摘要或缺少 packages/ 逐文件行时拒绝 reporter 漂移", (): void => {
    const spawnSpy = spyOn(Bun, "spawnSync").mockImplementationOnce(((): Bun.SyncSubprocess<"pipe", "pipe"> =>
      mockSpawnSyncResult({
        exitCode: 0,
        stderr: "Ran 10 tests across 2 files.\n",
      })) as typeof Bun.spawnSync);

    try {
      expect((): void => { measuredCoverageMetrics(PROJECT_ROOT); })
        .toThrow("reporter format changed");
    } finally {
      spawnSpy.mockRestore();
    }

    const noPackageRowsSpy = spyOn(Bun, "spawnSync").mockImplementationOnce(((): Bun.SyncSubprocess<"pipe", "pipe"> =>
      mockSpawnSyncResult({
        exitCode: 0,
        stderr: buildCoverageReport([
          " index.ts                                   |  100.00 |  100.00 |",
          " scripts/utf8.ts                            |  100.00 |  100.00 |",
        ]),
      })) as typeof Bun.spawnSync);

    try {
      expect((): void => { measuredCoverageMetrics(PROJECT_ROOT); })
        .toThrow("Could not read per-file packages/ coverage rows");
    } finally {
      noPackageRowsSpy.mockRestore();
    }
  });

  test("多文件目录均值恰好等于下限时通过，略低于下限或低于行/函数下限时报错并列出全部违规目录", (): void => {
    const floorFn: number = PACKAGE_DIRECTORY_COVERAGE_FLOOR.functionPercent;
    const floorLn: number = PACKAGE_DIRECTORY_COVERAGE_FLOOR.linePercent;

    // 恰好命中下限（两文件均值精确等于下限）应通过，即使 scripts/ 覆盖率极低也不误报。
    const exactPassSpy = spyOn(Bun, "spawnSync").mockImplementationOnce(((): Bun.SyncSubprocess<"pipe", "pipe"> =>
      mockSpawnSyncResult({
        exitCode: 0,
        stderr: buildCoverageReport([
          ` packages/app/a.ts                          |   ${(floorFn - 0.1).toFixed(2)} |   ${(floorLn - 0.25).toFixed(2)} |`,
          ` packages/app/b.ts                          |   ${(floorFn + 0.1).toFixed(2)} |   ${(floorLn + 0.25).toFixed(2)} |`,
          " scripts/perf/bench.ts                      |    0.00 |    5.00 |",
        ]),
      })) as typeof Bun.spawnSync);

    try {
      expect(measuredCoverageMetrics(PROJECT_ROOT).tests).toBe(1_234);
    } finally {
      exactPassSpy.mockRestore();
    }

    // 多个目录分别跌破函数下限（含 94.9967% 边界不可四舍五入为 95.00%）与行下限时全部列出。
    const floorFailSpy = spyOn(Bun, "spawnSync").mockImplementationOnce(((): Bun.SyncSubprocess<"pipe", "pipe"> =>
      mockSpawnSyncResult({
        exitCode: 0,
        stderr: buildCoverageReport([
          " packages/app/a.ts                          |  100.00 |  100.00 |",
          " packages/app/b.ts                          |  100.00 |  100.00 |",
          ` packages/app/c.ts                          |   ${(floorFn * 3 - 200 - 0.01).toFixed(2)} |  100.00 |`,
          " packages/healthy/ok.ts                     |   99.00 |   99.00 |",
          ` packages/workers/low.ts                    |   98.00 |   ${(floorLn - 1.25).toFixed(2)} |`,
        ]),
      })) as typeof Bun.spawnSync);

    try {
      let caught: unknown;
      try {
        measuredCoverageMetrics(PROJECT_ROOT);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message: string = (caught as Error).message;
      expect(message).toContain("Per-directory packages/ coverage fell below the floor:");
      expect(message).toContain(
        `packages/app/ (3 files): ${(floorFn - 0.01).toFixed(2)}% funcs / 100.00% lines`
      );
      expect(message).toContain(
        `packages/workers/ (1 files): 98.00% funcs / ${(floorLn - 1.25).toFixed(2)}% lines`
      );
      expect(message).not.toContain("packages/healthy/");
    } finally {
      floorFailSpy.mockRestore();
    }
  });

  test("collectPackageDirectoryFloorProblems 支持默认与自定义下限", (): void => {
    expect(collectPackageDirectoryFloorProblems([
      {
        directory: "packages/app/",
        files: 2,
        functionPercent: PACKAGE_DIRECTORY_COVERAGE_FLOOR.functionPercent,
        linePercent: PACKAGE_DIRECTORY_COVERAGE_FLOOR.linePercent,
      },
    ])).toEqual([]);

    expect(collectPackageDirectoryFloorProblems(
      [
        {
          directory: "packages/app/",
          files: 2,
          functionPercent: 97.5,
          linePercent: 98,
        },
      ],
      { functionPercent: 98, linePercent: 98 }
    )).toEqual([
      "packages/app/ (2 files): 97.50% funcs / 98.00% lines (floor: 98% funcs / 98% lines)",
    ]);
  });

  test("runCoverageMetricsCheck 未注入 measure 时走默认 measuredCoverageMetrics 路径", async (): Promise<void> => {
    const declared: CoverageMetrics | null = await declaredCoverageMetrics(PROJECT_ROOT, []);
    expect(declared).not.toBeNull();
    const spawnSpy = spyOn(Bun, "spawnSync").mockImplementationOnce(((): Bun.SyncSubprocess<"pipe", "pipe"> =>
      mockSpawnSyncResult({
        exitCode: 0,
        stderr: buildCoverageReport(
          [
            " packages/app/lifecycle.ts                  |  100.00 |  100.00 |",
            " packages/infra/diskIO.ts                   |   99.00 |   99.00 |",
          ],
          declared!
        ),
      })) as typeof Bun.spawnSync);
    const logSpy = spyOn(console, "log").mockImplementation((): void => {});
    try {
      expect(await runCoverageMetricsCheck()).toBe(0);
      expect(logSpy).toHaveBeenCalledTimes(1);
    } finally {
      spawnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
