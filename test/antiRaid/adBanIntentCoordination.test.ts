/**
 * 业务侧集成测试：验证 `adDetect.ts`、`adPunishment.ts` 与 `workerBridge/events.ts`
 * 在 `banChat`、`blockGlobal` 交接与 `kick` 处罚路径上的封禁意图租约生命周期与释放顺序。
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { chatIsSupergroupById } from "../../packages/cache/main/antiRaid/chatKind";
import {
  adDetectDedupReleaserHolder,
  verificationSessionCloserHolder,
} from "../../packages/cache/main/antiRaid/adDisposal";
import {
  blockedMemberRemoverHolder,
  pendingBlockedRemovals,
} from "../../packages/cache/main/blocklist";
import {
  memberBanIntentsByRemovalId,
  memberModerationStates,
} from "../../packages/cache/main/telegram";
import {
  releaseMemberBanIntentByRemovalId,
  releaseMemberBanIntentsForChat,
  shouldSuppressPureKick,
} from "../../packages/infra/telegram/memberModerationCoordinator";
import type { AdDetectedEvent } from "../../packages/types/antiRaid/adDetect";
import type { RemoveBlockedMembersParams } from "../../packages/types/blocklist";
import type { AdDetectPunishment } from "../../packages/types/config";
import { botPermissions } from "../helpers/botPermissions";
import { chatStateOf } from "../helpers/chatState";
import { installAdDetectMainHarness } from "../helpers/adDetectMainHarness";

const CHAT_ID: number = -1001;
const OTHER_CHAT_ID: number = -1002;
const USER_ID: number = 777;

const harness = await installAdDetectMainHarness();

let activePunishment: AdDetectPunishment = { kind: "kick", blockScope: "global" };
const adDetectConfigModule = await import("../../packages/config/adDetectConfig");
const { mock } = await import("bun:test");
mock.module("../../packages/config/adDetectConfig", () => ({
  ...adDetectConfigModule,
  currentAdDetectPunishment: (): AdDetectPunishment => activePunishment,
}));

const { drainAdDisposals, handleAdDetected } = await import("../../packages/antiRaid/adDetect");

function adEvent(overrides: Partial<AdDetectedEvent> = {}): AdDetectedEvent {
  return {
    type: "adDetected",
    chatId: CHAT_ID,
    senderId: USER_ID,
    isChannel: false,
    label: "广告测试号",
    reason: "广告推广",
    messages: [],
    deleteMessageIds: [10],
    meta: { firstName: "广告测试号", lastName: "", username: "" },
    ...overrides,
  };
}

beforeEach((): void => {
  harness.reset();
  pendingBlockedRemovals.clear();
  chatIsSupergroupById.clear();
  chatIsSupergroupById.set(CHAT_ID, true);
  chatIsSupergroupById.set(OTHER_CHAT_ID, true);
  activePunishment = { kind: "kick", blockScope: "global" };
  blockedMemberRemoverHolder.current = harness.dispatchBlockedRemovals;
  adDetectDedupReleaserHolder.current = (chatId: number, senderId: number): void => {
    harness.releasedDedupKeys.push({ chatId, senderId });
  };
  verificationSessionCloserHolder.current = null;
  harness.chatStates.set(CHAT_ID, chatStateOf({
    isInitEnabled: true,
    isAdDetectEnabled: true,
    botPermissions: botPermissions({
      isAdministrator: true,
      canDeleteMessages: true,
      canRestrictMembers: true,
    }),
  }));
  harness.chatStates.set(OTHER_CHAT_ID, chatStateOf({
    isInitEnabled: true,
    isAdDetectEnabled: false,
    botPermissions: botPermissions({
      isAdministrator: true,
      canDeleteMessages: true,
      canRestrictMembers: true,
    }),
  }));
});

describe("广告处置封禁意图租约生命周期", (): void => {
  test("banChat 在 closeVerificationSession 与 banChatMemberWithOutcome 之前即持有封禁意图，结算后清零", async (): Promise<void> => {
    activePunishment = { kind: "kick", blockScope: "chat" };
    let suppressedAtClose: boolean = false;
    let suppressedAtBan: boolean = false;

    verificationSessionCloserHolder.current = (chatId: number, userId: number): void => {
      suppressedAtClose = shouldSuppressPureKick(chatId, userId);
    };
    harness.banChatMemberWithOutcome.mockImplementationOnce(async (): Promise<"banned"> => {
      suppressedAtBan = shouldSuppressPureKick(CHAT_ID, USER_ID);
      return "banned";
    });

    handleAdDetected(adEvent());
    await drainAdDisposals(1_000);

    expect(suppressedAtClose).toBeTrue();
    expect(suppressedAtBan).toBeTrue();
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID)).toBeFalse();
    expect(memberModerationStates.size).toBe(0);
  });

  test("blockGlobal 交接按 removalId 保持各群封禁意图，并在回执或 outbox 取消后彻底释放", async (): Promise<void> => {
    activePunishment = { kind: "kick", blockScope: "global" };
    let suppressedAtClose: boolean = false;
    verificationSessionCloserHolder.current = (chatId: number, userId: number): void => {
      suppressedAtClose = shouldSuppressPureKick(chatId, userId);
    };

    // 同步把 trackBlockedRemoval 写入真实 pendingBlockedRemovals 以验证活性谓词与 outbox 取消联动。
    harness.trackBlockedRemoval.mockImplementation((
      params: Omit<RemoveBlockedMembersParams, "removalId">
    ): RemoveBlockedMembersParams => {
      const removalId: number = harness.nextRemovalId();
      const tracked: RemoveBlockedMembersParams = { ...params, removalId };
      pendingBlockedRemovals.set(removalId, {
        params: {
          chatId: tracked.chatId,
          userIds: [...tracked.userIds],
          probeMembership: false,
          removalId,
        },
        createdAt: Date.now(),
        attempts: 0,
        lastFailure: null,
      });
      return tracked;
    });

    handleAdDetected(adEvent());
    await drainAdDisposals(1_000);

    expect(suppressedAtClose).toBeTrue();
    expect(harness.dispatched).toHaveLength(1);
    const removals: readonly RemoveBlockedMembersParams[] = harness.dispatched[0]!;
    expect(removals).toHaveLength(2);
    const triggerRemoval: RemoveBlockedMembersParams = removals.find(
      (item: RemoveBlockedMembersParams): boolean => item.chatId === CHAT_ID
    )!;
    const otherRemoval: RemoveBlockedMembersParams = removals.find(
      (item: RemoveBlockedMembersParams): boolean => item.chatId === OTHER_CHAT_ID
    )!;

    // 交接后两群都保持封禁意图租约，保护 Worker 异步执行封禁期间不被纯踢人插队。
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID)).toBeTrue();
    expect(shouldSuppressPureKick(OTHER_CHAT_ID, USER_ID)).toBeTrue();
    expect(memberBanIntentsByRemovalId.has(triggerRemoval.removalId)).toBeTrue();
    expect(memberBanIntentsByRemovalId.has(otherRemoval.removalId)).toBeTrue();

    // 触发群收到 blockedMembersRemoved 回执 -> 释放触发群租约，其它群仍受保护。
    releaseMemberBanIntentByRemovalId(triggerRemoval.removalId);
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID)).toBeFalse();
    expect(shouldSuppressPureKick(OTHER_CHAT_ID, USER_ID)).toBeTrue();

    // 另一群模拟 forgetUserBlocklistRemovals（从 pendingBlockedRemovals 删除该条目）-> 活性谓词自动回收。
    pendingBlockedRemovals.delete(otherRemoval.removalId);
    expect(shouldSuppressPureKick(OTHER_CHAT_ID, USER_ID)).toBeFalse();
    expect(memberModerationStates.size).toBe(0);
    expect(memberBanIntentsByRemovalId.size).toBe(0);
  });

  test("blockGlobal 交接租约也可通过群级清理（teardown / 失权）释放", async (): Promise<void> => {
    activePunishment = { kind: "kick", blockScope: "global" };
    handleAdDetected(adEvent());
    await drainAdDisposals(1_000);

    expect(shouldSuppressPureKick(CHAT_ID, USER_ID)).toBeTrue();
    expect(shouldSuppressPureKick(OTHER_CHAT_ID, USER_ID)).toBeTrue();

    releaseMemberBanIntentsForChat(CHAT_ID);
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID)).toBeFalse();
    expect(shouldSuppressPureKick(OTHER_CHAT_ID, USER_ID)).toBeTrue();

    releaseMemberBanIntentsForChat(OTHER_CHAT_ID);
    expect(memberModerationStates.size).toBe(0);
    expect(memberBanIntentsByRemovalId.size).toBe(0);
  });

  test("kick 处罚不登记封禁意图，不抑制广告处置自身的只踢不封动作", async (): Promise<void> => {
    activePunishment = { kind: "kick", blockScope: null };
    let suppressedAtClose: boolean = true;
    let suppressedAtKick: boolean = true;

    verificationSessionCloserHolder.current = (chatId: number, userId: number): void => {
      suppressedAtClose = shouldSuppressPureKick(chatId, userId);
    };
    harness.kickChatMemberWithOutcome.mockImplementationOnce(async (): Promise<"kicked"> => {
      suppressedAtKick = shouldSuppressPureKick(CHAT_ID, USER_ID);
      return "kicked";
    });

    handleAdDetected(adEvent());
    await drainAdDisposals(1_000);

    expect(suppressedAtClose).toBeFalse();
    expect(suppressedAtKick).toBeFalse();
    expect(harness.kickChatMemberWithOutcome).toHaveBeenCalledTimes(1);
    expect(memberModerationStates.size).toBe(0);
  });
});
