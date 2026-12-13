import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import {
  globalPropertyName,
  isGlobalReference,
  isInsideTypeNode,
  staticPropertyName,
  staticStringLiteral,
} from "./staticAccess";
import { MINI_APP_FRONTEND_CONSTS_ROOT, MINI_APP_FRONTEND_ROOT } from "./miniAppFrontend";
import {
  collectSharedConstantProblems,
  declarationName,
  hasJsDoc,
  isExported,
  isLiteralConstant,
  isObjectFreezeCall,
  lineOf,
  moduleCacheInitializerKind,
} from "./astPredicates";
import type { SourceFileRuleParams } from "./astPredicates";

export type { SourceFileRuleParams };
export {
  collectCacheJsDocProblems,
  collectFunctionJsDocProblems,
} from "./jsdocRules";

/**
 * 逐文件判定源码的放置、常量、缓存生命周期和声明约定。
 * 编排器每个文件只解析一次，按路径选择规则并传入同一份 AST；
 * 缓存与函数 JSDoc 规则实现位于 `jsdocRules.ts` 并由本模块重导出。
 */

/**
 * 普通生产模块的纯字面量常量统一归入 consts；Mini App 前端目录内的归入前端自己的常量目录。
 * 调用方排除缓存 owner 与常量模块。
 * @param params 被检查文件及 AST。
 * @returns 字面量常量位置违规列表。
 */
export function collectConstantLocationProblems({
  projectRoot,
  path,
  source,
}: SourceFileRuleParams): readonly string[] {
  const problems: string[] = [];
  const relativePath: string = relative(projectRoot, path);
  const constsRoot: string = relativePath.startsWith(MINI_APP_FRONTEND_ROOT)
    ? MINI_APP_FRONTEND_CONSTS_ROOT
    : "packages/consts/";
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.initializer === undefined || !isLiteralConstant(declaration.initializer)) continue;
      problems.push(
        `${relativePath}:${lineOf(source, declaration)} literal constant ` +
        `${declarationName(declaration)} must live in ${constsRoot}`
      );
    }
  }
  return problems;
}

/**
 * 常量目录（`packages/consts/` 与 `packages/mini-app-frontend/consts/`）下的常量要求 SCREAMING_SNAKE_CASE、
 * 显式类型、JSDoc 与编译期只读。
 * @param params 被检查文件及 AST。
 * @returns 常量命名、类型、JSDoc 与只读约定违规列表。
 */
export function collectConstantProblems({
  projectRoot,
  path,
  source,
}: SourceFileRuleParams): readonly string[] {
  const problems: string[] = [];
  const relativePath: string = relative(projectRoot, path);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      const location: string = `${relativePath}:${lineOf(source, declaration)}`;
      const name: string = declarationName(declaration);
      if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
        problems.push(`${location} constant ${name} is not SCREAMING_SNAKE_CASE`);
      }
      if (declaration.type === undefined) {
        problems.push(`${location} constant ${name} lacks an explicit type`);
      }
      if (!hasJsDoc(statement)) {
        problems.push(`${location} constant ${name} lacks JSDoc`);
      }
      if (isExported(statement) && declaration.initializer !== undefined) {
        for (const problem of collectSharedConstantProblems(
          declaration.initializer,
          declaration.type,
          `constant ${name}`
        )) {
          problems.push(`${location} ${problem}`);
        }
      }
    }
  }
  return problems;
}

/**
 * `Object.freeze` 在 packages/ 下一处都不许有。
 *
 * 常量、部署配置快照、句柄对象都一样：不可变性一律由 `readonly`/`Readonly<T>`
 * 在编译期表达，不做运行期冻结。
 *
 * 这条独立于 collectConstantProblems：解析结果和句柄对象不是 SCREAMING_SNAKE 常量，
 * 不经过那一条，同样不许冻结。
 * @param params 被检查文件及 AST。
 * @returns `Object.freeze` 调用违规列表。
 */
export function collectObjectFreezeProblems({
  projectRoot,
  path,
  source,
}: SourceFileRuleParams): readonly string[] {
  const problems: string[] = [];
  const relativePath: string = relative(projectRoot, path);
  /**
   * 递归扫描语法树，收集所有 `Object.freeze` 调用位置。
   * @param node 当前遍历到的 AST 节点。
   */
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && isObjectFreezeCall(node)) {
      problems.push(
        `${relativePath}:${lineOf(source, node)} Object.freeze is not allowed: ` +
        "express immutability with readonly types instead (see AGENTS.md 常量)"
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return problems;
}

/** 迭代器取头的三个方法名；`<expr>.<name>().next()` 即按插入序取最早项。 */
const ITERATOR_HEAD_METHODS: ReadonlySet<string> = new Set(["keys", "values", "entries"]);

/**
 * packages/ 下不许用 `.keys().next()`、`.values().next()`、`.entries().next()` 取最早项。
 *
 * 有界 FIFO / LRU 的最早项一律经 libs/fifoMap.ts 的 FifoMap（或继承它的 LruCache）取得：
 * 它的 `oldestKey()` 与满载淘汰都是 O(1)。规则按语法判定，不区分接收者类型。
 * @param params 被检查文件及 AST。
 * @returns 迭代器取头调用违规列表。
 */
export function collectIteratorHeadProblems({
  projectRoot,
  path,
  source,
}: SourceFileRuleParams): readonly string[] {
  const problems: string[] = [];
  const relativePath: string = relative(projectRoot, path);
  /**
   * 递归扫描语法树，拦截迭代器取头写法。
   * @param node 当前遍历到的 AST 节点。
   */
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "next" &&
      ts.isCallExpression(node.expression.expression) &&
      node.expression.expression.arguments.length === 0 &&
      ts.isPropertyAccessExpression(node.expression.expression.expression) &&
      ITERATOR_HEAD_METHODS.has(node.expression.expression.expression.name.text)
    ) {
      problems.push(
        `${relativePath}:${lineOf(source, node)} ` +
        `.${node.expression.expression.expression.name.text}().next() is not allowed: ` +
        "take the oldest entry from FifoMap (packages/libs/fifoMap.ts) instead"
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return problems;
}

/**
 * 模块级 Map/Set/AsyncLocalStorage/holder 必须声明在带 owner 的 `packages/cache/<owner>/` 下。
 * @param params 被检查文件及 AST。
 * @returns 非缓存目录下的模块级可变状态违规列表。
 */
export function collectModuleCacheProblems({
  projectRoot,
  path,
  source,
}: SourceFileRuleParams): readonly string[] {
  const problems: string[] = [];
  const relativePath: string = relative(projectRoot, path);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.initializer === undefined) continue;
      const kind: string | null = moduleCacheInitializerKind(declaration.initializer);
      if (kind === null) continue;
      problems.push(
        `${relativePath}:` +
        `${lineOf(source, declaration)} ` +
        `module-level ${kind} ${declarationName(declaration)} must be declared under packages/cache/<owner>/`
      );
    }
  }
  return problems;
}

/**
 * 生产代码与脚本均不得导入的类型聚合入口：仅供测试的 `types/antiRaid`、`types/diskIO` 与
 * `types/miniApp`（含服务端 `packages/types/miniApp.ts` 与前端 `packages/mini-app-frontend/types/miniApp.ts`），
 * 以及不存在、也不得重建的 `types` 目录入口（`types/index`）。必须直接导入所属领域模块。
 */
const TEST_ONLY_TYPE_BARREL_PATTERN: RegExp = /(^|\/)types(\/index|\/antiRaid|\/diskIO|\/miniApp)?(?:\.ts)?$/;

/**
 * 核对生产源码或脚本是否导入了仅供测试的 `packages/` 类型聚合入口。
 * 脚本自身的局部 `types.ts`（例如 `scripts/perf/.../types.ts`）不在拦截范围内，
 * 仅对解析落入 `packages/` 的相对导入应用聚合入口判定。
 * @param params 被检查文件及 AST。
 * @returns 测试专用类型聚合入口违规列表。
 */
export function collectTestOnlyTypeBarrelProblems({
  projectRoot,
  path,
  source,
}: SourceFileRuleParams): readonly string[] {
  const problems: string[] = [];
  const relativePath: string = relative(projectRoot, path);
  const isScript: boolean = relativePath.startsWith("scripts/");
  const fileDir: string = dirname(path);
  const subject: string = isScript ? "scripts" : "production code";
  const checkSpecifier = (node: ts.Node, modulePath: string | undefined): void => {
    if (modulePath?.startsWith(".") !== true) return;
    const isForbiddenBarrel: boolean = isScript
      ? ((): boolean => {
        const resolvedTarget: string = relative(projectRoot, resolve(fileDir, modulePath));
        return resolvedTarget.startsWith("packages/") && TEST_ONLY_TYPE_BARREL_PATTERN.test(resolvedTarget);
      })()
      : TEST_ONLY_TYPE_BARREL_PATTERN.test(modulePath);
    if (!isForbiddenBarrel) return;
    problems.push(
      `${relativePath}:` +
      `${lineOf(source, node)} ` +
      `${subject} must import from a domain type module instead of the test-only barrel ${modulePath}`
    );
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      checkSpecifier(node, staticStringLiteral(node.moduleSpecifier));
    } else if (ts.isImportTypeNode(node)) {
      const literal: ts.Node | undefined = ts.isLiteralTypeNode(node.argument)
        ? node.argument.literal
        : undefined;
      checkSpecifier(node, staticStringLiteral(literal));
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      checkSpecifier(node, staticStringLiteral(node.arguments[0]));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return problems;
}

/**
 * `packages/` 通用的 AST 判定：领域类型入口、静态 `console.*` 与动态 `console[expr]` 边界、
 * 导出函数返回类型、内联对象参数类型与 catch 绑定标注。
 * @param params 被检查文件及 AST。
 * @returns 声明约定违规列表。
 */
export function collectDeclarationProblems({
  projectRoot,
  path,
  source,
}: SourceFileRuleParams): readonly string[] {
  const problems: string[] = [...collectTestOnlyTypeBarrelProblems({ projectRoot, path, source })];
  const relativePath: string = relative(projectRoot, path);
  /**
   * 递归扫描语法树，检查静态 `console.*`、动态 `console[expr]`、导出函数返回类型、内联对象参数与 catch 标注。
   * @param node 当前遍历到的 AST 节点。
   */
  function visit(node: ts.Node): void {
    const consoleMember: string | undefined = globalPropertyName(node, "console");
    if (consoleMember !== undefined) {
      if (consoleMember === "error") {
        const isDiskIOBoundary: boolean =
          relativePath === "packages/workers/diskIOWorker.ts" ||
          relativePath.startsWith("packages/workers/diskIO/");
        if (!isDiskIOBoundary) {
          problems.push(
            `${relativePath}:` +
            `${lineOf(source, node)} ` +
            "direct console.error is restricted to the disk I/O Worker boundary"
          );
        }
      } else {
        problems.push(
          `${relativePath}:` +
          `${lineOf(source, node)} ` +
          `direct console.${consoleMember} is forbidden in packages/; use logger instead`
        );
      }
    } else if (
      relativePath !== "packages/infra/logger.ts" &&
      ts.isElementAccessExpression(node) &&
      !isInsideTypeNode(node) &&
      isGlobalReference(node.expression, "console") &&
      staticPropertyName(node) === undefined
    ) {
      problems.push(
        `${relativePath}:` +
        `${lineOf(source, node)} ` +
        "direct console[...] access is forbidden in packages/; use logger instead"
      );
    }
    if (
      ts.isFunctionDeclaration(node) &&
      isExported(node) &&
      node.type === undefined
    ) {
      problems.push(
        `${relativePath}:` +
        `${lineOf(source, node)} ` +
        `exported function ${declarationName(node)} lacks an explicit return type`
      );
    }
    if (ts.isFunctionLike(node)) {
      for (const parameter of node.parameters) {
        if (parameter.type !== undefined && ts.isTypeLiteralNode(parameter.type)) {
          problems.push(
            `${relativePath}:` +
            `${lineOf(source, parameter)} ` +
            "inline object parameter type must be an exported XxxParams interface"
          );
        }
      }
    }
    if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
      if (node.variableDeclaration.type?.kind !== ts.SyntaxKind.UnknownKeyword) {
        problems.push(
          `${relativePath}:` +
          `${lineOf(source, node.variableDeclaration)} ` +
          `catch binding ${declarationName(node.variableDeclaration)} must be explicitly typed unknown`
        );
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return problems;
}
