/** 测试 `mock.module` 导出键一致性门禁测试。 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { collectMockModuleExportProblems } from "../../scripts/conventions/mockModuleExports";
import { readTypeCheckCompilerOptions } from "../../scripts/conventions/tsProgram";

const PROJECT_ROOT: string = join(import.meta.dir, "..", "..");
const FIXTURE_DIR: string = mkdtempSync(join(tmpdir(), "mock-module-exports-"));
const FIXTURE_DIR_PREFIX: string = `${FIXTURE_DIR}/`;

/**
 * 复用仓库 tsconfig 与只读标准库/第三方声明缓存，避免每条夹具用例重复解析全部 `.d.ts`；
 * 夹具目录内路径不缓存，确保各用例隔离。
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

/** 把夹具写进临时目录并按约定门禁方式建 Program，只对测试文件列表执行检查。 */
async function problemsFor(
  files: Readonly<Record<string, string>>,
  testFileNames?: readonly string[]
): Promise<readonly string[]> {
  const directory: string = mkdtempSync(join(FIXTURE_DIR, "case-"));
  const rootPaths: string[] = [];
  for (const [name, source] of Object.entries(files)) {
    const fullPath: string = join(directory, name);
    await Bun.write(fullPath, source);
    if (!name.startsWith("node_modules/") && (name.endsWith(".ts") || name.endsWith(".tsx"))) {
      rootPaths.push(fullPath);
    }
  }
  const checkedFiles: readonly string[] = testFileNames === undefined
    ? rootPaths
    : testFileNames.map((name: string): string => join(directory, name));
  const program: ts.Program = ts.createProgram({
    rootNames: rootPaths,
    options: COMPILER_OPTIONS,
    host: CACHED_COMPILER_HOST,
    oldProgram: previousProgram,
  });
  previousProgram = program;
  return collectMockModuleExportProblems({
    projectRoot: directory,
    program,
    testFiles: checkedFiles,
  });
}

describe("mock.module 导出键一致性门禁", () => {
  test("本地模块合法导出放行，死键、方法简写死键、块体 return 死键与纯类型导出均报错", async () => {
    const problems: readonly string[] = await problemsFor({
      "inner.ts": [
        "export const reexportedValue: number = 1;",
        "export function realFn(): void {}",
        "",
      ].join("\n"),
      "target.ts": [
        'export { reexportedValue as aliasedValue } from "./inner";',
        'export type { realFn as typeOnlyReexport } from "./inner";',
        "export interface OnlyInterface { readonly id: number }",
        "export type OnlyType = string;",
        "export const liveConst: number = 42;",
        "export function liveMethod(): number { return 1; }",
        "export default class DefaultClass {}",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { mock } from "bun:test";',
        "const liveConst = 1;",
        'mock.module("./target", () => ({',
        "  liveConst,",
        "  aliasedValue: 2,",
        "  liveMethod(): number { return 3; },",
        '  "default": class {},',
        '  ["deadComputed"]: 1,',
        "  deadShorthand: 1,",
        "  deadMethod(): void {},",
        "  OnlyInterface: {},",
        "  OnlyType: 'x',",
        "  typeOnlyReexport: (): void => {},",
        "}));",
        'mock.module("./target", () => {',
        "  const helper = (): { ignored: number } => ({ ignored: 1 });",
        "  void helper;",
        "  return { liveConst, blockDeadKey: 9 };",
        "});",
        "",
      ].join("\n"),
    }, ["a.test.ts"]);

    expect(problems).toEqual([
      'a.test.ts:8:3: mock.module("./target") exports unknown symbol "deadComputed"',
      'a.test.ts:9:3: mock.module("./target") exports unknown symbol "deadShorthand"',
      'a.test.ts:10:3: mock.module("./target") exports unknown symbol "deadMethod"',
      'a.test.ts:11:3: mock.module("./target") exports unknown symbol "OnlyInterface"',
      'a.test.ts:12:3: mock.module("./target") exports unknown symbol "OnlyType"',
      'a.test.ts:13:3: mock.module("./target") exports unknown symbol "typeOnlyReexport"',
      'a.test.ts:18:23: mock.module("./target") exports unknown symbol "blockDeadKey"',
    ]);
  });

  test("含 ...spread 展开的工厂跳过展开本身，仍校验同级显式键", async () => {
    const problems: readonly string[] = await problemsFor({
      "target.ts": [
        "export function sendMessage(): void {}",
        "export function deleteMessage(): void {}",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { mock } from "bun:test";',
        'import * as realTarget from "./target";',
        'mock.module("./target", () => ({',
        "  ...realTarget,",
        "  sendMessage: (): void => {},",
        "  sendTypingAction: (): void => {},",
        "}));",
        "",
      ].join("\n"),
    }, ["a.test.ts"]);

    expect(problems).toEqual([
      'a.test.ts:6:3: mock.module("./target") exports unknown symbol "sendTypingAction"',
    ]);
  });

  test("未在测试文件静态 import 的第三方包走 ts.resolveModuleName，合法键放行且死键报错", async () => {
    const problems: readonly string[] = await problemsFor({
      "node_modules/fake-sdk/package.json": JSON.stringify({
        name: "fake-sdk",
        types: "index.d.ts",
      }),
      "node_modules/fake-sdk/index.d.ts": [
        "export default class FakeClient {}",
        "export class ApiError extends Error {}",
        "export interface ClientOptions { readonly key: string }",
        "",
      ].join("\n"),
      "sut.ts": [
        'import FakeClient, { ApiError } from "fake-sdk";',
        "export function makeClient(): unknown { return [FakeClient, ApiError]; }",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { mock } from "bun:test";',
        'mock.module("fake-sdk", () => ({',
        "  default: class {},",
        "  ApiError: class extends Error {},",
        "  removedSdkExport: 1,",
        "}));",
        'const sut = await import("./sut");',
        "void sut;",
        "",
      ].join("\n"),
    }, ["a.test.ts"]);

    expect(problems).toEqual([
      'a.test.ts:5:3: mock.module("fake-sdk") exports unknown symbol "removedSdkExport"',
    ]);
  });

  test("声明为 CommonJS export = 的第三方包允许 default 键与命名空间成员，死键报错", async () => {
    const problems: readonly string[] = await problemsFor({
      "node_modules/cjs-sdk/package.json": JSON.stringify({
        name: "cjs-sdk",
        types: "index.d.ts",
      }),
      "node_modules/cjs-sdk/index.d.ts": [
        "declare function cjsSdk(): void;",
        "declare namespace cjsSdk {",
        "  const version: string;",
        "}",
        "export = cjsSdk;",
        "",
      ].join("\n"),
      "sut.ts": [
        'import cjsSdk from "cjs-sdk";',
        "export function run(): void { cjsSdk(); }",
        "",
      ].join("\n"),
      "a.test.ts": [
        'import { mock } from "bun:test";',
        'mock.module("cjs-sdk", () => ({',
        "  default: (): void => {},",
        '  version: "1",',
        "  removedCjsExport: 1,",
        "}));",
        'const sut = await import("./sut");',
        "void sut;",
        "",
      ].join("\n"),
    }, ["a.test.ts"]);

    expect(problems).toEqual([
      'a.test.ts:5:3: mock.module("cjs-sdk") exports unknown symbol "removedCjsExport"',
    ]);
  });

  test("node:* 与 bun:* 内建模块经环境模块表解析，合法键放行且死键报错", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { mock } from "bun:test";',
        'import * as realFs from "node:fs";',
        'mock.module("node:fs", () => ({',
        "  ...realFs,",
        "  openSync: (): number => 1,",
        "  nonExistentFsSync: (): void => {},",
        "}));",
        'mock.module("node:fs/promises", () => ({',
        "  open: async (): Promise<void> => {},",
        "  nonExistentFsAsync: async (): Promise<void> => {},",
        "}));",
        'mock.module("bun:sqlite", () => ({',
        "  Database: class {},",
        "  removedSqliteSymbol: true,",
        "}));",
        "",
      ].join("\n"),
    }, ["a.test.ts"]);

    expect(problems).toEqual([
      'a.test.ts:6:3: mock.module("node:fs") exports unknown symbol "nonExistentFsSync"',
      'a.test.ts:10:3: mock.module("node:fs/promises") exports unknown symbol "nonExistentFsAsync"',
      'a.test.ts:14:3: mock.module("bun:sqlite") exports unknown symbol "removedSqliteSymbol"',
    ]);
  });

  test("动态路径与非对象字面量工厂（辅助函数、函数引用、变量标识符、动态计算键）直接跳过", async () => {
    const problems: readonly string[] = await problemsFor({
      "target.ts": "export const ok: number = 1;\n",
      "a.test.ts": [
        'import { mock } from "bun:test";',
        'const prefix: string = ".";',
        'const dynamicPath: string = "./target";',
        'const dynamicKey: string = "anything";',
        "const stubFactory = (): Record<string, unknown> => ({ arbitrary: 1 });",
        "const existingObj: Record<string, unknown> = { arbitrary: 2 };",
        "function helperStub(overrides: Record<string, unknown>): Record<string, unknown> { return overrides; }",
        "mock.module(`${prefix}/target`, () => ({ unknownOnDynamicTemplate: 1 }));",
        "mock.module(dynamicPath, () => ({ unknownOnDynamicIdentifier: 1 }));",
        'mock.module("./target", () => helperStub({ unknownInsideHelper: 1 }));',
        'mock.module("./target", () => existingObj);',
        'mock.module("./target", stubFactory);',
        'mock.module("./target", () => { return existingObj; });',
        'mock.module("./target", () => ({ ok: 2, [dynamicKey]: 3 }));',
        "",
      ].join("\n"),
    }, ["a.test.ts"]);

    expect(problems).toEqual([]);
  });

  test("指向不存在模块的静态 mock.module 报错", async () => {
    const problems: readonly string[] = await problemsFor({
      "a.test.ts": [
        'import { mock } from "bun:test";',
        'mock.module("./doesNotExist", () => ({ stale: 1 }));',
        "",
      ].join("\n"),
    }, ["a.test.ts"]);

    expect(problems).toEqual([
      'a.test.ts:2:1: mock.module("./doesNotExist") target module could not be resolved',
    ]);
  });
});
