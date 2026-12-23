import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { declaredCoverageMetrics } from "./conventions/coverageMetrics";
import type { CoverageMetrics } from "./conventions/coverageMetrics";
import {
  parseLcovCoverage,
  parseTestRunCountSummary,
} from "./coverageSummary";
import type {
  LcovCoverageReport,
  LcovWeightedAggregate,
  PackageDirectoryCoverage,
  TestRunCountSummary,
} from "./coverageSummary";

/**
 * 现跑一次 `bun test --isolate --coverage --coverage-reporter=text --coverage-reporter=lcov`，
 * 基于 `lcov.info` 按实际可执行函数数与行数执行**加权**全仓与分目录覆盖率门禁，
 * 检出零导入的运行时生产文件，并核对仓库声明的覆盖率指标与真实加权读数一致。
 *
 * 与 `bun run check:conventions` 里那层的分工写在 conventions/coverageMetrics.ts
 * 的头注：那层只判各位置彼此一致；这一层判它们与真实读数一致并执行加权覆盖率下限与零导入检查，
 * 整跑一遍测试，不进 `bun run check`，由 `bun run release:check` 与显式指令触发。
 *
 * 失败时只报差异、违规目录或零导入文件，不改文件：要改哪些位置见 docs/cn/05-dev-workflow.md 的
 * 「同步 README 指标」。
 */

const PROJECT_ROOT: string = join(import.meta.dir, "..");
const TS_TRANSPILER: Bun.Transpiler = new Bun.Transpiler({ loader: "ts" });
const TSX_TRANSPILER: Bun.Transpiler = new Bun.Transpiler({ loader: "tsx" });

/** `packages/<domain>/` 顶层源码目录与全仓加权覆盖率下限配置。 */
export interface PackageDirectoryCoverageFloor {
  /** 函数覆盖率加权下限（百分比，0–100）。 */
  readonly functionPercent: number;
  /** 行覆盖率加权下限（百分比，0–100）。 */
  readonly linePercent: number;
}

/**
 * 全仓与 `packages/<domain>/` 顶层源码目录加权覆盖率硬下限（百分比，0–100）。
 * 防止单个业务领域目录或大文件覆盖率被高覆盖小文件掩盖。
 */
export const PACKAGE_DIRECTORY_COVERAGE_FLOOR: PackageDirectoryCoverageFloor = {
  functionPercent: 95,
  linePercent: 95,
};

/** `runCoverageMetricsCheck` 的可注入检查参数。 */
export interface CheckCoverageMetricsOptions {
  /** 仓库根目录绝对路径（默认当前仓库根）。 */
  readonly projectRoot?: string;
  /** 可选覆盖率实测回调（默认运行 `bun test --isolate --coverage` 并基于 LCOV 校验加权覆盖率下限）。 */
  readonly measure?: () => CoverageMetrics | Promise<CoverageMetrics>;
}

/**
 * 将覆盖率百分比向下截断到两位小数再格式化，避免低于下限的均值（如 `94.9967%`）在报错中四舍五入为 `95.00%`。
 *
 * @param percent 原始百分比数值（0–100）
 * @returns 两位小数字符串
 */
function formatFloorPercent(percent: number): string {
  return (Math.floor(percent * 100 + 1e-9) / 100).toFixed(2);
}

/**
 * 将加权覆盖率百分比规范化到两位小数，用于与仓库声明的公开指标核对。
 *
 * @param percent 原始百分比数值（0–100）
 * @returns 四舍五入至两位小数的数值
 */
function roundTwoDecimals(percent: number): number {
  return Math.round(percent * 100) / 100;
}

/**
 * 判断单个 `.ts`/`.tsx` 生产源码文件是否包含真实运行时可执行语句（排除纯类型声明与纯类型重导出文件）。
 *
 * @param absolutePath 文件绝对路径
 * @returns 转译后仍存在运行时 JS 语句时返回 `true`
 */
async function hasRuntimeCode(absolutePath: string): Promise<boolean> {
  const source: string = await Bun.file(absolutePath).text();
  const transpiler: Bun.Transpiler = absolutePath.endsWith(".tsx")
    ? TSX_TRANSPILER
    : TS_TRANSPILER;
  const transformed: string = transpiler.transformSync(source).trim();
  return transformed.length > 0 && transformed !== "export {};";
}

/**
 * 对照仓库内 `packages/` 下的运行时生产源文件与 `index.ts`，检出在 `lcov.info` 中完全未出现（零导入）的运行时文件。
 * 纯类型声明文件（经转译无可执行语句）与 `.d.ts` 文件自动跳过。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @param coveredFiles `lcov.info` 中出现过的归一化相对路径集合
 * @returns 按字典序排列的零导入运行时生产文件相对路径列表
 */
export async function collectZeroImportedRuntimeFiles(
  projectRoot: string,
  coveredFiles: ReadonlySet<string>
): Promise<readonly string[]> {
  const packagesDir: string = join(projectRoot, "packages");
  const missing: string[] = [];
  if (existsSync(packagesDir)) {
    const glob: Bun.Glob = new Bun.Glob("**/*.{ts,tsx}");
    for (const relUnderPackages of glob.scanSync({
      cwd: packagesDir,
      onlyFiles: true,
      dot: true,
    })) {
      const normalized: string = `packages/${relUnderPackages.replace(/\\/g, "/")}`;
      if (normalized.endsWith(".d.ts")) continue;
      if (coveredFiles.has(normalized)) continue;
      if (await hasRuntimeCode(join(projectRoot, normalized))) {
        missing.push(normalized);
      }
    }
  }
  const entryPath: string = join(projectRoot, "index.ts");
  if (
    !coveredFiles.has("index.ts") &&
    await Bun.file(entryPath).exists() &&
    await hasRuntimeCode(entryPath)
  ) {
    missing.push("index.ts");
  }
  return missing.sort();
}

/**
 * 核对全仓加权函数与行覆盖率是否达到给定下限。
 *
 * @param globalAggregate 从 LCOV 聚合得到的全仓加权覆盖率读数
 * @param floor 函数与行覆盖率下限（默认 `PACKAGE_DIRECTORY_COVERAGE_FLOOR`）
 * @returns 低于下限时返回问题描述数组；达标时返回空数组
 */
export function collectGlobalCoverageFloorProblems(
  globalAggregate: LcovWeightedAggregate,
  floor: PackageDirectoryCoverageFloor = PACKAGE_DIRECTORY_COVERAGE_FLOOR
): readonly string[] {
  if (
    globalAggregate.functionPercent < floor.functionPercent ||
    globalAggregate.linePercent < floor.linePercent
  ) {
    return [
      `All files (${globalAggregate.files} files): ` +
      `${formatFloorPercent(globalAggregate.functionPercent)}% funcs ` +
      `(${globalAggregate.functionsHit}/${globalAggregate.functionsFound}) / ` +
      `${formatFloorPercent(globalAggregate.linePercent)}% lines ` +
      `(${globalAggregate.linesHit}/${globalAggregate.linesFound}) ` +
      `(floor: ${floor.functionPercent}% funcs / ${floor.linePercent}% lines)`,
    ];
  }
  return [];
}

/**
 * 核对每个 `packages/<domain>/` 顶层源码目录的函数与行加权覆盖率均不低于给定下限。
 *
 * @param directories 从 LCOV 聚合得到的各目录加权覆盖率读数
 * @param floor 函数与行覆盖率下限（默认 `PACKAGE_DIRECTORY_COVERAGE_FLOOR`）
 * @returns 低于下限的目录问题列表；全部达标时返回空数组
 */
export function collectPackageDirectoryFloorProblems(
  directories: readonly PackageDirectoryCoverage[],
  floor: PackageDirectoryCoverageFloor = PACKAGE_DIRECTORY_COVERAGE_FLOOR
): readonly string[] {
  const problems: string[] = [];
  for (const entry of directories) {
    if (
      entry.functionPercent < floor.functionPercent ||
      entry.linePercent < floor.linePercent
    ) {
      problems.push(
        `${entry.directory} (${entry.files} files): ` +
        `${formatFloorPercent(entry.functionPercent)}% funcs / ` +
        `${formatFloorPercent(entry.linePercent)}% lines ` +
        `(floor: ${floor.functionPercent}% funcs / ${floor.linePercent}% lines)`
      );
    }
  }
  return problems;
}

/**
 * 在指定仓库根目录执行 `bun test --isolate --coverage --coverage-reporter=text --coverage-reporter=lcov`，
 * 从临时目录读取 `lcov.info` 并按实际函数数与可执行行数计算全仓及 `packages/<domain>/` 加权覆盖率，
 * 同时校验全仓下限、分目录下限与零导入运行时生产文件。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @returns 实测得到的加权覆盖率指标
 */
export async function measuredCoverageMetrics(
  projectRoot: string = PROJECT_ROOT
): Promise<CoverageMetrics> {
  const coverageDir: string = mkdtempSync(join(tmpdir(), "copy-ninjia-lcov-"));
  try {
    const proc: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn({
      cmd: [
        Bun.argv[0]!,
        "test",
        "--isolate",
        "--coverage",
        "--coverage-reporter=text",
        "--coverage-reporter=lcov",
        `--coverage-dir=${coverageDir}`,
      ],
      cwd: projectRoot,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdoutResult, stderrResult, exitCodeResult]: [
      PromiseSettledResult<string>,
      PromiseSettledResult<string>,
      PromiseSettledResult<number>
    ] = await Promise.allSettled([
      proc.stdout.text(),
      proc.stderr.text(),
      proc.exited,
    ]);
    if (stdoutResult.status === "rejected") throw stdoutResult.reason;
    if (stderrResult.status === "rejected") throw stderrResult.reason;
    if (exitCodeResult.status === "rejected") throw exitCodeResult.reason;
    // bun test 把摘要与覆盖率表都写到 stderr；两股都读，不依赖它写在哪一股。
    const output: string = `${stdoutResult.value}\n${stderrResult.value}`;
    if (exitCodeResult.value !== 0) {
      throw new Error(
        "bun test --coverage failed; fix the suite before syncing the metrics."
      );
    }
    const counts: TestRunCountSummary = parseTestRunCountSummary(output);
    const lcovFile: Bun.BunFile = Bun.file(join(coverageDir, "lcov.info"));
    if (!(await lcovFile.exists())) {
      throw new Error(
        "Could not find lcov.info after bun test --coverage --coverage-reporter=lcov."
      );
    }
    const report: LcovCoverageReport = parseLcovCoverage(await lcovFile.text());
    const globalProblems: readonly string[] = collectGlobalCoverageFloorProblems(report.global);
    if (globalProblems.length > 0) {
      throw new Error(
        "Global weighted coverage fell below the floor:\n" +
        globalProblems.map((problem: string): string => `- ${problem}`).join("\n")
      );
    }
    const floorProblems: readonly string[] = collectPackageDirectoryFloorProblems(report.directories);
    if (floorProblems.length > 0) {
      throw new Error(
        "Per-directory packages/ coverage fell below the floor:\n" +
        floorProblems.map((problem: string): string => `- ${problem}`).join("\n")
      );
    }
    const zeroImported: readonly string[] = await collectZeroImportedRuntimeFiles(
      projectRoot,
      new Set(report.files.keys())
    );
    if (zeroImported.length > 0) {
      throw new Error(
        "Runtime production files were never imported during coverage run:\n" +
        zeroImported.map((file: string): string => `- ${file}`).join("\n")
      );
    }
    return {
      tests: counts.tests,
      files: counts.files,
      expectCalls: counts.expectCalls,
      functionPercent: roundTwoDecimals(report.global.functionPercent),
      linePercent: roundTwoDecimals(report.global.linePercent),
    };
  } finally {
    rmSync(coverageDir, { recursive: true, force: true });
  }
}

/**
 * 将覆盖率指标格式化为便于对照的单行文本。
 *
 * @param metrics 覆盖率指标对象
 * @returns 格式化后的覆盖率摘要字符串
 */
export function formatCoverageMetrics(metrics: CoverageMetrics): string {
  return `${metrics.tests} tests / ${metrics.files} files / ` +
    `${metrics.expectCalls} expect() calls / ` +
    `${metrics.functionPercent}% function coverage / ` +
    `${metrics.linePercent}% line coverage`;
}

/**
 * 核对仓库声明的覆盖率指标与实测读数是否一致，并输出差异报告。
 *
 * @param options 仓库根目录与覆盖率实测回调配置
 * @returns 一致时返回 0，缺失或过期时返回 1
 */
export async function runCoverageMetricsCheck({
  projectRoot = PROJECT_ROOT,
  measure = (): Promise<CoverageMetrics> => measuredCoverageMetrics(projectRoot),
}: CheckCoverageMetricsOptions = {}): Promise<number> {
  const problems: string[] = [];
  const declared: CoverageMetrics | null = await declaredCoverageMetrics(
    projectRoot,
    problems
  );
  if (declared === null) {
    console.error("Coverage metric check failed before measuring:");
    for (const problem of problems) console.error(`- ${problem}`);
    return 1;
  }

  const measured: CoverageMetrics = await measure();
  if (formatCoverageMetrics(declared) === formatCoverageMetrics(measured)) {
    console.log(`Coverage metrics are current: ${formatCoverageMetrics(measured)}`);
    return 0;
  }
  console.error("Coverage metrics are stale:");
  console.error(`- declared: ${formatCoverageMetrics(declared)}`);
  console.error(`- measured: ${formatCoverageMetrics(measured)}`);
  console.error(
    "Rewrite every location listed under 「同步 README 指标」 in docs/cn/05-dev-workflow.md."
  );
  return 1;
}

if (import.meta.main) {
  process.exitCode = await runCoverageMetricsCheck();
}
