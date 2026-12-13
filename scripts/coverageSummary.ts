import type { CoverageMetrics } from "./conventions/coverageMetrics";

/** `packages/<domain>/` 顶层源码目录聚合后的覆盖率读数。 */
export interface PackageDirectoryCoverage {
  /** 顶层目录前缀（形如 `packages/app/`）。 */
  readonly directory: string;
  /** 归属该目录且出现在覆盖率表中的源码文件数。 */
  readonly files: number;
  /** 目录内文件函数覆盖率算术均值（百分比，0–100）。 */
  readonly functionPercent: number;
  /** 目录内文件行覆盖率算术均值（百分比，0–100）。 */
  readonly linePercent: number;
}

/** 目录聚合阶段的内部可变累加器（按百分之一百分点整数累加，避免浮点舍入漂移）。 */
interface PackageDirectoryAccumulator {
  files: number;
  functionHundredthsSum: number;
  lineHundredthsSum: number;
}

/** `bun test` 摘要行。 */
const RAN_PATTERN: RegExp = /Ran (\d+) tests across (\d+) files/;
/** 断言调用计数。 */
const EXPECT_PATTERN: RegExp = /([\d,]+) expect\(\) calls/;
/** 文本覆盖率报告的合计行。 */
const ALL_FILES_PATTERN: RegExp =
  /^\s*All files\s*\|\s*(\d+(?:\.\d+)?)\s*\|\s*(\d+(?:\.\d+)?)\s*\|/m;
/** 文本覆盖率表的横线分隔行（表尾或表头）。 */
const TABLE_DIVIDER_PATTERN: RegExp = /^\s*-+\s*\|/;
/** 文本覆盖率表的单文件覆盖率行（严格要求两位小数，防止 >2 位小数四舍五入跨过下限）。 */
const FILE_COVERAGE_ROW_PATTERN: RegExp =
  /^\s*([^|\s][^|]*?)\s*\|\s*(\d+(?:\.\d{2}))\s*\|\s*(\d+(?:\.\d{2}))\s*\|/;
/** 归属顶层 `packages/<domain>/` 目录的文件路径前缀。 */
const PACKAGE_DOMAIN_PATTERN: RegExp = /^packages\/([^/]+)\//;

/**
 * 从 Bun 文本测试报告中解析公开指标；任何字段缺失都显式拒绝。
 * @param output `bun test --coverage` 的标准输出与标准错误拼接文本。
 * @returns 解析出的测试数、文件数、断言数、函数覆盖率与行覆盖率指标。
 */
export function parseCoverageSummary(output: string): CoverageMetrics {
  const plain: string = Bun.stripANSI(output);
  const ran: RegExpExecArray | null = RAN_PATTERN.exec(plain);
  const expectCalls: RegExpExecArray | null = EXPECT_PATTERN.exec(plain);
  const allFiles: RegExpExecArray | null = ALL_FILES_PATTERN.exec(plain);
  if (ran === null || expectCalls === null || allFiles === null) {
    throw new Error(
      "Could not read the coverage summary from bun test output; " +
      "the reporter format changed and this parser must be updated."
    );
  }
  return {
    tests: Number(ran[1]!),
    files: Number(ran[2]!),
    expectCalls: Number(expectCalls[1]!.replace(/,/g, "")),
    functionPercent: Number(allFiles[1]!),
    linePercent: Number(allFiles[2]!),
  };
}

/**
 * 从 Bun 文本覆盖率报告中解析 `All files` 之后的逐文件行，按顶层 `packages/<domain>/` 目录聚合函数与行覆盖率均值。
 * 合计行缺失、表内行格式漂移或未解析出任何 `packages/<domain>/` 条目时显式拒绝。
 *
 * @param output `bun test --coverage --coverage-reporter=text` 的标准输出与标准错误拼接文本。
 * @returns 按目录字典序排列的 `packages/<domain>/` 覆盖率聚合列表。
 */
export function parsePackageDirectoryCoverage(output: string): readonly PackageDirectoryCoverage[] {
  const plain: string = Bun.stripANSI(output);
  const allFiles: RegExpExecArray | null = ALL_FILES_PATTERN.exec(plain);
  if (allFiles === null) {
    throw new Error(
      "Could not read the coverage summary from bun test output; " +
      "the reporter format changed and this parser must be updated."
    );
  }
  const tableBodyStart: number = plain.indexOf("\n", allFiles.index + allFiles[0].length);
  if (tableBodyStart === -1) {
    throw new Error(
      "Could not read per-file packages/ coverage rows from bun test output; " +
      "the reporter format changed and this parser must be updated."
    );
  }

  const accumulators: Map<string, PackageDirectoryAccumulator> = new Map();
  const lines: readonly string[] = plain.slice(tableBodyStart + 1).split("\n");
  for (const rawLine of lines) {
    const line: string = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmed: string = line.trim();
    if (trimmed.length === 0 || !trimmed.includes("|") || TABLE_DIVIDER_PATTERN.test(line)) {
      break;
    }
    const row: RegExpExecArray | null = FILE_COVERAGE_ROW_PATTERN.exec(line);
    if (row === null) {
      throw new Error(
        "Could not read per-file packages/ coverage rows from bun test output; " +
        "the reporter format changed and this parser must be updated."
      );
    }
    const normalizedFile: string = row[1]!.trim().replace(/\\/g, "/");
    const domainMatch: RegExpExecArray | null = PACKAGE_DOMAIN_PATTERN.exec(normalizedFile);
    if (domainMatch === null) continue;
    const directory: string = `packages/${domainMatch[1]!}/`;
    const functionHundredths: number = Math.round(Number(row[2]!) * 100);
    const lineHundredths: number = Math.round(Number(row[3]!) * 100);
    const existing: PackageDirectoryAccumulator | undefined = accumulators.get(directory);
    if (existing === undefined) {
      accumulators.set(directory, {
        files: 1,
        functionHundredthsSum: functionHundredths,
        lineHundredthsSum: lineHundredths,
      });
    } else {
      existing.files += 1;
      existing.functionHundredthsSum += functionHundredths;
      existing.lineHundredthsSum += lineHundredths;
    }
  }

  if (accumulators.size === 0) {
    throw new Error(
      "Could not read per-file packages/ coverage rows from bun test output; " +
      "the reporter format changed and this parser must be updated."
    );
  }

  return [...accumulators.entries()]
    .sort((
      [leftDir]: readonly [string, PackageDirectoryAccumulator],
      [rightDir]: readonly [string, PackageDirectoryAccumulator]
    ): number => (leftDir < rightDir ? -1 : leftDir > rightDir ? 1 : 0))
    .map(([directory, entry]: readonly [string, PackageDirectoryAccumulator]): PackageDirectoryCoverage => ({
      directory,
      files: entry.files,
      functionPercent: entry.functionHundredthsSum / (entry.files * 100),
      linePercent: entry.lineHundredthsSum / (entry.files * 100),
    }));
}
