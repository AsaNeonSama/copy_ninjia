/** `scripts/checkCoverageMetrics.ts` LCOV 加权覆盖率解析、子进程调用、全仓/分目录覆盖率下限与零导入生产文件门禁测试。 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PACKAGE_DIRECTORY_COVERAGE_FLOOR,
  collectGlobalCoverageFloorProblems,
  collectPackageDirectoryFloorProblems,
  collectZeroImportedRuntimeFiles,
  measuredCoverageMetrics,
  runCoverageMetricsCheck,
} from "../../scripts/checkCoverageMetrics";
import type { CoverageMetrics } from "../../scripts/conventions/coverageMetrics";
import { declaredCoverageMetrics } from "../../scripts/conventions/coverageMetrics";

const PROJECT_ROOT: string = join(import.meta.dir, "../..");

/** `mockSpawnSubprocess` 构造模拟异步子进程返回值的入参。 */
interface MockSpawnOptions {
  /** 子进程退出码（默认 0）。 */
  readonly exitCode?: number;
  /** 标准输出文本（默认空串）。 */
  readonly stdout?: string;
  /** 标准错误文本（默认空串）。 */
  readonly stderr?: string;
  /** 可选写入 `lcov.info` 的目录与内容。 */
  readonly lcovWrite?: { readonly coverageDir: string; readonly text: string };
}

/** 单条模拟 LCOV 文件计数。 */
interface MockLcovEntry {
  readonly file: string;
  readonly functionsFound: number;
  readonly functionsHit: number;
  readonly linesFound: number;
  readonly linesHit: number;
}

/** 构造供 `Bun.spawn` 替身返回的最小子进程句柄对象。 */
function mockSpawnSubprocess({
  exitCode = 0,
  stdout = "",
  stderr = "",
  lcovWrite,
}: MockSpawnOptions = {}): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  const exited: Promise<number> = lcovWrite === undefined
    ? Promise.resolve(exitCode)
    : Bun.write(join(lcovWrite.coverageDir, "lcov.info"), lcovWrite.text).then((): number => exitCode);
  return {
    stdout: new Response(stdout).body!,
    stderr: new Response(stderr).body!,
    exited,
  } as unknown as Bun.Subprocess<"ignore", "pipe", "pipe">;
}

/** 构造一份最小 `bun test --coverage --coverage-reporter=text` 计数摘要输出。 */
function buildTestSummaryOutput(
  tests: number = 1_234,
  files: number = 120,
  expectCalls: number = 45_678
): string {
  return [
    ` ${tests} pass`,
    " 0 fail",
    ` ${expectCalls.toLocaleString("en-US")} expect() calls`,
    `Ran ${tests} tests across ${files} files. [12.34s]`,
  ].join("\n");
}

/** 将模拟条目列表序列化为标准 `lcov.info` 文本。 */
function buildLcovText(entries: readonly MockLcovEntry[]): string {
  return entries
    .map((entry: MockLcovEntry): string => [
      "TN:",
      `SF:${entry.file}`,
      `FNF:${entry.functionsFound}`,
      `FNH:${entry.functionsHit}`,
      `LF:${entry.linesFound}`,
      `LH:${entry.linesHit}`,
      "end_of_record",
    ].join("\n"))
    .join("\n") + "\n";
}

/** 从子进程命令行参数中提取 `--coverage-dir=` 路径。 */
function extractCoverageDir(cmd: readonly string[]): string {
  const arg: string | undefined = cmd.find((item: string): boolean => item.startsWith("--coverage-dir="));
  if (arg === undefined) {
    throw new Error(`Expected --coverage-dir= in command: ${cmd.join(" ")}`);
  }
  return arg.slice("--coverage-dir=".length);
}

const temporaryRoots: string[] = [];

/** 创建带指定文件内容的隔离临时仓库根并在 `afterEach` 自动回收。 */
async function createTempProjectRoot(files: Readonly<Record<string, string>>): Promise<string> {
  const root: string = mkdtempSync(join(tmpdir(), "copy-ninjia-check-cov-"));
  temporaryRoots.push(root);
  for (const [relativePath, content] of Object.entries(files)) {
    await Bun.write(join(root, relativePath), content);
  }
  return root;
}

afterEach((): void => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("measuredCoverageMetrics 与 LCOV 加权全仓/分目录覆盖率下限及零导入门禁", (): void => {
  test("正常退出且全仓/分目录达标、无零导入运行时文件时返回加权指标并清理临时目录", async (): Promise<void> => {
    const tempRoot: string = await createTempProjectRoot({
      "index.ts": "export const boot: number = 1;\n",
      "packages/app/lifecycle.ts": "export function run(): number { return 1; }\n",
      "packages/infra/diskIO.ts": "export function flush(): number { return 2; }\n",
      "packages/types/onlyTypes.ts": "export interface PureType { readonly id: number; }\n",
      "packages/types/ambient.d.ts": "export type Ambient = string;\n",
    });
    const capturedCalls: {
      readonly cmd: readonly string[];
      readonly cwd: string | undefined;
      readonly coverageDir: string;
      readonly stdin: unknown;
      readonly stdout: unknown;
      readonly stderr: unknown;
    }[] = [];
    const lcovText: string = buildLcovText([
      { file: "index.ts", functionsFound: 1, functionsHit: 1, linesFound: 10, linesHit: 10 },
      { file: "packages/app/lifecycle.ts", functionsFound: 50, functionsHit: 48, linesFound: 100, linesHit: 98 },
      { file: "packages/infra/diskIO.ts", functionsFound: 49, functionsHit: 49, linesFound: 90, linesHit: 89 },
    ]);
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((options: unknown): Bun.Subprocess<"ignore", "pipe", "pipe"> => {
      const opts = options as {
        readonly cmd: readonly string[];
        readonly cwd?: string;
        readonly stdin?: unknown;
        readonly stdout?: unknown;
        readonly stderr?: unknown;
      };
      const coverageDir: string = extractCoverageDir(opts.cmd);
      capturedCalls.push({
        cmd: opts.cmd,
        cwd: opts.cwd,
        coverageDir,
        stdin: opts.stdin,
        stdout: opts.stdout,
        stderr: opts.stderr,
      });
      return mockSpawnSubprocess({
        exitCode: 0,
        stdout: "ok\n",
        stderr: buildTestSummaryOutput(),
        lcovWrite: { coverageDir, text: lcovText },
      });
    }) as typeof Bun.spawn);

    try {
      // global weighted: 98/100 = 98% funcs, 197/200 = 98.5% lines
      const measured: CoverageMetrics = await measuredCoverageMetrics(tempRoot);
      expect(measured).toEqual({
        tests: 1_234,
        files: 120,
        expectCalls: 45_678,
        functionPercent: 98,
        linePercent: 98.5,
      });
      expect(capturedCalls).toHaveLength(1);
      const call = capturedCalls[0]!;
      expect(call.cmd.slice(0, 6)).toEqual([
        Bun.argv[0]!,
        "test",
        "--isolate",
        "--coverage",
        "--coverage-reporter=text",
        "--coverage-reporter=lcov",
      ]);
      expect(call.cmd[6]).toBe(`--coverage-dir=${call.coverageDir}`);
      expect(call.cmd).not.toContain("--randomize");
      expect(call.cwd).toBe(tempRoot);
      expect(call.stdin).toBe("ignore");
      expect(call.stdout).toBe("pipe");
      expect(call.stderr).toBe("pipe");
      expect(existsSync(call.coverageDir)).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("子进程在 FORCE_COLOR=1 下输出 ANSI 着色文本时仍可正常剥除并解析计数", async (): Promise<void> => {
    const tempRoot: string = await createTempProjectRoot({
      "packages/app/lifecycle.ts": "export const ready: boolean = true;\n",
    });
    const coloredStderr: string =
      "\u001b[32m 1234 pass\u001b[0m\n" +
      " \u001b[1m45,678\u001b[0m expect() calls\n" +
      "Ran \u001b[1m1234\u001b[0m tests across \u001b[1m120\u001b[0m files. [1.23s]\n";
    const spawnSpy = spyOn(Bun, "spawn").mockImplementationOnce(((options: unknown): Bun.Subprocess<"ignore", "pipe", "pipe"> => {
      const opts = options as { readonly cmd: readonly string[] };
      return mockSpawnSubprocess({
        exitCode: 0,
        stdout: "\u001b[32mok\u001b[0m\n",
        stderr: coloredStderr,
        lcovWrite: {
          coverageDir: extractCoverageDir(opts.cmd),
          text: buildLcovText([
            { file: "packages/app/lifecycle.ts", functionsFound: 100, functionsHit: 98, linesFound: 200, linesHit: 197 },
          ]),
        },
      });
    }) as typeof Bun.spawn);

    try {
      expect(await measuredCoverageMetrics(tempRoot)).toEqual({
        tests: 1_234,
        files: 120,
        expectCalls: 45_678,
        functionPercent: 98,
        linePercent: 98.5,
      });
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("子进程以非零退出码结束时立即拒绝并清理临时目录", async (): Promise<void> => {
    const tempRoot: string = await createTempProjectRoot({
      "packages/app/a.ts": "export const a: number = 1;\n",
    });
    let createdCoverageDir: string = "";
    const spawnSpy = spyOn(Bun, "spawn").mockImplementationOnce(((options: unknown): Bun.Subprocess<"ignore", "pipe", "pipe"> => {
      const opts = options as { readonly cmd: readonly string[] };
      createdCoverageDir = extractCoverageDir(opts.cmd);
      return mockSpawnSubprocess({
        exitCode: 1,
        stderr: buildTestSummaryOutput(),
      });
    }) as typeof Bun.spawn);

    try {
      await expect(measuredCoverageMetrics(tempRoot))
        .rejects.toThrow("bun test --coverage failed; fix the suite before syncing the metrics.");
      expect(existsSync(createdCoverageDir)).toBe(false);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("子进程退出码为 0 但缺少测试摘要或未产出 lcov.info 或无 packages/ 记录时显式拒绝", async (): Promise<void> => {
    const tempRoot: string = await createTempProjectRoot({
      "packages/app/a.ts": "export const a: number = 1;\n",
    });

    const missingSummarySpy = spyOn(Bun, "spawn").mockImplementationOnce(((): Bun.Subprocess<"ignore", "pipe", "pipe"> =>
      mockSpawnSubprocess({
        exitCode: 0,
        stderr: "Ran 10 tests across 2 files.\n",
      })) as typeof Bun.spawn);
    try {
      await expect(measuredCoverageMetrics(tempRoot))
        .rejects.toThrow("reporter format changed");
    } finally {
      missingSummarySpy.mockRestore();
    }

    const missingLcovSpy = spyOn(Bun, "spawn").mockImplementationOnce(((): Bun.Subprocess<"ignore", "pipe", "pipe"> =>
      mockSpawnSubprocess({
        exitCode: 0,
        stderr: buildTestSummaryOutput(),
      })) as typeof Bun.spawn);
    try {
      await expect(measuredCoverageMetrics(tempRoot))
        .rejects.toThrow("Could not find lcov.info");
    } finally {
      missingLcovSpy.mockRestore();
    }

    const noPackageRecordsSpy = spyOn(Bun, "spawn").mockImplementationOnce(((options: unknown): Bun.Subprocess<"ignore", "pipe", "pipe"> => {
      const opts = options as { readonly cmd: readonly string[] };
      return mockSpawnSubprocess({
        exitCode: 0,
        stderr: buildTestSummaryOutput(),
        lcovWrite: {
          coverageDir: extractCoverageDir(opts.cmd),
          text: buildLcovText([
            { file: "scripts/utf8.ts", functionsFound: 10, functionsHit: 10, linesFound: 10, linesHit: 10 },
          ]),
        },
      });
    }) as typeof Bun.spawn);
    try {
      await expect(measuredCoverageMetrics(tempRoot))
        .rejects.toThrow("lcov reporter output is empty or changed");
    } finally {
      noPackageRecordsSpy.mockRestore();
    }
  });

  test("全仓加权覆盖率跌破下限时显式拒绝（小文件高覆盖无法掩盖大文件低覆盖）", async (): Promise<void> => {
    const tempRoot: string = await createTempProjectRoot({
      "packages/app/tiny1.ts": "export const a: number = 1;\n",
      "packages/app/tiny2.ts": "export const b: number = 2;\n",
      "packages/app/large.ts": "export const c: number = 3;\n",
    });
    const spawnSpy = spyOn(Bun, "spawn").mockImplementationOnce(((options: unknown): Bun.Subprocess<"ignore", "pipe", "pipe"> => {
      const opts = options as { readonly cmd: readonly string[] };
      return mockSpawnSubprocess({
        exitCode: 0,
        stderr: buildTestSummaryOutput(),
        lcovWrite: {
          coverageDir: extractCoverageDir(opts.cmd),
          text: buildLcovText([
            // 非加权均值：(100 + 100 + 90) / 3 = 96.67% 会误判通过；
            // LCOV 加权：(1 + 1 + 90) / (1 + 1 + 100) = 90.20% 必须拒绝。
            { file: "packages/app/tiny1.ts", functionsFound: 1, functionsHit: 1, linesFound: 1, linesHit: 1 },
            { file: "packages/app/tiny2.ts", functionsFound: 1, functionsHit: 1, linesFound: 1, linesHit: 1 },
            { file: "packages/app/large.ts", functionsFound: 100, functionsHit: 90, linesFound: 100, linesHit: 90 },
          ]),
        },
      });
    }) as typeof Bun.spawn);

    try {
      await expect(measuredCoverageMetrics(tempRoot))
        .rejects.toThrow("Global weighted coverage fell below the floor:");
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("全仓达标但单个 packages/<domain>/ 目录跌破加权下限（含 94.9967% 截断边界）时列出全部违规目录", async (): Promise<void> => {
    const tempRoot: string = await createTempProjectRoot({
      "packages/app/a.ts": "export const a: number = 1;\n",
      "packages/healthy/ok.ts": "export const ok: number = 1;\n",
      "packages/workers/low.ts": "export const low: number = 1;\n",
    });
    const floorFn: number = PACKAGE_DIRECTORY_COVERAGE_FLOOR.functionPercent;
    const floorLn: number = PACKAGE_DIRECTORY_COVERAGE_FLOOR.linePercent;

    // 精确等于 95% 边界通过。
    const exactPassSpy = spyOn(Bun, "spawn").mockImplementationOnce(((options: unknown): Bun.Subprocess<"ignore", "pipe", "pipe"> => {
      const opts = options as { readonly cmd: readonly string[] };
      return mockSpawnSubprocess({
        exitCode: 0,
        stderr: buildTestSummaryOutput(),
        lcovWrite: {
          coverageDir: extractCoverageDir(opts.cmd),
          text: buildLcovText([
            { file: "packages/app/a.ts", functionsFound: 100, functionsHit: floorFn, linesFound: 100, linesHit: floorLn },
            { file: "packages/healthy/ok.ts", functionsFound: 100, functionsHit: 100, linesFound: 100, linesHit: 100 },
            { file: "packages/workers/low.ts", functionsFound: 100, functionsHit: floorFn, linesFound: 100, linesHit: floorLn },
          ]),
        },
      });
    }) as typeof Bun.spawn);
    try {
      expect((await measuredCoverageMetrics(tempRoot)).tests).toBe(1_234);
    } finally {
      exactPassSpy.mockRestore();
    }

    // packages/healthy 足够大拉高全仓 > 95%，但 packages/app (28499/30000 = 94.9967%) 与 packages/workers 分别跌破函数/行下限。
    const floorFailSpy = spyOn(Bun, "spawn").mockImplementationOnce(((options: unknown): Bun.Subprocess<"ignore", "pipe", "pipe"> => {
      const opts = options as { readonly cmd: readonly string[] };
      return mockSpawnSubprocess({
        exitCode: 0,
        stderr: buildTestSummaryOutput(),
        lcovWrite: {
          coverageDir: extractCoverageDir(opts.cmd),
          text: buildLcovText([
            { file: "packages/app/a.ts", functionsFound: 30_000, functionsHit: 28_499, linesFound: 100, linesHit: 100 },
            { file: "packages/healthy/ok.ts", functionsFound: 100_000, functionsHit: 100_000, linesFound: 10_000, linesHit: 10_000 },
            { file: "packages/workers/low.ts", functionsFound: 100, functionsHit: 98, linesFound: 400, linesHit: 375 },
          ]),
        },
      });
    }) as typeof Bun.spawn);

    try {
      let caught: unknown;
      try {
        await measuredCoverageMetrics(tempRoot);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message: string = (caught as Error).message;
      expect(message).toContain("Per-directory packages/ coverage fell below the floor:");
      expect(message).toContain("packages/app/ (1 files): 94.99% funcs / 100.00% lines");
      expect(message).toContain("packages/workers/ (1 files): 98.00% funcs / 93.75% lines");
      expect(message).not.toContain("packages/healthy/");
    } finally {
      floorFailSpy.mockRestore();
    }
  });

  test("检出从未被测试导入的运行时生产文件，同时自动跳过纯类型声明与 .d.ts 文件", async (): Promise<void> => {
    const tempRoot: string = await createTempProjectRoot({
      "index.ts": "export const entry: number = 1;\n",
      "packages/app/covered.ts": "export const ok: number = 1;\n",
      "packages/app/unimported.ts": "export function forgotten(): number { return 42; }\n",
      "packages/mini-app-frontend/orphan.tsx": "export function View(): string { return \"x\"; }\n",
      "packages/types/pure.ts": "export interface Foo { readonly a: string; }\nexport type Bar = number;\n",
      "packages/types/reexport.ts": "export type { Foo } from \"./pure\";\n",
      "packages/types/decl.d.ts": "export declare const x: number;\n",
    });

    expect(
      await collectZeroImportedRuntimeFiles(tempRoot, new Set(["packages/app/covered.ts"]))
    ).toEqual([
      "index.ts",
      "packages/app/unimported.ts",
      "packages/mini-app-frontend/orphan.tsx",
    ]);

    const spawnSpy = spyOn(Bun, "spawn").mockImplementationOnce(((options: unknown): Bun.Subprocess<"ignore", "pipe", "pipe"> => {
      const opts = options as { readonly cmd: readonly string[] };
      return mockSpawnSubprocess({
        exitCode: 0,
        stderr: buildTestSummaryOutput(),
        lcovWrite: {
          coverageDir: extractCoverageDir(opts.cmd),
          text: buildLcovText([
            { file: "packages/app/covered.ts", functionsFound: 10, functionsHit: 10, linesFound: 10, linesHit: 10 },
          ]),
        },
      });
    }) as typeof Bun.spawn);

    try {
      let caught: unknown;
      try {
        await measuredCoverageMetrics(tempRoot);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message: string = (caught as Error).message;
      expect(message).toContain("Runtime production files were never imported during coverage run:");
      expect(message).toContain("- index.ts");
      expect(message).toContain("- packages/app/unimported.ts");
      expect(message).toContain("- packages/mini-app-frontend/orphan.tsx");
      expect(message).not.toContain("pure.ts");
      expect(message).not.toContain("reexport.ts");
      expect(message).not.toContain("decl.d.ts");
    } finally {
      spawnSpy.mockRestore();
    }
  });

  test("collectGlobalCoverageFloorProblems 与 collectPackageDirectoryFloorProblems 支持默认与自定义下限", (): void => {
    expect(collectGlobalCoverageFloorProblems({
      files: 10,
      functionsFound: 100,
      functionsHit: 95,
      linesFound: 100,
      linesHit: 95,
      functionPercent: 95,
      linePercent: 95,
    })).toEqual([]);

    expect(collectGlobalCoverageFloorProblems(
      {
        files: 10,
        functionsFound: 100,
        functionsHit: 97,
        linesFound: 100,
        linesHit: 98,
        functionPercent: 97,
        linePercent: 98,
      },
      { functionPercent: 98, linePercent: 98 }
    )).toEqual([
      "All files (10 files): 97.00% funcs (97/100) / 98.00% lines (98/100) (floor: 98% funcs / 98% lines)",
    ]);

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
    const declaredMetrics: CoverageMetrics = declared!;
    const allRuntimeFiles: readonly string[] = await collectZeroImportedRuntimeFiles(
      PROJECT_ROOT,
      new Set()
    );
    const fnHit: number = Math.round(declaredMetrics.functionPercent * 100);
    const lnHit: number = Math.round(declaredMetrics.linePercent * 100);
    const lcovEntries: MockLcovEntry[] = allRuntimeFiles.map((file: string): MockLcovEntry => ({
      file,
      functionsFound: 10_000,
      functionsHit: fnHit,
      linesFound: 10_000,
      linesHit: lnHit,
    }));

    const spawnSpy = spyOn(Bun, "spawn").mockImplementationOnce(((options: unknown): Bun.Subprocess<"ignore", "pipe", "pipe"> => {
      const opts = options as { readonly cmd: readonly string[] };
      return mockSpawnSubprocess({
        exitCode: 0,
        stderr: buildTestSummaryOutput(
          declaredMetrics.tests,
          declaredMetrics.files,
          declaredMetrics.expectCalls
        ),
        lcovWrite: {
          coverageDir: extractCoverageDir(opts.cmd),
          text: buildLcovText(lcovEntries),
        },
      });
    }) as typeof Bun.spawn);
    const logSpy = spyOn(console, "log").mockImplementation((): void => {});
    try {
      expect(await runCoverageMetricsCheck()).toBe(0);
      expect(logSpy).toHaveBeenCalledTimes(1);
    } finally {
      spawnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  test("runCoverageMetricsCheck 在实测与声明指标不一致时输出差异并返回退出码 1", async (): Promise<void> => {
    const declared: CoverageMetrics | null = await declaredCoverageMetrics(PROJECT_ROOT, []);
    expect(declared).not.toBeNull();
    const declaredMetrics: CoverageMetrics = declared!;
    const errorLines: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]): void => {
      errorLines.push(args.map((item: unknown): string => String(item)).join(" "));
    });
    try {
      const exitCode: number = await runCoverageMetricsCheck({
        measure: async (): Promise<CoverageMetrics> => ({
          ...declaredMetrics,
          tests: declaredMetrics.tests + 1,
        }),
      });
      expect(exitCode).toBe(1);
      expect(errorLines.some((line: string): boolean => line.includes("Coverage metrics are stale:"))).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
