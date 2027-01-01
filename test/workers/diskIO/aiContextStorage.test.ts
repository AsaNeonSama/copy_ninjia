import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { IDENTITY_DATABASE_PATH } from "../../../packages/consts/paths";
import { openStorageDatabase } from "../../../packages/database/interact/connection";
import { chatStates } from "../../../packages/database/schema/chatState";
import { readStoredAiContexts } from "../../../packages/database/interact/aiContext";
import { readStoredChatStates } from "../../../packages/database/interact/chatState";
import { decodeStoredChatStates } from "../../../packages/database/validation/storageRows";
import {
  pendingAiContextWrites,
  resetStorageDatabaseCache,
  storageDatabaseHandle,
  storagePendingBudgets,
  storagePersistenceReplyHolder,
  storageWriteFlushTimer,
} from "../../../packages/cache/workers/diskIO/storageDatabase";
import {
  aiMemoryImmediateChats,
  aiMemoryOperations,
  aiMemoryRevisions,
  aiMemoryDeletePersistedNotifier,
  aiMemoryPersistedNotifier,
  forgetAiMemoryChat,
  resetAiMemoryCache,
} from "../../../packages/cache/workers/diskIO/snapshots";
import {
  STORAGE_PENDING_MAX_BYTES,
  STORAGE_PENDING_MAX_ENTRIES,
} from "../../../packages/consts/diskIO/business";
import {
  StorageWriteCapacityError,
  storageWriteCost,
} from "../../../packages/libs/storageWriteBudget";
import {
  adoptAiMemorySnapshots,
  deleteAiMemorySnapshot,
  markAiMemorySnapshotDirty,
} from "../../../packages/workers/diskIO/aiMemoryStorage";
import { handleChatStateWrite } from "../../../packages/workers/diskIO/storageDatabase/chatState";
import {
  flushStorageDatabase,
} from "../../../packages/workers/diskIO/storageDatabase/flush";
import { setStorageFlushHold } from "../../../packages/workers/diskIO/storageDatabase/flushHold";
import type {
  AiMemoryDeletedPersistedReply,
  AiMemoryPersistedReply,
} from "../../../packages/types/diskIO";
import type { StorageDatabase } from "../../../packages/types/storageDatabase";

let database: StorageDatabase;
const chatId: number = -1001;
const snapshot: string = JSON.stringify({ version: 1, buffer: [], summaries: ["对话摘要"], pendingSummary: null, savedAt: 1 });
const persistedReplies: AiMemoryPersistedReply[] = [];
const deleteReplies: AiMemoryDeletedPersistedReply[] = [];
const noReply = (): void => {};

function storedContexts(): ReadonlyMap<number, string> {
  return readStoredAiContexts(database, IDENTITY_DATABASE_PATH);
}

beforeEach(() => {
  database = openStorageDatabase({ path: IDENTITY_DATABASE_PATH });
  database.delete(chatStates).run();
  resetStorageDatabaseCache();
  resetAiMemoryCache();
  storageDatabaseHandle.current = database;
  database.insert(chatStates).values({ chatId, status: '{"isInitEnabled":true}' }).run();
  storagePersistenceReplyHolder.current = noReply;
  persistedReplies.length = 0;
  deleteReplies.length = 0;
  aiMemoryPersistedNotifier.current = (reply: AiMemoryPersistedReply): void => { persistedReplies.push(reply); };
  aiMemoryDeletePersistedNotifier.current = (reply: AiMemoryDeletedPersistedReply): void => { deleteReplies.push(reply); };
});
afterEach(() => {
  resetAiMemoryCache();
  resetStorageDatabaseCache();
  database.$client.close(true);
});

test("快照先进共享事务缓冲并挂定时提交，提交时以 JSONB 写入且不覆盖状态与人设", () => {
  markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot });
  expect(pendingAiContextWrites.get(chatId)).toEqual({ snapshot, revision: 1, coveredDeleteRevision: null });
  expect(storageWriteFlushTimer.current).not.toBeNull();
  expect(storedContexts().size).toBe(0);

  expect(flushStorageDatabase(noReply)).toBeTrue();
  expect(pendingAiContextWrites.size).toBe(0);
  const stored = database.$client.query("SELECT typeof(ai_context) AS kind, json(status) AS status FROM chat_states").get();
  expect(stored).toEqual({ kind: "blob", status: '{"isInitEnabled":true}' });
  // 普通快照不发即时回执。
  expect(persistedReplies).toEqual([]);

  handleChatStateWrite({ type: "chatStateWrite", chatId, data: '{"isInitEnabled":true,"isAIChatEnabled":true}', revision: 1 }, noReply);
  expect(flushStorageDatabase(noReply)).toBeTrue();
  expect(storedContexts().get(chatId)).toBe(snapshot);
  expect(decodeStoredChatStates(readStoredChatStates(database), IDENTITY_DATABASE_PATH).get(chatId)?.isAIChatEnabled).toBeTrue();
});

test("新增群的状态与首份上下文在同一事务里先建行再写上下文", () => {
  handleChatStateWrite({ type: "chatStateWrite", chatId: -1002, data: '{"isInitEnabled":true}', revision: 1 }, noReply);
  markAiMemorySnapshotDirty({ chatId: -1002, revision: 1, snapshot });
  expect(flushStorageDatabase(noReply)).toBeTrue();
  expect(storedContexts().get(-1002)).toBe(snapshot);
});

test("purge 后首份快照立即提交；事务失败时保留且不回执，重试成功后以最新 revision 回执", () => {
  const errors = spyOn(console, "error").mockImplementation((): void => {});
  const transaction = spyOn(database, "transaction").mockImplementationOnce((): never => {
    throw new Error("fixture transaction rejected");
  });
  try {
    markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot, persistImmediately: true });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(persistedReplies).toEqual([]);
    expect(pendingAiContextWrites.get(chatId)?.revision).toBe(1);

    markAiMemorySnapshotDirty({ chatId, revision: 2, snapshot });
    transaction.mockRestore();
    expect(flushStorageDatabase(noReply)).toBeTrue();
    expect(storedContexts().get(chatId)).toBe(snapshot);
    expect(persistedReplies).toEqual([{ type: "aiMemoryPersisted", chatId, revision: 2 }]);
  } finally {
    transaction.mockRestore();
    errors.mockRestore();
  }
});

test("删除立即提交并回执，只清空上下文，群状态保留", () => {
  markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot });
  expect(flushStorageDatabase(noReply)).toBeTrue();

  deleteAiMemorySnapshot(chatId, 2);

  expect(storedContexts().size).toBe(0);
  expect(readStoredChatStates(database)).toEqual([{ chatId, data: '{"isInitEnabled":true}' }]);
  expect(deleteReplies).toEqual([{ type: "aiMemoryDeletedPersisted", chatId, revision: 2 }]);
  expect(pendingAiContextWrites.size).toBe(0);
});

test("迟到的旧 revision 删除只回执、不写库", () => {
  markAiMemorySnapshotDirty({ chatId, revision: 2, snapshot });
  expect(flushStorageDatabase(noReply)).toBeTrue();

  deleteAiMemorySnapshot(chatId, 1);

  expect(deleteReplies).toEqual([{ type: "aiMemoryDeletedPersisted", chatId, revision: 1 }]);
  expect(pendingAiContextWrites.size).toBe(0);
  expect(storedContexts().get(chatId)).toBe(snapshot);
});

test("同批删除的群不被迟到快照复活", () => {
  handleChatStateWrite({ type: "chatStateWrite", chatId, data: null, revision: 1 }, noReply);
  markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot });
  markAiMemorySnapshotDirty({ chatId: -9999, revision: 1, snapshot });
  expect(flushStorageDatabase(noReply)).toBeTrue();
  expect(readStoredChatStates(database)).toEqual([]);
  expect(storedContexts().size).toBe(0);
});

test("非法快照就地抛出校验错误：不进共享缓冲、不推进水位线", () => {
  expect(() => {
    markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot: JSON.stringify({ version: 2 }) });
  }).toThrow("version");
  expect(pendingAiContextWrites.size).toBe(0);
  // 非法快照不推进水位线：同一 revision 的合法快照随后仍被接受。
  expect(aiMemoryRevisions.has(chatId)).toBeFalse();
  markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot });
  expect(pendingAiContextWrites.get(chatId)?.revision).toBe(1);
});

test("重放区间内未提交的删除被新快照覆盖时，提交后仍回执那次删除", () => {
  markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot });
  expect(flushStorageDatabase(noReply)).toBeTrue();

  setStorageFlushHold(true, noReply);
  deleteAiMemorySnapshot(chatId, 2);
  markAiMemorySnapshotDirty({ chatId, revision: 3, snapshot, persistImmediately: true });
  expect(pendingAiContextWrites.get(chatId)).toEqual({ snapshot, revision: 3, coveredDeleteRevision: 2 });
  expect(deleteReplies).toEqual([]);

  setStorageFlushHold(false, noReply);
  expect(deleteReplies).toEqual([{ type: "aiMemoryDeletedPersisted", chatId, revision: 2 }]);
  expect(persistedReplies).toEqual([{ type: "aiMemoryPersisted", chatId, revision: 3 }]);
  expect(storedContexts().get(chatId)).toBe(snapshot);
});

test("事务失败后的退避期内，删除与即时快照只排队，不额外消耗连续失败预算", () => {
  const errors = spyOn(console, "error").mockImplementation((): void => {});
  const transaction = spyOn(database, "transaction").mockImplementationOnce((): never => {
    throw new Error("fixture transaction rejected");
  });
  try {
    markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot });
    expect(flushStorageDatabase(noReply)).toBeFalse();
    expect(transaction).toHaveBeenCalledTimes(1);

    deleteAiMemorySnapshot(chatId, 2);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(deleteReplies).toEqual([]);

    transaction.mockRestore();
    expect(flushStorageDatabase(noReply)).toBeTrue();
    expect(deleteReplies).toEqual([{ type: "aiMemoryDeletedPersisted", chatId, revision: 2 }]);
    expect(storedContexts().size).toBe(0);
  } finally {
    transaction.mockRestore();
    errors.mockRestore();
  }
});

test("镜像重放区间内的删除只排队，关区间时立即提交并回执", () => {
  markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot });
  expect(flushStorageDatabase(noReply)).toBeTrue();

  setStorageFlushHold(true, noReply);
  deleteAiMemorySnapshot(chatId, 2);
  expect(storedContexts().get(chatId)).toBe(snapshot);
  expect(deleteReplies).toEqual([]);

  setStorageFlushHold(false, noReply);
  expect(storedContexts().size).toBe(0);
  expect(deleteReplies).toEqual([{ type: "aiMemoryDeletedPersisted", chatId, revision: 2 }]);
});

test("启动 adopt 按磁盘快照重建水位线并交出恢复结果", () => {
  const recovered: Map<number, string> = adoptAiMemorySnapshots(new Map([[chatId, snapshot]]));
  expect(recovered).toEqual(new Map([[chatId, snapshot]]));
  expect(aiMemoryRevisions.get(chatId)).toBe(0);
  expect(aiMemoryOperations.get(chatId)).toBe("upsert");
});

test("回归：teardown 后 forgetAiMemoryChat 让重新启用的 revision 1 不再被当成迟到消息，并同步清理即时回执标记", () => {
  setStorageFlushHold(true, noReply);
  for (let revision: number = 1; revision <= 13; revision++) {
    markAiMemorySnapshotDirty({ chatId, revision, snapshot, persistImmediately: true });
  }
  expect(aiMemoryImmediateChats.has(chatId)).toBeTrue();
  expect(aiMemoryRevisions.get(chatId)).toBe(13);

  // 主线程 teardown 把计数器归零时，Worker 侧同时丢掉水位线与即时持久化标记（幂等）。
  forgetAiMemoryChat(chatId);
  forgetAiMemoryChat(chatId);
  expect(aiMemoryRevisions.has(chatId)).toBeFalse();
  expect(aiMemoryOperations.has(chatId)).toBeFalse();
  expect(aiMemoryImmediateChats.has(chatId)).toBeFalse();

  setStorageFlushHold(false, noReply);
  expect(flushStorageDatabase(noReply)).toBeTrue();
  markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot });
  expect(pendingAiContextWrites.get(chatId)).toEqual({ snapshot, revision: 1, coveredDeleteRevision: null });
});

test("pendingAiContextWrites 按最终值差额纳入 aiMemory 预算：替换、删除后重写、预算拒收不推进 revision 且不丢删除回执", () => {
  const aiBudget = storagePendingBudgets.aiMemory as unknown as {
    readonly entries: number;
    readonly bytes: number;
    reserve(entryDelta: number, byteDelta: number): void;
  };
  expect(aiBudget).toBeDefined();

  // 1. 快照写入与同群替换按最终值差额计费，提交后预算归零。
  const largerSnapshot: string = JSON.stringify({
    version: 1,
    buffer: [],
    summaries: ["一段更长的对话摘要内容".repeat(20)],
    pendingSummary: null,
    savedAt: 2,
  });
  markAiMemorySnapshotDirty({ chatId, revision: 1, snapshot });
  expect(aiBudget).toMatchObject({ entries: 1, bytes: storageWriteCost(snapshot) });
  markAiMemorySnapshotDirty({ chatId, revision: 2, snapshot: largerSnapshot });
  expect(aiBudget).toMatchObject({ entries: 1, bytes: storageWriteCost(largerSnapshot) });
  expect(flushStorageDatabase(noReply)).toBeTrue();
  expect(aiBudget).toMatchObject({ entries: 0, bytes: 0 });

  // 2. 预算拒收新快照时：不得推进 aiMemoryRevisions / aiMemoryOperations / aiMemoryImmediateChats。
  aiBudget.reserve(0, STORAGE_PENDING_MAX_BYTES - storageWriteCost(snapshot) + 1);
  expect(() => {
    markAiMemorySnapshotDirty({ chatId: -2002, revision: 5, snapshot, persistImmediately: true });
  }).toThrow(StorageWriteCapacityError);
  expect(aiMemoryRevisions.has(-2002)).toBeFalse();
  expect(aiMemoryOperations.has(-2002)).toBeFalse();
  expect(aiMemoryImmediateChats.has(-2002)).toBeFalse();
  expect(pendingAiContextWrites.has(-2002)).toBeFalse();

  // 3. 删除后在预算不足时重写：拒收不推进 revision，原删除仍保留并在提交后发出删除回执。
  storagePendingBudgets.aiMemory.reset();
  setStorageFlushHold(true, noReply);
  deleteAiMemorySnapshot(chatId, 3);
  expect(aiBudget).toMatchObject({ entries: 1, bytes: storageWriteCost(null) });
  aiBudget.reserve(0, STORAGE_PENDING_MAX_BYTES - storageWriteCost(largerSnapshot) + 1);
  expect(() => {
    markAiMemorySnapshotDirty({ chatId, revision: 4, snapshot: largerSnapshot, persistImmediately: true });
  }).toThrow(StorageWriteCapacityError);
  expect(aiMemoryRevisions.get(chatId)).toBe(3);
  expect(aiMemoryOperations.get(chatId)).toBe("delete");
  expect(aiMemoryImmediateChats.has(chatId)).toBeFalse();
  expect(pendingAiContextWrites.get(chatId)).toEqual({
    snapshot: null,
    revision: 3,
    coveredDeleteRevision: null,
  });

  // 提交后原删除回执照常发出且预算归零，同 revision 4 的重试被正常接纳。
  setStorageFlushHold(false, noReply);
  expect(deleteReplies).toEqual([{ type: "aiMemoryDeletedPersisted", chatId, revision: 3 }]);
  expect(aiBudget).toMatchObject({ entries: 0, bytes: 0 });
  markAiMemorySnapshotDirty({ chatId, revision: 4, snapshot: largerSnapshot, persistImmediately: true });
  expect(persistedReplies).toEqual([{ type: "aiMemoryPersisted", chatId, revision: 4 }]);
  expect(aiBudget).toMatchObject({ entries: 0, bytes: 0 });

  // 4. 事务失败退避期间：预算持续累计不提前释放，覆盖写入按差额计费，重试提交成功后预算归零。
  const errors = spyOn(console, "error").mockImplementation((): void => {});
  const transaction = spyOn(database, "transaction").mockImplementationOnce((): never => {
    throw new Error("fixture transaction rejected");
  });
  try {
    markAiMemorySnapshotDirty({ chatId, revision: 5, snapshot, persistImmediately: true });
    expect(aiBudget).toMatchObject({ entries: 1, bytes: storageWriteCost(snapshot) });
    markAiMemorySnapshotDirty({ chatId, revision: 6, snapshot: largerSnapshot, persistImmediately: true });
    expect(aiBudget).toMatchObject({ entries: 1, bytes: storageWriteCost(largerSnapshot) });
    transaction.mockRestore();
    expect(flushStorageDatabase(noReply)).toBeTrue();
    expect(aiBudget).toMatchObject({ entries: 0, bytes: 0 });
    expect(persistedReplies.at(-1)).toEqual({ type: "aiMemoryPersisted", chatId, revision: 6 });
  } finally {
    transaction.mockRestore();
    errors.mockRestore();
  }

  // 5. 新群删除触及条目上限时拒收，不得推进 revision 也不得误发删除回执。
  aiBudget.reserve(STORAGE_PENDING_MAX_ENTRIES, 0);
  expect(() => {
    deleteAiMemorySnapshot(-3003, 1);
  }).toThrow(StorageWriteCapacityError);
  expect(aiMemoryRevisions.has(-3003)).toBeFalse();
  expect(aiMemoryOperations.has(-3003)).toBeFalse();
  expect(deleteReplies).toHaveLength(1);
});

test.each([
  { version: 2, buffer: [], summaries: [], pendingSummary: null, savedAt: 1 },
  { version: 1, buffer: [], summaries: [], pendingSummary: null, savedAt: -1 },
  { version: 1, buffer: [], summaries: [1], pendingSummary: null, savedAt: 1 },
])("启动严格拒绝非法上下文且保留原值 %#", (value) => {
  database.update(chatStates).set({ aiContext: JSON.stringify(value) }).where(eq(chatStates.chatId, chatId)).run();
  expect(() => readStoredAiContexts(database, IDENTITY_DATABASE_PATH)).toThrow("ai_context");
});
