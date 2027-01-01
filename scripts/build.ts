/** 编译当前 Linux 平台的发行包；仅收集显式列出的受跟踪源码资产，不携带 node_modules。 */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { familySync, GLIBC, MUSL } from "detect-libc";
import type { Dirent } from "node:fs";
import { ACTIVE_COLD_MIGRATION_EDGES } from "./migrations/active";
import { copyFixtureTree } from "./fixtures/copyTree";
import {
  createReleaseCommand,
  listTrackedBundledSourceFiles,
  readBuildSourceTree,
  tryListTrackedBundledSourceFiles,
} from "./release/command";
import { fileSha256 } from "./fileSha256";
import { readPackageManifestWithBunVersion } from "./packageManager";
import type { PackageManifestWithBunVersion } from "./packageManager";
import {
  RELEASE_BUNDLED_PATHS,
  RELEASE_INSTALL_SCRIPT_GLOB,
  RELEASE_VERSION_PATTERN,
} from "../packages/consts/release";
import type { ReleaseCommand } from "./release/command";

/** `stageBundledSourceFiles` 复制发行包白名单源码资产的入参。 */
export interface StageBundledSourceFilesOptions {
  /** 仓库根目录绝对路径。 */
  readonly projectRoot: string;
  /** 发行包暂存根目录绝对路径。 */
  readonly packageRoot: string;
  /** 可选 Git 命令执行器；在 Git 工作树内时严格按 `git ls-files` 清单复制。 */
  readonly sourceCommand: ReleaseCommand | null;
  /** 已核验的干净 Git tree 哈希；非 `null` 时必须通过 `git ls-files` 取得受跟踪清单。 */
  readonly sourceTree: string | null;
}

/**
 * 将发行包随附的源码资产复制到暂存包根目录：
 * - 在 Git 工作树内严格只拷贝 `git ls-files` 返回的受跟踪文件（排除 `.gitignore` 忽略文件与未跟踪杂项）；
 * - 仅当无 Git 仓库（如无 `.git` 的源码归档）且 `sourceTree` 为 `null` 时回退到目录树与 Glob 复制。
 *
 * @param options 源码根、暂存包根及可选 Git 命令与谱系参数
 */
export async function stageBundledSourceFiles({
  projectRoot,
  packageRoot,
  sourceCommand,
  sourceTree,
}: Readonly<StageBundledSourceFilesOptions>): Promise<void> {
  let trackedFiles: readonly string[] | null;
  if (sourceTree !== null) {
    if (sourceCommand === null) {
      throw new Error("Clean sourceTree build requires a Git command runner.");
    }
    trackedFiles = listTrackedBundledSourceFiles(sourceCommand);
  } else if (sourceCommand !== null) {
    trackedFiles = tryListTrackedBundledSourceFiles(sourceCommand);
  } else {
    trackedFiles = null;
  }

  if (trackedFiles !== null) {
    for (const relativePath of trackedFiles) {
      const destination: string = join(packageRoot, relativePath);
      mkdirSync(dirname(destination), { recursive: true, mode: 0o755 });
      await Bun.write(destination, Bun.file(join(projectRoot, relativePath)));
    }
    return;
  }

  for (const relative of RELEASE_BUNDLED_PATHS) {
    await copyFixtureTree(join(projectRoot, relative), join(packageRoot, relative));
  }
  for await (const file of new Bun.Glob(RELEASE_INSTALL_SCRIPT_GLOB).scan(projectRoot)) {
    const destination: string = join(packageRoot, file);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o755 });
    await Bun.write(destination, Bun.file(join(projectRoot, file)));
  }
}

/**
 * 将暂存目录中的 `copy-ninjia/` 打包为 gzip 压缩的 tar 归档（经 Bun 原生 `Bun.Archive.write`）；
 * 遍历时显式拒绝符号链接及非普通文件/目录条目（防止 `Bun.file(symlink)` 跟随软链）。
 *
 * @param stagingRoot 包含 `copy-ninjia/` 目录的暂存根目录绝对路径
 * @param archivePath 目标 `.tar.gz` 归档绝对路径
 */
export async function packReleaseArchive(
  stagingRoot: string,
  archivePath: string
): Promise<void> {
  const packageDir: string = join(stagingRoot, "copy-ninjia");
  if (!lstatSync(packageDir).isDirectory()) {
    throw new Error("Refusing to archive non-regular entry: copy-ninjia");
  }
  const entries: Record<string, Bun.BunFile | { readonly data: string; readonly mode: number }> = {
    "copy-ninjia/": { data: "", mode: 0o755 },
  };
  const visitDirectory = (absoluteDir: string, archivePrefix: string): void => {
    const dirents: Dirent<string>[] = readdirSync(absoluteDir, { withFileTypes: true }).sort(
      (left: Dirent<string>, right: Dirent<string>): number =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );
    for (const dirent of dirents) {
      const fullPath: string = join(absoluteDir, dirent.name);
      const entryPath: string = `${archivePrefix}/${dirent.name}`;
      if (dirent.isDirectory()) {
        entries[`${entryPath}/`] = { data: "", mode: 0o755 };
        visitDirectory(fullPath, entryPath);
      } else if (dirent.isFile()) {
        entries[entryPath] = Bun.file(fullPath);
      } else {
        throw new Error(`Refusing to archive non-regular entry: ${entryPath}`);
      }
    }
  };
  visitDirectory(packageDir, "copy-ninjia");
  await Bun.Archive.write(archivePath, entries, { compress: "gzip" });
}

/** 构建脚本在独立函数内执行，仅当作为主模块直接运行时触发真实打包与子进程检验。 */
async function runBuildCli(): Promise<void> {
  const projectRoot: string = join(import.meta.dir, "..");
  const arguments_: readonly string[] = Bun.argv.slice(2).filter((value: string): boolean => value !== "--");
  if (arguments_.length !== 2 || arguments_[0] !== "--version" || !RELEASE_VERSION_PATTERN.test(arguments_[1]!)) {
    throw new Error("Usage: bun run build -- --version MAJOR.MINOR.PATCH (required, no default).");
  }
  const version: string = arguments_[1]!;
  const sourceCommand: ReleaseCommand | null = Bun.which("git") === null ? null : createReleaseCommand(projectRoot);
  const sourceTree: string | null = sourceCommand === null ? null : readBuildSourceTree(sourceCommand);
  const { manifest, bunVersion }: PackageManifestWithBunVersion =
    await readPackageManifestWithBunVersion(projectRoot);
  if (bunVersion !== Bun.version) throw new Error("Build requires the packageManager Bun version.");
  const libc: string | null = familySync();
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch) || (libc !== GLIBC && libc !== MUSL)) {
    throw new Error("Build requires Linux x64/arm64 with glibc or musl; build natively on each release platform.");
  }
  const platform: string = `linux-${process.arch}${libc === MUSL ? "-musl" : ""}`;
  const assetName: string = `copy-ninjia-${platform}`;
  const outputRoot: string = join(projectRoot, "dist");
  mkdirSync(outputRoot, { recursive: true });
  const stagingRoot: string = mkdtempSync(join(outputRoot, ".build-"));
  const packageRoot: string = join(stagingRoot, "copy-ninjia");

  /**
   * 同步子命令只处理发行暂存目录；失败不产出可上传的包。
   *
   * @param command 待执行的命令行参数列表
   * @param cwd 子命令的工作目录
   */
  function run(command: readonly string[], cwd: string): void {
    const result: Bun.SyncSubprocess<"inherit", "inherit"> = Bun.spawnSync({
      cmd: [...command], cwd, stdout: "inherit", stderr: "inherit",
    });
    if (result.exitCode !== 0) throw new Error(`Build command failed: ${command[0]}`);
  }

  try {
    mkdirSync(packageRoot);
    const executable: string = join(packageRoot, "copy-ninjia");
    const application: Bun.BuildOutput = await Bun.build({
      entrypoints: ["scripts/binary.ts", "packages/workers/diskIOWorker.ts", "packages/workers/aiChatWorker.ts", "packages/workers/antiRaidWorker.ts"].map(
        (path: string): string => join(projectRoot, path)
      ),
      root: projectRoot,
      compile: { outfile: executable, autoloadBunfig: false },
      minify: true,
      sourcemap: "none",
    });
    if (!application.success) throw new AggregateError(application.logs, "Application compilation failed.");
    const installer: Bun.BuildOutput = await Bun.build({
      entrypoints: [join(projectRoot, "scripts/install/runtime.ts")],
      outdir: join(packageRoot, "scripts/install"),
      target: "bun",
      naming: "runtime.js",
      sourcemap: "none",
      // 安装器通过发行包内的 Bun CLI 执行，路径同样以部署工作目录为根。
      define: { "Bun.isStandaloneExecutable": "true" },
    });
    if (!installer.success) throw new AggregateError(installer.logs, "Installer compilation failed.");
    for (const edge of ACTIVE_COLD_MIGRATION_EDGES) {
      const migration: Bun.BuildOutput = await Bun.build({
        entrypoints: [join(projectRoot, edge.entryPath)],
        outdir: join(packageRoot, "scripts/migrations"),
        target: "bun",
        naming: "[name].js",
        sourcemap: "none",
        // bundle 位于包根下的 scripts/migrations/，与 consts 源码目录深度一致，SQL 等资产相对包根解析。
        define: { "Bun.isStandaloneExecutable": "false" },
      });
      if (!migration.success) throw new AggregateError(migration.logs, `Migration compilation failed: ${edge.command}`);
    }
    await stageBundledSourceFiles({
      projectRoot,
      packageRoot,
      sourceCommand,
      sourceTree,
    });
    for await (const file of new Bun.Glob("**/*.map").scan({ cwd: packageRoot, dot: true })) {
      await Bun.file(join(packageRoot, file)).delete();
    }
    await Bun.write(join(packageRoot, "package.json"), JSON.stringify({ ...manifest, version }, null, 2) + "\n");
    await Bun.write(join(packageRoot, "binary.json"), JSON.stringify({ version, platform, bun: Bun.version, bunRevision: Bun.revision, sourceTree }, null, 2) + "\n");
    chmodSync(executable, 0o755);
    run([executable, "--help"], packageRoot);
    run([Bun.argv[0]!, join(projectRoot, "scripts/checkBinary.ts"), packageRoot], projectRoot);
    if (sourceTree !== null && sourceCommand !== null && readBuildSourceTree(sourceCommand) !== sourceTree) {
      throw new Error("Source tree changed during the build; discard this candidate and rebuild.");
    }
    const archive: string = join(stagingRoot, `${assetName}.tar.gz`);
    await packReleaseArchive(stagingRoot, archive);
    const checksum: string = await fileSha256(archive);
    await Bun.write(`${archive}.sha256`, `${checksum}  ${assetName}.tar.gz\n`);
    rmSync(join(outputRoot, assetName), { recursive: true, force: true });
    renameSync(packageRoot, join(outputRoot, assetName));
    renameSync(archive, join(outputRoot, `${assetName}.tar.gz`));
    renameSync(`${archive}.sha256`, join(outputRoot, `${assetName}.tar.gz.sha256`));
    console.log(`Built ${version}: dist/${assetName}.tar.gz and .tar.gz.sha256`);
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await runBuildCli();
}
