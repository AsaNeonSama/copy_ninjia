/**
 * `scripts/perf/hotPaths.ts` 异步场景采样驱动（`sampleScenarioAsync`）单测：
 * 验证带 `resetBeforeSample: true` 的异步场景在正式采样阶段仅由 `beginSample()`
 * 在计时窗外执行一次 `reset`/`prepare`，不会在计时窗内二次重置。
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHotPathGateFixture,
  hotPathGateChildEnvironment,
} from "../../scripts/perf/hotPaths/gateFixture";
import type { HotPathGateFixture } from "../../scripts/perf/hotPaths/gateFixture";
import { createRuntimeRoot, removeMockPath } from "../../scripts/perf/fullSuite/mockRoot";
import { removeCreatedPerformanceMockRootAfterAll } from "../helpers/performanceMockRoot";

removeCreatedPerformanceMockRootAfterAll();

interface SyntheticAsyncRunOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly events: readonly string[];
}

/**
 * 在隔离 `performance/` 根内以 `--preload` 替换场景注册表与采样摘要并运行真实
 * `scripts/perf/hotPaths.ts`，采集 `reset`/`prepare`/`run` 完整调用序列。
 *
 * @param extraArgs 传给 `hotPaths.ts` 的附加命令行参数（如 `["--profile"]`）。
 * @returns 子进程退出码、标准输出/错误与完整生命周期事件序列。
 */
async function runSyntheticAsyncHotPath(
  extraArgs: readonly string[] = []
): Promise<SyntheticAsyncRunOutcome> {
  const tempDir: string = mkdtempSync(join(tmpdir(), "hot-path-async-sampling-"));
  let fixture: HotPathGateFixture | null = null;
  try {
    const eventsPath: string = join(tempDir, "events.json");
    const preloadPath: string = join(tempDir, "preload.ts");
    const registryContents: string = [
      `const eventsPath: string = ${JSON.stringify(eventsPath)};`,
      "const events: string[] = [];",
      "let flushed: boolean = false;",
      'process.on("beforeExit", (): void => {',
      "  if (flushed) return;",
      "  flushed = true;",
      "  void Bun.write(eventsPath, JSON.stringify(events));",
      "});",
      'export const REGISTERED_SCENARIO_NAMES: readonly string[] = ["cooldown-hit"];',
      'export function isRegisteredScenarioName(value: string | undefined): boolean { return value === "cooldown-hit"; }',
      "export function createScenario(): {",
      "  iterations: number;",
      "  warmupIterations: number;",
      "  resetBeforeSample: boolean;",
      "  profileRequiresOptimizedJit: boolean;",
      "  reset: () => void;",
      "  prepare: () => void;",
      "  run: (iterations: number) => Promise<number>;",
      "} {",
      "  return {",
      "    iterations: 4,",
      "    warmupIterations: 4,",
      "    resetBeforeSample: true,",
      "    profileRequiresOptimizedJit: false,",
      '    reset(): void { events.push("reset"); },',
      '    prepare(): void { events.push("prepare"); },',
      "    async run(iterations: number): Promise<number> {",
      '      events.push("run");',
      "      await Promise.resolve();",
      "      return iterations;",
      "    },",
      "  };",
      "}",
    ].join("\n");
    const profileSummaryContents: string = `
      export function summarizeHotPathSamplingProfile() {
        return { totalSamples: 1, llintPercent: 100, baselinePercent: 0, dfgPercent: 0, ftlPercent: 0 };
      }
    `;
    const preloadSource: string = [
      "Bun.plugin({",
      '  name: "synthetic-async-reset-scenario",',
      "  setup(build): void {",
      "    build.onLoad(",
      "      { filter: /scripts\\/perf\\/hotPaths\\/scenarioRegistry\\.ts$/ },",
      `      (): { readonly loader: "ts"; readonly contents: string } => ({`,
      '        loader: "ts",',
      `        contents: ${JSON.stringify(registryContents)},`,
      "      })",
      "    );",
      "    build.onLoad(",
      "      { filter: /scripts\\/perf\\/hotPaths\\/profileSummary\\.ts$/ },",
      `      () => ({ loader: "ts", contents: ${JSON.stringify(profileSummaryContents)} })`,
      "    );",
      "  },",
      "});",
    ].join("\n");
    await Bun.write(preloadPath, `${preloadSource}\n`);

    fixture = await createHotPathGateFixture();
    const runtimeRoot: string = createRuntimeRoot(fixture.runRoot);
    const hotPathsScript: string = join(import.meta.dir, "..", "..", "scripts", "perf", "hotPaths.ts");
    const child: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn(
      [Bun.argv[0]!, "--preload", preloadPath, hotPathsScript, "cooldown-hit", ...extraArgs],
      {
        env: hotPathGateChildEnvironment(fixture, runtimeRoot),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    const stdoutPromise: Promise<string> = child.stdout.text();
    const stderrPromise: Promise<string> = child.stderr.text();
    const exitCode: number = await child.exited;
    const stdout: string = await stdoutPromise;
    const stderr: string = await stderrPromise;
    const events: readonly string[] = await Bun.file(eventsPath).exists()
      ? (await Bun.file(eventsPath).json()) as readonly string[]
      : [];
    return { exitCode, stdout, stderr, events };
  } finally {
    if (fixture !== null) removeMockPath(fixture.runRoot);
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe("hotPaths 异步场景采样驱动（resetBeforeSample）", (): void => {
  test("retained 模式下每个异步样本仅在 beginSample 执行一次 reset 与 prepare", async (): Promise<void> => {
    const outcome: SyntheticAsyncRunOutcome = await runSyntheticAsyncHotPath();
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stderr).toBe("");
    const result = JSON.parse(outcome.stdout) as {
      readonly measurementMode: string;
      readonly samplesNsPerOp: readonly number[];
      readonly checksum: number;
    };
    expect(result.measurementMode).toBe("retained");
    const cycleCount: number = result.samplesNsPerOp.length + 1;
    expect(cycleCount).toBeGreaterThan(1);
    // 1 轮预热 + 全部正式样本，每轮返回夹具的 iterations（4）。
    expect(result.checksum).toBe(4 * cycleCount);
    // 1 轮预热 + 全部正式样本各 1 次 (reset, prepare, run)，结束后再执行 1 次收尾 reset。
    const expectedCycle: readonly string[] = ["reset", "prepare", "run"];
    expect(outcome.events).toEqual([
      ...Array.from({ length: cycleCount }, (): readonly string[] => expectedCycle).flat(),
      "reset",
    ]);
  });

  test("--profile 模式下异步采样同样不重复调用 reset 与 prepare", async (): Promise<void> => {
    const outcome: SyntheticAsyncRunOutcome = await runSyntheticAsyncHotPath(["--profile"]);
    expect(outcome.exitCode, outcome.stderr).toBe(0);
    const result = JSON.parse(outcome.stdout) as {
      readonly measurementMode: string;
      readonly samplesNsPerOp: readonly number[];
      readonly checksum: number;
    };
    expect(result.measurementMode).toBe("steadyProfile");
    const cycleCount: number = result.samplesNsPerOp.length + 1;
    expect(cycleCount).toBeGreaterThan(1);
    expect(result.checksum).toBe(4 * cycleCount);
    const expectedCycle: readonly string[] = ["reset", "prepare", "run"];
    expect(outcome.events).toEqual([
      ...Array.from({ length: cycleCount }, (): readonly string[] => expectedCycle).flat(),
      "reset",
    ]);
  });
});
