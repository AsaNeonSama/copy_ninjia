/**
 * `test:fault-injection` 清单门禁：FAULT_INJECTION_TESTS 是这套套件的唯一权威。判据：真实仓库现状干净、声明路径存在且不重复、
 * 使用受约束边界的用例已登记（含 `await import()` 形态）、限定导出的边界只在取用这些导出或无法确定取用范围时要求登记、
 * 边界自身改名或删除时立即报错。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  FAULT_INJECTION_BOUNDARIES as REGISTRY_FAULT_INJECTION_BOUNDARIES,
  FAULT_INJECTION_TESTS as REGISTRY_FAULT_INJECTION_TESTS,
} from "../../scripts/conventions/faultInjectionRegistry";
import {
  collectFaultInjectionSuiteProblems,
  FAULT_INJECTION_BOUNDARIES,
  FAULT_INJECTION_TESTS,
} from "../../scripts/conventions/faultInjectionSuite";
import { ACTIVE_COLD_MIGRATION_EDGES } from "../../scripts/migrations/active";

const roots: string[] = [];

interface FixtureOptions {
  /** 传给门禁的清单路径。 */
  readonly listed?: readonly string[];
  /** 额外写出的用例文件：路径 -> 文件内容。 */
  readonly tests?: Readonly<Record<string, string>>;
  /** 不写出的 harness 基名，用于覆盖「harness 改名」那条。 */
  readonly omitHarnesses?: readonly string[];
}

/** 在临时根写出 harness 与用例文件，再按 listed 跑门禁。 */
async function problemsFor({
  listed = [],
  tests = {},
  omitHarnesses = [],
}: FixtureOptions = {}): Promise<readonly string[]> {
  const root: string = mkdtempSync(join(tmpdir(), "fault-injection-check-"));
  roots.push(root);
  for (const harness of FAULT_INJECTION_BOUNDARIES) {
    if (omitHarnesses.includes(basename(harness.path, ".ts"))) continue;
    await Bun.write(join(root, harness.path), "export const marker: number = 1;\n");
  }
  for (const [path, source] of Object.entries(tests)) {
    await Bun.write(join(root, path), source);
  }
  return collectFaultInjectionSuiteProblems(root, listed);
}

afterEach((): void => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

describe("fault-injection 清单门禁", (): void => {
  test("faultInjectionSuite 保持与 faultInjectionRegistry 相同的静态清单再导出", (): void => {
    expect(FAULT_INJECTION_TESTS).toBe(REGISTRY_FAULT_INJECTION_TESTS);
    expect(FAULT_INJECTION_BOUNDARIES).toBe(REGISTRY_FAULT_INJECTION_BOUNDARIES);
  });

  test("全部当前冷迁移入口都由同一清单生成故障注入边界", (): void => {
    for (const edge of ACTIVE_COLD_MIGRATION_EDGES) {
      expect(FAULT_INJECTION_BOUNDARIES.some((boundary): boolean => boundary.path === edge.entryPath)).toBeTrue();
    }
  });
  test.each([
    'import { marker } from "../../packages/workers/aiChat/replyDelivery";',
    'const { marker } = await import("../../packages/workers/aiChat/replyDelivery");',
    'export { marker } from "../../packages/workers/aiChat/replyDelivery";',
    'import {} from "../../packages/workers/aiChat/replyDelivery";',
    'export {} from "../../packages/workers/aiChat/replyDelivery";',
    'import marker, { type Shape } from "../../packages/workers/aiChat/replyDelivery";',
    'export { marker, type Shape } from "../../packages/workers/aiChat/replyDelivery";',
  ])("直接使用生产生命周期边界必须登记：%s", async (source) => {
    const path: string = "test/infra/direct.test.ts";
    expect(await problemsFor({ tests: { [path]: source } })).toEqual([
      expect.stringContaining(`${path} uses packages/workers/aiChat/replyDelivery.ts`),
    ]);
  });

  test.each([
    'import type { marker } from "../../packages/workers/aiChat/replyDelivery";',
    'import { type marker } from "../../packages/workers/aiChat/replyDelivery";',
    'export type { marker } from "../../packages/workers/aiChat/replyDelivery";',
    'export { type marker } from "../../packages/workers/aiChat/replyDelivery";',
    'import { marker } from "./support/replyDelivery";',
  ])("纯类型与同名其它模块不扩大专项：%s", async (source) => {
    expect(await problemsFor({ tests: { "test/infra/types.test.ts": source } })).toEqual([]);
  });

  const wholeModuleBoundaries: readonly string[] = FAULT_INJECTION_BOUNDARIES
    .filter((entry): boolean => entry.path.startsWith("packages/") && entry.exports === undefined)
    .map((entry): string => entry.path);

  test.each(wholeModuleBoundaries)("每个整模块生产边界：漏登记失败、补登记通过、纯类型引用不收：%s", async (boundary) => {
    const path: string = "test/unit/boundary.test.ts";
    const specifier: string = `../../${boundary.slice(0, -".ts".length)}`;
    const valueImport: string = `const { marker } = await import("${specifier}");\nexport const used: number = marker;\n`;

    expect(await problemsFor({ tests: { [path]: valueImport } })).toEqual([
      expect.stringContaining(`${path} uses ${boundary}`),
    ]);
    expect(await problemsFor({ listed: [path], tests: { [path]: valueImport } })).toEqual([]);
    expect(await problemsFor({
      tests: { [path]: `import type { marker } from "${specifier}";\nexport type Used = typeof marker;\n` },
    })).toEqual([]);
  });

  test.each([
    'import { drainPendingMessageDeletions } from "../../packages/infra/telegram/actions/messageLifecycle";',
    'import { deleteMessageAfter, flushPendingMessageDeletions as flush } from "../../packages/infra/telegram/actions/messageLifecycle";',
    'import * as lifecycle from "../../packages/infra/telegram/actions/messageLifecycle";\nawait lifecycle.drainPendingMessageDeletions(0);',
    'const lifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");\nlifecycle.flushPendingMessageDeletions();',
    'const lifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");\nawait lifecycle["drainPendingMessageDeletions"](0);',
    'const lifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");\nregister(lifecycle);',
    'const lifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");\nmock.module("x", () => lifecycle);',
    'const { flushPendingMessageDeletions: flush } = await import("../../packages/infra/telegram/actions/messageLifecycle");',
    'const { deleteMessageAfter, ...rest } = await import("../../packages/infra/telegram/actions/messageLifecycle");',
    'export * from "../../packages/infra/telegram/actions/messageLifecycle";',
    'void import("../../packages/infra/telegram/actions/messageLifecycle").then((loaded) => loaded);',
  ])("限定导出的边界：取用停机导出或无法确定取用范围时必须登记：%s", async (source) => {
    const path: string = "test/infra/deletion.test.ts";
    expect(await problemsFor({ tests: { [path]: source } })).toEqual([
      expect.stringContaining(`${path} uses packages/infra/telegram/actions/messageLifecycle.ts`),
    ]);
  });

  test.each([
    'import { deleteMessageWithOutcome, deleteMessageAfter } from "../../packages/infra/telegram/actions/messageLifecycle";',
    'import { resetPendingMessageDeletionsForTest } from "../../packages/infra/telegram/actions/messageLifecycle";',
    'const { deleteMessageWithOutcome } = await import("../../packages/infra/telegram/actions/messageLifecycle");',
    'import "../../packages/infra/telegram/actions/messageLifecycle";',
    'import type { drainPendingMessageDeletions } from "../../packages/infra/telegram/actions/messageLifecycle";',
    'import { type drainPendingMessageDeletions, deleteMessageAfter } from "../../packages/infra/telegram/actions/messageLifecycle";',
    'export { deleteMessageAfter } from "../../packages/infra/telegram/actions/messageLifecycle";',
    'import * as lifecycle from "../../packages/infra/telegram/actions/messageLifecycle";',
    'const lifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");\nmock.module("x", () => ({ ...lifecycle, deleteMessageAfter }));',
    'import * as lifecycle from "../../packages/infra/telegram/actions/messageLifecycle";\nlifecycle.deleteMessageAfter();\ntype Api = typeof lifecycle;',
    'const lifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");\nconst other = { lifecycle: 1 };\nvoid other.lifecycle;',
  ])("限定导出的边界：只取用其它导出时不扩大专项：%s", async (source) => {
    expect(await problemsFor({ tests: { "test/infra/other.test.ts": source } })).toEqual([]);
  });

  test("目录入口按 index.ts 解析：取用停机导出必须登记，只取其它导出不扩大专项", async (): Promise<void> => {
    const path: string = "test/infra/entry.test.ts";
    expect(await problemsFor({
      tests: { [path]: 'import { drainPendingMessageDeletions } from "../../packages/infra/telegram";\n' },
    })).toEqual([
      expect.stringContaining(`${path} uses packages/infra/telegram/index.ts`),
    ]);
    expect(await problemsFor({
      tests: { [path]: 'import { sendMessage } from "../../packages/infra/telegram";\n' },
    })).toEqual([]);
  });

  test("限定导出的叶子边界：漏登记失败，补登记后不再报告", async (): Promise<void> => {
    const path: string = "test/infra/welcome.test.ts";
    const tests: Readonly<Record<string, string>> = {
      [path]: 'const { drainPendingMessageDeletions } = await import("../../packages/infra/telegram/actions/messageLifecycle");\n',
    };
    expect(await problemsFor({ tests })).toEqual([
      expect.stringContaining(`${path} uses packages/infra/telegram/actions/messageLifecycle.ts`),
    ]);
    expect(await problemsFor({ listed: [path], tests })).toEqual([]);
  });

  test("真实仓库的清单已覆盖全部受约束 harness 的使用者", async (): Promise<void> => {
    expect(await collectFaultInjectionSuiteProblems(process.cwd())).toEqual([]);
  });

  test("声明了不存在的路径时失败", async (): Promise<void> => {
    expect(await problemsFor({ listed: ["test/infra/gone.test.ts"] })).toEqual([
      "test:fault-injection lists a file that does not exist: test/infra/gone.test.ts",
    ]);
  });

  test("同一路径声明两次时失败", async (): Promise<void> => {
    const path: string = "test/infra/dup.test.ts";
    expect(await problemsFor({
      listed: [path, path],
      tests: { [path]: "export const marker: number = 1;\n" },
    })).toEqual([
      `test:fault-injection lists ${path} more than once`,
    ]);
  });

  test("静态 import 与 await import 两种 harness 使用形态都必须登记", async (): Promise<void> => {
    const staticPath: string = "test/infra/static.test.ts";
    const dynamicPath: string = "test/workers/antiRaid/dynamic.test.ts";
    expect(await problemsFor({
      listed: [],
      tests: {
        [staticPath]: 'import { marker } from "../helpers/diskIOWorkerHarness";\nexport const used: number = marker;\n',
        [dynamicPath]: 'const { marker } = await import("../../helpers/antiRaidMirrorHarness");\nexport const used: number = marker;\n',
      },
    })).toEqual([
      expect.stringContaining(`${staticPath} uses test/helpers/diskIOWorkerHarness.ts`),
      expect.stringContaining(`${dynamicPath} uses test/helpers/antiRaidMirrorHarness.ts`),
    ]);
  });

  test("已登记的 harness 使用者不再报告", async (): Promise<void> => {
    const path: string = "test/infra/listed.test.ts";
    expect(await problemsFor({
      listed: [path],
      tests: {
        [path]: 'const { marker } = await import("../helpers/blocklistSweepHarness");\nexport const used: number = marker;\n',
      },
    })).toEqual([]);
  });

  test("harness 被改名或删除时判定失败，不静默放过", async (): Promise<void> => {
    expect(await problemsFor({ omitHarnesses: ["lifecycleFixture"] })).toEqual([
      "declared fault-injection boundary does not exist: test/helpers/lifecycleFixture.ts",
    ]);
  });

  test("同名不同目录的模块不算 harness 使用者", async (): Promise<void> => {
    const path: string = "test/infra/lookalike.test.ts";
    expect(await problemsFor({
      listed: [],
      tests: {
        "test/infra/support/diskIOWorkerHarness.ts": "export const marker: number = 2;\n",
        [path]: 'import { marker } from "./support/diskIOWorkerHarness";\nexport const used: number = marker;\n',
      },
    })).toEqual([]);
  });

  test("裸说明符不参与判定", async (): Promise<void> => {
    const path: string = "test/infra/bare.test.ts";
    expect(await problemsFor({
      listed: [],
      tests: {
        [path]: 'import { expect } from "bun:test";\nexport const used: unknown = expect;\n',
      },
    })).toEqual([]);
  });

  test("test 目录缺失时报告而不是抛错", async (): Promise<void> => {
    const root: string = mkdtempSync(join(tmpdir(), "fault-injection-check-"));
    roots.push(root);
    expect(await collectFaultInjectionSuiteProblems(root, [])).toEqual([
      ...FAULT_INJECTION_BOUNDARIES.map((entry): string => `declared fault-injection boundary does not exist: ${entry.path}`),
      "test directory does not exist; the fault-injection suite cannot be verified",
    ]);
  });

  test("空的 test/ 目录存在时不报缺失，test 路径被普通文件占用时仍报缺失", async (): Promise<void> => {
    expect(await problemsFor()).toEqual([]);

    const fileRoot: string = mkdtempSync(join(tmpdir(), "fault-injection-file-"));
    roots.push(fileRoot);
    for (const harness of FAULT_INJECTION_BOUNDARIES) {
      if (harness.path.startsWith("test/")) continue;
      await Bun.write(join(fileRoot, harness.path), "export const marker: number = 1;\n");
    }
    await Bun.write(join(fileRoot, "test"), "not a directory\n");
    expect(await collectFaultInjectionSuiteProblems(fileRoot, [])).toEqual([
      ...FAULT_INJECTION_BOUNDARIES
        .filter((entry): boolean => entry.path.startsWith("test/"))
        .map((entry): string => `declared fault-injection boundary does not exist: ${entry.path}`),
      "test directory does not exist; the fault-injection suite cannot be verified",
    ]);
  });
});
