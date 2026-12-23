/**
 * Disk I/O Worker 路由层的共用夹具：把每个领域 owner 换成 mock，并接管
 * Worker 全局的 postMessage。协议分发用例只断言「哪条消息交给了哪个 owner」，
 * 不触碰真实落盘目录；导入本模块即注册 afterAll 还原与 beforeEach 复位。
 */

import { afterAll, beforeEach, mock } from "bun:test";
import type { DiskIODomain, RecoveryReplayFailedReply } from "../../packages/types/diskIO/replies";
import type { DiskIOMessage } from "../../packages/types/diskIO/messages";

export const handleLogMessage = mock((_message: unknown): void => {});
export const handleAdSampleMessage = mock((_message: unknown): void => {});
export const flushAdSampleBuffer = mock(async (): Promise<void> => {});
export const handleAiCacheUsageMessage = mock(async (_message: unknown): Promise<void> => {});
export const flushAiCacheBuffer = mock(async (): Promise<boolean> => true);
export const inspectAiCacheFile = mock(async (): Promise<{ readonly kind: "aiCache" }> => ({ kind: "aiCache" }));
export const adoptAiCacheFile = mock((_inspection: unknown): void => {});
export const maintainAiCacheFile = mock(async (): Promise<void> => {});
export const summarizeAiCache = mock(async (_day?: string): Promise<void> => {});
export const markAiMemorySnapshotDirty = mock((_input: unknown): void => {});
export const deleteAiMemorySnapshot = mock((_chatId: number, _revision: number): void => {});
export const markStickerCatalogSnapshotDirty = mock((_pack: string, _snapshot: string): void => {});
export const handleLuckDrawMessage = mock((_message: unknown): void => {});
export const handleVerificationUpsert = mock((_input: unknown): void => {});
/** 批内落盘合并作用域：直接执行 run，记下调用以便断言 accepted 在它返回之后。 */
export const withVerificationBatchFlush = mock(async (
  _reply: unknown,
  run: () => Promise<void>
): Promise<void> => {
  await run();
});
export const handleVerificationDelete = mock((_input: unknown): void => {});
export const handleJoinLogMessage = mock((_message: unknown): void => {});
export const handleJoinLogDeleteMessage = mock((_message: unknown): void => {});
export const purgeJoinLogDeletions = mock((): boolean => true);
export const inspectLogFiles = mock((): { readonly kind: "logs" } => ({ kind: "logs" }));
export const adoptLogFiles = mock((_inspection: unknown): void => {});
export const maintainLogFiles = mock(async (_inspection: unknown): Promise<void> => {});
export const maintainLogRetention = mock((): void => {});
export const adoptAiMemorySnapshots = mock((_inspection: unknown): Map<number, string> => new Map());
export interface StickerInspection {
  readonly kind: "stickers";
}
async function inspectStickerCatalogsStub(_packs: readonly string[]): Promise<StickerInspection> {
  return { kind: "stickers" };
}
export const inspectStickerCatalogs = mock(inspectStickerCatalogsStub);
export const adoptStickerCatalogSnapshots = mock((_inspection: unknown): Map<string, string> => new Map());
export const maintainStickerCatalogFiles = mock((_inspection: unknown): void => {});
export const inspectJoinLogFiles = mock((day: string): { readonly today: string } => ({ today: day }));
export const maintainJoinLogFiles = mock((_inspection: unknown): void => {});
export const maintainJoinLogRetention = mock((_day?: string): void => {});
function readJoinLogStub(_message: unknown): readonly { userId: number; joinedAt: number }[] {
  return [{ userId: 42, joinedAt: 1_000 }];
}
export const readJoinLog = mock(readJoinLogStub);
interface LuckSecretRecoveryInput {
  day: string;
  confirmedResultCount: number;
}
function recoverLuckReceiptSecretStub(input: LuckSecretRecoveryInput): { version: 1; day: string; key: string } {
  return { version: 1, day: input.day, key: "secret" };
}
export const recoverLuckReceiptSecret = mock(recoverLuckReceiptSecretStub);
export const luckWorkerCache: {
  current: { day: string; entries: Map<string, { label: string; fortunePercent: number }> } | null;
} = { current: null };
type HydratedLuckEntries = Map<string, { label: string; fortunePercent: number }>;
/** 用例往里塞当日运势条目；每个用例前换成新的空表。 */
export const hydratedLuckEntries: { current: HydratedLuckEntries } = { current: new Map() };
export const switchLuckDay = mock((day: string, _recoverFromDisk: boolean): null => {
  luckWorkerCache.current = { day, entries: new Map(hydratedLuckEntries.current) };
  return null;
});
export const replayDeferredLuckDraws = mock(async (_deferred: unknown): Promise<void> => {});
export const inspectLuckDay = mock((day: string): {
  readonly day: string;
  readonly cache: { readonly day: string; readonly entries: HydratedLuckEntries };
} => ({ day, cache: { day, entries: new Map(hydratedLuckEntries.current) } }));
export const adoptLuckDay = mock((inspection: {
  readonly cache: { day: string; entries: HydratedLuckEntries };
}): void => { luckWorkerCache.current = inspection.cache; });
export const maintainLuckDay = mock((_day: string, _inspection: unknown): void => {});
export const maintainLuckForDay = mock((_day: string): void => {});
export const inspectLuckReceiptSecret = mock((input: LuckSecretRecoveryInput): {
  readonly day: string;
  readonly path: string;
  readonly secret: null;
} => ({ day: input.day, path: "receipt-secret.json", secret: null }));
export const adoptLuckReceiptSecret = mock((inspection: { readonly day: string }): {
  version: 1;
  day: string;
  key: string;
} => ({ version: 1, day: inspection.day, key: "secret" }));
export const inspectVerificationDay = mock((day: string): { readonly day: string } => ({ day }));
export const adoptVerificationDay = mock((_inspection: unknown): Map<string, unknown> => new Map());
export const maintainVerificationDay = mock((_inspection: unknown): void => {});
export const flushLogBuffer = mock((): boolean => true);
export const flushStickerCatalogs = mock((): boolean => true);
export const flushLuckAppends = mock((): boolean => true);
export const flushVerificationChanges = mock((_reply: (reply: unknown) => void): boolean => true);
export const maintainVerificationDayForToday = mock((
  _reply: (reply: unknown) => void,
  _day?: string
): void => {});
export const maintainAdSampleFiles = mock((_today?: string): void => {});
export const maintainTemporaryAdBypassActivities = mock((_reply: unknown, _now?: number): void => {});
export const flushBlocklistRemovalOutbox = mock((): boolean => true);
export const collectStorageDatabaseFailures = mock((
  _scope: DiskIODomain | null,
  _failedDomains: DiskIODomain[]
): void => {});
export const flushJoinLogBuffer = mock((): boolean => true);
export const handleBlocklistRemovalWriteMessage = mock((_message: unknown): void => {});
export const handleIdentityPolicyWrite = mock((_message: unknown): void => {});
export const setStorageFlushHold = mock((_active: boolean, _reply: unknown): RecoveryReplayFailedReply | null => null);
function closeStorageDatabaseForShutdownStub(_reply: unknown): { committed: boolean; checkpointBusy: boolean } {
  return { committed: true, checkpointBusy: false };
}
export const closeStorageDatabaseForShutdown = mock(closeStorageDatabaseForShutdownStub);
export const handleChatStateWrite = mock((_message: unknown): void => {});
export const handleChatQaWrite = mock((_message: unknown): void => {});
export const handleAdPackBlacklistWrite = mock((_message: unknown): void => {});
export const handleTemporaryAdBypassWrite = mock((_message: unknown): void => {});
export const postMessage = mock((_reply: unknown): void => {});
export const consoleError = mock((..._args: unknown[]): void => {});
interface HydratedStorageDatabase {
  readonly blocklistEntryCount: number;
  readonly permissionEntryCount: number;
  readonly pendingBlockedRemovals: Map<number, never>;
  readonly chatStates: Map<number, never>;
  readonly chatQa: Map<number, never>;
  readonly adPackBlacklistCounts: {
    readonly sticker: number;
    readonly emoji: number;
  };
}
function inspectStorageDatabaseStub(): { readonly kind: "storage" } {
  return { kind: "storage" };
}
export const inspectStorageDatabase = mock(inspectStorageDatabaseStub);
export const adoptStorageDatabase = mock((_inspection: unknown): HydratedStorageDatabase => ({
  blocklistEntryCount: 0,
  permissionEntryCount: 0,
  pendingBlockedRemovals: new Map<number, never>(),
  chatStates: new Map<number, never>(),
  chatQa: new Map<number, never>(),
  adPackBlacklistCounts: {
    sticker: 0,
    emoji: 0,
  },
}));

mock.module("../../packages/workers/diskIO/logFiles", () => ({
  adoptLogFiles,
  flushLogBuffer,
  handleLogMessage,
  inspectLogFiles,
  maintainLogFiles,
  maintainLogRetention,
}));
mock.module("../../packages/workers/diskIO/luckFiles", () => ({
  adoptLuckDay,
  flushLuckAppends,
  handleLuckDrawMessage,
  maintainLuckForDay,
  replayDeferredLuckDraws,
  switchLuckDay,
}));
mock.module("../../packages/workers/diskIO/luckSecretFile", () => ({
  adoptLuckReceiptSecret,
  inspectLuckReceiptSecret,
  recoverLuckReceiptSecret,
}));
mock.module("../../packages/cache/workers/diskIO/luck", () => ({
  luckWorkerCache,
  luckAppendStalledNotifier: { current: null },
}));
mock.module("../../packages/workers/diskIO/verificationRecovery", () => ({
  adoptVerificationDay,
  inspectVerificationDay,
  maintainVerificationDay,
}));
mock.module("../../packages/workers/diskIO/verificationWrites", () => ({
  flushVerificationChanges,
  handleVerificationDelete,
  handleVerificationUpsert,
  maintainVerificationDayForToday,
  withVerificationBatchFlush,
}));
mock.module("../../packages/workers/diskIO/aiCacheFile", () => ({
  adoptAiCacheFile,
  flushAiCacheBuffer,
  handleAiCacheUsageMessage,
  inspectAiCacheFile,
  maintainAiCacheFile,
  summarizeAiCache,
}));
mock.module("../../packages/workers/diskIO/adSampleFile", () => ({
  flushAdSampleBuffer,
  handleAdSampleMessage,
  maintainAdSampleFiles,
}));
mock.module("../../packages/workers/diskIO/joinLogFiles", () => ({
  flushJoinLogBuffer,
  handleJoinLogDeleteMessage,
  handleJoinLogMessage,
  maintainJoinLogRetention,
  readJoinLog,
}));
mock.module("../../packages/workers/diskIO/joinLogRecovery", () => ({
  inspectJoinLogFiles,
  maintainJoinLogFiles,
  purgeJoinLogDeletions,
}));
mock.module("../../packages/workers/diskIO/aiMemoryStorage", () => ({
  adoptAiMemorySnapshots,
  deleteAiMemorySnapshot,
  markAiMemorySnapshotDirty,
}));
mock.module("../../packages/workers/diskIO/stickerCatalogFiles", () => ({
  adoptStickerCatalogSnapshots,
  flushStickerCatalogs,
  markStickerCatalogSnapshotDirty,
}));
mock.module("../../packages/workers/diskIO/snapshotFiles", () => ({
  inspectLuckDay,
  inspectStickerCatalogs,
  maintainLuckDay,
  maintainStickerCatalogFiles,
}));
mock.module("../../packages/workers/diskIO/storageDatabase", () => ({
  adoptStorageDatabase,
  closeStorageDatabaseForShutdown,
  flushStorageDatabase: flushBlocklistRemovalOutbox,
  handleIdentityPolicyWrite,
  handleChatStateWrite,
  handleChatQaWrite,
  handleAdPackBlacklistWrite,
  handleTemporaryAdBypassWrite,
  handleBlocklistRemovalWrite: handleBlocklistRemovalWriteMessage,
  inspectStorageDatabase,
  collectStorageDatabaseFailures,
  maintainTemporaryAdBypassActivities,
  readIdentityIdPage: (message: { requestId: number; table: string; afterId: number | null }): unknown => ({
    type: "identityIdPageRead",
    requestId: message.requestId,
    page: { ids: [message.table === "whitelist" ? 1 : 2], nextCursor: message.afterId, done: true },
  }),
  setStorageFlushHold,
  readIdentityPolicies: (message: { requestId: number }): unknown => ({
    type: "identityPoliciesRead",
    requestId: message.requestId,
    whitelist: [],
    blocklist: [],
    temporaryAdBypass: [],
  }),
  readAdPackBlacklists: (message: { requestId: number; packs: readonly string[] }): unknown => ({
    type: "adPackBlacklistsRead",
    requestId: message.requestId,
    matchedPacks: message.packs.slice(0, 1),
  }),
  readAdPackBlacklistPage: (message: { requestId: number; afterPack: string | null }): unknown => ({
    type: "adPackBlacklistPageRead",
    requestId: message.requestId,
    page: { packs: [], nextCursor: message.afterPack, done: true },
  }),
}));
const workerGlobal = globalThis as typeof globalThis & { postMessage: (message: unknown) => void };
const originalPostMessage = workerGlobal.postMessage;
workerGlobal.postMessage = postMessage;
export const {
  handleDiskIOWorkerMessage,
  queueDiskIOWorkerMessage,
} = await import("../../packages/workers/diskIOWorker");
export const { diskIOMaintenanceCron } = await import(
  "../../packages/cache/workers/diskIO/maintenance"
);
const { stopDiskIOMaintenanceCron } = await import(
  "../../packages/workers/diskIO/maintenanceCron"
);
export const {
  rejectedStorageDomains,
  storageDatabaseClosed,
} = await import("../../packages/cache/workers/diskIO/storageDatabase");
export const {
  diskIOOperationTail,
  diskIOReplayWindow,
} = await import("../../packages/cache/workers/diskIO/recovery");

afterAll(() => {
  stopDiskIOMaintenanceCron();
  workerGlobal.postMessage = originalPostMessage;
});

beforeEach(() => {
  for (const fn of [
    handleLogMessage,
    handleAdSampleMessage,
    flushAdSampleBuffer,
    handleAiCacheUsageMessage,
    inspectAiCacheFile,
    adoptAiCacheFile,
    maintainAiCacheFile,
    summarizeAiCache,
    markStickerCatalogSnapshotDirty,
    handleLuckDrawMessage,
    handleVerificationDelete,
    withVerificationBatchFlush,
    handleJoinLogMessage,
    inspectLogFiles,
    adoptLogFiles,
    maintainLogRetention,

    adoptAiMemorySnapshots,

    adoptStickerCatalogSnapshots,
    maintainStickerCatalogFiles,
    inspectJoinLogFiles,
    maintainJoinLogFiles,
    maintainJoinLogRetention,
    flushVerificationChanges,
    maintainVerificationDayForToday,
    maintainAdSampleFiles,
    maintainTemporaryAdBypassActivities,
    flushBlocklistRemovalOutbox,
    flushJoinLogBuffer,
    postMessage,
    switchLuckDay,
    replayDeferredLuckDraws,
    inspectLuckDay,
    adoptLuckDay,
    maintainLuckDay,
    maintainLuckForDay,
    inspectLuckReceiptSecret,
    adoptLuckReceiptSecret,
    inspectVerificationDay,
    adoptVerificationDay,
    maintainVerificationDay,
    consoleError,
    adoptStorageDatabase,
  ]) fn.mockClear();
  // 重放窗口是 Worker 独占的模块级状态，每个用例复位。
  diskIOReplayWindow.current = false;
  storageDatabaseClosed.current = false;
  rejectedStorageDomains.clear();
  diskIOOperationTail.current = Promise.resolve();
  luckWorkerCache.current = null;
  hydratedLuckEntries.current = new Map();
  setStorageFlushHold.mockReset();
  setStorageFlushHold.mockImplementation((): RecoveryReplayFailedReply | null => null);
  // 默认实现返回 undefined 的几个，reset 后的空实现与之等价，无需装回。
  for (const fn of [
    deleteAiMemorySnapshot,
    markAiMemorySnapshotDirty,
    handleVerificationUpsert,
    collectStorageDatabaseFailures,
    handleBlocklistRemovalWriteMessage,
    handleIdentityPolicyWrite,
    handleChatStateWrite,
    handleChatQaWrite,
    handleAdPackBlacklistWrite,
    handleTemporaryAdBypassWrite,
  ]) fn.mockReset();
  for (const fn of [flushLogBuffer, flushStickerCatalogs, flushLuckAppends, purgeJoinLogDeletions]) {
    fn.mockReset();
    fn.mockReturnValue(true);
  }
  flushAiCacheBuffer.mockReset();
  flushAiCacheBuffer.mockResolvedValue(true);
  maintainLogFiles.mockReset();
  maintainLogFiles.mockResolvedValue(undefined);
  inspectStickerCatalogs.mockReset();
  inspectStickerCatalogs.mockImplementation(inspectStickerCatalogsStub);
  readJoinLog.mockReset();
  readJoinLog.mockImplementation(readJoinLogStub);
  recoverLuckReceiptSecret.mockReset();
  recoverLuckReceiptSecret.mockImplementation(recoverLuckReceiptSecretStub);
  inspectStorageDatabase.mockReset();
  inspectStorageDatabase.mockImplementation(inspectStorageDatabaseStub);
  closeStorageDatabaseForShutdown.mockReset();
  closeStorageDatabaseForShutdown.mockImplementation(closeStorageDatabaseForShutdownStub);
  adoptStorageDatabase.mockImplementation((): HydratedStorageDatabase => ({
    blocklistEntryCount: 0,
    permissionEntryCount: 0,
    pendingBlockedRemovals: new Map<number, never>(),
    chatStates: new Map<number, never>(),
    chatQa: new Map<number, never>(),
    adPackBlacklistCounts: {
      sticker: 0,
      emoji: 0,
    },
  }));
  flushVerificationChanges.mockReturnValue(true);
  flushBlocklistRemovalOutbox.mockReturnValue(true);
  flushJoinLogBuffer.mockReturnValue(true);
});

/** 单条消息走一次真实路由。 */
export async function route(message: DiskIOMessage): Promise<void> {
  await handleDiskIOWorkerMessage(message);
}
