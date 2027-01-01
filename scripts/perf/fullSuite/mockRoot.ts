/**
 * mock 数据根的建立、校验与清理。
 *
 * 全量基准的全部落盘只发生在仓库根下的 `performance/` 里。建目录、复制、写文件
 * 都先过 `assertInsidePerformanceMockRoot`，删除先过同一道形态闸加父链核对，越界
 * 一律抛错。词法前缀判定不识别软链接，真实分量的核对在
 * `scripts/fixtures/pathBoundary.ts`。
 *
 * 本文件只从 `packages/` import 纯常量，不加载生产实现模块图。
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DYNAMIC_CONFIG_DIR_NAME, STATIC_CONFIG_DIR_NAME } from "../../../packages/consts/configLayout";
import { copyFixtureTree } from "../../fixtures/copyTree";
import {
  assertUnlinkedFixtureParent,
  assertUnlinkedFixturePath,
} from "../../fixtures/pathBoundary";
import type { FixturePathBoundary } from "../../fixtures/pathBoundary";
import {
  BENCHMARK_AGENT_API_KEY,
  BENCHMARK_BOT_TOKEN,
  BENCHMARK_CONFIG_ROOT_NAME,
  BENCHMARK_MINI_APP_PASSWORD,
  PERFORMANCE_MOCK_ROOT_NAME,
  RUN_ROOT_PREFIX,
  RUNTIME_ROOT_PREFIX,
} from "./constants";
import { AGENT_API_KEY_PLACEHOLDERS } from
  "../../../packages/consts/agent";
import { MINI_APP_PASSWORD_PLACEHOLDER } from "../../../packages/consts/miniApp";
import { RUNTIME_DATA_ROOT_MAX_MODE } from
  "../../../packages/consts/storage";
import { TELEGRAM_BOT_TOKEN_PLACEHOLDER } from
  "../../../packages/consts/telegram";

/** 仓库根目录；由本文件所在目录逐级上溯解析。 */
export const PROJECT_ROOT: string = resolve(import.meta.dir, "..", "..", "..");

/** 全量基准唯一允许写入的 mock 数据根；不进 Git，见仓库 .gitignore。 */
export const PERFORMANCE_MOCK_ROOT: string = join(
  PROJECT_ROOT,
  PERFORMANCE_MOCK_ROOT_NAME
);

/** 受版本控制的配置示例只作为模板读取，基准子进程不直接加载其中的占位凭据。 */
const CONFIG_EXAMPLE_ROOT: string = join(PROJECT_ROOT, "config_example");

/**
 * 纯词法形态判定：`resolve()` 只处理 `..` 和相对段，不读文件系统，不识别指向
 * mock 根之外的软链接。建目录、复制或删除的入口必须再过
 * `assertInsidePerformanceMockRoot`，由它补上分量核对。
 * @param path 待检查的文件或目录路径。
 * @returns 词法上是否位于 `performance/` mock 根目录内。
 */
export function isInsidePerformanceMockRoot(path: string): boolean {
  const resolved: string = resolve(path);
  return resolved === PERFORMANCE_MOCK_ROOT ||
    resolved.startsWith(`${PERFORMANCE_MOCK_ROOT}/`);
}

/** 仓库根是 mock 根的锚点；`performance/` 自身也要过分量核对。 */
const MOCK_ROOT_BOUNDARY: FixturePathBoundary = {
  anchor: PROJECT_ROOT,
  root: PERFORMANCE_MOCK_ROOT,
  subject: "Full performance suite",
};

/**
 * 形态闸：只做词法判定；文件系统核对按操作分别由下面两个入口补上。
 * @param path 待检查的文件或目录路径。
 */
function assertMockRootShape(path: string): void {
  if (!isInsidePerformanceMockRoot(path)) {
    throw new Error(
      `Full performance suite refused to touch ${resolve(path)}; ` +
      `every benchmark file must live under ${PERFORMANCE_MOCK_ROOT}.`
    );
  }
}

/**
 * 越界即抛；建目录、复制、写文件共用这一道闸。
 *
 * 先判形态再核对真实分量：形态不合的路径直接报「必须落在 mock 根下」，形态合
 * 但中途经过软链接的报出具体那一段（见 scripts/fixtures/pathBoundary.ts）。
 * @param path 待校验的文件或目录路径。
 */
export function assertInsidePerformanceMockRoot(path: string): void {
  assertMockRootShape(path);
  assertUnlinkedFixturePath(path, MOCK_ROOT_BOUNDARY);
}

/**
 * 建立本次运行独占的目录；同一 mock 根下可以并存多次运行的目录。
 * mkdir 之前先对 `performance/` 自身做分量核对。
 * @returns 新建的单次运行目录绝对路径。
 */
export function createRunRoot(): string {
  assertInsidePerformanceMockRoot(PERFORMANCE_MOCK_ROOT);
  mkdirSync(PERFORMANCE_MOCK_ROOT, { recursive: true, mode: RUNTIME_DATA_ROOT_MAX_MODE });
  return mkdtempSync(join(PERFORMANCE_MOCK_ROOT, RUN_ROOT_PREFIX));
}

/**
 * 在指定父目录内构造可被严格解析的隔离配置副本，并将占位凭据替换为仅用于基准的非占位值。
 *
 * 示例文件保留面向部署者的占位值，只在隔离副本里替换凭据。出站由 `scripts/perf/outboundGuard.ts`
 * 截断；这份配置让基准走过与生产一致的启动校验和客户端装配路径。
 * @param parentRoot 承载隔离 `config/` 副本的临时根目录路径。
 * @param assertPath 校验目标路径未越界且不含符号链接的路径闸函数。
 * @returns 已替换非占位凭据的隔离配置根目录路径。
 */
export async function createIsolatedBenchmarkConfigRoot(
  parentRoot: string,
  assertPath: (path: string) => void
): Promise<string> {
  assertPath(parentRoot);
  const configRoot: string = join(parentRoot, BENCHMARK_CONFIG_ROOT_NAME);
  // 只复制白名单允许的两个子目录；config_example/README/ 不属于部署配置布局。
  for (const dirName of [STATIC_CONFIG_DIR_NAME, DYNAMIC_CONFIG_DIR_NAME]) {
    await copyFixtureTree(
      join(CONFIG_EXAMPLE_ROOT, dirName),
      join(configRoot, dirName),
      assertPath
    );
  }

  const agentPath: string = join(configRoot, DYNAMIC_CONFIG_DIR_NAME, "agent.json");
  let agentConfig: string = await Bun.file(agentPath).text();
  for (const placeholder of AGENT_API_KEY_PLACEHOLDERS) {
    agentConfig = agentConfig.replaceAll(placeholder, BENCHMARK_AGENT_API_KEY);
  }
  if (AGENT_API_KEY_PLACEHOLDERS.some(
    (placeholder: string): boolean => agentConfig.includes(placeholder)
  )) {
    throw new Error(
      "Benchmark Agent configuration still contains placeholder credentials."
    );
  }
  assertPath(agentPath);
  await Bun.write(agentPath, agentConfig);

  const telegramPath: string = join(configRoot, STATIC_CONFIG_DIR_NAME, "bot.json");
  const botConfig: string = (await Bun.file(telegramPath).text())
    .replaceAll(TELEGRAM_BOT_TOKEN_PLACEHOLDER, BENCHMARK_BOT_TOKEN)
    .replaceAll(MINI_APP_PASSWORD_PLACEHOLDER, BENCHMARK_MINI_APP_PASSWORD);
  if (
    botConfig.includes(TELEGRAM_BOT_TOKEN_PLACEHOLDER) ||
    botConfig.includes(MINI_APP_PASSWORD_PLACEHOLDER)
  ) {
    throw new Error(
      "Benchmark Telegram configuration still contains placeholder credentials."
    );
  }
  assertPath(telegramPath);
  await Bun.write(telegramPath, botConfig);

  // 翻译凭据示例的占位私钥会被启动校验拒绝；与安装器一致，不物化该文件，基准里翻译保持缺省。
  const googleAuthPath: string = join(configRoot, STATIC_CONFIG_DIR_NAME, "g-auth.json");
  assertPath(googleAuthPath);
  await Bun.file(googleAuthPath).delete();
  // 定时任务示例引用的会话 id、地址与本地来源均为占位，删除该文件，基准里定时任务保持缺省。
  const cronPath: string = join(configRoot, DYNAMIC_CONFIG_DIR_NAME, "cron.json");
  assertPath(cronPath);
  await Bun.file(cronPath).delete();
  return configRoot;
}

/**
 * 在单次运行目录内建立可被严格解析的隔离配置副本。
 *
 * @param runRoot 本次运行独占的根目录路径。
 * @returns 已替换非占位凭据的隔离配置根目录路径。
 */
export function createBenchmarkConfigRoot(runRoot: string): Promise<string> {
  return createIsolatedBenchmarkConfigRoot(runRoot, assertInsidePerformanceMockRoot);
}

/**
 * 建立一轮独占的运行时数据根（充当 `COPY_NINJIA_DATA_ROOT`）。
 *
 * 只建空目录，不建库：SQLite fixture 由 seed 子进程用生产建库/播种入口写，
 * 本文件不碰任何生产模块。
 * @param runRoot 本次运行独占的根目录路径。
 * @returns 新建的单轮运行时数据根路径。
 */
export function createRuntimeRoot(runRoot: string): string {
  assertInsidePerformanceMockRoot(runRoot);
  const runtimeRoot: string = mkdtempSync(join(runRoot, RUNTIME_ROOT_PREFIX));
  return runtimeRoot;
}

/**
 * 纯词法形态判定：路径必须长成 `run-<x>` 目录下的 `runtime-<y>`。同样不读文件
 * 系统，真正据此写入的入口要走 `assertBenchmarkRuntimeRoot`。
 * @param path 待检查的目录路径。
 * @returns 词法上是否属于本基准创建的单轮运行时数据根。
 */
export function isBenchmarkRuntimeRoot(path: string): boolean {
  const resolved: string = resolve(path);
  return isInsidePerformanceMockRoot(resolved) &&
    basename(resolved).startsWith(RUNTIME_ROOT_PREFIX) &&
    basename(dirname(resolved)).startsWith(RUN_ROOT_PREFIX);
}

/**
 * 子进程入口的自检：数据根不是本基准建的就立刻失败。
 * @param path 待校验的运行时数据根路径。
 */
export function assertBenchmarkRuntimeRoot(path: string): void {
  if (!isBenchmarkRuntimeRoot(path)) {
    throw new Error(
      `${resolve(path)} is not a benchmark runtime data root; ` +
      "refusing to run against a directory this suite did not create."
    );
  }
  assertInsidePerformanceMockRoot(path);
}

/**
 * 删除 mock 根内的一棵子树；路径越界或父链含软链接时直接抛错。
 *
 * 仅核对父链：末端本身为软链接时 `rmSync` 只解除链接而不触碰目标；父链中间任一分量为软链接时拒绝。
 * @param path 待删除的 mock 根内子树路径。
 */
export function removeMockPath(path: string): void {
  assertMockRootShape(path);
  if (resolve(path) === PERFORMANCE_MOCK_ROOT) {
    throw new Error("Full performance suite never removes the mock root itself.");
  }
  assertUnlinkedFixtureParent(path, MOCK_ROOT_BOUNDARY);
  rmSync(path, { recursive: true, force: true });
}
