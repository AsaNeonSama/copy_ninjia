import ts from "typescript";
import { globalPropertyName } from "./staticAccess";

/** 逐文件源码约定规则的公共入参。 */
export interface SourceFileRuleParams {
  /** 仓库根，用于把绝对路径压成报告里的相对路径。 */
  readonly projectRoot: string;
  /** 被检查文件的绝对路径。 */
  readonly path: string;
  /** 该文件唯一一次解析得到的 AST；调用方负责用它跑完所有适用规则。 */
  readonly source: ts.SourceFile;
}

/**
 * 将源文件内的字符偏移转换为从 1 开始的行号。
 *
 * @param source TypeScript 源文件 AST。
 * @param position 字符偏移（如 `node.getStart(source)`）。
 * @returns 从 1 开始的行号。
 */
export function lineOfPosition(source: ts.SourceFile, position: number): number {
  return source.getLineAndCharacterOfPosition(position).line + 1;
}

/**
 * 返回节点起始位置（跳过前导注释与空白）所在的从 1 开始的行号。
 *
 * @param source TypeScript 源文件 AST。
 * @param node 目标语法节点。
 * @returns 从 1 开始的行号。
 */
export function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return lineOfPosition(source, node.getStart());
}

/**
 * 向上查找包含指定 AST 节点的最近命名函数声明名。
 *
 * @param node 起始 AST 节点。
 * @returns 最近外层 `FunctionDeclaration` 的函数名；不存在或为匿名声明时返回 `undefined`。
 */
export function enclosingFunctionName(node: ts.Node): string | undefined {
  let owner: ts.Node | undefined = node.parent;
  while (owner !== undefined && !ts.isFunctionDeclaration(owner)) {
    owner = owner.parent;
  }
  return owner?.name?.text;
}

/**
 * 判断声明是否带有 export 修饰符。
 *
 * @param node 待检查的 AST 节点
 * @returns 带有 `export` 修饰符时返回 true
 */
export function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((modifier: ts.ModifierLike): boolean => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
}

/**
 * 判断声明是否带有 JSDoc。
 *
 * @param node 待检查的 AST 节点
 * @returns 存在 JSDoc 注释或标签时返回 true
 */
export function hasJsDoc(node: ts.Node): boolean {
  return ts.getJSDocCommentsAndTags(node).length > 0;
}

/**
 * 剥掉 `as const` / `satisfies T` / 多余括号，拿到真正的初始化表达式。
 *
 * @param expression 待剥离的表达式节点
 * @returns 剥离外层类型包装与括号后的表达式
 */
function unwrapTypeWrappers(expression: ts.Expression): ts.Expression {
  let current: ts.Expression = expression;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * 模块级纯字面量及其组合；含函数、句柄、变量引用或展开的装配表达式不属于此类。
 *
 * @param expression 待检查的初始化表达式节点
 * @returns 为纯字面量常量表达式时返回 true
 */
export function isLiteralConstant(expression: ts.Expression): boolean {
  const value: ts.Expression = unwrapTypeWrappers(expression);
  if (ts.isLiteralExpression(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword) return true;
  if (ts.isPrefixUnaryExpression(value)) return isLiteralConstant(value.operand);
  if (ts.isBinaryExpression(value)) return isLiteralConstant(value.left) && isLiteralConstant(value.right);
  if (ts.isArrayLiteralExpression(value)) return value.elements.every(isLiteralConstant);
  if (ts.isObjectLiteralExpression(value)) {
    return value.properties.every((property: ts.ObjectLiteralElementLike): boolean =>
      ts.isPropertyAssignment(property) &&
      !ts.isComputedPropertyName(property.name) &&
      isLiteralConstant(property.initializer)
    );
  }
  return false;
}

/**
 * 判断表达式是否为 `Object.freeze(...)` 调用。
 *
 * @param expression 待检查的表达式节点
 * @returns 为 `Object.freeze` 调用时返回 true
 */
export function isObjectFreezeCall(expression: ts.Expression): boolean {
  return ts.isCallExpression(expression) &&
    globalPropertyName(expression.expression, "Object") === "freeze";
}

/** 实例本身跨调用保存运行时状态的构造器；RegExp、Intl 格式化器等无状态句柄不在此列。 */
const MODULE_CACHE_CONSTRUCTORS: readonly string[] = [
  "Map", "Set", "WeakMap", "WeakSet", "AsyncLocalStorage",
];

/**
 * 模块顶层 Map/Set、AsyncLocalStorage 与 holder 都是跨调用长期存活的状态，必须进入
 * 带 owner 的 packages/cache/。consts 下的 ReadonlySet 是静态查找表，不属于运行时缓存。
 *
 * @param expression 变量声明的初始化表达式
 * @returns 命中的缓存构造类型名称（如 `"Map"` 或 `"holder"`），非模块级缓存时返回 null
 */
export function moduleCacheInitializerKind(expression: ts.Expression): string | null {
  const initializer: ts.Expression = unwrapTypeWrappers(expression);
  if (
    ts.isNewExpression(initializer) &&
    ts.isIdentifier(initializer.expression) &&
    MODULE_CACHE_CONSTRUCTORS.includes(initializer.expression.text)
  ) {
    return initializer.expression.text;
  }
  if (!ts.isObjectLiteralExpression(initializer)) return null;
  const hasCurrent: boolean = initializer.properties.some(
    (property: ts.ObjectLiteralElementLike): boolean =>
      ts.isPropertyAssignment(property) &&
      (
        (ts.isIdentifier(property.name) && property.name.text === "current") ||
        (ts.isStringLiteral(property.name) && property.name.text === "current")
      )
  );
  return hasCurrent ? "holder" : null;
}

/**
 * 判断声明类型是不是只读容器。
 *
 * @param type 变量声明的类型标注节点
 * @returns 为只读容器类型节点时返回 true
 */
function isReadonlyContainerTypeNode(type: ts.TypeNode | undefined): boolean {
  if (type === undefined) return false;
  if (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword) return true;
  if (ts.isTypeReferenceNode(type)) {
    const READONLY_TYPE_NAMES: readonly string[] = [
      "Readonly", "ReadonlyArray", "ReadonlySet", "ReadonlyMap",
    ];
    return READONLY_TYPE_NAMES.includes(type.typeName.getText());
  }
  return false;
}

/**
 * 判断声明类型是不是裸的可变容器。
 *
 * @param type 变量声明的类型标注节点
 * @returns 为可变容器类型节点时返回 true
 */
function isMutableContainerTypeNode(type: ts.TypeNode | undefined): boolean {
  if (type === undefined) return false;
  if (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type)) return true;
  if (ts.isTypeReferenceNode(type)) {
    const MUTABLE_TYPE_NAMES: readonly string[] = ["Record", "Array", "Set", "Map"];
    return MUTABLE_TYPE_NAMES.includes(type.typeName.getText());
  }
  return false;
}

/**
 * 检查共享常量容器是否使用编译期 readonly，且没有运行期 `Object.freeze`。
 *
 * @param expression 常量初始化表达式
 * @param type 常量声明的类型标注节点
 * @param path 用于构造报错信息的源码位置标识
 * @returns 需要报告的问题描述；没问题则为空数组
 */
export function collectSharedConstantProblems(
  expression: ts.Expression,
  type: ts.TypeNode | undefined,
  path: string
): string[] {
  const inner: ts.Expression = unwrapTypeWrappers(expression);

  if (isObjectFreezeCall(inner)) {
    return [
      `${path} must not use Object.freeze: shared constants rely on readonly types, ` +
      "and freezing costs an order of magnitude on every read (see AGENTS.md 常量)",
    ];
  }

  const isContainerLiteral: boolean =
    ts.isArrayLiteralExpression(inner) || ts.isObjectLiteralExpression(inner);
  const isContainerCall: boolean =
    (ts.isCallExpression(inner) || ts.isNewExpression(inner)) &&
    (isReadonlyContainerTypeNode(type) || isMutableContainerTypeNode(type));
  if (!isContainerLiteral && !isContainerCall) return [];

  if (!isReadonlyContainerTypeNode(type)) {
    return [
      `${path} is a shared container and must be declared with a readonly type ` +
      "(readonly T[] / Readonly<T> / ReadonlyArray<T> / ReadonlyMap / ReadonlySet)",
    ];
  }
  return [];
}

/**
 * 返回声明名称；匿名声明回退为语法节点名称。
 *
 * @param node 声明节点
 * @returns 声明标识符文本或语法节点类型名
 */
export function declarationName(node: ts.Node): string {
  if ("name" in node && node.name !== undefined) {
    return (node.name as ts.Node).getText();
  }
  return ts.SyntaxKind[node.kind];
}

/**
 * 判断函数或方法的声明返回类型是否仅为 `void`/`never`（含 `Promise<void>`、`Promise<never>` 及其联合）。
 *
 * @param typeNode 返回类型语法节点
 * @returns 不需要 `@returns` 说明时返回 true
 */
export function isVoidOrNeverReturnType(typeNode: ts.TypeNode | undefined): boolean {
  if (typeNode === undefined) return true;
  if (
    typeNode.kind === ts.SyntaxKind.VoidKeyword ||
    typeNode.kind === ts.SyntaxKind.NeverKeyword
  ) {
    return true;
  }
  if (
    ts.isTypeReferenceNode(typeNode) &&
    typeNode.typeName.getText() === "Promise" &&
    typeNode.typeArguments?.length === 1
  ) {
    return isVoidOrNeverReturnType(typeNode.typeArguments[0]);
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.every(isVoidOrNeverReturnType);
  }
  return false;
}

/**
 * 拆解解构对象参数的类型引用名称，剥离外层 `Readonly<T>`。
 *
 * @param typeNode 参数类型语法节点
 * @returns 接口名称；非简单类型引用时返回 undefined
 */
export function unwrapParamInterfaceName(typeNode: ts.TypeNode | undefined): string | undefined {
  if (typeNode === undefined || !ts.isTypeReferenceNode(typeNode)) return undefined;
  const name: string = typeNode.typeName.getText();
  if (name === "Readonly" && typeNode.typeArguments?.length === 1) {
    return unwrapParamInterfaceName(typeNode.typeArguments[0]);
  }
  return name;
}
