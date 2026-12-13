/** `bun test --coverage` 输出摘要与 `packages/<domain>/` 分目录覆盖率解析器单元测试。 */
import { describe, expect, test } from "bun:test";
import {
  parseCoverageSummary,
  parsePackageDirectoryCoverage,
} from "../../scripts/coverageSummary";

describe("coverage summary parser", () => {
  test("同时解析测试摘要、千位断言数与覆盖率合计", () => {
    const output: string = `
      96,187 expect() calls
      Ran 2805 tests across 286 files. [12.34s]
      All files | 95.77 | 97.20 | 100.00
    `;

    expect(parseCoverageSummary(output)).toEqual({
      tests: 2_805,
      files: 286,
      expectCalls: 96_187,
      functionPercent: 95.77,
      linePercent: 97.2,
    });
  });

  test("stdout 与 stderr 拼接顺序不影响解析", () => {
    const output: string =
      "All files | 90 | 91 |\n" +
      "Ran 12 tests across 3 files.\n" +
      "44 expect() calls\n";

    expect(parseCoverageSummary(output)).toEqual({
      tests: 12,
      files: 3,
      expectCalls: 44,
      functionPercent: 90,
      linePercent: 91,
    });
  });

  test.each([
    [
      "缺少 Ran 摘要行",
      "All files | 95.77 | 97.20 |\n96,187 expect() calls\n",
    ],
    [
      "缺少测试数（tests）",
      "All files | 95.77 | 97.20 |\n96,187 expect() calls\nRan  tests across 286 files.\n",
    ],
    [
      "缺少测试文件数（files）",
      "All files | 95.77 | 97.20 |\n96,187 expect() calls\nRan 2805 tests across  files.\n",
    ],
    [
      "缺少 expect() calls 行",
      "All files | 95.77 | 97.20 |\nRan 2805 tests across 286 files.\n",
    ],
    [
      "缺少断言调用计数（expectCalls）",
      "All files | 95.77 | 97.20 |\n expect() calls\nRan 2805 tests across 286 files.\n",
    ],
    [
      "缺少 All files 合计行",
      "96,187 expect() calls\nRan 2805 tests across 286 files.\n",
    ],
    [
      "缺少函数覆盖率（% Funcs）",
      "All files |  | 97.20 |\n96,187 expect() calls\nRan 2805 tests across 286 files.\n",
    ],
    [
      "缺少行覆盖率（% Lines）",
      "All files | 95.77 |  |\n96,187 expect() calls\nRan 2805 tests across 286 files.\n",
    ],
    [
      "函数覆盖率为非数值",
      "All files | NaN | 97.20 |\n96,187 expect() calls\nRan 2805 tests across 286 files.\n",
    ],
    [
      "行覆盖率为非数值",
      "All files | 95.77 | NaN |\n96,187 expect() calls\nRan 2805 tests across 286 files.\n",
    ],
  ])("任一摘要字段缺失或畸形时显式拒绝 reporter 漂移：%s", (_label: string, output: string) => {
    expect((): void => { parseCoverageSummary(output); })
      .toThrow("reporter format changed");
  });
});

describe("package directory coverage parser", () => {
  test("按 packages/<domain>/ 顶层目录聚合均值、忽略非 packages 行、按字典序返回并在表尾分隔线处停止", () => {
    const output: string = [
      "------------|---------|---------|-------------------",
      "File        | % Funcs | % Lines | Uncovered Line #s",
      "------------|---------|---------|-------------------",
      "All files   |   98.00 |   98.00 |",
      " index.ts   |  100.00 |  100.00 |",
      " packages/infra/a.ts |   94.90 |   96.00 | 12",
      " packages/infra/sub/b.ts |   95.10 |   98.00 | 34",
      " packages/app/lifecycle.ts |  100.00 |   97.50 | 8",
      " scripts/perf/ignored.ts |   10.00 |   20.00 | 1-99",
      "------------|---------|---------|-------------------",
      "",
      " packages/fake/afterDivider.ts | 0.00 | 0.00 |",
      "Ran 12 tests across 3 files.",
      "44 expect() calls",
    ].join("\r\n");

    expect(parsePackageDirectoryCoverage(output)).toEqual([
      {
        directory: "packages/app/",
        files: 1,
        functionPercent: 100,
        linePercent: 97.5,
      },
      {
        directory: "packages/infra/",
        files: 2,
        functionPercent: 95,
        linePercent: 97,
      },
    ]);
  });

  test("兼容反斜杠路径并在遇到非表格行时自动结束读取", () => {
    const output: string = [
      "All files | 98.00 | 98.00 |",
      " packages\\libs\\a.ts | 96.00 | 99.00 |",
      "Ran 5 tests across 1 files.",
      "10 expect() calls",
    ].join("\n");

    expect(parsePackageDirectoryCoverage(output)).toEqual([
      {
        directory: "packages/libs/",
        files: 1,
        functionPercent: 96,
        linePercent: 99,
      },
    ]);
  });

  test("FORCE_COLOR=1 产生 ANSI 着色序列时摘要与分目录覆盖率均正常解析", () => {
    const colored: string = [
      "\u001b[2m------------|---------|---------|-------------------\u001b[0m",
      "\u001b[1mFile        | % Funcs | % Lines | Uncovered Line #s\u001b[0m",
      "\u001b[2m------------|---------|---------|-------------------\u001b[0m",
      "\u001b[1mAll files\u001b[0m   | \u001b[32m  98.25\u001b[0m | \u001b[32m  98.75\u001b[0m |",
      " \u001b[36mpackages/app/lifecycle.ts\u001b[0m | \u001b[32m 100.00\u001b[0m | \u001b[32m  97.50\u001b[0m | 12",
      " \u001b[36mpackages/infra/diskIO.ts\u001b[0m  | \u001b[33m  95.00\u001b[0m | \u001b[32m  99.00\u001b[0m | 8",
      "\u001b[2m------------|---------|---------|-------------------\u001b[0m",
      "",
      "\u001b[32m 123 pass\u001b[0m",
      " \u001b[1m1,234\u001b[0m expect() calls",
      "Ran \u001b[1m123\u001b[0m tests across \u001b[1m12\u001b[0m files. [1.23s]",
    ].join("\n");

    expect(parseCoverageSummary(colored)).toEqual({
      tests: 123,
      files: 12,
      expectCalls: 1_234,
      functionPercent: 98.25,
      linePercent: 98.75,
    });
    expect(parsePackageDirectoryCoverage(colored)).toEqual([
      {
        directory: "packages/app/",
        files: 1,
        functionPercent: 100,
        linePercent: 97.5,
      },
      {
        directory: "packages/infra/",
        files: 1,
        functionPercent: 95,
        linePercent: 99,
      },
    ]);
  });

  test.each([
    [
      "缺少 All files 合计行",
      " packages/app/a.ts | 100.00 | 100.00 |\n",
    ],
    [
      "All files 后没有任何文件行",
      "All files | 100.00 | 100.00 |",
    ],
    [
      "表内单行格式漂移",
      "All files | 100.00 | 100.00 |\n packages/app/a.ts | bad | 100.00 |\n",
    ],
    [
      "表内单行超过两位小数（防止 94.996 四舍五入跨过 95.00%）",
      "All files | 100.00 | 100.00 |\n packages/app/a.ts | 94.996 | 100.00 |\n",
    ],
    [
      "表内单行缺少两位小数",
      "All files | 100.00 | 100.00 |\n packages/app/a.ts | 95 | 100.00 |\n",
    ],
    [
      "覆盖率表中没有任何 packages/<domain>/ 行",
      "All files | 100.00 | 100.00 |\n index.ts | 100.00 | 100.00 |\n scripts/utf8.ts | 100.00 | 100.00 |\n",
    ],
  ])("逐文件覆盖率表缺失或格式漂移时显式拒绝：%s", (_label: string, output: string) => {
    expect((): void => { parsePackageDirectoryCoverage(output); })
      .toThrow("reporter format changed");
  });
});
