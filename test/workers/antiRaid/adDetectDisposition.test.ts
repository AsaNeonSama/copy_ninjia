import { getTimeZone } from "../../../packages/config/time";
import { diskIOStub } from "../../helpers/diskIOMock";
import { ATMOSPHERE_TEXTS } from "../../../packages/consts/atmosphere";
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { loggerStub } from "../../helpers/loggerMock";
import type { AdDetectedEvent } from "../../../packages/types/antiRaid";
import type { RemoveBlockedMembersParams } from "../../../packages/types/blocklist";
import type { AdDetectPunishment, BotConfig } from "../../../packages/types/config";
import type {
  BanChatMemberOutcome,
  KickChatMemberOutcome,
  MuteChatMemberOutcome,
} from "../../../packages/infra/telegram";
import { formatDurationCn } from "../../../packages/libs/durationToken";
import { MINUTE_MS } from "../../../packages/consts/time";
import {
  DEFAULT_WHITELIST_PERMISSIONS,
  SUPER_ADMIN_WHITELIST_PERMISSIONS,
  TEMPORARY_AD_BYPASS_PERMISSIONS,
} from "../../../packages/consts/whitelist";
import type { WhitelistPermissions } from "../../../packages/types/identityPolicy";
import { botPermissions } from "../../helpers/botPermissions";
import { isManagedAdminChat } from "../../../packages/infra/blocklist/sweepEligibility";
import type { ChatState } from "../../../packages/types/chatState";
import { longestTemplatePart } from "../../helpers/templateText";
import { identityFieldView } from "../../helpers/identityCacheView";
import type { IdentityFieldView } from "../../helpers/identityCacheView";

const whitelistField: IdentityFieldView<"whitelist"> = identityFieldView("whitelist");
const blocklistField: IdentityFieldView<"blocklist"> = identityFieldView("blocklist");
const temporaryAdBypassField: IdentityFieldView<"temporaryAdBypass"> = identityFieldView("temporaryAdBypass");
const chatStates = new Map<number, Record<string, unknown>>();
const activeVerificationSnapshots = new Map<string, unknown>();
const dispatched: RemoveBlockedMembersParams[][] = [];
const errorLogs: unknown[][] = [];
const blockedIds = new Set<number>();
const temporaryAdBypassIds = new Set<number>();
const blockUser = mock((userId: number): boolean => blockedIds.has(userId) ? false : (blockedIds.add(userId), true));
const confirmBlocklistPersisted = mock(async (): Promise<boolean> => true);
const isUserBlocked = mock((userId: number): boolean => blockedIds.has(userId));
const diskMessages: unknown[] = [];
const postDiskIO = mock((message: unknown): boolean => (diskMessages.push(message), true));
async function dispatchBlockedRemovalsStub(
  removals: readonly RemoveBlockedMembersParams[]
): Promise<ReadonlySet<number>> {
  dispatched.push([...removals]);
  return new Set(removals.map((params: RemoveBlockedMembersParams): number => params.removalId));
}
const dispatchBlockedRemovals = mock(dispatchBlockedRemovalsStub);
let removalCounter: number = 0;
const resweepRequests: number[] = [];
const requestBlocklistResweep = mock((chatId: number): void => { resweepRequests.push(chatId); });
const trackBlockedRemoval = mock((params: Omit<RemoveBlockedMembersParams, "removalId">): RemoveBlockedMembersParams => ({
  ...params,
  removalId: ++removalCounter,
}));
/** 播报消息 id；真实 sendMessage 会把它同步交给 onSent，再作为返回值交出去。 */
const NOTICE_MESSAGE_ID: number = 555;
interface SendMessageMockParams {
  readonly chatId: number;
  readonly text: string;
  readonly onSent?: (messageId: number) => void;
}
/**
 * 复刻真实 sendMessage 的 onSent 契约：远端收下的同步时点先回调 onSent，
 * 之后才把 id 作为返回值交出；停机 abort 吃掉返回值、不吃这次回调，
 * 删除 owner 挂在 onSent 上（见 infra/telegram/actions/core.ts）。
 */
const sendMessage = mock(async (params: SendMessageMockParams): Promise<number | undefined> => {
  params.onSent?.(NOTICE_MESSAGE_ID);
  return NOTICE_MESSAGE_ID;
});
const deleteMessageAfter = mock((..._args: unknown[]): void => {});
const deleteMessages = mock(async (..._args: unknown[]): Promise<boolean> => true);
const releasedDedupKeys: { readonly chatId: number; readonly senderId: number }[] = [];
const clearTemporaryAdBypassActivity = mock((_id: number): boolean => true);
const muteChatMemberWithOutcome = mock(async (..._args: unknown[]): Promise<MuteChatMemberOutcome> => "muted");
const muteChatMemberPermanentlyWithOutcome = mock(async (..._args: unknown[]): Promise<MuteChatMemberOutcome> => "muted");
const kickChatMemberWithOutcome = mock(async (..._args: unknown[]): Promise<KickChatMemberOutcome> => "kicked");
const banChatMemberWithOutcome = mock(async (..._args: unknown[]): Promise<BanChatMemberOutcome> => "banned");
const probeChatMembership = mock(async (..._args: unknown[]): Promise<boolean | undefined> => true);
/** 置真时身份策略预热会真的去读 Disk I/O；读取替身一律拒绝，模拟冷读失败。 */
let diskIOInitialized: boolean = false;
mock.module("../../../packages/infra/logger", () => ({
  logger: loggerStub({ error(...args: unknown[]): void { errorLogs.push(args); } }),
}));
mock.module("../../../packages/config/bot", () => ({
  SUPER_ADMIN_USER_ID: 1,
  getBotConfig: (): BotConfig => ({
    timeZone: getTimeZone(),
    atmosphere: "mesugaki",
    logLevel: "operation",
    botToken: "telegram-token",
    superAdminUserId: 1,
  }),
}));
// 1 是超级管理员：SQLite 没有其白名单记录，但由 packages/infra/identityPolicy/whitelist.ts
// 的读取边界直接算进白名单边界并持有全部权限，这里的 mock 照实模拟那层结论。
mock.module("../../../packages/infra/identityPolicy/whitelist", () => ({
  getEffectiveWhitelistPermissions: (id: number): Readonly<WhitelistPermissions> | undefined => {
    if (id === 1) return SUPER_ADMIN_WHITELIST_PERMISSIONS;
    if (id === 100 || id === -200) return DEFAULT_WHITELIST_PERMISSIONS;
    if (id === 101) return { ...DEFAULT_WHITELIST_PERMISSIONS, isCanBypassAdDetection: false };
    if (temporaryAdBypassIds.has(id)) return TEMPORARY_AD_BYPASS_PERMISSIONS;
    return undefined;
  },
  hasPermanentWhitelistPermission: (id: number, key: string): boolean =>
    id === 1 ||
    ((id === 100 || id === -200) && key === "isCanBypassFloodControl"),
  hasWhitelistPermission: (id: number, key: string): boolean =>
    id === 1 ||
    ((id === 100 || id === -200 || temporaryAdBypassIds.has(id)) &&
      key === "isCanBypassAdDetection"),
  isWhitelisted: (id: number): boolean =>
    id === 1 || id === 100 || id === 101 || id === -200,
  readEffectiveWhitelistOrBlocked: (id: number): "allowed" | "blocked" | "none" => {
    if (
      id === 1 ||
      id === 100 ||
      id === 101 ||
      id === -200 ||
      temporaryAdBypassIds.has(id)
    ) {
      return "allowed";
    }
    return isUserBlocked(id) ? "blocked" : "none";
  },
}));
// 播报经统一的临时提示边界（infra/telegram/temporaryMessage.ts）发出，它直接依赖这两个子模块。
const realMessages = await import("../../../packages/infra/telegram/actions/messages");
const realMessageLifecycle = await import("../../../packages/infra/telegram/actions/messageLifecycle");
mock.module("../../../packages/infra/telegram/actions/messages", () => ({ ...realMessages, sendMessage }));
mock.module("../../../packages/infra/telegram/actions/messageLifecycle", () => ({
  ...realMessageLifecycle,
  deleteMessageAfter,
  deleteMessages,
}));
// 本群处罚（adPunishment.ts）经 infra/telegram 发出禁言、移出与封禁请求。
mock.module("../../../packages/infra/telegram", () => ({
  muteChatMemberWithOutcome,
  muteChatMemberPermanentlyWithOutcome,
  kickChatMemberWithOutcome,
  banChatMemberWithOutcome,
  probeChatMembership,
}));
mock.module("../../../packages/infra/blocklist/membership", () => ({
  blockUser,
  confirmBlocklistPersisted,
  isUserBlocked,
  // 与生产同一受管判据（isManagedAdminChat），只把数据源换成本文件的群状态表。
  managedAdminChatIds: (chatId: number, isAdminHere: boolean): number[] => {
    const chatIds: number[] = isAdminHere ? [chatId] : [];
    for (const [otherChatId, state] of chatStates) {
      if (otherChatId !== chatId && isManagedAdminChat(state as unknown as ChatState)) chatIds.push(otherChatId);
    }
    return chatIds;
  },
}));
mock.module("../../../packages/infra/identityPolicy/temporaryAdBypass", () => ({
  clearTemporaryAdBypassActivity,
  clearTemporaryAdBypassActivityOrThrow: (id: number): void => {
    if (!clearTemporaryAdBypassActivity(id)) throw new Error(`Temporary ad bypass reset for identity ${id} was rejected.`);
  },
  hasActiveTemporaryAdBypassAt: (id: number): boolean => temporaryAdBypassIds.has(id),
  storedTemporaryAdBypassActivities: (): ReadonlyMap<number, never> => new Map<number, never>(),
  currentTemporaryAdBypassActivity: (): null => null,
}));
mock.module("../../../packages/infra/blocklist/outbox", () => ({
  trackBlockedRemoval,
}));
mock.module("../../../packages/infra/blocklist/sweep", () => ({ requestBlocklistResweep }));
mock.module("../../../packages/cache/main/antiRaid/verificationMirror", () => ({
  activeVerificationSnapshots,
  isActiveVerificationUser: (chatId: number, userId: number): boolean => activeVerificationSnapshots.has(`${chatId}:${userId}`),
}));
mock.module("../../../packages/infra/diskIO", () => (diskIOStub({
  isDiskIOInitialized: (): boolean => diskIOInitialized,
  postDiskIODiagnostic: postDiskIO,
})));
mock.module("../../../packages/infra/chatStateStorage", () => ({
  getChatStateCache: () => chatStates,
  getChatState: (chatId: number) => chatStates.get(chatId) ?? {},
}));

mock.module("../../../packages/infra/botAdmin", () => ({
  botCanDeleteMessagesIn: (chatId: number): boolean | undefined => {
    const permissions: unknown = chatStates.get(chatId)?.botPermissions;
    if (typeof permissions !== "object" || permissions === null) return undefined;
    return "canDeleteMessages" in permissions && typeof permissions.canDeleteMessages === "boolean"
      ? permissions.canDeleteMessages
      : undefined;
  },
  botCanRestrictMembersIn: (chatId: number): boolean | undefined => {
    const permissions: unknown = chatStates.get(chatId)?.botPermissions;
    if (typeof permissions !== "object" || permissions === null) return undefined;
    return "canRestrictMembers" in permissions && typeof permissions.canRestrictMembers === "boolean"
      ? permissions.canRestrictMembers
      : undefined;
  },
}));
const {
  drainAdDisposals,
  formatAdNotice,
  handleAdDetected,
  handleAdVerdictTrue,
} =
  await import("../../../packages/antiRaid/adDetect");
// 处置投递经 cache/main/blocklist.ts 的执行 owner holder（生产由 initAntiRaid 安装）。
const { blockedMemberRemoverHolder } = await import("../../../packages/cache/main/blocklist");
blockedMemberRemoverHolder.current = dispatchBlockedRemovals;
const { COMMAND_MESSAGE_AUTO_DELETE_MS } = await import("../../../packages/consts/commands");
const {
  adDetectDedupReleaserHolder,
  inFlightAdDisposals,
} = await import("../../../packages/cache/main/antiRaid/adDisposal");
adDetectDedupReleaserHolder.current = (chatId: number, senderId: number): void => {
  releasedDedupKeys.push({ chatId, senderId });
};
const { blocklistIdentityMutationQueues } = await import("../../../packages/cache/main/blocklist");
const { blocklistIdentityMutationRunner } = await import("../../../packages/cache/main/blocklist");
const { runProtectedIdentityMutation } = await import("../../../packages/infra/identityPolicy/coordination");
const { inlineResultSources } = await import("../../../packages/cache/main/inlineResultSources");
const { resetSelfSentTracker } = await import("../../../packages/cache/perThread/selfSentTracker");
const { defaultAdDetectConfigCache } = await import("../../../packages/cache/perThread/config");
const { chatIsSupergroupById } = await import("../../../packages/cache/main/antiRaid/chatKind");
const { MUTE_DISPATCH_MIN_REMAINING_MS } = await import("../../../packages/consts/commands");
/** 测试预载的广告检测配置（config_example 副本）；各用例只替换 punishment。 */
const preloadedAdDetectConfig = defaultAdDetectConfigCache.current;
/** 夹具：移出并写入永久黑名单的处罚设置；未单独设置处罚的用例都按它处置。 */
const GLOBAL_BLOCK_PUNISHMENT: AdDetectPunishment = { kind: "kick", blockScope: "global" };

/**
 * 把当前线程的处罚设置换成指定值，其余字段沿用预载配置。
 * @param punishment 本用例使用的处罚设置。
 */
function usePunishment(punishment: AdDetectPunishment): void {
  defaultAdDetectConfigCache.current = { ...preloadedAdDetectConfig!, punishment };
}

/** 测试氛围（teasing）下 detected() 默认事件的播报开头一句。 */
function teasingHead(): string {
  return ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adDetected("@spammer", "引流");
}

/** 本用例发出的第一条播报正文。 */
function firstNoticeText(): string | undefined {
  return (sendMessage.mock.calls[0]?.[0] as { text: string } | undefined)?.text;
}

function detected(overrides: Partial<AdDetectedEvent> = {}): AdDetectedEvent {
  return {
    type: "adDetected",
    chatId: -1001,
    senderId: 7,
    isChannel: false,
    label: "@spammer",
    meta: { firstName: "Spammer", lastName: "", username: "spammer" },
    reason: "引流",
    messages: [{ messageId: 11, type: "text", text: "加我微信", replyTo: "在吗", quote: "别人说过的话" }],
    deleteMessageIds: [11],
    ...overrides,
  };
}

beforeEach(() => {
  chatStates.clear();
  chatStates.set(-1001, {
    isAdDetectEnabled: true,
    isInitEnabled: true,
    botPermissions: botPermissions({ canRestrictMembers: true, canDeleteMessages: true }),
  });
  activeVerificationSnapshots.clear();
  dispatched.length = 0;
  errorLogs.length = 0;
  releasedDedupKeys.length = 0;
  removalCounter = 0;
  resweepRequests.length = 0;
  requestBlocklistResweep.mockClear();
  trackBlockedRemoval.mockClear();
  trackBlockedRemoval.mockImplementation((params: Omit<RemoveBlockedMembersParams, "removalId">): RemoveBlockedMembersParams => ({
    ...params,
    removalId: ++removalCounter,
  }));
  blockedIds.clear();
  temporaryAdBypassIds.clear();
  blocklistField.clear();
  whitelistField.clear();
  temporaryAdBypassField.clear();
  for (const id of [7, -300, -1005]) {
    blocklistField.set(id, null);
    whitelistField.set(id, null);
    temporaryAdBypassField.set(id, null);
  }
  blockUser.mockClear();
  clearTemporaryAdBypassActivity.mockClear();
  isUserBlocked.mockClear();
  confirmBlocklistPersisted.mockReset();
  confirmBlocklistPersisted.mockImplementation(async (): Promise<boolean> => true);
  dispatchBlockedRemovals.mockReset();
  dispatchBlockedRemovals.mockImplementation(dispatchBlockedRemovalsStub);
  inFlightAdDisposals.clear();
  blocklistIdentityMutationQueues.clear();
  sendMessage.mockClear();
  sendMessage.mockImplementation(async (params: SendMessageMockParams): Promise<number | undefined> => {
    params.onSent?.(NOTICE_MESSAGE_ID);
    return NOTICE_MESSAGE_ID;
  });
  deleteMessageAfter.mockClear();
  deleteMessages.mockReset();
  deleteMessages.mockImplementation(async (): Promise<boolean> => true);
  diskMessages.length = 0;
  postDiskIO.mockClear();
  postDiskIO.mockImplementation((message: unknown): boolean => (diskMessages.push(message), true));
  resetSelfSentTracker();
  inlineResultSources.clear();
  diskIOInitialized = false;
  usePunishment(GLOBAL_BLOCK_PUNISHMENT);
  chatIsSupergroupById.clear();
  muteChatMemberWithOutcome.mockReset();
  muteChatMemberWithOutcome.mockImplementation(async (): Promise<MuteChatMemberOutcome> => "muted");
  muteChatMemberPermanentlyWithOutcome.mockReset();
  muteChatMemberPermanentlyWithOutcome.mockImplementation(async (): Promise<MuteChatMemberOutcome> => "muted");
  kickChatMemberWithOutcome.mockReset();
  kickChatMemberWithOutcome.mockImplementation(async (): Promise<KickChatMemberOutcome> => "kicked");
  banChatMemberWithOutcome.mockReset();
  banChatMemberWithOutcome.mockImplementation(async (): Promise<BanChatMemberOutcome> => "banned");
  probeChatMembership.mockReset();
  probeChatMembership.mockImplementation(async (): Promise<boolean | undefined> => true);
});

describe("按 ad_detect.json 的处罚设置处置", () => {
  test("mute 限时禁言：只在触发群禁言，派发截止沿用 /mute 契约，不写黑名单也不登记封禁批次", async () => {
    const durationMs: number = 30 * MINUTE_MS;
    usePunishment({ kind: "mute", durationMs });
    const before: number = Date.now();

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(muteChatMemberWithOutcome).toHaveBeenCalledTimes(1);
    const params = muteChatMemberWithOutcome.mock.calls[0]?.[0] as {
      chatId: number;
      userId: number;
      mutedUntil: number;
      dispatchTimeoutMs: number;
    };
    expect(params).toMatchObject({
      chatId: -1001,
      userId: 7,
      dispatchTimeoutMs: durationMs - MUTE_DISPATCH_MIN_REMAINING_MS,
    });
    expect(params.mutedUntil).toBeGreaterThanOrEqual(before + durationMs);
    expect(muteChatMemberPermanentlyWithOutcome).not.toHaveBeenCalled();
    expect(blockUser).not.toHaveBeenCalled();
    expect(trackBlockedRemoval).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    // 临时免检累计照常清空，命中样本照常落盘。
    expect(clearTemporaryAdBypassActivity).toHaveBeenCalledWith(7);
    expect(diskMessages).toEqual([expect.objectContaining({ type: "adSample", senderId: 7 })]);
    expect(firstNoticeText()).toBe(
      ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adMuted(teasingHead(), formatDurationCn(durationMs))
    );
    expect(deleteMessageAfter).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -1001,
      messageId: NOTICE_MESSAGE_ID,
      delayMs: COMMAND_MESSAGE_AUTO_DELETE_MS,
    }));
  });

  test("mute 永久禁言不带截止时刻", async () => {
    usePunishment({ kind: "mute", durationMs: null });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(muteChatMemberPermanentlyWithOutcome).toHaveBeenCalledWith({ chatId: -1001, userId: 7 });
    expect(muteChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adMutedPermanently(teasingHead()));
  });

  test("禁言请求被拒时播报改口点名权限，并留下错误日志", async () => {
    usePunishment({ kind: "mute", durationMs: 30 * MINUTE_MS });
    muteChatMemberWithOutcome.mockImplementation(async (): Promise<MuteChatMemberOutcome> => "forbidden");

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adPunishFailed(teasingHead()));
    expect(errorLogs).toContainEqual([
      "Ad detection could not mute sender.",
      { chatId: -1001, senderId: 7, outcome: "forbidden" },
    ]);
  });

  test("kick 只踢不封：确认仍在群后按群类型移出", async () => {
    usePunishment({ kind: "kick", blockScope: null });
    chatIsSupergroupById.set(-1001, true);

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(probeChatMembership).toHaveBeenCalledWith(-1001, 7);
    expect(kickChatMemberWithOutcome).toHaveBeenCalledWith({ chatId: -1001, userId: 7, isSupergroup: true });
    expect(blockUser).not.toHaveBeenCalled();
    expect(banChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adKicked(teasingHead()));
  });

  test("只踢不封时目标已不在群就不再发移出请求，以免解除他人留下的封禁", async () => {
    usePunishment({ kind: "kick", blockScope: null });
    chatIsSupergroupById.set(-1001, true);
    probeChatMembership.mockImplementation(async (): Promise<boolean | undefined> => false);

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adKicked(teasingHead()));
  });

  test("只踢不封时群类型或成员状态无法确认就不猜测移出接口", async () => {
    usePunishment({ kind: "kick", blockScope: null });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(probeChatMembership).not.toHaveBeenCalled();
    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adPunishFailed(teasingHead()));
    expect(errorLogs).toContainEqual([
      "Ad detection could not kick sender; the chat kind is unknown, so no removal API is guessed.",
      { chatId: -1001, senderId: 7 },
    ]);

    errorLogs.length = 0;
    sendMessage.mockClear();
    chatIsSupergroupById.set(-1001, false);
    probeChatMembership.mockImplementation(async (): Promise<boolean | undefined> => undefined);
    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adPunishFailed(teasingHead()));
    expect(errorLogs).toContainEqual([
      "Ad detection could not kick sender; membership could not be confirmed, so no removal was issued.",
      { chatId: -1001, senderId: 7 },
    ]);
  });

  test("只踢不封时发送者已在永久黑名单就交给黑名单封禁，不再踢", async () => {
    usePunishment({ kind: "kick", blockScope: null });
    chatIsSupergroupById.set(-1001, true);
    blockedIds.add(7);

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(probeChatMembership).not.toHaveBeenCalled();
    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
  });

  test("kick 本群封禁：只在触发群封禁，不写永久黑名单", async () => {
    usePunishment({ kind: "kick", blockScope: "chat" });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(banChatMemberWithOutcome).toHaveBeenCalledWith(-1001, 7);
    expect(blockUser).not.toHaveBeenCalled();
    expect(trackBlockedRemoval).not.toHaveBeenCalled();
    expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adChatBanned(teasingHead()));

    sendMessage.mockClear();
    banChatMemberWithOutcome.mockImplementation(async (): Promise<BanChatMemberOutcome> => "failed");
    handleAdDetected(detected());
    await drainAdDisposals(5_000);
    expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adPunishFailed(teasingHead()));
  });

  test("频道身份在全局封禁以外的设置下只删消息，不发处罚请求", async () => {
    for (const punishment of [
      { kind: "mute", durationMs: null },
      { kind: "kick", blockScope: null },
      { kind: "kick", blockScope: "chat" },
    ] satisfies AdDetectPunishment[]) {
      usePunishment(punishment);
      sendMessage.mockClear();

      handleAdDetected(detected({ senderId: -300, isChannel: true, label: "@spam_channel" }));
      await drainAdDisposals(5_000);

      expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adDeletedOnly(
        ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adDetected("@spam_channel", "引流")
      ));
    }
    expect(muteChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(muteChatMemberPermanentlyWithOutcome).not.toHaveBeenCalled();
    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(banChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(blockUser).not.toHaveBeenCalled();
  });

  test("kick 全局封禁对频道身份同样写入永久黑名单", async () => {
    usePunishment(GLOBAL_BLOCK_PUNISHMENT);

    handleAdDetected(detected({ senderId: -300, isChannel: true }));
    await drainAdDisposals(5_000);

    expect(blockUser).toHaveBeenCalledWith(-300, expect.anything());
    expect(dispatched[0]?.map((params) => params.chatId)).toEqual([-1001]);
  });

  test("ad_detect.json 已被热重载移除时放弃处罚，不记样本也不播报", async () => {
    defaultAdDetectConfigCache.current = null;

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(blockUser).not.toHaveBeenCalled();
    expect(muteChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(diskMessages).toHaveLength(0);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(errorLogs).toContainEqual([
      "Dropped the ad detection verdict; ad detection config was removed, so no punishment is configured.",
      { chatId: -1001, senderId: 7, configPath: expect.any(String) },
    ]);
  });

  test("本群禁言、只踢不封与本群封禁确认缺少限制成员权限时短路，不发 Telegram 请求", async () => {
    chatStates.set(-1001, {
      isAdDetectEnabled: true,
      isInitEnabled: true,
      botPermissions: botPermissions({ canRestrictMembers: false, canDeleteMessages: true }),
    });
    chatIsSupergroupById.set(-1001, true);
    const punishments: AdDetectPunishment[] = [
      { kind: "mute", durationMs: 30 * MINUTE_MS },
      { kind: "mute", durationMs: null },
      { kind: "kick", blockScope: null },
      { kind: "kick", blockScope: "chat" },
    ];
    for (const punishment of punishments) {
      usePunishment(punishment);
      sendMessage.mockClear();
      handleAdDetected(detected());
      await drainAdDisposals(5_000);
      expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adPunishFailed(teasingHead()));
    }
    expect(muteChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(muteChatMemberPermanentlyWithOutcome).not.toHaveBeenCalled();
    expect(probeChatMembership).not.toHaveBeenCalled();
    expect(kickChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(banChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(errorLogs).toHaveLength(punishments.length);
  });

  test("普通群配置本群禁言时直接短路失败，不发禁言请求", async () => {
    chatStates.set(-1001, {
      isAdDetectEnabled: true,
      isInitEnabled: true,
      botPermissions: botPermissions({ canRestrictMembers: true, canDeleteMessages: true }),
    });
    chatIsSupergroupById.set(-1001, false);
    usePunishment({ kind: "mute", durationMs: 30 * MINUTE_MS });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(muteChatMemberWithOutcome).not.toHaveBeenCalled();
    expect(muteChatMemberPermanentlyWithOutcome).not.toHaveBeenCalled();
    expect(firstNoticeText()).toBe(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adPunishFailed(teasingHead()));
    expect(errorLogs).toHaveLength(1);
  });
});

describe("广告判定命中后的处置", () => {
  test("任何 ad=true 回投先清空连续日累计", async () => {
    handleAdVerdictTrue({ type: "adVerdictTrue", chatId: -1001, senderId: 7 });
    await drainAdDisposals(5_000);

    expect(clearTemporaryAdBypassActivity).toHaveBeenCalledWith(7);
    expect(blockUser).not.toHaveBeenCalled();
  });

  test("入队后才获得临时广告豁免时，旧判定不撤权也不处置", async () => {
    temporaryAdBypassIds.add(7);

    handleAdVerdictTrue({ type: "adVerdictTrue", chatId: -1001, senderId: 7 });
    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(clearTemporaryAdBypassActivity).not.toHaveBeenCalled();
    expect(blockUser).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    expect(diskMessages).toHaveLength(0);
  });

  test("kick 全局封禁按 /block 同样的动作：先写名单落盘，再给每个在管群登记一批封禁", async () => {
    chatStates.set(-1002, { isInitEnabled: true, botPermissions: botPermissions() });
    chatStates.set(-1003, {
      isInitEnabled: true,
      botPermissions: botPermissions({ isAdministrator: false, canManageChat: false }),
    });
    chatStates.set(-1004, { botPermissions: botPermissions() });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(blockUser).toHaveBeenCalledWith(7, {
      firstName: "Spammer",
      lastName: "",
      username: "spammer",
    });
    expect(confirmBlocklistPersisted).toHaveBeenCalledTimes(1);
    // 触发判定的群排最前；未初始化或没有管理员身份的群不进清单。
    expect(dispatched[0]?.map((params) => params.chatId)).toEqual([-1001, -1002]);
    expect(dispatched[0]?.[0]).toMatchObject({ userIds: [7], probeMembership: false });
  });

  test("身份策略冷读失败时放弃判定，并留下写明未拉黑的错误日志", async () => {
    // 发送者在合并身份缓存里是冷缺失，预热才会去读 Disk I/O。
    blocklistField.delete(7);
    whitelistField.delete(7);
    temporaryAdBypassField.delete(7);
    diskIOInitialized = true;

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(blockUser).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(errorLogs).toContainEqual([
      "Dropped the ad detection verdict; identity policies could not be read, so no punishment was applied.",
      { chatId: -1001, senderId: 7 },
    ]);
  });

  test("锁外预取后、进入身份策略临界区前缓存被驱逐且重取失败时 fail closed，不处罚也不清临时累计", async () => {
    const gate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const blocker: Promise<void> = runProtectedIdentityMutation((): Promise<void> => gate.promise);

    handleAdDetected(detected());
    handleAdVerdictTrue({ type: "adVerdictTrue", chatId: -1001, senderId: 7 });
    await Bun.sleep(0);

    blocklistField.delete(7);
    whitelistField.delete(7);
    temporaryAdBypassField.delete(7);
    diskIOInitialized = true;

    gate.resolve();
    await blocker;
    await drainAdDisposals(5_000);

    expect(blockUser).not.toHaveBeenCalled();
    expect(clearTemporaryAdBypassActivity).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(errorLogs).toContainEqual([
      "Dropped the ad detection verdict; identity policies could not be read, so no punishment was applied.",
      { chatId: -1001, senderId: 7 },
    ]);
  });

  test("落盘失败留下可排查的错误日志", async () => {
    confirmBlocklistPersisted.mockImplementation(async (): Promise<boolean> => false);

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(errorLogs).toContainEqual([
      "Ad detection blocklist entry is memory-only; it will be lost on restart.",
      { senderId: 7 },
    ]);
    expect(dispatched).toHaveLength(1);
  });

  test("较晚的同身份解封等待广告处置完整结算，最终不会被旧封禁覆盖", async () => {
    let releasePersist: (() => void) | undefined;
    confirmBlocklistPersisted.mockImplementationOnce((): Promise<boolean> =>
      new Promise<boolean>((resolve: (value: boolean) => void): void => {
        releasePersist = (): void => resolve(true);
      }));

    handleAdDetected(detected());
    await Bun.sleep(0);
    expect(releasePersist).toBeFunction();

    let unblockStarted: boolean = false;
    const laterUnblock: Promise<void> = blocklistIdentityMutationRunner.run(7, (): void => {
      unblockStarted = true;
      blockedIds.delete(7);
    });
    await Bun.sleep(0);

    // 广告处置持有同身份尾链；管理员的较晚解封排在它之后。
    expect(unblockStarted).toBeFalse();
    expect(trackBlockedRemoval).not.toHaveBeenCalled();

    releasePersist!();
    await drainAdDisposals(5_000);
    await laterUnblock;

    expect(dispatched).toHaveLength(1);
    expect(unblockStarted).toBeTrue();
    expect(blockedIds.has(7)).toBeFalse();
    expect(blocklistIdentityMutationQueues.size).toBe(0);
  });

  test("重复命中只补触发群一批封禁，不再重走整套落盘与各群登记", async () => {
    chatStates.set(-1002, { isInitEnabled: true, botPermissions: botPermissions() });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);
    expect(dispatched[0]?.map((params) => params.chatId)).toEqual([-1001, -1002]);
    expect(confirmBlocklistPersisted).toHaveBeenCalledTimes(1);

    // 封禁落地前这人又被判了一次：名单不再落盘，只向触发判定的群再投一批。
    handleAdDetected(detected());
    await drainAdDisposals(5_000);
    expect(confirmBlocklistPersisted).toHaveBeenCalledTimes(1);
    expect(dispatched[1]?.map((params) => params.chatId)).toEqual([-1001]);
  });

  test("重复命中时若触发群已停管，则一批都不登记", async () => {
    handleAdDetected(detected());
    await drainAdDisposals(5_000);
    expect(dispatched).toHaveLength(1);

    chatStates.set(-1001, {
      isAdDetectEnabled: true,
      isInitEnabled: true,
      botPermissions: botPermissions({ isAdministrator: false, canManageChat: false }),
    });
    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(dispatched).toHaveLength(1);
    expect(errorLogs).toContainEqual([
      "Ad detection has no chat to enforce the block in; the blocklist entry still applies to future joins.",
      { senderId: 7, failedChatCount: 0 },
    ]);
  });

  test("某个群登记失败只作废那个群：其余群照常封，失败的群改欠一次补扫", async () => {
    chatStates.set(-1002, { isInitEnabled: true, botPermissions: botPermissions() });
    chatStates.set(-1003, { isInitEnabled: true, botPermissions: botPermissions() });
    // outbox 满：登记在第二个群上抛出；已登记的群照常投递，失败的群改欠一次补扫。
    trackBlockedRemoval.mockImplementation(
      (params: Omit<RemoveBlockedMembersParams, "removalId">): RemoveBlockedMembersParams => {
        if (params.chatId === -1002) throw new Error("Blocklist removal outbox reached its capacity.");
        return { ...params, removalId: ++removalCounter };
      }
    );

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(dispatched[0]?.map((params) => params.chatId)).toEqual([-1001, -1003]);
    expect(resweepRequests).toEqual([-1002]);
    expect(errorLogs).toContainEqual([
      "Ad detection could not queue removal in some chats; those chats now owe a resweep.",
      { senderId: 7, failedChatCount: 1 },
    ]);
  });

  test("每个群都登记失败时不投空批次，且每个群都欠上补扫", async () => {
    chatStates.set(-1002, { isInitEnabled: true, botPermissions: botPermissions() });
    trackBlockedRemoval.mockImplementation((): RemoveBlockedMembersParams => {
      throw new Error("Blocklist removal outbox reached its capacity.");
    });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(dispatched).toHaveLength(0);
    expect(resweepRequests).toEqual([-1001, -1002]);
    expect(errorLogs).toContainEqual([
      "Ad detection has no chat to enforce the block in; the blocklist entry still applies to future joins.",
      { senderId: 7, failedChatCount: 2 },
    ]);
  });

  test("播报发在触发的群里，带展示标签与理由，30 秒后自撤", async () => {
    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    const notice = sendMessage.mock.calls[0]?.[0] as { chatId: number; text: string };
    expect(notice.chatId).toBe(-1001);
    expect(notice.text).toContain("@spammer");
    expect(notice.text).toContain("引流");
    expect(notice.text).toContain(longestTemplatePart(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adBanned));
    expect(deleteMessageAfter).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -1001,
      messageId: NOTICE_MESSAGE_ID,
      delayMs: COMMAND_MESSAGE_AUTO_DELETE_MS,
    }));
  });

  test("一个群都没登记上时改口点名管理员，绝不宣称已经到处封了", async () => {
    trackBlockedRemoval.mockImplementation((): RemoveBlockedMembersParams => {
      throw new Error("Blocklist removal outbox reached its capacity.");
    });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    const notice = sendMessage.mock.calls[0]?.[0] as { text: string };
    // 没有任何群封成时，不说「在所有盯着的群里一起封掉了」。
    expect(notice.text).not.toContain(longestTemplatePart(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adBanned));
    expect(notice.text).toContain(longestTemplatePart(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adNoManagedChat));
  });

  test("模型没给理由时播报用兜底文案，不留空", () => {
    expect(formatAdNotice({ label: "@spammer", reason: "", enforcedChats: 2, failedChats: 0, atmosphere: ATMOSPHERE_TEXTS.teasing }))
      .toContain(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adDefaultReason);
    expect(formatAdNotice({ label: "@spammer", reason: "卖号", enforcedChats: 2, failedChats: 0, atmosphere: ATMOSPHERE_TEXTS.teasing }))
      .toContain("理由：卖号");
  });

  test("部分群登记失败时只报封上的群数，不说「在所有盯着的群里」", () => {
    // 部分群登记失败时，不说「所有」。
    const notice: string = formatAdNotice({
      atmosphere: ATMOSPHERE_TEXTS.teasing,
      label: "@spammer",
      reason: "卖号",
      enforcedChats: 3,
      failedChats: 2,
    });
    expect(notice).not.toContain(longestTemplatePart(ATMOSPHERE_TEXTS.teasing.NOTICE_TEXTS.adBanned));
    expect(notice).toContain("在 3 个群封掉了");
    expect(notice).toContain("2 个群没封动");
  });

  test("回归用例：播报不断言删消息——删除与处罚并行执行，机器人也可能没有 can_delete_messages", () => {
    // 播报只说确证得了的两件事：记进名单、封了几个群；不断言删消息。
    for (const enforcedChats of [0, 2]) {
      const notice: string = formatAdNotice({
        atmosphere: ATMOSPHERE_TEXTS.teasing,
        label: "@spammer",
        reason: "卖号",
        enforcedChats,
        failedChats: 0,
      });
      expect(notice).not.toContain("删干净");
      expect(notice).toContain("记进小本本");
    }
  });

  test("播报发送失败时不安排删除", async () => {
    sendMessage.mockImplementation(async (): Promise<number | undefined> => undefined);

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(deleteMessageAfter).not.toHaveBeenCalled();
  });

  test("远端已收下、返回值被停机 abort 吃掉时，删除 owner 仍已认领", async () => {
    // runTelegramAction 先跑 map（onSent 在其中）再检查 update 取消，删除 owner 在 onSent 中认领。
    sendMessage.mockImplementation(async (params: SendMessageMockParams): Promise<number | undefined> => {
      params.onSent?.(NOTICE_MESSAGE_ID);
      throw new DOMException("Telegram update was aborted during shutdown.", "AbortError");
    });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(deleteMessageAfter).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -1001,
      messageId: NOTICE_MESSAGE_ID,
      delayMs: COMMAND_MESSAGE_AUTO_DELETE_MS,
    }));
    // 触发群移除批次在播报前已移交 Worker，播报被停机 abort 中断也不应提前释放处置抑制标记。
    expect(releasedDedupKeys).toEqual([]);
  });

  test("自己人即使被判成广告也不处置", async () => {
    handleAdDetected(detected({ senderId: 100 }));
    await drainAdDisposals(5_000);

    expect(blockUser).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    expect(errorLogs).toContainEqual([
      "Ad detection flagged protected sender; refusing to punish the identity.",
      { chatId: -1001, senderId: 100 },
    ]);
  });

  test("白名单关闭广告绕过权限后即使命中，也不得写入永久黑名单", async () => {
    handleAdDetected(detected({ senderId: 101 }));
    await drainAdDisposals(5_000);

    expect(blockUser).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    expect(diskMessages).toHaveLength(0);
    expect(errorLogs).toContainEqual([
      "Ad detection flagged protected sender; refusing to punish the identity.",
      { chatId: -1001, senderId: 101 },
    ]);
  });

  test("处置排到写名单之前 /ad_detect disable 已经生效时，整条判定丢掉", async () => {
    // 事件回调是同步的，处置要先排过 identity 串行队列才写名单，期间 /ad_detect disable 可能已生效；
    // clearAdDetection 清不到已发布的判定，复查在主线程（见 antiRaid/adDetect.ts）。
    handleAdDetected(detected());
    chatStates.set(-1001, {
      isAdDetectEnabled: false,
      isInitEnabled: true,
      botPermissions: botPermissions(),
    });
    await drainAdDisposals(5_000);

    expect(blockUser).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    expect(diskMessages).toHaveLength(0);
    expect(sendMessage).not.toHaveBeenCalled();
    // 这是预期内的竞态结局，不是错误：不占用 protected sender 那条告警。
    expect(errorLogs.some((args: unknown[]): boolean => String(args[0]).includes("protected sender"))).toBeFalse();
  });

  test("一个可执行的群都没有时只留名单与日志，不投空批次", async () => {
    chatStates.set(-1001, {
      isAdDetectEnabled: true,
      isInitEnabled: true,
      botPermissions: botPermissions({ isAdministrator: false, canManageChat: false }),
    });

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(blockUser).toHaveBeenCalledWith(7, expect.objectContaining({ username: "spammer" }));
    expect(dispatched).toHaveLength(0);
    expect(errorLogs).toContainEqual([
      "Ad detection has no chat to enforce the block in; the blocklist entry still applies to future joins.",
      { senderId: 7, failedChatCount: 0 },
    ]);
  });

  test("命中即写一条旁路样本，含时间、消息、理由与引用/回复上下文", async () => {
    // 命中即写一条旁路样本，作为 config/dynamic/ad_detect.json 示例的原始素材。
    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(diskMessages).toEqual([{
      type: "adSample",
      chatId: -1001,
      senderId: 7,
      label: "@spammer",
      detectedAt: expect.any(String),
      reason: "引流",
      messages: [{ messageId: 11, type: "text", text: "加我微信", replyTo: "在吗", quote: "别人说过的话" }],
    }]);
  });

  test("样本投递失败不影响封禁本身：只记一行日志", async () => {
    // 纯旁路：投递失败不影响运行时状态，也不拖住封禁。
    postDiskIO.mockImplementation((): boolean => false);

    handleAdDetected(detected());
    await drainAdDisposals(5_000);

    expect(errorLogs).toContainEqual([
      "Failed to queue the ad detection sample.",
      { chatId: -1001, senderId: 7 },
    ]);
    expect(blockUser).toHaveBeenCalledWith(7, expect.objectContaining({ username: "spammer" }));
    expect(dispatched).toHaveLength(1);
  });

  test("自己人被判成广告时连样本都不写：那是模型错了，不是素材", async () => {
    handleAdDetected(detected({ senderId: 100 }));
    await drainAdDisposals(5_000);
    expect(diskMessages).toHaveLength(0);
  });

  test("排空受预算约束：预算为 0 时立刻结算成 timedOut，不拖到强制退出线", async () => {
    // 异常退出路径把全部预算设成 0（EMERGENCY_FLUSH_TIMEOUTS）；排空不裸等处置内部的落盘确认与 outbox 屏障。
    let release: (() => void) | undefined;
    dispatchBlockedRemovals.mockImplementationOnce((): Promise<ReadonlySet<number>> =>
      new Promise<ReadonlySet<number>>((resolve) => {
        release = (): void => resolve(new Set<number>([1]));
      }));

    handleAdDetected(detected());
    expect(await drainAdDisposals(0)).toBe("timedOut");
    expect(inFlightAdDisposals.size).toBe(1);

    // protected-identity 串行边界与落盘确认各让步一次；零预算 drain 本身不会
    // 等这些 microtask，先让处置推进到故意悬挂的投递点再释放。
    await Bun.sleep(0);
    expect(release).toBeFunction();
    release!();
    expect(await drainAdDisposals(5_000)).toBe("flushed");
    expect(inFlightAdDisposals.size).toBe(0);
  });

  test("投递失败不上抛，处置任务照样从在途集合里摘掉", async () => {
    dispatchBlockedRemovals.mockImplementationOnce(async (): Promise<ReadonlySet<number>> => {
      throw new Error("worker unavailable");
    });

    handleAdDetected(detected());
    expect(inFlightAdDisposals.size).toBe(1);
    await drainAdDisposals(5_000);

    expect(inFlightAdDisposals.size).toBe(0);
    expect(releasedDedupKeys).toEqual([{ chatId: -1001, senderId: 7 }]);
    expect(errorLogs).toContainEqual([
      "Failed to dispose the ad verdict:",
      { chatId: -1001, senderId: 7 },
      expect.objectContaining({ message: "worker unavailable" }),
    ]);
  });
});
