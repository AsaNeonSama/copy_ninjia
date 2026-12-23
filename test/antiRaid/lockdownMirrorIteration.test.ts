import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { loggerStub } from "../helpers/loggerMock";
import { waitUntil } from "../helpers/waitUntil";
import type { ChatState, LockdownRecord } from "../../packages/types/chatState";
import type { EmergencyLockdownRecovery } from "../../packages/types/antiRaid/internal";

/**
 * 主线程紧急恢复遍历群状态热读副本的契约。
 *
 * `recoverAbandonedLockdowns()` 遍历群状态热读副本，而恢复链在第一次 `await` 之前
 * 就会同步读取当前这一条；遍历必须每群恰好产出一次。这里只替身出站（Telegram
 * 权限恢复）与落盘，缓存与生产同为 `Map`。
 */

const chatStates = new Map<number, ChatState>();
const restoreLockdownInvitePermission = mock(async (..._args: unknown[]): Promise<void> => {});
const deleteMessageWithOutcome = mock(async (..._args: unknown[]): Promise<string> => "deleted");
const saveChatStateInBackground = mock((_chatId: number, _context: string): void => {});
const loggerError = mock((..._args: unknown[]): void => {});

mock.module("../../packages/infra/logger", () => ({
  logger: loggerStub({ error: loggerError }),
}));
mock.module("../../packages/infra/chatStateStorage", () => ({
  getChatStateCache: (): ReadonlyMap<number, ChatState> => chatStates,
  clearChatStateField: (chatId: number, field: "lockdown"): boolean => {
    const state: ChatState | undefined = chatStates.get(chatId);
    if (state === undefined || state[field] === undefined) return false;
    delete state[field];
    return true;
  },
  saveChatStateInBackground,
}));
mock.module("../../packages/infra/telegram/client", () => ({
  logApiError: (): void => {},
  telegramApi: { kind: "lockdown-iteration-test-api" },
}));
mock.module("../../packages/infra/telegram/lockdownPermissions", () => ({
  restoreLockdownInvitePermission,
}));
const realMessageLifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");
mock.module("../../packages/infra/telegram/actions/messageLifecycle", () => ({
  ...realMessageLifecycle,
  deleteMessageWithOutcome,
}));

const {
  abandonEmergencyLockdownRecovery,
  buildAdoptLockdownsMessage,
  recoverAbandonedLockdowns,
  stopEmergencyLockdownRecoveries,
} = await import("../../packages/antiRaid/lockdownMirror");
const { LOCKDOWN_MS, RESTORE_RETRY_MS } = await import("../../packages/consts/antiRaid/lockdown");
const {
  emergencyLockdownRecoveries,
  emergencyLockdownRecoveryRuntime,
  persistedLockdownFingerprints,
} = await import("../../packages/cache/main/antiRaid/lockdownMirror");

function lockdown(intentId: number): LockdownRecord {
  return {
    phase: "active",
    intentId,
    originalPermissions: { can_invite_users: true },
    announced: false,
    expiresAt: 10_000 + intentId,
  };
}

describe("主线程紧急恢复遍历真实群状态 LRU", () => {
  const chatIds: readonly number[] = [-7001, -7002, -7003];

  beforeEach(() => {
    chatStates.clear();
    emergencyLockdownRecoveries.clear();
    emergencyLockdownRecoveryRuntime.stopped = false;
    restoreLockdownInvitePermission.mockReset();
    restoreLockdownInvitePermission.mockImplementation(async (): Promise<void> => {});
    deleteMessageWithOutcome.mockReset();
    deleteMessageWithOutcome.mockImplementation(async (): Promise<string> => "deleted");
    saveChatStateInBackground.mockClear();
    loggerError.mockReset();
    for (const [index, chatId] of chatIds.entries()) {
      chatStates.set(chatId, { lockdown: lockdown(100 + index) } as ChatState);
    }
  });

  afterEach(() => {
    stopEmergencyLockdownRecoveries();
  });

  test("三群恢复挂起期间连续两次调用不重复发起，完成后各落盘一次并排空", async () => {
    const pending: (() => void)[] = [];
    restoreLockdownInvitePermission.mockImplementation(async (): Promise<void> => {
      await new Promise<void>((resolve: () => void): void => { pending.push(resolve); });
    });

    recoverAbandonedLockdowns();
    // 第二次调用发生在各条恢复都还挂着的时候：每群已在册且指纹未变，直接返回。
    recoverAbandonedLockdowns();

    expect(restoreLockdownInvitePermission).toHaveBeenCalledTimes(chatIds.length);
    expect(emergencyLockdownRecoveries.size).toBe(chatIds.length);
    expect(chatStates.size).toBe(chatIds.length);

    for (const resolve of pending) resolve();
    await waitUntil((): boolean =>
      emergencyLockdownRecoveries.size === 0 &&
      saveChatStateInBackground.mock.calls.length >= chatIds.length);

    for (const chatId of chatIds) {
      expect(chatStates.get(chatId)?.lockdown).toBeUndefined();
    }
    expect(saveChatStateInBackground).toHaveBeenCalledTimes(chatIds.length);
    expect(emergencyLockdownRecoveries.size).toBe(0);
  });

  test("恢复任务自身拒绝时仍释放 inFlight，不留下未处理的拒绝", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    restoreLockdownInvitePermission.mockImplementation(async (): Promise<void> => {
      throw new Error("restore failed");
    });
    // 失败分支里记日志本身再抛，恢复任务整体拒绝。
    loggerError.mockImplementation((...args: unknown[]): void => {
      if (String(args[0]).startsWith("Emergency anti-raid permission restore failed")) throw new Error("logger failed");
    });
    try {
      recoverAbandonedLockdowns();
      const recoveries = chatIds.map((chatId: number) => emergencyLockdownRecoveries.get(chatId)!);
      await waitUntil((): boolean => recoveries.every((recovery): boolean => recovery.inFlight === null));
      await Bun.sleep(0);
      expect(unhandled).toEqual([]);
      expect(loggerError).toHaveBeenCalledTimes(chatIds.length + 1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      loggerError.mockImplementation((): void => {});
    }
  });

  test("重试到点时意图已换代：不再还原权限，直接收尾并保留新一轮记录", async () => {
    jest.useFakeTimers();
    try {
      restoreLockdownInvitePermission.mockImplementation(async (): Promise<void> => {
        throw new Error("restore failed");
      });
      const chatId: number = chatIds[0]!;
      for (const otherChatId of chatIds.slice(1)) chatStates.delete(otherChatId);

      recoverAbandonedLockdowns();
      const recovery: EmergencyLockdownRecovery = emergencyLockdownRecoveries.get(chatId)!;
      await recovery.inFlight;
      expect(recovery.retryTimer).not.toBeNull();

      const newer: LockdownRecord = lockdown(999);
      chatStates.get(chatId)!.lockdown = newer;
      jest.advanceTimersByTime(RESTORE_RETRY_MS);

      expect(emergencyLockdownRecoveries.has(chatId)).toBeFalse();
      expect(recovery.retryTimer).toBeNull();
      expect(restoreLockdownInvitePermission).toHaveBeenCalledTimes(1);
      expect(chatStates.get(chatId)?.lockdown).toBe(newer);
      expect(saveChatStateInBackground).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test("恢复链同步读取当前条目时，遍历每群恰好一次，接管日志不重复列群", () => {
    const visited: number[] = [];
    restoreLockdownInvitePermission.mockImplementation(async (input: unknown): Promise<void> => {
      visited.push((input as { chatId: number }).chatId);
      await new Promise<void>((): void => {});
    });

    recoverAbandonedLockdowns();

    expect(visited).toEqual([...chatIds]);
    expect(chatStates.size).toBe(chatIds.length);
    const takeover: unknown[] | undefined = loggerError.mock.calls.find((call: unknown[]): boolean =>
      String(call[0]).startsWith("Anti-raid Worker gave up self-healing"));
    expect(takeover).toEqual([
      "Anti-raid Worker gave up self-healing; main-thread emergency permission recovery started.",
      { chatIds: [...chatIds] },
    ]);
  });
});

describe("主线程紧急恢复收尾时清理本轮封锁公告", () => {
  const announcedChatId: number = -7101;
  const silentChatId: number = -7102;

  function announcedLockdown(intentId: number, announcementMessageId: number): LockdownRecord {
    return { ...lockdown(intentId), announced: true, announcementMessageId };
  }

  beforeEach(() => {
    chatStates.clear();
    emergencyLockdownRecoveries.clear();
    emergencyLockdownRecoveryRuntime.stopped = false;
    restoreLockdownInvitePermission.mockReset();
    restoreLockdownInvitePermission.mockImplementation(async (): Promise<void> => {});
    deleteMessageWithOutcome.mockReset();
    deleteMessageWithOutcome.mockImplementation(async (): Promise<string> => "deleted");
    saveChatStateInBackground.mockClear();
    loggerError.mockReset();
  });

  afterEach(() => {
    stopEmergencyLockdownRecoveries();
  });

  test("权限还原后先按公告 ID 定向删除，再清记录；没有公告 ID 的群不发删除", async () => {
    const recordPresentAtDelete: boolean[] = [];
    deleteMessageWithOutcome.mockImplementation(async (...args: unknown[]): Promise<string> => {
      recordPresentAtDelete.push(chatStates.get(args[0] as number)?.lockdown !== undefined);
      return "deleted";
    });
    chatStates.set(announcedChatId, { lockdown: announcedLockdown(201, 321) } as ChatState);
    chatStates.set(silentChatId, { lockdown: lockdown(202) } as ChatState);

    recoverAbandonedLockdowns();
    await waitUntil((): boolean =>
      emergencyLockdownRecoveries.size === 0 &&
      saveChatStateInBackground.mock.calls.length >= 2);

    // 公告 ID 只存在于这条记录里：清掉之后就再没有任何 owner 能删那条公告。
    expect(deleteMessageWithOutcome.mock.calls).toEqual([
      [announcedChatId, 321, { kind: "lockdown-iteration-test-api" }],
    ]);
    expect(recordPresentAtDelete).toEqual([true]);
    expect(chatStates.get(announcedChatId)?.lockdown).toBeUndefined();
    expect(chatStates.get(silentChatId)?.lockdown).toBeUndefined();
  });

  test("公告删除失败、悬挂或抛错都不阻塞恢复收尾", async () => {
    const hungChatId: number = -7103;
    deleteMessageWithOutcome.mockImplementation(async (...args: unknown[]): Promise<string> => {
      const chatId: number = args[0] as number;
      // 停机期间出站已关闭时，统一删除动作把拒绝结算成 failed 并自行记日志。
      if (chatId === announcedChatId) return "failed";
      if (chatId === hungChatId) return await new Promise<string>((): void => {});
      throw new Error("unexpected deletion boundary failure");
    });
    chatStates.set(announcedChatId, { lockdown: announcedLockdown(211, 331) } as ChatState);
    chatStates.set(silentChatId, { lockdown: announcedLockdown(212, 332) } as ChatState);
    chatStates.set(hungChatId, { lockdown: announcedLockdown(213, 333) } as ChatState);

    recoverAbandonedLockdowns();
    await waitUntil((): boolean =>
      emergencyLockdownRecoveries.size === 0 &&
      saveChatStateInBackground.mock.calls.length >= 3 &&
      loggerError.mock.calls.length >= 2);

    for (const chatId of [announcedChatId, silentChatId, hungChatId]) {
      expect(chatStates.get(chatId)?.lockdown).toBeUndefined();
    }
    expect(deleteMessageWithOutcome).toHaveBeenCalledTimes(3);
    expect(saveChatStateInBackground).toHaveBeenCalledTimes(3);
    expect(loggerError.mock.calls).toContainEqual([
      "Error deleting the anti-raid lockdown announcement after emergency restore:",
      { chatId: silentChatId },
      expect.any(Error),
    ]);
  });

  test("恢复期间意图已换代或恢复已停止时，不删新一轮或留给下一进程的公告", async () => {
    const pending: (() => void)[] = [];
    restoreLockdownInvitePermission.mockImplementation(async (): Promise<void> => {
      await new Promise<void>((resolve: () => void): void => { pending.push(resolve); });
    });
    chatStates.set(announcedChatId, { lockdown: announcedLockdown(221, 341) } as ChatState);

    recoverAbandonedLockdowns();
    chatStates.get(announcedChatId)!.lockdown = announcedLockdown(999, 342);
    for (const resolve of pending.splice(0)) resolve();
    await waitUntil((): boolean => emergencyLockdownRecoveries.size === 0);

    expect(chatStates.get(announcedChatId)?.lockdown?.announcementMessageId).toBe(342);

    chatStates.set(silentChatId, { lockdown: announcedLockdown(222, 343) } as ChatState);
    chatStates.delete(announcedChatId);
    recoverAbandonedLockdowns();
    await waitUntil((): boolean => pending.length === 1);
    stopEmergencyLockdownRecoveries();
    for (const resolve of pending.splice(0)) resolve();
    await Bun.sleep(0);

    expect(chatStates.get(silentChatId)?.lockdown?.announcementMessageId).toBe(343);
    expect(deleteMessageWithOutcome).not.toHaveBeenCalled();
    expect(saveChatStateInBackground).not.toHaveBeenCalled();
  });

  test("群已不存在（gone）时终止主线程紧急恢复、清指纹并落盘清除 lockdown 记录", async () => {
    jest.useFakeTimers();
    try {
      restoreLockdownInvitePermission.mockImplementation(async (): Promise<void> => {
        throw new Error("chat not found");
      });
      chatStates.set(announcedChatId, { lockdown: announcedLockdown(231, 351) } as ChatState);
      persistedLockdownFingerprints.set(announcedChatId, {
        phase: "active",
        intentId: 231,
        announced: true,
      });

      recoverAbandonedLockdowns();
      const recovery: EmergencyLockdownRecovery = emergencyLockdownRecoveries.get(announcedChatId)!;
      await recovery.inFlight;
      expect(recovery.retryTimer).not.toBeNull();

      abandonEmergencyLockdownRecovery(announcedChatId);

      expect(recovery.retryTimer).toBeNull();
      expect(emergencyLockdownRecoveries.has(announcedChatId)).toBeFalse();
      expect(persistedLockdownFingerprints.has(announcedChatId)).toBeFalse();
      expect(chatStates.get(announcedChatId)?.lockdown).toBeUndefined();
      expect(saveChatStateInBackground).toHaveBeenCalledWith(
        announcedChatId,
        "abandoned emergency anti-raid lockdown"
      );

      jest.advanceTimersByTime(RESTORE_RETRY_MS * 2);
      expect(restoreLockdownInvitePermission).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("墙钟回拨使到期时刻超出一个锁定时长时，adopt 消息 remainingMs 钳位到 LOCKDOWN_MS", () => {
    chatStates.set(announcedChatId, {
      lockdown: {
        ...announcedLockdown(241, 361),
        expiresAt: Date.now() + LOCKDOWN_MS * 3,
      },
    } as ChatState);

    const adopt = buildAdoptLockdownsMessage();
    expect(adopt.lockdowns).toHaveLength(1);
    expect(adopt.lockdowns[0]?.remainingMs).toBe(LOCKDOWN_MS);
  });

  test("stopEmergencyLockdownRecoveries 清除活跃重试定时器且停机后不再触发重试", async () => {
    jest.useFakeTimers();
    try {
      restoreLockdownInvitePermission.mockImplementation(async (): Promise<void> => {
        throw new Error("temporary failure");
      });
      chatStates.set(announcedChatId, { lockdown: announcedLockdown(301, 401) } as ChatState);

      recoverAbandonedLockdowns();
      const recovery: EmergencyLockdownRecovery = emergencyLockdownRecoveries.get(announcedChatId)!;
      await recovery.inFlight;
      expect(recovery.retryTimer).not.toBeNull();

      stopEmergencyLockdownRecoveries();

      expect(recovery.retryTimer).toBeNull();
      expect(emergencyLockdownRecoveries.size).toBe(0);
      // 停机后再次触发接管也不启动新恢复（命中 runEmergencyLockdownRecovery 的 stopped 守卫）。
      recoverAbandonedLockdowns();
      jest.advanceTimersByTime(RESTORE_RETRY_MS * 3);
      expect(restoreLockdownInvitePermission).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("意图换代后重新触发接管会取代旧恢复并清掉旧重试定时器", async () => {
    jest.useFakeTimers();
    try {
      let attempt: number = 0;
      restoreLockdownInvitePermission.mockImplementation(async (): Promise<void> => {
        attempt++;
        if (attempt === 1) throw new Error("first intent restore failed");
      });
      chatStates.set(announcedChatId, { lockdown: announcedLockdown(311, 411) } as ChatState);

      recoverAbandonedLockdowns();
      const oldRecovery: EmergencyLockdownRecovery = emergencyLockdownRecoveries.get(announcedChatId)!;
      await oldRecovery.inFlight;
      expect(oldRecovery.retryTimer).not.toBeNull();

      // 群状态更新为新一代封锁意图后重新接管：必须终止旧恢复（清旧 timer）并启动新恢复。
      chatStates.get(announcedChatId)!.lockdown = announcedLockdown(312, 412);
      recoverAbandonedLockdowns();

      expect(oldRecovery.retryTimer).toBeNull();
      const newRecovery: EmergencyLockdownRecovery | undefined = emergencyLockdownRecoveries.get(announcedChatId);
      if (newRecovery?.inFlight !== null && newRecovery?.inFlight !== undefined) {
        await newRecovery.inFlight;
      }
      expect(emergencyLockdownRecoveries.has(announcedChatId)).toBeFalse();
      expect(chatStates.get(announcedChatId)?.lockdown).toBeUndefined();
      expect(deleteMessageWithOutcome).toHaveBeenCalledWith(announcedChatId, 412, { kind: "lockdown-iteration-test-api" });
      expect(restoreLockdownInvitePermission).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test("权限恢复抛错时若意图已换代或已停机，直接收尾不记重试错误也不排新定时器", async () => {
    // 场景一：在途恢复抛错前，意图已换代。
    const firstReject: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    restoreLockdownInvitePermission.mockImplementationOnce((): Promise<void> => firstReject.promise);
    chatStates.set(announcedChatId, { lockdown: announcedLockdown(321, 421) } as ChatState);

    recoverAbandonedLockdowns();
    const firstRecovery: EmergencyLockdownRecovery = emergencyLockdownRecoveries.get(announcedChatId)!;
    const newer: LockdownRecord = announcedLockdown(322, 422);
    chatStates.get(announcedChatId)!.lockdown = newer;
    firstReject.reject(new Error("stale intent failed"));
    await firstRecovery.inFlight;

    expect(emergencyLockdownRecoveries.has(announcedChatId)).toBeFalse();
    expect(firstRecovery.retryTimer).toBeNull();
    expect(chatStates.get(announcedChatId)?.lockdown).toBe(newer);
    expect(loggerError.mock.calls.some((call: unknown[]): boolean =>
      String(call[0]).startsWith("Emergency anti-raid permission restore failed")
    )).toBeFalse();

    // 场景二：在途恢复抛错前，已调用 stopEmergencyLockdownRecoveries()。
    const secondReject: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    restoreLockdownInvitePermission.mockImplementationOnce((): Promise<void> => secondReject.promise);
    chatStates.set(silentChatId, { lockdown: lockdown(323) } as ChatState);
    chatStates.delete(announcedChatId);

    recoverAbandonedLockdowns();
    const secondRecovery: EmergencyLockdownRecovery = emergencyLockdownRecoveries.get(silentChatId)!;
    stopEmergencyLockdownRecoveries();
    secondReject.reject(new Error("stopped recovery failed"));
    await secondRecovery.inFlight;

    expect(emergencyLockdownRecoveries.size).toBe(0);
    expect(secondRecovery.retryTimer).toBeNull();
    expect(chatStates.get(silentChatId)?.lockdown?.intentId).toBe(323);
    expect(loggerError.mock.calls.some((call: unknown[]): boolean =>
      String(call[0]).startsWith("Emergency anti-raid permission restore failed")
    )).toBeFalse();
  });
});
