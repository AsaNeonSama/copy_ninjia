/**
 * 应用生命周期（`ApplicationLifecycle`）测试共用的依赖替身、调用顺序记录器与逐用例复位夹具。
 */

import { afterEach, beforeEach, mock } from "bun:test";
import { ApplicationLifecycle } from "../../packages/app/lifecycle";
import { drainAvatarUpdates as realDrainAvatarUpdates } from "../../packages/copy/avatarQueue";
import type { ApplicationLifecycleDependencies } from "../../packages/app/lifecycleDependencies";

const calls: string[] = [];

const acquireSingleInstanceLock = mock(async (): Promise<void> => { calls.push("acquireLock"); });
const assertDeploymentConfigLayout = mock(async (): Promise<void> => { calls.push("assertConfigLayout"); });
const releaseSingleInstanceLock = mock(async (): Promise<void> => { calls.push("releaseLock"); });
const initTelegramClients = mock((): void => { calls.push("initTelegram"); });
let diskIOFatalHandler: ((error: Error) => void) | undefined;
let businessWorkerFatalHandler: ((error: Error) => void) | undefined;
const initDiskIO = mock((options?: { onFatal?: (error: Error) => void }): void => {
  calls.push("initDiskIO");
  diskIOFatalHandler = options?.onFatal;
});
const cleanupOrphanedTempFiles = mock(async (): Promise<void> => { calls.push("cleanupTemps"); });
const validateExistingDeploymentInputs = mock(async (): Promise<void> => {
  calls.push("validateDeploymentInputs");
});
const loadState = mock(async (): Promise<void> => { calls.push("loadState"); });
const refreshAllChatTitles = mock(async (): Promise<void> => { calls.push("refreshTitles"); });
const loadPersistedData = mock(async () => ({
  wedMembers: new Map<number, Map<number, number>>(),
  aiMemories: new Map<number, string>(),
  stickerCatalogs: new Map<string, string>(),
  luckDay: null,
  luckReceiptSecret: { day: "2026-07-19", secret: "test-secret" },
  verifications: new Map<string, never>(),
  pendingBlockedRemovals: new Map(),
  blocklistEntryCount: 0,
  chatStates: new Map<number, never>(),
  chatQa: new Map<number, Map<string, string>>(),
  adPackBlacklistCounts: { sticker: 0, emoji: 0 },
  permissionEntryCount: 0,
}));
type FlushResult = "flushed" | "timedOut" | "failed";
const flushDiskIO = mock(async (): Promise<FlushResult> => { calls.push("flushDiskIO"); return "flushed"; });
const flushStateToDisk = mock(async (): Promise<FlushResult> => { calls.push("flushState"); return "flushed"; });
const flushAiMemory = mock(async (): Promise<FlushResult> => { calls.push("flushAiMemory"); return "flushed"; });
const terminateDiskIO = mock(async (): Promise<void> => { calls.push("terminateDiskIO"); });
const terminateAiChat = mock(async (): Promise<void> => { calls.push("terminateAiChat"); });
const terminateAntiRaid = mock(async (): Promise<void> => { calls.push("terminateAntiRaid"); });
const drainAntiRaid = mock(async (): Promise<FlushResult> => { calls.push("drainAntiRaid"); return "flushed"; });
const drainAvatarUpdates = mock(async (): Promise<FlushResult> => { calls.push("drainAvatar"); return "flushed"; });
const drainGagRuntime = mock(async (): Promise<FlushResult> => { calls.push("drainGag"); return "flushed"; });
const drainWedRuntime = mock(async (): Promise<FlushResult> => { calls.push("drainWed"); return "flushed"; });
const drainQaForms = mock(async (): Promise<FlushResult> => { calls.push("drainQaForms"); return "flushed"; });
const drainDeferredCommandRuntime = mock(async (): Promise<FlushResult> => { calls.push("drainDeferredCommands"); return "flushed"; });
const drainCronScheduler = mock(async (): Promise<FlushResult> => { calls.push("drainCron"); return "flushed"; });
const drainTranslate = mock(async (): Promise<FlushResult> => { calls.push("drainTranslate"); return "flushed"; });
const drainPendingMessageDeletions = mock(async (): Promise<FlushResult> => {
  calls.push("drainMessageDeletions");
  return "flushed";
});
const drainTargetMessageDeletions = mock(async (): Promise<FlushResult> => {
  calls.push("drainTargetMessageDeletions");
  return "flushed";
});
const drainTelegramOutbound = mock(async (): Promise<FlushResult> => {
  calls.push("drainTelegramOutbound");
  return "flushed";
});
const closeTranslate = mock(async (): Promise<FlushResult> => { calls.push("closeTranslate"); return "flushed"; });
const initAvatarUpdates = mock((): void => { calls.push("initAvatar"); });
const initGagRuntime = mock((): void => { calls.push("initGag"); });
const initWedRuntime = mock((): void => { calls.push("initWed"); });
const initDeferredCommandRuntime = mock((): void => { calls.push("initDeferredCommands"); });
const prepareRandomImageDirectory = mock(async (): Promise<void> => { calls.push("prepareImageDir"); });
const enableWedMemberReview = mock((): void => { calls.push("enableWedMemberReview"); });
const initChatTitleRefresh = mock((): void => { calls.push("initTitles"); });
const initTranslate = mock((): void => { calls.push("initTranslate"); });
const quiesceAvatarUpdates = mock((): void => { calls.push("quiesceAvatar"); });
const quiesceChatTitleRefresh = mock((): void => { calls.push("quiesceTitles"); });
const quiesceTranslate = mock((): void => { calls.push("quiesceTranslate"); });
const quiesceGagRuntime = mock((): void => { calls.push("quiesceGag"); });
const quiesceWedRuntime = mock((): void => { calls.push("quiesceWed"); });
const quiesceDeferredCommandRuntime = mock((): void => { calls.push("quiesceDeferredCommands"); });
const quiesceCronScheduler = mock((): void => { calls.push("quiesceCron"); });
const startCronScheduler = mock((): void => { calls.push("startCron"); });
const abortChatTitleRefresh = mock((): void => { calls.push("abortTitles"); });
const hydrateAiMemory = mock((_value: unknown): void => { calls.push("hydrateAiMemory"); });
const hydrateStickerCatalog = mock((_value: unknown): void => { calls.push("hydrateStickerCatalog"); });
const initAiChat = mock((_value: unknown): void => { calls.push("initAiChat"); });
const hydratePendingVerifications = mock((_value: unknown): void => { calls.push("hydrateVerifications"); });
const hydrateChatStateCache = mock((_value: unknown): void => { calls.push("hydrateChatStates"); });
const hydrateWedMembers = mock((_value: unknown): void => { calls.push("hydrateWedMembers"); });
const hydrateChatQaCache = mock((_value: unknown): void => { calls.push("hydrateChatQa"); });
const hydrateAdPackBlacklistCounts = mock((_value: unknown): void => { calls.push("hydrateAdPackBlacklistCounts"); });
const hydrateIdentityStorageCounts = mock((..._args: unknown[]): void => { calls.push("hydrateIdentityCounts"); });
const assertSuperAdminNotBlocked = mock(async (..._args: unknown[]): Promise<void> => { calls.push("assertSuperAdminNotBlocked"); });
const assertSuperAdminNotDeleteMessageTarget = mock((..._args: unknown[]): void => { calls.push("assertSuperAdminNotDeleteMessageTarget"); });
const hydrateBlocklist = mock((..._args: unknown[]): void => { calls.push("hydrateBlocklist"); });
const initAntiRaid = mock((): void => { calls.push("initAntiRaid"); });
const initBlocklistSweepScheduler = mock((): void => { calls.push("initBlocklistScheduler"); });
const quiesceBlocklistSweepScheduler = mock((): void => { calls.push("quiesceBlocklistScheduler"); });
const sweepManagedBlocklistChats = mock(async (): Promise<void> => { calls.push("sweepBlocklist"); });
const startConfigReload = mock((): void => { calls.push("startConfigReload"); });
const quiesceConfigReload = mock((): void => { calls.push("quiesceConfigReload"); });
const startMiniAppServer = mock((): null => null);
const stopMiniAppServer = mock(async (): Promise<void> => {});
const restoreLuckState = mock((..._args: unknown[]): void => { calls.push("restoreLuck"); });
const seedSenderCache = mock((_value: unknown): void => { calls.push("seedSender"); });
const registerCommandMenu = mock(async (): Promise<void> => { calls.push("registerMenu"); });
let lastSeenUpdateId: number = 0;
const registerHandlers = mock(() => ({ getLastSeenUpdateId: (): number => lastSeenUpdateId }));
const getChatStateCache = mock(() => new Map<number, unknown>());
let copiedUser: object | null = null;
const getGlobalCopyState = mock(() => ({ copiedUser }));
let monotonicTime: number = 0;
const monotonicNow = mock((): number => monotonicTime);
const setStatePersistenceFatalHandler = mock((_handler: ((error: Error) => void) | undefined): void => {});
const setBusinessWorkerFatalHandler = mock((handler: ((error: Error) => void) | undefined): void => {
  businessWorkerFatalHandler = handler;
});
const loggerLog = mock((..._args: unknown[]): void => {});
const loggerOperation = mock((..._args: unknown[]): void => {});
const loggerWarn = mock((..._args: unknown[]): void => {});
const loggerError = mock((..._args: unknown[]): void => {});
const getUpdates = mock(async (
  _params?: { offset: number; limit: number; timeout: number },
  _signal?: AbortSignal
): Promise<unknown[]> => { calls.push("getUpdates"); return []; });
const botInit = mock(async (): Promise<void> => { calls.push("botInit"); });
const bot = {
  botInfo: { id: 99, first_name: "Ninja", username: "ninja_bot", is_bot: true },
  init: botInit,
  api: { getUpdates },
};

const runnerStop = mock(async (): Promise<void> => { calls.push("runnerStop"); });
const runnerTask = mock(async (): Promise<void> => {});
const runnerActiveTask = mock((): Promise<void> | null => null);
const runnerSize = mock((): number => 0);
const runnerAbortActive = mock((): number => 0);
const runnerHasFailedUpdate = mock((): boolean => false);
const runnerHandle = {
  stop: runnerStop,
  task: runnerTask,
  activeTask: runnerActiveTask,
  size: runnerSize,
  abortActive: runnerAbortActive,
  hasFailedUpdate: runnerHasFailedUpdate,
};
const runAcknowledgedUpdateBatches = mock((_bot: unknown, _updates: unknown) => {
  calls.push("runUpdates");
  return runnerHandle;
});

const testDependencies = {
  BOT_TOKEN: "test-token",
  SUPER_ADMIN_USER_ID: 1,
  abortChatTitleRefresh,
  acquireSingleInstanceLock,
  assertDeploymentConfigLayout,
  bot,
  cleanupOrphanedTempFiles,
  closeTranslate,
  drainAntiRaid,
  drainAvatarUpdates,
  drainGagRuntime,
  drainQaForms,
  drainWedRuntime,
  drainDeferredCommandRuntime,
  drainCronScheduler,
  drainTranslate,
  drainPendingMessageDeletions,
  drainTargetMessageDeletions,
  drainTelegramOutbound,
  flushAiMemory,
  flushDiskIO,
  flushStateToDisk,
  getChatStateCache,
  getGlobalCopyState,
  seedTranslateTargets: (): void => {},
  assertSuperAdminNotBlocked,
  assertSuperAdminNotDeleteMessageTarget,
  hydrateIdentityStorageCounts,
  hydrateChatStateCache,
  hydrateChatQaCache,
  hydrateAdPackBlacklistCounts,
  hydrateWedMembers,
  hydrateAiMemory,
  hydratePendingVerifications,
  hydrateBlocklist,
  hydrateStickerCatalog,
  initAvatarUpdates,
  initGagRuntime,
  initWedRuntime,
  initDeferredCommandRuntime,
  prepareRandomImageDirectory,
  enableWedMemberReview,
  initAiChat,
  initDiskIO,
  initTelegramClients,
  initAntiRaid,
  initBlocklistSweepScheduler,
  initChatTitleRefresh,
  initTranslate,
  loadPersistedData,
  logger: {
    info: loggerLog,
    operation: loggerOperation,
    warn: loggerWarn,
    error: loggerError,
  },
  monotonicNow,
  loadState,
  validateExistingDeploymentInputs,
  refreshAllChatTitles,
  registerCommandMenu,
  registerHandlers,
  releaseSingleInstanceLock,
  restoreLuckState,
  runAcknowledgedUpdateBatches,
  quiesceAvatarUpdates,
  quiesceBlocklistSweepScheduler,
  quiesceChatTitleRefresh,
  quiesceConfigReload,
  quiesceGagRuntime,
  quiesceWedRuntime,
  quiesceDeferredCommandRuntime,
  quiesceCronScheduler,
  startCronScheduler,
  quiesceTranslate,
  seedSenderCache,
  setBusinessWorkerFatalHandler,
  setStatePersistenceFatalHandler,
  startConfigReload,
  startMiniAppServer,
  stopMiniAppServer,
  sweepManagedBlocklistChats,
  terminateAiChat,
  terminateAntiRaid,
  terminateDiskIO,
} as unknown as ApplicationLifecycleDependencies;

// 异常退出路径用真实 drain：紧急预算（maintenanceMs = 0）下的真实行为需要经过真实实现。
const realDrainDependencies = {
  ...testDependencies,
  drainAvatarUpdates: realDrainAvatarUpdates,
} as unknown as ApplicationLifecycleDependencies;

function setCopiedUser(value: object | null): void {
  copiedUser = value;
}

function setLastSeenUpdateId(value: number): void {
  lastSeenUpdateId = value;
}

function advanceMonotonicTime(deltaMs: number): void {
  monotonicTime += deltaMs;
}

function triggerDiskIOFatal(error: Error): void {
  if (diskIOFatalHandler === undefined) throw new Error("Disk I/O fatal handler was not installed.");
  diskIOFatalHandler(error);
}

function triggerBusinessWorkerFatal(error: Error): void {
  if (businessWorkerFatalHandler === undefined) throw new Error("Business Worker fatal handler was not installed.");
  businessWorkerFatalHandler(error);
}

/** 为每个生命周期测试文件注册相同的隔离与 mock 复位边界。 */
export function installLifecycleFixtureHooks(): void {
  beforeEach(() => {
    calls.length = 0;
    diskIOFatalHandler = undefined;
    businessWorkerFatalHandler = undefined;
    copiedUser = null;
    lastSeenUpdateId = 0;
    process.exitCode = 0;
    monotonicTime = 0;
    for (const mocked of [
      acquireSingleInstanceLock,
      assertDeploymentConfigLayout,
      releaseSingleInstanceLock,
      initTelegramClients,
      initDiskIO,
      cleanupOrphanedTempFiles,
      validateExistingDeploymentInputs,
      loadState,
      refreshAllChatTitles,
      loadPersistedData,
      flushDiskIO,
      flushStateToDisk,
      flushAiMemory,
      terminateDiskIO,
      terminateAiChat,
      terminateAntiRaid,
      drainAntiRaid,
      drainAvatarUpdates,
      drainGagRuntime,
      drainQaForms,
      drainWedRuntime,
      drainDeferredCommandRuntime,
      drainCronScheduler,
      drainTranslate,
      drainPendingMessageDeletions,
      drainTargetMessageDeletions,
      drainTelegramOutbound,
      closeTranslate,
      initAvatarUpdates,
      initGagRuntime,
      initWedRuntime,
      initDeferredCommandRuntime,
      prepareRandomImageDirectory,
      enableWedMemberReview,
      initChatTitleRefresh,
      initTranslate,
      quiesceAvatarUpdates,
      quiesceBlocklistSweepScheduler,
      quiesceChatTitleRefresh,
      quiesceTranslate,
      quiesceGagRuntime,
      quiesceWedRuntime,
      quiesceDeferredCommandRuntime,
      quiesceCronScheduler,
      startCronScheduler,
      abortChatTitleRefresh,
      hydrateWedMembers,
      hydrateAiMemory,
      hydrateStickerCatalog,
      initAiChat,
      hydratePendingVerifications,
      assertSuperAdminNotBlocked,
      assertSuperAdminNotDeleteMessageTarget,
      hydrateChatStateCache,
      hydrateChatQaCache,
      hydrateAdPackBlacklistCounts,
      hydrateIdentityStorageCounts,
      hydrateBlocklist,
      initAntiRaid,
      initBlocklistSweepScheduler,
      sweepManagedBlocklistChats,
      startConfigReload,
      quiesceConfigReload,
      startMiniAppServer,
      stopMiniAppServer,
      restoreLuckState,
      seedSenderCache,
      setBusinessWorkerFatalHandler,
      setStatePersistenceFatalHandler,
      registerCommandMenu,
      registerHandlers,
      getChatStateCache,
      getGlobalCopyState,
      monotonicNow,
      loggerLog,
      loggerOperation,
      loggerWarn,
      loggerError,
      getUpdates,
      botInit,
      runnerStop,
      runnerTask,
      runnerActiveTask,
      runnerSize,
      runnerAbortActive,
      runnerHasFailedUpdate,
      runAcknowledgedUpdateBatches,
    ]) mocked.mockReset();

    acquireSingleInstanceLock.mockImplementation(async (): Promise<void> => { calls.push("acquireLock"); });
    assertDeploymentConfigLayout.mockImplementation(async (): Promise<void> => { calls.push("assertConfigLayout"); });
    releaseSingleInstanceLock.mockImplementation(async (): Promise<void> => { calls.push("releaseLock"); });
    initTelegramClients.mockImplementation((): void => { calls.push("initTelegram"); });
    initDiskIO.mockImplementation((options?: { onFatal?: (error: Error) => void }): void => {
      calls.push("initDiskIO");
      diskIOFatalHandler = options?.onFatal;
    });
    cleanupOrphanedTempFiles.mockImplementation(async (): Promise<void> => { calls.push("cleanupTemps"); });
    validateExistingDeploymentInputs.mockImplementation(async (): Promise<void> => {
      calls.push("validateDeploymentInputs");
    });
    loadState.mockImplementation(async (): Promise<void> => { calls.push("loadState"); });
    refreshAllChatTitles.mockImplementation(async (): Promise<void> => { calls.push("refreshTitles"); });
    loadPersistedData.mockImplementation(async () => ({
      wedMembers: new Map<number, Map<number, number>>(),
      aiMemories: new Map<number, string>(),
      stickerCatalogs: new Map<string, string>(),
      luckDay: null,
      luckReceiptSecret: { day: "2026-07-19", secret: "test-secret" },
      verifications: new Map<string, never>(),
      pendingBlockedRemovals: new Map(),
      blocklistEntryCount: 0,
      chatStates: new Map<number, never>(),
      chatQa: new Map<number, Map<string, string>>(),
      adPackBlacklistCounts: { sticker: 0, emoji: 0 },
      permissionEntryCount: 0,
    }));
    flushDiskIO.mockImplementation(async () => { calls.push("flushDiskIO"); return "flushed" as const; });
    flushStateToDisk.mockImplementation(async () => { calls.push("flushState"); return "flushed" as const; });
    flushAiMemory.mockImplementation(async () => { calls.push("flushAiMemory"); return "flushed" as const; });
    terminateDiskIO.mockImplementation(async (): Promise<void> => { calls.push("terminateDiskIO"); });
    terminateAiChat.mockImplementation(async (): Promise<void> => { calls.push("terminateAiChat"); });
    terminateAntiRaid.mockImplementation(async (): Promise<void> => { calls.push("terminateAntiRaid"); });
    drainAntiRaid.mockImplementation(async () => { calls.push("drainAntiRaid"); return "flushed" as const; });
    drainAvatarUpdates.mockImplementation(async () => { calls.push("drainAvatar"); return "flushed" as const; });
    drainWedRuntime.mockImplementation(async () => { calls.push("drainWed"); return "flushed" as const; });
    drainDeferredCommandRuntime.mockImplementation(async () => { calls.push("drainDeferredCommands"); return "flushed" as const; });
    drainCronScheduler.mockImplementation(async () => { calls.push("drainCron"); return "flushed" as const; });
    drainGagRuntime.mockImplementation(async () => { calls.push("drainGag"); return "flushed" as const; });
    drainQaForms.mockImplementation(async () => { calls.push("drainQaForms"); return "flushed" as const; });
    drainTranslate.mockImplementation(async () => { calls.push("drainTranslate"); return "flushed" as const; });
    drainPendingMessageDeletions.mockImplementation(async () => {
      calls.push("drainMessageDeletions");
      return "flushed" as const;
    });
    drainTargetMessageDeletions.mockImplementation(async () => {
      calls.push("drainTargetMessageDeletions");
      return "flushed" as const;
    });
    drainTelegramOutbound.mockImplementation(async () => {
      calls.push("drainTelegramOutbound");
      return "flushed" as const;
    });
    closeTranslate.mockImplementation(async () => { calls.push("closeTranslate"); return "flushed" as const; });
    initAvatarUpdates.mockImplementation((): void => { calls.push("initAvatar"); });
    initGagRuntime.mockImplementation((): void => { calls.push("initGag"); });
    initWedRuntime.mockImplementation((): void => { calls.push("initWed"); });
    initDeferredCommandRuntime.mockImplementation((): void => { calls.push("initDeferredCommands"); });
    prepareRandomImageDirectory.mockImplementation(async (): Promise<void> => { calls.push("prepareImageDir"); });
    enableWedMemberReview.mockImplementation((): void => { calls.push("enableWedMemberReview"); });
    initChatTitleRefresh.mockImplementation((): void => { calls.push("initTitles"); });
    initTranslate.mockImplementation((): void => { calls.push("initTranslate"); });
    quiesceAvatarUpdates.mockImplementation((): void => { calls.push("quiesceAvatar"); });
    quiesceChatTitleRefresh.mockImplementation((): void => { calls.push("quiesceTitles"); });
    quiesceTranslate.mockImplementation((): void => { calls.push("quiesceTranslate"); });
    quiesceGagRuntime.mockImplementation((): void => { calls.push("quiesceGag"); });
    quiesceWedRuntime.mockImplementation((): void => { calls.push("quiesceWed"); });
    quiesceDeferredCommandRuntime.mockImplementation((): void => { calls.push("quiesceDeferredCommands"); });
    quiesceCronScheduler.mockImplementation((): void => { calls.push("quiesceCron"); });
    startCronScheduler.mockImplementation((): void => { calls.push("startCron"); });
    abortChatTitleRefresh.mockImplementation((): void => { calls.push("abortTitles"); });
    hydrateAiMemory.mockImplementation((_value: unknown): void => { calls.push("hydrateAiMemory"); });
    hydrateStickerCatalog.mockImplementation((_value: unknown): void => { calls.push("hydrateStickerCatalog"); });
    initAiChat.mockImplementation((_value: unknown): void => { calls.push("initAiChat"); });
    hydratePendingVerifications.mockImplementation((_value: unknown): void => { calls.push("hydrateVerifications"); });
    hydrateChatStateCache.mockImplementation((_value: unknown): void => { calls.push("hydrateChatStates"); });
    hydrateWedMembers.mockImplementation((_value: unknown): void => { calls.push("hydrateWedMembers"); });
    hydrateChatQaCache.mockImplementation((_value: unknown): void => { calls.push("hydrateChatQa"); });
    hydrateAdPackBlacklistCounts.mockImplementation((_value: unknown): void => { calls.push("hydrateAdPackBlacklistCounts"); });
    hydrateIdentityStorageCounts.mockImplementation((..._args: unknown[]): void => { calls.push("hydrateIdentityCounts"); });
    assertSuperAdminNotBlocked.mockImplementation(async (..._args: unknown[]): Promise<void> => { calls.push("assertSuperAdminNotBlocked"); });
    assertSuperAdminNotDeleteMessageTarget.mockImplementation((..._args: unknown[]): void => { calls.push("assertSuperAdminNotDeleteMessageTarget"); });
    hydrateBlocklist.mockImplementation((..._args: unknown[]): void => { calls.push("hydrateBlocklist"); });
    initAntiRaid.mockImplementation((): void => { calls.push("initAntiRaid"); });
    initBlocklistSweepScheduler.mockImplementation((): void => { calls.push("initBlocklistScheduler"); });
    quiesceBlocklistSweepScheduler.mockImplementation((): void => { calls.push("quiesceBlocklistScheduler"); });
    sweepManagedBlocklistChats.mockImplementation(async (): Promise<void> => { calls.push("sweepBlocklist"); });
    startConfigReload.mockImplementation((): void => { calls.push("startConfigReload"); });
    quiesceConfigReload.mockImplementation((): void => { calls.push("quiesceConfigReload"); });
    startMiniAppServer.mockImplementation((): null => null);
    stopMiniAppServer.mockImplementation(async (): Promise<void> => {});
    restoreLuckState.mockImplementation((..._args: unknown[]): void => { calls.push("restoreLuck"); });
    seedSenderCache.mockImplementation((_value: unknown): void => { calls.push("seedSender"); });
    registerCommandMenu.mockImplementation(async (): Promise<void> => { calls.push("registerMenu"); });
    registerHandlers.mockImplementation(() => ({ getLastSeenUpdateId: (): number => lastSeenUpdateId }));
    getChatStateCache.mockImplementation(() => new Map<number, unknown>());
    getGlobalCopyState.mockImplementation(() => ({ copiedUser }));
    monotonicNow.mockImplementation((): number => monotonicTime);
    setStatePersistenceFatalHandler.mockImplementation((_handler: ((error: Error) => void) | undefined): void => {});
    setBusinessWorkerFatalHandler.mockImplementation((handler: ((error: Error) => void) | undefined): void => {
      businessWorkerFatalHandler = handler;
    });
    botInit.mockImplementation(async (): Promise<void> => { calls.push("botInit"); });
    runnerStop.mockImplementation(async (): Promise<void> => { calls.push("runnerStop"); });
    runnerTask.mockImplementation(async (): Promise<void> => {});
    runnerActiveTask.mockImplementation((): Promise<void> | null => null);
    runnerSize.mockImplementation((): number => 0);
    runnerAbortActive.mockImplementation((): number => 0);
    runnerHasFailedUpdate.mockImplementation((): boolean => false);
    runAcknowledgedUpdateBatches.mockImplementation((_bot: unknown, _updates: unknown) => {
      calls.push("runUpdates");
      return runnerHandle;
    });
    getUpdates.mockImplementation(async (): Promise<unknown[]> => {
      calls.push("getUpdates");
      return [];
    });
  });

  afterEach(() => {
    // Bun 在 test isolate 内把 undefined 视为“保留现有退出码”；显式归零。
    process.exitCode = 0;
  });
}

export const lifecycleFixture = {
  ApplicationLifecycle,
  abortChatTitleRefresh,
  acquireSingleInstanceLock,
  advanceMonotonicTime,
  assertDeploymentConfigLayout,
  assertSuperAdminNotDeleteMessageTarget,
  botInit,
  calls,
  cleanupOrphanedTempFiles,
  closeTranslate,
  drainAntiRaid,
  drainAvatarUpdates,
  drainGagRuntime,
  drainQaForms,
  drainWedRuntime,
  drainDeferredCommandRuntime,
  drainCronScheduler,
  drainPendingMessageDeletions,
  drainTargetMessageDeletions,
  drainTelegramOutbound,
  drainTranslate,
  flushAiMemory,
  flushDiskIO,
  flushStateToDisk,
  getUpdates,
  hydrateAiMemory,
  hydrateAdPackBlacklistCounts,
  hydrateChatStateCache,
  hydrateBlocklist,
  hydratePendingVerifications,
  hydrateStickerCatalog,
  hydrateWedMembers,
  initAiChat,
  initAntiRaid,
  initBlocklistSweepScheduler,
  initAvatarUpdates,
  initGagRuntime,
  initWedRuntime,
  initDeferredCommandRuntime,
  prepareRandomImageDirectory,
  initChatTitleRefresh,
  initDiskIO,
  initTelegramClients,
  initTranslate,
  loadPersistedData,
  loadState,
  loggerLog,
  loggerError,
  validateExistingDeploymentInputs,
  quiesceAvatarUpdates,
  quiesceBlocklistSweepScheduler,
  quiesceChatTitleRefresh,
  quiesceGagRuntime,
  quiesceWedRuntime,
  quiesceDeferredCommandRuntime,
  quiesceCronScheduler,
  startCronScheduler,
  quiesceTranslate,
  realDrainDependencies,
  refreshAllChatTitles,
  registerCommandMenu,
  registerHandlers,
  releaseSingleInstanceLock,
  restoreLuckState,
  runnerAbortActive,
  runnerActiveTask,
  runnerHasFailedUpdate,
  runnerSize,
  runnerStop,
  runnerTask,
  seedSenderCache,
  setCopiedUser,
  setLastSeenUpdateId,
  setBusinessWorkerFatalHandler,
  setStatePersistenceFatalHandler,
  startConfigReload,
  quiesceConfigReload,
  sweepManagedBlocklistChats,
  terminateAiChat,
  terminateAntiRaid,
  terminateDiskIO,
  testDependencies,
  triggerBusinessWorkerFatal,
  triggerDiskIOFatal,
} as const;

export type { FlushResult };
