/**
 * AI 主线程记忆水位线与降级同步专项回归（`memoryMirror.ts`）：
 * - 非 teardown 删除（LRU 淘汰、空快照恢复、启动跳过未启用/孤儿群）在 durable 确认后释放两端 revision 水位线；
 * - 仍在受管群状态表内的群独立保留清空后首条新记录的 `persistImmediately` 责任；
 * - 删除回执前重新写入、双侧 Worker 重建、Disk I/O 重放中途被拒、多轮群轮换与降级 `syncAiChatConfig` / 重建重放。
 */

import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { diskIOReplyStub, diskIOStub } from "../../helpers/diskIOMock";
import { aiRecordMessageFixture } from "../../helpers/aiMemoryFixtures";
import { adoptAgentDeploymentConfig, getAgentDeploymentConfig } from "../../../packages/config/agent";
import { adoptMoodConfig, getMoodConfig } from "../../../packages/config/mood";
import { adoptStickerConfig, getStickerConfig } from "../../../packages/config/stickers";
import { pendingStickerCatalogRevisions, stickerCatalogRevisionCounter } from "../../../packages/cache/main/stickers";
import type { AiChatWorkerEvent, AiChatWorkerMessage } from "../../../packages/types/aiChat/protocol";
import type {
  AiMemoryDeletedPersistedReply,
  AiMemoryPersistedReply,
  DiskBusinessMessage,
  DiskIORecoveryTransport,
  DiskIORespawnListener,
  StickerCatalogPersistedReply,
} from "../../../packages/types/diskIO";
import type { TtsDailyUsage } from "../../../packages/types/aiChat/voiceMessage";

const workerPosts: AiChatWorkerMessage[] = [];
const diskPosts: DiskBusinessMessage[] = [];
let workerPostAccepted: boolean = true;
let supervisorOptions: {
  onEvent: (event: AiChatWorkerEvent) => void;
  onRespawn: (post: (message: AiChatWorkerMessage) => boolean) => void;
  onGiveUp: () => void;
} | undefined;
let diskRespawn: DiskIORespawnListener | undefined;
let diskDeletePersisted: ((reply: AiMemoryDeletedPersistedReply) => void) | undefined;
const aiEnabledChats = new Set<number>();
const knownChats = new Set<number>();

mock.module("../../../packages/infra/supervisedWorker", () => ({
  superviseWorker: (options: typeof supervisorOptions) => {
    supervisorOptions = options;
    return {
      init: (): void => {},
      post: (message: AiChatWorkerMessage): boolean => {
        workerPosts.push(message);
        return workerPostAccepted;
      },
      terminate: async (): Promise<void> => {},
    };
  },
}));
mock.module("../../../packages/infra/diskIO", () => diskIOStub({
  postDiskIO: (message: DiskBusinessMessage): boolean => {
    diskPosts.push(message);
    return true;
  },
  onDiskIOReply: diskIOReplyStub({
    aiMemoryDeletedPersisted: (callback: (reply: AiMemoryDeletedPersistedReply) => void): void => {
      diskDeletePersisted = callback;
    },
    aiMemoryPersisted: (_callback: (reply: AiMemoryPersistedReply) => void): void => {},
    stickerCatalogPersisted: (_callback: (reply: StickerCatalogPersistedReply) => void): void => {},
  }),
  onDiskIORespawn: (owner: string, _priority: number, listener: DiskIORespawnListener): void => {
    if (owner === "AI memory") diskRespawn = listener;
  },
  onDiskIOGiveUp: (_callback: () => void): void => {},
  relayLogMessage: (): boolean => true,
}));
mock.module("../../../packages/infra/storage/stateStore", () => ({
  activeCopyTargetIdIn: (): undefined => undefined,
  getTtsUsage: (): TtsDailyUsage | null => null,
  adoptTtsUsage: (): void => {},
}));
mock.module("../../../packages/infra/chatStateStorage", () => ({
  getChatState: (chatId: number) => ({ isAIChatEnabled: aiEnabledChats.has(chatId) }),
  getChatStateCache: (): Map<number, unknown> =>
    new Map([...aiEnabledChats, ...knownChats].map((chatId: number): [number, unknown] => [chatId, {}])),
}));

const aiChat = await import("../../../packages/aiChat");
const {
  aiChatInvalidateRequests,
  aiChatWorkerState,
  aiMemoryDeleteWaiters,
  aiMemoryRevisionCounters,
  aiMemoryRevisionFloor,
  aiMemoryUsages,
  immediateFirstWriteAiMemoryChats,
  lastInitState,
  latestAiMemories,
  latestAiMemoryRevisions,
  latestStickerCatalogs,
  moodRequests,
  pendingAiMemoryDeletes,
  pendingAiMemoryForgets,
  pendingAiMemoryTeardowns,
  postPurgeAiMemoryPersistRevisions,
  purgedAiMemoryChats,
  voiceSynthesisRequests,
  webDigestRequests,
} = await import("../../../packages/cache/main/aiChat");

const originalAgent = getAgentDeploymentConfig();
const originalMood = getMoodConfig();
const originalStickers = getStickerConfig();

beforeEach((): void => {
  workerPosts.length = 0;
  diskPosts.length = 0;
  workerPostAccepted = true;
  aiEnabledChats.clear();
  knownChats.clear();
  lastInitState.current = null;
  aiChatWorkerState.available = false;
  latestAiMemories.clear();
  latestAiMemoryRevisions.clear();
  aiMemoryUsages.clear();
  aiMemoryRevisionCounters.clear();
  aiMemoryRevisionFloor.current = 0;
  immediateFirstWriteAiMemoryChats.clear();
  pendingAiMemoryDeletes.clear();
  pendingAiMemoryForgets.clear();
  pendingAiMemoryTeardowns.clear();
  postPurgeAiMemoryPersistRevisions.clear();
  purgedAiMemoryChats.clear();
  latestStickerCatalogs.clear();
  pendingStickerCatalogRevisions.clear();
  stickerCatalogRevisionCounter.current = 0;
  for (const waiters of aiMemoryDeleteWaiters.values()) {
    for (const waiter of waiters) clearTimeout(waiter.timer);
  }
  aiMemoryDeleteWaiters.clear();
  for (const table of [aiChatInvalidateRequests, moodRequests, voiceSynthesisRequests, webDigestRequests]) {
    for (const waiter of table.waiters.values()) clearTimeout(waiter.timer);
    table.waiters.clear();
    table.counter.current = 0;
  }
  adoptAgentDeploymentConfig(originalAgent);
  adoptMoodConfig(originalMood);
  adoptStickerConfig({ packs: ["pack_a"] });
});

afterEach((): void => {
  adoptAgentDeploymentConfig(originalAgent);
  adoptMoodConfig(originalMood);
  adoptStickerConfig(originalStickers);
  jest.useRealTimers();
});

describe("AI 记忆非注销删除水位线回收与首写保证", () => {
  test("无注销记录的 LRU 淘汰与启动孤儿删除在 durable 确认后释放两端水位，受管群仍保留首写立即落盘", () => {
    aiEnabledChats.add(-2001);
    knownChats.add(-2002);
    aiChat.initAiChat({ id: 99, username: "ninja_bot", first_name: "Ninja" });

    // 1. 启动恢复跳过孤儿群 -2003 与已关闭受管群 -2002；确认 durable 后两端水位归零，受管群保留首写责任。
    aiChat.hydrateAiMemory(new Map([
      [-2001, "enabled-memory"],
      [-2002, "disabled-managed-memory"],
      [-2003, "orphan-memory"],
    ]));
    expect(pendingAiMemoryForgets.has(-2002)).toBeTrue();
    expect(pendingAiMemoryForgets.has(-2003)).toBeTrue();
    expect(immediateFirstWriteAiMemoryChats.has(-2002)).toBeTrue();
    expect(immediateFirstWriteAiMemoryChats.has(-2003)).toBeFalse();

    const revDisabled: number = pendingAiMemoryDeletes.get(-2002)!;
    const revOrphan: number = pendingAiMemoryDeletes.get(-2003)!;
    diskDeletePersisted!({ type: "aiMemoryDeletedPersisted", chatId: -2002, revision: revDisabled });
    diskDeletePersisted!({ type: "aiMemoryDeletedPersisted", chatId: -2003, revision: revOrphan });
    expect(aiMemoryRevisionCounters.has(-2002)).toBeFalse();
    expect(aiMemoryRevisionCounters.has(-2003)).toBeFalse();
    expect(pendingAiMemoryForgets.size).toBe(0);
    expect(diskPosts).toContainEqual({ type: "forgetAiMemory", chatId: -2002 });
    expect(diskPosts).toContainEqual({ type: "forgetAiMemory", chatId: -2003 });
    expect(immediateFirstWriteAiMemoryChats.has(-2002)).toBeTrue();
    expect(aiMemoryRevisionFloor.current).toBeGreaterThanOrEqual(Math.max(revDisabled, revOrphan));

    // 受管群 -2002 重新产生首条记录时仍携带 persistImmediately: true，且新快照 revision 严格高于已忘下界。
    const firstAfterDrop = aiRecordMessageFixture({ chatId: -2002, messageId: 10, text: "re-enabled" });
    aiChat.recordChatMessage(firstAfterDrop);
    expect(firstAfterDrop.persistImmediately).toBeTrue();
    expect(immediateFirstWriteAiMemoryChats.has(-2002)).toBeFalse();
    supervisorOptions!.onEvent({
      type: "memory",
      chatId: -2002,
      snapshot: "re-enabled-memory",
      persistImmediately: true,
      usage: { bufferedCount: 1, summaryCount: 0 },
    });
    expect(latestAiMemoryRevisions.get(-2002)!).toBeGreaterThan(revDisabled);
    expect(diskPosts.at(-1)).toMatchObject({
      type: "aiMemory",
      chatId: -2002,
      persistImmediately: true,
      snapshot: "re-enabled-memory",
    });

    // 2. Worker 主动 LRU 淘汰未受管多轮群（100 轮）后，两端水位与待忘集合均归零。
    diskPosts.length = 0;
    for (let index: number = 0; index < 100; index++) {
      const chatId: number = -5000 - index;
      supervisorOptions!.onEvent({
        type: "memory",
        chatId,
        snapshot: `snap-${index}`,
        usage: { bufferedCount: 1, summaryCount: 0 },
      });
      supervisorOptions!.onEvent({ type: "memoryDeleted", chatId });
      const deleteRev: number = pendingAiMemoryDeletes.get(chatId)!;
      diskDeletePersisted!({ type: "aiMemoryDeletedPersisted", chatId, revision: deleteRev });
      expect(aiMemoryRevisionCounters.has(chatId)).toBeFalse();
      expect(pendingAiMemoryForgets.has(chatId)).toBeFalse();
      expect(immediateFirstWriteAiMemoryChats.has(chatId)).toBeFalse();
    }
    expect(diskPosts.filter((message: DiskBusinessMessage): boolean => message.type === "forgetAiMemory")).toHaveLength(100);
  });

  test("非注销删除在 durable 回执到达前重新写入或遇到两侧 Worker 重建时，新快照优先且旧快照无法复活", async () => {
    aiEnabledChats.add(-3001);
    aiChat.initAiChat({ id: 99, username: "ninja_bot", first_name: "Ninja" });

    // Worker 淘汰 -3001，尚未收到 durable 回执。
    supervisorOptions!.onEvent({
      type: "memory",
      chatId: -3001,
      snapshot: "old-memory",
      usage: { bufferedCount: 1, summaryCount: 0 },
    });
    supervisorOptions!.onEvent({ type: "memoryDeleted", chatId: -3001 });
    const deleteRev: number = pendingAiMemoryDeletes.get(-3001)!;
    expect(pendingAiMemoryForgets.has(-3001)).toBeTrue();

    // 在删除回执前遇到 AI Worker 与 Disk I/O Worker 双侧重建：AI 不重放旧快照，Disk I/O 重放删除墓碑。
    const aiReplayed: AiChatWorkerMessage[] = [];
    supervisorOptions!.onRespawn((message: AiChatWorkerMessage): boolean => {
      aiReplayed.push(message);
      return true;
    });
    expect(aiReplayed.some((message: AiChatWorkerMessage): boolean => message.type === "hydrate")).toBeFalse();

    const diskReplayed: DiskBusinessMessage[] = [];
    const transport: DiskIORecoveryTransport = {
      post: (message: DiskBusinessMessage): boolean => {
        diskReplayed.push(message);
        return true;
      },
      ensureLuckReceiptSecret: async (): Promise<never> => {
        throw new Error("Unexpected luck secret request.");
      },
    };
    expect(await diskRespawn!(transport)).toBeTrue();
    expect(diskReplayed).toEqual([{ type: "deleteAiMemory", chatId: -3001, revision: deleteRev }]);

    // 删除回执前该群产生新消息与新快照：取消待忘并立刻持久化，迟到的旧删除回执不得清掉新 revision。
    const rewriteMsg = aiRecordMessageFixture({ chatId: -3001, messageId: 42, text: "rewritten" });
    aiChat.recordChatMessage(rewriteMsg);
    expect(rewriteMsg.persistImmediately).toBeTrue();
    expect(pendingAiMemoryForgets.has(-3001)).toBeFalse();
    supervisorOptions!.onEvent({
      type: "memory",
      chatId: -3001,
      snapshot: "fresh-memory",
      persistImmediately: true,
      usage: { bufferedCount: 1, summaryCount: 0 },
    });
    const freshRev: number = latestAiMemoryRevisions.get(-3001)!;
    expect(freshRev).toBeGreaterThan(deleteRev);

    diskPosts.length = 0;
    diskDeletePersisted!({ type: "aiMemoryDeletedPersisted", chatId: -3001, revision: deleteRev });
    expect(latestAiMemories.get(-3001)).toBe("fresh-memory");
    expect(aiMemoryRevisionCounters.get(-3001)).toBe(freshRev);
    expect(diskPosts.some((message: DiskBusinessMessage): boolean => message.type === "forgetAiMemory")).toBeFalse();
  });

  test("Disk I/O 重放中途在删除墓碑、记忆快照或贴纸目录任一步被拒时均立刻短路返回 false", async () => {
    adoptStickerConfig({ packs: ["pack_a"] });
    aiChat.initAiChat({ id: 99, username: "ninja_bot", first_name: "Ninja" });
    supervisorOptions!.onEvent({ type: "memoryDeleted", chatId: -4001 });
    supervisorOptions!.onEvent({
      type: "memory",
      chatId: -4002,
      snapshot: "live-memory",
      usage: { bufferedCount: 2, summaryCount: 0 },
    });
    supervisorOptions!.onEvent({ type: "stickerCatalog", pack: "pack_a", snapshot: "dirty-catalog" });

    for (const rejectType of ["deleteAiMemory", "aiMemory", "stickerCatalog"] as const) {
      const seen: string[] = [];
      const ok: boolean = await diskRespawn!({
        post: (message: DiskBusinessMessage): boolean => {
          seen.push(message.type);
          return message.type !== rejectType;
        },
        ensureLuckReceiptSecret: async (): Promise<never> => {
          throw new Error("Unexpected luck secret request.");
        },
      });
      expect(ok).toBeFalse();
      expect(seen.at(-1)).toBe(rejectType);
    }
  });
});

describe("降级配置同步与重放镜像", () => {
  test("降级期间支持同步 null 领域与有效 agent，立即失败在途心情请求，并支持降级重建重放", async () => {
    aiChat.initAiChat({ id: 99, username: "ninja_bot", first_name: "Ninja" });
    latestStickerCatalogs.set("pack_a", "cached-catalog");
    const pendingMood = aiChat.requestAiMood("queryMood");
    workerPosts.length = 0;

    // 同轮移除 mood.json 且更新 agent.json。
    const degradedAgent = { ...originalAgent, text: { ...originalAgent.text, model: "degraded-text" } };
    adoptMoodConfig(null);
    adoptAgentDeploymentConfig(degradedAgent);
    expect(aiChat.syncAiChatConfig({ aiAgent: true, mood: true, stickers: false })).toBeTrue();
    await expect(pendingMood).rejects.toThrow("AI mood configuration became unavailable.");
    await expect(aiChat.requestAiMood("queryMood")).rejects.toThrow("AI mood configuration is unavailable.");
    expect(workerPosts).toEqual([{
      type: "configReload",
      agent: degradedAgent,
      mood: null,
      stickers: undefined,
    }]);
    expect(lastInitState.current).toMatchObject({
      type: "init",
      agent: degradedAgent,
      mood: null,
      stickers: { packs: ["pack_a"] },
    });

    // 降级期间再删 stickers.json 并二次更新 agent.json。
    workerPosts.length = 0;
    const degradedAgent2 = { ...degradedAgent, text: { ...degradedAgent.text, model: "degraded-text-2" } };
    adoptStickerConfig(null);
    adoptAgentDeploymentConfig(degradedAgent2);
    expect(aiChat.syncAiChatConfig({ aiAgent: true, mood: false, stickers: true })).toBeTrue();
    expect(workerPosts).toEqual([{
      type: "configReload",
      agent: degradedAgent2,
      mood: undefined,
      stickers: null,
    }]);
    expect(latestStickerCatalogs.size).toBe(0);

    // Worker 崩溃重建时重放降级 init 快照，不抛错且不发送空贴纸 hydrate。
    const replay: AiChatWorkerMessage[] = [];
    supervisorOptions!.onRespawn((message: AiChatWorkerMessage): boolean => {
      replay.push(message);
      return true;
    });
    expect(replay).toEqual([
      expect.objectContaining({
        type: "init",
        agent: degradedAgent2,
        mood: null,
        stickers: null,
      }),
      { type: "hydrateTtsUsage", usage: null },
    ]);
  });
});
