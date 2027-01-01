import { extname, join, relative } from "node:path";
import type ts from "typescript";
import {
  FAULT_INJECTION_BOUNDARIES,
  FAULT_INJECTION_TESTS,
} from "./faultInjectionRegistry";
import type { FaultInjectionBoundary } from "./faultInjectionRegistry";
import { relativeModuleCandidates, resolveRelativeModule } from "./moduleGraph";
import type { RelativeModuleCandidates } from "./moduleGraph";
import { pathExists, statOptionalPath } from "./pathStat";
import { parseSourceFile, runtimeModuleReferences, sourceFilesUnder } from "./sourceAnalysis";
import type { RuntimeModuleReference } from "./sourceAnalysis";

export {
  FAULT_INJECTION_BOUNDARIES,
  FAULT_INJECTION_TESTS,
} from "./faultInjectionRegistry";
export type { FaultInjectionBoundary } from "./faultInjectionRegistry";

/**
 * `bun run test:fault-injection` 的清单必须覆盖全部持久化 / 停机 / Worker 生命周期用例。
 *
 * 清单手工维护在 `./faultInjectionRegistry.ts` 的 FAULT_INJECTION_TESTS 并由本模块再导出，
 * 是这套套件的唯一权威；scripts/testFaultInjection.ts 按它执行 `bun test --isolate`。
 *
 * 本模块按测试 harness 与生产恢复/生命周期边界的值导入给出机器可判的下界。
 * 归属按解析后的路径判定，包含动态 import 与目录入口 `index.ts`，忽略纯类型引用。
 * 兼容入口这类混合主题模块可把边界限定到具体导出：只有取用其中之一（命名空间按
 * 属性访问判定），或以无法静态确定取用范围的形态引用时，才要求登记。
 *
 * 判定只做下界，不禁止清单里出现别的文件：不依赖 harness 的故障注入用例（例如
 * readiness mock 整文件生效的那种）没有机器可判的特征，由维护者登记。
 */

/**
 * 该引用是否触及边界：未限定导出的边界按整模块计，无法确定取用范围的引用同样计入。
 *
 * @param reference 运行期模块引用记录
 * @param boundary 故障注入边界声明
 * @returns 引用触及该边界时返回 true
 */
function usesBoundary(reference: RuntimeModuleReference, boundary: FaultInjectionBoundary): boolean {
  if (boundary.exports === undefined || reference.names === null) return true;
  return reference.names.some((name: string): boolean => boundary.exports?.includes(name) === true);
}

/**
 * 相对说明符解析成绝对 `.ts` 路径，供与 harness 的真实路径比对：优先 `<说明符>.ts`，
 * 不存在时取目录入口 `<说明符>/index.ts`。
 *
 * 按路径比对，同名不同目录的模块不计入。裸说明符（`bun:test`、`grammy/types`）
 * 返回 undefined，直接跳过。
 *
 * @param importerPath 发起引用的源文件绝对路径
 * @param specifier 模块说明符
 * @param fileTexts 可选的预加载文件正文缓存（绝对路径 → 文本），避免重复探测磁盘
 * @returns 解析后的 `.ts` 文件绝对路径，非相对说明符时返回 undefined
 */
async function resolvedSpecifierPath(
  importerPath: string,
  specifier: string,
  fileTexts?: ReadonlyMap<string, string>
): Promise<string | undefined> {
  const resolved: RelativeModuleCandidates | undefined = relativeModuleCandidates(importerPath, specifier);
  if (resolved === undefined) return undefined;
  const extension: string = extname(resolved.base);
  if (extension === ".ts" || extension === ".tsx") return resolved.base;
  return (await resolveRelativeModule(specifier, importerPath, fileTexts)) ?? resolved.candidates[0];
}

/**
 * 核对清单里的每条路径都真实存在且只出现一次。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @param listed 清单中的相对路径列表
 * @returns 重复或缺失路径的问题列表
 */
async function collectListedPathProblems(
  projectRoot: string,
  listed: readonly string[]
): Promise<readonly string[]> {
  const problems: string[] = [];
  const seen: Set<string> = new Set<string>();
  for (const path of listed) {
    if (seen.has(path)) problems.push(`test:fault-injection lists ${path} more than once`);
    seen.add(path);
    if (!(await pathExists(join(projectRoot, path)))) {
      problems.push(`test:fault-injection lists a file that does not exist: ${path}`);
    }
  }
  return problems;
}

/**
 * 核对 `test:fault-injection` 的清单：列出的路径都存在且不重复，且每个使用受约束
 * 恢复和生命周期边界的用例文件都已登记。listed 缺省为 FAULT_INJECTION_TESTS。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @param listed 待核对的故障注入测试相对路径清单
 * @param fileTexts 可选的预加载文件正文缓存（绝对路径 → 文本），避免重复读盘
 * @returns 漏登记或路径失效的违规问题列表
 */
export async function collectFaultInjectionSuiteProblems(
  projectRoot: string,
  listed: readonly string[] = FAULT_INJECTION_TESTS,
  fileTexts?: ReadonlyMap<string, string>
): Promise<readonly string[]> {
  const problems: string[] = [...(await collectListedPathProblems(projectRoot, listed))];
  const listedSet: ReadonlySet<string> = new Set<string>(listed);
  const requiredModules: Map<string, FaultInjectionBoundary> = new Map();
  for (const harness of FAULT_INJECTION_BOUNDARIES) {
    const harnessPath: string = join(projectRoot, harness.path);
    if ((await statOptionalPath(harnessPath))?.isFile() !== true) {
      problems.push(`declared fault-injection boundary does not exist: ${harness.path}`);
      continue;
    }
    requiredModules.set(harnessPath, harness);
  }
  const testRoot: string = join(projectRoot, "test");
  if ((await statOptionalPath(testRoot))?.isDirectory() !== true) {
    problems.push("test directory does not exist; the fault-injection suite cannot be verified");
    return problems;
  }
  for (const path of sourceFilesUnder(testRoot).sort()) {
    if (!path.endsWith(".test.ts") && !path.endsWith(".test.tsx")) continue;
    const relativePath: string = relative(projectRoot, path);
    if (listedSet.has(relativePath)) continue;
    const source: ts.SourceFile = await parseSourceFile(path, fileTexts?.get(path));
    for (const reference of runtimeModuleReferences(source)) {
      const resolved: string | undefined = await resolvedSpecifierPath(path, reference.specifier, fileTexts);
      if (resolved === undefined) continue;
      const harness: FaultInjectionBoundary | undefined = requiredModules.get(resolved);
      if (harness === undefined || !usesBoundary(reference, harness)) continue;
      problems.push(
        `${relativePath} uses ${harness.path} (${harness.purpose}) ` +
        "but is missing from FAULT_INJECTION_TESTS"
      );
      break;
    }
  }
  return problems;
}
