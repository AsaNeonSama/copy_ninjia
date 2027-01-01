/**
 * 主线程按 `(chatId, userId)` 协调成员移出（纯踢人）、封禁与显式解封的出站顺序与封禁意图租约。
 * 仅活在主线程，状态存于 `packages/cache/main/telegram.ts`，不依赖 `packages/antiRaid/`（遵循 infra 分层约束）。
 *
 * 四类成员管理动作按 Bot API 载荷严格区分：
 * - `ban`：`banChatMember` 且 `revoke_messages === true`；
 * - `basicGroupKick`：`banChatMember` 且 `revoke_messages !== true`；
 * - `supergroupKick`：`unbanChatMember` 且 `only_if_banned !== true`；
 * - `explicitUnban`：`unbanChatMember` 且 `only_if_banned === true`。
 */

import {
  memberBanIntentIdCounter,
  memberBanIntentsByRemovalId,
  memberModerationStates,
} from "../../cache/main/telegram";
import type {
  InFlightModerationHandle,
  MemberBanIntentLease,
  MemberModerationState,
  PendingPureKickHandle,
} from "../../cache/main/telegram";
import { verificationKey } from "../../libs/verificationKey";
import type {
  AcquireMemberBanIntentOptions,
  CoordinatedBanSession,
  CoordinatedExplicitUnbanSession,
  InFlightPureKickSession,
  MemberBanIntentHandle,
  MemberModerationOp,
  MemberPureKickKind,
  PendingPureKickRegistration,
  PromotePureKickToWireOptions,
  PureKickWireOutcome,
  RegisterPendingPureKickOptions,
} from "../../types/telegramModeration";
import { jobAbortReason } from "./outboundSettle";

export type {
  AcquireMemberBanIntentOptions,
  CoordinatedBanSession,
  CoordinatedExplicitUnbanSession,
  InFlightPureKickSession,
  MemberBanIntentHandle,
  MemberModerationOp,
  MemberModerationOpKind,
  MemberPureKickKind,
  PendingPureKickRegistration,
  PromotePureKickToWireOptions,
  PureKickWireOutcome,
  RegisterPendingPureKickOptions,
} from "../../types/telegramModeration";

/**
 * 解析 Bot API 方法名与载荷，识别需要按 `(chatId, userId)` 协调的四类成员管理动作。
 * 仅对数字 `chat_id` 与数字 `user_id` 生效，其余方法或非数字目标返回 null。
 * @param method Bot API 方法名。
 * @param payload Bot API 原始请求载荷。
 * @returns 识别到的成员管理动作描述符；无需协调时返回 null。
 */
export function classifyMemberModerationOp(
  method: string,
  payload: unknown
): MemberModerationOp | null {
  if (method !== "banChatMember" && method !== "unbanChatMember") return null;
  if (typeof payload !== "object" || payload === null) return null;
  if (!("chat_id" in payload) || !("user_id" in payload)) return null;
  const chatId: unknown = payload.chat_id;
  const userId: unknown = payload.user_id;
  if (typeof chatId !== "number" || typeof userId !== "number") return null;
  if (method === "banChatMember") {
    const revokeMessages: boolean =
      "revoke_messages" in payload && payload.revoke_messages === true;
    return { chatId, userId, kind: revokeMessages ? "ban" : "basicGroupKick" };
  }
  const onlyIfBanned: boolean =
    "only_if_banned" in payload && payload.only_if_banned === true;
  return { chatId, userId, kind: onlyIfBanned ? "explicitUnban" : "supergroupKick" };
}

/**
 * 读取或按需创建 `(chatId, userId)` 的协调状态条目。
 * @param chatId 目标群聊 ID。
 * @param userId 目标成员用户 ID。
 * @returns 对应的成员管理协调状态。
 */
function getOrCreateModerationState(chatId: number, userId: number): MemberModerationState {
  const key: string = verificationKey(chatId, userId);
  let state: MemberModerationState | undefined = memberModerationStates.get(key);
  if (state === undefined) {
    state = {
      chatId,
      userId,
      banIntents: new Set(),
      pendingPureKicks: new Set(),
      inFlightPureKicks: new Set(),
      inFlightBans: new Set(),
      inFlightExplicitUnbans: new Set(),
      explicitUnbanEpoch: 0,
      ambiguousSupergroupKick: false,
    };
    memberModerationStates.set(key, state);
  }
  return state;
}

/**
 * 从 `memberBanIntentsByRemovalId` 二级索引摘除单条租约。
 * @param lease 待摘除的封禁意图租约。
 */
function detachLeaseFromRemovalIndex(lease: MemberBanIntentLease): void {
  if (lease.removalId === undefined) return;
  const bucket: Set<MemberBanIntentLease> | undefined =
    memberBanIntentsByRemovalId.get(lease.removalId);
  if (bucket === undefined) return;
  bucket.delete(lease);
  if (bucket.size === 0) memberBanIntentsByRemovalId.delete(lease.removalId);
}

/**
 * 回收协调条目上活性谓词已返回 false 的过期封禁意图租约。
 * @param state 待检查的成员管理协调状态。
 */
function pruneInactiveBanIntents(state: MemberModerationState): void {
  for (const lease of state.banIntents) {
    if (lease.isStillActive !== undefined && !lease.isStillActive()) {
      state.banIntents.delete(lease);
      detachLeaseFromRemovalIndex(lease);
    }
  }
}

/**
 * 若协调条目全部租约与在途句柄均已排空，则立即从 `memberModerationStates` 删除以防内存残留。
 * @param key 验证键（`chatId:userId`）。
 * @param state 待检查的成员管理协调状态。
 */
function cleanupModerationStateIfIdle(key: string, state: MemberModerationState): void {
  pruneInactiveBanIntents(state);
  if (
    state.banIntents.size === 0 &&
    state.pendingPureKicks.size === 0 &&
    state.inFlightPureKicks.size === 0 &&
    state.inFlightBans.size === 0 &&
    state.inFlightExplicitUnbans.size === 0
  ) {
    memberModerationStates.delete(key);
  }
}

/**
 * 同步取消目标协调条目中所有尚未发往网络层的纯踢人任务。
 * @param state 目标成员管理协调状态。
 */
function cancelAllPendingPureKicks(state: MemberModerationState): void {
  if (state.pendingPureKicks.size === 0) return;
  const pending: PendingPureKickHandle[] = [...state.pendingPureKicks];
  state.pendingPureKicks.clear();
  for (const handle of pending) {
    handle.cancel();
  }
}

/** 新建在途动作句柄与其幂等结算回调。 */
interface CreatedInFlightHandle {
  /** 登记进状态表的在途动作句柄。 */
  readonly handle: InFlightModerationHandle;
  /** 幂等结算该句柄并唤醒等待者的回调。 */
  readonly resolveSettled: () => void;
}

/**
 * 构造一个可手动结算的在途动作句柄。
 * @param pureKickKind 纯踢人动作分类；封禁或显式解封时省略。
 * @returns 句柄本体与幂等结算回调。
 */
function createInFlightHandle(
  pureKickKind?: MemberPureKickKind
): CreatedInFlightHandle {
  let resolveSettled!: () => void;
  const settled: Promise<void> = new Promise<void>((resolve: () => void): void => {
    resolveSettled = resolve;
  });
  return {
    handle: { settled, pureKickKind, ambiguous: false },
    resolveSettled,
  };
}

/**
 * 等待一组已快照的在途动作全部结算，同时支持调用方 `AbortSignal` 立即中断等待并移除监听器。
 * @param targets 待等待的在途动作句柄快照。
 * @param signal 调用方与出站生命周期合并后的取消信号。
 */
async function awaitSettlementOrAbort(
  targets: readonly InFlightModerationHandle[],
  signal: AbortSignal
): Promise<void> {
  if (targets.length === 0) return;
  if (signal.aborted) throw jobAbortReason(signal);
  const allSettled: Promise<PromiseSettledResult<void>[]> = Promise.allSettled(
    targets.map((target: InFlightModerationHandle): Promise<void> => target.settled)
  );
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((
      resolve: () => void,
      reject: (reason?: unknown) => void
    ): void => {
      onAbort = (): void => reject(jobAbortReason(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      void allSettled.then((): void => resolve());
    });
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * 登记一条 `(chatId, userId)` 封禁意图租约，并同步取消尚未发往网络层的同成员纯踢人。
 * @param options 群聊 ID、成员 ID 及可选的 outbox 任务编号与活性谓词。
 * @returns 幂等的租约释放句柄。
 */
export function acquireMemberBanIntent({
  chatId,
  userId,
  removalId,
  isStillActive,
}: AcquireMemberBanIntentOptions): MemberBanIntentHandle {
  const key: string = verificationKey(chatId, userId);
  const state: MemberModerationState = getOrCreateModerationState(chatId, userId);
  memberBanIntentIdCounter.current += 1;
  const lease: MemberBanIntentLease = {
    id: memberBanIntentIdCounter.current,
    chatId,
    userId,
    removalId,
    isStillActive,
  };
  state.banIntents.add(lease);
  if (removalId !== undefined) {
    let bucket: Set<MemberBanIntentLease> | undefined =
      memberBanIntentsByRemovalId.get(removalId);
    if (bucket === undefined) {
      bucket = new Set();
      memberBanIntentsByRemovalId.set(removalId, bucket);
    }
    bucket.add(lease);
  }
  cancelAllPendingPureKicks(state);
  let released: boolean = false;
  return {
    release: (): void => {
      if (released) return;
      released = true;
      detachLeaseFromRemovalIndex(lease);
      const current: MemberModerationState | undefined = memberModerationStates.get(key);
      if (current === undefined) return;
      current.banIntents.delete(lease);
      cleanupModerationStateIfIdle(key, current);
    },
  };
}

/**
 * 释放关联到指定黑名单 outbox 任务编号 `removalId` 的全部交接封禁意图租约。
 * @param removalId 已结算或已取消的黑名单移除任务编号。
 */
export function releaseMemberBanIntentByRemovalId(removalId: number): void {
  const bucket: Set<MemberBanIntentLease> | undefined =
    memberBanIntentsByRemovalId.get(removalId);
  if (bucket === undefined) return;
  const leases: MemberBanIntentLease[] = [...bucket];
  memberBanIntentsByRemovalId.delete(removalId);
  for (const lease of leases) {
    const key: string = verificationKey(lease.chatId, lease.userId);
    const state: MemberModerationState | undefined = memberModerationStates.get(key);
    if (state === undefined) continue;
    state.banIntents.delete(lease);
    cleanupModerationStateIfIdle(key, state);
  }
}

/**
 * 群停管或失去管理员权限时释放该群下所有绑定 `removalId` 的交接封禁意图租约。
 * @param chatId 目标群聊 ID。
 */
export function releaseMemberBanIntentsForChat(chatId: number): void {
  for (const [key, state] of memberModerationStates) {
    if (state.chatId !== chatId) continue;
    for (const lease of state.banIntents) {
      if (lease.removalId === undefined) continue;
      state.banIntents.delete(lease);
      detachLeaseFromRemovalIndex(lease);
    }
    cleanupModerationStateIfIdle(key, state);
  }
}

/** 停机终止 Anti-Raid 运行时清理全部交接封禁意图租约。 */
export function clearAllMemberBanIntents(): void {
  for (const [key, state] of memberModerationStates) {
    for (const lease of state.banIntents) {
      detachLeaseFromRemovalIndex(lease);
    }
    state.banIntents.clear();
    cleanupModerationStateIfIdle(key, state);
  }
  memberBanIntentsByRemovalId.clear();
}

/**
 * 判断 `(chatId, userId)` 当前是否受活跃封禁意图或在途封禁保护（纯踢人须被拦截）。
 * @param chatId 目标群聊 ID。
 * @param userId 目标成员用户 ID。
 * @returns 存在活跃封禁意图或在途封禁时返回 true，否则返回 false。
 */
export function shouldSuppressPureKick(chatId: number, userId: number): boolean {
  const key: string = verificationKey(chatId, userId);
  const state: MemberModerationState | undefined = memberModerationStates.get(key);
  if (state === undefined) return false;
  pruneInactiveBanIntents(state);
  const suppressed: boolean = state.banIntents.size > 0 || state.inFlightBans.size > 0;
  if (!suppressed) cleanupModerationStateIfIdle(key, state);
  return suppressed;
}

/**
 * 为尚未发往网络层的纯踢人登记取消句柄；若此时已受封禁意图或在途封禁抑制则返回 null。
 * @param options 群聊 ID、成员 ID 与立即取消回调。
 * @returns 成功登记时返回句柄；已被封禁抑制时返回 null。
 */
export function registerPendingPureKick({
  chatId,
  userId,
  cancel,
}: RegisterPendingPureKickOptions): PendingPureKickRegistration | null {
  if (shouldSuppressPureKick(chatId, userId)) return null;
  const key: string = verificationKey(chatId, userId);
  const state: MemberModerationState = getOrCreateModerationState(chatId, userId);
  const handle: PendingPureKickHandle = { cancel };
  state.pendingPureKicks.add(handle);
  let active: boolean = true;
  return {
    handle,
    unregister: (): void => {
      if (!active) return;
      active = false;
      const current: MemberModerationState | undefined = memberModerationStates.get(key);
      if (current === undefined) return;
      current.pendingPureKicks.delete(handle);
      cleanupModerationStateIfIdle(key, current);
    },
  };
}

/**
 * 在纯踢人真正发起底层 HTTP 请求前同步复核封禁抑制并从待发集合升级为在途集合。
 * @param options 目标成员、纯踢人分类与先前持有的待发句柄。
 * @returns 允许发出时返回在途结算句柄；已被封禁抑制时返回 null。
 */
export function promotePureKickToWire({
  chatId,
  userId,
  kind,
  registration,
}: PromotePureKickToWireOptions): InFlightPureKickSession | null {
  registration?.unregister();
  if (shouldSuppressPureKick(chatId, userId)) return null;
  const key: string = verificationKey(chatId, userId);
  const state: MemberModerationState = getOrCreateModerationState(chatId, userId);
  const created: CreatedInFlightHandle = createInFlightHandle(kind);
  state.inFlightPureKicks.add(created.handle);
  let settled: boolean = false;
  return {
    settle: (outcome: PureKickWireOutcome): void => {
      if (settled) return;
      settled = true;
      if (outcome === "ambiguous" && kind === "supergroupKick") {
        created.handle.ambiguous = true;
        if (state.banIntents.size > 0 || state.inFlightBans.size > 0) {
          state.ambiguousSupergroupKick = true;
        }
      }
      state.inFlightPureKicks.delete(created.handle);
      created.resolveSettled();
      cleanupModerationStateIfIdle(key, state);
    },
  };
}

/**
 * 为一次封禁请求建立协调会话：立即取消同成员所有待发纯踢人，并快照须先等待结算的在途纯踢人、
 * 显式解封与先前封禁，确保封禁在底层执行顺序中落到最后。
 * @param chatId 目标群聊 ID。
 * @param userId 目标成员用户 ID。
 * @returns 封禁协调会话句柄。
 */
export function beginCoordinatedBan(
  chatId: number,
  userId: number
): CoordinatedBanSession {
  const key: string = verificationKey(chatId, userId);
  const state: MemberModerationState = getOrCreateModerationState(chatId, userId);
  cancelAllPendingPureKicks(state);
  const unbanEpochAtStart: number = state.explicitUnbanEpoch;
  const priorAmbiguousSupergroupKick: boolean = state.ambiguousSupergroupKick;
  const waitTargets: readonly InFlightModerationHandle[] = [
    ...state.inFlightPureKicks,
    ...state.inFlightExplicitUnbans,
    ...state.inFlightBans,
  ];
  const created: CreatedInFlightHandle = createInFlightHandle();
  state.inFlightBans.add(created.handle);
  let finished: boolean = false;
  return {
    hasPriorWork: waitTargets.length > 0,
    priorAmbiguousSupergroupKick,
    waitForPrior: async (signal: AbortSignal): Promise<boolean> => {
      await awaitSettlementOrAbort(waitTargets, signal);
      let hadAmbiguous: boolean = priorAmbiguousSupergroupKick || state.ambiguousSupergroupKick;
      if (!hadAmbiguous) {
        for (const target of waitTargets) {
          if (target.pureKickKind === "supergroupKick" && target.ambiguous) {
            hadAmbiguous = true;
            break;
          }
        }
      }
      return hadAmbiguous;
    },
    isSupersededByExplicitUnban: (): boolean => state.explicitUnbanEpoch !== unbanEpochAtStart,
    clearAmbiguousSupergroupKick: (): void => {
      if (state.explicitUnbanEpoch === unbanEpochAtStart) {
        state.ambiguousSupergroupKick = false;
      }
    },
    finish: (): void => {
      if (finished) return;
      finished = true;
      state.inFlightBans.delete(created.handle);
      created.resolveSettled();
      cleanupModerationStateIfIdle(key, state);
    },
  };
}

/**
 * 为一次显式解封（`only_if_banned: true`）建立协调会话：立即推进解封纪元、清除同成员所有封禁意图租约，
 * 并快照当前在途封禁以串行排在其后执行。
 * @param chatId 目标群聊 ID。
 * @param userId 目标成员用户 ID。
 * @returns 显式解封协调会话句柄。
 */
export function beginCoordinatedExplicitUnban(
  chatId: number,
  userId: number
): CoordinatedExplicitUnbanSession {
  const key: string = verificationKey(chatId, userId);
  const state: MemberModerationState = getOrCreateModerationState(chatId, userId);
  state.explicitUnbanEpoch += 1;
  state.ambiguousSupergroupKick = false;
  for (const lease of state.banIntents) {
    detachLeaseFromRemovalIndex(lease);
  }
  state.banIntents.clear();
  const waitTargets: readonly InFlightModerationHandle[] = [...state.inFlightBans];
  const created: CreatedInFlightHandle = createInFlightHandle();
  state.inFlightExplicitUnbans.add(created.handle);
  let finished: boolean = false;
  return {
    hasPriorWork: waitTargets.length > 0,
    waitForPrior: async (signal: AbortSignal): Promise<void> => {
      await awaitSettlementOrAbort(waitTargets, signal);
    },
    finish: (): void => {
      if (finished) return;
      finished = true;
      state.inFlightExplicitUnbans.delete(created.handle);
      created.resolveSettled();
      cleanupModerationStateIfIdle(key, state);
    },
  };
}

/** 测试复位用：清空全部成员管理协调表与租约序号。 */
export function resetMemberModerationCoordinator(): void {
  memberModerationStates.clear();
  memberBanIntentsByRemovalId.clear();
  memberBanIntentIdCounter.current = 0;
}
