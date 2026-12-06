import { relative } from "node:path";
import ts from "typescript";
import {
  declarationName,
  hasJsDoc,
  isExported,
  isVoidOrNeverReturnType,
  lineOf,
  unwrapParamInterfaceName,
} from "./astPredicates";
import type { SourceFileRuleParams } from "./astPredicates";

/** `packages/cache/` 导出或模块头注必须覆盖的单项生命周期语义规则。 */
interface CacheLifecycleField {
  /** 失败报告中的稳定字段名。 */
  readonly name: string;
  /** 中文 JSDoc 中可表达该字段语义的受控词组。 */
  readonly pattern: RegExp;
}

/** 缓存模块 JSDoc 必须同时覆盖的生命周期字段。 */
const CACHE_LIFECYCLE_FIELDS: readonly Readonly<CacheLifecycleField>[] = [
  { name: "fill", pattern: /填|写入|注入|建立|创建|登记|加入|收到|派生|缓存|灌入/ },
  { name: "clear", pattern: /清理|清空|清除|删除|移除|释放|重置|停止|退出|结算|摘除|到期|销毁|淘汰|失效|撤销|归零|清零|作废|排空|关闭|结束/ },
  { name: "rebuild", pattern: /重建|重启|新 isolate|新进程|新生命周期|启动时|初始|恢复为空|销毁|崩溃|冷启动|重新创建|重新启动|从空|从 null|从 false/ },
  { name: "capacity", pattern: /容量|上限|有界|最多|固定|恒定|不超过|同阶|单例|唯一|一个|TTL|条目数|槽位|每群|每个|按群|按 chatId/ },
  { name: "eviction", pattern: /淘汰|清理策略|到期|删除|清空|清除|移除|释放|结算|摘除|销毁|作废|归零|清零|排空|重写|覆盖|关闭|结束|不淘汰|不设 TTL|不设超时|无需额外.*清理/ },
];

/**
 * 提取文件中全部 JSDoc 正文；普通块注释不能替代生命周期契约。
 * @param source 源文件 AST。
 * @returns 拼接后的全部 JSDoc 文本。
 */
function allJsDocText(source: ts.SourceFile): string {
  const comments: string[] = [];
  for (const match of source.text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    const comment: string | undefined = match[0];
    if (comment !== undefined) comments.push(comment);
  }
  return comments.join("\n");
}

/**
 * `packages/cache/` 下每个导出都要有 JSDoc，状态模块还须覆盖完整生命周期字段。
 * @param params 被检查文件及 AST。
 * @returns 缓存模块 JSDoc 违规列表。
 */
export function collectCacheJsDocProblems({
  projectRoot,
  path,
  source,
}: SourceFileRuleParams): readonly string[] {
  const problems: string[] = [];
  const relativePath: string = relative(projectRoot, path);
  let hasExportedCacheState: boolean = false;
  for (const statement of source.statements) {
    if (!isExported(statement)) continue;
    if (ts.isVariableStatement(statement)) {
      hasExportedCacheState = true;
      if (hasJsDoc(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        problems.push(`${relativePath}:${lineOf(source, declaration)} export ${declarationName(declaration)} lacks JSDoc`);
      }
      continue;
    }
    if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    ) {
      if (!hasJsDoc(statement)) {
        problems.push(`${relativePath}:${lineOf(source, statement)} export ${declarationName(statement)} lacks JSDoc`);
      }
    }
  }
  if (hasExportedCacheState) {
    const jsDocText: string = allJsDocText(source);
    for (const field of CACHE_LIFECYCLE_FIELDS) {
      if (!field.pattern.test(jsDocText)) {
        problems.push(`${relativePath}:1 cache module JSDoc lacks lifecycle field ${field.name}`);
      }
    }
  }
  return problems;
}

/**
 * 检查顶层函数与类方法的 JSDoc、`@param`、`@returns` 以及解构参数接口属性的 JSDoc。
 * @param params 被检查文件及 AST。
 * @returns 函数与参数接口 JSDoc 缺失问题列表。
 */
export function collectFunctionJsDocProblems({
  projectRoot,
  path,
  source,
}: SourceFileRuleParams): readonly string[] {
  const problems: string[] = [];
  const relativePath: string = relative(projectRoot, path);
  const interfacesByName: Map<string, ts.InterfaceDeclaration> = new Map();
  const checkedInterfaces: Set<string> = new Set();
  for (const statement of source.statements) {
    if (ts.isInterfaceDeclaration(statement)) {
      interfacesByName.set(statement.name.text, statement);
    }
  }

  /**
   * 检查参数接口的全部属性签名是否带有 JSDoc。
   * @param iface 待核对的接口声明节点。
   */
  function checkInterfaceProperties(iface: ts.InterfaceDeclaration): void {
    if (checkedInterfaces.has(iface.name.text)) return;
    checkedInterfaces.add(iface.name.text);
    for (const member of iface.members) {
      if (ts.isPropertySignature(member) && !hasJsDoc(member)) {
        problems.push(
          `${relativePath}:${lineOf(source, member)} interface ${iface.name.text} ` +
          `property ${declarationName(member)} lacks JSDoc`
        );
      }
    }
  }

  for (const iface of interfacesByName.values()) {
    if (/(?:Params|Options)$/.test(iface.name.text)) {
      checkInterfaceProperties(iface);
    }
  }

  /**
   * 核对单个函数或方法实现的 JSDoc、`@param`、`@returns` 及解构参数接口文档。
   * @param node 函数或方法实现节点。
   * @param name 展示用的声明名。
   * @param docNodes 与该实现关联的重载及实现节点列表。
   */
  function checkCallable(
    node: ts.FunctionDeclaration | ts.MethodDeclaration,
    name: string,
    docNodes: readonly (ts.FunctionDeclaration | ts.MethodDeclaration)[]
  ): void {
    const location: string = `${relativePath}:${lineOf(source, node)}`;
    if (!docNodes.some(hasJsDoc)) {
      problems.push(`${location} function ${name} lacks JSDoc`);
    }
    const paramTags: string[] = [];
    let hasReturns: boolean = false;
    for (const docNode of docNodes) {
      for (const tag of ts.getJSDocTags(docNode)) {
        const text: string | undefined = ts.getTextOfJSDocComment(tag.comment)?.trim();
        if (text === undefined || text.length === 0) continue;
        if (ts.isJSDocParameterTag(tag)) {
          paramTags.push(tag.name.getText(source));
        } else if (ts.isJSDocReturnTag(tag)) {
          hasReturns = true;
        }
      }
    }
    const positionalNames: Set<string> = new Set();
    for (const parameter of node.parameters) {
      if (ts.isIdentifier(parameter.name)) positionalNames.add(parameter.name.text);
    }
    for (const parameter of node.parameters) {
      if (ts.isIdentifier(parameter.name)) {
        const paramName: string = parameter.name.text;
        const matched: boolean = paramTags.some(
          (tagName: string): boolean => tagName === paramName || tagName.startsWith(`${paramName}.`)
        );
        if (!matched) {
          problems.push(`${location} function ${name} lacks @param JSDoc for ${paramName}`);
        }
      } else {
        const hasDestructuredTag: boolean = paramTags.some((tagName: string): boolean => {
          const dotIdx: number = tagName.indexOf(".");
          return !positionalNames.has(dotIdx === -1 ? tagName : tagName.slice(0, dotIdx));
        });
        if (!hasDestructuredTag) {
          problems.push(`${location} function ${name} lacks @param JSDoc for destructured parameter`);
        }
        if (ts.isObjectBindingPattern(parameter.name)) {
          const ifaceName: string | undefined = unwrapParamInterfaceName(parameter.type);
          const iface: ts.InterfaceDeclaration | undefined =
            ifaceName === undefined ? undefined : interfacesByName.get(ifaceName);
          if (iface !== undefined) checkInterfaceProperties(iface);
        }
      }
    }
    if (!isVoidOrNeverReturnType(node.type) && !hasReturns) {
      problems.push(`${location} function ${name} lacks @returns JSDoc`);
    }
  }

  /**
   * 扫描顶层语句或类成员列表，归并重载签名后逐一校验函数与方法文档。
   * @param nodes 待扫描的语句或类成员节点数组。
   */
  function scanCallables(nodes: readonly ts.Node[]): void {
    let pendingOverloads: (ts.FunctionDeclaration | ts.MethodDeclaration)[] = [];
    for (const node of nodes) {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
        if (node.body === undefined) {
          pendingOverloads.push(node);
          continue;
        }
        const name: string = declarationName(node);
        const docNodes: (ts.FunctionDeclaration | ts.MethodDeclaration)[] = [];
        for (const overload of pendingOverloads) {
          if (declarationName(overload) === name) docNodes.push(overload);
        }
        docNodes.push(node);
        pendingOverloads = [];
        checkCallable(node, name, docNodes);
      } else {
        pendingOverloads = [];
        if (ts.isClassDeclaration(node)) scanCallables(node.members);
      }
    }
  }

  scanCallables(source.statements);
  return problems;
}
