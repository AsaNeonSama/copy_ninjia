/**
 * 根 `package.json` 的 `packageManager` 字段解析边界：
 * 构建、发布验收、热路径门禁校准与安装器隔离夹具共用同一份 `bun@<version>` 校验逻辑。
 */

import { join } from "node:path";
import { isPlainRecord } from "../packages/libs/record";

/** `package.json#packageManager` 声明 Bun 运行时版本的固定形态。 */
export const PACKAGE_MANAGER_BUN_PATTERN: Readonly<RegExp> = /^bun@(\S+)$/;

/** 解析 `package.json` 后返回的原始清单对象与锁定的 Bun 版本。 */
export interface PackageManifestWithBunVersion {
  /** `package.json` 原始顶层对象。 */
  readonly manifest: Readonly<Record<string, unknown>>;
  /** `packageManager` 字段声明的 `bun@<version>` 完整字符串。 */
  readonly packageManager: string;
  /** 从 `packageManager` 提取的 Bun 版本号（不含 `bun@` 前缀）。 */
  readonly bunVersion: string;
}

/**
 * 从已解析的 `package.json` 对象中提取 `packageManager` 声明的 Bun 版本号。
 *
 * @param manifest 已解析的 `package.json` 未知值
 * @returns 符合 `bun@<version>` 形态时返回版本字符串，否则返回 `null`
 */
export function parsePackageManagerBunVersion(manifest: unknown): string | null {
  if (!isPlainRecord(manifest) || typeof manifest.packageManager !== "string") {
    return null;
  }
  const match: RegExpExecArray | null = PACKAGE_MANAGER_BUN_PATTERN.exec(
    manifest.packageManager
  );
  return match === null ? null : match[1]!;
}

/**
 * 读取指定仓库根目录下的 `package.json` 并严格解析其 `packageManager` 声明的 Bun 版本。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @returns 清单对象、`packageManager` 原始字段值与解析后的 Bun 版本号
 */
export async function readPackageManifestWithBunVersion(
  projectRoot: string
): Promise<PackageManifestWithBunVersion> {
  const manifest: unknown = await Bun.file(join(projectRoot, "package.json")).json();
  const bunVersion: string | null = parsePackageManagerBunVersion(manifest);
  if (bunVersion === null || !isPlainRecord(manifest)) {
    throw new Error("package.json packageManager must declare a bun@<version> runtime.");
  }
  return {
    manifest,
    packageManager: manifest.packageManager as string,
    bunVersion,
  };
}

/**
 * 读取指定仓库根目录下的 `package.json` 并返回其 `packageManager` 锁定的 Bun 版本号。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @returns `packageManager` 声明的 Bun 版本号（不含 `bun@` 前缀）
 */
export async function readPackageManagerBunVersion(projectRoot: string): Promise<string> {
  return (await readPackageManifestWithBunVersion(projectRoot)).bunVersion;
}
