/**
 * 停机冷迁移脚本共用的暂存目录初始化、源备份不可变复核与 `incomplete.json` / `ready.json` 清单事务脚手架。
 */

import type { Stats } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { atomicWriteText, syncDirectory } from "../../packages/libs/atomicFile";
import { isErrno } from "../../packages/libs/errno";
import { invalidInput } from "../../packages/libs/inputValidation";
import { migrationPathContains } from "./files";
import type { MigrationFileRecord } from "./files";

/** 暂存目录仅当前账号可进入，部署权限由运维按清单手工恢复。 */
export const STAGING_DIRECTORY_MODE: number = 0o700;

/** 暂存产物与校验清单只允许当前账号读写。 */
export const STAGING_FILE_MODE: number = 0o600;

/** `ready.json` 与 `incomplete.json` 的 JSON 缩进空格数。 */
export const STAGING_JSON_INDENT: number = 2;

/** 规范化后的源备份根与新建输出目录绝对路径。 */
export interface ResolvedSourceAndOutputRoots {
  /** 停机备份源目录的真实绝对路径。 */
  readonly source: string;
  /** 迁移产物新建输出目录的规范化绝对路径。 */
  readonly output: string;
}

/** 源快照不可变复核所需的清单与单次 `lstat` 修改时间集合。 */
export interface ComparableMigrationSnapshot {
  /** 参与迁移文件的相对路径、SHA-256 与权限属主清单。 */
  readonly sourceFiles: readonly MigrationFileRecord[];
  /** 与 `sourceFiles` 一一对应的单次 `lstat` 修改时间（毫秒）。 */
  readonly mtimesMs: readonly number[];
}

/** `initializeMigrationStaging` 的暂存目录与 `incomplete.json` 落盘选项。 */
export interface InitializeMigrationStagingOptions {
  /** 尚未创建的迁移产物输出目录绝对路径。 */
  readonly output: string;
  /** 需在输出目录内预先创建的相对子目录列表。 */
  readonly subdirectories: readonly string[];
  /** 写入 `incomplete.json` 的初始清单载荷。 */
  readonly incompletePayload: Readonly<Record<string, unknown>>;
}

/** `assertUnchangedMigrationSnapshot` 的快照前后比对参数。 */
export interface AssertUnchangedMigrationSnapshotOptions {
  /** 源备份根目录绝对路径（用于报错定位）。 */
  readonly source: string;
  /** 迁移前采集的源快照。 */
  readonly initial: ComparableMigrationSnapshot;
  /** 迁移后重新采集的源快照。 */
  readonly final: ComparableMigrationSnapshot;
  /** 源备份发生变动时报错中的期望描述。 */
  readonly expectedDescription: string;
}

/**
 * 断言指定路径为真实目录且本身不是符号链接；缺失或形态不符时抛错。
 *
 * @param directory 待校验的目录路径
 */
export async function assertUnlinkedDirectory(directory: string): Promise<void> {
  const stats: Stats = await lstat(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    invalidInput(directory, "$type", "a directory without symbolic links");
  }
}

/**
 * 检查可选目录是否存在：不存在（`ENOENT`）返回 `false`；存在但为符号链接或非目录时拒绝。
 *
 * @param directory 待检查的可选目录路径
 * @returns 目录真实存在且无符号链接时返回 `true`，`ENOENT` 时返回 `false`
 */
export async function checkOptionalUnlinkedDirectory(directory: string): Promise<boolean> {
  try {
    await assertUnlinkedDirectory(directory);
    return true;
  } catch (error: unknown) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

/**
 * 规范化停机备份源目录与新建输出目录，并拒绝两者存在任何包含或重叠关系。
 *
 * @param sourceRoot 原始 `--source-root` 路径
 * @param outputRoot 原始 `--output-root` 路径
 * @returns 规范化后的源目录与输出目录绝对路径
 */
export async function resolveMigrationSourceAndOutput(
  sourceRoot: string,
  outputRoot: string
): Promise<ResolvedSourceAndOutputRoots> {
  const source: string = await realpath(sourceRoot);
  const resolvedOutput: string = resolve(outputRoot);
  const output: string = join(await realpath(dirname(resolvedOutput)), basename(resolvedOutput));
  if (migrationPathContains(source, output) || migrationPathContains(output, source)) {
    return invalidInput(output, "$path", "a new directory outside the source backup");
  }
  return { source, output };
}

/**
 * 创建隔离输出根目录及声明的子目录，并先原子写入 `incomplete.json` 标记迁移尚未完成。
 *
 * @param options 输出根目录、子目录清单与 `incomplete.json` 载荷
 */
export async function initializeMigrationStaging({
  output,
  subdirectories,
  incompletePayload,
}: InitializeMigrationStagingOptions): Promise<void> {
  await mkdir(output, { mode: STAGING_DIRECTORY_MODE });
  for (const subdirectory of subdirectories) {
    await mkdir(join(output, subdirectory), { recursive: true, mode: STAGING_DIRECTORY_MODE });
  }
  await atomicWriteText(
    join(output, "incomplete.json"),
    JSON.stringify(incompletePayload, null, STAGING_JSON_INDENT),
    STAGING_FILE_MODE
  );
}

/**
 * 复核源备份在迁移前后内容哈希、权限属主与 `mtimeMs` 全程未变。
 *
 * @param options 源根路径、迁移前后快照与报错期望文案
 */
export function assertUnchangedMigrationSnapshot({
  source,
  initial,
  final,
  expectedDescription,
}: AssertUnchangedMigrationSnapshotOptions): void {
  if (
    !Bun.deepEquals(final.sourceFiles, initial.sourceFiles, true) ||
    !Bun.deepEquals(final.mtimesMs, initial.mtimesMs, true)
  ) {
    invalidInput(source, "$snapshot", expectedDescription);
  }
}

/**
 * 原子写出最终 `ready.json` 清单，再删除 `incomplete.json` 并同步输出目录。
 *
 * @param output 迁移产物输出目录绝对路径
 * @param result 写入 `ready.json` 的完整迁移结果对象
 */
export async function finalizeMigrationStaging(
  output: string,
  result: unknown
): Promise<void> {
  const incompletePath: string = join(output, "incomplete.json");
  await atomicWriteText(
    join(output, "ready.json"),
    `${JSON.stringify(result, null, STAGING_JSON_INDENT)}\n`,
    STAGING_FILE_MODE
  );
  await Bun.file(incompletePath).delete();
  await syncDirectory(incompletePath);
}
