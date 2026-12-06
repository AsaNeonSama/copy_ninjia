import { relative } from "node:path";
import ts from "typescript";
import { isRuntimeBuiltinModule } from "./nodeCompatibility";
import { unwrapExpression } from "./staticAccess";

/**
 * 测试 `mock.module(specifier, factory)` 导出键一致性门禁：
 *
 * - 核对工厂函数返回的对象字面量（含带 `...realMod` 展开的对象）中的每个静态显式键，
 *   确保其对应目标模块真实存在的运行期导出符号，防止重构删改导出后测试残留死键。
 * - 本地相对路径与第三方包统一经 `ts.resolveModuleName` → `program.getSourceFile` →
 *   `checker.getExportsOfModule` 解析；运行时内建模块（`node:*`、`bun`、`bun:*`）经
 *   `checker.getAmbientModules()` 解析。
 * - 动态模块路径与非对象字面量工厂（如 `diskIOStub(...)`、函数引用、变量标识符）跳过。
 */

/** `collectMockModuleExportProblems` 的入参：复用覆盖全部测试文件的 Program。 */
export interface MockModuleExportsRuleParams {
  /** 仓库根目录绝对路径。 */
  readonly projectRoot: string;
  /** 包含测试文件与目标模块的 TypeScript Program。 */
  readonly program: ts.Program;
  /** 待检查测试文件的绝对路径列表。 */
  readonly testFiles: readonly string[];
}

/** 工厂返回的对象字面量中一处静态显式键及其定位节点。 */
interface ExplicitPropertyKey {
  /** 静态属性键名。 */
  readonly name: string;
  /** 用于计算报错行列的属性名节点。 */
  readonly node: ts.Node;
}

/** 目标模块导出表解析结果。 */
type ModuleExportLookup =
  | { readonly kind: "resolved"; readonly exports: ReadonlySet<string> }
  | { readonly kind: "unresolved"; readonly reason: string };

/** 单次全仓扫描共用的类型检查器、环境模块表与导出名缓存。 */
interface ExportResolutionContext {
  /** 仓库根目录绝对路径。 */
  readonly projectRoot: string;
  /** 当前扫描使用的 TypeScript Program。 */
  readonly program: ts.Program;
  /** 对应的 TypeScript 类型检查器。 */
  readonly checker: ts.TypeChecker;
  /** Program 的编译器选项。 */
  readonly compilerOptions: ts.CompilerOptions;
  /** 去除外层引号后的环境模块名到符号的索引表。 */
  readonly ambientModules: ReadonlyMap<string, ts.Symbol>;
  /** 环境模块名到运行期导出名集合的缓存。 */
  readonly ambientExportCache: Map<string, ReadonlySet<string>>;
  /** 已解析目标文件绝对路径到运行期导出名集合的缓存。 */
  readonly fileExportCache: Map<string, ReadonlySet<string>>;
}

/**
 * 判断调用表达式是否为 `mock.module(...)`（含命名空间上的 `<ns>.mock.module(...)`）。
 *
 * @param node 待检查的调用表达式节点
 * @returns 为 `mock.module` 调用时返回 true
 */
function isMockModuleCall(node: ts.CallExpression): boolean {
  const callee: ts.Expression = unwrapExpression(node.expression);
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "module") return false;
  const receiver: ts.Expression = unwrapExpression(callee.expression);
  if (ts.isIdentifier(receiver)) return receiver.text === "mock";
  return ts.isPropertyAccessExpression(receiver) && receiver.name.text === "mock";
}

/**
 * 提取静态字符串字面量或无插值模板字面量的文本；动态表达式返回 undefined。
 *
 * @param node 待提取的表达式节点
 * @returns 静态字符串内容，非静态字符串时返回 undefined
 */
function staticStringLiteral(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined;
  const unwrapped: ts.Expression = unwrapExpression(node);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return undefined;
}

/**
 * 提取对象属性或方法的静态键名；动态计算属性返回 undefined。
 *
 * @param name 属性名语法节点
 * @returns 静态键名，无法静态确定时返回 undefined
 */
function staticPropertyKey(name: ts.PropertyName): string | undefined {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) return staticStringLiteral(name.expression);
  return undefined;
}

/**
 * 收集 `mock.module` 工厂函数直接返回的对象字面量；非函数字面量或非对象字面量返回空数组。
 *
 * @param factory `mock.module` 的第二个参数表达式
 * @returns 工厂直接返回的对象字面量节点列表
 */
function collectFactoryObjectLiterals(factory: ts.Expression): readonly ts.ObjectLiteralExpression[] {
  const unwrapped: ts.Expression = unwrapExpression(factory);
  if (!ts.isArrowFunction(unwrapped) && !ts.isFunctionExpression(unwrapped)) return [];
  if (!ts.isBlock(unwrapped.body)) {
    const body: ts.Expression = unwrapExpression(unwrapped.body);
    return ts.isObjectLiteralExpression(body) ? [body] : [];
  }
  const literals: ts.ObjectLiteralExpression[] = [];
  const visitBody = (node: ts.Node): void => {
    if (ts.isReturnStatement(node)) {
      if (node.expression !== undefined) {
        const returned: ts.Expression = unwrapExpression(node.expression);
        if (ts.isObjectLiteralExpression(returned)) literals.push(returned);
      }
      return;
    }
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    ts.forEachChild(node, visitBody);
  };
  visitBody(unwrapped.body);
  return literals;
}

/**
 * 提取对象字面量里的所有静态显式属性键；跳过 `...spread` 本身但照常检查其同级显式键。
 *
 * @param objectLiteral 工厂返回的对象字面量节点
 * @returns 显式属性键列表
 */
function collectExplicitObjectKeys(
  objectLiteral: ts.ObjectLiteralExpression
): readonly ExplicitPropertyKey[] {
  const keys: ExplicitPropertyKey[] = [];
  for (const property of objectLiteral.properties) {
    if (ts.isSpreadAssignment(property)) continue;
    if (ts.isShorthandPropertyAssignment(property)) {
      keys.push({ name: property.name.text, node: property.name });
      continue;
    }
    if (
      ts.isPropertyAssignment(property) ||
      ts.isMethodDeclaration(property) ||
      ts.isGetAccessorDeclaration(property) ||
      ts.isSetAccessorDeclaration(property)
    ) {
      const keyName: string | undefined = staticPropertyKey(property.name);
      if (keyName !== undefined) keys.push({ name: keyName, node: property.name });
    }
  }
  return keys;
}

/**
 * 判断模块导出符号是否为运行期存在的值导出（排除 `export type` / `interface` / `type`）。
 *
 * @param checker TypeScript 类型检查器
 * @param symbol 模块导出符号
 * @returns 属于运行期值导出时返回 true
 */
function isRuntimeExportSymbol(checker: ts.TypeChecker, symbol: ts.Symbol): boolean {
  const declarations: readonly ts.Declaration[] | undefined = symbol.declarations;
  if (declarations !== undefined && declarations.length > 0) {
    const allTypeOnlyExports: boolean = declarations.every((declaration: ts.Declaration): boolean => {
      if (!ts.isExportSpecifier(declaration)) return false;
      if (declaration.isTypeOnly) return true;
      const namedExports: ts.Node | undefined = declaration.parent;
      const exportDeclaration: ts.Node | undefined = namedExports?.parent;
      return (
        exportDeclaration !== undefined &&
        ts.isExportDeclaration(exportDeclaration) &&
        exportDeclaration.isTypeOnly
      );
    });
    if (allTypeOnlyExports) return false;
  }
  const target: ts.Symbol = (symbol.flags & ts.SymbolFlags.Alias) !== 0
    ? checker.getAliasedSymbol(symbol)
    : symbol;
  return (target.flags & ts.SymbolFlags.Value) !== 0;
}

/**
 * 收集给定模块符号的全部运行期导出名集合；声明为 CommonJS `export =` 的模块在 Bun 下另有 `default` 导出。
 *
 * @param checker TypeScript 类型检查器
 * @param moduleSymbol 目标模块符号
 * @returns 运行期导出名只读集合
 */
function runtimeExportNamesOfSymbol(
  checker: ts.TypeChecker,
  moduleSymbol: ts.Symbol
): ReadonlySet<string> {
  const names: Set<string> = new Set();
  for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
    if (isRuntimeExportSymbol(checker, symbol)) names.add(symbol.name);
  }
  if (moduleSymbol.exports?.has(ts.InternalSymbolName.ExportEquals) === true) names.add("default");
  return names;
}

/**
 * 从环境模块索引表读取并缓存目标模块的运行期导出名集合。
 *
 * @param context 单次扫描共用的解析上下文
 * @param key 规范化后的环境模块名
 * @returns 命中环境模块时返回导出名集合，否则返回 undefined
 */
function lookupAmbientExports(
  context: ExportResolutionContext,
  key: string
): ReadonlySet<string> | undefined {
  const cached: ReadonlySet<string> | undefined = context.ambientExportCache.get(key);
  if (cached !== undefined) return cached;
  const symbol: ts.Symbol | undefined = context.ambientModules.get(key);
  if (symbol === undefined) return undefined;
  const names: ReadonlySet<string> = runtimeExportNamesOfSymbol(context.checker, symbol);
  context.ambientExportCache.set(key, names);
  return names;
}

/**
 * 按模块类型解析 `mock.module` 目标说明符的运行期导出名集合。
 *
 * @param context 单次扫描共用的解析上下文
 * @param source 调用 `mock.module` 的测试源文件 AST
 * @param specifier `mock.module` 的静态模块说明符
 * @returns 已解析的导出集合或未解析原因
 */
function resolveTargetExports(
  context: ExportResolutionContext,
  source: ts.SourceFile,
  specifier: string
): ModuleExportLookup {
  if (isRuntimeBuiltinModule(specifier)) {
    const direct: ReadonlySet<string> | undefined = lookupAmbientExports(context, specifier);
    if (direct !== undefined) return { kind: "resolved", exports: direct };
    if (!specifier.startsWith("node:")) {
      const prefixed: ReadonlySet<string> | undefined = lookupAmbientExports(
        context,
        `node:${specifier}`
      );
      if (prefixed !== undefined) return { kind: "resolved", exports: prefixed };
    }
    return {
      kind: "unresolved",
      reason: "builtin module declaration is unavailable in the type-check program",
    };
  }

  const resolution: ts.ResolvedModuleWithFailedLookupLocations = ts.resolveModuleName(
    specifier,
    source.fileName,
    context.compilerOptions,
    ts.sys
  );
  const resolvedFileName: string | undefined = resolution.resolvedModule?.resolvedFileName;
  if (resolvedFileName === undefined) {
    const ambient: ReadonlySet<string> | undefined = lookupAmbientExports(context, specifier);
    if (ambient !== undefined) return { kind: "resolved", exports: ambient };
    return { kind: "unresolved", reason: "target module could not be resolved" };
  }
  const cached: ReadonlySet<string> | undefined = context.fileExportCache.get(resolvedFileName);
  if (cached !== undefined) return { kind: "resolved", exports: cached };
  const targetSource: ts.SourceFile | undefined = context.program.getSourceFile(resolvedFileName);
  if (targetSource === undefined) {
    return {
      kind: "unresolved",
      reason: `resolved file ${relative(context.projectRoot, resolvedFileName)} is not loaded in the type-check program`,
    };
  }
  const moduleSymbol: ts.Symbol | undefined = context.checker.getSymbolAtLocation(targetSource);
  const exports: ReadonlySet<string> = moduleSymbol === undefined
    ? new Set<string>()
    : runtimeExportNamesOfSymbol(context.checker, moduleSymbol);
  context.fileExportCache.set(resolvedFileName, exports);
  return { kind: "resolved", exports };
}

/**
 * 构造 `相对路径:行:列` 格式的诊断定位前缀（行与列均从 1 开始）。
 *
 * @param relativePath 相对仓库根的文件路径
 * @param source 源文件 AST
 * @param node 目标 AST 节点
 * @returns 定位前缀字符串
 */
function formatLocation(relativePath: string, source: ts.SourceFile, node: ts.Node): string {
  const { line, character }: ts.LineAndCharacter = source.getLineAndCharacterOfPosition(
    node.getStart(source)
  );
  return `${relativePath}:${line + 1}:${character + 1}`;
}

/**
 * 扫描测试文件中的 `mock.module` 工厂对象字面量，报告指向目标模块不存在或非值导出的死键。
 *
 * @param params 仓库根目录、类型检查 Program 与测试文件列表
 * @returns 排序后的死键或未解析模块违规列表
 */
export function collectMockModuleExportProblems({
  projectRoot,
  program,
  testFiles,
}: MockModuleExportsRuleParams): string[] {
  const checker: ts.TypeChecker = program.getTypeChecker();
  const ambientModules: Map<string, ts.Symbol> = new Map();
  for (const moduleSymbol of checker.getAmbientModules()) {
    const cleanName: string = moduleSymbol.name.replace(/^"|"$/g, "");
    if (!ambientModules.has(cleanName)) ambientModules.set(cleanName, moduleSymbol);
  }
  const context: ExportResolutionContext = {
    projectRoot,
    program,
    checker,
    compilerOptions: program.getCompilerOptions(),
    ambientModules,
    ambientExportCache: new Map(),
    fileExportCache: new Map(),
  };

  const problems: string[] = [];
  const sortedTestFiles: readonly string[] = [...testFiles].sort((left: string, right: string): number => {
    const leftRelative: string = relative(projectRoot, left);
    const rightRelative: string = relative(projectRoot, right);
    return leftRelative < rightRelative ? -1 : leftRelative > rightRelative ? 1 : 0;
  });
  for (const path of sortedTestFiles) {
    const source: ts.SourceFile | undefined = program.getSourceFile(path);
    if (source === undefined) continue;
    const relativePath: string = relative(projectRoot, path);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isMockModuleCall(node) && node.arguments.length >= 2) {
        const specifier: string | undefined = staticStringLiteral(node.arguments[0]);
        const factory: ts.Expression | undefined = node.arguments[1];
        if (specifier !== undefined && factory !== undefined) {
          const objectLiterals: readonly ts.ObjectLiteralExpression[] =
            collectFactoryObjectLiterals(factory);
          if (objectLiterals.length > 0) {
            const lookup: ModuleExportLookup = resolveTargetExports(context, source, specifier);
            if (lookup.kind === "unresolved") {
              problems.push(
                `${formatLocation(relativePath, source, node)}: ` +
                `mock.module("${specifier}") ${lookup.reason}`
              );
            } else {
              for (const objectLiteral of objectLiterals) {
                for (const key of collectExplicitObjectKeys(objectLiteral)) {
                  if (!lookup.exports.has(key.name)) {
                    problems.push(
                      `${formatLocation(relativePath, source, key.node)}: ` +
                      `mock.module("${specifier}") exports unknown symbol "${key.name}"`
                    );
                  }
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return problems;
}
