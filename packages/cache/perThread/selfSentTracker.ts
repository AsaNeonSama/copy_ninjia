/** owner: perThread。机器人自发消息回环识别状态（packages/infra/selfSentTracker.ts）。 */

import type { SelfSentWaiter } from "../../types/telegram";

/** 单条自发消息在单共享定时器过期链表中的侵入式节点。 */
export interface SelfSentExpiryNode {
  /** 消息所属的会话或频道 ID。 */
  readonly chatId: number;
  /** 消息 ID。 */
  readonly messageId: number;
  /** 按单调时钟（`performance.now()`）计算的过期时刻（毫秒）。 */
  expiresAt: number;
  /** 过期时刻不晚于本节点的前驱节点；队首为 `null`。 */
  older: SelfSentExpiryNode | null;
  /** 过期时刻不早于本节点的后继节点；队尾为 `null`。 */
  newer: SelfSentExpiryNode | null;
}

/** 自发消息单共享定时器的侵入式到期链表与定时器状态。 */
export interface SelfSentExpiryQueueState {
  /** 最早到期的队首节点；为空时为 `null`。 */
  head: SelfSentExpiryNode | null;
  /** 最晚到期的队尾节点；为空时为 `null`。 */
  tail: SelfSentExpiryNode | null;
  /** 当前链表中的唯一消息节点数，与 `sentMessages` 内总消息数一致。 */
  size: number;
  /** 当前挂起的单共享到期清扫定时器句柄；空闲时为 `null`。 */
  timer: ReturnType<typeof setTimeout> | null;
  /** 复位代际计数器；`resetSelfSentTracker` 时递增以忽略复位前排期的迟到回调。 */
  generation: number;
}

/**
 * 刚发出的自发消息表（chatId -> messageId -> 到期链表节点）：主线程发送成功时由 markSelfSent 写入（工作线程短路不写入），同 ID 续期原地刷新节点并移至队尾，SELF_SENT_MESSAGE_TTL_MS 到期由单共享定时器自删（内层表为空时连带移除外层键）。
 * 容量与 SELF_SENT_MESSAGE_TTL_MS 窗口内发出的唯一消息数同阶；线程重建或 resetSelfSentTracker 时清空。
 */
export const sentMessages: Map<number, Map<number, SelfSentExpiryNode>> = new Map();

/**
 * 自发消息单共享定时器的侵入式到期链表与定时器状态：markSelfSent 插入新节点或将续期节点移至队尾并按需排期单共享定时器，到期由 sweepExpiredSelfSent 批量清理队首过期项并重排；
 * 容量与 SELF_SENT_MESSAGE_TTL_MS 窗口内发出的唯一消息数同阶（无重复续期膨胀），线程重建或 resetSelfSentTracker 时清空并递增 generation。
 */
export const selfSentExpiryQueue: SelfSentExpiryQueueState = {
  head: null,
  tail: null,
  size: 0,
  timer: null,
  generation: 0,
};

/**
 * 等待自发消息登记结果的频道消息等待表（chatId -> messageId -> Set<SelfSentWaiter>）：waitForBotOwnMessage 在该群仍有在途发送时登记，markSelfSent 命中、超时或该群 inFlightSelfSends 归零时结算并摘除。
 * 容量与会合窗口内待判定的频道消息数同阶；线程重建或 resetSelfSentTracker 时清空。
 */
export const pendingSelfSentWaiters: Map<number, Map<number, Set<SelfSentWaiter>>> = new Map();

/**
 * 群 ID 到尚未结算的产消息出站请求计数的映射：主线程发送前由 beginSelfSentSend 登记递增（工作线程短路不写入），响应完成 markSelfSent 或失败后由 endSelfSentSend 递减并在归零时删键。
 * 容量与同时存在在途发送的聊天数同阶；线程重建或 resetSelfSentTracker 时清空。
 */
export const inFlightSelfSends: Map<number, number> = new Map();

/** 取消单共享自发消息定时器、递增复位代际、以 false 结算全部等待者并清空状态表。 */
export function resetSelfSentTracker(): void {
  if (selfSentExpiryQueue.timer !== null) {
    clearTimeout(selfSentExpiryQueue.timer);
    selfSentExpiryQueue.timer = null;
  }
  selfSentExpiryQueue.head = null;
  selfSentExpiryQueue.tail = null;
  selfSentExpiryQueue.size = 0;
  selfSentExpiryQueue.generation++;
  sentMessages.clear();
  for (const byMessage of pendingSelfSentWaiters.values()) {
    for (const waiters of byMessage.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(false);
      }
    }
  }
  pendingSelfSentWaiters.clear();
  inFlightSelfSends.clear();
}
