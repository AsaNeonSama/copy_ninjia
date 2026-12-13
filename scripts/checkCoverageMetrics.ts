import { join } from "node:path";
import { declaredCoverageMetrics } from "./conventions/coverageMetrics";
import type { CoverageMetrics } from "./conventions/coverageMetrics";
import { parseCoverageSummary, parsePackageDirectoryCoverage } from "./coverageSummary";
import type { PackageDirectoryCoverage } from "./coverageSummary";
import { decodeUtf8 } from "./utf8";

/**
 * 现跑一次 `bun test --isolate --coverage`，核对仓库声明的覆盖率指标与真实读数一致，
 * 并校验每个 `packages/<domain>/` 顶层源码目录的覆盖率均值均不低于 `PACKAGE_DIRECTORY_COVERAGE_FLOOR`。
 *
 * 与 `bun run check:conventions` 里那层的分工写在 conventions/coverageMetrics.ts
 * 的头注：那层只判各位置彼此一致；这一层判它们与真实读数一致并执行分目录覆盖率下限，
 * 整跑一遍测试，不进 `bun run check`，由 `bun run release:check` 与显式指令触发。
 *
 * 失败时只报差异或违规目录，不改文件：要改哪些位置见 docs/cn/05-dev-workflow.md 的
 * 「同步 README 指标」。
 */

const PROJECT_ROOT: string = join(import.meta.dir, "..");

/** `packages/<domain>/` 顶层源码目录覆盖率下限配置。 */
export interface PackageDirectoryCoverageFloor {
  /** 目录内文件函数覆盖率均值下限（百分比，0–100）。 */
  readonly functionPercent: number;
  /** 目录内文件行覆盖率均值下限（百分比，0–100）。 */
  readonly linePercent: number;
}

/**
 * `packages/<domain>/` 顶层源码目录覆盖率硬下限（百分比，0–100）。
 * 与 `bunfig.toml` 全仓 95% 阈值同口径，防止单个业务领域目录覆盖率被高覆盖目录掩盖。
 */
export const PACKAGE_DIRECTORY_COVERAGE_FLOOR: PackageDirectoryCoverageFloor = {
  functionPercent: 95,
  linePercent: 95,
};

/** `runCoverageMetricsCheck` 的可注入检查参数。 */
export interface CheckCoverageMetricsOptions {
  /** 仓库根目录绝对路径（默认当前仓库根）。 */
  readonly projectRoot?: string;
  /** 可选覆盖率实测回调（默认运行 `bun test --isolate --coverage` 并校验分目录覆盖率下限）。 */
  readonly measure?: () => CoverageMetrics;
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
 * 核对每个 `packages/<domain>/` 顶层源码目录的函数与行覆盖率均值均不低于给定下限。
 *
 * @param directories 从 Bun 文本覆盖率表聚合得到的各目录覆盖率读数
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
 * 在指定仓库根目录执行 `bun test --isolate --coverage`、解析全仓覆盖率摘要，
 * 并校验每个 `packages/<domain>/` 顶层目录均达到 `PACKAGE_DIRECTORY_COVERAGE_FLOOR`。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @returns 实测得到的覆盖率指标
 */
export function measuredCoverageMetrics(projectRoot: string = PROJECT_ROOT): CoverageMetrics {
  const result: Bun.SyncSubprocess<"pipe", "pipe"> = Bun.spawnSync({
    cmd: [Bun.argv[0]!, "test", "--isolate", "--coverage", "--coverage-reporter=text"],
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  // bun test 把摘要与覆盖率表都写到 stderr；两股都读，不依赖它写在哪一股（ANSI 转义序列由两个解析函数各自剥除）。
  const output: string = `${decodeUtf8(result.stdout)}\n${decodeUtf8(result.stderr)}`;
  if (result.exitCode !== 0) {
    throw new Error(
      "bun test --coverage failed; fix the suite before syncing the metrics."
    );
  }
  const summary: CoverageMetrics = parseCoverageSummary(output);
  const directories: readonly PackageDirectoryCoverage[] = parsePackageDirectoryCoverage(output);
  const floorProblems: readonly string[] = collectPackageDirectoryFloorProblems(directories);
  if (floorProblems.length > 0) {
    throw new Error(
      "Per-directory packages/ coverage fell below the floor:\n" +
      floorProblems.map((problem: string): string => `- ${problem}`).join("\n")
    );
  }
  return summary;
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
  measure = (): CoverageMetrics => measuredCoverageMetrics(projectRoot),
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

  const measured: CoverageMetrics = measure();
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
