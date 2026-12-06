import ts from "typescript";

export {
  createTypeCheckProgram,
  parseSourceFile,
  readTypeCheckCompilerOptions,
  sourceFilesUnder,
} from "./tsProgram";
export {
  collectSharedConstantProblems,
  declarationName,
  enclosingFunctionName,
  hasJsDoc,
  isExported,
  isLiteralConstant,
  isObjectFreezeCall,
  lineOfPosition,
  moduleCacheInitializerKind,
} from "./astPredicates";

/**
 * import/export 是否在运行时求值目标模块；空声明仍保留副作用，纯类型引用被擦除。
 *
 * @param node 导入或导出声明节点
 * @returns 会在运行期产生模块依赖边时返回 true
 */
export function isRuntimeModuleEdge(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return false;
    const clause: ts.NamedExportBindings | undefined = node.exportClause;
    return clause === undefined || !ts.isNamedExports(clause) || clause.elements.length === 0 ||
      clause.elements.some((element: ts.ExportSpecifier): boolean => !element.isTypeOnly);
  }
  const clause: ts.ImportClause | undefined = node.importClause;
  if (clause === undefined) return true;
  if (clause.phaseModifier === ts.SyntaxKind.TypeKeyword) return false;
  if (clause.name !== undefined) return true;
  const bindings: ts.NamedImportBindings | undefined = clause.namedBindings;
  return bindings === undefined || !ts.isNamedImports(bindings) || bindings.elements.length === 0 ||
    bindings.elements.some((element: ts.ImportSpecifier): boolean => !element.isTypeOnly);
}

/**
 * 一处运行期模块引用。`names` 是取用的导出名（默认导出记为 `default`）；命名空间
 * 绑定取其属性访问。命名空间被整体传出、`export *`、结果未绑定的动态导入等无法
 * 静态确定取用范围的形态记为 null。
 */
export interface RuntimeModuleReference {
  /** 模块导入或导出说明符文本。 */
  readonly specifier: string;
  /** 静态确定取用的导出符号名列表；全量传出或无法确定时为 null。 */
  readonly names: readonly string[] | null;
  /** 引用节点在源文件中的起始位置，供报告行号。 */
  readonly start: number;
}

/**
 * 静态字符串字面量说明符；模板插值与动态表达式不参与判定。
 *
 * @param node 待提取的表达式节点
 * @returns 字符串字面量文本，否则返回 undefined
 */
function literalSpecifier(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

/**
 * 标识符是否只出现在类型位置（如 `typeof ns`），这类引用在运行期被擦除。
 *
 * @param node 待检查的 AST 节点
 * @returns 位于类型位置时返回 true
 */
function isInTypePosition(node: ts.Node): boolean {
  for (let parent: ts.Node | undefined = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isTypeNode(parent)) return true;
    if (ts.isStatement(parent) || ts.isSourceFile(parent)) return false;
  }
  return false;
}

/**
 * 标识符是否只是属性访问、对象字面量或类成员里的成员名。
 *
 * @param node 待检查的标识符节点
 * @returns 作为属性或方法成员名时返回 true
 */
function isMemberName(node: ts.Identifier): boolean {
  const parent: ts.Node = node.parent;
  return (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) ||
    ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent) ||
    ts.isPropertySignature(parent)) && parent.name === node;
}

/**
 * 命名空间绑定在本文件里取用的属性名：`ns.x` 与 `ns["x"]` 记名，展开进对象字面量
 * （`{ ...ns }`）只是转交替身、不记名；被整体传出或以其它方式使用时返回 null。
 * 按标识符文本匹配，不区分同名遮蔽。
 *
 * @param source 源文件 AST
 * @param binding 命名空间绑定的标识符节点
 * @returns 被访问的导出属性名列表，存在不透明用法时返回 null
 */
function namespaceMemberNames(source: ts.SourceFile, binding: ts.Identifier): readonly string[] | null {
  const names: string[] = [];
  let opaque: boolean = false;
  const visit = (node: ts.Node): void => {
    if (opaque) return;
    if (ts.isIdentifier(node) && node !== binding && node.text === binding.text && !isInTypePosition(node)) {
      const parent: ts.Node = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        names.push(parent.name.text);
      } else if (
        ts.isElementAccessExpression(parent) && parent.expression === node &&
        (ts.isStringLiteral(parent.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(parent.argumentExpression))
      ) {
        names.push(parent.argumentExpression.text);
      } else if (isMemberName(node)) {
        // `other.ns`、`{ ns: 1 }` 里的同名属性名不是对绑定的引用。
      } else if (!ts.isSpreadAssignment(parent)) {
        opaque = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return opaque ? null : names;
}

/**
 * `import()` / `require()` 的结果被解构时取出属性名，绑定为命名空间时取其属性访问；其余用法按整模块计。
 *
 * @param source 源文件 AST
 * @param call `import()` 或 `require()` 调用表达式节点
 * @returns 静态确定的导出名列表，无法静态确定时返回 null
 */
function loadedBindingNames(source: ts.SourceFile, call: ts.CallExpression): readonly string[] | null {
  let node: ts.Node = call;
  while (
    ts.isAwaitExpression(node.parent) ||
    ts.isParenthesizedExpression(node.parent) ||
    ts.isAsExpression(node.parent) ||
    ts.isSatisfiesExpression(node.parent) ||
    ts.isNonNullExpression(node.parent)
  ) {
    node = node.parent;
  }
  const declaration: ts.Node = node.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== node) return null;
  if (ts.isIdentifier(declaration.name)) return namespaceMemberNames(source, declaration.name);
  if (!ts.isObjectBindingPattern(declaration.name)) return null;
  const names: string[] = [];
  for (const element of declaration.name.elements) {
    if (element.dotDotDotToken !== undefined) return null;
    const property: ts.PropertyName | ts.BindingName = element.propertyName ?? element.name;
    if (!ts.isIdentifier(property) && !ts.isStringLiteral(property)) return null;
    names.push(property.text);
  }
  return names;
}

/**
 * 取出一个模块的全部运行期模块引用：静态 `import`/`export … from`、`import()` 与
 * `require()`。纯类型引用被擦除，不进入结果；只认 AST 节点，字符串夹具里的路径
 * 不会被误判成引用。`source` 必须带父节点指针解析（`setParentNodes: true`）。
 *
 * @param source 带父节点指针的源文件 AST
 * @returns 运行期模块引用列表
 */
export function runtimeModuleReferences(source: ts.SourceFile): readonly RuntimeModuleReference[] {
  const references: RuntimeModuleReference[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const specifier: string | undefined = literalSpecifier(node.moduleSpecifier);
      if (specifier === undefined || !isRuntimeModuleEdge(node)) return;
      const clause: ts.ImportClause | undefined = node.importClause;
      const bindings: ts.NamedImportBindings | undefined = clause?.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        references.push({ specifier, names: namespaceMemberNames(source, bindings.name), start: node.getStart(source) });
        return;
      }
      const names: string[] = clause?.name === undefined ? [] : ["default"];
      for (const element of bindings?.elements ?? []) {
        if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
      }
      references.push({ specifier, names, start: node.getStart(source) });
      return;
    }
    if (ts.isExportDeclaration(node)) {
      const specifier: string | undefined = literalSpecifier(node.moduleSpecifier);
      if (specifier === undefined || !isRuntimeModuleEdge(node)) return;
      const clause: ts.NamedExportBindings | undefined = node.exportClause;
      if (clause === undefined || !ts.isNamedExports(clause)) {
        references.push({ specifier, names: null, start: node.getStart(source) });
        return;
      }
      const names: string[] = [];
      for (const element of clause.elements) {
        if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
      }
      references.push({ specifier, names, start: node.getStart(source) });
      return;
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const specifier: string | undefined = literalSpecifier(node.arguments[0]);
      if (specifier !== undefined) {
        references.push({ specifier, names: loadedBindingNames(source, node), start: node.getStart(source) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return references;
}
