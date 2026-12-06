/**
 * `scripts/conventions/{tsProgram,astPredicates,jsdocRules}.ts` 拆分模块直测与
 * `sourceAnalysis.ts` / `sourceRules.ts` 兼容重导出一致性单测。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import {
  createTypeCheckProgram,
  parseSourceFile,
  readTypeCheckCompilerOptions,
  sourceFilesUnder,
} from "../../scripts/conventions/tsProgram";
import {
  collectSharedConstantProblems,
  declarationName,
  enclosingFunctionName,
  hasJsDoc,
  isExported,
  isLiteralConstant,
  isObjectFreezeCall,
  isVoidOrNeverReturnType,
  lineOfPosition,
  moduleCacheInitializerKind,
  unwrapParamInterfaceName,
} from "../../scripts/conventions/astPredicates";
import {
  collectCacheJsDocProblems,
  collectFunctionJsDocProblems,
} from "../../scripts/conventions/jsdocRules";
import * as sourceAnalysis from "../../scripts/conventions/sourceAnalysis";
import * as sourceRules from "../../scripts/conventions/sourceRules";

const temporaryRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const root: string = mkdtempSync(join(tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

function parseInline(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

afterEach((): void => {
  for (const root of temporaryRoots.splice(0, temporaryRoots.length)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("tsProgram：tsconfig 读取、Program 构造与 AST 解析缓存", (): void => {
  test("readTypeCheckCompilerOptions 固定开启 noEmit，非法或缺失 tsconfig 时抛错", async (): Promise<void> => {
    const options: ts.CompilerOptions = readTypeCheckCompilerOptions(process.cwd());
    expect(options.noEmit).toBeTrue();

    const emptyRoot: string = makeTempRoot("copy-ninjia-ts-program-empty-");
    expect((): ts.CompilerOptions => readTypeCheckCompilerOptions(emptyRoot)).toThrow();

    const invalidRoot: string = makeTempRoot("copy-ninjia-ts-program-invalid-");
    await Bun.write(join(invalidRoot, "tsconfig.json"), '{"compilerOptions":{"target":"not-a-target"}}\n');
    expect((): ts.CompilerOptions => readTypeCheckCompilerOptions(invalidRoot)).toThrow();
  });

  test("createTypeCheckProgram、sourceFilesUnder 与 parseSourceFile 缓存命中及文本变更失效", async (): Promise<void> => {
    const root: string = makeTempRoot("copy-ninjia-ts-program-");
    mkdirSync(join(root, "sub"), { recursive: true });
    const tsPath: string = join(root, "entry.ts");
    const tsxPath: string = join(root, "sub", "widget.tsx");
    await Bun.write(tsPath, "export const VALUE: number = 1;\n");
    await Bun.write(tsxPath, "export function Widget(): null { return null; }\n");
    await Bun.write(join(root, "readme.md"), "# ignore\n");

    expect(sourceFilesUnder(root).sort()).toEqual([tsPath, tsxPath].sort());

    const firstAst: ts.SourceFile = await parseSourceFile(tsPath);
    const cachedAst: ts.SourceFile = await parseSourceFile(tsPath, "export const VALUE: number = 1;\n");
    const reparsedAst: ts.SourceFile = await parseSourceFile(tsPath, "export const VALUE: number = 2;\n");
    expect(cachedAst).toBe(firstAst);
    expect(reparsedAst).not.toBe(firstAst);

    const tsxAst: ts.SourceFile = await parseSourceFile(tsxPath);
    expect(tsxAst.fileName).toBe(tsxPath);

    const program: ts.Program = createTypeCheckProgram(process.cwd(), [tsPath]);
    expect(program.getSourceFile(tsPath)).toBeDefined();
  });
});

describe("astPredicates：位置、外层函数与类型节点谓词", (): void => {
  test("lineOfPosition 与 enclosingFunctionName 准确解析行号和最近命名函数", (): void => {
    const source: ts.SourceFile = parseInline(
      "/project/packages/sample.ts",
      [
        "const top: number = 1;",
        "function outer(): void {",
        "  const inner = (): number => {",
        "    return top;",
        "  };",
        "  void inner;",
        "}",
      ].join("\n")
    );
    const topStmt: ts.Statement = source.statements[0]!;
    const fnDecl: ts.FunctionDeclaration = source.statements[1] as ts.FunctionDeclaration;
    expect(lineOfPosition(source, topStmt.getStart(source))).toBe(1);
    expect(lineOfPosition(source, fnDecl.getStart(source))).toBe(2);
    expect(enclosingFunctionName(topStmt)).toBeUndefined();

    let returnNode: ts.ReturnStatement | undefined;
    const findReturn = (node: ts.Node): void => {
      if (ts.isReturnStatement(node)) returnNode = node;
      ts.forEachChild(node, findReturn);
    };
    findReturn(fnDecl);
    expect(returnNode).toBeDefined();
    expect(enclosingFunctionName(returnNode!)).toBe("outer");
  });

  test("isVoidOrNeverReturnType 与 unwrapParamInterfaceName 覆盖 Promise、联合与多层 Readonly", (): void => {
    const source: ts.SourceFile = parseInline(
      "/project/packages/types.ts",
      [
        "function a(): void {}",
        "function b(): never { throw new Error('x'); }",
        "async function c(): Promise<void> {}",
        "function d(): Promise<never> | void { return undefined; }",
        "function e(): Promise<string> { return Promise.resolve(''); }",
        "function f(): string | void { return undefined; }",
        "function g(x: Readonly<Readonly<RunParams>>, y: { readonly k: number }): void { void x; void y; }",
      ].join("\n")
    );
    const functions: readonly ts.FunctionDeclaration[] = source.statements.map(
      (statement: ts.Statement): ts.FunctionDeclaration => statement as ts.FunctionDeclaration
    );
    expect(isVoidOrNeverReturnType(undefined)).toBeTrue();
    expect(isVoidOrNeverReturnType(functions[0]!.type)).toBeTrue();
    expect(isVoidOrNeverReturnType(functions[1]!.type)).toBeTrue();
    expect(isVoidOrNeverReturnType(functions[2]!.type)).toBeTrue();
    expect(isVoidOrNeverReturnType(functions[3]!.type)).toBeTrue();
    expect(isVoidOrNeverReturnType(functions[4]!.type)).toBeFalse();
    expect(isVoidOrNeverReturnType(functions[5]!.type)).toBeFalse();

    const gParams: ts.NodeArray<ts.ParameterDeclaration> = functions[6]!.parameters;
    expect(unwrapParamInterfaceName(gParams[0]!.type)).toBe("RunParams");
    expect(unwrapParamInterfaceName(gParams[1]!.type)).toBeUndefined();
    expect(unwrapParamInterfaceName(undefined)).toBeUndefined();
  });
});

describe("jsdocRules 与兼容重导出一致性", (): void => {
  test("jsdocRules 直接调用可拦截缺失的缓存生命周期与函数参数接口 JSDoc", (): void => {
    const projectRoot: string = "/project";
    const cachePath: string = "/project/packages/cache/main/demo.ts";
    const cacheSource: ts.SourceFile = parseInline(cachePath, "export const demo: number = 1;\n");
    expect(collectCacheJsDocProblems({ projectRoot, path: cachePath, source: cacheSource }))
      .toContain("packages/cache/main/demo.ts:1 export demo lacks JSDoc");

    const fnPath: string = "/project/packages/demo.ts";
    const fnSource: ts.SourceFile = parseInline(
      fnPath,
      "interface CustomInput { readonly id: number; }\n" +
      "/**\n * 示例。\n * @param input 入参。\n */\n" +
      "export function demo({ id }: Readonly<CustomInput>): void { void id; }\n"
    );
    expect(collectFunctionJsDocProblems({ projectRoot, path: fnPath, source: fnSource })).toEqual([
      "packages/demo.ts:1 interface CustomInput property id lacks JSDoc",
    ]);
  });

  test("sourceAnalysis.ts 与 sourceRules.ts 保持全部既有导出函数同一引用", (): void => {
    expect(sourceRules.collectFunctionJsDocProblems).toBe(collectFunctionJsDocProblems);
    expect(sourceRules.collectCacheJsDocProblems).toBe(collectCacheJsDocProblems);
    expect(sourceAnalysis.readTypeCheckCompilerOptions).toBe(readTypeCheckCompilerOptions);
    expect(sourceAnalysis.createTypeCheckProgram).toBe(createTypeCheckProgram);
    expect(sourceAnalysis.sourceFilesUnder).toBe(sourceFilesUnder);
    expect(sourceAnalysis.parseSourceFile).toBe(parseSourceFile);
    expect(sourceAnalysis.lineOfPosition).toBe(lineOfPosition);
    expect(sourceAnalysis.enclosingFunctionName).toBe(enclosingFunctionName);
    expect(sourceAnalysis.isExported).toBe(isExported);
    expect(sourceAnalysis.hasJsDoc).toBe(hasJsDoc);
    expect(sourceAnalysis.isLiteralConstant).toBe(isLiteralConstant);
    expect(sourceAnalysis.isObjectFreezeCall).toBe(isObjectFreezeCall);
    expect(sourceAnalysis.moduleCacheInitializerKind).toBe(moduleCacheInitializerKind);
    expect(sourceAnalysis.collectSharedConstantProblems).toBe(collectSharedConstantProblems);
    expect(sourceAnalysis.declarationName).toBe(declarationName);
  });
});
