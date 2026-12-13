import { readdirSync } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Stats } from "node:fs";
import { STATE_MANAGED_CHAT_LIMIT } from "../packages/consts/storage";
import { WED_MEMBER_LIMIT } from "../packages/consts/wed";
import { atomicWriteText, syncDirectory } from "../packages/libs/atomicFile";
import { InputValidationError, invalidInput, readJsonInput } from "../packages/libs/inputValidation";
import { parseWedMemberFile, parseWedMemberFileName, serializeWedMemberEntries } from "../packages/libs/wedMemberFile";
import { parseSourceOutputRoots } from "./migrations/cli";
import {
  migrationPathContains,
  readMigrationFileRecordWithMtime,
  readMigrationFileRecords,
} from "./migrations/files";
import type { MigrationFileRecord, MigrationFileRecordWithMtime } from "./migrations/files";
import { parseWedMemberSourceFile, windowWedMemberEntries } from "./migrations/wedMemberWindow/members";

/** 停机备份与产物中 /wed 成员文件所在的相对目录。 */
const WED_DIRECTORY: string = "memory/wed";
/** 暂存目录仅当前账号可进入，部署权限由运维按清单手工恢复。 */
const STAGING_DIRECTORY_MODE: number = 0o700;
/** 产物与校验清单只允许当前账号读写。 */
export const STAGING_FILE_MODE: number = 0o600;
/** ready.json 与 incomplete.json 的 JSON 缩进。 */
const JSON_INDENT: number = 2;

/** `prepareWedMemberWindowMigration` 执行 `/wed` 成员文件冷迁移的源与输出目录选项。 */
export interface WedMemberWindowMigrationOptions {
  /** 停机备份源目录路径。 */
  readonly sourceRoot: string;
  /** 迁移产物输出的新建目录路径。 */
  readonly outputRoot: string;
}

/** `/wed` 成员文件冷迁移完成后的汇总结果与校验清单。 */
export interface WedMemberWindowMigrationResult {
  /** 写入全部保留成员的统一进入时间戳（Unix 毫秒，取自迁移开始时刻）。 */
  readonly enteredAt: number;
  /** 本次参与迁移的群文件总数。 */
  readonly chatCount: number;
  /** 各群迁移后保留的成员总数。 */
  readonly keptMembers: number;
  /** 超出 `WED_MEMBER_LIMIT` 从各群最早一端截断的成员总数。 */
  readonly truncatedMembers: number;
  /** 停机备份源目录的真实绝对路径。 */
  readonly sourceRoot: string;
  /** 迁移产物输出目录的绝对路径。 */
  readonly outputRoot: string;
  /** 源目录参与迁移文件的相对路径、SHA-256 与权限清单。 */
  readonly sourceFiles: readonly MigrationFileRecord[];
  /** 输出目录生成文件的相对路径、SHA-256 与权限清单。 */
  readonly outputFiles: readonly MigrationFileRecord[];
}

/**
 * 枚举源目录 `memory/wed` 下参与迁移的群文件相对路径（按文件名升序排列）：
 * - 仅纳入文件名合法的 `<负安全整数 chatId>.json`，未提交的 `*.tmp` 等非 `.json` 项跳过；
 * - 群文件总数上限为 `STATE_MANAGED_CHAT_LIMIT`，目录为软链接或非目录时拒绝。
 *
 * @param source 停机备份源目录的真实绝对路径
 * @returns 排序后的参与迁移文件相对路径列表
 */
async function sourceMemberPaths(source: string): Promise<readonly string[]> {
  const directory: string = join(source, WED_DIRECTORY);
  const stats: Stats = await lstat(directory);
  if (!stats.isDirectory() || stats.isSymbolicLink()) return invalidInput(directory, "$type", "a directory without symbolic links");
  const paths: string[] = [];
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith(".json")) continue;
    parseWedMemberFileName(name, join(directory, name));
    paths.push(join(WED_DIRECTORY, name));
  }
  if (paths.length > STATE_MANAGED_CHAT_LIMIT) return invalidInput(directory, "$", `at most ${STATE_MANAGED_CHAT_LIMIT} group files`);
  return paths;
}

/** 停机备份 `memory/wed` 源快照：文件清单与用于复核不可变性的 `mtimeMs` 列表。 */
interface WedMemberSourceSnapshot {
  /** 排序后的参与迁移文件相对路径列表。 */
  readonly paths: readonly string[];
  /** 参与迁移文件的相对路径、SHA-256 与权限属主清单。 */
  readonly sourceFiles: readonly MigrationFileRecord[];
  /** 与 `sourceFiles` 一一对应的单次 `lstat` 修改时间（毫秒）。 */
  readonly mtimesMs: readonly number[];
}

/**
 * 读取停机备份 `memory/wed` 的完整源快照（路径清单、SHA-256、权限属主与 `mtimeMs`）。
 *
 * @param source 停机备份源目录的真实绝对路径
 * @returns 源快照（含路径、文件清单与 `mtimeMs`）
 */
async function readSourceMemberSnapshot(source: string): Promise<WedMemberSourceSnapshot> {
  const paths: readonly string[] = await sourceMemberPaths(source);
  const sourceFiles: MigrationFileRecord[] = [];
  const mtimesMs: number[] = [];
  for (const path of paths) {
    const { record, mtimeMs }: MigrationFileRecordWithMtime =
      await readMigrationFileRecordWithMtime(source, path);
    sourceFiles.push(record);
    mtimesMs.push(mtimeMs);
  }
  return { paths, sourceFiles, mtimesMs };
}

/**
 * 将停机备份中的成员 ID 数组冷迁移为 `{ id, enteredAt }` 滑窗格式产物：
 * 1. 核对 `outputRoot` 为源目录之外的新建目录，先落盘 `incomplete.json` 记录源清单；
 * 2. 每群按原进入顺序保留末尾至多 `WED_MEMBER_LIMIT` 个 ID，赋予本次迁移开始时刻 `enteredAt`，并按生产读取器回读校验；
 * 3. 复核源目录清单、元数据与 `mtimeMs` 未发生变动后写入 `ready.json` 并移除 `incomplete.json`；若中途失败则保留现场，重跑须指定新 `outputRoot`。
 *
 * @param options 迁移源目录与输出目录选项
 * @returns 迁移汇总统计与源/产物文件清单
 */
export async function prepareWedMemberWindowMigration({ sourceRoot, outputRoot }: WedMemberWindowMigrationOptions): Promise<WedMemberWindowMigrationResult> {
  const source: string = await realpath(sourceRoot);
  const output: string = join(await realpath(dirname(resolve(outputRoot))), basename(resolve(outputRoot)));
  if (migrationPathContains(source, output) || migrationPathContains(output, source)) {
    return invalidInput(output, "$path", "a new directory outside the source backup");
  }
  const initialSnapshot: WedMemberSourceSnapshot = await readSourceMemberSnapshot(source);
  const { paths, sourceFiles }: WedMemberSourceSnapshot = initialSnapshot;
  await mkdir(output, { mode: STAGING_DIRECTORY_MODE });
  await mkdir(join(output, WED_DIRECTORY), { recursive: true, mode: STAGING_DIRECTORY_MODE });
  await atomicWriteText(join(output, "incomplete.json"), JSON.stringify({ sourceFiles }, null, JSON_INDENT), STAGING_FILE_MODE);
  const enteredAt: number = Date.now();
  let keptMembers: number = 0;
  let truncatedMembers: number = 0;
  for (const path of paths) {
    const ids: readonly number[] = parseWedMemberSourceFile(await readJsonInput(join(source, path)), join(source, path));
    const target: string = join(output, path);
    await atomicWriteText(target, serializeWedMemberEntries(windowWedMemberEntries(ids, enteredAt)), STAGING_FILE_MODE);
    const kept: number = parseWedMemberFile(await readJsonInput(target), target).size;
    keptMembers += kept;
    truncatedMembers += ids.length - kept;
  }
  const finalSnapshot: WedMemberSourceSnapshot = await readSourceMemberSnapshot(source);
  if (
    JSON.stringify(finalSnapshot.sourceFiles) !== JSON.stringify(initialSnapshot.sourceFiles) ||
    JSON.stringify(finalSnapshot.mtimesMs) !== JSON.stringify(initialSnapshot.mtimesMs)
  ) {
    return invalidInput(source, "$snapshot", "an unchanged cold backup including metadata");
  }
  const outputFiles: readonly MigrationFileRecord[] = await readMigrationFileRecords(output, paths);
  const result: WedMemberWindowMigrationResult = {
    enteredAt, chatCount: paths.length, keptMembers, truncatedMembers,
    sourceRoot: source, outputRoot: output, sourceFiles, outputFiles,
  };
  await atomicWriteText(join(output, "ready.json"), `${JSON.stringify(result, null, JSON_INDENT)}\n`, STAGING_FILE_MODE);
  await Bun.file(join(output, "incomplete.json")).delete();
  await syncDirectory(join(output, "incomplete.json"));
  return result;
}

/**
 * `/wed` 成员滑窗冷迁移 CLI 执行入口：支持 `--help` 说明输出、正常迁移落盘以及校验/运行失败的退出码映射。
 *
 * @param args 命令行参数列表（不含可执行文件与脚本路径）
 * @returns CLI 退出码（成功或 `--help` 为 `0`，失败为 `1`）
 */
export async function runWedMemberWindowMigrationCli(
  args: readonly string[] = Bun.argv.slice(2)
): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    console.log("bun run migrate:wed-member-window --source-root <cold-backup> --output-root <new-directory>\n" +
      "Stop the service and verify inactive before taking an external backup of memory/wed/ with ownership, modes and SHA-256.\n" +
      "Only the 17.2.1 format (arrays of member IDs) is accepted; deployments behind 17.2.1 must first upgrade to 17.2.1 and complete its migrations.\n" +
      `Each chat keeps its last ${WED_MEMBER_LIMIT} member IDs in order; every entry is written as { id, enteredAt } with the migration start time.\n` +
      "The source remains unchanged. Only ready.json marks validated output; after interruption rerun into a new output directory.\n" +
      "Verify output hashes, then manually replace memory/wed/<chatId>.json while stopped.\n" +
      "Restore original ownership/modes from sourceFiles; ensure the service can write memory/wed/ and its files.\n" +
      "Validate configuration and state before startup; retain the backup until service stability is confirmed.");
    return 0;
  }
  try {
    const result: WedMemberWindowMigrationResult = await prepareWedMemberWindowMigration(parseSourceOutputRoots(args));
    console.log(`Wed member window migration prepared: ${result.outputRoot}/ready.json. Manual replacement while stopped is required.`);
    return 0;
  } catch (error: unknown) {
    console.error(error instanceof InputValidationError
      ? error.message
      : "Wed member window migration failed; source backup and incomplete output are retained. No deployment files were replaced.");
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runWedMemberWindowMigrationCli();
}
