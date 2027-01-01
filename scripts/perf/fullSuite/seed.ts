/**
 * fixture 播种子进程：把一轮要用的 mock 运行时数据根写成生产格式。
 *
 * 独立于随后测量冷启动的子进程运行，不参与冷启动计时。
 */

import { installOutboundGuards } from "../outboundGuard";
import {
  COLD_START_AI_MEMORY_CHATS,
  COLD_START_JOIN_LOG_EVENTS,
  COLD_START_WED_MEMBER_CHATS,
} from "./constants";
import {
  benchmarkChatId,
  buildAiMemorySnapshot,
  buildWedMemberEntries,
  createBenchmarkDatabase,
  createEmptyBenchmarkDatabase,
  fixtureCounts,
  joinLogEvent,
} from "./fixture";
import { assertBenchmarkRuntimeRoot } from "./mockRoot";
import { validateExistingDeploymentInputs } from
  "../../../packages/config/readiness";
import { BOT_TOKEN, SUPER_ADMIN_USER_ID } from "../../../packages/config/bot";
import { RUNTIME_DATA_ROOT } from "../../../packages/consts/paths";
import {
  acquireSingleInstanceLock,
  releaseSingleInstanceLock,
} from "../../../packages/infra/storage/instanceLock";
import {
  flushDiskIO,
  initDiskIO,
  loadPersistedData,
  postDiskIO,
  terminateDiskIO,
} from "../../../packages/infra/diskIO";
import { persistGlobalState } from "../../../packages/infra/storage/stateStore";
import { generateMiniAppTotpCodeAt } from "../../../packages/libs/miniAppTotp";
import {
  createPendingMiniAppTotpSetup,
  enableMiniAppTotpFromPending,
} from "../../../packages/mini-app-api-server/auth/totpStorage";
import type {
  MiniAppTotpMutationResponse,
  MiniAppTotpSetupResponse,
} from "../../../packages/types/miniAppTotp";
import type { SeededFixtureCounts } from "./fixture";

/** 播种模式：冷启动要满库，链路测量要空库。 */
type SeedMode = "cold-start" | "chain";

/** 链路模式回传的空计数。 */
const EMPTY_COUNTS: SeededFixtureCounts = {
  permissionList: 0,
  blocklistEntries: 0,
  chatStates: 0,
  chatQaEntries: 0,
  pendingRemovals: 0,
  adPackBlacklistEntries: 0,
  temporaryAdBypassEntries: 0,
  aiMemoryChats: 0,
  wedMemberChats: 0,
  wedMemberEntries: 0,
  totpEnabled: false,
  joinLogEvents: 0,
};

/**
 * 解析并校验播种子进程的模式参数。
 * @param value 命令行传入的播种模式字符串。
 * @returns 合法的播种模式标识。
 */
function parseSeedMode(value: string | undefined): SeedMode {
  if (value === "cold-start" || value === "chain") return value;
  throw new Error("Seed child mode must be cold-start or chain.");
}

/**
 * 通过真实 Disk I/O Worker 写出全局状态文件及冷启动所需的 AI 快照与入群日志。
 * @param mode 当前播种模式。
 */
async function seedWorkerOwnedFiles(mode: SeedMode): Promise<void> {
  await loadPersistedData();
  // 写出全局状态文件，供冷启动的 loadState 读取。
  await persistGlobalState("performance benchmark fixture");
  if (mode === "chain") return;
  for (let index: number = 0; index < COLD_START_AI_MEMORY_CHATS; index += 1) {
    if (!postDiskIO({
      type: "aiMemory",
      chatId: benchmarkChatId(index),
      revision: 1,
      snapshot: buildAiMemorySnapshot(index),
    })) {
      throw new Error(
        `Fixture AI memory snapshot ${index} was rejected by the persistence Worker.`
      );
    }
  }
  for (let index: number = 0; index < COLD_START_JOIN_LOG_EVENTS; index += 1) {
    if (!postDiskIO(joinLogEvent(index))) {
      throw new Error(
        `Fixture join-log event ${index} was rejected by the persistence Worker.`
      );
    }
  }
  for (let index: number = 0; index < COLD_START_WED_MEMBER_CHATS; index += 1) {
    if (!postDiskIO({
      type: "wedMembers",
      chatId: benchmarkChatId(index),
      entries: buildWedMemberEntries(index),
    })) {
      throw new Error(
        `Fixture /wed member snapshot ${index} was rejected by the persistence Worker.`
      );
    }
  }
  if (await flushDiskIO() !== "flushed") {
    throw new Error("Fixture flush did not reach every persistence domain.");
  }
}

/**
 * 经生产 Mini App TOTP 持久化入口写出 `memory/mini-app-totp/totp.json`，供冷启动 `loadState` 校验并载入。
 */
async function seedMiniAppTotpFile(): Promise<void> {
  const nowMs: number = Date.now();
  const setup: Readonly<MiniAppTotpSetupResponse> = createPendingMiniAppTotpSetup(
    SUPER_ADMIN_USER_ID,
    nowMs
  );
  const code: string = generateMiniAppTotpCodeAt(setup.secret, nowMs);
  const enabled: Readonly<MiniAppTotpMutationResponse> =
    await enableMiniAppTotpFromPending(code, nowMs);
  if (!enabled.ok) {
    throw new Error(`Fixture Mini App TOTP seed failed: ${enabled.message}`);
  }
}

/**
 * 把 fixture 写进本进程的运行时数据根；数据根不是本基准建的就直接拒绝。
 * @param mode 当前播种模式。
 * @returns 播种阶段写出的各业务表与事件条数摘要。
 */
async function runSeedChild(mode: SeedMode): Promise<SeededFixtureCounts> {
  assertBenchmarkRuntimeRoot(RUNTIME_DATA_ROOT);
  installOutboundGuards();
  // 先取实例锁，顺序与生产启动一致；数据根预检按生产口径建出 logs/、memory/、
  // database/ 并钉住权限（database/ 取 IDENTITY_DATABASE_DIRECTORY_MODE）。
  await acquireSingleInstanceLock(BOT_TOKEN);
  try {
    if (mode === "chain") createEmptyBenchmarkDatabase();
    else createBenchmarkDatabase();
    // 与生产启动同序（见 coldStart.ts 的分段计时）：部署输入预检先于 Disk I/O 完成；
    // 贴纸配置快照由它填进本线程 holder，loadPersistedData 组装 load 请求时经
    // stickerPacksForRecovery 取用。
    await validateExistingDeploymentInputs();
    if (mode === "cold-start") await seedMiniAppTotpFile();
    initDiskIO();
    try {
      await seedWorkerOwnedFiles(mode);
    } finally {
      await terminateDiskIO();
    }
  } finally {
    await releaseSingleInstanceLock(BOT_TOKEN);
  }
  return mode === "chain" ? EMPTY_COUNTS : fixtureCounts();
}

/**
 * `--child seed <mode>` 的入口；结果按 JSON 打到 stdout。
 * @param argument 命令行传入的播种模式参数。
 */
export async function main(argument: string | undefined): Promise<void> {
  const counts: SeededFixtureCounts = await runSeedChild(parseSeedMode(argument));
  await Bun.write(Bun.stdout, `${JSON.stringify(counts)}\n`);
}
