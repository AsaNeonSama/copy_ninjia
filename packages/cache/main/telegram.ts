/** owner: main。Telegram 客户端初始化状态与按类别限流退避队列（packages/infra/telegram/outboundGate.ts）。 */

import type { FlushWaiter } from "../../types/lifecycle";
import type {
  TelegramOutboundJob,
  TelegramRetryCategory,
  TelegramRetryLane,
} from "../../types/telegramOutbound";

/**
 * 构造初始状态的 Telegram 限流退避车道。
 *
 * @returns 初始空闲状态的限流退避车道
 */
export function createRetryLane(): TelegramRetryLane {
  return {
    head: null,
    tail: null,
    activeCount: 0,
    pendingCount: 0,
    retryAt: 0,
    retryTimer: null,
    recoveryLimit: 1,
    recoveryActive: 0,
    recovering: false,
  };
}

/** Telegram 客户端 transformer 是否已安装的标记：首次初始化客户端时写入 true，不清理、不淘汰，单例布尔值，进程重启后从 false 开始。 */
export const telegramClientInitialization: { current: boolean } = { current: false };

/** Telegram 出站请求准入开关：initTelegramOutbound 写入 true，停机排空时 quiesceTelegramOutbound 重置为 false；单例布尔值，进程重启后从 true 开始。 */
export const telegramOutboundAccepting: { current: boolean } = { current: true };

/** Telegram 出站统一取消控制器：initTelegramOutbound 替换为新实例，停机排空超时时中止在途请求与退避重试；单例对象，进程重启后重新创建。 */
export const telegramOutboundAbortController: { current: AbortController } = {
  current: new AbortController(),
};

/**
 * Telegram 出站限流退避门控状态：
 * - activeJobs 在请求启动时登记，结算或取消时移除；
 * - 收到 Telegram 限流响应时，该请求与同类别后续请求进入对应类别的 lanes 侵入式 FIFO 排队，到期重试结算或调用方取消（含 Worker 代际失效）时摘除；
 * - 全类别排队总数上限为 TELEGRAM_429_RETRY_QUEUE_MAX，满额拒绝新入队且不淘汰在途项；drainWaiters 在停机排空时登记并在归零或超时时结算清空；进程重启后从空状态开始。
 */
export const telegramOutboundGateState: {
  activeCount: number;
  retryPendingCount: number;
  nextAdmissionSeq: number;
  aborting: boolean;
  readonly activeJobs: Set<TelegramOutboundJob>;
  readonly lanes: Readonly<Record<TelegramRetryCategory, TelegramRetryLane>>;
  readonly drainWaiters: Set<FlushWaiter>;
} = {
  activeCount: 0,
  retryPendingCount: 0,
  nextAdmissionSeq: 0,
  aborting: false,
  activeJobs: new Set(),
  lanes: {
    message: createRetryLane(),
    inline: createRetryLane(),
    download: createRetryLane(),
    externalFetch: createRetryLane(),
    kick: createRetryLane(),
    query: createRetryLane(),
    restrict: createRetryLane(),
    delete: createRetryLane(),
    chatAction: createRetryLane(),
    reaction: createRetryLane(),
    callback: createRetryLane(),
    edit: createRetryLane(),
    profile: createRetryLane(),
    management: createRetryLane(),
    other: createRetryLane(),
  },
  drainWaiters: new Set(),
};

/** 某条在 `(chatId, userId)` 上生效的封禁意图租约。 */
export interface MemberBanIntentLease {
  /** 租约唯一单调序号。 */
  readonly id: number;
  /** 目标群聊 ID。 */
  readonly chatId: number;
  /** 目标成员用户 ID。 */
  readonly userId: number;
  /** 可选关联的黑名单移除 outbox 任务编号；非 outbox 交接租约时为 undefined。 */
  readonly removalId: number | undefined;
  /** 可选活性谓词；返回 false 时视作对应 outbox 任务已失效并自动回收租约。 */
  readonly isStillActive: (() => boolean) | undefined;
}

/** 尚未落到真实 HTTP 请求层（在队首前、429 排队或 `beforeRetry` 探测中）的纯踢人句柄。 */
export interface PendingPureKickHandle {
  /** 封禁意图生效或封禁到达时立即取消该纯踢人并按前置条件失效结算。 */
  readonly cancel: () => void;
}

/** 已发出底层请求或正在协调队列中执行的单次成员管理动作句柄。 */
export interface InFlightModerationHandle {
  /** 该动作结算后兑现的 Promise（永远 resolve，不 reject）。 */
  readonly settled: Promise<void>;
  /** 仅纯踢人使用：区分普通群与超级群纯踢人。 */
  readonly pureKickKind?: "basicGroupKick" | "supergroupKick";
  /** 仅超级群纯踢人使用：底层网络调用是否以不确定结局（超时/断连/取消/5xx）结束。 */
  ambiguous: boolean;
}

/** 主线程按 `(chatId, userId)` 维护的验证踢人、广告封禁与显式解封协调状态。 */
export interface MemberModerationState {
  /** 目标群聊 ID。 */
  readonly chatId: number;
  /** 目标成员用户 ID。 */
  readonly userId: number;
  /** 当前仍生效的封禁意图租约集合（本群封禁临界区与全局封禁 outbox 交接共用）。 */
  readonly banIntents: Set<MemberBanIntentLease>;
  /** 尚未发出底层 HTTP 请求的纯踢人句柄集合；封禁意图激活时同步取消。 */
  readonly pendingPureKicks: Set<PendingPureKickHandle>;
  /** 已发出底层 HTTP 请求、尚待网络结算的纯踢人句柄集合；封禁须等待其结算后再发送。 */
  readonly inFlightPureKicks: Set<InFlightModerationHandle>;
  /** 当前在途的封禁动作句柄集合；显式解封须串行排在其后。 */
  readonly inFlightBans: Set<InFlightModerationHandle>;
  /** 当前在途的显式解封动作句柄集合；新到达的封禁须串行排在其后。 */
  readonly inFlightExplicitUnbans: Set<InFlightModerationHandle>;
  /** 每次显式解封到达时递增的纪元号；封禁在补偿前核对此值，避免解封后被旧封禁重试翻回封禁。 */
  explicitUnbanEpoch: number;
  /** 当前是否观测到尚未经封禁复查结清的不确定超级群纯踢人。 */
  ambiguousSupergroupKick: boolean;
}

/**
 * 主线程按 `verificationKey(chatId, userId)` 维护的成员移出/封禁/解封出站协调表
 * （`packages/infra/telegram/memberModerationCoordinator.ts`）。
 * 填充：登记封禁意图或有纯踢人/封禁/显式解封进入主线程出站闸时按需建键。
 * 清理：全部集合清空（无活跃租约、无待发/在途纯踢人、无在途封禁与解封）时立即删键；
 * `resetMemberModerationCoordinator` 在测试复位时整表清空。
 * 重建与容量：仅活在主线程内存，进程重启后从空表开始；容量受当前并发处置与活跃 outbox 交接数约束，不设淘汰。
 */
export const memberModerationStates: Map<string, MemberModerationState> = new Map();

/**
 * 黑名单 outbox 交接封禁意图的二级索引（`removalId` -> 对应的封禁意图租约集合）。
 * 填充：`acquireMemberBanIntent` 传入 `removalId` 时写入。
 * 清理：对应 `blockedMembersRemoved` 结算、`releaseMemberBanIntentByRemovalId`、群停管、
 * 显式解封取代或租约活性谓词返回 false 时删除；`resetMemberModerationCoordinator` 清空。
 * 重建与容量：仅活在主线程内存，进程重启后从空表开始；容量受 `BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES` 约束。
 */
export const memberBanIntentsByRemovalId: Map<number, Set<MemberBanIntentLease>> = new Map();

/**
 * 成员封禁意图租约的单调发号器。
 * 填充：每次 `acquireMemberBanIntent` 递增写入；清理：仅在测试复位时归零；进程重启后从 0 开始；容量固定为单个数值 holder。
 */
export const memberBanIntentIdCounter: { current: number } = { current: 0 };
