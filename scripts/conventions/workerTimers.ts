import { relative } from "node:path";
import ts from "typescript";
import { isGlobalReference } from "./staticAccess";

/**
 * Worker isolate 内 timer 的 `unref()` 门禁。
 *
 * Worker 的 timer 由 owner 缓存或状态条目持有、并在失败后重新武装自己，必须
 * `unref()`：isolate 的存活由主线程那条 message port 提供，与 timer 的 ref
 * 状态无关；有序停机由各自的 drain/flush 兑现，随后由主线程 terminate
 * （约束见 docs/cn/04-invariants.md）。
 *
 * 判定按句柄逐个核对：取每次 `setTimeout`/`setInterval` 的赋值目标文本
 * （`const t = …`、`entry.timer = …`、`holder.current = …`），要求在同一函数体内、
 * 该调用之后、且早于下一次写同一目标的 timer 调用之前，出现一次 `<同一目标>.unref()`。
 * 句柄没有落到任何目标上（例如直接 `return setTimeout(...)`）同样拒绝。
 *
 * 范围只到 `packages/workers/`；主线程里有意不 unref 的 timer（由 `finally` 清理的
 * 短命 promise race、停机硬截止）不适用本规则。
 */

/** 一次 timer 安装：句柄落点、字符偏移与它所在的最近函数/文件作用域节点。 */
interface TimerInstall {
  readonly line: number;
  readonly pos: number;
  readonly kind: string;
  /** 句柄落点的源码文本；`null` 表示句柄没有被任何目标接住。 */
  readonly target: string | null;
  readonly scope: ts.Node;
}

/** 一次 `<目标>.unref()` 调用及其所在的最近函数/文件作用域节点。 */
interface UnrefCall {
  readonly pos: number;
  readonly target: string;
  readonly scope: ts.Node;
}

/**
 * 取 timer 调用的赋值目标文本；没有可 unref 的落点时返回 null。
 *
 * @param call `setTimeout` 或 `setInterval` 调用表达式节点
 * @param source 源文件 AST
 * @returns 句柄赋值目标的源码文本，无合法赋值目标时返回 null
 */
function installTarget(call: ts.CallExpression, source: ts.SourceFile): string | null {
  const parent: ts.Node = call.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    parent.right === call &&
    (ts.isIdentifier(parent.left) || ts.isPropertyAccessExpression(parent.left))
  ) {
    return parent.left.getText(source);
  }
  return null;
}

/**
 * 找到包住节点的最近函数体或源文件 AST 节点，以节点引用恒等区分嵌套回调（含同行单行箭头函数）。
 *
 * @param node 待查找外层函数的 AST 节点
 * @returns 最近函数声明/表达式/箭头函数/方法或源文件节点
 */
function enclosingScope(node: ts.Node): ts.Node {
  let scope: ts.Node = node;
  while (
    scope.parent !== undefined &&
    !ts.isFunctionDeclaration(scope) &&
    !ts.isFunctionExpression(scope) &&
    !ts.isArrowFunction(scope) &&
    !ts.isMethodDeclaration(scope)
  ) scope = scope.parent;
  return scope;
}

/**
 * 核对 Worker 模块内的全部 `setTimeout`/`setInterval` 句柄是否在同一作用域内紧随调用 `.unref()`。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @param path 被检查 Worker 源文件的绝对路径
 * @param source 已解析的源文件 AST
 * @returns 未保存句柄或缺少 `.unref()` 的违规问题列表
 */
export function collectWorkerTimerProblems(
  projectRoot: string,
  path: string,
  source: ts.SourceFile
): readonly string[] {
  const problems: string[] = [];
  const relativePath: string = relative(projectRoot, path);
  const installs: TimerInstall[] = [];
  const unrefs: UnrefCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (node.expression.name.text === "unref") {
        unrefs.push({
          pos: node.getStart(source),
          target: node.expression.expression.getText(source),
          scope: enclosingScope(node),
        });
      }
    }
    if (ts.isCallExpression(node)) {
      const timerKind: "setTimeout" | "setInterval" | null = isGlobalReference(node.expression, "setTimeout")
        ? "setTimeout"
        : isGlobalReference(node.expression, "setInterval")
          ? "setInterval"
          : null;
      if (timerKind !== null) {
        const start: number = node.getStart(source);
        installs.push({
          line: source.getLineAndCharacterOfPosition(start).line + 1,
          pos: start,
          kind: timerKind,
          target: installTarget(node, source),
          scope: enclosingScope(node),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const install of installs) {
    const location: string = `${relativePath}:${install.line}`;
    if (install.target === null) {
      problems.push(
        `${location} installs a worker ${install.kind} without keeping the handle: ` +
        "assign it before returning so it can be unref()ed"
      );
      continue;
    }
    // 同一作用域内、同一目标被下一次 timer 调用覆盖之前，必须先 unref 掉本次这一个。
    let boundaryPos: number = Number.POSITIVE_INFINITY;
    for (const other of installs) {
      if (
        other !== install &&
        other.target === install.target &&
        other.scope === install.scope &&
        other.pos > install.pos &&
        other.pos < boundaryPos
      ) {
        boundaryPos = other.pos;
      }
    }
    const unrefed: boolean = unrefs.some(
      (candidate: UnrefCall): boolean =>
        candidate.target === install.target &&
        candidate.scope === install.scope &&
        candidate.pos > install.pos &&
        candidate.pos < boundaryPos
    );
    if (!unrefed) {
      problems.push(
        `${location} installs a worker ${install.kind} without unref(): ` +
        "worker timers must not hold the isolate event loop open"
      );
    }
  }
  return problems;
}
