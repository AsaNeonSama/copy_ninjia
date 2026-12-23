/**
 * 完整流程 child runner：唯一加载生产实现的链路模块。
 * storageChains、commandChains、configChains 与 miniAppChains 只接收这里装配的生产入口，不加载生产模块图。
 */

import {
  installCannedTelegramOutbound,
  installOutboundGuards,
  cannedTelegramCalls,
  cannedTelegramCallTimes,
} from "../outboundGuard";
import {
  AD_DETECT_DRAIN_BUDGET_MS,
  AI_REPLY_SETTLE_ATTEMPTS,
  AI_REPLY_WARMUP_OPERATIONS,
  BENCHMARK_MINI_APP_PASSWORD,
  CHAIN_AD_DETECT_COMMANDS,
  CHAIN_AI_MEMORY_SNAPSHOTS,
  CHAIN_AI_REPLY_COMMANDS,
  CHAIN_CHAT_QA_WRITES,
  CHAIN_CHAT_STATE_WRITES,
  CHAIN_CRON_RELOAD_OPERATIONS,
  CHAIN_CRON_VOICE_COMMANDS,
  CHAIN_CRON_VOICE_PCM_BYTES,
  CHAIN_IDENTITY_BATCHES,
  CHAIN_JOIN_LOG_EVENTS,
  CHAIN_LOG_ENTRIES,
  CHAIN_MINI_APP_API_REQUESTS,
  CHAIN_MINI_APP_AUTH_LOGINS,
  CHAIN_MINI_APP_GALLERY_ASSETS,
  CHAIN_MINI_APP_PAGE_GATES,
  CHAIN_MINI_APP_REJECT_PAGES,
  CHAIN_TEMPORARY_AD_BYPASS_WRITES,
  CHAIN_WARMUP_OPERATIONS,
  CRON_RELOAD_WARMUP_OPERATIONS,
  CRON_VOICE_WARMUP_OPERATIONS,
} from "./constants";
import {
  benchmarkChatId,
  benchmarkUserId,
  buildAiMemorySnapshot,
  readBenchmarkAiMemories,
} from "./fixture";
import { assertBenchmarkRuntimeRoot } from "./mockRoot";
import { percentile } from "../statistics";
import { diffProcessIo, readProcessIo } from "./processIo";
import { createStorageChain } from "./storageChains";
import { createCommandChain } from "./commandChains";
import { createConfigChain } from "./configChains";
import { createMiniAppChain } from "./miniAppChains";
import { MAIN_WRITE_THROUGH_WORKING_SET } from
  "../identityDatabase/constants";
import { WHITE_ENTRY } from "../identityDatabase/fixtures";
import { aiMemoryUsages } from "../../../packages/cache/main/aiChat";
import { identityPolicyCache } from "../../../packages/cache/main/identityStorage";
import {
  miniAppAuthHandshakes,
  miniAppAuthSessions,
  miniAppPasswordGuardHolder,
  miniAppRejectHtmlHolder,
} from "../../../packages/cache/main/miniApp";
import { chatQaEntries } from "../../../packages/cache/main/qa";
import { unacknowledgedTemporaryAdBypassWrites } from "../../../packages/cache/main/temporaryAdBypass";
import { getAssetConfig } from "../../../packages/config/assets";
import { BOT_TOKEN, SUPER_ADMIN_USER_ID } from "../../../packages/config/bot";
import { IDENTITY_WRITE_BATCH_MAX_ENTRIES } from
  "../../../packages/consts/identityStorage";
import { STATE_MANAGED_CHAT_LIMIT } from
  "../../../packages/consts/storage";
import { CRON_CONFIG_PATH, RUNTIME_DATA_ROOT } from "../../../packages/consts/paths";
import {
  flushDiskIO,
  flushDiskIODomain,
  initDiskIO,
  loadPersistedData,
  postDiskIO,
  readIdentityPolicies,
  relayLogMessage,
  terminateDiskIO,
} from "../../../packages/infra/diskIO";
import {
  hydrateIdentityStorageCounts,
  queueIdentityPolicyWrite,
} from "../../../packages/infra/identityStorage";
import { getOrCreateChatState, persistChatState } from
  "../../../packages/infra/chatStateStorage";
import {
  adoptRandomImageDirectory,
  deleteRandomImageFile,
  inspectRandomImageDirectory,
  storeRandomImage,
} from "../../../packages/infra/imageGallery";
import { setChatQa } from "../../../packages/infra/qaStore";
import { recordJoinLog } from "../../../packages/infra/joinLog";
import {
  deriveMiniAppInitDataSecretKey,
  deriveMiniAppPageGateSecretKey,
  issueMiniAppPageGateToken,
} from "../../../packages/libs/miniAppAuth";
import { ensureMiniAppRuntimeSigningKeyPair } from
  "../../../packages/mini-app-api-server/auth/handshake";
import { evaluateMiniAppPageGateRequest } from
  "../../../packages/mini-app-api-server/auth/pageGate";
import { issueMiniAppAuthSession } from
  "../../../packages/mini-app-api-server/auth/sessionLifecycle";
import { resetMiniAppTotpMemoryCache } from
  "../../../packages/mini-app-api-server/auth/totpStorage";
import { serveMiniAppRejectHtml } from
  "../../../packages/mini-app-api-server/handlers/page";
import {
  decryptMiniAppPayload,
  encryptMiniAppPayload,
  isMiniAppEncryptedEnvelope,
  sealMiniAppQuery,
} from "../../../packages/mini-app-frontend/libs/crypto";
import {
  deriveClientMiniAppHandshakeKeys,
  generateClientMiniAppX25519KeyPair,
  verifyMiniAppHandshakeOfferDetailed,
} from "../../../packages/mini-app-frontend/libs/handshakeCrypto";
import { setMiniAppServerSigningPublicKeyForTest } from "../../../packages/mini-app-frontend/libs/signingKey";
import { recordEligibleTemporaryAdBypassActivity } from
  "../../../packages/antiRaid/temporaryAdBypass";
import { drainAdDisposals, handleAdDetected } from
  "../../../packages/antiRaid/adDetect";
import { botChatPermissionsIn } from
  "../../../packages/infra/botAdmin";
import { validateAgentDeploymentConfig } from "../../../packages/config/agent";
import { validateExistingDeploymentInputs } from
  "../../../packages/config/readiness";
import { cacheAdminIds } from
  "../../../packages/cache/workers/antiRaid/admins";
import { adDetectOpenAiClientHolder } from
  "../../../packages/cache/workers/antiRaid/openai";
import { adDetectPublishHolder } from
  "../../../packages/cache/workers/antiRaid/adDetect";
import { enqueueAdCandidate, runAdDetectBatch } from
  "../../../packages/workers/antiRaid/adDetect/queue";
import { geminiClientCache } from
  "../../../packages/cache/workers/aiChat/gemini";
import { ttsDailyUsage } from
  "../../../packages/cache/workers/aiChat/ttsUsage";
import { botInfoState } from
  "../../../packages/cache/workers/aiChat/identity";
import { replyGenerationTasks } from
  "../../../packages/cache/workers/aiChat/replies";
import { recordChatMessage } from
  "../../../packages/workers/aiChat/rollingMemory";
import { generateAndSendReply } from
  "../../../packages/workers/aiChat/replyPipeline";
import { resolveSpeechSynthesizer, synthesizeVoiceMessage } from
  "../../../packages/workers/aiChat/ai/voiceSynthesis";
import { deliverCronAction } from "../../../packages/cron/delivery";
import {
  applyHotDeploymentConfigs,
  readHotDeploymentConfigs,
} from "../../../packages/config/reload";
import {
  quiesceCronScheduler,
  reconcileCronSchedule,
  startCronScheduler,
} from "../../../packages/cron/scheduler";
import { cronRuntime } from "../../../packages/cache/main/cron";
import type { MiniAppBunRouteTable } from "../../../packages/types/miniApp/server";
import type { ChainDefinition } from "./chainDefinition";
import type { CommandChainDependencies } from "./commandChains";
import type { ConfigChainDependencies } from "./configChains";
import type { MiniAppChainDependencies } from "./miniAppChains";
import type { ProcessIoSnapshot } from "./processIo";
import type { StorageChainDependencies } from "./storageChains";
import type { ChainName, ChainRound } from "./types";

const STORAGE_CHAIN_DEPENDENCIES: StorageChainDependencies = {
  chainJoinLogEvents: CHAIN_JOIN_LOG_EVENTS,
  chainIdentityBatches: CHAIN_IDENTITY_BATCHES,
  chainTemporaryAdBypassWrites: CHAIN_TEMPORARY_AD_BYPASS_WRITES,
  chainChatStateWrites: CHAIN_CHAT_STATE_WRITES,
  chainChatQaWrites: CHAIN_CHAT_QA_WRITES,
  chainAiMemorySnapshots: CHAIN_AI_MEMORY_SNAPSHOTS,
  chainLogEntries: CHAIN_LOG_ENTRIES,
  chainWarmupOperations: CHAIN_WARMUP_OPERATIONS,
  identityWriteBatchMaxEntries: IDENTITY_WRITE_BATCH_MAX_ENTRIES,
  mainWriteThroughWorkingSet: MAIN_WRITE_THROUGH_WORKING_SET,
  stateManagedChatLimit: STATE_MANAGED_CHAT_LIMIT,
  whiteEntry: WHITE_ENTRY,
  benchmarkChatId,
  benchmarkUserId,
  buildAiMemorySnapshot,
  readBenchmarkAiMemories,
  recordJoinLog,
  hydrateIdentityStorageCounts,
  queueIdentityPolicyWrite,
  persistChatState,
  setChatQa,
  getOrCreateChatState,
  postDiskIO,
  relayLogMessage,
  flushDiskIO,
  flushDiskIODomain,
  readIdentityPolicies,
  recordEligibleTemporaryAdBypassActivity,
  validateAgentDeploymentConfig,
  identityPolicyCache,
  unacknowledgedTemporaryAdBypassWrites,
};

const COMMAND_CHAIN_DEPENDENCIES: CommandChainDependencies = {
  chainAdDetectCommands: CHAIN_AD_DETECT_COMMANDS,
  chainAiReplyCommands: CHAIN_AI_REPLY_COMMANDS,
  chainCronVoiceCommands: CHAIN_CRON_VOICE_COMMANDS,
  cronVoiceWarmupOperations: CRON_VOICE_WARMUP_OPERATIONS,
  cronVoicePcmBytes: CHAIN_CRON_VOICE_PCM_BYTES,
  aiReplyWarmupOperations: AI_REPLY_WARMUP_OPERATIONS,
  aiReplySettleAttempts: AI_REPLY_SETTLE_ATTEMPTS,
  adDetectDrainBudgetMs: AD_DETECT_DRAIN_BUDGET_MS,
  stateManagedChatLimit: STATE_MANAGED_CHAT_LIMIT,
  benchmarkChatId,
  benchmarkUserId,
  validateAgentDeploymentConfig,
  handleAdDetected,
  drainAdDisposals,
  botChatPermissionsIn,
  getOrCreateChatState,
  cacheAdminIds,
  enqueueAdCandidate,
  runAdDetectBatch,
  adDetectOpenAiClientHolder,
  adDetectPublishHolder,
  cannedTelegramCalls,
  cannedTelegramCallTimes,
  geminiClientCache,
  ttsDailyUsage,
  botInfoState,
  replyGenerationTasks,
  recordChatMessage,
  generateAndSendReply,
  resolveSpeechSynthesizer,
  synthesizeVoiceMessage,
  deliverCronAction,
};

const CONFIG_CHAIN_DEPENDENCIES: ConfigChainDependencies = {
  chainCronReloadOperations: CHAIN_CRON_RELOAD_OPERATIONS,
  cronReloadWarmupOperations: CRON_RELOAD_WARMUP_OPERATIONS,
  cronConfigPath: CRON_CONFIG_PATH,
  runtimeDataRoot: RUNTIME_DATA_ROOT,
  benchmarkChatId,
  readHotDeploymentConfigs,
  applyHotDeploymentConfigs,
  startCronScheduler,
  reconcileCronSchedule,
  quiesceCronScheduler,
  cronRuntime,
  cannedTelegramCalls,
};

const MINI_APP_CHAIN_DEPENDENCIES: MiniAppChainDependencies = {
  chainMiniAppApiRequests: CHAIN_MINI_APP_API_REQUESTS,
  chainMiniAppRejectPages: CHAIN_MINI_APP_REJECT_PAGES,
  chainMiniAppPageGates: CHAIN_MINI_APP_PAGE_GATES,
  chainMiniAppAuthLogins: CHAIN_MINI_APP_AUTH_LOGINS,
  chainMiniAppGalleryAssets: CHAIN_MINI_APP_GALLERY_ASSETS,
  botToken: BOT_TOKEN,
  superAdminUserId: SUPER_ADMIN_USER_ID,
  miniAppPassword: BENCHMARK_MINI_APP_PASSWORD,
  ensureMiniAppRuntimeSigningKeyPair,
  benchmarkChatId,
  benchmarkUserId,
  getOrCreateChatState,
  aiMemoryUsages,
  chatQaEntries,
  recordJoinLog,
  flushDiskIODomain,
  issueMiniAppAuthSession,
  miniAppAuthSessions,
  miniAppAuthHandshakes,
  miniAppPasswordGuardHolder,
  miniAppRejectHtmlHolder,
  resetMiniAppTotpMemoryCache,
  serveMiniAppRejectHtml,
  evaluateMiniAppPageGateRequest,
  decryptMiniAppPayload,
  encryptMiniAppPayload,
  isMiniAppEncryptedEnvelope,
  setMiniAppServerSigningPublicKeyForTest,
  verifyMiniAppHandshakeOfferDetailed,
  generateClientMiniAppX25519KeyPair,
  deriveClientMiniAppHandshakeKeys,
  sealMiniAppQuery,
  deriveMiniAppInitDataSecretKey,
  deriveMiniAppPageGateSecretKey,
  issueMiniAppPageGateToken,
  getAssetConfig,
  inspectRandomImageDirectory,
  adoptRandomImageDirectory,
  storeRandomImage,
  deleteRandomImageFile,
  loadChatsBunRoutes: async (): Promise<MiniAppBunRouteTable> =>
    (await import("../../../packages/mini-app-api-server/routes/chats"))
      .MINI_APP_CHATS_BUN_ROUTES,
  loadAuthBunRoutes: async (): Promise<MiniAppBunRouteTable> =>
    (await import("../../../packages/mini-app-api-server/routes/auth"))
      .MINI_APP_AUTH_BUN_ROUTES,
  loadGalleryBunRoutes: async (): Promise<MiniAppBunRouteTable> =>
    (await import("../../../packages/mini-app-api-server/routes/gallery"))
      .MINI_APP_GALLERY_BUN_ROUTES,
};

/**
 * 出站换成罐头应答的链路：命令链路断言出站计数；cron.json 热重载链路据此断言
 * 计时窗口内没有任务执行。
 */
const CANNED_OUTBOUND_CHAINS: ReadonlySet<ChainName> = new Set<ChainName>([
  "ad-detect-command",
  "ai-reply-command",
  "cron-send-voice",
  "cron-config-reload",
]);

/**
 * 按链路名称从存储、命令、配置或 Mini App 链路工厂构造链路定义。
 * @param chain 目标链路标识名。
 * @returns 已装配好生产依赖的链路定义对象。
 */
function createChain(chain: ChainName): ChainDefinition {
  const storage: ChainDefinition | undefined = createStorageChain(
    chain,
    STORAGE_CHAIN_DEPENDENCIES
  );
  if (storage !== undefined) return storage;
  const command: ChainDefinition | undefined = createCommandChain(
    chain,
    COMMAND_CHAIN_DEPENDENCIES
  );
  if (command !== undefined) return command;
  const config: ChainDefinition | undefined = createConfigChain(
    chain,
    CONFIG_CHAIN_DEPENDENCIES
  );
  if (config !== undefined) return config;
  const miniApp: ChainDefinition | undefined = createMiniAppChain(
    chain,
    MINI_APP_CHAIN_DEPENDENCIES
  );
  if (miniApp !== undefined) return miniApp;
  throw new Error(`Chain ${chain} has no definition.`);
}

/**
 * 解析并校验命令行传入的链路名称。
 * @param value 命令行传入的链路名称字符串。
 * @returns 合法的链路名称。
 */
function parseChainName(value: string | undefined): ChainName {
  switch (value) {
    case "join-log-append":
    case "identity-policy-write":
    case "temporary-whitelist-write":
    case "chat-state-write":
    case "chat-qa-write":
    case "ai-memory-snapshot":
    case "diagnostic-log":
    case "ad-detect-command":
    case "ai-reply-command":
    case "cron-send-voice":
    case "cron-config-reload":
    case "mini-app-api-request":
    case "mini-app-reject-page":
    case "mini-app-page-gate-allow":
    case "mini-app-auth-login":
    case "mini-app-gallery-asset": return value;
    default:
      throw new Error(
        "Chain child expects one declared storage, command, config or Mini App chain name."
      );
  }
}

/**
 * 执行单条链路的准备、测量与清理钩子。
 * @param definition 待测量的链路定义对象。
 * @returns 单轮链路的完整读数。
 */
async function measureChain(definition: ChainDefinition): Promise<ChainRound> {
  try {
    return await measurePreparedChain(definition);
  } finally {
    await definition.cleanup?.();
  }
}

/**
 * 完成链路准备、预热、逐次计时采样、I/O 差值与结果校验。
 * @param definition 待测量的链路定义对象。
 * @returns 单轮链路的完整读数。
 */
async function measurePreparedChain(definition: ChainDefinition): Promise<ChainRound> {
  await definition.prepare?.();
  const warmups: number =
    definition.warmupOperations ?? CHAIN_WARMUP_OPERATIONS;
  for (let index: number = 0; index < warmups; index += 1) {
    const pending: void | Promise<void> = definition.run(index);
    if (pending !== undefined) {
      await pending;
    }
  }
  const ioBefore: ProcessIoSnapshot = readProcessIo();
  const latenciesMs: number[] = new Array<number>(definition.operations);
  let peakRssBytes: number = process.memoryUsage().rss;
  let excludedTotalNs: number = 0;
  const startedAtNs: number = Bun.nanoseconds();
  for (let index: number = 0; index < definition.operations; index += 1) {
    const operationStartedAtNs: number = Bun.nanoseconds();
    const pending: void | Promise<void> = definition.run(warmups + index);
    if (pending !== undefined) {
      await pending;
    }
    const operationNs: number = Bun.nanoseconds() - operationStartedAtNs;
    const excludedNs: number = Math.min(
      Math.max(definition.excludedNanoseconds?.() ?? 0, 0),
      operationNs
    );
    excludedTotalNs += excludedNs;
    latenciesMs[index] = (operationNs - excludedNs) / 1_000_000;
  }
  const elapsedMs: number =
    (Bun.nanoseconds() - startedAtNs - excludedTotalNs) / 1_000_000;
  const io: ProcessIoSnapshot = readProcessIo();
  peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
  await definition.verify?.();
  const sorted: number[] = [...latenciesMs].sort(
    (left: number, right: number): number => left - right
  );
  let latencySum: number = 0;
  for (const latency of latenciesMs) latencySum += latency;
  const records: number =
    definition.operations * definition.recordsPerOperation;
  return {
    chain: definition.chain,
    bunVersion: Bun.version,
    bunRevision: Bun.revision,
    operations: definition.operations,
    recordsPerOperation: definition.recordsPerOperation,
    elapsedMs,
    operationThroughputPerSecond: definition.operations * 1_000 / elapsedMs,
    throughputPerSecond: records * 1_000 / elapsedMs,
    meanLatencyMs: latencySum / definition.operations,
    p50LatencyMs: percentile(sorted, 50),
    p95LatencyMs: percentile(sorted, 95),
    maxLatencyMs: sorted[sorted.length - 1]!,
    io: diffProcessIo(ioBefore, io),
    peakRssBytes: Math.max(
      peakRssBytes,
      process.resourceUsage().maxRSS * 1_024
    ),
    checksum: records,
  };
}

/** 将标准输出上的业务日志重定向到标准错误，保持 stdout 只输出协议 JSON。 */
function routeBusinessLogsToStderr(): void {
  console.log = console.error;
  console.info = console.error;
  console.warn = console.error;
}

/**
 * 在隔离数据根与出站护栏下初始化 Disk I/O 并运行指定链路测量。
 * @param chain 目标链路标识名。
 * @returns 单轮链路的完整读数。
 */
async function runChainChild(chain: ChainName): Promise<ChainRound> {
  assertBenchmarkRuntimeRoot(RUNTIME_DATA_ROOT);
  routeBusinessLogsToStderr();
  installOutboundGuards();
  if (CANNED_OUTBOUND_CHAINS.has(chain)) installCannedTelegramOutbound();
  // 与生产启动同序：部署输入预检填充贴纸等配置快照与各功能 readiness；
  // loadPersistedData 取贴纸包，广告检测链路读 adDetectConfigReadiness()，
  // 两者都以这一步为前提。
  await validateExistingDeploymentInputs();
  initDiskIO();
  try {
    await loadPersistedData();
    return await measureChain(createChain(chain));
  } finally {
    await terminateDiskIO();
  }
}

/**
 * --child chain 的严格入口；结果按 JSON 写入 stdout 协议通道。
 * @param argument 命令行传入的链路名称参数。
 */
export async function main(argument: string | undefined): Promise<void> {
  const round: ChainRound = await runChainChild(parseChainName(argument));
  await Bun.write(Bun.stdout, `${JSON.stringify(round)}\n`);
}
