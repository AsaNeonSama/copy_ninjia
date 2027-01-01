import { beforeEach, describe, expect, mock, test } from "bun:test";
import { loggerStub } from "../../helpers/loggerMock";

/**
 * 处置前与审批/邀请两类管理员身份闸的三态契约（packages/workers/antiRaid/adminCache.ts 的
 * `isChatAdmin` 与 `isChatHumanAdmin`）。
 *
 * `undefined` 表示「没查出来」，调用方按不处置办。非匿名真人管理员两类皆为 true；
 * 匿名真人管理员仅本人保护（`isChatHumanAdmin`）为 true，邀请/审批（`isChatAdmin`）为 false；
 * 机器人两类皆为 false。
 */

const errorLogs: unknown[][] = [];
const fetchedAdmins = new Map<number, Set<number>>();
const fetchedAnonymousAdmins = new Map<number, Set<number>>();
/** 返回里的机器人管理员（本机器人自己，或请求带 return_bots 时的其他机器人）。 */
const fetchedBotAdmins = new Map<number, Set<number>>();
const fetchOptions: unknown[] = [];
let fetchCalls: number = 0;

mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub({ error(...args: unknown[]): void { errorLogs.push(args); } }),
}));
mock.module("../../../packages/infra/telegram", () => ({
  telegramApi: {
    getChatAdministrators: async (
      chatId: number,
      other?: unknown
    ): Promise<{ user: { id: number; is_bot: boolean }; is_anonymous?: boolean }[]> => {
      fetchCalls++;
      fetchOptions.push(other);
      const admins: Set<number> | undefined = fetchedAdmins.get(chatId);
      const anonymous: Set<number> | undefined = fetchedAnonymousAdmins.get(chatId);
      if (!admins && !anonymous) throw new Error("admin fetch failed");
      const bots: Set<number> = fetchedBotAdmins.get(chatId) ?? new Set();
      return [
        ...[...(admins ?? [])].map((id: number) => ({ user: { id, is_bot: false }, is_anonymous: false })),
        ...[...(anonymous ?? [])].map((id: number) => ({ user: { id, is_bot: false }, is_anonymous: true })),
        ...[...bots].map((id: number) => ({ user: { id, is_bot: true }, is_anonymous: false })),
      ];
    },
  },
}));
mock.module("../../../packages/workers/antiRaid/taskTracker", () => ({
  trackAntiRaidTask: <T>({ task }: { task: Promise<T> }): Promise<T> => task,
}));

const {
  applyAdminChange,
  freshAdminIds,
  freshHumanAdminIds,
  isChatAdmin,
  isChatHumanAdmin,
} = await import("../../../packages/workers/antiRaid/adminCache");
const {
  cacheChatAdminRoles,
  chatAdmins,
} = await import("../../../packages/cache/workers/antiRaid/admins");

beforeEach(() => {
  errorLogs.length = 0;
  fetchedAdmins.clear();
  fetchedAnonymousAdmins.clear();
  fetchedBotAdmins.clear();
  fetchOptions.length = 0;
  chatAdmins.clear();
  fetchCalls = 0;
});

/** 直接写进 owner 缓存，模拟该群已拉热。 */
function seedFreshCache(
  chatId: number,
  inviterExemptAdminIds: readonly number[],
  anonymousHumanAdminIds: readonly number[] = []
): void {
  cacheChatAdminRoles({
    chatId,
    inviterExemptAdminIds: new Set(inviterExemptAdminIds),
    humanAdminIds: new Set([...inviterExemptAdminIds, ...anonymousHumanAdminIds]),
    fetchedAt: Date.now(),
  });
}

describe("处置前与邀请审批的管理员身份闸", () => {
  test("缓存热时直接判定，不产生任何一次现拉，并区分非匿名与匿名真人管理员", async () => {
    seedFreshCache(-1001, [7], [17]);

    expect(await isChatAdmin(-1001, 7, "verification approver")).toBeTrue();
    expect(await isChatAdmin(-1001, 17, "verification approver")).toBeFalse();
    expect(await isChatAdmin(-1001, 8, "verification approver")).toBeFalse();

    expect(await isChatHumanAdmin(-1001, 7, "flooding user")).toBeTrue();
    expect(await isChatHumanAdmin(-1001, 17, "flooding user")).toBeTrue();
    expect(await isChatHumanAdmin(-1001, 8, "flooding user")).toBeFalse();
    expect(fetchCalls).toBe(0);
  });

  test("缓存冷时现拉一次全量同时填充本人保护与邀请审批双集合", async () => {
    fetchedAdmins.set(-1001, new Set([7]));
    fetchedAnonymousAdmins.set(-1001, new Set([17]));

    expect(await isChatHumanAdmin(-1001, 17, "sender")).toBeTrue();
    expect(await isChatAdmin(-1001, 17, "verification inviter")).toBeFalse();
    expect(await isChatAdmin(-1001, 7, "verification inviter")).toBeTrue();
    expect(freshHumanAdminIds(-1001)).toEqual(new Set([7, 17]));
    expect(freshAdminIds(-1001)).toEqual(new Set([7]));
    expect(fetchCalls).toBe(1);
  });

  test("机器人即使是管理员也按普通成员处理：请求不带 return_bots，返回里的机器人不进任一集合", async () => {
    fetchedAdmins.set(-1001, new Set([7]));
    fetchedBotAdmins.set(-1001, new Set([8]));

    expect(await isChatAdmin(-1001, 8, "verification inviter")).toBeFalse();
    expect(await isChatHumanAdmin(-1001, 8, "sender")).toBeFalse();
    expect(await isChatHumanAdmin(-1001, 7, "sender")).toBeTrue();
    expect(fetchCalls).toBe(1);
    expect(fetchOptions).toEqual([undefined]);
  });

  test("三态角色增量切换（升降级与匿名模式切换）同步维护双集合", async () => {
    seedFreshCache(-1001, [7], []);

    applyAdminChange(-1001, 7, "anonymousHumanAdmin");
    expect(await isChatAdmin(-1001, 7, "verification inviter")).toBeFalse();
    expect(await isChatHumanAdmin(-1001, 7, "flooding user")).toBeTrue();

    applyAdminChange(-1001, 7, "inviterExemptAdmin");
    expect(await isChatAdmin(-1001, 7, "verification inviter")).toBeTrue();
    expect(await isChatHumanAdmin(-1001, 7, "flooding user")).toBeTrue();

    applyAdminChange(-1001, 7, "none");
    expect(await isChatAdmin(-1001, 7, "verification inviter")).toBeFalse();
    expect(await isChatHumanAdmin(-1001, 7, "flooding user")).toBeFalse();
  });

  test("拉取失败返回 undefined 而不是 false：确证不了一律不处置", async () => {
    expect(await isChatHumanAdmin(-1001, 7, "flooding user")).toBeUndefined();
    expect(errorLogs[0]).toEqual([
      "Failed to check admin exemption:",
      { chatId: -1001, userId: 7, context: "flooding user" },
      expect.any(Error),
    ]);
  });

  test("失败日志带上调用方的处置名，两条链路分得清是谁没查出来", async () => {
    await isChatAdmin(-1002, 9, "verification inviter");
    await isChatHumanAdmin(-1002, 9, "sender");

    expect(errorLogs[0]).toEqual([
      "Failed to check admin exemption:",
      { chatId: -1002, userId: 9, context: "verification inviter" },
      expect.any(Error),
    ]);
    expect(errorLogs[1]).toEqual([
      "Failed to check admin exemption:",
      { chatId: -1002, userId: 9, context: "sender" },
      expect.any(Error),
    ]);
  });
});
