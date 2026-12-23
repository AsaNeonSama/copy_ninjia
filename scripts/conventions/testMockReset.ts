import { relative } from "node:path";
import ts from "typescript";
import { unwrapExpression } from "./staticAccess";
import {
  calledFunction,
  collectResetFunctions,
  describeCallbackParent,
  isFunctionLikeDeclaration,
  isInResetFunction,
  lifecycleHookName,
  mockSymbols,
  testCaseCallbackParent,
} from "./testMockShared";
import { collectTopLevelSpyRestoreProblems } from "./testSpyRestore";

/**
 * 测试替身复位口径：
 * - `mockClear()` 只清调用记录，不清 `*Once` 排队的返回值或实现；同一个替身只要排过 Once，复位钩子就必须用
 *   `mockReset()` 再装回默认实现。
 * - 模块/套件级共享 `mock(...)` / `jest.fn(...)` 只要在复位钩子之外调用过 `*Once` 或持久改写方法
 *   （`mockImplementation`/`mockReturnValue`/`mockResolvedValue`/`mockRejectedValue`），都必须在
 *   `beforeEach`/`afterEach` 中调用 `mockReset()` 并重装默认实现，防止随机执行顺序下跨用例污染。
 * - 替身按 TypeScript checker 解析到源声明符号（含对象字面量 fixture 属性追踪，见 `testMockShared.ts`）。
 * - 顶层、钩子及用例内共享目标 `spyOn` 恢复规则由 `scripts/conventions/testSpyRestore.ts` 的
 *   {@link collectTopLevelSpyRestoreProblems} 负责并在 {@link collectMockResetProblems} 内统一汇总。
 */

/** 会排队一次性返回值或实现的替身方法。 */
const ONCE_METHODS: ReadonlySet<string> = new Set([
  "mockReturnValueOnce",
  "mockResolvedValueOnce",
  "mockRejectedValueOnce",
  "mockImplementationOnce",
]);

/** 会持久改写替身默认返回值或实现的方法。 */
const PERSISTENT_MUTATION_METHODS: ReadonlySet<string> = new Set([
  "mockImplementation",
  "mockReturnValue",
  "mockResolvedValue",
  "mockRejectedValue",
]);

/** bun:test 的全部生命周期钩子。 */
const HOOK_FUNCTIONS: ReadonlySet<string> = new Set(["beforeEach", "afterEach", "beforeAll", "afterAll"]);

/** 在逐用例边界执行的生命周期复位钩子。 */
const PER_TEST_HOOK_FUNCTIONS: ReadonlySet<string> = new Set(["beforeEach", "afterEach"]);

/** 门禁入参：覆盖全部测试文件的 program 与其中要检查的文件。 */
export interface MockResetRuleParams {
  /** 仓库根目录绝对路径。 */
  readonly projectRoot: string;
  /** 包含测试文件的 TypeScript Program。 */
  readonly program: ts.Program;
  /** 被检查测试文件的绝对路径。 */
  readonly testFiles: readonly string[];
}

/** 一处替身调用：接收者解析出的符号、调用方法名与源码位置。 */
interface MockCall {
  readonly node: ts.CallExpression;
  readonly method: string;
  readonly symbols: readonly ts.Symbol[];
  readonly position: string;
}

/**
 * 判断表达式是否为 `mock(...)`、`jest.fn(...)` 或其命名空间形式创建的独立 mock 实例（不含 `spyOn(...)`）。
 *
 * @param expression 待检查的初始化表达式
 * @returns 为 `mock(...)` / `jest.fn(...)` 调用时返回 true
 */
function isMockFactoryCall(expression: ts.Expression): boolean {
  let target: ts.Expression = unwrapExpression(expression);
  while (
    ts.isCallExpression(target) &&
    ts.isPropertyAccessExpression(target.expression) &&
    target.expression.name.text.startsWith("mock")
  ) {
    target = unwrapExpression(target.expression.expression);
  }
  if (!ts.isCallExpression(target)) return false;
  const callee: ts.Expression = unwrapExpression(target.expression);
  if (ts.isIdentifier(callee)) return callee.text === "mock";
  if (ts.isPropertyAccessExpression(callee)) {
    if (callee.name.text === "mock") return true;
    if (callee.name.text === "fn") {
      const receiver: ts.Expression = unwrapExpression(callee.expression);
      return (
        (ts.isIdentifier(receiver) && receiver.text === "jest") ||
        (ts.isPropertyAccessExpression(receiver) && receiver.name.text === "jest")
      );
    }
  }
  return false;
}

/**
 * 判断声明节点是否位于单条 `test(...)` / `it(...)` 回调内部（用例局部替身不跨用例共享）。
 *
 * @param declaration 符号声明节点
 * @returns 位于单条用例回调内时返回 true
 */
function isDeclaredInsideTestCase(declaration: ts.Declaration): boolean {
  for (let current: ts.Node | undefined = declaration.parent; current !== undefined; current = current.parent) {
    if (isFunctionLikeDeclaration(current) && testCaseCallbackParent(current) !== undefined) {
      return true;
    }
  }
  return false;
}

/**
 * 判断函数是否仅被同文件内的 `test`/`it` 用例回调调用（每用例独立构造的新替身工厂，不跨用例共享）。
 *
 * @param checker TypeScript 类型检查器
 * @param fn 声明所在的内层辅助函数
 * @returns 属于非导出局部每用例工厂时返回 true
 */
function isPerTestFactoryFunction(
  checker: ts.TypeChecker,
  fn: ts.FunctionLikeDeclaration
): boolean {
  const source: ts.SourceFile = fn.getSourceFile();
  let fnName: ts.Identifier | undefined;
  let hasExportModifier: boolean = false;
  if (ts.isFunctionDeclaration(fn)) {
    fnName = fn.name;
    hasExportModifier = fn.modifiers?.some(
      (mod: ts.ModifierLike): boolean => mod.kind === ts.SyntaxKind.ExportKeyword
    ) === true;
  } else if (ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
    fnName = fn.parent.name;
    const stmt: ts.Node | undefined = fn.parent.parent?.parent;
    hasExportModifier =
      stmt !== undefined &&
      ts.isVariableStatement(stmt) &&
      stmt.modifiers?.some(
        (mod: ts.ModifierLike): boolean => mod.kind === ts.SyntaxKind.ExportKeyword
      ) === true;
  }
  if (fnName === undefined || hasExportModifier) return false;
  const fnSymbol: ts.Symbol | undefined = checker.getSymbolAtLocation(fnName);
  if (fnSymbol === undefined) return false;
  let calledInTest: boolean = false;
  let calledOutsideTest: boolean = false;
  const visit = (node: ts.Node): void => {
    if (calledOutsideTest) return;
    if (ts.isCallExpression(node)) {
      const callee: ts.Expression = unwrapExpression(node.expression);
      if (ts.isIdentifier(callee) && checker.getSymbolAtLocation(callee) === fnSymbol) {
        let insideTest: boolean = false;
        for (let cur: ts.Node | undefined = node.parent; cur !== undefined; cur = cur.parent) {
          if (isFunctionLikeDeclaration(cur) && testCaseCallbackParent(cur) !== undefined) {
            insideTest = true;
            break;
          }
        }
        if (insideTest) calledInTest = true;
        else calledOutsideTest = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calledInTest && !calledOutsideTest;
}

/**
 * 判断符号是否为测试文件顶层、`describe` 级或辅助模块导出的共享 `mock(...)`/`jest.fn(...)` 实例。
 *
 * @param checker TypeScript 类型检查器
 * @param symbol 归一化后的声明符号
 * @param testFileSet 测试与辅助文件绝对路径集合
 * @returns 属于共享 mock 实例时返回 true
 */
function isSharedMockSymbol(
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
  testFileSet: ReadonlySet<string>
): boolean {
  const declaration: ts.Declaration | undefined = symbol.valueDeclaration;
  if (declaration === undefined) return false;
  if (!testFileSet.has(declaration.getSourceFile().fileName)) return false;
  if (isDeclaredInsideTestCase(declaration)) return false;
  for (let current: ts.Node | undefined = declaration.parent; current !== undefined; current = current.parent) {
    if (isFunctionLikeDeclaration(current)) {
      if (
        describeCallbackParent(current) !== undefined ||
        (ts.isCallExpression(current.parent) && lifecycleHookName(current.parent, HOOK_FUNCTIONS) !== undefined)
      ) {
        break;
      }
      if (isPerTestFactoryFunction(checker, current)) return false;
      break;
    }
  }
  if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
    return isMockFactoryCall(declaration.initializer);
  }
  if (ts.isPropertyAssignment(declaration)) {
    return isMockFactoryCall(declaration.initializer);
  }
  return false;
}

/**
 * 列出未按规复位的共享替身问题（含 `mockClear()` 漏清 `*Once` 与共享 mock 改写缺 `beforeEach`/`afterEach` `mockReset()`），
 * 并汇总套件与用例内共享目标 `spyOn` 恢复检查。
 *
 * @param params 测试替身复位检查入参
 * @returns 违规替身复位问题列表
 */
export function collectMockResetProblems({ projectRoot, program, testFiles }: MockResetRuleParams): string[] {
  const checker: ts.TypeChecker = program.getTypeChecker();
  const testFileSet: ReadonlySet<string> = new Set(testFiles);
  const hookRoots: ts.FunctionLikeDeclaration[] = [];
  const perTestHookRoots: ts.FunctionLikeDeclaration[] = [];
  const onceCalls: MockCall[] = [];
  const persistentMutationCalls: MockCall[] = [];
  const clearCalls: MockCall[] = [];
  const resetCalls: MockCall[] = [];
  for (const path of testFiles) {
    const source: ts.SourceFile | undefined = program.getSourceFile(path);
    if (source === undefined) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const hookName: string | undefined = lifecycleHookName(node, HOOK_FUNCTIONS);
        if (hookName !== undefined) {
          const isPerTest: boolean = PER_TEST_HOOK_FUNCTIONS.has(hookName);
          for (const argument of node.arguments) {
            const hook: ts.FunctionLikeDeclaration | null = calledFunction(checker, argument);
            if (hook !== null) {
              hookRoots.push(hook);
              if (isPerTest) perTestHookRoots.push(hook);
            }
          }
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          const method: string = node.expression.name.text;
          const isOnce: boolean = ONCE_METHODS.has(method);
          const isPersistent: boolean = PERSISTENT_MUTATION_METHODS.has(method);
          const isClear: boolean = method === "mockClear" && node.arguments.length === 0;
          const isReset: boolean = method === "mockReset" && node.arguments.length === 0;
          if (isOnce || isPersistent || isClear || isReset) {
            const { line, character }: ts.LineAndCharacter = source.getLineAndCharacterOfPosition(node.getStart(source));
            const call: MockCall = {
              node,
              method,
              symbols: mockSymbols(checker, node.expression.expression),
              position: `${relative(projectRoot, path)}:${line + 1}:${character + 1}`,
            };
            if (isOnce) onceCalls.push(call);
            else if (isPersistent) persistentMutationCalls.push(call);
            else if (isClear) clearCalls.push(call);
            else resetCalls.push(call);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const resetFunctions: ReadonlySet<ts.Node> = collectResetFunctions(checker, hookRoots, testFileSet);
  const perTestResetFunctions: ReadonlySet<ts.Node> = collectResetFunctions(
    checker,
    perTestHookRoots,
    testFileSet
  );
  const firstOnce: Map<ts.Symbol, string> = new Map();
  for (const call of onceCalls) {
    if (isInResetFunction(call.node, resetFunctions)) continue;
    for (const symbol of call.symbols) {
      if (!firstOnce.has(symbol)) firstOnce.set(symbol, call.position);
    }
  }
  const firstPersistentMutation: Map<
    ts.Symbol,
    { readonly position: string; readonly method: string }
  > = new Map();
  for (const call of persistentMutationCalls) {
    if (isInResetFunction(call.node, resetFunctions)) continue;
    for (const symbol of call.symbols) {
      if (!firstPersistentMutation.has(symbol)) {
        firstPersistentMutation.set(symbol, {
          position: call.position,
          method: call.method,
        });
      }
    }
  }
  const resetInPerTestHook: Set<ts.Symbol> = new Set();
  for (const call of resetCalls) {
    if (!isInResetFunction(call.node, perTestResetFunctions)) continue;
    for (const symbol of call.symbols) {
      resetInPerTestHook.add(symbol);
    }
  }
  const reinstalledInPerTestHook: Set<ts.Symbol> = new Set();
  for (const call of persistentMutationCalls) {
    if (!isInResetFunction(call.node, perTestResetFunctions)) continue;
    for (const symbol of call.symbols) {
      reinstalledInPerTestHook.add(symbol);
    }
  }

  const reportedOnceSymbols: Set<ts.Symbol> = new Set();
  const problems: string[] = [];
  for (const call of clearCalls) {
    if (!isInResetFunction(call.node, resetFunctions)) continue;
    for (const symbol of call.symbols) {
      const once: string | undefined = firstOnce.get(symbol);
      if (once === undefined) continue;
      reportedOnceSymbols.add(symbol);
      problems.push(
        `${call.position}: ${symbol.name} is reset with mockClear() but queues *Once values ` +
        `(${once}); reset it with mockReset() and reinstall its default implementation`
      );
    }
  }
  for (const [symbol, oncePos] of firstOnce) {
    if (reportedOnceSymbols.has(symbol)) continue;
    if (!isSharedMockSymbol(checker, symbol, testFileSet)) continue;
    if (resetInPerTestHook.has(symbol)) continue;
    problems.push(
      `${oncePos}: shared mock ${symbol.name} queues *Once values ` +
      "without mockReset() in beforeEach/afterEach; reset it with mockReset() and reinstall its default implementation"
    );
  }
  for (const [symbol, mutation] of firstPersistentMutation) {
    if (reportedOnceSymbols.has(symbol) || firstOnce.has(symbol)) continue;
    if (!isSharedMockSymbol(checker, symbol, testFileSet)) continue;
    if (resetInPerTestHook.has(symbol) || reinstalledInPerTestHook.has(symbol)) continue;
    problems.push(
      `${mutation.position}: shared mock ${symbol.name} is mutated via ${mutation.method}() ` +
      "without mockReset() or default reinstall in beforeEach/afterEach"
    );
  }
  problems.push(...collectTopLevelSpyRestoreProblems({ projectRoot, program, checker, testFiles }));
  return problems.sort();
}
