/**
 * 群级黑名单补扫重试状态机的事件与推进契约（纯状态核见 packages/states/blocklistSweep.ts，
 * 主线程缓存与副作用执行见 packages/infra/blocklist/）。
 */

import type { BlocklistSweepRecord } from "../blocklist";

/** 群级黑名单补扫进度的只读视图。 */
export type ReadonlyBlocklistSweepRecord = Readonly<BlocklistSweepRecord>;

/**
 * 群级黑名单补扫状态机的全部输入事件：覆盖启动恢复、认领、续页管理员命中、
 * 重扫请求、失败退避、权限闩锁与恢复、重放延期、占位释放与终局结算。
 */
export type BlocklistSweepEvent =
  /** 启动恢复读出 `missing-permission` 记录：置位权限闩锁并聚合最早重试时刻与最大失败次数。 */
  | {
    readonly type: "restorePermissionBlocked";
    readonly createdAt: number;
    readonly attempts: number;
  }
  /** 启动恢复读出活动补扫记录：未被权限闩锁阻塞时重建在途补扫进度。 */
  | {
    readonly type: "restoreActiveSweep";
    readonly removalId: number;
    readonly createdAt: number;
    readonly attempts: number;
  }
  /** 释放与指定 `removalId` 匹配的在途补扫占位。 */
  | {
    readonly type: "releaseClaim";
    readonly removalId: number;
  }
  /** 认领新一轮群补扫：绑定 `removalId` 并按当前连续失败次数写入本轮退避截止时刻。 */
  | {
    readonly type: "claim";
    readonly removalId: number;
    readonly now: number;
  }
  /** 非末页补扫回执发现目标为管理员：标记本轮结束后仍需再补扫一次。 */
  | {
    readonly type: "markResweepRequested";
  }
  /** 要求未被权限闩锁阻塞的群重新欠一次补扫。 */
  | {
    readonly type: "requestResweep";
    readonly nextRetryAt: number;
  }
  /** 本次补扫尝试在准备、读取或投递边界失败：释放占位并按退避规则推进连续失败次数。 */
  | {
    readonly type: "attemptFailed";
    readonly failedSweeps: number;
    readonly now: number;
  }
  /** 观测到缺少封禁权限：置位权限闩锁（无记录时以 `now` 初始化）。 */
  | {
    readonly type: "permissionBlocked";
    readonly now: number;
  }
  /** 观测到封禁权限已恢复：解除权限闩锁并立即允许重新补扫。 */
  | {
    readonly type: "permissionRestored";
    readonly now: number;
  }
  /** Worker 重建重放当前在途补扫时，将退避截止时刻至少推进至 `now + sweepRetryDelayMs(failedSweeps)`。 */
  | {
    readonly type: "deferReplayedSweep";
    readonly removalId: number;
    readonly now: number;
  }
  /** 整批处置回执终局结算：按是否匹配在途补扫、是否完成、权限拒绝与目标为管理员推进状态。 */
  | {
    readonly type: "settleOutcome";
    readonly removalId: number;
    readonly complete: boolean;
    readonly permissionDenied: boolean;
    readonly targetIsAdmin: boolean;
    readonly now: number;
  };

/** 单步补扫状态推进结果：`changed` 为 `true` 时携带待写入的新记录。 */
export type BlocklistSweepTransition =
  | { readonly changed: false }
  | { readonly changed: true; readonly next: BlocklistSweepRecord };
