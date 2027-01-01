/**
 * `packages/antiRaid/adDetect.ts` 主线程广告命中处置测试共用的模块替身与状态夹具：
 * 供 `test/antiRaid/adDetect.test.ts` 与 `test/antiRaid/adDetectDisposition.test.ts` 共享，
 * 统一安装 13 个基础 `mock.module` 并在 `reset()` 中按 `mockReset()` + 重装默认实现复位全部替身。
 */

import { beforeEach, mock } from "bun:test";
import { getTimeZone } from "../../packages/config/time";
import {
  DEFAULT_WHITELIST_PERMISSIONS,
  SUPER_ADMIN_WHITELIST_PERMISSIONS,
  TEMPORARY_AD_BYPASS_PERMISSIONS,
} from "../../packages/consts/whitelist";
import { isManagedAdminChat } from "../../packages/infra/blocklist/sweepEligibility";
import { resetMemberModerationCoordinator } from "../../packages/infra/telegram/memberModerationCoordinator";
import type {
  BanChatMemberOutcome,
  KickChatMemberOutcome,
  MuteChatMemberOutcome,
} from "../../packages/infra/telegram";
import type { RemoveBlockedMembersParams } from "../../packages/types/blocklist";
import type { ChatState } from "../../packages/types/chatState";
import type { BotConfig } from "../../packages/types/config";
import type { WhitelistPermissions } from "../../packages/types/identityPolicy";
import { chatStateOf } from "./chatState";
import { diskIOStub } from "./diskIOMock";
import { identityFieldView } from "./identityCacheView";
import type { IdentityFieldView } from "./identityCacheView";
import { loggerStub } from "./loggerMock";

/** 播报替身返回的固定消息 ID。 */
export const AD_DETECT_NOTICE_MESSAGE_ID: number = 555;

/** 播报替身 `sendMessage` 的最小入参形状。 */
export interface AdDetectSendMessageMockParams {
  readonly chatId: number;
  readonly text: string;
  readonly onSent?: (messageId: number) => void;
}

/** `installAdDetectMainHarness` 的可选扩展选项。 */
export interface AdDetectMainHarnessOptions {
  /** 为 `true` 时同时安装 `packages/cache/main/antiRaid/verificationMirror` 替身。 */
  readonly mockVerificationMirror?: boolean;
}

/** 共享主线程广告处置测试夹具暴露的替身与可变状态。 */
export interface AdDetectMainHarness {
  readonly whitelistField: IdentityFieldView<"whitelist">;
  readonly blocklistField: IdentityFieldView<"blocklist">;
  readonly temporaryAdBypassField: IdentityFieldView<"temporaryAdBypass">;
  readonly chatStates: Map<number, Partial<ChatState>>;
  readonly activeVerificationSnapshots: Map<string, unknown>;
  readonly blockedIds: Set<number>;
  readonly temporaryAdBypassIds: Set<number>;
  readonly errorLogs: unknown[][];
  readonly dispatched: RemoveBlockedMembersParams[][];
  readonly diskMessages: unknown[];
  readonly resweepRequests: number[];
  readonly releasedDedupKeys: { readonly chatId: number; readonly senderId: number }[];
  readonly blockUser: ReturnType<typeof mock<(userId: number) => boolean>>;
  readonly confirmBlocklistPersisted: ReturnType<typeof mock<() => Promise<boolean>>>;
  readonly isUserBlocked: ReturnType<typeof mock<(userId: number) => boolean>>;
  readonly trackBlockedRemoval: ReturnType<typeof mock<(params: Omit<RemoveBlockedMembersParams, "removalId">) => RemoveBlockedMembersParams>>;
  readonly dispatchBlockedRemovals: ReturnType<typeof mock<(removals: readonly RemoveBlockedMembersParams[]) => Promise<ReadonlySet<number>>>>;
  readonly requestBlocklistResweep: ReturnType<typeof mock<(chatId: number) => void>>;
  readonly clearTemporaryAdBypassActivity: ReturnType<typeof mock<(id: number) => boolean>>;
  readonly sendMessage: ReturnType<typeof mock<(params: AdDetectSendMessageMockParams) => Promise<number | undefined>>>;
  readonly deleteMessageAfter: ReturnType<typeof mock<(...args: unknown[]) => void>>;
  readonly deleteMessages: ReturnType<typeof mock<(...args: unknown[]) => Promise<boolean>>>;
  readonly muteChatMemberWithOutcome: ReturnType<typeof mock<(...args: unknown[]) => Promise<MuteChatMemberOutcome>>>;
  readonly muteChatMemberPermanentlyWithOutcome: ReturnType<typeof mock<(...args: unknown[]) => Promise<MuteChatMemberOutcome>>>;
  readonly kickChatMemberWithOutcome: ReturnType<typeof mock<(...args: unknown[]) => Promise<KickChatMemberOutcome>>>;
  readonly banChatMemberWithOutcome: ReturnType<typeof mock<(...args: unknown[]) => Promise<BanChatMemberOutcome>>>;
  readonly probeChatMembership: ReturnType<typeof mock<(...args: unknown[]) => Promise<boolean | undefined>>>;
  readonly postDiskIODiagnostic: ReturnType<typeof mock<(message: unknown) => boolean>>;
  readonly nextRemovalId: () => number;
  readonly setDiskIOInitialized: (initialized: boolean) => void;
  readonly reset: () => void;
}

/**
 * 安装主线程广告处置测试共用的模块替身并返回受控状态与复位函数。
 * 必须在动态 `import("../../packages/antiRaid/adDetect")` 之前调用。
 *
 * @param options 可选扩展模块替身开关
 * @returns 共享夹具句柄
 */
export async function installAdDetectMainHarness(
  options: AdDetectMainHarnessOptions = {}
): Promise<AdDetectMainHarness> {
  const whitelistField: IdentityFieldView<"whitelist"> = identityFieldView("whitelist");
  const blocklistField: IdentityFieldView<"blocklist"> = identityFieldView("blocklist");
  const temporaryAdBypassField: IdentityFieldView<"temporaryAdBypass"> = identityFieldView("temporaryAdBypass");
  const chatStates: Map<number, Partial<ChatState>> = new Map<number, Partial<ChatState>>();
  const activeVerificationSnapshots: Map<string, unknown> = new Map<string, unknown>();
  const blockedIds: Set<number> = new Set<number>();
  const temporaryAdBypassIds: Set<number> = new Set<number>();
  const errorLogs: unknown[][] = [];
  const dispatched: RemoveBlockedMembersParams[][] = [];
  const diskMessages: unknown[] = [];
  const resweepRequests: number[] = [];
  const releasedDedupKeys: { readonly chatId: number; readonly senderId: number }[] = [];
  let removalCounter: number = 0;
  let diskIOInitialized: boolean = false;

  const defaultBlockUser = (userId: number): boolean =>
    blockedIds.has(userId) ? false : (blockedIds.add(userId), true);
  const defaultConfirmBlocklistPersisted = async (): Promise<boolean> => true;
  const defaultIsUserBlocked = (userId: number): boolean => blockedIds.has(userId);
  const defaultTrackBlockedRemoval = (
    params: Omit<RemoveBlockedMembersParams, "removalId">
  ): RemoveBlockedMembersParams => ({
    ...params,
    removalId: ++removalCounter,
  });
  const defaultDispatchBlockedRemovals = async (
    removals: readonly RemoveBlockedMembersParams[]
  ): Promise<ReadonlySet<number>> => {
    dispatched.push([...removals]);
    return new Set(removals.map((params: RemoveBlockedMembersParams): number => params.removalId));
  };
  const defaultRequestBlocklistResweep = (chatId: number): void => {
    resweepRequests.push(chatId);
  };
  const defaultClearTemporaryAdBypassActivity = (_id: number): boolean => true;
  const defaultSendMessage = async (
    params: AdDetectSendMessageMockParams
  ): Promise<number | undefined> => {
    params.onSent?.(AD_DETECT_NOTICE_MESSAGE_ID);
    return AD_DETECT_NOTICE_MESSAGE_ID;
  };
  const defaultDeleteMessageAfter = (..._args: unknown[]): void => {};
  const defaultDeleteMessages = async (..._args: unknown[]): Promise<boolean> => true;
  const defaultMute = async (..._args: unknown[]): Promise<MuteChatMemberOutcome> => "muted";
  const defaultKick = async (..._args: unknown[]): Promise<KickChatMemberOutcome> => "kicked";
  const defaultBan = async (..._args: unknown[]): Promise<BanChatMemberOutcome> => "banned";
  const defaultProbe = async (..._args: unknown[]): Promise<boolean | undefined> => true;
  const defaultPostDiskIODiagnostic = (message: unknown): boolean => {
    diskMessages.push(message);
    return true;
  };

  const blockUser = mock(defaultBlockUser);
  const confirmBlocklistPersisted = mock(defaultConfirmBlocklistPersisted);
  const isUserBlocked = mock(defaultIsUserBlocked);
  const trackBlockedRemoval = mock(defaultTrackBlockedRemoval);
  const dispatchBlockedRemovals = mock(defaultDispatchBlockedRemovals);
  const requestBlocklistResweep = mock(defaultRequestBlocklistResweep);
  const clearTemporaryAdBypassActivity = mock(defaultClearTemporaryAdBypassActivity);
  const sendMessage = mock(defaultSendMessage);
  const deleteMessageAfter = mock(defaultDeleteMessageAfter);
  const deleteMessages = mock(defaultDeleteMessages);
  const muteChatMemberWithOutcome = mock(defaultMute);
  const muteChatMemberPermanentlyWithOutcome = mock(defaultMute);
  const kickChatMemberWithOutcome = mock(defaultKick);
  const banChatMemberWithOutcome = mock(defaultBan);
  const probeChatMembership = mock(defaultProbe);
  const postDiskIODiagnostic = mock(defaultPostDiskIODiagnostic);

  mock.module("../../packages/infra/logger", () => ({
    logger: loggerStub({
      error: (...args: unknown[]): void => {
        errorLogs.push(args);
      },
    }),
  }));
  mock.module("../../packages/config/bot", () => ({
    SUPER_ADMIN_USER_ID: 1,
    getBotConfig: (): BotConfig => ({
      timeZone: getTimeZone(),
      atmosphere: "mesugaki",
      logLevel: "operation",
      botToken: "telegram-token",
      superAdminUserId: 1,
    }),
  }));
  mock.module("../../packages/infra/identityPolicy/whitelist", () => ({
    getEffectiveWhitelistPermissions: (id: number): Readonly<WhitelistPermissions> | undefined => {
      if (id === 1) return SUPER_ADMIN_WHITELIST_PERMISSIONS;
      if (id === 100 || id === -200) return DEFAULT_WHITELIST_PERMISSIONS;
      if (id === 101) return { ...DEFAULT_WHITELIST_PERMISSIONS, isCanBypassAdDetection: false };
      if (temporaryAdBypassIds.has(id)) return TEMPORARY_AD_BYPASS_PERMISSIONS;
      return undefined;
    },
    hasPermanentWhitelistPermission: (id: number, key: string): boolean =>
      id === 1 || ((id === 100 || id === -200) && (key === "isCanBypassFloodControl" || key === "isCanBypassAdDetection")),
    hasWhitelistPermission: (id: number, key: string): boolean =>
      id === 1 ||
      ((id === 100 || id === -200 || temporaryAdBypassIds.has(id)) && key === "isCanBypassAdDetection"),
    isWhitelisted: (id: number): boolean =>
      id === 1 || id === 100 || id === 101 || id === -200,
    readEffectiveWhitelistOrBlocked: (id: number): "allowed" | "blocked" | "none" => {
      if (id === 1 || id === 100 || id === 101 || id === -200 || temporaryAdBypassIds.has(id)) {
        return "allowed";
      }
      return isUserBlocked(id) ? "blocked" : "none";
    },
  }));
  const realMessages = await import("../../packages/infra/telegram/actions/messages");
  const realMessageLifecycle = await import("../../packages/infra/telegram/actions/messageLifecycle");
  mock.module("../../packages/infra/telegram/actions/messages", () => ({
    ...realMessages,
    sendMessage,
  }));
  mock.module("../../packages/infra/telegram/actions/messageLifecycle", () => ({
    ...realMessageLifecycle,
    deleteMessageAfter,
    deleteMessages,
  }));
  mock.module("../../packages/infra/telegram", () => ({
    muteChatMemberWithOutcome,
    muteChatMemberPermanentlyWithOutcome,
    kickChatMemberWithOutcome,
    banChatMemberWithOutcome,
    probeChatMembership,
  }));
  mock.module("../../packages/infra/blocklist/membership", () => ({
    blockUser,
    confirmBlocklistPersisted,
    isUserBlocked,
    managedAdminChatIds: (chatId: number, isAdminHere: boolean): number[] => {
      const ids: number[] = isAdminHere ? [chatId] : [];
      for (const [otherChatId, state] of chatStates) {
        if (otherChatId !== chatId && isManagedAdminChat(state as ChatState)) ids.push(otherChatId);
      }
      return ids;
    },
  }));
  mock.module("../../packages/infra/identityPolicy/temporaryAdBypass", () => ({
    clearTemporaryAdBypassActivity,
    clearTemporaryAdBypassActivityOrThrow: (id: number): void => {
      if (!clearTemporaryAdBypassActivity(id)) {
        throw new Error(`Temporary ad bypass reset for identity ${id} was rejected.`);
      }
    },
    hasActiveTemporaryAdBypassAt: (id: number): boolean => temporaryAdBypassIds.has(id),
    storedTemporaryAdBypassActivities: (): ReadonlyMap<number, never> => new Map<number, never>(),
    currentTemporaryAdBypassActivity: (): null => null,
  }));
  mock.module("../../packages/infra/blocklist/outbox", () => ({
    trackBlockedRemoval,
  }));
  mock.module("../../packages/infra/blocklist/sweep", () => ({
    requestBlocklistResweep,
  }));
  if (options.mockVerificationMirror === true) {
    mock.module("../../packages/cache/main/antiRaid/verificationMirror", () => ({
      activeVerificationSnapshots,
      isActiveVerificationUser: (chatId: number, userId: number): boolean =>
        activeVerificationSnapshots.has(`${chatId}:${userId}`),
    }));
  }
  mock.module("../../packages/infra/diskIO", () => diskIOStub({
    isDiskIOInitialized: (): boolean => diskIOInitialized,
    postDiskIODiagnostic,
  }));
  mock.module("../../packages/infra/chatStateStorage", () => ({
    getChatStateCache: () => chatStates,
    getChatState: (chatId: number): Partial<ChatState> => chatStates.get(chatId) ?? chatStateOf(),
  }));
  mock.module("../../packages/infra/botAdmin", () => ({
    botCanDeleteMessagesIn: (chatId: number): boolean | undefined =>
      chatStates.get(chatId)?.botPermissions?.canDeleteMessages,
    botCanRestrictMembersIn: (chatId: number): boolean | undefined =>
      chatStates.get(chatId)?.botPermissions?.canRestrictMembers,
  }));

  function reset(): void {
    resetMemberModerationCoordinator();
    chatStates.clear();
    activeVerificationSnapshots.clear();
    blockedIds.clear();
    temporaryAdBypassIds.clear();
    errorLogs.length = 0;
    dispatched.length = 0;
    diskMessages.length = 0;
    resweepRequests.length = 0;
    releasedDedupKeys.length = 0;
    removalCounter = 0;
    diskIOInitialized = false;
    whitelistField.clear();
    blocklistField.clear();
    temporaryAdBypassField.clear();
    blockUser.mockReset();
    blockUser.mockImplementation(defaultBlockUser);
    confirmBlocklistPersisted.mockReset();
    confirmBlocklistPersisted.mockImplementation(defaultConfirmBlocklistPersisted);
    isUserBlocked.mockReset();
    isUserBlocked.mockImplementation(defaultIsUserBlocked);
    trackBlockedRemoval.mockReset();
    trackBlockedRemoval.mockImplementation(defaultTrackBlockedRemoval);
    dispatchBlockedRemovals.mockReset();
    dispatchBlockedRemovals.mockImplementation(defaultDispatchBlockedRemovals);
    requestBlocklistResweep.mockReset();
    requestBlocklistResweep.mockImplementation(defaultRequestBlocklistResweep);
    clearTemporaryAdBypassActivity.mockReset();
    clearTemporaryAdBypassActivity.mockImplementation(defaultClearTemporaryAdBypassActivity);
    sendMessage.mockReset();
    sendMessage.mockImplementation(defaultSendMessage);
    deleteMessageAfter.mockReset();
    deleteMessageAfter.mockImplementation(defaultDeleteMessageAfter);
    deleteMessages.mockReset();
    deleteMessages.mockImplementation(defaultDeleteMessages);
    muteChatMemberWithOutcome.mockReset();
    muteChatMemberWithOutcome.mockImplementation(defaultMute);
    muteChatMemberPermanentlyWithOutcome.mockReset();
    muteChatMemberPermanentlyWithOutcome.mockImplementation(defaultMute);
    kickChatMemberWithOutcome.mockReset();
    kickChatMemberWithOutcome.mockImplementation(defaultKick);
    banChatMemberWithOutcome.mockReset();
    banChatMemberWithOutcome.mockImplementation(defaultBan);
    probeChatMembership.mockReset();
    probeChatMembership.mockImplementation(defaultProbe);
    postDiskIODiagnostic.mockReset();
    postDiskIODiagnostic.mockImplementation(defaultPostDiskIODiagnostic);
  }
  beforeEach(reset);

  return {
    whitelistField,
    blocklistField,
    temporaryAdBypassField,
    chatStates,
    activeVerificationSnapshots,
    blockedIds,
    temporaryAdBypassIds,
    errorLogs,
    dispatched,
    diskMessages,
    resweepRequests,
    releasedDedupKeys,
    blockUser,
    confirmBlocklistPersisted,
    isUserBlocked,
    trackBlockedRemoval,
    dispatchBlockedRemovals,
    requestBlocklistResweep,
    clearTemporaryAdBypassActivity,
    sendMessage,
    deleteMessageAfter,
    deleteMessages,
    muteChatMemberWithOutcome,
    muteChatMemberPermanentlyWithOutcome,
    kickChatMemberWithOutcome,
    banChatMemberWithOutcome,
    probeChatMembership,
    postDiskIODiagnostic,
    nextRemovalId: (): number => ++removalCounter,
    setDiskIOInitialized: (initialized: boolean): void => {
      diskIOInitialized = initialized;
    },
    reset,
  };
}
