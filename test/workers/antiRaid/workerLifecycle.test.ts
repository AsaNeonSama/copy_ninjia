import { adoptTimeZone, getTimeZone } from "../../../packages/config/time";
import { adoptLogLevel, getLogLevel } from "../../../packages/config/logLevel";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { AntiRaidWorkerEvent } from "../../../packages/types/antiRaid/events";
import type { AntiRaidWorkerMessage } from "../../../packages/types/antiRaid/protocol";
import type { AdDetectAgentConfig } from "../../../packages/types/config";
import type { LogLevel } from "../../../packages/types/diskIO/messages";
import { workerDuplexRequestSignal } from "../../../packages/cache/perThread/workerDuplex";
import { workerAtmosphere } from "../../../packages/workers/antiRaid/atmosphere";
import { adPackBlacklistCounts } from "../../../packages/cache/workers/antiRaid/adDetect";
import { atmosphereState } from "../../../packages/cache/workers/antiRaid/atmosphere";
import { ATMOSPHERE_TEXTS } from "../../../packages/consts/atmosphere";

const INITIAL_TIME_ZONE: string = getTimeZone();
const INITIAL_LOG_LEVEL: LogLevel = getLogLevel();
afterEach((): void => {
  adoptTimeZone(INITIAL_TIME_ZONE);
  adoptLogLevel(INITIAL_LOG_LEVEL);
  adPackBlacklistCounts.sticker = 0;
  adPackBlacklistCounts.emoji = 0;
});

const calls: string[] = [];
const workerEvents: AntiRaidWorkerEvent[] = [];
let removeBlockedMembersTask: Promise<void> = Promise.resolve();
let deleteDeferredVerificationResult: boolean = false;
const workerSelf: {
  onmessage: ((event: MessageEvent<AntiRaidWorkerMessage>) => void) | null;
  postMessage: (event: AntiRaidWorkerEvent) => void;
} = {
  onmessage: null,
  postMessage: (event) => { workerEvents.push(event); },
};
const originalSelfDescriptor: PropertyDescriptor | undefined =
  Object.getOwnPropertyDescriptor(globalThis, "self");
Object.defineProperty(globalThis, "self", { configurable: true, value: workerSelf });
afterAll((): void => {
  if (originalSelfDescriptor === undefined) Reflect.deleteProperty(globalThis, "self");
  else Object.defineProperty(globalThis, "self", originalSelfDescriptor);
});

mock.module("../../../packages/workers/antiRaid/verificationEvents", () => ({
  handleJoinEvent(): void { calls.push("join"); },
  handleTrackedMessageEvent(): void { calls.push("message"); },
}));
mock.module("../../../packages/workers/antiRaid/verificationCallbacks", () => ({
  handleVerificationCallbackEvent(): void { calls.push("callback"); },
}));
mock.module("../../../packages/workers/antiRaid/verificationRuntime", () => ({
  dispatchVerification(): void { calls.push("left"); },
  adoptVerifications(): void { calls.push("adoptVerifications"); },
  closeVerificationSession(): void { calls.push("closeVerificationSession"); },
  handleVerificationPersisted(): void { calls.push("verificationPersisted"); },
  deactivateVerificationChat(): void { calls.push("deactivateVerification"); },
  disableJoinGuardChat(): void { calls.push("disableJoinGuard"); },
  deleteDeferredVerification(): boolean {
    if (!deleteDeferredVerificationResult) return false;
    calls.push("deleteDeferredVerification");
    return true;
  },
  stopVerificationRuntime(): void { calls.push("stopVerification"); },
}));
mock.module("../../../packages/workers/antiRaid/lockdownRuntime", () => ({
  adoptLockdowns(): void { calls.push("adopt"); },
  handleLockdownPersisted(): void { calls.push("lockdownPersisted"); },
  handleLockdownPersistFailed(): void { calls.push("lockdownPersistFailed"); },
  deactivateLockdownChat(): void { calls.push("deactivateLockdown"); },
  abandonLockdownChat(): void { calls.push("abandonLockdown"); },
  retryDeniedLockdownRestore(): void { calls.push("retryDeniedLockdownRestore"); },
  stopLockdownRuntime(): void { calls.push("stopLockdown"); },
}));
mock.module("../../../packages/workers/antiRaid/adminCache", () => ({
  applyAdminChange(): void { calls.push("adminsChanged"); },
}));
const { trackAntiRaidTask } = await import("../../../packages/workers/antiRaid/taskTracker");
mock.module("../../../packages/workers/antiRaid/blocklistEffects", () => ({
  handleRemoveBlockedMembers({
    msg,
  }: {
    msg: Extract<AntiRaidWorkerMessage, { type: "removeBlockedMembers" }>;
  }): Promise<void> {
    calls.push("removeBlockedMembers");
    return trackAntiRaidTask({ task: removeBlockedMembersTask, blocklistChatId: msg.chatId });
  },
}));
mock.module("../../../packages/workers/antiRaid/adDetect/queue", () => ({
  enqueueAdCandidate(): void { calls.push("adCandidate"); },
  clearChatAdDetect(): void { calls.push("clearAdDetect"); },
  clearIdentityAdDetect(): void { calls.push("clearIdentityAdDetect"); },
  sweepAdDetect(): void { calls.push("sweepAdDetect"); },
  quiesceAdDetectQueue(): void { calls.push("quiesceAdDetect"); },
  startAdDetectQueue(): void { calls.push("startAdDetect"); },
  stopAdDetectQueue(): void { calls.push("stopAdDetect"); },
}));
mock.module("../../../packages/workers/antiRaid/adDetect/joinQueue", () => ({
  enqueueAdJoinCandidate(): void { calls.push("adJoinCandidate"); },
  handleAdMemberLeft(): void { calls.push("adMemberLeft"); },
  markAdJoinAdminExempt(): void { calls.push("adJoinAdminExempt"); },
}));
const realQueueState = await import("../../../packages/workers/antiRaid/adDetect/queueState");
mock.module("../../../packages/workers/antiRaid/adDetect/queueState", () => ({
  ...realQueueState,
  releaseAdDetectDedupKey(): void { calls.push("releaseAdDetectDedup"); },
}));
mock.module("../../../packages/workers/antiRaid/floodControl", () => ({
  handleFloodCandidate(): void { calls.push("floodCandidate"); },
  clearChatFloodWindows(): void { calls.push("clearFloodWindows"); },
  sweepFloodWindows(): number { calls.push("sweepFloodWindows"); return 0; },
  resetFloodWindows(): void { calls.push("resetFloodWindows"); },
}));
/** 镜像里此前是否确证能限制成员；botPermissionsChanged 只在它从否变为是时触发 retryDeniedLockdownRestore。 */
let couldRestrict: boolean = false;
mock.module("../../../packages/workers/antiRaid/botPermissions", () => ({
  applyBotPermissionsChange(_chatId: number, permissions: unknown): void {
    calls.push(permissions === undefined ? "botPermissionsUnknown" : "botPermissionsChanged");
  },
  botCanRestrictIn(): boolean { return couldRestrict; },
  resetWorkerBotPermissions(): void { calls.push("resetBotPermissions"); },
}));
mock.module("../../../packages/workers/antiRaid/chatKind", () => ({
  applyChatKindChange(): void { calls.push("chatKindChanged"); },
  forgetWorkerChatKind(): void { calls.push("forgetChatKind"); },
  resetWorkerChatKind(): void { calls.push("resetChatKind"); },
}));
const sweepRecentComments = mock((_now: number): number => 0);
mock.module("../../../packages/workers/antiRaid/recentComments", () => ({
  sweepRecentComments,
  resetRecentComments(): void { calls.push("resetRecentComments"); },
}));
const worker = await import("../../../packages/workers/antiRaidWorker");
const { workerTelegramApi } = await import("../../../packages/infra/telegram/workerClient");
const { telegramApiState } = await import("../../../packages/cache/perThread/telegramApi");
const {
  adminFetches,
  chatAdmins,
} = await import("../../../packages/cache/workers/antiRaid/admins");
const {
  linkedChannelFetches,
  linkedChannels,
} = await import("../../../packages/cache/workers/antiRaid/linkedChannels");
const { fetchChatHasLinkedChannel } = await import(
  "../../../packages/workers/antiRaid/linkedChannel"
);
const {
  recentChannelComments,
  recentCommentsMinObservedAt,
} = await import("../../../packages/cache/workers/antiRaid/recentComments");
const { getOrCreateKeyedTask } = await import("../../../packages/libs/keyedTask");
const { verificationRevisions } = await import("../../../packages/cache/workers/antiRaid/verification");
const {
  blocklistRemovalEpochs,
  blocklistRemovalTaskCounts,
} = await import("../../../packages/cache/workers/antiRaid/blocklist");
const { ADMIN_CACHE_TTL_MS, LINKED_CHANNEL_TTL_MS } = await import(
  "../../../packages/consts/antiRaid/cache"
);
const { VERIFICATION_REVISION_RETENTION_MS } = await import(
  "../../../packages/consts/antiRaid/verification"
);
const { adDetectAgentConfigCache } = await import("../../../packages/cache/perThread/config");
const { aiCacheUsageSink } = await import("../../../packages/cache/perThread/aiCacheUsage");
const { inFlightReferencedAdCleanupTasks } = await import(
  "../../../packages/cache/workers/antiRaid/adDetect"
);

/** 主线程投递过来的那一代 ad_detect 快照；断言 Worker 原样收进 holder。 */
const injectedAdDetectConfig: AdDetectAgentConfig = {
  provider: "openai",
  apiKey: "injected-ad-key",
  baseUrl: undefined,
  model: "injected-ad-model",
  useDecision: false,
};

beforeEach(() => {
  worker.stopAntiRaidWorker();
  // 新 isolate 的 holder 为空：配置消息之前取 ad_detect 配置 fail-closed。
  adDetectAgentConfigCache.current = null;
  calls.length = 0;
  workerEvents.length = 0;
  removeBlockedMembersTask = Promise.resolve();
  deleteDeferredVerificationResult = false;
  sweepRecentComments.mockClear();
  adminFetches.clear();
  chatAdmins.clear();
  linkedChannelFetches.clear();
  linkedChannels.clear();
  recentChannelComments.clear();
  recentCommentsMinObservedAt.current = Number.POSITIVE_INFINITY;
  verificationRevisions.clear();
});

describe("Anti-Raid Worker lifecycle", () => {
  test("时区、日志级别与通知风格随 agentConfig 注入，失权不改风格，Worker 停止时清空风格", () => {
    worker.startAntiRaidWorker();
    worker.handleAntiRaidWorkerMessage({
      type: "agentConfig",
      timeZone: "UTC",
      logLevel: "warn",
      atmosphere: "plain",
      adDetect: null,
      adDetectConfig: null,
    });
    expect(workerAtmosphere()).toBe(ATMOSPHERE_TEXTS.plain);
    expect(getTimeZone()).toBe("UTC");
    expect(getLogLevel()).toBe("warn");
    worker.handleAntiRaidWorkerMessage({ type: "deactivateChat", chatId: -1001, cleanupVerificationMessages: false, abandonLockdown: false });
    expect(workerAtmosphere()).toBe(ATMOSPHERE_TEXTS.plain);
    worker.stopAntiRaidWorker();
    expect(atmosphereState.current).toBeNull();
  });
  test("stop/start 作废旧关联频道在途槽，旧 settle 不破坏新代去重", async () => {
    let resolveStale!: () => void;
    let resolveFresh!: () => void;
    worker.startAntiRaidWorker();
    const stale: Promise<void> = getOrCreateKeyedTask(
      linkedChannelFetches,
      -1001,
      (): Promise<void> => new Promise((resolve: () => void): void => {
        resolveStale = resolve;
      })
    );

    worker.stopAntiRaidWorker();
    worker.startAntiRaidWorker();
    const fresh: Promise<void> = getOrCreateKeyedTask(
      linkedChannelFetches,
      -1001,
      (): Promise<void> => new Promise((resolve: () => void): void => {
        resolveFresh = resolve;
      })
    );
    const freshSlot: Promise<void> | undefined = linkedChannelFetches.get(-1001);
    expect(freshSlot).toBe(fresh);

    resolveStale();
    await stale;
    expect(linkedChannelFetches.get(-1001)).toBe(freshSlot!);

    resolveFresh();
    await fresh;
    expect(linkedChannelFetches.has(-1001)).toBeFalse();
    worker.stopAntiRaidWorker();
  });

  test("离群先删除本进程延后的持久化终态；没有延后记录才投给活动状态机", () => {
    deleteDeferredVerificationResult = true;
    worker.handleAntiRaidWorkerMessage({ type: "left", chatId: -1001, userId: 1 });
    expect(calls).toEqual(["deleteDeferredVerification"]);

    calls.length = 0;
    deleteDeferredVerificationResult = false;
    worker.handleAntiRaidWorkerMessage({ type: "left", chatId: -1001, userId: 1 });
    expect(calls).toEqual(["left"]);
  });

  test("显式停管会走提醒清理状态机并清除该群管理员、关联频道与评论暂存缓存，失权停管只清本地验证 owner 与上述群级缓存", () => {
    chatAdmins.set(-1001, {
      inviterExemptAdminIds: new Set([42]),
      humanAdminIds: new Set([42]),
      fetchedAt: Date.now(),
    });
    chatAdmins.set(-1002, {
      inviterExemptAdminIds: new Set([7]),
      humanAdminIds: new Set([7]),
      fetchedAt: Date.now(),
    });
    linkedChannels.set(-1001, { hasLinked: true, fetchedAt: Date.now() });
    linkedChannels.set(-1002, { hasLinked: false, fetchedAt: Date.now() });
    linkedChannelFetches.set(-1001, Promise.resolve());
    linkedChannelFetches.set(-1002, Promise.resolve());
    recentChannelComments.set("-1001:42", { messageId: 101, observedAt: 1_000 });
    recentChannelComments.set("-1001:43", { messageId: 102, observedAt: 1_200 });
    recentChannelComments.set("-1002:7", { messageId: 201, observedAt: 2_500 });
    recentCommentsMinObservedAt.current = 1_000;
    worker.handleAntiRaidWorkerMessage({
      type: "deactivateChat",
      chatId: -1001,
      cleanupVerificationMessages: true,
      abandonLockdown: false,
    });
    expect(calls[0]).toBe("disableJoinGuard");
    expect(chatAdmins.has(-1001)).toBeFalse();
    expect(chatAdmins.has(-1002)).toBeTrue();
    expect(linkedChannels.has(-1001)).toBeFalse();
    expect(linkedChannels.has(-1002)).toBeTrue();
    expect(linkedChannelFetches.has(-1001)).toBeFalse();
    expect(linkedChannelFetches.has(-1002)).toBeTrue();
    expect(recentChannelComments.has("-1001:42")).toBeFalse();
    expect(recentChannelComments.has("-1001:43")).toBeFalse();
    expect(recentChannelComments.has("-1002:7")).toBeTrue();
    expect(recentCommentsMinObservedAt.current).toBe(2_500);

    calls.length = 0;
    worker.handleAntiRaidWorkerMessage({
      type: "deactivateChat",
      chatId: -1001,
      cleanupVerificationMessages: false,
      abandonLockdown: false,
    });
    expect(calls[0]).toBe("deactivateVerification");
  });

  test("deactivateChat 后在途 fetchChatHasLinkedChannel 迟到回包不得写回 linkedChannels 或破坏重连后的新查询", async () => {
    worker.startAntiRaidWorker();

    // 场景 1：仅停管该群，在途 getChat 之后才返回，结果必须返回 undefined 且 linkedChannels 保持干净。
    const staleOnly: Promise<boolean | undefined> = fetchChatHasLinkedChannel(-1001);
    const firstOutbound = workerEvents.at(-1) as unknown as {
      readonly __duplex?: string;
      readonly requestId?: number;
    };
    expect(firstOutbound.__duplex).toBe("request");
    expect(linkedChannelFetches.has(-1001)).toBeTrue();

    worker.handleAntiRaidWorkerMessage({
      type: "deactivateChat",
      chatId: -1001,
      cleanupVerificationMessages: false,
      abandonLockdown: false,
    });
    expect(linkedChannels.has(-1001)).toBeFalse();
    expect(linkedChannelFetches.has(-1001)).toBeFalse();

    workerSelf.onmessage!({
      data: {
        __duplex: "response",
        requestId: firstOutbound.requestId!,
        ok: true,
        value: { id: -1001, type: "supergroup", linked_chat_id: -2001 },
        error: undefined,
      },
    } as unknown as MessageEvent<AntiRaidWorkerMessage>);
    expect(await staleOnly).toBeUndefined();
    expect(linkedChannels.has(-1001)).toBeFalse();
    expect(linkedChannelFetches.has(-1001)).toBeFalse();

    // 场景 2：停管后重新启用并启动新查询，旧查询迟到既不能污染缓存，也不能删掉新槽位。
    const staleBeforeReactivate: Promise<boolean | undefined> = fetchChatHasLinkedChannel(-1001);
    const staleOutbound = workerEvents.at(-1) as unknown as { readonly requestId: number };
    worker.handleAntiRaidWorkerMessage({
      type: "deactivateChat",
      chatId: -1001,
      cleanupVerificationMessages: false,
      abandonLockdown: false,
    });
    const freshAfterReactivate: Promise<boolean | undefined> = fetchChatHasLinkedChannel(-1001);
    const freshOutbound = workerEvents.at(-1) as unknown as { readonly requestId: number };
    const freshSlot: Promise<void> | undefined = linkedChannelFetches.get(-1001);
    expect(freshSlot).toBeDefined();

    workerSelf.onmessage!({
      data: {
        __duplex: "response",
        requestId: staleOutbound.requestId,
        ok: true,
        value: { id: -1001, type: "supergroup", linked_chat_id: -2001 },
        error: undefined,
      },
    } as unknown as MessageEvent<AntiRaidWorkerMessage>);
    expect(await staleBeforeReactivate).toBeUndefined();
    expect(linkedChannels.has(-1001)).toBeFalse();
    expect(linkedChannelFetches.get(-1001)).toBe(freshSlot!);

    workerSelf.onmessage!({
      data: {
        __duplex: "response",
        requestId: freshOutbound.requestId,
        ok: true,
        value: { id: -1001, type: "supergroup" },
        error: undefined,
      },
    } as unknown as MessageEvent<AntiRaidWorkerMessage>);
    expect(await freshAfterReactivate).toBeFalse();
    expect(linkedChannels.get(-1001)?.hasLinked).toBeFalse();
    expect(linkedChannelFetches.has(-1001)).toBeFalse();

    worker.stopAntiRaidWorker();
  });

  test("群已不存在时放弃私密模式，不走可恢复解锁", () => {
    worker.handleAntiRaidWorkerMessage({
      type: "deactivateChat",
      chatId: -1001,
      cleanupVerificationMessages: false,
      abandonLockdown: true,
    });
    expect(calls.slice(0, 2)).toEqual(["deactivateVerification", "abandonLockdown"]);
    expect(calls).not.toContain("deactivateLockdown");

    calls.length = 0;
    worker.handleAntiRaidWorkerMessage({
      type: "deactivateChat",
      chatId: -1001,
      cleanupVerificationMessages: false,
      abandonLockdown: false,
    });
    expect(calls.slice(0, 2)).toEqual(["deactivateVerification", "deactivateLockdown"]);
    expect(calls).not.toContain("abandonLockdown");
  });

  test("启动幂等、路由完整，停止后清除 handler 与唯一 sweeper", async () => {
    worker.startAntiRaidWorker();
    worker.startAntiRaidWorker();
    expect(telegramApiState.current).toBe(workerTelegramApi);
    expect(workerDuplexRequestSignal.current?.aborted).toBeFalse();
    expect(workerSelf.onmessage).not.toBeNull();

    const messages: AntiRaidWorkerMessage[] = [
      {
        atmosphere: "teasing",
        type: "agentConfig",
        timeZone: getTimeZone(),
        logLevel: getLogLevel(),
        adDetect: injectedAdDetectConfig,
        adDetectConfig: { punishment: { kind: "kick", blockScope: "global" }, samples: [] },
      },
      {
        type: "adPackBlacklistSync",
        stickerCount: 3,
        emojiCount: 2,
      },
      {
        type: "join",
        chatId: -1001,
        member: { id: 1 },
      },
      { type: "left", chatId: -1001, userId: 1 },
      { type: "closeVerificationSession", chatId: -1001, userId: 1 },
      { type: "deactivateChat", chatId: -1001, cleanupVerificationMessages: false, abandonLockdown: false },
      { type: "deactivateJoinGuard", chatId: -1001 },
      { type: "message", chatId: -1001, userId: 1, messageId: 10 },
      {
        type: "callback",
        callbackQueryId: "q",
        messageId: 5,
        targetUserId: 1,
        action: "self",
        answer: 3,
        from: { id: 1 },
      },
      { type: "adopt", lockdowns: [] },
      { type: "lockdownPersisted", chatId: -1001, phase: "applying", intentId: 1 },
      { type: "lockdownPersistFailed", chatId: -1001, phase: "applying", intentId: 2 },
      { type: "adoptVerifications", generation: 1, verifications: [] },
      { type: "verificationPersisted", key: "-1001:1", generation: 1, revision: 1 },
      { type: "adminsChanged", chatId: -1001, userId: 1, role: "inviterExemptAdmin" },
      { type: "removeBlockedMembers", chatId: -1001, userIds: [42], probeMembership: false, removalId: 1 },
      { type: "adCandidate", chatId: -1001, senderId: 1, messageId: 11, observedAt: 1, text: "买号加我", firstName: "Spam", lastName: "", username: "spam", isChannel: false, isForwarded: false, blocked: false, justJoined: true, linkUrls: undefined, stickerSetName: undefined, stickerFileId: undefined, stickerFileUniqueId: undefined, imageFileId: undefined, imageFileUniqueId: undefined, customEmojiIds: undefined, sampleQuote: undefined, sampleReplyTo: undefined },
      { type: "adJoinCandidate", chatId: -1001, senderId: 2, observedAt: 1, firstName: "日入过千", lastName: "加V", username: "joinspam", announcementMessageId: 12 },
      { type: "adJoinAdminExempt", chatId: -1001, senderId: 3, observedAt: 1 },
      { type: "adMemberLeft", chatId: -1001, userId: 2 },
      { type: "clearAdDetect", chatId: -1001 },
      { type: "floodCandidate", chatId: -1001, userId: 1, observedAt: 1, name: "@noisy" },
      { type: "clearFloodControl", chatId: -1001 },
      { type: "clearIdentityAdDetect", identityId: 1 },
      { type: "releaseAdDetectDedup", chatId: -1001, senderId: 1 },
      { type: "botPermissionsChanged", chatId: -1001, permissions: { canRestrictMembers: true, canDeleteMessages: true } },
      { type: "botPermissionsChanged", chatId: -1001, permissions: { canRestrictMembers: false, canDeleteMessages: true } },
      { type: "chatKind", chatId: -1001, isSupergroup: true },
      { type: "barrier", barrierId: 99 },
    ];
    for (const message of messages) workerSelf.onmessage!({ data: message } as MessageEvent<AntiRaidWorkerMessage>);
    expect(calls).toEqual([
      // startAntiRaidWorker 先登记广告判定的回投通道与节拍，随后才接消息。
      "startAdDetect",
      "join", "left", "closeVerificationSession", "deactivateVerification", "deactivateLockdown",
      // 停管连待检的广告消息串一起丢：不再替这个群判定，也不再在那里删消息。
      "clearAdDetect",
      // 刷屏计数与权限镜像同理：重新接管时主线程重新镜像，计数从零开始。
      "clearFloodWindows", "botPermissionsUnknown", "forgetChatKind",
      // `/antiraid disable` 只收入群这一条链路：验证经状态机收摊、私密模式解锁，
      // 广告队列、刷屏窗口、权限与群类型镜像一个都不动（各有各的开关）。
      "disableJoinGuard", "deactivateLockdown",
      "message", "callback",
      "adopt", "lockdownPersisted", "lockdownPersistFailed", "adoptVerifications", "verificationPersisted", "adminsChanged",
      "removeBlockedMembers", "adCandidate", "adJoinCandidate", "adJoinAdminExempt", "adMemberLeft", "clearAdDetect",
      "floodCandidate", "clearFloodWindows", "clearIdentityAdDetect", "releaseAdDetectDedup",
      // 限制成员权限从没有变成确证有时才触发被拒私密模式的解除重试。
      "botPermissionsChanged", "retryDeniedLockdownRestore", "botPermissionsChanged", "chatKindChanged",
    ]);
    // 配置消息与黑名单计数同步消息不产生业务副作用，只把快照写进对应 holder。
    expect(adDetectAgentConfigCache.current).toBe(injectedAdDetectConfig);
    expect(adPackBlacklistCounts).toEqual({ sticker: 3, emoji: 2 });
    expect(workerEvents).toEqual([{ type: "barrierComplete", barrierId: 99 }]);
    // 镜像里本来就确证能限制成员时，再来一次同样的确证不提前重试。
    couldRestrict = true;
    calls.length = 0;
    workerSelf.onmessage!({ data: {
      type: "botPermissionsChanged",
      chatId: -1001,
      permissions: { canRestrictMembers: true, canDeleteMessages: true },
    } } as MessageEvent<AntiRaidWorkerMessage>);
    expect(calls).toEqual(["botPermissionsChanged"]);
    couldRestrict = false;
    await Bun.sleep(0);

    worker.stopAntiRaidWorker();
    expect(workerSelf.onmessage).toBeNull();
    expect(calls.slice(-7)).toEqual([
      "stopVerification", "stopLockdown", "stopAdDetect", "resetRecentComments",
      "resetFloodWindows", "resetBotPermissions",
      "resetChatKind",
    ]);
    worker.startAntiRaidWorker();
    expect(telegramApiState.current).toBe(workerTelegramApi);
    worker.stopAntiRaidWorker();
  });

  test("启动时装上缓存用量出口，把用量作为事件发回主线程；停止时卸下", () => {
    worker.startAntiRaidWorker();
    const usage = {
      kind: "tokens", timestamp: 1, capability: "ad_detect", provider: "openai", model: "m", inputTokens: 10, cachedInputTokens: 8, outputTokens: 1,
    } as const;
    aiCacheUsageSink.current!(usage);
    expect(workerEvents).toContainEqual({ type: "aiCacheUsage", usage });
    worker.stopAntiRaidWorker();
    expect(aiCacheUsageSink.current).toBeNull();
  });

  test("mailbox barrier 不等网络任务，真实 drain 必须等在途任务结算", async () => {
    let releaseRemoval!: () => void;
    removeBlockedMembersTask = new Promise<void>((resolve: () => void): void => {
      releaseRemoval = resolve;
    });
    worker.startAntiRaidWorker();

    workerSelf.onmessage!({
      data: {
        type: "removeBlockedMembers",
        chatId: -1001,
        userIds: [42],
        probeMembership: false,
        removalId: 1,
      },
    } as MessageEvent<AntiRaidWorkerMessage>);
    workerSelf.onmessage!({
      data: {
        type: "deactivateChat",
        chatId: -1001,
        cleanupVerificationMessages: false,
      },
    } as MessageEvent<AntiRaidWorkerMessage>);
    workerSelf.onmessage!({
      data: { type: "barrier", barrierId: 10 },
    } as MessageEvent<AntiRaidWorkerMessage>);
    workerSelf.onmessage!({
      data: { type: "drain", drainId: 11 },
    } as MessageEvent<AntiRaidWorkerMessage>);

    await Bun.sleep(0);
    expect(workerEvents).toEqual([{ type: "barrierComplete", barrierId: 10 }]);
    expect(workerDuplexRequestSignal.current?.aborted).toBeTrue();
    expect(blocklistRemovalTaskCounts.get(-1001)).toBe(1);
    expect(blocklistRemovalEpochs.get(-1001)).toBe(1);

    releaseRemoval();
    await Bun.sleep(0);
    expect(workerEvents).toEqual([
      { type: "barrierComplete", barrierId: 10 },
      { type: "drainComplete", drainId: 11 },
    ]);
    expect(blocklistRemovalTaskCounts.has(-1001)).toBeFalse();
    expect(blocklistRemovalEpochs.has(-1001)).toBeFalse();
    worker.stopAntiRaidWorker();
  });

  test("统一 sweep 删除过期缓存，保留仍在拉取或仍在保留期的条目", () => {
    const now = 1_000_000;
    chatAdmins.set(1, {
      inviterExemptAdminIds: new Set(),
      humanAdminIds: new Set(),
      fetchedAt: now - ADMIN_CACHE_TTL_MS - 1,
    });
    chatAdmins.set(2, {
      inviterExemptAdminIds: new Set(),
      humanAdminIds: new Set(),
      fetchedAt: now - ADMIN_CACHE_TTL_MS - 1,
    });
    adminFetches.set(2, Promise.resolve({
      inviterExemptAdminIds: new Set(),
      humanAdminIds: new Set(),
    }));
    linkedChannels.set(1, { hasLinked: false, fetchedAt: now - LINKED_CHANNEL_TTL_MS - 1 });
    linkedChannels.set(2, { hasLinked: true, fetchedAt: now });
    verificationRevisions.set("old", { revision: 1, retiredAt: now - VERIFICATION_REVISION_RETENTION_MS - 1 });
    verificationRevisions.set("active", { revision: 2 });

    worker.sweepAntiRaidWorkerCaches(now);
    expect([...chatAdmins.keys()]).toEqual([2]);
    expect([...linkedChannels.keys()]).toEqual([2]);
    expect([...verificationRevisions.keys()]).toEqual(["active"]);
    expect(sweepRecentComments).toHaveBeenCalledWith(now);
  });

  test("没有在途处置时，高基数停管不会留下历史群世代", () => {
    for (let chatId: number = -1; chatId >= -1_000; chatId--) {
      worker.handleAntiRaidWorkerMessage({
        type: "deactivateChat",
        chatId,
        cleanupVerificationMessages: false,
        abandonLockdown: false,
      });
    }
    expect(blocklistRemovalTaskCounts.size).toBe(0);
    expect(blocklistRemovalEpochs.size).toBe(0);
  });

  test("drain 必须等待 inFlightReferencedAdCleanupTasks 全部结算后再回报 drainComplete", async () => {
    worker.startAntiRaidWorker();
    let releaseCleanup!: () => void;
    const slowCleanup: Promise<void> = new Promise<void>((resolve: () => void): void => {
      releaseCleanup = (): void => {
        inFlightReferencedAdCleanupTasks.delete(slowCleanup);
        resolve();
      };
    });
    inFlightReferencedAdCleanupTasks.add(slowCleanup);

    workerSelf.onmessage!({
      data: { type: "drain", drainId: 21 },
    } as MessageEvent<AntiRaidWorkerMessage>);

    await Bun.sleep(0);
    expect(workerEvents).toEqual([]);

    releaseCleanup();
    await Bun.sleep(0);
    expect(workerEvents).toEqual([{ type: "drainComplete", drainId: 21 }]);
    worker.stopAntiRaidWorker();
  });
});
