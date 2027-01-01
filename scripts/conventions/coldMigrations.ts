import { readdirSync } from "node:fs";
import { basename, join } from "node:path";

import { ACTIVE_COLD_MIGRATION_EDGES } from "../migrations/active";
import type { ColdMigrationEdge } from "../migrations/active";
import { statOptionalPath } from "./pathStat";

/** `package.json` 中用于核对冷迁移命令入口的 `scripts` 字段结构。 */
interface ProjectPackageJson {
  readonly scripts?: Readonly<Record<string, string>>;
}

/** `scripts/migrations/` 中与活跃边无关的共享冷迁移基础设施文件名白名单。 */
const SHARED_MIGRATION_INFRA_ENTRIES: ReadonlySet<string> = new Set([
  "active.ts",
  "cli.ts",
  "files.ts",
  "staging.ts",
]);

/** 匹配仓库 `scripts/` 下冷迁移入口脚本的文件名模式。 */
const MIGRATION_ENTRY_FILE_PATTERN: Readonly<RegExp> = /^migrate.*\.ts$/;

/**
 * 由冷迁移入口路径（如 `scripts/migrateWedMemberWindow.ts`）推导其在 `scripts/migrations/` 下对应的实现目录名（如 `wedMemberWindow`）。
 *
 * @param entryPath 冷迁移入口脚本相对路径
 * @returns 推导出的子目录名，不满足 `migrate<Name>.ts` 命名形态时返回 `null`
 */
function expectedMigrationHelperDir(entryPath: string): string | null {
  const fileName: string = basename(entryPath);
  if (!fileName.startsWith("migrate") || !fileName.endsWith(".ts")) return null;
  const stem: string = fileName.slice("migrate".length, -".ts".length);
  if (stem.length === 0) return null;
  return `${stem[0]!.toLowerCase()}${stem.slice(1)}`;
}

/**
 * 核对 package 与 `scripts/` 目录只暴露 `migrations/active.ts` 声明的冷迁移边，一条不多、一条不少，且无孤儿冷迁移脚本或实现目录残留。
 *
 * @param projectRoot 仓库根目录绝对路径
 * @returns 冷迁移脚本声明不一致、缺失入口或残留孤儿脚本的违规信息列表
 */
export async function collectColdMigrationProblems(
  projectRoot: string
): Promise<readonly string[]> {
  const packageJson: ProjectPackageJson =
    await Bun.file(join(projectRoot, "package.json")).json() as ProjectPackageJson;
  const scripts: Readonly<Record<string, string>> = packageJson.scripts ?? {};
  const migrationCommands: string[] = Object.keys(scripts).filter(
    (command: string): boolean => command.startsWith("migrate:")
  ).sort();
  const declaredCommands: string[] = ACTIVE_COLD_MIGRATION_EDGES.map(
    (edge: ColdMigrationEdge): string => edge.command
  ).sort();
  const declaredEntryPaths: ReadonlySet<string> = new Set(
    ACTIVE_COLD_MIGRATION_EDGES.map((edge: ColdMigrationEdge): string => edge.entryPath)
  );
  const allowedMigrationSubEntries: Set<string> = new Set(SHARED_MIGRATION_INFRA_ENTRIES);
  for (const edge of ACTIVE_COLD_MIGRATION_EDGES) {
    const helperDir: string | null = expectedMigrationHelperDir(edge.entryPath);
    if (helperDir !== null) allowedMigrationSubEntries.add(helperDir);
  }
  const problems: string[] = [];
  if (migrationCommands.join(",") !== declaredCommands.join(",")) {
    problems.push(
      "package.json must expose exactly the declared active cold migration commands " +
      (declaredCommands.length === 0 ? "(none)" : declaredCommands.join(", "))
    );
  }
  for (const edge of ACTIVE_COLD_MIGRATION_EDGES) {
    if (scripts[edge.command] !== edge.invocation) {
      problems.push(`${edge.command} must invoke ${edge.invocation}`);
    }
    if (!(await Bun.file(join(projectRoot, edge.entryPath)).exists())) {
      problems.push(`active cold migration entry does not exist: ${edge.entryPath}`);
    }
  }
  const scriptsDir: string = join(projectRoot, "scripts");
  if ((await statOptionalPath(scriptsDir))?.isDirectory() === true) {
    const scriptEntries: readonly string[] = readdirSync(scriptsDir).sort();
    for (const name of scriptEntries) {
      if (!MIGRATION_ENTRY_FILE_PATTERN.test(name)) continue;
      const relativeEntry: string = `scripts/${name}`;
      if (!declaredEntryPaths.has(relativeEntry)) {
        problems.push(`orphan cold migration script is not declared in ACTIVE_COLD_MIGRATION_EDGES: ${relativeEntry}`);
      }
    }
  }
  const migrationsDir: string = join(projectRoot, "scripts", "migrations");
  if ((await statOptionalPath(migrationsDir))?.isDirectory() === true) {
    const subEntries: readonly string[] = readdirSync(migrationsDir).sort();
    for (const name of subEntries) {
      if (!allowedMigrationSubEntries.has(name)) {
        problems.push(`orphan cold migration artifact under scripts/migrations/: scripts/migrations/${name}`);
      }
    }
  }
  return problems;
}
