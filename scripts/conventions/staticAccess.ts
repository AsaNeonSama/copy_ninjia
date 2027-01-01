import ts from "typescript";

/**
 * 判断 AST 节点是否为字符串字面量或无插值模板字面量。
 *
 * @param node 待检查的 AST 节点
 * @returns 为字符串字面量或无插值模板字面量时返回 true
 */
export function isStringLiteralNode(
  node: ts.Node
): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

/**
 * 提取静态字符串字面量或无插值模板字面量的文本（自动剥离括号与类型断言）；计算表达式返回 undefined。
 *
 * @param node 待检查的 AST 节点
 * @returns 静态字符串字面量文本，否则返回 undefined
 */
export function staticStringLiteral(node: ts.Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  const target: ts.Node = unwrapExpression(node);
  return isStringLiteralNode(target) ? target.text : undefined;
}

/**
 * 属性访问或具名解构的静态属性名；rest 与动态下标不产生属性名。
 *
 * @param node 属性访问、下标访问、解构绑定或对象属性节点
 * @returns 静态属性名，无法静态确定时返回 undefined
 */
export function staticPropertyName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return staticStringLiteral(node.argumentExpression);
  if (ts.isBindingElement(node) && node.dotDotDotToken !== undefined) return undefined;
  if (!ts.isBindingElement(node) && !ts.isPropertyAssignment(node) && !ts.isShorthandPropertyAssignment(node)) {
    return undefined;
  }
  const name: ts.PropertyName | ts.BindingName = ts.isBindingElement(node)
    ? node.propertyName ?? node.name
    : node.name;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return ts.isComputedPropertyName(name) ? staticStringLiteral(name.expression) : undefined;
}

/**
 * 判断 AST 节点是否为括号或运行期被擦除的 TypeScript 类型/非空包装表达式。
 *
 * @param node 待检查的 AST 节点
 * @returns 为括号、`as`、`satisfies`、非空断言或尖括号类型断言节点时返回 true
 */
export function isExpressionWrapperNode(
  node: ts.Node
): node is
  | ts.ParenthesizedExpression
  | ts.AsExpression
  | ts.SatisfiesExpression
  | ts.NonNullExpression
  | ts.TypeAssertion {
  return ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node);
}

/**
 * 去掉括号与运行期被擦除的类型标注，不追踪变量别名。
 *
 * @param node 待剥离外层包装的 AST 节点
 * @returns 剥离括号与类型断言后的内层节点
 */
export function unwrapExpression<T extends ts.Node>(node: T): T | ts.Expression {
  let current: T | ts.Expression = node;
  while (isExpressionWrapperNode(current)) {
    current = current.expression;
  }
  return current;
}

/**
 * 沿 `parent` 指针向上跳过外层括号与运行期被擦除的类型/非空包装表达式。
 *
 * @param node 起始父节点
 * @returns 剥离包装表达式后的首个真实父节点
 */
export function unwrapParentNode(node: ts.Node | undefined): ts.Node | undefined {
  let current: ts.Node | undefined = node;
  while (current !== undefined && isExpressionWrapperNode(current)) {
    current = current.parent;
  }
  return current;
}

/**
 * 按名称识别直接全局引用和 globalThis 的静态成员，不解析别名或同名局部绑定。
 *
 * @param node 待检查的 AST 节点
 * @param name 目标全局对象名称
 * @returns 为该全局对象的直接引用或 `globalThis` 成员访问时返回 true
 */
export function isGlobalReference(node: ts.Node, name: string): boolean {
  const reference: ts.Node = unwrapExpression(node);
  if (ts.isIdentifier(reference)) return reference.text === name;
  if (!ts.isPropertyAccessExpression(reference) && !ts.isElementAccessExpression(reference)) return false;
  const owner: ts.Node = unwrapExpression(reference.expression);
  return ts.isIdentifier(owner) && owner.text === "globalThis" && staticPropertyName(reference) === name;
}

/**
 * 类型查询、类型标注及其子节点没有运行期访问。
 *
 * @param node 待检查的 AST 节点
 * @returns 位于 TypeScript 类型节点内部时返回 true
 */
export function isInsideTypeNode(node: ts.Node): boolean {
  for (let parent: ts.Node | undefined = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isTypeNode(parent)) return true;
    if (ts.isSourceFile(parent)) return false;
  }
  return false;
}

/**
 * 识别 `import.meta` 元属性表达式（剥离外层括号与类型断言）。
 *
 * @param node 待检查的 AST 节点
 * @returns 为 `import.meta` 时返回 true
 */
export function isImportMeta(node: ts.Node): boolean {
  const reference: ts.Node = unwrapExpression(node);
  return ts.isMetaProperty(reference) &&
    reference.keywordToken === ts.SyntaxKind.ImportKeyword &&
    reference.name.text === "meta";
}

/**
 * 归属满足 `matchesOwner` 的对象的直接运行期属性访问或具名解构；支持声明、参数默认值与解构赋值。
 * 仅识别当前节点，不追踪别名、动态下标或 rest 中隐含的属性。
 *
 * @param node 待检查的 AST 节点
 * @param matchesOwner 判定属性宿主表达式是否命中目标的谓词
 * @returns 被访问或解构的静态属性名，未命中时返回 undefined
 */
function ownedPropertyName(
  node: ts.Node,
  matchesOwner: (candidate: ts.Node) => boolean
): string | undefined {
  if (isInsideTypeNode(node)) return undefined;
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return matchesOwner(node.expression) ? staticPropertyName(node) : undefined;
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const declaration: ts.Node = node.parent.parent;
    if ((ts.isVariableDeclaration(declaration) || ts.isParameter(declaration)) &&
      declaration.initializer !== undefined && matchesOwner(declaration.initializer)) {
      return staticPropertyName(node);
    }
  }
  if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
    ts.isObjectLiteralExpression(node.parent)) {
    const assignment: ts.Node = node.parent.parent;
    if (ts.isBinaryExpression(assignment) && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      assignment.left === node.parent && matchesOwner(assignment.right)) {
      return staticPropertyName(node);
    }
  }
  return undefined;
}

/**
 * 全局对象的直接运行期属性访问或具名解构；支持声明、参数默认值与解构赋值。
 * 仅识别当前节点，不追踪别名、动态下标或 rest 中隐含的属性。
 *
 * @param node 待检查的 AST 节点
 * @param owner 全局对象名称（如 `"process"`）
 * @returns 被访问或解构的静态属性名，未命中时返回 undefined
 */
export function globalPropertyName(node: ts.Node, owner: string): string | undefined {
  return ownedPropertyName(node, (candidate: ts.Node): boolean => isGlobalReference(candidate, owner));
}

/**
 * `import.meta` 的直接运行期属性访问或具名解构；支持声明、参数默认值与解构赋值。
 * 仅识别当前节点，不追踪别名、动态下标或 rest 中隐含的属性。
 *
 * @param node 待检查的 AST 节点
 * @returns 被访问或解构的静态属性名，未命中时返回 undefined
 */
export function importMetaPropertyName(node: ts.Node): string | undefined {
  return ownedPropertyName(node, isImportMeta);
}
