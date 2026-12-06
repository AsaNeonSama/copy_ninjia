import { beforeEach, describe, expect, mock, test } from "bun:test";
import { verificationKey } from "../../packages/libs/verificationKey";
import { loggerStub } from "../helpers/loggerMock";
import type { AntiRaidWorkerMessage } from "../../packages/types/antiRaid";
import type { RemoveBlockedMembersParams } from "../../packages/types/blocklist";

const blockedIds = new Set<number>();
const errorLogs: unknown[][] = [];
const requestBlocklistResweep = mock((_chatId: number, _nextRetryAt?: number): void => {});
const deleteMessageWithOutcome = mock(async (..._args: unknown[]): Promise<string> => "deleted");
let removalCounter: number = 0;
let trackFails: boolean = false;
let canDeleteMessages: boolean | undefined = true;

mock.module("../../packages/infra/logger", () => ({
  logger: loggerStub({ error(...args: unknown[]): void { errorLogs.push(args); } }),
}));
mock.module("../../packages/infra/blocklist/membership", () => ({
  isUserBlocked: (userId: number): boolean => blockedIds.has(userId),
}));
let registeredRemover: ((removals: readonly RemoveBlockedMembersParams[]) => Promise<ReadonlySet<number>>) | undefined;
mock.module("../../packages/infra/blocklist/outbox", () => ({
  registerBlockedMemberRemover: (
    remover: (removals: readonly RemoveBlockedMembersParams[]) => Promise<ReadonlySet<number>>
  ): void => { registeredRemover = remover; },
  trackBlockedRemoval: (
    params: Omit<RemoveBlockedMembersParams, "removalId">
  ): RemoveBlockedMembersParams => {
    if (trackFails) throw new Error("Blocklist removal outbox reached its 10000-entry capacity.");
    return { ...params, removalId: ++removalCounter };
  },
}));
mock.module("../../packages/infra/blocklist/sweep", () => ({ requestBlocklistResweep }));
mock.module("../../packages/infra/botAdmin", () => ({
  botCanDeleteMessagesIn: (): boolean | undefined => canDeleteMessages,
}));
const realMessageLifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");
mock.module("../../packages/infra/telegram/actions/messageLifecycle", () => ({
  ...realMessageLifecycle,
  deleteMessageWithOutcome,
}));

const {
  claimBlockedJoiner,
  deleteBlockedSenderChatMessage,
  registerBlocklistRemoval,
} = await import("../../packages/antiRaid/blocklistGuard");
const { BLOCKLIST_JOIN_DEDUP_MAX_ENTRIES } = await import("../../packages/consts/antiRaid/blocklist");
const { JOIN_WINDOW_MS } = await import("../../packages/consts/antiRaid/lockdown");
const { recentBlockedJoinCounts } = await import("../../packages/cache/main/antiRaid/blocklistGuard");

beforeEach(() => {
  blockedIds.clear();
  errorLogs.length = 0;
  recentBlockedJoinCounts.clear();
  requestBlocklistResweep.mockClear();
  deleteMessageWithOutcome.mockReset();
  deleteMessageWithOutcome.mockImplementation(async (): Promise<string> => "deleted");
  removalCounter = 0;
  trackFails = false;
  canDeleteMessages = true;
});

describe("已拉黑频道身份的漏网消息", () => {
  function senderChatMessage(senderChatId: number = -4004): never {
    return {
      message_id: 77,
      chat: { id: -1001, type: "supergroup" },
      sender_chat: { id: senderChatId, type: "channel", title: "Blocked Channel" },
    } as never;
  }

  test("命中永久黑名单后直接删除并接管消息", async () => {
    blockedIds.add(-4004);

    expect(await deleteBlockedSenderChatMessage(senderChatMessage())).toBeTrue();

    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 77);
  });

  test("明确缺删除权限时不发送注定失败的请求，但仍阻止后续业务处理", async () => {
    blockedIds.add(-4004);
    canDeleteMessages = false;

    expect(await deleteBlockedSenderChatMessage(senderChatMessage())).toBeTrue();

    expect(deleteMessageWithOutcome).not.toHaveBeenCalled();
    expect(errorLogs).toContainEqual([
      expect.stringContaining("can_delete_messages"),
      { chatId: -1001, messageId: 77 },
    ]);
  });

  test("权限未知时让 Telegram 裁决；删除失败也不把黑名单消息放回业务流水线", async () => {
    blockedIds.add(-4004);
    canDeleteMessages = undefined;
    deleteMessageWithOutcome.mockResolvedValueOnce("failed");

    expect(await deleteBlockedSenderChatMessage(senderChatMessage())).toBeTrue();
    expect(deleteMessageWithOutcome).toHaveBeenCalledWith(-1001, 77);
    expect(errorLogs).toContainEqual([
      "Blocked sender chat message could not be deleted.",
      expect.objectContaining({ chatId: -1001, messageId: 77, outcome: "failed" }),
    ]);
  });

  test("非黑名单频道与当前群匿名管理员皮套原样放行", async () => {
    expect(await deleteBlockedSenderChatMessage(senderChatMessage())).toBeFalse();

    blockedIds.add(-1001);
    expect(await deleteBlockedSenderChatMessage(senderChatMessage(-1001))).toBeFalse();
    expect(deleteMessageWithOutcome).not.toHaveBeenCalled();
  });
});

function joinMessage(chatId: number, userId: number): AntiRaidWorkerMessage {
  return {
    type: "join",
    chatId,
    member: { id: userId, first_name: "Joiner" },
  };
}

describe("黑名单入群秒踢的投递侧", () => {
  test("名单里的人就地登记一批处置，同一次物理入群只补记一次入群计数", () => {
    blockedIds.add(42);
    const messages: AntiRaidWorkerMessage[] = [];
    const replacedJoins = new Map<number, AntiRaidWorkerMessage>();
    const replacedJoin = joinMessage(-1001, 42);

    expect(claimBlockedJoiner({ chatId: -1001, userId: 42, messages, replacedJoin, replacedJoins,
      joinGuardEnabled: true, now: 1_000 })).toBeTrue();
    expect(claimBlockedJoiner({ chatId: -1001, userId: 42, messages, replacedJoin, replacedJoins,
      joinGuardEnabled: true, now: 1_050 })).toBeTrue();

    expect(messages).toHaveLength(2);
    // 两条投递路径（chat_member 与 new_chat_members）会为同一次入群各来一次；只有一条带 joinedAt，入群只记一次。
    expect(messages.map((message) => (message as RemoveBlockedMembersParams).joinedAt)).toEqual([1_000, undefined]);
    // 每批处置都登记下它取代掉的那条 join：批次被并发 /block disable 取消时，
    // durable 对账要靠它把验证窗口补回来（见 blocklistDelivery.ts）。
    expect([...replacedJoins.keys()]).toEqual([1, 2]);
    expect(replacedJoins.get(1)).toBe(replacedJoin);
  });

  test("不在名单里的人原样放行给普通入群守卫", () => {
    const messages: AntiRaidWorkerMessage[] = [];
    const replacedJoins = new Map<number, AntiRaidWorkerMessage>();
    expect(claimBlockedJoiner({
      chatId: -1001,
      userId: 42,
      messages,
      replacedJoin: joinMessage(-1001, 42),
      replacedJoins,
      joinGuardEnabled: true,
    })).toBeFalse();
    expect(messages).toHaveLength(0);
    expect(replacedJoins.size).toBe(0);
  });

  test("登记失败不上抛：那会在更新中间件里换来一个重启循环", () => {
    // 登记失败不上抛。
    blockedIds.add(42);
    trackFails = true;
    const messages: AntiRaidWorkerMessage[] = [];

    const replacedJoins = new Map<number, AntiRaidWorkerMessage>();
    expect(() => claimBlockedJoiner({
      chatId: -1001,
      userId: 42,
      messages,
      replacedJoin: joinMessage(-1001, 42),
      replacedJoins,
      joinGuardEnabled: true,
    })).not.toThrow();
    expect(messages).toHaveLength(0);
    // 登记失败时也不留兜底 join，且不重新开验证窗口。
    expect(replacedJoins.size).toBe(0);
    expect(errorLogs).toContainEqual([
      "Failed to queue removal of blocklisted user:",
      { chatId: -1001, userId: 42 },
      expect.any(Error),
    ]);
    // 转由补扫接手：outbox 腾出空间后由下一次管理员身份观测触发。
    expect(requestBlocklistResweep).toHaveBeenCalledWith(-1001);
  });

  test("登记失败时不消耗入群计数认领：另一路投递还能替这次入群补记", () => {
    // 登记失败不消耗入群计数去重项，留给同一次入群的另一路投递补记。
    blockedIds.add(42);
    trackFails = true;
    const messages: AntiRaidWorkerMessage[] = [];
    const replacedJoins = new Map<number, AntiRaidWorkerMessage>();
    const replacedJoin = joinMessage(-1001, 42);

    expect(claimBlockedJoiner({ chatId: -1001, userId: 42, messages, replacedJoin, replacedJoins,
      joinGuardEnabled: true, now: 1_000 })).toBeTrue();
    expect(messages).toHaveLength(0);
    expect(recentBlockedJoinCounts.size).toBe(0);

    // outbox 腾出位置后，同一次入群的第二路投递照常把计数补上。
    trackFails = false;
    expect(claimBlockedJoiner({ chatId: -1001, userId: 42, messages, replacedJoin, replacedJoins,
      joinGuardEnabled: true, now: 1_050 })).toBeTrue();
    expect(messages.map((message) => (message as RemoveBlockedMembersParams).joinedAt)).toEqual([1_050]);
  });
});

describe("入群计数去重表的上界与处置注册", () => {
  test("先从最早项按闭区间窗口清掉过期项，遇到第一个仍在窗口内的即停", () => {
    const now: number = 10 * JOIN_WINDOW_MS;
    recentBlockedJoinCounts.set("expired:0", now - JOIN_WINDOW_MS - 2);
    recentBlockedJoinCounts.set("expired:1", now - JOIN_WINDOW_MS - 1);
    recentBlockedJoinCounts.set("live:boundary", now - JOIN_WINDOW_MS);
    recentBlockedJoinCounts.set("live:0", now - 1);
    // 插入序即时间序；排在未过期项之后的条目不再检查。
    recentBlockedJoinCounts.set("after-live", now - JOIN_WINDOW_MS - 1);
    blockedIds.add(42);
    const messages: AntiRaidWorkerMessage[] = [];

    expect(claimBlockedJoiner({ chatId: -1001, userId: 42, messages, replacedJoins: new Map(),
      joinGuardEnabled: true, now })).toBeTrue();

    expect([...recentBlockedJoinCounts.keys()]).toEqual([
      "live:boundary",
      "live:0",
      "after-live",
      verificationKey(-1001, 42),
    ]);
    expect((messages[0] as RemoveBlockedMembersParams).joinedAt).toBe(now);
  });

  test("墙钟回拨时早于记录时刻的去重项按窗口已结束淘汰，重新补记入群计数", () => {
    const recordedAt: number = 10 * JOIN_WINDOW_MS;
    blockedIds.add(42);
    const key: string = verificationKey(-1001, 42);
    recentBlockedJoinCounts.set("future:0", recordedAt);
    recentBlockedJoinCounts.set(key, recordedAt);

    const rolledBackNow: number = recordedAt - 1;
    const messages: AntiRaidWorkerMessage[] = [];
    expect(claimBlockedJoiner({
      chatId: -1001,
      userId: 42,
      messages,
      replacedJoins: new Map(),
      joinGuardEnabled: true,
      now: rolledBackNow,
    })).toBeTrue();

    expect(recentBlockedJoinCounts.has("future:0")).toBeFalse();
    expect(recentBlockedJoinCounts.get(key)).toBe(rolledBackNow);
    expect((messages[0] as RemoveBlockedMembersParams).joinedAt).toBe(rolledBackNow);
  });

  test("容量恒不超过上界：满表时本次记账挤出最早一项", () => {
    const now: number = 10 * JOIN_WINDOW_MS;
    for (let index: number = 0; index < BLOCKLIST_JOIN_DEDUP_MAX_ENTRIES + 5; index++) {
      recentBlockedJoinCounts.set(`live:${index}`, now);
    }
    expect(recentBlockedJoinCounts.size).toBe(BLOCKLIST_JOIN_DEDUP_MAX_ENTRIES);
    expect(recentBlockedJoinCounts.oldestKey()).toBe("live:5");
    blockedIds.add(42);

    expect(claimBlockedJoiner({ chatId: -1001, userId: 42, messages: [], replacedJoins: new Map(),
      joinGuardEnabled: true, now })).toBeTrue();

    expect(recentBlockedJoinCounts.size).toBe(BLOCKLIST_JOIN_DEDUP_MAX_ENTRIES);
    expect(recentBlockedJoinCounts.has("live:5")).toBeFalse();
    expect(recentBlockedJoinCounts.has(verificationKey(-1001, 42))).toBeTrue();
  });

  test("注册的处置投递把每批封禁包成 removeBlockedMembers 交给 durable 边界并返回实际投出的 removalId 集合", async () => {
    const postDurably = mock(
      async (messages: readonly AntiRaidWorkerMessage[]): Promise<readonly AntiRaidWorkerMessage[]> =>
        messages
    );
    registerBlocklistRemoval(postDurably);
    const first: RemoveBlockedMembersParams = { chatId: -1001, userIds: [42], probeMembership: false, removalId: 3 };
    const second: RemoveBlockedMembersParams = { chatId: -1002, userIds: [42], probeMembership: true, removalId: 4 };

    await expect(registeredRemover!([first, second])).resolves.toEqual(new Set<number>([3, 4]));
    expect(postDurably).toHaveBeenCalledWith([
      { type: "removeBlockedMembers", ...first },
      { type: "removeBlockedMembers", ...second },
    ]);

    // 混合返回（仅投出部分 removeBlockedMembers 或夹带非处置消息）时只收集实际投出的 removalId。
    postDurably.mockResolvedValueOnce([
      { type: "removeBlockedMembers", ...first },
      joinMessage(-1002, 42),
    ]);
    await expect(registeredRemover!([first, second])).resolves.toEqual(new Set<number>([3]));

    // 整批被扣留返回空数组时结算为空集合。
    postDurably.mockResolvedValueOnce([]);
    await expect(registeredRemover!([first])).resolves.toEqual(new Set<number>());
  });
});
