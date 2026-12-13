/** 黑名单补扫的退避、claim、回执结算与 outbox 交互。 */

import { describe, expect, test } from "bun:test";
import type { RemoveBlockedMembersParams } from "../../packages/types/blocklist";
import { waitUntil } from "../helpers/waitUntil";
import { botPermissions } from "../helpers/botPermissions";
import { settleBackgroundWork } from "../helpers/common";
const {
  blockedUserIds,
  configuredBlockedIds,
  expectLastRemoval,
  getChatMember,
  installBlocklistSweepHooks,
  lastRemovalId,
  loggerError,
  loggerLog,
  postDiskIO,
  readIdentityIdPage,
  remover,
  setBlocklistIdReads,
  settleLast,
  states,
} = await import("../helpers/blocklistSweepHarness");

const {
  forgetChatBlocklistWork,
  hydrateBlocklist,
  registerBlockedMemberRemover,
  trackBlockedRemoval,
} = await import("../../packages/infra/blocklist/outbox");

const {
  sweepRetryDelayMs,
} = await import("../../packages/infra/blocklist/sweepRetryState");

const {
  initBlocklistSweepScheduler,
  quiesceBlocklistSweepScheduler,
  replayPendingBlockedRemovals,
  requestBlocklistResweep,
  settleBlockedRemoval,
  sweepBlockedMembers,
  sweepManagedBlocklistChats,
} = await import("../../packages/infra/blocklist/sweep");

const {
  WorkerUndeliveredError,
} = await import("../../packages/libs/workerDelivery");

const {
  BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES,
  BLOCKLIST_REMOVAL_REPLAY_ALERT_ATTEMPTS,
} = await import("../../packages/consts/antiRaid/blocklist");
const {
  BLOCKLIST_SWEEP_PAGE_SIZE,
} = await import("../../packages/consts/identityStorage");

const {
  blockedMemberRemoverHolder,
  blocklistSweepPages,
  blocklistSweepSchedulerState,
  blocklistSweepState,
  pendingBlockedRemovals,
} = await import("../../packages/cache/main/blocklist");

installBlocklistSweepHooks({
  quiesceBlocklistSweepScheduler,
  registerBlockedMemberRemover,
  settleBlockedRemoval,
  blocklistSweepPages,
  blocklistSweepState,
  pendingBlockedRemovals,
});

describe("黑名单清扫", () => {
  test("补扫截止时间由唯一 timer 主动唤醒，不依赖后续成员事件", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    states.set(-1001, { isInitEnabled: true, botPermissions: botPermissions() });
    initBlocklistSweepScheduler();
    requestBlocklistResweep(-1001, Date.now() + 5);

    await waitUntil((): boolean => remover.mock.calls.length > 0);

    expect(remover).toHaveBeenCalledTimes(1);
    expectLastRemoval({ chatId: -1001, userIds: [7], probeMembership: true });
    quiesceBlocklistSweepScheduler();
  });

  test("停机 quiesce 取消补扫 timer，durable 状态留给下次启动", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    states.set(-1001, { isInitEnabled: true, botPermissions: botPermissions() });
    initBlocklistSweepScheduler();
    requestBlocklistResweep(-1001, Date.now() + 10);

    quiesceBlocklistSweepScheduler();
    await Bun.sleep(20);

    expect(remover).not.toHaveBeenCalled();
    expect(blocklistSweepSchedulerState.timer).toBeNull();
    expect(blocklistSweepState.get(-1001)?.sweptAt).toBeNull();
  });

  test("启动时只批量补扫已 init 且已确证管理员的群，静态频道走同一名单链路", async () => {
    configuredBlockedIds.add(-4004);
    blockedUserIds.set(7, {
      isBlocked: true,
      blockedAt: "2026/07/26 00:00:00",
    });
    states.set(-1001, { isInitEnabled: true, botPermissions: botPermissions() });
    states.set(-1002, { isInitEnabled: false, botPermissions: botPermissions() });
    states.set(-1003, {
      isInitEnabled: true,
      botPermissions: botPermissions({ isAdministrator: false, canManageChat: false }),
    });
    states.set(-1004, { isInitEnabled: true, botPermissions: botPermissions() });

    await sweepManagedBlocklistChats(1_000);

    expect(remover).toHaveBeenCalledTimes(1);
    expect(remover).toHaveBeenCalledWith([
      {
        chatId: -1001,
        userIds: [-4004, 7],
        probeMembership: true,
        removalId: expect.any(Number),
      },
      {
        chatId: -1004,
        userIds: [-4004, 7],
        probeMembership: true,
        removalId: expect.any(Number),
      },
    ]);
    expect(blocklistSweepState.has(-1002)).toBeFalse();
    expect(blocklistSweepState.has(-1003)).toBeFalse();
  });

  test("只取名单快照交给执行 owner，主线程自己不打任何 Telegram API", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    blockedUserIds.set(-4004, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });

    await sweepBlockedMembers(-1001);

    expect(remover).toHaveBeenCalledTimes(1);
    // probeMembership=true：这是名单快照，不确定人在不在群里，由 Worker 逐个探测。
    expect(remover).toHaveBeenCalledWith([{
      chatId: -1001,
      userIds: [-4004, 7],
      probeMembership: true,
      removalId: expect.any(Number),
    }]);
    expect(getChatMember).not.toHaveBeenCalled();
    // 回执之前批次一直挂在镜像里：Worker 崩溃时它是唯一的重放依据。
    expect(pendingBlockedRemovals.size).toBe(1);
  });

  test("补扫严格按固定页投递，上一页回执前不读取或排队下一页", async () => {
    for (let id: number = 1; id <= BLOCKLIST_SWEEP_PAGE_SIZE + 2; id++) {
      blockedUserIds.set(id, {
        isBlocked: true,
        blockedAt: "2026/08/17 00:00:00",
      });
    }

    await sweepBlockedMembers(-1001, 1_000);

    expect(readIdentityIdPage).toHaveBeenCalledTimes(1);
    expect(readIdentityIdPage).toHaveBeenLastCalledWith("blocklist", null);
    expect(remover).toHaveBeenCalledTimes(1);
    const firstPage: readonly RemoveBlockedMembersParams[] = remover.mock.calls[0]![0];
    expect(firstPage[0]!.userIds).toHaveLength(BLOCKLIST_SWEEP_PAGE_SIZE);
    const removalId: number = firstPage[0]!.removalId;
    expect(blocklistSweepPages.size).toBe(1);
    expect(pendingBlockedRemovals.size).toBe(1);

    // 一页只有落地回执后才允许续读，不一次把剩余页全投进 Worker mailbox。
    settleBlockedRemoval({
      type: "blockedMembersRemoved",
      participantInvalidUserIds: [],
      settledUserIds: [],
      chatId: -1001,
      removalId,
      complete: true,
      permissionDenied: false,
      targetIsAdmin: false,
    });
    // 下一页 flush/read 尚未完成时，上一页的重复回执不使 durable 任务提前销账。
    settleBlockedRemoval({
      type: "blockedMembersRemoved",
      participantInvalidUserIds: [],
      settledUserIds: [],
      chatId: -1001,
      removalId,
      complete: true,
      permissionDenied: false,
      targetIsAdmin: false,
    });
    expect(pendingBlockedRemovals.size).toBe(1);
    await settleBackgroundWork();

    expect(readIdentityIdPage).toHaveBeenCalledTimes(2);
    expect(readIdentityIdPage).toHaveBeenLastCalledWith(
      "blocklist",
      BLOCKLIST_SWEEP_PAGE_SIZE
    );
    expect(remover).toHaveBeenCalledTimes(2);
    const finalPage: readonly RemoveBlockedMembersParams[] = remover.mock.calls[1]![0];
    expect(finalPage).toEqual([{
      chatId: -1001,
      probeMembership: true,
      removalId,
      userIds: [BLOCKLIST_SWEEP_PAGE_SIZE + 1, BLOCKLIST_SWEEP_PAGE_SIZE + 2],
    }]);
    // 多页共用一条 durable 任务；中间页回执不提前销账。
    expect(pendingBlockedRemovals.size).toBe(1);

    settleBlockedRemoval({
      type: "blockedMembersRemoved",
      participantInvalidUserIds: [],
      settledUserIds: [],
      chatId: -1001,
      removalId,
      complete: true,
      permissionDenied: false,
      targetIsAdmin: false,
    });
    expect(pendingBlockedRemovals.size).toBe(0);
    expect(blocklistSweepPages.size).toBe(0);
  });

  test("续页读到空页（名单在两页之间被清掉）按整轮完成收尾并销账", async () => {
    for (let id: number = 1; id <= BLOCKLIST_SWEEP_PAGE_SIZE + 1; id++) {
      blockedUserIds.set(id, { isBlocked: true, blockedAt: "2026/08/17 00:00:00" });
    }
    let reads: number = 0;
    setBlocklistIdReads((): Promise<readonly number[]> => {
      reads++;
      return Promise.resolve(reads === 1 ? [...blockedUserIds.keys()] : []);
    });
    await sweepBlockedMembers(-1001, 1_000);
    const removalId: number = lastRemovalId();

    settleBlockedRemoval({
      type: "blockedMembersRemoved",
      participantInvalidUserIds: [],
      settledUserIds: [],
      chatId: -1001,
      removalId,
      complete: true,
      permissionDenied: false,
      targetIsAdmin: false,
    });
    await settleBackgroundWork();

    expect(readIdentityIdPage).toHaveBeenCalledTimes(2);
    expect(remover).toHaveBeenCalledTimes(1);
    expect(pendingBlockedRemovals.has(removalId)).toBeFalse();
    expect(blocklistSweepPages.has(removalId)).toBeFalse();
  });

  test("非末页缺续读游标时记边界失败并推进退避，不再续扫，任务留在 outbox", async () => {
    for (let id: number = 1; id <= BLOCKLIST_SWEEP_PAGE_SIZE + 1; id++) {
      blockedUserIds.set(id, { isBlocked: true, blockedAt: "2026/08/17 00:00:00" });
    }
    await sweepBlockedMembers(-1001, 1_000);
    const removalId: number = lastRemovalId();
    // 读取边界已按页校验游标，这里直接构造「非末页却没有游标」的页状态，覆盖结算侧的防线。
    const page = blocklistSweepPages.get(removalId)!;
    expect(page.done).toBeFalse();
    blocklistSweepPages.set(removalId, { ...page, nextCursor: null });

    settleBlockedRemoval({
      type: "blockedMembersRemoved",
      participantInvalidUserIds: [],
      settledUserIds: [],
      chatId: -1001,
      removalId,
      complete: true,
      permissionDenied: false,
      targetIsAdmin: false,
    });
    await settleBackgroundWork();

    expect(readIdentityIdPage).toHaveBeenCalledTimes(1);
    expect(remover).toHaveBeenCalledTimes(1);
    expect(pendingBlockedRemovals.has(removalId)).toBeTrue();
    expect(blocklistSweepPages.has(removalId)).toBeFalse();
    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(1);
  });

  test("续页读取失败释放 claim 并推进退避，outbox 留给下一轮从头重放", async () => {
    for (let id: number = 1; id <= BLOCKLIST_SWEEP_PAGE_SIZE + 1; id++) {
      blockedUserIds.set(id, {
        isBlocked: true,
        blockedAt: "2026/08/17 00:00:00",
      });
    }
    let reads: number = 0;
    setBlocklistIdReads((): Promise<readonly number[]> => {
      reads++;
      if (reads === 1) return Promise.resolve([...blockedUserIds.keys()]);
      return Promise.reject(new Error("cursor page unavailable"));
    });

    await sweepBlockedMembers(-1001, 1_000);
    const removalId: number = lastRemovalId();
    settleBlockedRemoval({
      type: "blockedMembersRemoved",
      participantInvalidUserIds: [],
      settledUserIds: [],
      chatId: -1001,
      removalId,
      complete: true,
      permissionDenied: false,
      targetIsAdmin: false,
    });
    await settleBackgroundWork();

    expect(pendingBlockedRemovals.has(removalId)).toBeTrue();
    expect(blocklistSweepPages.has(removalId)).toBeFalse();
    expect(blocklistSweepState.get(-1001)?.removalId).toBeNull();
    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(1);
  });

  test("补扫在 outbox 里不冻结名单：条目不随名单长度增长，投递时才现算", async () => {
    // outbox 里冻结的只有任务本身（见 types/blocklist.ts 的 PendingBlockedRemovalParams），各群补扫条目不带名单。
    for (let index: number = 0; index < 50; index++) {
      blockedUserIds.set(index + 1, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    }

    await sweepBlockedMembers(-1001);
    await sweepBlockedMembers(-1002);

    // 镜像/落盘的那一份只有任务本身。
    for (const pending of pendingBlockedRemovals.values()) {
      expect(pending.params.probeMembership).toBeTrue();
      expect("userIds" in pending.params).toBeFalse();
    }
    // 投出去的那一份只带当前有界页。
    const dispatched: readonly RemoveBlockedMembersParams[] = remover.mock.calls.at(-1)![0];
    expect(dispatched[0]!.userIds).toHaveLength(50);
  });

  test("补扫投递前现算：登记之后新增的黑名单条目也一起扫", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001);
    const removalId: number = lastRemovalId();

    // 批次还没落定期间又拉黑了一个人：重放扫的是此刻的名单，不是登记那一刻的快照。
    blockedUserIds.set(8, { isBlocked: true, blockedAt: "2026/07/26 00:00:01" });
    remover.mockClear();
    replayPendingBlockedRemovals();
    await Bun.sleep(0);

    expect(remover.mock.calls[0]![0]).toEqual([{
      chatId: -1001,
      userIds: [7, 8],
      probeMembership: true,
      removalId,
    }]);
  });

  test("落地回执才销镜像：没落定的批次留着等重投", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });

    await sweepBlockedMembers(-1001);
    settleLast(false);
    expect(pendingBlockedRemovals.size).toBe(1);

    settleLast(true);
    expect(pendingBlockedRemovals.size).toBe(0);
  });

  test("Worker 重建后整批重投未销账的处置", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001);
    trackBlockedRemoval({ chatId: -1002, userIds: [8], probeMembership: false });
    remover.mockClear();

    replayPendingBlockedRemovals();
    await Bun.sleep(0);

    // 重复 ban 幂等；重放合并成一次 write-ahead/flush/barrier，不按 outbox 条目重复序列化完整快照。
    expect(remover).toHaveBeenCalledTimes(1);
    expect(remover).toHaveBeenCalledWith([
      expect.objectContaining({ chatId: -1001, userIds: [7] }),
      expect.objectContaining({ chatId: -1002, userIds: [8] }),
    ]);
  });

  test("Worker 没收到、屏障失败或落盘失败都保留 durable outbox 任务", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });

    // 屏障超时/落盘失败：消息已进 Worker 信箱，镜像保留，作为重放依据。
    remover.mockRejectedValueOnce(new Error("Anti-Raid Worker barrier timedOut."));
    await expect(sweepBlockedMembers(-1001, 1_000)).rejects.toThrow("barrier timedOut");
    expect(pendingBlockedRemovals.size).toBe(1);

    pendingBlockedRemovals.clear();
    blocklistSweepState.clear();

    // post() 返回 false 时 update 会重投；outbox 是独立的跨进程恢复边界，不依赖 Telegram 保留旧 update。
    remover.mockRejectedValueOnce(new WorkerUndeliveredError("Anti-Raid Worker is unavailable."));
    await expect(sweepBlockedMembers(-1001, 1_000)).rejects.toThrow("unavailable");
    expect(pendingBlockedRemovals.size).toBe(1);
  });

  test("回归用例：Worker 重建重投的 durable 交接失败时让这些群重新欠一次补扫", async () => {
    // 这次重投是 fire-and-forget 的，rejection 到达时 onRespawn 已返回，够不着 supervisedWorker 的 replayFailure；
    // frozen 批次（`/block` 秒踢）没有计时器与退避，重试钩子只有「下一次 Worker 重建」和「一次确证的权限恢复」。
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001);
    settleLast(true);
    // 补扫已经落定：闩锁打开、sweptAt 有值，此刻这个群不欠补扫。
    expect(blocklistSweepState.get(-1001)?.sweptAt).not.toBeNull();
    trackBlockedRemoval({ chatId: -1001, userIds: [7], probeMembership: false });

    remover.mockRejectedValueOnce(new Error("Anti-Raid Worker barrier timedOut."));
    replayPendingBlockedRemovals();
    await Bun.sleep(0);

    // 丢掉的 frozen 批次由整份黑名单的补扫覆盖（口径同 settleBlockedRemoval 对
    // 未落定回执的处理），outbox 条目本身照旧留着等下一次重投。
    expect(blocklistSweepState.get(-1001)?.sweptAt).toBeNull();
    expect(pendingBlockedRemovals.size).toBe(1);
  });

  test("回归用例：投递失败也要推进退避——执行 owner 持续抛错时不能每轮都按基础间隔重来", async () => {
    // 这批任务没有回执推进计数（claim 已清空），退避由降级路径自己推进。
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    remover.mockRejectedValue(new WorkerUndeliveredError("Anti-Raid Worker is unavailable."));

    await expect(sweepBlockedMembers(-1001, 1_000)).rejects.toThrow("unavailable");
    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(1);
    const firstRetryAt: number = blocklistSweepState.get(-1001)!.nextRetryAt;

    await expect(sweepBlockedMembers(-1001, firstRetryAt)).rejects.toThrow("unavailable");
    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(2);
    // 第二轮的等待比第一轮长：这正是退避在增长的证据。
    expect(blocklistSweepState.get(-1001)!.nextRetryAt - firstRetryAt)
      .toBeGreaterThan(firstRetryAt - 1_000);
  });

  test("回归用例：登记不进 outbox 时同样推进退避", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    // 满仓走就地降级、不抛出去，由降级路径自己推进退避：没有回执会替它做。
    for (let index: number = 0; index < BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES; index++) {
      trackBlockedRemoval({ chatId: -1001, userIds: [index + 1], probeMembership: false });
    }

    await sweepBlockedMembers(-1001, 1_000);

    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(1);
    expect(blocklistSweepState.get(-1001)?.removalId).toBeNull();
  });

  test("投递抛错时不踩掉抢先到达的回执", async () => {
    // Worker 收下后同步派发完、主线程还卡在落盘屏障上时，complete 回执会先到。
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    remover.mockImplementationOnce(async (
      removals: readonly RemoveBlockedMembersParams[]
    ): Promise<ReadonlySet<number>> => {
      settleBlockedRemoval({
        type: "blockedMembersRemoved",
        participantInvalidUserIds: [],
        settledUserIds: [],
        chatId: -1001,
        removalId: removals[0]!.removalId,
        complete: true,
      });
      throw new Error("Anti-Raid persistence failed.");
    });

    await expect(sweepBlockedMembers(-1001, 1_000)).rejects.toThrow("persistence failed");

    // 回执写下的 sweptAt 不被 catch 覆盖。
    expect(blocklistSweepState.get(-1001)?.sweptAt).toEqual(expect.any(Number));
  });

  test("同群重试不沉积副本：新一轮补扫取代旧批次", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001, 1_000);
    settleLast(false);
    expect(pendingBlockedRemovals.size).toBe(1);

    await sweepBlockedMembers(-1001, 1_000 + 300_000);

    // 名单只增不减，新快照是旧批次的超集；旧批次被新快照替换。
    expect(pendingBlockedRemovals.size).toBe(1);
  });

  test("确认没落地达到告警阈值后仍保留 durable 任务", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001, 1_000);
    const removalId: number = lastRemovalId();

    for (let attempt: number = 1; attempt <= BLOCKLIST_REMOVAL_REPLAY_ALERT_ATTEMPTS; attempt++) {
      settleBlockedRemoval({ type: "blockedMembersRemoved", participantInvalidUserIds: [], settledUserIds: [], chatId: -1001, removalId, complete: false });
      expect(pendingBlockedRemovals.size).toBe(1);
    }
    expect(pendingBlockedRemovals.get(removalId)?.attempts)
      .toBe(BLOCKLIST_REMOVAL_REPLAY_ALERT_ATTEMPTS);
    expect(pendingBlockedRemovals.get(removalId)?.lastFailure)
      .toBe("side-effect-incomplete");
  });

  test("outbox 达到硬顶后背压新任务，不静默覆盖旧任务", () => {
    for (let index: number = 0; index < BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES; index++) {
      trackBlockedRemoval({
        chatId: -1001,
        userIds: [index + 1],
        probeMembership: false,
      });
    }

    expect(pendingBlockedRemovals.size).toBe(BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES);
    expect((): void => {
      trackBlockedRemoval({ chatId: -1001, userIds: [99_999], probeMembership: false });
    }).toThrow("capacity");
    expect(pendingBlockedRemovals.size).toBe(BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES);
  });

  test("停管连在途批次一起丢弃：重建后不在已放手的群里继续封人", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001, 1_000);
    expect(pendingBlockedRemovals.size).toBe(1);
    remover.mockClear();

    forgetChatBlocklistWork(-1001);
    replayPendingBlockedRemovals();
    await Bun.sleep(0);

    // Worker 侧的处置世代只活在 isolate 里，重建即归零；停管由主线程权威判定。
    expect(pendingBlockedRemovals.size).toBe(0);
    expect(remover).not.toHaveBeenCalled();
    expect(blocklistSweepState.has(-1001)).toBeFalse();
  });

  test("停管后迟到的未完成回执直接丢弃，不重建补扫记录", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001, 1_000);
    const removalId: number = lastRemovalId();
    forgetChatBlocklistWork(-1001);

    for (const permissionDenied of [false, true]) {
      settleBlockedRemoval({
        type: "blockedMembersRemoved",
        chatId: -1001,
        removalId,
        complete: false,
        permissionDenied,
        targetIsAdmin: false,
        participantInvalidUserIds: [],
        settledUserIds: [],
      });
    }

    expect(blocklistSweepState.has(-1001)).toBeFalse();
    expect(pendingBlockedRemovals.size).toBe(0);
    expect(loggerError).not.toHaveBeenCalled();
  });

  test("停机关闸后 drain 取消的未完成回执只记 log，任务仍留在 outbox", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001);
    expect(blocklistSweepSchedulerState.accepting).toBeFalse();

    settleLast(false);

    expect(pendingBlockedRemovals.size).toBe(1);
    expect(loggerError).not.toHaveBeenCalled();
    expect(loggerLog).toHaveBeenCalledWith(
      "Blocklist removal did not fully settle; it will be retried.",
      { removalId: lastRemovalId(), chatId: -1001 }
    );
  });

  test("运行中的未完成回执照常记 error", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    initBlocklistSweepScheduler();
    await sweepBlockedMembers(-1001);

    settleLast(false);

    expect(pendingBlockedRemovals.size).toBe(1);
    expect(loggerError).toHaveBeenCalledWith(
      "Blocklist removal did not fully settle; it will be retried.",
      { removalId: lastRemovalId(), chatId: -1001 }
    );
    quiesceBlocklistSweepScheduler();
  });

  test("名单为空时连消息都不投", async () => {
    await sweepBlockedMembers(-1001);
    expect(remover).not.toHaveBeenCalled();
  });

  test("没有注册 owner 时是显式 no-op，不抛错", async () => {
    blockedMemberRemoverHolder.current = (): Promise<ReadonlySet<number>> =>
      Promise.resolve(new Set<number>());
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });

    await sweepBlockedMembers(-1001);

    expect(remover).not.toHaveBeenCalled();
    // 一条都没投出去：claim 作废。
    expect(blocklistSweepState.get(-1001)?.removalId).toBeNull();
  });

  test("正常 resolve 但零投递按失败结算：作废 claim 并推进退避", async () => {
    // durable 对账在并发 /block disable 反复裁剪同一批时会扣下整批 removeBlockedMembers，
    // 投递路径拿着空数组早退并正常 resolve：没抛错，也没有消息在途。
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    remover.mockImplementationOnce(async (): Promise<ReadonlySet<number>> => new Set<number>());

    await sweepBlockedMembers(-1001, 1_000);

    expect(remover).toHaveBeenCalledTimes(1);
    // claim 作废、退避推进。
    expect(blocklistSweepState.get(-1001)?.removalId).toBeNull();
    expect(blocklistSweepState.get(-1001)?.sweptAt).toBeNull();
    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(1);
    expect(blocklistSweepPages.size).toBe(0);
    // durable 任务留在 outbox 里，等下一轮补扫或 Worker 重建重放。
    expect(pendingBlockedRemovals.size).toBe(1);
    expect(pendingBlockedRemovals.values().next().value?.lastFailure).toBe("delivery-boundary");

    // 退避到点后可以重新认领。
    remover.mockClear();
    await sweepBlockedMembers(-1001, 1_000 + sweepRetryDelayMs(0));
    expect(remover).toHaveBeenCalledTimes(1);
  });

  test("多群补扫混合批次仅部分投出时：已投出群保持在途，未投出群释放页槽与 claim 并推进退避", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    states.set(-1001, { isInitEnabled: true, botPermissions: botPermissions() });
    states.set(-1004, { isInitEnabled: true, botPermissions: botPermissions() });
    let deliveredRemovalId: number = -1;
    let withheldRemovalId: number = -1;
    remover.mockImplementationOnce(async (
      removals: readonly RemoveBlockedMembersParams[]
    ): Promise<ReadonlySet<number>> => {
      deliveredRemovalId = removals.find((item: RemoveBlockedMembersParams): boolean => item.chatId === -1001)!.removalId;
      withheldRemovalId = removals.find((item: RemoveBlockedMembersParams): boolean => item.chatId === -1004)!.removalId;
      return new Set<number>([deliveredRemovalId]);
    });

    await sweepManagedBlocklistChats(1_000);

    expect(blocklistSweepState.get(-1001)?.removalId).toBe(deliveredRemovalId);
    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(0);
    expect(blocklistSweepPages.has(deliveredRemovalId)).toBeTrue();

    expect(blocklistSweepState.get(-1004)?.removalId).toBeNull();
    expect(blocklistSweepState.get(-1004)?.failedSweeps).toBe(1);
    expect(blocklistSweepState.get(-1004)?.nextRetryAt).toBe(1_000 + sweepRetryDelayMs(0));
    expect(blocklistSweepPages.has(withheldRemovalId)).toBeFalse();
    expect(pendingBlockedRemovals.get(withheldRemovalId)?.lastFailure).toBe("delivery-boundary");
    expect(loggerError).toHaveBeenCalledWith(
      "Blocklist sweep delivery withheld batches; undelivered batches stay in durable outbox and sweeps were rescheduled.",
      { chatCount: 2, undeliveredChatCount: 1 }
    );
  });

  test("补扫投递期间群停管导致未投出时，不复活停管群也不误记扣留日志", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    remover.mockImplementationOnce(async (): Promise<ReadonlySet<number>> => {
      forgetChatBlocklistWork(-1001);
      return new Set<number>();
    });

    await sweepBlockedMembers(-1001, 1_000);

    expect(blocklistSweepState.has(-1001)).toBeFalse();
    expect(blocklistSweepPages.size).toBe(0);
    expect(pendingBlockedRemovals.size).toBe(0);
    expect(loggerError).not.toHaveBeenCalled();
  });

  test("Worker 重建重放整批被扣留（正常 resolve 返回空集合）：释放补扫页槽与 claim 并推进退避", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001, 1_000);
    const sweepRemovalId: number = lastRemovalId();
    remover.mockClear();
    loggerError.mockClear();
    remover.mockImplementationOnce(async (): Promise<ReadonlySet<number>> => new Set<number>());

    const before: number = Date.now();
    replayPendingBlockedRemovals(false);
    await settleBackgroundWork();
    const after: number = Date.now();

    expect(remover).toHaveBeenCalledTimes(1);
    expect(blocklistSweepPages.has(sweepRemovalId)).toBeFalse();
    expect(blocklistSweepState.get(-1001)?.removalId).toBeNull();
    expect(blocklistSweepState.get(-1001)?.sweptAt).toBeNull();
    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(1);
    const retryAt: number = blocklistSweepState.get(-1001)!.nextRetryAt;
    expect(retryAt).toBeGreaterThanOrEqual(before + sweepRetryDelayMs(0));
    expect(retryAt).toBeLessThanOrEqual(after + sweepRetryDelayMs(0));
    expect(pendingBlockedRemovals.get(sweepRemovalId)?.lastFailure).toBe("delivery-boundary");
    expect(loggerError).toHaveBeenCalledWith(
      "Blocklist replay withheld sweep batches; undelivered sweeps stay in durable outbox and were rescheduled.",
      { batchCount: 1, undeliveredSweepCount: 1 }
    );

    // 退避到点后可以重新认领，不再被旧补扫槽位卡死。
    remover.mockClear();
    await sweepBlockedMembers(-1001, retryAt);
    expect(remover).toHaveBeenCalledTimes(1);
  });

  test("Worker 重建重放混合批次：指名批次投出但同批补扫未投出时，仍释放补扫占位并推进退避", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001, 1_000);
    const sweepRemovalId: number = lastRemovalId();
    const frozen = trackBlockedRemoval({ chatId: -1002, userIds: [7], probeMembership: false });
    remover.mockClear();
    loggerError.mockClear();
    remover.mockImplementationOnce(async (): Promise<ReadonlySet<number>> =>
      new Set<number>([frozen.removalId]));

    const before: number = Date.now();
    replayPendingBlockedRemovals(false);
    await settleBackgroundWork();
    const after: number = Date.now();

    expect(remover).toHaveBeenCalledTimes(1);
    expect(blocklistSweepPages.has(sweepRemovalId)).toBeFalse();
    expect(blocklistSweepState.get(-1001)?.removalId).toBeNull();
    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(1);
    const retryAt: number = blocklistSweepState.get(-1001)!.nextRetryAt;
    expect(retryAt).toBeGreaterThanOrEqual(before + sweepRetryDelayMs(0));
    expect(retryAt).toBeLessThanOrEqual(after + sweepRetryDelayMs(0));
    expect(pendingBlockedRemovals.get(sweepRemovalId)?.lastFailure).toBe("delivery-boundary");
    expect(blocklistSweepState.has(-1002)).toBeFalse();
    expect(loggerError).toHaveBeenCalledWith(
      "Blocklist replay withheld sweep batches; undelivered sweeps stay in durable outbox and were rescheduled.",
      { batchCount: 2, undeliveredSweepCount: 1 }
    );
  });

  test("Worker 重建重放期间群停管导致补扫未投出时，不复活已停管群也不误记失败日志", async () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    await sweepBlockedMembers(-1001, 1_000);
    remover.mockClear();
    loggerError.mockClear();
    remover.mockImplementationOnce(async (): Promise<ReadonlySet<number>> => {
      forgetChatBlocklistWork(-1001);
      return new Set<number>();
    });

    replayPendingBlockedRemovals(false);
    await settleBackgroundWork();

    expect(blocklistSweepState.has(-1001)).toBeFalse();
    expect(blocklistSweepPages.size).toBe(0);
    expect(pendingBlockedRemovals.size).toBe(0);
    expect(loggerError).not.toHaveBeenCalled();
  });

  test("水合恢复的过去 nextRetryAt 在重放时按 failedSweeps 推进退避，首次重投失败不触发 0ms 紧重试", async () => {
    states.set(-1001, { isInitEnabled: true, botPermissions: botPermissions() });
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });
    hydrateBlocklist(new Map([[21, {
      params: { chatId: -1001, probeMembership: true, removalId: 21 },
      createdAt: 1_000,
      attempts: 2,
      lastFailure: null,
    }]]));
    expect(blocklistSweepState.get(-1001)).toEqual({
      removalId: 21,
      sweptAt: null,
      nextRetryAt: 1_000,
      resweepRequested: false,
      failedSweeps: 2,
      permissionBlocked: false,
    });

    const before: number = Date.now();
    replayPendingBlockedRemovals(false);
    await settleBackgroundWork();
    const after: number = Date.now();

    const expectedDelay: number = sweepRetryDelayMs(2);
    const replayedRetryAt: number = blocklistSweepState.get(-1001)!.nextRetryAt;
    expect(replayedRetryAt).toBeGreaterThanOrEqual(before + expectedDelay);
    expect(replayedRetryAt).toBeLessThanOrEqual(after + expectedDelay);
    expect(remover).toHaveBeenCalledTimes(1);

    settleBlockedRemoval({
      type: "blockedMembersRemoved",
      chatId: -1001,
      removalId: 21,
      complete: false,
      permissionDenied: false,
      targetIsAdmin: false,
      participantInvalidUserIds: [],
      settledUserIds: [],
    });

    expect(blocklistSweepState.get(-1001)?.removalId).toBeNull();
    expect(blocklistSweepState.get(-1001)?.failedSweeps).toBe(3);
    expect(blocklistSweepState.get(-1001)?.nextRetryAt).toBe(replayedRetryAt);

    // 退避截止前立即再次尝试补扫不会触发 0ms 紧重试。
    remover.mockClear();
    await sweepBlockedMembers(-1001, after);
    expect(remover).not.toHaveBeenCalled();

    // 到达退避截止后才重新发起补扫。
    await sweepBlockedMembers(-1001, replayedRetryAt);
    expect(remover).toHaveBeenCalledTimes(1);
  });

  test("结算销账时若 queueBlocklistRemovalWrite 无法投递至 Disk I/O，记录错误日志但仍完成本地状态更新", () => {
    blockedUserIds.set(7, { isBlocked: true, blockedAt: "2026/07/26 00:00:00" });

    // 1. 缺权限拒收的指名批次（probeMembership: false）在销账入队返回 false 时记录错误并置位权限闩锁。
    const forbiddenBatch = trackBlockedRemoval({ chatId: -1001, userIds: [7], probeMembership: false });
    loggerError.mockClear();
    postDiskIO.mockImplementation((): boolean => false);
    settleBlockedRemoval({
      type: "blockedMembersRemoved",
      chatId: -1001,
      removalId: forbiddenBatch.removalId,
      complete: false,
      permissionDenied: true,
      participantInvalidUserIds: [],
      settledUserIds: [],
    });
    expect(pendingBlockedRemovals.has(forbiddenBatch.removalId)).toBeFalse();
    expect(blocklistSweepState.get(-1001)?.permissionBlocked).toBeTrue();
    expect(loggerError).toHaveBeenCalledWith(
      "Failed to queue permission-blocked blocklist removal cleanup.",
      { removalId: forbiddenBatch.removalId, chatId: -1001 }
    );

    // 2. 已完成批次（complete: true）在销账入队返回 false 时记录错误日志并从本地待踢表移除。
    postDiskIO.mockImplementation((): boolean => true);
    const completedBatch = trackBlockedRemoval({ chatId: -1002, userIds: [7], probeMembership: false });
    loggerError.mockClear();
    postDiskIO.mockImplementation((): boolean => false);
    settleBlockedRemoval({
      type: "blockedMembersRemoved",
      chatId: -1002,
      removalId: completedBatch.removalId,
      complete: true,
      participantInvalidUserIds: [],
      settledUserIds: [7],
    });
    expect(pendingBlockedRemovals.has(completedBatch.removalId)).toBeFalse();
    expect(loggerError).toHaveBeenCalledWith(
      "Failed to queue completed blocklist removal cleanup.",
      { removalId: completedBatch.removalId, chatId: -1002 }
    );
  });
});
