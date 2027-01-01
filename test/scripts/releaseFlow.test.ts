/** 二进制发行包构建、冷迁移入口打包、谱系清单与 GitHub 发布前置核验测试。 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  createReleaseCommand,
  listTrackedBundledSourceFiles,
  readBuildSourceTree,
  tryListTrackedBundledSourceFiles,
} from "../../scripts/release/command";
import type { CommandResult, ReleaseCommand } from "../../scripts/release/command";
import { packReleaseArchive, stageBundledSourceFiles } from "../../scripts/build";
import { ACTIVE_COLD_MIGRATION_EDGES } from "../../scripts/migrations/active";
import { fileSha256 } from "../../scripts/fileSha256";
import { verifyReleaseAssets } from "../../scripts/release/assets";
import type { ReleaseAsset } from "../../scripts/release/assets";
import { publishRelease } from "../../scripts/release/github";
import { runCapturedCommand } from "../../scripts/fixtures/subprocess";
import {
  IDENTITY_DATABASE_MIGRATIONS_DIR,
  MINI_APP_REJECT_HTML_PATH,
  PROJECT_ROOT,
} from "../../packages/consts/paths";
import { PROMPT_EXAMPLE_DIR_NAME } from "../../packages/consts/promptLayout";
import { RELEASE_BUNDLED_PATHS, RELEASE_INSTALL_SCRIPT_GLOB } from "../../packages/consts/release";
import type { CapturedCommandResult } from "../../scripts/fixtures/subprocess";

const BUNDLED_TRACKED_FILES: readonly string[] = createReleaseCommand(PROJECT_ROOT)([
  "git",
  "ls-files",
  "-z",
  "--",
  ...RELEASE_BUNDLED_PATHS,
  `:(glob)${RELEASE_INSTALL_SCRIPT_GLOB}`,
]).stdout
  .split("\0")
  .filter((path: string): boolean => path.length > 0);

/** 「缺拒绝页」缺口删掉的发行文件（取自拒绝页路径常量）。 */
const REJECT_HTML_RELATIVE_PATH: string = relative(PROJECT_ROOT, MINI_APP_REJECT_HTML_PATH);
/** 「缺迁移 SQL」缺口删掉的发行文件：迁移目录下第一份受跟踪的 SQL。 */
const MIGRATION_SQL_RELATIVE_PATH: string | undefined = BUNDLED_TRACKED_FILES.find(
  (path: string): boolean =>
    path.startsWith(`${relative(PROJECT_ROOT, IDENTITY_DATABASE_MIGRATIONS_DIR)}/`) && path.endsWith(".sql")
);
/** 「缺示例配置」缺口删掉的发行文件：config_example 下第一份受跟踪文件。 */
const CONFIG_EXAMPLE_RELATIVE_PATH: string | undefined = BUNDLED_TRACKED_FILES.find(
  (path: string): boolean => path.startsWith("config_example/")
);

const TREE: string = "a".repeat(40);
const HEAD: string = "b".repeat(40);
const TAG_OBJECT: string = "c".repeat(40);
const VERSION: string = "12.1.0";
const NOTES: string = "## Highlights\nBinary releases.\n\n## Compatibility / Migration Notes\nCurrent storage format.\n\n## Validation\nMock verification.\n";
const roots: string[] = [];

async function fixture(
  overrides: Readonly<Record<string, unknown>> = {},
  migrationPaths: readonly string[] = ACTIVE_COLD_MIGRATION_EDGES.map((edge): string => edge.bundledPath),
  defect?: string
): Promise<{ root: string; notes: string }> {
  const root: string = mkdtempSync(join(tmpdir(), "copy-ninjia-release-test-"));
  roots.push(root);
  const content: string = join(root, "content/copy-ninjia");
  mkdirSync(content, { recursive: true });
  await Bun.write(join(content, "binary.json"), JSON.stringify({
    version: VERSION, platform: "linux-x64", bun: Bun.version, bunRevision: Bun.revision, sourceTree: TREE, ...overrides,
  }));
  await Bun.write(join(content, "package.json"), JSON.stringify({ version: defect === "manifest-version" ? "0.0.0" : VERSION }));
  if (defect === "mode-decoy") {
    const source: string = join(root, "decoy-executable");
    await Bun.write(source, "mock executable; never executed\n");
    await Bun.write(join(content, "decoy copy-ninjia/copy-ninjia"), Bun.file(source), { mode: 0o700 });
  }
  if (defect !== "missing-executable" && defect !== "directory-executable" && defect !== "symlink-executable") {
    const source: string = join(root, "mock-executable");
    await Bun.write(source, "mock executable; never executed\n");
    await Bun.write(join(content, "copy-ninjia"), Bun.file(source), { mode: defect === "non-executable" || defect === "mode-decoy" ? 0o600 : 0o700 });
  }
  if (defect === "directory-executable") mkdirSync(join(content, "copy-ninjia"));
  if (defect === "symlink-executable") symlinkSync("binary.json", join(content, "copy-ninjia"));
  for (const relPath of BUNDLED_TRACKED_FILES) {
    if (defect === "missing-installer" && relPath === "install.sh") continue;
    if (defect === "missing-prompt-example" && relPath.startsWith(`${PROMPT_EXAMPLE_DIR_NAME}/`)) continue;
    if (defect === "missing-reject-html" && relPath === REJECT_HTML_RELATIVE_PATH) continue;
    if (defect === "missing-migration-sql" && relPath === MIGRATION_SQL_RELATIVE_PATH) continue;
    if (defect === "missing-config-example" && relPath === CONFIG_EXAMPLE_RELATIVE_PATH) continue;
    await Bun.write(join(content, relPath), Bun.file(join(PROJECT_ROOT, relPath)));
  }
  if (defect !== "missing-runtime") await Bun.write(join(content, "scripts/install/runtime.js"), "export {};\n");
  if (defect === "node-modules") await Bun.write(join(content, "node_modules/mock/index.js"), "export {};\n");
  if (defect === "extra-ignored-env") await Bun.write(join(content, "config_example/.env"), "SECRET=1\n");
  if (defect === "extra-ds-store") await Bun.write(join(content, "LICENSES/.DS_Store"), "junk\n");
  if (defect === "extra-directory") mkdirSync(join(content, "config_example/logs"), { recursive: true });
  if (defect === "extra-symlink") symlinkSync("LICENSE", join(content, "LICENSES/extra-link"));
  for (const path of migrationPaths) await Bun.write(join(content, path), "export {};\n");
  const archive: string = join(root, "copy-ninjia-linux-x64.tar.gz");
  const members: readonly string[] = defect === "duplicate-executable" ? ["copy-ninjia", "copy-ninjia/copy-ninjia"]
    : defect === "duplicate-bundled" ? ["copy-ninjia", "copy-ninjia/install.sh"]
    : defect === "duplicate-directory" ? ["copy-ninjia", "--no-recursion", "copy-ninjia/LICENSES"]
    : defect === "mode-decoy" ? ["copy-ninjia/decoy copy-ninjia", "copy-ninjia"] : ["copy-ninjia"];
  const result: CapturedCommandResult = await runCapturedCommand({ cmd: ["tar", "-czf", archive, ...members], cwd: join(root, "content") });
  expect(result.exitCode).toBe(0);
  await Bun.write(`${archive}.sha256`, `${await fileSha256(archive)}  copy-ninjia-linux-x64.tar.gz\n`);
  const notes: string = join(root, "release notes.md");
  await Bun.write(notes, NOTES);
  return { root, notes };
}

function verifiedAssets(root: string, platforms: readonly string[] = ["linux-x64"]): Promise<readonly ReleaseAsset[]> {
  const projectCommand: ReleaseCommand = createReleaseCommand(PROJECT_ROOT);
  const rootCommand: ReleaseCommand = createReleaseCommand(root);
  function command(arguments_: readonly string[]): CommandResult {
    return (arguments_[0] === "git" ? projectCommand : rootCommand)(arguments_);
  }
  return verifyReleaseAssets({ directory: root, version: VERSION, platforms, sourceTree: TREE, command });
}

interface FakeRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  body: string;
  html_url: string;
  assets: { name: string; size: number; state: string }[];
}

function github(assets: readonly ReleaseAsset[], options: {
  existing?: boolean; published?: boolean; corrupt?: boolean; failUpload?: boolean; failEdit?: boolean;
  movedMaster?: boolean; apiFailure?: boolean; newestVersion?: string; wrongNotes?: boolean; missingPublishedAssets?: boolean;
} = {}): { command: ReleaseCommand; calls: string[]; state: { release: FakeRelease | null } } {
  const calls: string[] = [];
  const state: { release: FakeRelease | null } = { release: options.existing ? {
    tag_name: VERSION, draft: !options.published, prerelease: false, body: options.wrongNotes ? "wrong" : NOTES,
    html_url: "https://github.com/AsaNeonSama/copy_ninjia/releases/tag/12.1.0",
    assets: options.missingPublishedAssets ? [] : assets.map((asset: ReleaseAsset) => ({ name: asset.name, size: asset.size, state: "uploaded" })),
  } : null };
  const ok = (stdout: string = ""): CommandResult => ({ exitCode: 0, stdout });
  const command = (arguments_: readonly string[]): CommandResult => {
    const value: string = arguments_.join(" ");
    calls.push(value);
    if (arguments_[0] === "git") {
      if (arguments_[1] === "branch") return ok("master");
      if (arguments_[1] === "remote") return ok("https://github.com/AsaNeonSama/copy_ninjia.git");
      if (arguments_[1] === "cat-file") return ok("tag");
      if (arguments_[1] === "rev-parse") return ok(arguments_[2] === `refs/tags/${VERSION}` ? TAG_OBJECT : HEAD);
      if (arguments_[1] === "ls-remote") return ok(`${options.movedMaster ? "d".repeat(40) : HEAD}\trefs/heads/master\n${TAG_OBJECT}\trefs/tags/${VERSION}\n${HEAD}\trefs/tags/${VERSION}^{}\n`);
      throw new Error(`Unexpected Git operation: ${value}`);
    }
    if (arguments_[0] !== "gh") throw new Error(`Unexpected command: ${value}`);
    if (arguments_[1] === "api") {
      if (options.apiFailure) return { exitCode: 1, stdout: "HTTP/2.0 403 Forbidden\r\n\r\n{}" };
      if (arguments_[2]?.includes("?per_page=")) return ok(JSON.stringify([[], state.release ? [state.release] : []]));
      if (arguments_[2]?.endsWith("/latest")) {
        return ok("HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify({
          tag_name: state.release && !state.release.draft ? VERSION : options.newestVersion ?? "12.0.0",
          draft: false, prerelease: false, body: NOTES, html_url: "https://example.invalid/release", assets: [],
        }));
      }
    }
    if (arguments_[2] === "create") {
      expect(arguments_).toContain("--draft");
      expect(arguments_).toContain("--verify-tag");
      state.release = { tag_name: VERSION, draft: true, prerelease: false, body: NOTES, html_url: "https://example.invalid/release", assets: [] };
      return ok();
    }
    if (arguments_[2] === "upload") {
      expect(arguments_).not.toContain("--clobber");
      if (options.failUpload) return { exitCode: 1, stdout: "" };
      for (const asset of assets) {
        if (arguments_.includes(asset.path)) state.release!.assets.push({ name: asset.name, size: asset.size, state: "uploaded" });
      }
      return ok();
    }
    if (arguments_[2] === "download") {
      const directory: string = arguments_[arguments_.indexOf("--dir") + 1]!;
      for (const asset of assets) {
        if (!arguments_.includes(asset.name)) continue;
        if (!state.release?.assets.some((entry) => entry.name === asset.name)) return { exitCode: 1, stdout: "" };
        cpSync(options.corrupt ? assets[1]!.path : asset.path, join(directory, asset.name));
      }
      return ok();
    }
    if (arguments_[2] === "edit") {
      if (options.failEdit) return { exitCode: 1, stdout: "" };
      state.release!.draft = false;
      return ok();
    }
    throw new Error(`Unexpected GitHub operation: ${value}`);
  };
  return { command, calls, state };
}

afterEach((): void => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("发布资产与谱系", (): void => {
  test("结构缺口用例删掉的拒绝页、迁移 SQL 与示例配置都是受跟踪的发行文件", (): void => {
    expect(BUNDLED_TRACKED_FILES).toContain(REJECT_HTML_RELATIVE_PATH);
    expect(MIGRATION_SQL_RELATIVE_PATH).toBeDefined();
    expect(CONFIG_EXAMPLE_RELATIVE_PATH).toBeDefined();
  });

  test("校验压缩包内的版本、平台、Git tree、Bun build 及两份资产的内容", async (): Promise<void> => {
    const { root } = await fixture();
    const assets: readonly ReleaseAsset[] = await verifiedAssets(root);
    expect(assets).toHaveLength(2);
    expect(assets[0]!.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
  test.each([
    "manifest-version", "missing-executable", "non-executable", "directory-executable", "symlink-executable",
    "duplicate-executable", "duplicate-bundled", "mode-decoy", "node-modules", "missing-installer",
    "missing-runtime", "missing-prompt-example", "missing-reject-html", "missing-migration-sql", "missing-config-example",
  ])(
    "独立拒绝发行包结构缺口：%s", async (defect: string): Promise<void> => {
      const { root }: { root: string } = await fixture({}, undefined, defect);
      const expectation: string = defect === "manifest-version" ? "package.json must match"
        : defect === "node-modules" ? "must not contain node_modules" : "must be a unique regular file";
      await expect(verifiedAssets(root)).rejects.toThrow(expectation);
    }
  );
  test.each([{ version: "development" }, { platform: "linux-arm64" }, { sourceTree: null }, { sourceTree: "f".repeat(40) }, { bun: "1.0.0" }, { bunRevision: "different" }])(
    "拒绝错误构建元数据：%j", async (overrides): Promise<void> => {
      const { root } = await fixture(overrides);
      await expect(verifiedAssets(root)).rejects.toThrow("binary.json must match");
    }
  );
  test("拒绝损坏校验和和声明后缺失的平台", async (): Promise<void> => {
    const { root } = await fixture();
    await expect(verifiedAssets(root, ["linux-x64", "linux-arm64"]))
      .rejects.toThrow(/ENOENT.*copy-ninjia-linux-arm64\.tar\.gz/);
    await Bun.write(join(root, "copy-ninjia-linux-x64.tar.gz.sha256"), "bad checksum\n");
    await expect(verifiedAssets(root)).rejects.toThrow("SHA-256 mismatch");
  });
  test.each(["missing", "obsolete", "source-map"])("拒绝迁移交付清单不完整或混入额外产物：%s", async (kind: string): Promise<void> => {
    const paths: string[] = ACTIVE_COLD_MIGRATION_EDGES.map((edge): string => edge.bundledPath);
    if (kind === "missing") paths.pop();
    else paths.push(kind === "obsolete" ? "scripts/migrations/migrateOldFormat.js" : "scripts/migrations/migrateBotConfig.js.map");
    const { root }: { root: string } = await fixture({}, paths);
    await expect(verifiedAssets(root)).rejects.toThrow("exactly the active migration bundles and no source maps");
  });
  test.each([
    "extra-ignored-env",
    "extra-ds-store",
    "extra-directory",
    "extra-symlink",
    "duplicate-directory",
  ])("拒绝发行包白名单之外的额外文件、忽略文件、目录或符号链接：%s", async (defect: string): Promise<void> => {
    const { root }: { root: string } = await fixture({}, undefined, defect);
    await expect(verifiedAssets(root)).rejects.toThrow("unexpected archive entry");
  });

  test("stageBundledSourceFiles 在 Git 工作树内严格只复制受跟踪文件并跳过 .gitignore 忽略文件，无 Git 源码包回退目录树复制", async (): Promise<void> => {
    const workRoot: string = mkdtempSync(join(tmpdir(), "copy-ninjia-stage-test-"));
    roots.push(workRoot);
    const repo: string = join(workRoot, "repo");
    for (const relPath of BUNDLED_TRACKED_FILES) {
      await Bun.write(join(repo, relPath), Bun.file(join(PROJECT_ROOT, relPath)));
    }
    await Bun.write(join(repo, ".gitignore"), Bun.file(join(PROJECT_ROOT, ".gitignore")));

    const repoCommand: ReleaseCommand = createReleaseCommand(repo);
    expect(repoCommand(["git", "init", "-q"]).exitCode).toBe(0);
    expect(repoCommand(["git", "config", "user.email", "test@example.invalid"]).exitCode).toBe(0);
    expect(repoCommand(["git", "config", "user.name", "Test"]).exitCode).toBe(0);
    expect(repoCommand(["git", "add", "."]).exitCode).toBe(0);
    expect(repoCommand(["git", "commit", "-q", "-m", "init"]).exitCode).toBe(0);

    // 在 RELEASE_BUNDLED_PATHS 内写入 .gitignore 忽略文件与未跟踪杂项。
    await Bun.write(join(repo, "config_example/.env"), "SECRET_LEAK=1\n");
    await Bun.write(join(repo, "config_example/g-auth.json"), "{\"private_key\":\"leak\"}\n");
    await Bun.write(join(repo, "LICENSES/.DS_Store"), "mac-junk\n");
    await Bun.write(join(repo, "packages/mini-app-api-server/resource/.env"), "SECRET_LEAK=2\n");

    const sourceTree: string | null = readBuildSourceTree(repoCommand);
    expect(sourceTree).not.toBeNull();
    expect(listTrackedBundledSourceFiles(repoCommand)).toEqual(BUNDLED_TRACKED_FILES);

    const stagedClean: string = join(workRoot, "staged-clean");
    mkdirSync(stagedClean, { recursive: true });
    await stageBundledSourceFiles({
      projectRoot: repo,
      packageRoot: stagedClean,
      sourceCommand: repoCommand,
      sourceTree,
    });
    for (const relPath of BUNDLED_TRACKED_FILES) {
      expect(await Bun.file(join(stagedClean, relPath)).exists()).toBeTrue();
    }
    for (const leaked of [
      "config_example/.env",
      "config_example/g-auth.json",
      "LICENSES/.DS_Store",
      "packages/mini-app-api-server/resource/.env",
    ]) {
      expect(await Bun.file(join(stagedClean, leaked)).exists()).toBeFalse();
    }

    // 脏开发树（sourceTree === null）位于 Git 仓库内同样只复制受跟踪文件。
    await Bun.write(join(repo, "LICENSES/untracked-note.txt"), "local\n");
    expect(readBuildSourceTree(repoCommand)).toBeNull();
    const stagedDirty: string = join(workRoot, "staged-dirty");
    mkdirSync(stagedDirty, { recursive: true });
    await stageBundledSourceFiles({
      projectRoot: repo,
      packageRoot: stagedDirty,
      sourceCommand: repoCommand,
      sourceTree: null,
    });
    expect(await Bun.file(join(stagedDirty, "LICENSES/untracked-note.txt")).exists()).toBeFalse();
    expect(await Bun.file(join(stagedDirty, "config_example/.env")).exists()).toBeFalse();

    // 干净 sourceTree 但缺少 Git 执行器时 fail-closed 拒绝。
    await expect(
      stageBundledSourceFiles({
        projectRoot: repo,
        packageRoot: join(workRoot, "staged-invalid"),
        sourceCommand: null,
        sourceTree: TREE,
      })
    ).rejects.toThrow("Clean sourceTree build requires a Git command runner.");

    // 无 Git 工作树（如源码归档）且 sourceTree === null 时回退目录树与 Glob 复制。
    const plainSource: string = join(workRoot, "plain-source");
    for (const relPath of BUNDLED_TRACKED_FILES) {
      await Bun.write(join(plainSource, relPath), Bun.file(join(PROJECT_ROOT, relPath)));
    }
    const failingGit: ReleaseCommand = (): CommandResult => ({ exitCode: 128, stdout: "" });
    const emptyGit: ReleaseCommand = (): CommandResult => ({ exitCode: 0, stdout: "" });
    expect(tryListTrackedBundledSourceFiles(failingGit)).toBeNull();
    expect(tryListTrackedBundledSourceFiles(emptyGit)).toBeNull();
    expect((): readonly string[] => listTrackedBundledSourceFiles(emptyGit)).toThrow(
      "No tracked bundled source files found in Git index."
    );
    const stagedFallback: string = join(workRoot, "staged-fallback");
    mkdirSync(stagedFallback, { recursive: true });
    await stageBundledSourceFiles({
      projectRoot: plainSource,
      packageRoot: stagedFallback,
      sourceCommand: failingGit,
      sourceTree: null,
    });
    for (const relPath of BUNDLED_TRACKED_FILES) {
      expect(await Bun.file(join(stagedFallback, relPath)).exists()).toBeTrue();
    }
    const stagedNoGit: string = join(workRoot, "staged-no-git");
    mkdirSync(stagedNoGit, { recursive: true });
    await stageBundledSourceFiles({
      projectRoot: plainSource,
      packageRoot: stagedNoGit,
      sourceCommand: null,
      sourceTree: null,
    });
    expect(await Bun.file(join(stagedNoGit, "install.sh")).exists()).toBeTrue();
  });

  test("本地未提交改动不能获得发布用 Git tree", (): void => {
    expect(readBuildSourceTree(() => ({ exitCode: 0, stdout: " M scripts/build.ts\n" }))).toBeNull();
    expect(readBuildSourceTree((args) => ({ exitCode: 0, stdout: args[1] === "status" ? "" : TREE }))).toBe(TREE);
  });

  test("packReleaseArchive 使用 Bun.Archive.write 保留可执行位与 dotfiles，并显式拒绝符号链接", async (): Promise<void> => {
    const workRoot: string = mkdtempSync(join(tmpdir(), "copy-ninjia-pack-archive-"));
    roots.push(workRoot);
    const pkgDir: string = join(workRoot, "copy-ninjia");
    mkdirSync(join(pkgDir, "nested"), { recursive: true });
    const binPath: string = join(pkgDir, "copy-ninjia");
    await Bun.write(binPath, "#!/bin/sh\n");
    chmodSync(binPath, 0o755);
    await Bun.write(join(pkgDir, "nested", ".keep"), "ok\n");

    const archivePath: string = join(workRoot, "out.tar.gz");
    await packReleaseArchive(workRoot, archivePath);
    const listing: CapturedCommandResult = await runCapturedCommand({
      cmd: ["tar", "-tvzf", archivePath],
      cwd: workRoot,
    });
    expect(listing.exitCode).toBe(0);
    expect(listing.stdout).toContain("copy-ninjia/");
    expect(listing.stdout).toMatch(/-rwxr-xr-x .* copy-ninjia\/copy-ninjia/);
    expect(listing.stdout).toContain("copy-ninjia/nested/.keep");

    symlinkSync(binPath, join(pkgDir, "evil-link"));
    await expect(packReleaseArchive(workRoot, join(workRoot, "bad.tar.gz")))
      .rejects.toThrow("Refusing to archive non-regular entry: copy-ninjia/evil-link");
  });
});

describe("Release 草稿发布事务", (): void => {
  test("先上传并回读，再公开，再核对 Latest 和公开资产", async (): Promise<void> => {
    const { root, notes } = await fixture();
    const assets: readonly ReleaseAsset[] = await verifiedAssets(root);
    const fake = github(assets);
    await publishRelease({ version: VERSION, notesPath: notes, assets, command: fake.command });
    const create: number = fake.calls.findIndex((call) => call.startsWith("gh release create"));
    const upload: number = fake.calls.findIndex((call) => call.startsWith("gh release upload"));
    const download: number = fake.calls.findIndex((call) => call.startsWith("gh release download"));
    const publish: number = fake.calls.findIndex((call) => call.startsWith("gh release edit"));
    expect(create).toBeLessThan(upload);
    expect(upload).toBeLessThan(download);
    expect(download).toBeLessThan(publish);
    expect(fake.calls.slice(publish + 1).some((call) => call.startsWith("gh release download"))).toBe(true);
    expect(fake.state.release?.draft).toBe(false);
    expect(fake.calls.some((call) => /git (reset|push|tag|merge)/.test(call))).toBe(false);
  });
  test.each([{ existing: true }, { existing: true, published: true }])("相同 tag 的续跑仅核验已上传资产：%j", async (options): Promise<void> => {
    const { root, notes } = await fixture();
    const assets: readonly ReleaseAsset[] = await verifiedAssets(root);
    const fake = github(assets, options);
    await publishRelease({ version: VERSION, notesPath: notes, assets, command: fake.command });
    expect(fake.calls.some((call) => /gh release (create|upload)/.test(call))).toBe(false);
  });
  test("草稿续传先验证现有包，只上传缺失校验文件", async (): Promise<void> => {
    const { root, notes } = await fixture();
    const assets: readonly ReleaseAsset[] = await verifiedAssets(root);
    const fake = github(assets, { existing: true });
    fake.state.release!.assets.pop();
    await publishRelease({ version: VERSION, notesPath: notes, assets, command: fake.command });
    const upload: string = fake.calls.find((call) => call.startsWith("gh release upload"))!;
    expect(upload.endsWith(assets[1]!.path)).toBe(true);
    expect(upload.split(" ")).not.toContain(assets[0]!.path);
    expect(fake.calls.findIndex((call) => call.startsWith("gh release download"))).toBeLessThan(fake.calls.indexOf(upload));
    expect(fake.state.release?.assets).toHaveLength(2);
    expect(fake.calls.some((call) => call.startsWith("gh release create"))).toBe(false);
  });
  test("轻量 tag 在创建草稿前被拒绝", async (): Promise<void> => {
    const { root, notes } = await fixture();
    const assets: readonly ReleaseAsset[] = await verifiedAssets(root);
    const fake = github(assets);
    const command = (args: readonly string[]): CommandResult => args[0] === "git" && args[1] === "cat-file"
      ? { exitCode: 0, stdout: "commit" } : fake.command(args);
    await expect(publishRelease({ version: VERSION, notesPath: notes, assets, command })).rejects.toThrow("annotated release tag");
    expect(fake.calls.some((call) => call.startsWith("gh "))).toBe(false);
  });
  test.each<[Parameters<typeof github>[1], string]>([
    [{ corrupt: true }, "downloaded Release asset differs from the validated local file."],
    [{ failUpload: true }, "Release command failed: gh release upload"],
    [{ movedMaster: true }, "Push master and its annotated tag separately before publishing; remote references must match."],
    [{ apiFailure: true }, "Cannot read GitHub Release state."],
    [{ newestVersion: "13.0.0" }, "Release version must be newer than GitHub Latest."],
    [{ existing: true, wrongNotes: true }, "Release must match the selected tag and notes and must not be a prerelease."],
    [{ existing: true, corrupt: true }, "downloaded Release asset differs from the validated local file."],
    [{ existing: true, published: true, missingPublishedAssets: true }, "Published Release is missing required assets; refusing to modify it."],
  ])("失败时不公开、不覆盖资产、不同步 dev：%j", async (options, expectedMessage: string): Promise<void> => {
    const { root, notes } = await fixture();
    const assets: readonly ReleaseAsset[] = await verifiedAssets(root);
    const fake = github(assets, options);
    await expect(publishRelease({ version: VERSION, notesPath: notes, assets, command: fake.command }))
      .rejects.toThrow(expectedMessage);
    expect(fake.calls.some((call) => call.startsWith("gh release edit"))).toBe(false);
    expect(fake.calls.some((call) => call.includes("--clobber") || call.startsWith("git push") || call.startsWith("git reset"))).toBe(false);
  });
  test("公开步骤失败保留草稿和已上传资产", async (): Promise<void> => {
    const { root, notes } = await fixture();
    const assets: readonly ReleaseAsset[] = await verifiedAssets(root);
    const fake = github(assets, { failEdit: true });
    await expect(publishRelease({ version: VERSION, notesPath: notes, assets, command: fake.command }))
      .rejects.toThrow("Release command failed: gh release edit");
    expect(fake.state.release?.draft).toBe(true);
    expect(fake.state.release?.assets).toHaveLength(2);
  });
});

describe("Release 版本比较边界（BigInt SemVer）", (): void => {
  async function minimalReleaseFixture(version: string, latestTag: string | null, existingPublished: boolean = false): Promise<{
    readonly notesPath: string;
    readonly assets: readonly ReleaseAsset[];
    readonly command: ReleaseCommand;
  }> {
    const root: string = mkdtempSync(join(tmpdir(), "copy-ninjia-semver-test-"));
    roots.push(root);
    const assetPath: string = join(root, "copy-ninjia-linux-x64.tar.gz");
    await Bun.write(assetPath, "mock-release-payload\n");
    const sha256: string = await fileSha256(assetPath);
    const notesPath: string = join(root, "notes.md");
    await Bun.write(notesPath, NOTES);
    const assets: readonly ReleaseAsset[] = [{
      name: "copy-ninjia-linux-x64.tar.gz",
      path: assetPath,
      size: Bun.file(assetPath).size,
      sha256,
    }];
    let release: FakeRelease | null = existingPublished
      ? {
        tag_name: version,
        draft: false,
        prerelease: false,
        body: NOTES,
        html_url: `https://github.com/AsaNeonSama/copy_ninjia/releases/tag/${version}`,
        assets: [{ name: assets[0]!.name, size: assets[0]!.size, state: "uploaded" }],
      }
      : null;
    const ok = (stdout: string = ""): CommandResult => ({ exitCode: 0, stdout });
    const command: ReleaseCommand = (arguments_: readonly string[]): CommandResult => {
      if (arguments_[0] === "git") {
        if (arguments_[1] === "branch") return ok("master");
        if (arguments_[1] === "remote") return ok("https://github.com/AsaNeonSama/copy_ninjia.git");
        if (arguments_[1] === "cat-file") return ok("tag");
        if (arguments_[1] === "rev-parse") return ok(arguments_[2] === `refs/tags/${version}` ? TAG_OBJECT : HEAD);
        if (arguments_[1] === "ls-remote") {
          return ok(`${HEAD}\trefs/heads/master\n${TAG_OBJECT}\trefs/tags/${version}\n${HEAD}\trefs/tags/${version}^{}\n`);
        }
        throw new Error(`Unexpected Git operation: ${arguments_.join(" ")}`);
      }
      if (arguments_[1] === "api") {
        if (arguments_[2]?.includes("?per_page=")) return ok(JSON.stringify([release === null ? [] : [release]]));
        if (arguments_[2]?.endsWith("/latest")) {
          if (release !== null && !release.draft) {
            return ok("HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify(release));
          }
          if (latestTag === null) return ok("HTTP/2.0 404 Not Found\r\n\r\n{}");
          return ok("HTTP/2.0 200 OK\r\n\r\n" + JSON.stringify({
            tag_name: latestTag,
            draft: false,
            prerelease: false,
            body: NOTES,
            html_url: `https://github.com/AsaNeonSama/copy_ninjia/releases/tag/${latestTag}`,
            assets: [],
          }));
        }
      }
      if (arguments_[2] === "create") {
        release = {
          tag_name: version,
          draft: true,
          prerelease: false,
          body: NOTES,
          html_url: `https://github.com/AsaNeonSama/copy_ninjia/releases/tag/${version}`,
          assets: [],
        };
        return ok();
      }
      if (arguments_[2] === "upload") {
        release!.assets.push({ name: assets[0]!.name, size: assets[0]!.size, state: "uploaded" });
        return ok();
      }
      if (arguments_[2] === "download") {
        const directory: string = arguments_[arguments_.indexOf("--dir") + 1]!;
        cpSync(assetPath, join(directory, assets[0]!.name));
        return ok();
      }
      if (arguments_[2] === "edit") {
        release!.draft = false;
        return ok();
      }
      throw new Error(`Unexpected command: ${arguments_.join(" ")}`);
    };
    return { notesPath, assets, command };
  }

  test.each<[string, string | null]>([
    ["20.1.18446744073709551616", "20.1.2"],
    ["20.1.18446744073709551617", "20.1.18446744073709551616"],
    ["20.18446744073709551616.0", "20.18446744073709551615.999"],
    ["18446744073709551616.0.0", "20.99.99"],
    ["0.0.1", "0.0.0"],
    ["0.1.0", "0.0.999"],
    ["20.1.18446744073709551616", null],
  ])("超过 uint64 的三段大整数与合法零段按 BigInt 递增前进：%s > %s", async (targetVersion: string, latestTag: string | null): Promise<void> => {
    const setup = await minimalReleaseFixture(targetVersion, latestTag);
    const url: string = await publishRelease({
      version: targetVersion,
      notesPath: setup.notesPath,
      assets: setup.assets,
      command: setup.command,
    });
    expect(url).toBe(`https://github.com/AsaNeonSama/copy_ninjia/releases/tag/${targetVersion}`);
  });

  test.each<[string]>([
    ["20.1.2"],
    ["20.1.18446744073709551616"],
  ])("相等版本允许同版本发布恢复确认：%s", async (version: string): Promise<void> => {
    const setup = await minimalReleaseFixture(version, version, true);
    const url: string = await publishRelease({
      version,
      notesPath: setup.notesPath,
      assets: setup.assets,
      command: setup.command,
    });
    expect(url).toBe(`https://github.com/AsaNeonSama/copy_ninjia/releases/tag/${version}`);
  });

  test.each<[string, string]>([
    ["20.1.2", "20.1.18446744073709551616"],
    ["20.1.18446744073709551615", "20.1.18446744073709551616"],
    ["20.18446744073709551615.999", "20.18446744073709551616.0"],
    ["11.99.99", "12.0.0"],
    ["12.0.99", "12.1.0"],
    ["12.1.0", "12.1.1"],
  ])("拒绝版本回退（含超过 uint64 的大整数回退）：%s <= %s", async (targetVersion: string, latestTag: string): Promise<void> => {
    const setup = await minimalReleaseFixture(targetVersion, latestTag);
    await expect(publishRelease({
      version: targetVersion,
      notesPath: setup.notesPath,
      assets: setup.assets,
      command: setup.command,
    })).rejects.toThrow("Release version must be newer than GitHub Latest.");
  });

  test.each<string>(["020.1.2", "20.01.2", "20.1.02", "v20.1.2"])(
    "目标版本含前导零或 v 前缀时在入口拒绝：%s",
    async (badTarget: string): Promise<void> => {
      const setup = await minimalReleaseFixture(badTarget, "20.1.1");
      await expect(publishRelease({
        version: badTarget,
        notesPath: setup.notesPath,
        assets: setup.assets,
        command: setup.command,
      })).rejects.toThrow("Release version must be MAJOR.MINOR.PATCH.");
    }
  );

  test.each<string>(["020.1.2", "20.01.2", "20.1.02", "v20.1.2", "20.1.2-rc.1"])(
    "远端 Latest 含前导零或非法后缀时拒绝前进比较：%s",
    async (badLatest: string): Promise<void> => {
      const setup = await minimalReleaseFixture("20.1.3", badLatest);
      await expect(publishRelease({
        version: "20.1.3",
        notesPath: setup.notesPath,
        assets: setup.assets,
        command: setup.command,
      })).rejects.toThrow("Latest Release must use MAJOR.MINOR.PATCH.");
    }
  );
});
