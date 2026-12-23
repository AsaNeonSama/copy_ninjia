import type { ChatPermissions } from "grammy/types";
import type { LockdownPhase } from "../chatState";

/**
 * 每个阶段都携带的封锁公告记账（判别联合，编译期排除 `announced` 与 `announcementMessageId` 的非法组合）。
 *
 * announced：本次锁定有没有真的在群里公告过。公告在进入 APPLYING 占位的同一刻发出；
 * 它同时决定解除时发不发解锁公告：加锁调用失败后的补偿对账（applyResult(!ok)）在公告
 * 没发出去时，恢复成功不发「限制解除」。该字段随状态持久化。
 *
 * announcementPending：这一轮有一次公告在途或待发（结果以 announcementResult
 * 回投）。只活在内存里；已公告（`announced: true`）时恒为 `false`。
 *
 * announcementMessageId：公告消息 ID，与 `announced: true` 同时成立（落盘恢复由
 * `database/codec/chatState.ts` 校验）；解除封锁时按它删除，随状态持久化。未公告时恒为 `undefined`。
 */
export type LockdownAnnouncement =
  | {
    readonly announced: false;
    readonly announcementPending: boolean;
    readonly announcementMessageId: undefined;
  }
  | {
    readonly announced: true;
    readonly announcementPending: false;
    readonly announcementMessageId: number;
  };

/** 尚在读取原权限、没有形成可持久化 intent 的同步占位专有字段。 */
interface LockdownPreparingFields {
  readonly kind: "applying";
  readonly stage: "preparing";
}

/** 尚在读取原权限、没有形成可持久化 intent 的同步占位。 */
export type LockdownPreparingState = LockdownPreparingFields & LockdownAnnouncement;

/** 已取得原权限并形成完整 intent 的专有字段。 */
interface LockdownPreparedFields {
  readonly kind: "applying";
  readonly stage: "prepared";
  readonly originalPermissions: Readonly<ChatPermissions>;
  readonly intentId: number;
  /**
   * 本轮已派发 commitApply，重复落盘回执不得再次派发。
   * 任务可能仍在串行链或权限查询中；该标志不代表 Telegram 已提交。
   * 持久化失败按可能在途处理，保留恢复责任；取消后的任务在写入前复核身份。
   * 只活在内存里；接管一份已确认落盘的 intent 时随 commitApply 一起置位。
   */
  readonly commitStarted: boolean;
}

/** 已取得原权限并形成完整 intent，等待落盘回执或 Telegram 写入结果。 */
export type LockdownPreparedState = LockdownPreparedFields & LockdownAnnouncement;

/** 私密模式已生效的专有字段。 */
interface LockdownActiveFields {
  readonly kind: "active";
  readonly originalPermissions: Readonly<ChatPermissions>;
  readonly intentId: number;
}

/** 私密模式已生效，等待恢复计时器到期或显式解除。 */
export type LockdownActiveState = LockdownActiveFields & LockdownAnnouncement;

/** 正在把群权限恢复为进入私密模式前原权限的专有字段。 */
interface LockdownRestoringFields {
  readonly kind: "restoring";
  readonly originalPermissions: Readonly<ChatPermissions>;
  readonly intentId: number;
  /** true 时只等本阶段落盘回执，回执到达后恰好启动一次恢复。 */
  readonly restoreAfterPersist: boolean;
  /** 恢复成功时解锁公告用哪句文案；只活在内存里，见 LockdownRestoreReason。 */
  readonly restoreReason: LockdownRestoreReason;
}

/** 正在把群权限恢复为进入私密模式前的原权限。 */
export type LockdownRestoringState = LockdownRestoringFields & LockdownAnnouncement;

/** 私密模式（群锁定）状态机的非空闲状态联合。 */
export type LockdownState =
  | LockdownPreparingState
  | LockdownPreparedState
  | LockdownActiveState
  | LockdownRestoringState;

/**
 * 进入 RESTORING 的原因：`expired` 为本轮到期，`lifted` 为到期前恢复（主动解除、加锁结果不确定后的补偿、
 * 落盘失败）。不随状态持久化；接管落盘的 RESTORING 时原因未知，按 `lifted` 处理。
 */
export type LockdownRestoreReason = "expired" | "lifted";

/** 驱动私密模式状态机（packages/states/lockdown.ts）转移的输入事件联合。 */
export type LockdownMachineEvent =
  | { readonly type: "thresholdExceeded"; readonly joinCount: number }
  | { readonly type: "applyPrepared"; readonly originalPermissions: Readonly<ChatPermissions>; readonly intentId: number }
  | { readonly type: "applyPreparationFailed" }
  | { readonly type: "applyCommitPreparationFailed" }
  | { readonly type: "statePersisted"; readonly phase: LockdownPhase; readonly intentId: number }
  /**
   * 这一轮意图确定写不进 SQLite：占位直接撤销，已经落地的限制立刻恢复（见状态机
   * persistFailed 分支）。
   */
  | { readonly type: "persistFailed"; readonly phase: LockdownPhase; readonly intentId: number }
  | { readonly type: "applyResult"; readonly intentId: number; readonly ok: true }
  | { readonly type: "applyResult"; readonly intentId: number; readonly ok: false; readonly restoreIntentId: number }
  | { readonly type: "restoreTimerFired"; readonly intentId: number }
  | { readonly type: "restoreRetryFired" }
  | { readonly type: "deactivate"; readonly intentId: number }
  /** 群已不存在：放弃本轮，不恢复权限、不删公告（见 states/lockdown/restore.ts 的 handleChatGone）。 */
  | { readonly type: "chatGone" }
  | { readonly type: "restoreResult"; readonly intentId: number; readonly ok: boolean }
  /** 公告发送结果：发送成功时为消息 ID，供解除时定向删除；发送失败为 undefined。 */
  | { readonly type: "announcementResult"; readonly messageId: number | undefined }
  | {
    readonly type: "adopt";
    readonly phase: LockdownPhase;
    readonly originalPermissions: Readonly<ChatPermissions>;
    readonly intentId: number;
    readonly announced: boolean;
    readonly announcementMessageId?: number;
    readonly remainingMs: number;
    /** 同 AdoptableLockdown.persisted。 */
    readonly persisted: boolean;
  };

/**
 * 一轮私密模式被判定作废的原因，决定日志文案。suppressRetrigger 冷却由状态机在真正
 * 作废的那条转移里发出，迟到或重复的失败通知撞上已换代的状态时不产生冷却。
 */
export type LockdownAbandonReason =
  | "preparationFailed"
  | "commitPreparationFailed"
  | "persistFailed";

/** 私密模式状态机产出的副作用意图，由 antiRaid Worker 按序解释执行。 */
export type LockdownEffect =
  /** 预热管理员表：锁定期内「管理员拉人免验证」只认同步缓存判定。 */
  | { readonly kind: "prefetchAdmins"; readonly onlyIfCold: boolean }
  /** 只读取原权限；此阶段不修改 Telegram。 */
  | { readonly kind: "prepareApply" }
  /** 把当前非 idle 状态交给主线程落盘。 */
  | { readonly kind: "persistState" }
  /** applying intent 已落盘，可以重新读取最新权限并收紧 invite 权限。 */
  | { readonly kind: "commitApply" }
  /** （重新）安排恢复计时器，到期投递 restoreTimerFired。 */
  | { readonly kind: "scheduleRestore"; readonly delayMs: number }
  | { readonly kind: "scheduleRestoreRetry"; readonly delayMs: number }
  /** 异步恢复原始权限，结果以 restoreResult 回投。 */
  | { readonly kind: "beginRestore"; readonly originalPermissions: Readonly<ChatPermissions> }
  | { readonly kind: "reportUnlock" }
  /** 占位落地后发封锁公告；结果回投状态机。 */
  | { readonly kind: "beginLockdownAnnouncement"; readonly joinCount?: number }
  /** 本轮结束，删除群里那条封锁公告；只在确知 messageId 时发出。 */
  | { readonly kind: "deleteLockdownAnnouncement"; readonly messageId: number }
  /** 本轮作废：在冷却期内不再让入群把这个群重新推进私密模式。 */
  | { readonly kind: "suppressRetrigger"; readonly reason: LockdownAbandonReason; readonly durationMs: number }
  /** 恢复成功且本轮公告过：按 reason 发到期或提前解除的解锁公告。 */
  | { readonly kind: "announceUnlock"; readonly reason: LockdownRestoreReason };

/** 私密模式状态机单步转移的输出：下一状态与待执行副作用列表。 */
export interface LockdownTransition {
  /** 下一个状态：undefined = 删除记录；与传入同一对象 = 保持（计时器由 scheduleRestore 副作用管理）。 */
  readonly next: LockdownState | undefined;
  /** 只读：无副作用时是共享的 NO_LOCKDOWN_EFFECTS（consts/antiRaid/lockdown.ts）。 */
  readonly effects: readonly LockdownEffect[];
}
