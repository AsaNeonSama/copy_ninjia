import { relative } from "node:path";
import ts from "typescript";
import { unwrapExpression } from "./staticAccess";
import {
  boundSpySymbol,
  calledFunction,
  collectResetFunctions,
  describeCallbackParent,
  enclosingSuiteScope,
  isDescribeCall,
  isFunctionLikeDeclaration,
  isInResetFunction,
  isTestCaseCall,
  lifecycleHookName,
  mockSymbols,
} from "./testMockShared";

/**
 * 套件级与用例内共享目标 `spyOn` 恢复门禁：模块顶层、`describe` 一级语句、`beforeAll`/`beforeEach` 回调（含经 `test/`
 * 下辅助函数传递调用到的函数）以及 `test`/`it` 用例回调内针对共享/全局目标创建的 `spyOn`，必须按作用域调用
 * `.mockRestore()`、`mock.restore()` 或 `jest.restoreAllMocks()` 还原：
 * - 顶层与 `beforeAll` 创建的监听只认同一或祖先作用域的 `afterAll`（`afterEach` 会在首个用例后提前撤掉监听）；
 *   顶层监听另认同作用域顶层同步位置的还原。
 * - `beforeEach` 创建的监听认同一或祖先作用域的 `afterEach` 或 `afterAll`。
 * - `test`/`it` 用例内针对共享/全局目标创建的监听只认 `try/finally`（`spyOn` 与 `try` 之间不得插入 `await` 或 `expect(...)`）
 *   或同一/祖先作用域的 `afterEach`（含登记进 `afterEach` 逐项还原的集合），不接受 `afterAll` 以防 `--randomize` 跨用例泄漏。
 * - 准备钩子创建的监听在同一钩子内还原时同样放行。
 * 被监听目标已是 mock 时，Bun 的 `spyOn` 返回同一个 mock，对它调用 `.mockRestore()` 会清空实现，
 * 这类目标须用 `mock.restore()`；门禁无法静态区分目标，诊断文案同时给出两种写法。
 */

/** 运行还原的清理钩子：`afterAll` 在套件全部用例结束后运行，`afterEach` 在每个用例结束后运行。 */
const CLEANUP_HOOK_FUNCTIONS: ReadonlySet<string> = new Set(["afterAll", "afterEach"]);

/** 会创建套件级监听的准备钩子。 */
const SETUP_HOOK_FUNCTIONS: ReadonlySet<string> = new Set(["beforeAll", "beforeEach"]);

/** `collectTopLevelSpyRestoreProblems` 检查文件顶层 `spyOn` 恢复的参数。 */
export interface TopLevelSpyRestoreParams {
  /** 仓库根目录绝对路径。 */
  readonly projectRoot: string;
  /** 包含测试文件的 TypeScript Program。 */
  readonly program: ts.Program;
  /** TypeScript 类型检查器。 */
  readonly checker: ts.TypeChecker;
  /** 待检查的测试与测试辅助文件绝对路径列表。 */
  readonly testFiles: readonly string[];
}

/** 套件级或用例内共享目标 `spyOn` 的创建位置：顶层语句、`beforeAll`、`beforeEach` 或 `test`/`it` 回调。 */
type SpyCallOrigin = "top-level" | "beforeAll" | "beforeEach" | "test";

/** 一组函数体或同步位置里出现的还原调用。 */
interface RestoreSet {
  /** 是否出现过无参全局还原（`mock.restore()` / `jest.restoreAllMocks()`）。 */
  global: boolean;
  /** 经 `.mockRestore()` 还原的绑定符号。 */
  readonly symbols: Set<ts.Symbol>;
  /** 经 `.pop()?.mockRestore()` / `for..of` / `.splice()` 等在清理钩子中逐项还原的集合符号。 */
  readonly collections: Set<ts.Symbol>;
}

/** 套件级或用例内共享目标 `spyOn(...)` 调用及其所属套件作用域。 */
interface ScopedSpyCall {
  /** `spyOn(...)` 调用表达式。 */
  readonly call: ts.CallExpression;
  /** 调用所在的创建位置。 */
  readonly origin: SpyCallOrigin;
  /** 所属套件作用域（`SourceFile` 或外层 `describe` 调用）。 */
  readonly scope: ts.Node;
  /** 准备钩子自身（含传递调用的辅助函数）里的还原调用；顶层与用例内监听为 undefined。 */
  readonly setupRestores: RestoreSet | undefined;
  /** 所属 `test(...)` / `it(...)` 回调节点（仅 `origin === "test"` 时存在）。 */
  readonly testCallback?: ts.FunctionLikeDeclaration;
}

/** 顶层 `spyOn` 调用收集结果。 */
interface TopLevelSpyCallsResult {
  /** 待检查的顶层 `spyOn` 调用列表。 */
  readonly calls: readonly ScopedSpyCall[];
  /** 每个子套件作用域到父套件作用域的映射。 */
  readonly parentScopeByScope: ReadonlyMap<ts.Node, ts.Node>;
}

/**
 * 判断调用表达式是否为 `spyOn(...)`、`jest.spyOn(...)` 或 `<ns>.spyOn(...)`。
 *
 * @param call 调用表达式节点
 * @returns 为 `spyOn` 调用时返回 true
 */
function isSpyOnCall(call: ts.CallExpression): boolean {
  const callee: ts.Expression = unwrapExpression(call.expression);
  if (ts.isIdentifier(callee)) return callee.text === "spyOn";
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "spyOn";
}

/**
 * 判断调用表达式是否为无参全局还原：`mock.restore()`、`jest.restoreAllMocks()` 或带命名空间前缀的同名调用。
 * 两者在 Bun 中语义相同：还原全部 `spyOn` 监听，不清空共享 mock 的实现。
 *
 * @param call 调用表达式节点
 * @returns 为全局还原调用时返回 true
 */
function isGlobalMockRestoreCall(call: ts.CallExpression): boolean {
  if (call.arguments.length !== 0) return false;
  const callee: ts.Expression = unwrapExpression(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const receiverName: string | undefined = expectedGlobalRestoreReceiver(callee.name.text);
  if (receiverName === undefined) return false;
  const receiver: ts.Expression = unwrapExpression(callee.expression);
  if (ts.isIdentifier(receiver)) return receiver.text === receiverName;
  return ts.isPropertyAccessExpression(receiver) && receiver.name.text === receiverName;
}

/**
 * 全局还原方法名对应的接收者名：`restore` 属于 `mock`，`restoreAllMocks` 属于 `jest`。
 *
 * @param methodName 调用的方法名
 * @returns 对应的接收者名；不是全局还原方法时返回 undefined
 */
function expectedGlobalRestoreReceiver(methodName: string): string | undefined {
  if (methodName === "restore") return "mock";
  if (methodName === "restoreAllMocks") return "jest";
  return undefined;
}

/**
 * 新建空的还原记录。
 *
 * @returns 未出现任何还原调用的记录
 */
function emptyRestoreSet(): RestoreSet {
  return {
    global: false,
    symbols: new Set<ts.Symbol>(),
    collections: new Set<ts.Symbol>(),
  };
}

/**
 * 判断调用是否为无参 `<expr>.mockRestore()`。
 *
 * @param call 调用表达式节点
 * @returns 为无参 `.mockRestore()` 调用时返回 true
 */
function isMockRestoreCall(call: ts.CallExpression): call is ts.CallExpression & { readonly expression: ts.PropertyAccessExpression } {
  return ts.isPropertyAccessExpression(call.expression) &&
    call.expression.name.text === "mockRestore" &&
    call.arguments.length === 0;
}

/**
 * 识别 `collection.pop()?.mockRestore()`、`collection.shift()?.mockRestore()`、
 * `collection[i]?.mockRestore()` 或 `for (const s of collection) s.mockRestore()` 里的集合符号。
 *
 * @param checker TypeScript 类型检查器
 * @param receiver `.mockRestore()` 的接收者表达式
 * @returns 解析到的集合变量符号列表
 */
function restoredCollectionSymbols(
  checker: ts.TypeChecker,
  receiver: ts.Expression
): ts.Symbol[] {
  const target: ts.Expression = unwrapExpression(receiver);
  if (
    ts.isCallExpression(target) &&
    ts.isPropertyAccessExpression(target.expression) &&
    (target.expression.name.text === "pop" || target.expression.name.text === "shift")
  ) {
    return mockSymbols(checker, target.expression.expression);
  }
  if (ts.isElementAccessExpression(target)) {
    return mockSymbols(checker, target.expression);
  }
  if (ts.isIdentifier(target)) {
    const sym: ts.Symbol | undefined = checker.getSymbolAtLocation(target);
    const decl: ts.Declaration | undefined = sym?.valueDeclaration;
    if (decl !== undefined && ts.isVariableDeclaration(decl)) {
      const list: ts.Node = decl.parent;
      if (ts.isVariableDeclarationList(list) && ts.isForOfStatement(list.parent)) {
        const iterated: ts.Expression = unwrapExpression(list.parent.expression);
        if (
          ts.isCallExpression(iterated) &&
          ts.isPropertyAccessExpression(iterated.expression) &&
          (iterated.expression.name.text === "splice" || iterated.expression.name.text === "reverse")
        ) {
          return mockSymbols(checker, iterated.expression.expression);
        }
        return mockSymbols(checker, iterated);
      }
    }
  }
  return [];
}

/**
 * 把一个还原调用记入还原记录；不是还原调用时不做任何事。
 *
 * @param checker TypeScript 类型检查器
 * @param call 调用表达式节点
 * @param target 待写入的还原记录
 */
function recordRestoreCall(checker: ts.TypeChecker, call: ts.CallExpression, target: RestoreSet): void {
  if (isGlobalMockRestoreCall(call)) {
    target.global = true;
  } else if (isMockRestoreCall(call)) {
    for (const symbol of mockSymbols(checker, call.expression.expression)) target.symbols.add(symbol);
    for (const collection of restoredCollectionSymbols(checker, call.expression.expression)) {
      target.collections.add(collection);
    }
  }
}

/**
 * 判断还原记录是否覆盖给定监听（全局还原，或对其绑定符号调用了 `.mockRestore()`）。
 *
 * @param restores 还原记录；undefined 表示没有任何还原
 * @param symbol 监听绑定的变量符号（未绑定变量时为 undefined）
 * @returns 覆盖时返回 true
 */
function restoresSpy(restores: RestoreSet | undefined, symbol: ts.Symbol | undefined): boolean {
  return restores !== undefined && (restores.global || (symbol !== undefined && restores.symbols.has(symbol)));
}

/** 一组钩子回调（含传递调用到的 `test/` 辅助函数）里的 `spyOn` 调用与还原调用。 */
interface HookFunctionCalls {
  /** `spyOn(...)` 调用，按文档顺序排列。 */
  readonly spyCalls: readonly ts.CallExpression[];
  /** 还原调用记录。 */
  readonly restores: RestoreSet;
}

/** `collectHookFunctionCalls` 的参数对象。 */
interface HookFunctionCallsParams {
  /** TypeScript 类型检查器。 */
  readonly checker: ts.TypeChecker;
  /** 钩子调用节点。 */
  readonly hookCall: ts.CallExpression;
  /** 仓库内全部测试与测试辅助文件绝对路径集合。 */
  readonly testFileSet: ReadonlySet<string>;
}

/**
 * 收集一个钩子的回调（内联函数或对函数的引用）及其经 `test/` 下辅助函数传递调用到的函数里的
 * `spyOn` 调用与还原调用。
 *
 * @param params 类型检查器、钩子调用节点与测试文件集合
 * @returns 钩子函数集合里的监听与还原调用
 */
function collectHookFunctionCalls({ checker, hookCall, testFileSet }: HookFunctionCallsParams): HookFunctionCalls {
  const roots: ts.FunctionLikeDeclaration[] = [];
  for (const argument of hookCall.arguments) {
    const hook: ts.FunctionLikeDeclaration | null = calledFunction(checker, argument);
    if (hook !== null) roots.push(hook);
  }
  const functions: ReadonlySet<ts.Node> = collectResetFunctions(checker, roots, testFileSet);
  const spyCalls: ts.CallExpression[] = [];
  const restores: RestoreSet = emptyRestoreSet();
  const inspected: Set<ts.Node> = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (inspected.has(node)) return;
    inspected.add(node);
    if (ts.isCallExpression(node) && isInResetFunction(node, functions)) {
      if (isSpyOnCall(node)) spyCalls.push(node);
      else recordRestoreCall(checker, node, restores);
    }
    ts.forEachChild(node, visit);
  };
  for (const fn of functions) {
    if (isFunctionLikeDeclaration(fn) && fn.body !== undefined) visit(fn.body);
  }
  return { spyCalls, restores };
}

/** `collectTopLevelSpyCalls` 的参数对象。 */
interface TopLevelSpyCallsParams {
  /** TypeScript 类型检查器。 */
  readonly checker: ts.TypeChecker;
  /** 文件 AST。 */
  readonly source: ts.SourceFile;
  /** 仓库内全部测试与测试辅助文件绝对路径集合。 */
  readonly testFileSet: ReadonlySet<string>;
}

/**
 * 判断 AST 节点是否位于给定的函数体节点（含其自身）内部。
 *
 * @param node 待检查的 AST 节点
 * @param container 目标容器节点
 * @returns 节点位于容器子树内时返回 true
 */
function isNodeInside(node: ts.Node, container: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if (current === container) return true;
  }
  return false;
}

/**
 * 提取表达式最左侧根标识符（如 `globalThis.crypto` -> `globalThis`）。
 *
 * @param expression 目标表达式
 * @returns 根标识符节点，或无法还原时返回 undefined
 */
function rootIdentifier(expression: ts.Expression): ts.Identifier | undefined {
  let current: ts.Expression = unwrapExpression(expression);
  while (
    ts.isPropertyAccessExpression(current) ||
    ts.isElementAccessExpression(current)
  ) {
    current = unwrapExpression(current.expression);
  }
  return ts.isIdentifier(current) ? current : undefined;
}

/**
 * 判断用例内 `spyOn(target, ...)` 监听的目标是否为全局对象或声明在当前用例回调之外的共享/导入对象。
 * 用例内局部新建的对象（声明位于当前 `testCallback` 内部）不跨用例泄漏，判定为非共享目标。
 *
 * @param checker TypeScript 类型检查器
 * @param target `spyOn` 的首个参数表达式
 * @param testCallback 所属 `test(...)` / `it(...)` 回调节点
 * @returns 监听全局对象或外部导入/共享对象时返回 true
 */
function isSharedSpyTarget(
  checker: ts.TypeChecker,
  target: ts.Expression | undefined,
  testCallback: ts.FunctionLikeDeclaration
): boolean {
  if (target === undefined) return false;
  const unwrapped: ts.Expression = unwrapExpression(target);
  if (ts.isObjectLiteralExpression(unwrapped) || ts.isNewExpression(unwrapped)) {
    return false;
  }
  const root: ts.Identifier | undefined = rootIdentifier(unwrapped);
  if (root === undefined) return false;
  const symbol: ts.Symbol | undefined = checker.getSymbolAtLocation(root);
  if (symbol === undefined) return true;
  const declarations: readonly ts.Declaration[] | undefined = symbol.declarations;
  if (declarations === undefined || declarations.length === 0) return true;
  return declarations.some((decl: ts.Declaration): boolean => !isNodeInside(decl, testCallback));
}

/**
 * 收集语句块内的全部还原调用（支持追踪同文件内辅助函数与 `test/` 辅助函数）。
 *
 * @param checker TypeScript 类型检查器
 * @param block `finally` 语句块
 * @param testFileSet 测试与辅助文件集合
 * @returns `finally` 语句块内的还原记录
 */
function collectBlockRestores(
  checker: ts.TypeChecker,
  block: ts.Block,
  testFileSet: ReadonlySet<string>
): RestoreSet {
  const restores: RestoreSet = emptyRestoreSet();
  const helperRoots: ts.FunctionLikeDeclaration[] = [];
  const visitBlock = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      recordRestoreCall(checker, node, restores);
      const target: ts.FunctionLikeDeclaration | null = calledFunction(checker, node.expression);
      if (target !== null && testFileSet.has(target.getSourceFile().fileName)) {
        helperRoots.push(target);
      }
    }
    ts.forEachChild(node, visitBlock);
  };
  visitBlock(block);
  if (helperRoots.length > 0) {
    const reached: ReadonlySet<ts.Node> = collectResetFunctions(checker, helperRoots, testFileSet);
    const inspected: Set<ts.Node> = new Set<ts.Node>();
    const visitHelper = (node: ts.Node): void => {
      if (inspected.has(node)) return;
      inspected.add(node);
      if (ts.isCallExpression(node)) recordRestoreCall(checker, node, restores);
      ts.forEachChild(node, visitHelper);
    };
    for (const fn of reached) {
      if (isFunctionLikeDeclaration(fn) && fn.body !== undefined) visitHelper(fn.body);
    }
  }
  return restores;
}

/**
 * 查找紧邻包裹 `node` 的语句节点（位于某个 `Block` 的直接语句列表中）。
 *
 * @param node 目标 AST 节点
 * @param boundary 搜索上界（不超过该节点）
 * @returns 直接挂在 `Block.statements` 下的语句节点及所属 `Block`，未找到时返回 undefined
 */
function enclosingBlockStatement(
  node: ts.Node,
  boundary: ts.Node
): { readonly block: ts.Block; readonly statement: ts.Statement } | undefined {
  let current: ts.Node | undefined = node;
  while (current !== undefined && current !== boundary) {
    if (ts.isStatement(current) && current.parent !== undefined && ts.isBlock(current.parent)) {
      return { block: current.parent, statement: current };
    }
    current = current.parent;
  }
  return undefined;
}

/** `isRestoredByTryFinally` 检查用例内 `spyOn` 是否受 `try/finally` 保护的入参。 */
interface TryFinallyRestoreParams {
  /** TypeScript 类型检查器。 */
  readonly checker: ts.TypeChecker;
  /** `spyOn(...)` 调用表达式节点。 */
  readonly call: ts.CallExpression;
  /** 该监听绑定的局部变量符号（未绑定时为 `undefined`）。 */
  readonly symbol: ts.Symbol | undefined;
  /** 所在 `test`/`it` 用例回调节点。 */
  readonly testCallback: ts.FunctionLikeDeclaration;
  /** 测试与辅助文件绝对路径集合。 */
  readonly testFileSet: ReadonlySet<string>;
}

/**
 * 判断语句块内位于 `spyOn(...)` 与 `try/finally` 之间的前置语句是否包含 `await` 或 `expect(...)`
 * （不向下进入嵌套函数体），防止进入 `try` 之前异常退出导致监听泄漏。
 *
 * @param statement 待检查的前置语句节点
 * @returns 包含 `await` 或 `expect(...)` 时返回 true
 */
function containsUnsafePreTryStatement(statement: ts.Statement): boolean {
  let unsafe: boolean = false;
  const visit = (node: ts.Node): void => {
    if (unsafe) return;
    if (ts.isAwaitExpression(node)) {
      unsafe = true;
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "expect"
    ) {
      unsafe = true;
      return;
    }
    if (isFunctionLikeDeclaration(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return unsafe;
}

/**
 * 沿链式成员调用（如 `spyOn(...).mockReturnValue(...)`）向内剥离至最底层调用表达式。
 *
 * @param expression 待剥离的表达式节点
 * @returns 最底层的调用表达式；非调用链时返回 undefined
 */
function rootCallExpression(expression: ts.Expression): ts.CallExpression | undefined {
  let current: ts.Expression = unwrapExpression(expression);
  while (ts.isCallExpression(current)) {
    const callee: ts.Expression = unwrapExpression(current.expression);
    if (ts.isPropertyAccessExpression(callee)) {
      const receiver: ts.Expression = unwrapExpression(callee.expression);
      if (ts.isCallExpression(receiver)) {
        current = receiver;
        continue;
      }
    }
    return current;
  }
  return undefined;
}

/**
 * 判断用例内共享目标 `spyOn` 是否受 `try { ... } finally { ... }` 保护：
 * - 位于某个 `try` 块内部，且该 `try` 的 `finally` 块还原了该监听或执行了全局还原；或
 * - 位于同一语句块内，其后紧跟（中间不得插入 `await` 或 `expect(...)`）一个 `try/finally` 语句且该 `finally` 块还原了该监听或执行了全局还原。
 *
 * @param params 检查器、监听调用、绑定符号、用例回调与测试文件集合
 * @returns 受 `try/finally` 还原保护时返回 true
 */
function isRestoredByTryFinally({
  checker,
  call,
  symbol,
  testCallback,
  testFileSet,
}: TryFinallyRestoreParams): boolean {
  // 1. 监听本身位于某个 tryBlock 内部。
  for (let current: ts.Node | undefined = call.parent; current !== undefined && current !== testCallback; current = current.parent) {
    if (
      ts.isTryStatement(current) &&
      current.finallyBlock !== undefined &&
      isNodeInside(call, current.tryBlock)
    ) {
      if (restoresSpy(collectBlockRestores(checker, current.finallyBlock, testFileSet), symbol)) {
        return true;
      }
    }
  }
  // 2. 监听声明位于 try 语句之前（中间不得插入 `await` 或 `expect(...)`，进入同一块内的 try/finally 还原）。
  const located: { readonly block: ts.Block; readonly statement: ts.Statement } | undefined =
    enclosingBlockStatement(call, testCallback);
  if (located === undefined) return false;
  const statements: readonly ts.Statement[] = located.block.statements;
  const index: number = statements.indexOf(located.statement);
  if (index < 0) return false;
  for (let nextIndex: number = index + 1; nextIndex < statements.length; nextIndex += 1) {
    const nextStmt: ts.Statement = statements[nextIndex]!;
    if (
      ts.isTryStatement(nextStmt) &&
      nextStmt.finallyBlock !== undefined &&
      restoresSpy(collectBlockRestores(checker, nextStmt.finallyBlock, testFileSet), symbol)
    ) {
      return true;
    }
    if (containsUnsafePreTryStatement(nextStmt)) {
      return false;
    }
  }
  return false;
}

/**
 * 收集单个用例回调内通过 `collection.push(spy)` 登记到外层清理集合的监听符号及直接内联 `collection.push(spyOn(...))`（含链式 `.mock*()`）调用节点。
 *
 * @param checker TypeScript 类型检查器
 * @param testCallback 用例回调节点
 * @param restoredCollections 当前或祖先作用域清理钩子会逐项还原的集合符号
 * @returns 被清理集合托管的监听符号与内联 `spyOn` 节点集合
 */
function collectCollectionTrackedSpies(
  checker: ts.TypeChecker,
  testCallback: ts.FunctionLikeDeclaration,
  restoredCollections: ReadonlySet<ts.Symbol>
): { readonly symbols: ReadonlySet<ts.Symbol>; readonly calls: ReadonlySet<ts.CallExpression> } {
  const symbols: Set<ts.Symbol> = new Set();
  const calls: Set<ts.CallExpression> = new Set();
  if (restoredCollections.size === 0 || testCallback.body === undefined) {
    return { symbols, calls };
  }
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "push"
    ) {
      const targets: ts.Symbol[] = mockSymbols(checker, node.expression.expression);
      if (targets.some((t: ts.Symbol): boolean => restoredCollections.has(t))) {
        for (const arg of node.arguments) {
          const unwrapped: ts.Expression = unwrapExpression(arg);
          const rootCall: ts.CallExpression | undefined = rootCallExpression(unwrapped);
          if (rootCall !== undefined && isSpyOnCall(rootCall)) {
            calls.add(rootCall);
          }
          for (const sym of mockSymbols(checker, unwrapped)) {
            symbols.add(sym);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(testCallback.body);
  return { symbols, calls };
}

/**
 * 收集单个文件顶层、`describe` 一级语句、`beforeAll`/`beforeEach` 钩子函数以及 `test`/`it` 用例回调内针对共享目标的 `spyOn(...)` 调用及其作用域链；
 * 同一处 `spyOn` 经多个准备钩子共用的辅助函数到达时只记第一次。
 *
 * @param params 类型检查器、文件 AST 与测试文件集合
 * @returns 套件级与用例内共享目标 `spyOn` 列表及每个子套件作用域到父套件作用域的映射
 */
function collectTopLevelSpyCalls({ checker, source, testFileSet }: TopLevelSpyCallsParams): TopLevelSpyCallsResult {
  const calls: ScopedSpyCall[] = [];
  const seenCalls: Set<ts.CallExpression> = new Set<ts.CallExpression>();
  const parentScopeByScope: Map<ts.Node, ts.Node> = new Map<ts.Node, ts.Node>();
  const visitTestCaseBody = (
    node: ts.Node,
    scope: ts.Node,
    testCallback: ts.FunctionLikeDeclaration
  ): void => {
    if (ts.isCallExpression(node) && isSpyOnCall(node)) {
      if (
        !seenCalls.has(node) &&
        isSharedSpyTarget(checker, node.arguments[0], testCallback)
      ) {
        seenCalls.add(node);
        calls.push({
          call: node,
          origin: "test",
          scope,
          setupRestores: undefined,
          testCallback,
        });
      }
    }
    ts.forEachChild(node, (child: ts.Node): void => {
      visitTestCaseBody(child, scope, testCallback);
    });
  };
  const visitTopLevel = (node: ts.Node, scope: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node)) {
      if (isDescribeCall(node)) {
        parentScopeByScope.set(node, scope);
        for (const argument of node.arguments) {
          const target: ts.Expression = unwrapExpression(argument);
          if ((ts.isArrowFunction(target) || ts.isFunctionExpression(target)) && target.body !== undefined) {
            ts.forEachChild(target.body, (child: ts.Node): void => {
              visitTopLevel(child, node);
            });
          } else {
            visitTopLevel(argument, scope);
          }
        }
        return;
      }
      if (isTestCaseCall(node)) {
        for (const argument of node.arguments) {
          const target: ts.Expression = unwrapExpression(argument);
          if ((ts.isArrowFunction(target) || ts.isFunctionExpression(target)) && target.body !== undefined) {
            visitTestCaseBody(target.body, scope, target);
          }
        }
        return;
      }
      const setupHook: string | undefined = lifecycleHookName(node, SETUP_HOOK_FUNCTIONS);
      if (setupHook !== undefined) {
        const origin: SpyCallOrigin = setupHook === "beforeAll" ? "beforeAll" : "beforeEach";
        const { spyCalls, restores }: HookFunctionCalls = collectHookFunctionCalls({ checker, hookCall: node, testFileSet });
        for (const call of spyCalls) {
          if (seenCalls.has(call)) continue;
          seenCalls.add(call);
          calls.push({ call, origin, scope, setupRestores: restores });
        }
        return;
      }
      if (isSpyOnCall(node)) {
        calls.push({ call: node, origin: "top-level", scope, setupRestores: undefined });
      }
    }
    ts.forEachChild(node, (child: ts.Node): void => {
      visitTopLevel(child, scope);
    });
  };
  ts.forEachChild(source, (child: ts.Node): void => {
    visitTopLevel(child, source);
  });
  return { calls, parentScopeByScope };
}

/** 单个套件作用域上注册的清理钩子里的还原调用，按钩子种类分开记录。 */
interface ScopeCleanupRestores {
  /** `afterAll` 钩子里的还原调用。 */
  readonly afterAll: RestoreSet;
  /** `afterEach` 钩子里的还原调用。 */
  readonly afterEach: RestoreSet;
}

/**
 * 一次遍历收集文件内各套件作用域的 `afterAll`/`afterEach` 钩子（可传递进入 `test/` 下辅助函数）里的还原调用。
 *
 * @param checker TypeScript 类型检查器
 * @param source 测试文件 AST
 * @param testFileSet 仓库内全部测试与测试辅助文件绝对路径集合
 * @returns 套件作用域到按钩子种类划分的还原记录
 */
function collectCleanupRestores(
  checker: ts.TypeChecker,
  source: ts.SourceFile,
  testFileSet: ReadonlySet<string>
): ReadonlyMap<ts.Node, ScopeCleanupRestores> {
  const restoresByScope: Map<ts.Node, ScopeCleanupRestores> = new Map();
  const visitHooks = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const hookName: string | undefined = lifecycleHookName(node, CLEANUP_HOOK_FUNCTIONS);
      if (hookName !== undefined) {
        const scope: ts.Node = enclosingSuiteScope(node, source);
        let scopeRestores: ScopeCleanupRestores | undefined = restoresByScope.get(scope);
        if (scopeRestores === undefined) {
          scopeRestores = { afterAll: emptyRestoreSet(), afterEach: emptyRestoreSet() };
          restoresByScope.set(scope, scopeRestores);
        }
        const target: RestoreSet = hookName === "afterAll" ? scopeRestores.afterAll : scopeRestores.afterEach;
        const { restores }: HookFunctionCalls = collectHookFunctionCalls({ checker, hookCall: node, testFileSet });
        target.global ||= restores.global;
        for (const symbol of restores.symbols) target.symbols.add(symbol);
        for (const collection of restores.collections) target.collections.add(collection);
      }
    }
    ts.forEachChild(node, visitHooks);
  };
  visitHooks(source);
  return restoresByScope;
}

/**
 * 收集各作用域顶层同步位置（不在任何回调内）的还原调用。
 *
 * @param checker TypeScript 类型检查器
 * @param source 测试文件 AST
 * @returns 套件作用域到顶层同步还原记录
 */
function collectSyncRestores(checker: ts.TypeChecker, source: ts.SourceFile): ReadonlyMap<ts.Node, RestoreSet> {
  const restoresByScope: Map<ts.Node, RestoreSet> = new Map();
  const visitSyncRestores = (node: ts.Node, scope: ts.Node, inFunction: boolean): void => {
    if (!inFunction && ts.isCallExpression(node) && (isGlobalMockRestoreCall(node) || isMockRestoreCall(node))) {
      let scopeRestores: RestoreSet | undefined = restoresByScope.get(scope);
      if (scopeRestores === undefined) {
        scopeRestores = emptyRestoreSet();
        restoresByScope.set(scope, scopeRestores);
      }
      recordRestoreCall(checker, node, scopeRestores);
    }
    if (isFunctionLikeDeclaration(node)) {
      const describeCall: ts.CallExpression | undefined = describeCallbackParent(node);
      const nextScope: ts.Node = describeCall ?? scope;
      const nextInFunction: boolean = describeCall !== undefined ? inFunction : true;
      ts.forEachChild(node, (child: ts.Node): void => {
        visitSyncRestores(child, nextScope, nextInFunction);
      });
      return;
    }
    ts.forEachChild(node, (child: ts.Node): void => {
      visitSyncRestores(child, scope, inFunction);
    });
  };
  visitSyncRestores(source, source, false);
  return restoresByScope;
}

/** `isRestoredByCleanup` 参数对象。 */
interface CleanupRestoreCheckParams {
  /** `spyOn` 所在的直接套件作用域。 */
  readonly scope: ts.Node;
  /** 绑定的替身变量符号（未绑定变量时为 `undefined`）。 */
  readonly symbol: ts.Symbol | undefined;
  /** 子套件作用域到父套件作用域的映射。 */
  readonly parentScopeByScope: ReadonlyMap<ts.Node, ts.Node>;
  /** 各套件作用域的清理钩子还原记录。 */
  readonly cleanupRestores: ReadonlyMap<ts.Node, ScopeCleanupRestores>;
  /** 是否承认 `afterAll` 里的还原（套件级监听为 true；`test` 用例局部监听为 false，防止跨用例污染）。 */
  readonly acceptAfterAll: boolean;
  /** 是否同时承认 `afterEach` 里的还原（`beforeEach` 与 `test` 创建的监听）。 */
  readonly acceptAfterEach: boolean;
}

/**
 * 判断监听是否在所属作用域或其祖先作用域的清理钩子中还原。
 *
 * @param params 作用域、绑定符号、父作用域映射、清理钩子还原记录与可接受的钩子种类
 * @returns 已在合法作用域还原时返回 true
 */
function isRestoredByCleanup({
  scope,
  symbol,
  parentScopeByScope,
  cleanupRestores,
  acceptAfterAll,
  acceptAfterEach,
}: CleanupRestoreCheckParams): boolean {
  for (let current: ts.Node | undefined = scope; current !== undefined; current = parentScopeByScope.get(current)) {
    const restores: ScopeCleanupRestores | undefined = cleanupRestores.get(current);
    if (acceptAfterAll && restoresSpy(restores?.afterAll, symbol)) return true;
    if (acceptAfterEach && restoresSpy(restores?.afterEach, symbol)) return true;
  }
  return false;
}

/**
 * 按创建位置给出未恢复监听的诊断文案。
 *
 * @param origin 监听创建位置
 * @param label 绑定变量名或 `spyOn(...)`
 * @returns 诊断文案（不含文件位置前缀）
 */
function spyRestoreProblemText(origin: SpyCallOrigin, label: string): string {
  if (origin === "test") {
    return `test-local ${label} spies on a shared/global target without try/finally or afterEach restoration: ` +
      "wrap it in try/finally calling .mockRestore(), or restore it in afterEach";
  }
  const hooks: string = origin === "beforeEach" ? "afterEach/afterAll" : "afterAll";
  return `${origin} ${label} must be restored in ${hooks} of the same or an enclosing suite: ` +
    "call .mockRestore() when spying on a real function, or mock.restore() when the target may already be a mock " +
    "(spyOn then returns that mock and .mockRestore() clears its implementation)";
}

/**
 * 检查 `test/` 下所有测试与辅助文件里的套件级 `spyOn`（顶层、`describe` 一级语句与 `beforeAll`/`beforeEach`
 * 钩子函数）以及用例内针对全局/共享对象的 `spyOn` 是否按规恢复。
 *
 * @param params program、类型检查器与待检查文件列表
 * @returns 未按规恢复 `spyOn` 的问题列表
 */
export function collectTopLevelSpyRestoreProblems({
  projectRoot,
  program,
  checker,
  testFiles,
}: TopLevelSpyRestoreParams): readonly string[] {
  const problems: string[] = [];
  const testFileSet: ReadonlySet<string> = new Set(testFiles);
  for (const path of testFiles) {
    const source: ts.SourceFile | undefined = program.getSourceFile(path);
    if (source === undefined) continue;
    const { calls, parentScopeByScope }: TopLevelSpyCallsResult = collectTopLevelSpyCalls({ checker, source, testFileSet });
    if (calls.length === 0) continue;
    const cleanupRestores: ReadonlyMap<ts.Node, ScopeCleanupRestores> = collectCleanupRestores(checker, source, testFileSet);
    let syncRestores: ReadonlyMap<ts.Node, RestoreSet> | undefined;
    for (const { call, origin, scope, setupRestores, testCallback } of calls) {
      const symbol: ts.Symbol | undefined = boundSpySymbol(checker, call);
      if (restoresSpy(setupRestores, symbol)) continue;
      if (origin === "top-level") {
        syncRestores ??= collectSyncRestores(checker, source);
        if (restoresSpy(syncRestores.get(scope), symbol)) continue;
      }
      if (
        origin === "test" &&
        testCallback !== undefined &&
        isRestoredByTryFinally({ checker, call, symbol, testCallback, testFileSet })
      ) {
        continue;
      }
      if (origin === "test" && testCallback !== undefined) {
        const cleanedCollections: Set<ts.Symbol> = new Set();
        for (let current: ts.Node | undefined = scope; current !== undefined; current = parentScopeByScope.get(current)) {
          const restores: ScopeCleanupRestores | undefined = cleanupRestores.get(current);
          if (restores !== undefined) {
            for (const c of restores.afterEach.collections) cleanedCollections.add(c);
          }
        }
        const tracked: {
          readonly symbols: ReadonlySet<ts.Symbol>;
          readonly calls: ReadonlySet<ts.CallExpression>;
        } = collectCollectionTrackedSpies(checker, testCallback, cleanedCollections);
        if (tracked.calls.has(call) || (symbol !== undefined && tracked.symbols.has(symbol))) {
          continue;
        }
      }
      if (isRestoredByCleanup({
        scope,
        symbol,
        parentScopeByScope,
        cleanupRestores,
        acceptAfterAll: origin !== "test",
        acceptAfterEach: origin === "beforeEach" || origin === "test",
      })) continue;
      const callSource: ts.SourceFile = call.getSourceFile();
      const { line, character }: ts.LineAndCharacter =
        callSource.getLineAndCharacterOfPosition(call.getStart(callSource));
      const label: string = symbol === undefined ? "spyOn(...)" : symbol.name;
      problems.push(`${relative(projectRoot, callSource.fileName)}:${line + 1}:${character + 1}: ${spyRestoreProblemText(origin, label)}`);
    }
  }
  return problems;
}
