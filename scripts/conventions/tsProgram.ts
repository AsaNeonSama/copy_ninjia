import { readdirSync } from "node:fs";
import { extname, join } from "node:path";
import ts from "typescript";

/**
 * 解析仓库 `tsconfig.json` 生成只读类型检查所需的 `ts.CompilerOptions`（固定开启 `noEmit`）。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @returns 类型检查用的编译器选项
 */
export function readTypeCheckCompilerOptions(projectRoot: string): ts.CompilerOptions {
  const configPath: string = join(projectRoot, "tsconfig.json");
  const config: { config?: unknown; error?: ts.Diagnostic } = ts.readConfigFile(
    configPath,
    (path: string): string | undefined => ts.sys.readFile(path)
  );
  const diagnosticHost: ts.FormatDiagnosticsHost = {
    getCurrentDirectory: (): string => projectRoot,
    getCanonicalFileName: (fileName: string): string => fileName,
    getNewLine: (): string => "\n",
  };
  if (config.error !== undefined) {
    throw new Error(ts.formatDiagnostics([config.error], diagnosticHost));
  }
  const parsed: ts.ParsedCommandLine = ts.parseJsonConfigFileContent(config.config, ts.sys, projectRoot);
  if (parsed.errors.length > 0) {
    throw new Error(ts.formatDiagnostics(parsed.errors, diagnosticHost));
  }
  return { ...parsed.options, noEmit: true };
}

/**
 * 按仓库 tsconfig 为给定入口文件建一个只做类型检查的 program。常量不可变性断言、字面量
 * 联合全集表、测试替身复位与 `mock.module` 导出检查共用同一份覆盖 `constFiles ∪ testFiles` 的 Program。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @param rootFiles Program 根文件绝对路径列表
 * @returns 仅用于类型检查的 TypeScript Program
 */
export function createTypeCheckProgram(projectRoot: string, rootFiles: readonly string[]): ts.Program {
  return ts.createProgram({
    rootNames: [...rootFiles],
    options: readTypeCheckCompilerOptions(projectRoot),
  });
}

/**
 * 递归读取目录下的 TypeScript 源文件（`.ts` 与 `.tsx`）。
 *
 * @param root 起始目录路径
 * @returns 目录下全部 `.ts` 与 `.tsx` 文件路径列表
 */
export function sourceFilesUnder(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path: string = join(root, entry.name);
    const ext: string = extname(entry.name);
    if (entry.isDirectory()) files.push(...sourceFilesUnder(path));
    else if (entry.isFile() && (ext === ".ts" || ext === ".tsx")) files.push(path);
  }
  return files;
}

/** 进程内按路径记下的最近一次解析结果，进程结束前不清理；调用方只读 AST。 */
const parsedSourceFiles: Map<string, ts.SourceFile> = new Map();

/**
 * 读入一个源文件并解析成 AST，各约定检查共用这一份：`setParentNodes` 为 true
 * （规则沿 `node.parent` 上行），按扩展名选择 `ScriptKind.TSX` 或 `ScriptKind.TS` 解析。
 * 文件内容与上次解析时相同则复用 parsedSourceFiles 里的 AST。
 *
 * @param path 源文件路径
 * @param preloadedText 调用方已批量预读的文件文本；缺省时按路径读盘
 * @returns 解析得到的 TypeScript SourceFile AST
 */
export async function parseSourceFile(path: string, preloadedText?: string): Promise<ts.SourceFile> {
  const text: string = preloadedText ?? await Bun.file(path).text();
  const cached: ts.SourceFile | undefined = parsedSourceFiles.get(path);
  if (cached?.text === text) return cached;
  const extension: string = extname(path);
  const source: ts.SourceFile = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    extension === ".tsx" || extension === ".jsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  parsedSourceFiles.set(path, source);
  return source;
}
