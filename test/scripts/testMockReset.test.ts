/** 测试套件可变 mock 清理钩子与顶层 `spyOn` 还原门禁测试。 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { readTypeCheckCompilerOptions } from "../../scripts/conventions/sourceAnalysis";
import { collectMockResetProblems } from "../../scripts/conventions/testMockReset";

const PROJECT_ROOT: string = join(import.meta.dir, "..", "..");
const FIXTURE_DIR: string = mkdtempSync(join(tmpdir(), "test-mock-reset-"));
const FIXTURE_DIR_PREFIX: string = `${FIXTURE_DIR}/`;

/**
 * 复用仓库 tsconfig 与只读声明文件（`lib.*.d.ts`、`node_modules/**`）的 AST 及文件系统查询缓存，
 * 避免每条夹具用例重复解析全部标准库与第三方 `.d.ts`。夹具目录内路径不缓存，确保各用例完全隔离。
 */
const COMPILER_OPTIONS: ts.CompilerOptions = readTypeCheckCompilerOptions(PROJECT_ROOT);
const BASE_HOST: ts.CompilerHost = ts.createCompilerHost(COMPILER_OPTIONS);
const LIB_SOURCE_CACHE: Map<string, ts.SourceFile | undefined> = new Map<string, ts.SourceFile | undefined>();
const LIB_FILE_EXISTS_CACHE: Map<string, boolean> = new Map<string, boolean>();
const LIB_DIR_EXISTS_CACHE: Map<string, boolean> = new Map<string, boolean>();
const CACHED_COMPILER_HOST: ts.CompilerHost = {
  ...BASE_HOST,
  getSourceFile(
    ...args: Parameters<ts.CompilerHost["getSourceFile"]>
  ): ts.SourceFile | undefined {
    const [fileName, , , shouldCreateNewSourceFile]: Parameters<ts.CompilerHost["getSourceFile"]> = args;
    if (fileName.startsWith(FIXTURE_DIR_PREFIX) || shouldCreateNewSourceFile === true) {
      return BASE_HOST.getSourceFile(...args);
    }
    if (LIB_SOURCE_CACHE.has(fileName)) return LIB_SOURCE_CACHE.get(fileName);
    const loaded: ts.SourceFile | undefined = BASE_HOST.getSourceFile(...args);
    LIB_SOURCE_CACHE.set(fileName, loaded);
    return loaded;
  },
  fileExists(fileName: string): boolean {
    if (fileName.startsWith(FIXTURE_DIR_PREFIX)) return BASE_HOST.fileExists(fileName);
    const cached: boolean | undefined = LIB_FILE_EXISTS_CACHE.get(fileName);
    if (cached !== undefined) return cached;
    const exists: boolean = BASE_HOST.fileExists(fileName);
    LIB_FILE_EXISTS_CACHE.set(fileName, exists);
    return exists;
  },
  directoryExists: BASE_HOST.directoryExists === undefined
    ? undefined
    : (directoryName: string): boolean => {
      if (directoryName.startsWith(FIXTURE_DIR_PREFIX) || directoryName === FIXTURE_DIR) {
        return BASE_HOST.directoryExists!(directoryName);
      }
      const cached: boolean | undefined = LIB_DIR_EXISTS_CACHE.get(directoryName);
      if (cached !== undefined) return cached;
      const exists: boolean = BASE_HOST.directoryExists!(directoryName);
      LIB_DIR_EXISTS_CACHE.set(directoryName, exists);
      return exists;
    },
};
let previousProgram: ts.Program | undefined;

afterAll((): void => {
  rmSync(FIXTURE_DIR, { recursive: true, force: true });
});

/** 把夹具写进临时目录，以 test/ 门禁同样的方式建 program，返回报出的问题。 */
async function problemsFor(files: Readonly<Record<string, string>>): Promise<readonly string[]> {
  const directory: string = mkdtempSync(join(FIXTURE_DIR, "case-"));
  const paths: string[] = [];
  for (const [name, source] of Object.entries(files)) {
    const path: string = join(directory, name);
    await Bun.write(path, source);
    paths.push(path);
  }
  const program: ts.Program = ts.createProgram({
    rootNames: paths,
    options: COMPILER_OPTIONS,
    host: CACHED_COMPILER_HOST,
    oldProgram: previousProgram,
  });
  previousProgram = program;
  return collectMockResetProblems({
    projectRoot: directory,
    program,
    testFiles: paths,
  });
}

describe("排过 Once 的替身必须用 mockReset 复位", () => {
  test("复位钩子只做 mockClear 时报出钩子与 Once 两处位置", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { beforeEach, mock, test } from "bun:test";',
        "const send = mock((): number => 1);",
        "beforeEach(() => { send.mockClear(); });",
        'test("x", () => { send.mockReturnValueOnce(2); });',
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      "a.test.ts:3:20: send is reset with mockClear() but queues *Once values (a.test.ts:4:19); " +
      "reset it with mockReset() and reinstall its default implementation",
    ]);
  });

  test("命名空间成员形式的生命周期钩子（bunTest.beforeEach）同样计入复位钩子", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import * as bunTest from "bun:test";',
        "const send = bunTest.mock((): number => 1);",
        "bunTest.beforeEach(() => { send.mockClear(); });",
        'bunTest.test("x", () => { send.mockReturnValueOnce(2); });',
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      "a.test.ts:3:28: send is reset with mockClear() but queues *Once values (a.test.ts:4:27); " +
      "reset it with mockReset() and reinstall its default implementation",
    ]);
  });

  test("mockReset 后装回默认实现、只清调用记录却从不排 Once、用例中途清调用记录，都放行", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { beforeEach, mock, test } from "bun:test";',
        "function sendStub(): number { return 1; }",
        "const send = mock(sendStub);",
        "const log = mock((): void => {});",
        "const read = mock((): number => 0);",
        "beforeEach(() => {",
        "  send.mockReset();",
        "  send.mockImplementation(sendStub);",
        "  log.mockClear();",
        "});",
        'test("x", () => {',
        "  send.mockReturnValueOnce(2);",
        "  read.mockClear();",
        "});",
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([]);
  });

  test("for...of 数组里的替身逐个归到声明；只报排过 Once 的那个", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { beforeEach, mock, test } from "bun:test";',
        "const send = mock((): number => 1);",
        "const log = mock((): void => {});",
        "beforeEach(() => { for (const mocked of [send, log]) mocked.mockClear(); });",
        'test("x", () => { send.mockReturnValueOnce(2); });',
        "",
      ].join("\n"),
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith("a.test.ts:4:54: send is reset with mockClear()");
  });

  test("跨文件：钩子调用 harness 的复位函数，Once 经 await import() 解构的替身排入", async () => {
    const problems: readonly string[] = await problemsFor({
      "harness.ts": [
        'import { mock } from "bun:test";',
        "export const send = mock((): number => 1);",
        "export function resetHarness(): void { send.mockClear(); }",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { beforeEach, test } from "bun:test";',
        'const { send, resetHarness } = await import("./harness");',
        "beforeEach(resetHarness);",
        'test("x", () => { send.mockReturnValueOnce(2); });',
        "",
      ].join("\n"),
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith("harness.ts:3:40: send is reset with mockClear()");
  });

  test("harness 对象属性按属性声明归并", async () => {
    const problems: readonly string[] = await problemsFor({
      "harness.ts": [
        'import { mock } from "bun:test";',
        "export const harness = { send: mock((): number => 1) };",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { beforeEach, test } from "bun:test";',
        'import { harness } from "./harness";',
        "beforeEach(() => { harness.send.mockClear(); });",
        'test("x", () => { harness.send.mockImplementationOnce((): number => 2); });',
        "",
      ].join("\n"),
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith("a.test.ts:3:20: send is reset with mockClear()");
  });

  test("对象字面量 fixture 简写/别名属性追踪到底层 mock 声明，并拦截未复位的共享 mock 改写", async () => {
    const problems: readonly string[] = await problemsFor({
      "fixture.ts": [
        'import { beforeEach, mock } from "bun:test";',
        "const loadState = mock(async (): Promise<void> => {});",
        "const abortActive = mock((): number => 0);",
        "const orphanedOnce = mock((): number => 1);",
        "export function installHooks(): void {",
        "  beforeEach(() => { loadState.mockClear(); abortActive.mockClear(); });",
        "}",
        "export const fixture = { loadState, abort: abortActive, orphanedOnce };",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { test } from "bun:test";',
        'import { fixture, installHooks } from "./fixture";',
        "installHooks();",
        'test("x", () => {',
        "  fixture.loadState.mockRejectedValueOnce(new Error('boom'));",
        "  fixture.abort.mockImplementation((): number => 2);",
        "  fixture.orphanedOnce.mockReturnValueOnce(9);",
        "});",
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      "a.test.ts:6:3: shared mock abortActive is mutated via mockImplementation() without mockReset() or default reinstall in beforeEach/afterEach",
      "a.test.ts:7:3: shared mock orphanedOnce queues *Once values without mockReset() in beforeEach/afterEach; reset it with mockReset() and reinstall its default implementation",
      "fixture.ts:6:22: loadState is reset with mockClear() but queues *Once values (a.test.ts:5:3); reset it with mockReset() and reinstall its default implementation",
    ]);
  });

  test("afterEach 与 beforeAll 同样算复位钩子，钩子经多层函数调用到的 mockClear 也算", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { afterEach, beforeAll, mock, test } from "bun:test";',
        "const send = mock((): number => 1);",
        "const read = mock((): number => 0);",
        "function clearInner(): void { send.mockClear(); }",
        "function clearOuter(): void { clearInner(); }",
        "afterEach(() => { clearOuter(); });",
        "beforeAll(() => { read.mockClear(); });",
        'test("x", () => { send.mockReturnValueOnce(2); read.mockResolvedValueOnce(3); });',
        "",
      ].join("\n"),
    });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toStartWith("a.test.ts:4:31: send is reset with mockClear()");
    expect(problems[1]).toStartWith("a.test.ts:7:19: read is reset with mockClear()");
  });
});

/**
 * 拼出套件级 spyOn 未恢复的诊断文案（与 scripts/conventions/testSpyRestore.ts 的输出逐字一致）。
 * @param location `文件:行:列` 位置前缀。
 * @param origin 监听创建位置。
 * @param label 绑定变量名或 `spyOn(...)`。
 * @returns 完整诊断文案。
 */
function spyProblem(location: string, origin: "top-level" | "beforeAll" | "beforeEach", label: string): string {
  const hooks: string = origin === "beforeEach" ? "afterEach/afterAll" : "afterAll";
  return `${location}: ${origin} ${label} must be restored in ${hooks} of the same or an enclosing suite: ` +
    "call .mockRestore() when spying on a real function, or mock.restore() when the target may already be a mock " +
    "(spyOn then returns that mock and .mockRestore() clears its implementation)";
}

describe("套件级 spyOn 必须在同文件恢复", () => {
  test("顶层与 describe 顶层未恢复的 spyOn（含未绑定变量）都报出准确位置", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { describe, spyOn, test } from "bun:test";',
        "const target = { fn: (): number => 1, other: (): number => 2 };",
        'const s = spyOn(target, "fn");',
        'spyOn(target, "other").mockImplementation((): number => 3);',
        'describe("suite", () => {',
        '  const nestedTop = spyOn(target, "fn");',
        '  test("ok", () => { s(); nestedTop(); });',
        "});",
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      spyProblem("a.test.ts:3:11", "top-level", "s"),
      spyProblem("a.test.ts:4:1", "top-level", "spyOn(...)"),
      spyProblem("a.test.ts:6:21", "top-level", "nestedTop"),
    ]);
  });

  test("只在 beforeEach 调 mockClear 或在无关辅助函数调 mockRestore 仍算未按规恢复", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { beforeEach, spyOn, test } from "bun:test";',
        "const target = { fn: (): number => 1 };",
        'const s = spyOn(target, "fn");',
        "beforeEach(() => { s.mockClear(); });",
        "function unusedHelper(): void { s.mockRestore(); }",
        'test("ok", () => { s(); unusedHelper(); });',
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      spyProblem("a.test.ts:3:11", "top-level", "s"),
    ]);
  });

  test("顶层 spyOn 在同文件 afterAll（含数组循环与传递辅助函数）恢复，与用例内局部 spyOn 均放行", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { afterAll, describe, spyOn, test } from "bun:test";',
        "const target = { a: (): number => 1, b: (): number => 2, c: (): number => 3 };",
        'const spyA = spyOn(target, "a");',
        'const spyB = spyOn(target, "b");',
        "function restoreB(): void { spyB.mockRestore(); }",
        'describe("suite", () => {',
        '  const spyC = spyOn(target, "c");',
        "  afterAll(() => { for (const entry of [spyC]) entry.mockRestore(); });",
        "});",
        "afterAll(() => { spyA.mockRestore(); restoreB(); });",
        'test("local spy exempt", () => {',
        "  const local = { run: (): number => 4 };",
        '  spyOn(local, "run");',
        "});",
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([]);
  });

  test("识别柯里化 describe.each/skipIf、jest.spyOn 与字符串属性名解构", async () => {
    const problems: readonly string[] = await problemsFor({
      "helper.ts": [
        'import { mock } from "bun:test";',
        "export const send = mock((): number => 1);",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { beforeEach, describe, jest, test } from "bun:test";',
        "const target = { fn: (): number => 1 };",
        'describe.each([[1]])("row %d", () => {',
        '  const s = jest.spyOn(target, "fn");',
        '  test("unrestored", () => { s(); });',
        "});",
        'describe.skipIf(false)("skipped", () => {',
        '  const s2 = jest.spyOn(target, "fn");',
        '  test("unrestored2", () => { s2(); });',
        "});",
        'test("literal binding", async () => {',
        '  const { "send": aliased } = await import("./helper");',
        "  aliased.mockReturnValueOnce(2);",
        "});",
        "beforeEach(async () => {",
        '  const { "send": aliased } = await import("./helper");',
        "  aliased.mockClear();",
        "});",
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      "a.test.ts:17:3: send is reset with mockClear() but queues *Once values (a.test.ts:13:3); reset it with mockReset() and reinstall its default implementation",
      spyProblem("a.test.ts:4:13", "top-level", "s"),
      spyProblem("a.test.ts:8:14", "top-level", "s2"),
    ]);
  });

  test("mock.restore() 可恢复同作用域顶层 spyOn，子 describe 钩子不能替模块顶层恢复，非 .test 辅助文件顶层 spyOn 同样受检", async () => {
    const problems: readonly string[] = await problemsFor({
      "sharedHelper.ts": [
        'import { spyOn } from "bun:test";',
        "const target = { leaked: (): number => 1 };",
        'export const leakedSpy = spyOn(target, "leaked");',
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { afterAll, describe, mock, spyOn, test } from "bun:test";',
        "const target = { top: (): number => 1, ok: (): number => 2 };",
        'const topSpy = spyOn(target, "top");',
        'describe("nested", () => {',
        "  afterAll(() => { topSpy.mockRestore(); });",
        '  const okSpy = spyOn(target, "ok");',
        "  afterAll(() => { mock.restore(); });",
        '  test("use", () => { okSpy(); });',
        "});",
        'test("use top", () => { topSpy(); });',
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      spyProblem("a.test.ts:3:16", "top-level", "topSpy"),
      spyProblem("sharedHelper.ts:3:26", "top-level", "leakedSpy"),
    ]);
  });

  test("顶层与 beforeAll 创建的监听只在 afterEach 还原时报出：第一个用例后监听就被撤掉", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { afterEach, beforeAll, spyOn, test } from "bun:test";',
        "const target = { top: (): number => 1, setup: (): number => 2 };",
        'const topSpy = spyOn(target, "top");',
        "let setupSpy: ReturnType<typeof spyOn> | undefined;",
        'beforeAll(() => { setupSpy = spyOn(target, "setup"); });',
        "afterEach(() => { topSpy.mockRestore(); setupSpy?.mockRestore(); });",
        'test("use", () => { topSpy(); });',
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      spyProblem("a.test.ts:3:16", "top-level", "topSpy"),
      spyProblem("a.test.ts:5:30", "beforeAll", "setupSpy"),
    ]);
  });

  test("准备钩子引用的具名函数与 test/ 辅助函数里的监听同样受检，同一钩子内创建并还原的监听放行", async () => {
    const problems: readonly string[] = await problemsFor({
      "spyHelper.ts": [
        'import { spyOn } from "bun:test";',
        "export function installHelperSpy(target: { h: () => number }): void {",
        '  spyOn(target, "h");',
        "}",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { afterEach, beforeEach, describe, spyOn, test } from "bun:test";',
        'import { installHelperSpy } from "./spyHelper";',
        "const target = { a: (): number => 1, b: (): number => 2, c: (): number => 3, h: (): number => 4 };",
        "let aSpy: ReturnType<typeof spyOn> | undefined;",
        'function installA(): void { aSpy = spyOn(target, "a"); }',
        'function installB(): void { spyOn(target, "b"); }',
        'describe("restored", () => {',
        "  beforeEach(installA);",
        "  afterEach(() => { aSpy?.mockRestore(); });",
        '  test("use", () => { target.a(); });',
        "});",
        'describe("leaked", () => {',
        "  beforeEach(installB);",
        "  beforeEach(() => { installHelperSpy(target); });",
        '  test("use", () => { target.b(); });',
        "});",
        'describe("setup-only", () => {',
        "  beforeEach(() => {",
        '    const quiet = spyOn(target, "c");',
        "    target.c();",
        "    quiet.mockRestore();",
        "  });",
        '  test("use", () => { target.c(); });',
        "});",
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      spyProblem("a.test.ts:6:29", "beforeEach", "spyOn(...)"),
      spyProblem("spyHelper.ts:3:3", "beforeEach", "spyOn(...)"),
    ]);
  });

  test("beforeEach 创建的监听在 afterEach 或 afterAll 还原（含 jest.restoreAllMocks）放行，未还原时报出", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { afterAll, afterEach, beforeAll, beforeEach, describe, jest, spyOn, test } from "bun:test";',
        "const target = { a: (): number => 1, b: (): number => 2, c: (): number => 3, d: (): number => 4 };",
        'describe("each", () => {',
        '  beforeEach(() => { spyOn(target, "a").mockImplementation((): number => 0); });',
        "  afterEach(() => { jest.restoreAllMocks(); });",
        '  test("use", () => { target.a(); });',
        "});",
        'describe("all", () => {',
        '  beforeAll(() => { spyOn(target, "b"); });',
        '  beforeEach(() => { spyOn(target, "c"); });',
        "  afterAll(() => { jest.restoreAllMocks(); });",
        '  test("use", () => { target.b(); target.c(); });',
        "});",
        'describe("leak", () => {',
        '  beforeEach(() => { spyOn(target, "d"); });',
        '  test("use", () => { target.d(); });',
        "});",
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      spyProblem("a.test.ts:15:22", "beforeEach", "spyOn(...)"),
    ]);
  });

  test("用例内对全局或导入目标 spyOn 必须经 try/finally 或 afterEach 还原（拒绝 afterAll 与 try 前 await），用例局部对象与链式集合追踪放行", async () => {
    const problems: readonly string[] = await problemsFor({
      "dep.ts": [
        "export const dep = { ping: (): number => 1 };",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { afterAll, afterEach, describe, mock, spyOn, test } from "bun:test";',
        'import { dep } from "./dep";',
        'test("unguarded global and imported spies", () => {',
        '  const s1 = spyOn(Date, "now");',
        '  const s2 = spyOn(dep, "ping");',
        "  s1.mockRestore();",
        "  s2.mockRestore();",
        "});",
        'test("guarded by try/finally and local object", () => {',
        '  const s = spyOn(Date, "now");',
        "  const local = { ok: (): number => 1 };",
        '  spyOn(local, "ok");',
        "  try { Date.now(); } finally { s.mockRestore(); }",
        "});",
        'test("await before try/finally leaks on rejection", async () => {',
        '  const s3 = spyOn(Date, "now");',
        "  await Promise.resolve();",
        "  try { Date.now(); } finally { s3.mockRestore(); }",
        "});",
        'describe("tracked by afterEach collection", () => {',
        "  const tracked: { mockRestore(): void }[] = [];",
        "  afterEach(() => { while (tracked.length > 0) tracked.pop()?.mockRestore(); });",
        '  test("pushed including chained mockReturnValue", () => {',
        '    const s = spyOn(dep, "ping");',
        "    tracked.push(s);",
        '    tracked.push(spyOn(Date, "now").mockReturnValue(123));',
        "  });",
        "});",
        'describe("afterAll does not protect test-local spy", () => {',
        "  afterAll(() => { mock.restore(); });",
        '  test("leaks to sibling", () => {',
        '    const s4 = spyOn(Date, "now");',
        "    s4.mockReturnValue(1);",
        "  });",
        "});",
        "",
      ].join("\n"),
    });
    expect(problems).toEqual([
      "a.test.ts:16:14: test-local s3 spies on a shared/global target without try/finally or afterEach restoration: wrap it in try/finally calling .mockRestore(), or restore it in afterEach",
      "a.test.ts:32:16: test-local s4 spies on a shared/global target without try/finally or afterEach restoration: wrap it in try/finally calling .mockRestore(), or restore it in afterEach",
      "a.test.ts:4:14: test-local s1 spies on a shared/global target without try/finally or afterEach restoration: wrap it in try/finally calling .mockRestore(), or restore it in afterEach",
      "a.test.ts:5:14: test-local s2 spies on a shared/global target without try/finally or afterEach restoration: wrap it in try/finally calling .mockRestore(), or restore it in afterEach",
    ]);
  });
});
