import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import type { ChatPermissions } from "grammy/types";
import type { LockdownEntry } from "../../../packages/types/antiRaid/internal";
import type { LockdownMachineEvent, LockdownState } from "../../../packages/types/states/lockdown";
import { ANTI_RAID_PER_MINUTE_LIMIT, RESTORE_RETRY_MS } from "../../../packages/consts/antiRaid/lockdown";
import { loggerStub } from "../../helpers/loggerMock";
import { waitUntil } from "../../helpers/waitUntil";

interface SendMessageMockParams {
  readonly chatId: number;
  readonly text: string;
  readonly onSent?: (messageId: number) => void;
}

const CHAT_ID: number = -1005;
let hold: "announcement" | "prepare" | "commitRead" | "write" | undefined;
let gate: PromiseWithResolvers<void>;
let entered: boolean = false;
let acknowledge: boolean = true;
let inviteAllowed: boolean = true;
let queries: number = 0;
let notices: number = 0;
let restoreAttempts: number = 0;
let failedRestores: number = 0;
let onRestore: (() => Promise<void>) | undefined;
const writes: boolean[] = [];
const sent: number[] = [];
const deleted: number[] = [];
const loggedErrors: unknown[][] = [];
const loggedWarns: unknown[][] = [];
const loggedInfos: unknown[][] = [];

const deleteMessage = mock(async (_chatId: number, messageId: number): Promise<boolean> => {
  deleted.push(messageId);
  return true;
});
const sendMessage = mock(async (_params: SendMessageMockParams): Promise<number | undefined> => {
  const id: number = 100 + ++notices;
  if (hold === "announcement" && notices === 1) { entered = true; await gate.promise; }
  sent.push(id);
  return id;
});
const setChatPermissions = mock(async (): Promise<void> => {
  if (hold === "write") { entered = true; await gate.promise; }
  inviteAllowed = false;
  writes.push(false);
});

mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub({
    error(...args: unknown[]): void { loggedErrors.push(args); },
    warn(...args: unknown[]): void { loggedWarns.push(args); },
    info(...args: unknown[]): void { loggedInfos.push(args); },
  }),
}));
mock.module("../../../packages/workers/antiRaid/adminCache", () => ({
  fetchAdminIds: async (): Promise<ReadonlySet<number>> => new Set(),
  freshAdminIds: (): ReadonlySet<number> => new Set(),
}));
mock.module("../../../packages/workers/antiRaid/lockdownPersistence", () => ({
  publishLockdownState: (chatId: number): void => {
    if (!acknowledge) return;
    const state = lockdownEntries.get(chatId)?.state;
    if (state === undefined || (state.kind === "applying" && state.stage === "preparing")) return;
    queueMicrotask((): void => handleLockdownPersisted({ type: "lockdownPersisted", chatId, phase: state.kind, intentId: state.intentId }));
  },
}));
mock.module("../../../packages/infra/telegram/lockdownPermissions", () => ({
  restoreLockdownInvitePermission: async (): Promise<void> => {
    restoreAttempts++;
    if (onRestore !== undefined) {
      await onRestore();
      return;
    }
    if (failedRestores-- > 0) throw new Error("mock restore failure");
    inviteAllowed = true;
    writes.push(true);
  },
}));
mock.module("../../../packages/infra/telegram", () => ({
  deleteMessage,
  sendMessage,
  telegramApi: {
    getChat: async (): Promise<{ permissions: ChatPermissions }> => {
      queries++;
      if ((hold === "prepare" && queries === 1) || (hold === "commitRead" && queries === 2)) {
        entered = true;
        await gate.promise;
      }
      return { permissions: { can_invite_users: inviteAllowed } };
    },
    setChatPermissions,
  },
}));
mock.module("../../../packages/infra/telegram/workerClient", () => ({ sendTemporaryMessageFromMain: async (): Promise<undefined> => undefined }));
mock.module("../../../packages/workers/antiRaid/taskTracker", () => ({
  trackAntiRaidTask: ({ task }: { task: Promise<void> }): Promise<void> => task,
}));
const { lockdownEntries, lockdownApiChains } = await import("../../../packages/cache/workers/antiRaid/lockdown");
const {
  beginLockdownAnnouncement,
  beginRestoreLockdown,
  commitApplyLockdown,
  deleteLockdownAnnouncement,
} = await import("../../../packages/workers/antiRaid/lockdownApi");
const { recordJoin, adoptLockdowns, abandonLockdownChat, deactivateLockdownChat, handleLockdownPersisted, handleLockdownPersistFailed, stopLockdownRuntime } = await import("../../../packages/workers/antiRaid/lockdownRuntime");

function trigger(): void {
  for (let index: number = 0; index <= ANTI_RAID_PER_MINUTE_LIMIT; index++) recordJoin(CHAT_ID, Date.now());
}

async function drain(): Promise<void> {
  for (let round: number = 0; round < 30; round++) {
    await Promise.resolve();
    const pending: Promise<void> | undefined = lockdownApiChains.get(CHAT_ID);
    if (pending === undefined) return;
    await pending;
  }
  throw new Error("Lockdown API chain did not drain");
}

beforeEach((): void => {
  gate = Promise.withResolvers<void>();
  hold = undefined;
  entered = false;
  acknowledge = true;
  inviteAllowed = true;
  queries = notices = restoreAttempts = failedRestores = 0;
  onRestore = undefined;
  writes.length = sent.length = deleted.length = 0;
  loggedErrors.length = loggedWarns.length = loggedInfos.length = 0;
  deleteMessage.mockReset();
  deleteMessage.mockImplementation(async (_chatId: number, messageId: number): Promise<boolean> => {
    deleted.push(messageId);
    return true;
  });
  sendMessage.mockReset();
  sendMessage.mockImplementation(async (): Promise<number | undefined> => {
    const id: number = 100 + ++notices;
    if (hold === "announcement" && notices === 1) { entered = true; await gate.promise; }
    sent.push(id);
    return id;
  });
  setChatPermissions.mockReset();
  setChatPermissions.mockImplementation(async (): Promise<void> => {
    if (hold === "write") { entered = true; await gate.promise; }
    inviteAllowed = false;
    writes.push(false);
  });
  spyOn(globalThis, "postMessage").mockImplementation((): void => {});
});
afterEach((): void => { stopLockdownRuntime(); jest.useRealTimers(); jest.restoreAllMocks(); });

test.each([false, true])("补公告落盘失败时保留在途提交的恢复责任，恢复首次失败=%s", async (retry: boolean): Promise<void> => {
  hold = "write";
  acknowledge = false;
  failedRestores = retry ? 1 : 0;
  adoptLockdowns([{ chatId: CHAT_ID, phase: "applying", intentId: 7, originalPermissions: { can_invite_users: true }, announced: false, persisted: true, remainingMs: 0 }]);
  await waitUntil((): boolean => entered);
  if (retry) jest.useFakeTimers();
  handleLockdownPersistFailed({ type: "lockdownPersistFailed", chatId: CHAT_ID, phase: "applying", intentId: 7 });
  expect(lockdownEntries.get(CHAT_ID)?.state.kind).toBe("restoring");
  handleLockdownPersistFailed({ type: "lockdownPersistFailed", chatId: CHAT_ID, phase: "applying", intentId: 7 });
  gate.resolve();
  await drain();
  if (retry) {
    expect(lockdownEntries.get(CHAT_ID)?.retryTimer).toBeDefined();
    jest.advanceTimersByTime(RESTORE_RETRY_MS);
    await drain();
  }
  expect(writes).toEqual([false, true]);
  expect(restoreAttempts).toBe(retry ? 2 : 1);
  expect(lockdownEntries.has(CHAT_ID)).toBe(false);
});

test("初次落盘失败且未派发提交时不写权限", async (): Promise<void> => {
  acknowledge = false;
  trigger();
  await drain();
  const state = lockdownEntries.get(CHAT_ID)!.state;
  if (state.kind !== "applying" || state.stage !== "prepared") throw new Error("Missing prepared state");
  handleLockdownPersistFailed({ type: "lockdownPersistFailed", chatId: CHAT_ID, phase: "applying", intentId: state.intentId });
  await drain();
  expect(writes).toEqual([]);
  expect(lockdownEntries.has(CHAT_ID)).toBe(false);
});

test.each([false, true])("旧轮公告迟到，新轮仍拥有自己的公告，旧发送失败=%s", async (failed: boolean): Promise<void> => {
  hold = "announcement";
  trigger();
  await waitUntil((): boolean => entered);
  deactivateLockdownChat(CHAT_ID);
  trigger();
  if (failed) gate.reject(new Error("mock old announcement failure"));
  else gate.resolve();
  await drain();
  expect(lockdownEntries.get(CHAT_ID)?.state.announcementMessageId).toBe(102);
  deactivateLockdownChat(CHAT_ID);
  await drain();
  expect(deleted.toSorted()).toEqual(sent.toSorted());
  expect(inviteAllowed).toBe(true);
});

test.each([false, true])("旧轮权限预备查询迟到不推进新轮，失败=%s", async (failed: boolean): Promise<void> => {
  hold = "prepare";
  trigger();
  await waitUntil((): boolean => entered);
  deactivateLockdownChat(CHAT_ID);
  trigger();
  if (failed) gate.reject(new Error("mock old query failure"));
  else gate.resolve();
  await drain();
  expect(queries).toBe(3);
  expect(writes).toEqual([false]);
  expect(lockdownEntries.get(CHAT_ID)?.state.kind).toBe("active");
  deactivateLockdownChat(CHAT_ID);
  await drain();
  expect(deleted.toSorted()).toEqual(sent.toSorted());
});

test("解除发生在提交查询期间时，查询返回不能再收紧权限", async (): Promise<void> => {
  hold = "commitRead";
  trigger();
  await waitUntil((): boolean => entered);
  deactivateLockdownChat(CHAT_ID);
  gate.resolve();
  await drain();
  expect(writes).toEqual([true]);
  expect(lockdownEntries.has(CHAT_ID)).toBe(false);
});

test("公告执行前已解除时不再发送旧公告或读取旧权限", async (): Promise<void> => {
  trigger();
  deactivateLockdownChat(CHAT_ID);
  await drain();
  expect(sent).toEqual([]);
  expect(queries).toBe(0);
});

test("群已不存在时放弃已生效的私密模式：撤掉 timer、只报 unlock，不恢复权限也不删公告", async (): Promise<void> => {
  trigger();
  await drain();
  const entry: LockdownEntry | undefined = lockdownEntries.get(CHAT_ID);
  expect(entry?.state.kind).toBe("active");
  expect(entry?.restoreTimer).toBeDefined();
  // beforeEach 已经把 postMessage 换成替身；清掉激活阶段的调用，只看放弃之后发了什么。
  const posted: Mock<typeof postMessage> = spyOn(globalThis, "postMessage");
  posted.mockClear();

  abandonLockdownChat(CHAT_ID);
  await drain();

  expect(lockdownEntries.has(CHAT_ID)).toBe(false);
  expect(entry?.restoreTimer).toBeUndefined();
  expect(posted.mock.calls).toEqual([[{ type: "unlock", chatId: CHAT_ID }]]);
  expect(writes).toEqual([false]);
  expect(restoreAttempts).toBe(0);
  expect(deleted).toEqual([]);
});

test("提交在途时落盘失败排队恢复，但开跑前群已不存在（chatGone）：放弃排队恢复，不再调用恢复 API 且只上报一次 unlock", async (): Promise<void> => {
  hold = "write";
  acknowledge = false;
  adoptLockdowns([{ chatId: CHAT_ID, phase: "applying", intentId: 7, originalPermissions: { can_invite_users: true }, announced: false, persisted: true, remainingMs: 0 }]);
  await waitUntil((): boolean => entered);
  const posted: Mock<typeof postMessage> = spyOn(globalThis, "postMessage");
  posted.mockClear();

  handleLockdownPersistFailed({ type: "lockdownPersistFailed", chatId: CHAT_ID, phase: "applying", intentId: 7 });
  expect(lockdownEntries.get(CHAT_ID)?.state.kind).toBe("restoring");
  abandonLockdownChat(CHAT_ID);
  expect(lockdownEntries.has(CHAT_ID)).toBe(false);

  gate.resolve();
  await drain();

  expect(queries).toBe(1);
  expect(writes).toEqual([false]);
  expect(restoreAttempts).toBe(0);
  expect(posted.mock.calls).toEqual([[{ type: "unlock", chatId: CHAT_ID }]]);
});

describe("lockdownApi 公告、提交与恢复换代边界", () => {
  function preparedApplyingState(intentId: number = 11): LockdownState {
    return {
      kind: "applying",
      stage: "prepared",
      originalPermissions: { can_invite_users: true },
      intentId,
      commitStarted: false,
      announced: false,
      announcementPending: false,
      announcementMessageId: undefined,
    };
  }

  function restoringState(intentId: number = 31): LockdownState {
    return {
      kind: "restoring",
      originalPermissions: { can_invite_users: true },
      intentId,
      restoreAfterPersist: false,
      restoreReason: "expired",
      announced: false,
      announcementPending: false,
      announcementMessageId: undefined,
    };
  }

  function entryOf(state: LockdownState, restorePermanentFailures: number = 0): LockdownEntry {
    return {
      state,
      restoreTimer: undefined,
      retryTimer: undefined,
      restoreAt: undefined,
      restorePermanentFailures,
    };
  }

  test("beginLockdownAnnouncement 在 onSent 已登记但返回 undefined 时仍回投该 messageId", async () => {
    const dispatched: LockdownMachineEvent[] = [];
    lockdownEntries.set(CHAT_ID, entryOf(preparedApplyingState()));
    sendMessage.mockImplementationOnce(async (params: SendMessageMockParams): Promise<number | undefined> => {
      params.onSent?.(404);
      return undefined;
    });

    beginLockdownAnnouncement(CHAT_ID, 6, (_chatId: number, event: LockdownMachineEvent): void => {
      dispatched.push(event);
    });
    await drain();

    expect(dispatched).toEqual([{ type: "announcementResult", messageId: 404 }]);
    expect(deleted).toEqual([]);
  });

  test("beginLockdownAnnouncement 在 onSent 登记后条目换代且抛 AbortError 时清理孤儿公告且不记错误", async () => {
    const dispatched: LockdownMachineEvent[] = [];
    lockdownEntries.set(CHAT_ID, entryOf(preparedApplyingState(11)));
    sendMessage.mockImplementationOnce(async (params: SendMessageMockParams): Promise<number | undefined> => {
      params.onSent?.(405);
      lockdownEntries.set(CHAT_ID, entryOf(preparedApplyingState(12)));
      throw new DOMException("aborted", "AbortError");
    });

    beginLockdownAnnouncement(CHAT_ID, 6, (_chatId: number, event: LockdownMachineEvent): void => {
      dispatched.push(event);
    });
    await drain();

    expect(dispatched).toEqual([]);
    expect(deleted).toEqual([405]);
    expect(loggedErrors).toEqual([]);
  });

  test("deleteLockdownAnnouncement 删除失败记录错误并放行后续链任务，AbortError 不记错误日志", async () => {
    const deleteError: Error = new Error("deleteMessage failed");
    deleteMessage.mockRejectedValueOnce(deleteError);

    deleteLockdownAnnouncement(CHAT_ID, 501);
    deleteLockdownAnnouncement(CHAT_ID, 502);
    await drain();

    expect(loggedErrors).toEqual([[
      "Error deleting the anti-raid lockdown announcement:",
      { chatId: CHAT_ID },
      deleteError,
    ]]);
    expect(deleted).toEqual([502]);

    loggedErrors.length = 0;
    deleteMessage.mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    deleteLockdownAnnouncement(CHAT_ID, 503);
    await drain();
    expect(loggedErrors).toEqual([]);
  });

  test("commitApplyLockdown 写权限失败时记录错误并回投 applyResult(ok:false) 触发恢复对账", async () => {
    const dispatched: LockdownMachineEvent[] = [];
    lockdownEntries.set(CHAT_ID, entryOf(preparedApplyingState(21)));
    const writeError: Error = new Error("setChatPermissions timed out");
    setChatPermissions.mockRejectedValueOnce(writeError);

    commitApplyLockdown(CHAT_ID, (_chatId: number, event: LockdownMachineEvent): void => {
      dispatched.push(event);
    });
    await drain();

    expect(loggedErrors).toEqual([[
      "Error applying anti-raid lockdown; scheduling a restorative reconciliation:",
      { chatId: CHAT_ID },
      writeError,
    ]]);
    expect(dispatched).toEqual([{
      type: "applyResult",
      intentId: 21,
      ok: false,
      restoreIntentId: expect.any(Number),
    }]);
  });

  test("commitApplyLockdown 写权限因 AbortError 失败时不记错误，但在条目仍匹配时仍回投恢复对账", async () => {
    const dispatched: LockdownMachineEvent[] = [];
    lockdownEntries.set(CHAT_ID, entryOf(preparedApplyingState(22)));
    setChatPermissions.mockRejectedValueOnce(new DOMException("aborted", "AbortError"));

    commitApplyLockdown(CHAT_ID, (_chatId: number, event: LockdownMachineEvent): void => {
      dispatched.push(event);
    });
    await drain();

    expect(loggedErrors).toEqual([]);
    expect(dispatched).toEqual([{
      type: "applyResult",
      intentId: 22,
      ok: false,
      restoreIntentId: expect.any(Number),
    }]);
  });

  test("commitApplyLockdown 写权限抛错期间条目已换代时记录错误但不回投 applyResult", async () => {
    const dispatched: LockdownMachineEvent[] = [];
    lockdownEntries.set(CHAT_ID, entryOf(preparedApplyingState(23)));
    const writeError: Error = new Error("setChatPermissions failed after replace");
    setChatPermissions.mockImplementationOnce(async (): Promise<never> => {
      lockdownEntries.set(CHAT_ID, entryOf(preparedApplyingState(24)));
      throw writeError;
    });

    commitApplyLockdown(CHAT_ID, (_chatId: number, event: LockdownMachineEvent): void => {
      dispatched.push(event);
    });
    await drain();

    expect(loggedErrors).toEqual([[
      "Error applying anti-raid lockdown; scheduling a restorative reconciliation:",
      { chatId: CHAT_ID },
      writeError,
    ]]);
    expect(dispatched).toEqual([]);
  });

  test("beginRestoreLockdown 在 await 期间条目被新一轮替换后，成功、普通/权限失败与 AbortError 均不改新条目计数也不回投", async () => {
    const scenarios: readonly ("ok" | "denied" | "error" | "abort")[] = ["ok", "denied", "error", "abort"];
    for (const outcome of scenarios) {
      const dispatched: LockdownMachineEvent[] = [];
      loggedErrors.length = loggedWarns.length = loggedInfos.length = 0;
      const oldEntry: LockdownEntry = entryOf(restoringState(31), 2);
      const nextEntry: LockdownEntry = entryOf(preparedApplyingState(32), 5);
      lockdownEntries.set(CHAT_ID, oldEntry);
      onRestore = async (): Promise<void> => {
        lockdownEntries.set(CHAT_ID, nextEntry);
        if (outcome === "denied") {
          throw Object.assign(new Error("Forbidden: not enough rights"), {
            telegramErrorCode: 403,
            telegramDescription: "Forbidden: not enough rights",
          });
        }
        if (outcome === "error") throw new Error("network timeout");
        if (outcome === "abort") throw new DOMException("aborted", "AbortError");
      };

      beginRestoreLockdown(
        CHAT_ID,
        { can_invite_users: true },
        (_chatId: number, event: LockdownMachineEvent): void => { dispatched.push(event); }
      );
      await drain();

      expect(dispatched).toEqual([]);
      expect(nextEntry.restorePermanentFailures).toBe(5);
      expect(oldEntry.restorePermanentFailures).toBe(2);
      expect(loggedInfos).toEqual([]);
      expect(loggedErrors).toEqual([]);
      expect(loggedWarns).toEqual([]);
    }
  });

  test("beginRestoreLockdown 同一条目内 intentId 切换后，旧恢复调用返回不回投也不修改失败计数", async () => {
    const dispatched: LockdownMachineEvent[] = [];
    const entry: LockdownEntry = entryOf(restoringState(41), 1);
    lockdownEntries.set(CHAT_ID, entry);
    onRestore = async (): Promise<void> => {
      entry.state = restoringState(42);
    };

    beginRestoreLockdown(
      CHAT_ID,
      { can_invite_users: true },
      (_chatId: number, event: LockdownMachineEvent): void => { dispatched.push(event); }
    );
    await drain();

    expect(dispatched).toEqual([]);
    expect(entry.restorePermanentFailures).toBe(1);
    expect(loggedInfos).toEqual([]);
  });
});
