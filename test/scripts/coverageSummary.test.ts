/** `bun test --coverage` 计数摘要与 LCOV 加权覆盖率解析器单元测试。 */
import { describe, expect, test } from "bun:test";
import {
  parseLcovCoverage,
  parseTestRunCountSummary,
} from "../../scripts/coverageSummary";

describe("test run count summary & LCOV weighted coverage parser", () => {
  test("parseTestRunCountSummary 支持剥除 ANSI 与单复数 test/tests、file/files、call/calls", () => {
    expect(parseTestRunCountSummary(
      "\u001b[1m1,234\u001b[0m expect() calls\nRan \u001b[1m12\u001b[0m tests across \u001b[1m1\u001b[0m file. [0.10s]\n"
    )).toEqual({
      tests: 12,
      files: 1,
      expectCalls: 1_234,
    });
    expect(parseTestRunCountSummary(
      " 1 expect() call\nRan 1 test across 1 file. [0.01s]\n"
    )).toEqual({
      tests: 1,
      files: 1,
      expectCalls: 1,
    });
    expect((): void => { parseTestRunCountSummary("Ran 12 tests across 1 file.\n"); })
      .toThrow("reporter format changed");
  });

  test("parseLcovCoverage 按实际 FNF/FNH 与 LF/LH 加权汇总全仓与分目录，高覆盖小文件无法掩盖低覆盖大文件", () => {
    const lcov: string = [
      "TN:",
      "SF:./index.ts",
      "FNF:0",
      "FNH:0",
      "LF:2",
      "LH:2",
      "end_of_record",
      "SF:packages\\app\\tiny1.ts",
      "FNF:1",
      "FNH:1",
      "LF:1",
      "LH:1",
      "end_of_record",
      "SF:packages/app/tiny2.ts",
      "FNF:1",
      "FNH:1",
      "LF:1",
      "LH:1",
      "end_of_record",
      "SF:packages/app/large.ts",
      "FNF:18",
      "FNH:16",
      "LF:98",
      "LH:88",
      "end_of_record",
      "SF:packages/infra/a.ts",
      "FNF:10",
      "FNH:10",
      "LF:100",
      "LH:100",
      "end_of_record",
      "SF:scripts/helper.ts",
      "FNF:10",
      "FNH:10",
      "LF:50",
      "LH:50",
      "end_of_record",
    ].join("\r\n");

    const report = parseLcovCoverage(lcov);
    expect([...report.files.keys()]).toEqual([
      "index.ts",
      "packages/app/tiny1.ts",
      "packages/app/tiny2.ts",
      "packages/app/large.ts",
      "packages/infra/a.ts",
      "scripts/helper.ts",
    ]);
    // packages/app/: (1+1+16)/(1+1+18) = 18/20 = 90%, (1+1+88)/(1+1+98) = 90/100 = 90%
    // 若按非加权文件均值会误报为 (100+100+89.8)/3 = 96.60%。
    expect(report.directories).toEqual([
      {
        directory: "packages/app/",
        files: 3,
        functionPercent: 90,
        linePercent: 90,
      },
      {
        directory: "packages/infra/",
        files: 1,
        functionPercent: 100,
        linePercent: 100,
      },
    ]);
    // global: 38/40 = 95% funcs, 242/252 = 96.0317...% lines
    expect(report.global.files).toBe(6);
    expect(report.global.functionsFound).toBe(40);
    expect(report.global.functionsHit).toBe(38);
    expect(report.global.linesFound).toBe(252);
    expect(report.global.linesHit).toBe(242);
    expect(report.global.functionPercent).toBe(95);
    expect(report.global.linePercent).toBeCloseTo((242 * 100) / 252, 10);
  });

  test("FNF=0 且 LF=0 的空文件记录按 100% 计且不产生 NaN", () => {
    const lcov: string = [
      "SF:packages/app/empty.ts",
      "FNF:0",
      "FNH:0",
      "LF:0",
      "LH:0",
      "end_of_record",
    ].join("\n");
    const report = parseLcovCoverage(lcov);
    expect(report.global.functionPercent).toBe(100);
    expect(report.global.linePercent).toBe(100);
    expect(report.directories[0]).toEqual({
      directory: "packages/app/",
      files: 1,
      functionPercent: 100,
      linePercent: 100,
    });
  });

  test.each([
    [
      "嵌套 SF 未结束前一条记录",
      "SF:packages/app/a.ts\nSF:packages/app/b.ts\n",
      "nested SF record",
    ],
    [
      "空 SF 路径",
      "SF:   \nFNF:0\nFNH:0\nLF:0\nLH:0\nend_of_record\n",
      "empty SF file path",
    ],
    [
      "非法 FNF 值",
      "SF:packages/app/a.ts\nFNF:-1\n",
      "FNF value",
    ],
    [
      "非法 FNH 值",
      "SF:packages/app/a.ts\nFNF:1\nFNH:abc\n",
      "FNH value",
    ],
    [
      "非法 LF 值",
      "SF:packages/app/a.ts\nFNF:1\nFNH:1\nLF:1.5\n",
      "LF value",
    ],
    [
      "非法 LH 值",
      "SF:packages/app/a.ts\nFNF:1\nFNH:1\nLF:1\nLH:NaN\n",
      "LH value",
    ],
    [
      "缺少必需计数",
      "SF:packages/app/a.ts\nFNF:1\nFNH:1\nend_of_record\n",
      "missing SF/FNF/FNH/LF/LH",
    ],
    [
      "命中数超过总数",
      "SF:packages/app/a.ts\nFNF:1\nFNH:2\nLF:1\nLH:1\nend_of_record\n",
      "hit count exceeds found count",
    ],
    [
      "重复 SF 记录",
      "SF:packages/app/a.ts\nFNF:1\nFNH:1\nLF:1\nLH:1\nend_of_record\n" +
      "SF:packages/app/a.ts\nFNF:1\nFNH:1\nLF:1\nLH:1\nend_of_record\n",
      "duplicate SF record",
    ],
    [
      "未闭合记录",
      "SF:packages/app/a.ts\nFNF:1\nFNH:1\nLF:1\nLH:1\n",
      "unterminated record",
    ],
    [
      "没有任何 packages/ 记录",
      "SF:scripts/helper.ts\nFNF:1\nFNH:1\nLF:1\nLH:1\nend_of_record\n",
      "lcov reporter output is empty or changed",
    ],
  ])("畸形或缺失 packages/ 的 lcov.info 显式拒绝：%s", (_label: string, lcov: string, expectedError: string) => {
    expect((): void => { parseLcovCoverage(lcov); }).toThrow(expectedError);
  });
});
