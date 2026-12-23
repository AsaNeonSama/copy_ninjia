/** AI 回复轮对 Telegram chat action 心跳的控制协议。 */

import type { TelegramChatAction } from "../telegram";

/** 心跳挡位：TelegramChatAction 中会发出去的状态，加上「什么都不显示」的 idle。 */
export type ChatActionPhase = TelegramChatAction | "idle";

/** 传递给回复工具集的 chat action 切挡与排空控制器。 */
export interface ChatActionControl {
  /**
   * 切挡。切到 idle 标记一段状态结束：发送前切一次，发送落地后调用方再切一次，同群静默
   * CHAT_ACTION_REST_MS 从最后一次算起。切到非 idle 挡时返回它真正亮起前还要静默的毫秒数
   * （不在静默期内为 0），拟人停顿据此顺延；切 idle 返回 0。
   */
  readonly set: (phase: ChatActionPhase) => number;
  /** 等待当前已在途的 chat action 发送请求全部结算。 */
  readonly settle: () => Promise<void>;
}

/** 单个群共享的聊天状态心跳运行态。 */
export interface ChatActionHeartbeatEntry {
  timer: ReturnType<typeof setInterval>;
  /** 拥有本条目的 AI generation 的取消信号；signal 变化即换代，旧条目被拆除重建。 */
  signal?: AbortSignal;
  refCount: number;
  action: ChatActionPhase;
  /**
   * 当前挡位持有轮所在的论坛话题；idle 与非论坛群为 undefined。
   *
   * 与 owner 一起由后切非 idle 挡的轮写入。
   */
  messageThreadId: number | undefined;
  owner: object | null;
  /** 最近一次持有或设置静默期的轮次令牌；防止非持有轮在 `owner === null` 时无故推迟 `restUntil`。 */
  lastOwner: object | null;
  sendChain: Promise<void>;
  pendingSend: boolean;
  pendingSendDeduplicate: boolean;
  lastSentPhase: ChatActionPhase;
  /** 最近一次成功发送状态时对应的论坛话题 ID；非话题群或尚未发送时为 `undefined`。 */
  lastSentThreadId: number | undefined;
  /** 最近一次成功发送状态时的 `performance.now()` 单调时钟时间戳（毫秒）；尚未发送时为 `Number.NEGATIVE_INFINITY`。 */
  lastSentAt: number;
  /** 静默期结束时刻（performance.now 口径）；此前不发任何状态请求。 */
  restUntil: number;
  /** 静默期内推迟点亮的定时器；同一时刻最多一个，到点补发当时的挡位。 */
  restTimer: ReturnType<typeof setTimeout> | null;
  inflight: Set<Promise<unknown>>;
  consecutiveFailures: number;
}

/** 一轮回复持有的完整心跳句柄。 */
export interface ChatActionHeartbeatControl extends ChatActionControl {
  readonly stop: () => Promise<void>;
}
