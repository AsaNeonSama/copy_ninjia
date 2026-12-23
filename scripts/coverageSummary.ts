/** `packages/<domain>/` 顶层源码目录按 LCOV 实际函数数与可执行行数加权聚合后的覆盖率读数。 */
export interface PackageDirectoryCoverage {
  /** 顶层目录前缀（形如 `packages/app/`）。 */
  readonly directory: string;
  /** 归属该目录且出现在覆盖率表中的源码文件数。 */
  readonly files: number;
  /** 目录内按函数数加权的函数覆盖率（百分比，0–100）。 */
  readonly functionPercent: number;
  /** 目录内按可执行行数加权的行覆盖率（百分比，0–100）。 */
  readonly linePercent: number;
}

/** 单个源文件在 `lcov.info` 中的可执行函数与行计数。 */
export interface LcovFileCoverage {
  /** 归一化后的相对仓库路径（POSIX 分隔符，无前导 `./`）。 */
  readonly file: string;
  /** 文件内可执行函数总数（`FNF`）。 */
  readonly functionsFound: number;
  /** 文件内已命中函数数（`FNH`）。 */
  readonly functionsHit: number;
  /** 文件内可执行行总数（`LF`）。 */
  readonly linesFound: number;
  /** 文件内已命中行数（`LH`）。 */
  readonly linesHit: number;
}

/** 一组 LCOV 覆盖率记录按实际函数数与可执行行数加权聚合后的读数。 */
export interface LcovWeightedAggregate {
  /** 参与聚合的源文件数。 */
  readonly files: number;
  /** 合计可执行函数数。 */
  readonly functionsFound: number;
  /** 合计已命中函数数。 */
  readonly functionsHit: number;
  /** 合计可执行行数。 */
  readonly linesFound: number;
  /** 合计已命中行数。 */
  readonly linesHit: number;
  /** 按函数数加权的函数覆盖率百分比（0–100）。 */
  readonly functionPercent: number;
  /** 按可执行行数加权的行覆盖率百分比（0–100）。 */
  readonly linePercent: number;
}

/** 从 `lcov.info` 解析得到的逐文件计数、全仓加权聚合与分目录加权聚合结果。 */
export interface LcovCoverageReport {
  /** 归一化路径到单文件覆盖率计数的只读映射。 */
  readonly files: ReadonlyMap<string, LcovFileCoverage>;
  /** 全部参与报告文件的加权函数/行覆盖率汇总。 */
  readonly global: LcovWeightedAggregate;
  /** 按字典序排列的 `packages/<domain>/` 顶层目录加权覆盖率汇总。 */
  readonly directories: readonly PackageDirectoryCoverage[];
}

/** 测试运行输出中的用例数、文件数与断言调用数摘要（不含覆盖率百分比）。 */
export interface TestRunCountSummary {
  /** 运行的测试用例数。 */
  readonly tests: number;
  /** 运行的测试文件数。 */
  readonly files: number;
  /** `expect()` 断言调用总数。 */
  readonly expectCalls: number;
}

/** `bun test` 摘要行。 */
const RAN_PATTERN: RegExp = /Ran (\d+) tests? across (\d+) files?/;
/** 断言调用计数。 */
const EXPECT_PATTERN: RegExp = /([\d,]+) expect\(\) calls?/;
/** 归属顶层 `packages/<domain>/` 目录的文件路径前缀。 */
const PACKAGE_DOMAIN_PATTERN: RegExp = /^packages\/([^/]+)\//;

/**
 * 从 Bun 测试输出中解析运行的测试数、测试文件数与断言调用计数；任何字段缺失都显式拒绝。
 * @param output `bun test` 的标准输出与标准错误拼接文本。
 * @returns 测试数、文件数与断言数。
 */
export function parseTestRunCountSummary(output: string): TestRunCountSummary {
  const plain: string = Bun.stripANSI(output);
  const ran: RegExpExecArray | null = RAN_PATTERN.exec(plain);
  const expectCalls: RegExpExecArray | null = EXPECT_PATTERN.exec(plain);
  if (ran === null || expectCalls === null) {
    throw new Error(
      "Could not read the test run summary from bun test output; " +
      "the reporter format changed and this parser must be updated."
    );
  }
  return {
    tests: Number(ran[1]!),
    files: Number(ran[2]!),
    expectCalls: Number(expectCalls[1]!.replace(/,/g, "")),
  };
}

/** LCOV 加权累加器。 */
interface LcovWeightedAccumulator {
  files: number;
  functionsFound: number;
  functionsHit: number;
  linesFound: number;
  linesHit: number;
}

/**
 * 解析非负整数 LCOV 计数（`FNF`/`FNH`/`LF`/`LH`）；格式非法时返回 `null`。
 * @param raw 冒号后的原始字段文本。
 * @returns 解析得到的非负安全整数，或 `null`。
 */
function parseLcovCount(raw: string): number | null {
  const trimmed: string = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed: number = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * 将加权累加器转换为带百分比的 `LcovWeightedAggregate`（分母为 0 时覆盖率按 `100` 计）。
 * @param acc 加权累加器。
 * @returns 不可变加权覆盖率读数。
 */
function finalizeWeightedAggregate(acc: LcovWeightedAccumulator): LcovWeightedAggregate {
  return {
    files: acc.files,
    functionsFound: acc.functionsFound,
    functionsHit: acc.functionsHit,
    linesFound: acc.linesFound,
    linesHit: acc.linesHit,
    functionPercent:
      acc.functionsFound === 0 ? 100 : (acc.functionsHit * 100) / acc.functionsFound,
    linePercent:
      acc.linesFound === 0 ? 100 : (acc.linesHit * 100) / acc.linesFound,
  };
}

/**
 * 解析 `coverage/lcov.info`，按各文件的实际可执行函数数（`FNF`/`FNH`）与可执行行数（`LF`/`LH`）
 * 分别计算全仓与每个 `packages/<domain>/` 顶层源码目录的加权覆盖率。
 * 记录畸形、缺失计数字段或无有效 `packages/<domain>/` 记录时显式拒绝。
 *
 * @param lcovText `lcov.info` 完整文本内容。
 * @returns 逐文件覆盖率映射、全仓加权读数与按字典序排列的分目录加权读数。
 */
export function parseLcovCoverage(lcovText: string): LcovCoverageReport {
  const files: Map<string, LcovFileCoverage> = new Map();
  const globalAcc: LcovWeightedAccumulator = {
    files: 0,
    functionsFound: 0,
    functionsHit: 0,
    linesFound: 0,
    linesHit: 0,
  };
  const dirAccs: Map<string, LcovWeightedAccumulator> = new Map();

  let currentFile: string | null = null;
  let fnFound: number | null = null;
  let fnHit: number | null = null;
  let lnFound: number | null = null;
  let lnHit: number | null = null;

  const lines: readonly string[] = lcovText.split("\n");
  for (const rawLine of lines) {
    const line: string = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    if (line.startsWith("SF:")) {
      if (currentFile !== null) {
        throw new Error("Malformed lcov.info: nested SF record before end_of_record.");
      }
      currentFile = line.slice(3).trim().replace(/\\/g, "/").replace(/^\.\//, "");
      if (currentFile.length === 0) {
        throw new Error("Malformed lcov.info: empty SF file path.");
      }
      fnFound = null;
      fnHit = null;
      lnFound = null;
      lnHit = null;
      continue;
    }
    if (line.startsWith("FNF:")) {
      fnFound = parseLcovCount(line.slice(4));
      if (fnFound === null) throw new Error(`Malformed lcov.info FNF value: ${line}`);
      continue;
    }
    if (line.startsWith("FNH:")) {
      fnHit = parseLcovCount(line.slice(4));
      if (fnHit === null) throw new Error(`Malformed lcov.info FNH value: ${line}`);
      continue;
    }
    if (line.startsWith("LF:")) {
      lnFound = parseLcovCount(line.slice(3));
      if (lnFound === null) throw new Error(`Malformed lcov.info LF value: ${line}`);
      continue;
    }
    if (line.startsWith("LH:")) {
      lnHit = parseLcovCount(line.slice(3));
      if (lnHit === null) throw new Error(`Malformed lcov.info LH value: ${line}`);
      continue;
    }
    if (line === "end_of_record") {
      if (
        currentFile === null ||
        fnFound === null ||
        fnHit === null ||
        lnFound === null ||
        lnHit === null
      ) {
        throw new Error(
          `Malformed lcov.info record for ${currentFile ?? "<unknown>"}: missing SF/FNF/FNH/LF/LH.`
        );
      }
      if (fnHit > fnFound || lnHit > lnFound) {
        throw new Error(
          `Malformed lcov.info record for ${currentFile}: hit count exceeds found count.`
        );
      }
      if (files.has(currentFile)) {
        throw new Error(`Malformed lcov.info: duplicate SF record for ${currentFile}.`);
      }
      const entry: LcovFileCoverage = {
        file: currentFile,
        functionsFound: fnFound,
        functionsHit: fnHit,
        linesFound: lnFound,
        linesHit: lnHit,
      };
      files.set(currentFile, entry);
      globalAcc.files += 1;
      globalAcc.functionsFound += fnFound;
      globalAcc.functionsHit += fnHit;
      globalAcc.linesFound += lnFound;
      globalAcc.linesHit += lnHit;

      const domainMatch: RegExpExecArray | null = PACKAGE_DOMAIN_PATTERN.exec(currentFile);
      if (domainMatch !== null) {
        const directory: string = `packages/${domainMatch[1]!}/`;
        const existing: LcovWeightedAccumulator | undefined = dirAccs.get(directory);
        if (existing === undefined) {
          dirAccs.set(directory, {
            files: 1,
            functionsFound: fnFound,
            functionsHit: fnHit,
            linesFound: lnFound,
            linesHit: lnHit,
          });
        } else {
          existing.files += 1;
          existing.functionsFound += fnFound;
          existing.functionsHit += fnHit;
          existing.linesFound += lnFound;
          existing.linesHit += lnHit;
        }
      }
      currentFile = null;
      fnFound = null;
      fnHit = null;
      lnFound = null;
      lnHit = null;
    }
  }

  if (currentFile !== null) {
    throw new Error(`Malformed lcov.info: unterminated record for ${currentFile}.`);
  }
  if (files.size === 0 || dirAccs.size === 0) {
    throw new Error(
      "Could not read per-file packages/ coverage records from lcov.info; " +
      "the lcov reporter output is empty or changed."
    );
  }

  const directories: PackageDirectoryCoverage[] = [...dirAccs.entries()]
    .sort((
      [leftDir]: readonly [string, LcovWeightedAccumulator],
      [rightDir]: readonly [string, LcovWeightedAccumulator]
    ): number => (leftDir < rightDir ? -1 : leftDir > rightDir ? 1 : 0))
    .map(([directory, acc]: readonly [string, LcovWeightedAccumulator]): PackageDirectoryCoverage => {
      const agg: LcovWeightedAggregate = finalizeWeightedAggregate(acc);
      return {
        directory,
        files: agg.files,
        functionPercent: agg.functionPercent,
        linePercent: agg.linePercent,
      };
    });

  return {
    files,
    global: finalizeWeightedAggregate(globalAcc),
    directories,
  };
}
