/**
 * 机器人自发消息追踪与频道回投汇合（rendezvous）边界：
 * 出站请求在发出前调用 `beginSelfSentSend`、成功后调用 `markSelfSent`、结算后调用 `endSelfSentSend`，
 * 供入站自动流水线与动作命令识别并跳过频道发帖及关联讨论组自动转发的自发回环。
 * @see ../../docs/cn/04-invariants.md
 */

import type { Message, MessageOrigin } from "grammy/types";
import {
  SELF_SENT_MESSAGE_TTL_MS,
  SELF_SENT_RENDEZVOUS_TIMEOUT_MS,
} from "../consts/telegram";
import {
  inFlightSelfSends,
  pendingSelfSentWaiters,
  selfSentExpiryQueue,
  sentMessages,
} from "../cache/perThread/selfSentTracker";
import type { SelfSentExpiryNode } from "../cache/perThread/selfSentTracker";
import type { SelfSentWaiter } from "../types/telegram";

/**
 * 将节点从自发消息侵入式到期双向链表中摘除。调用方保证节点当前在链上。
 * @param node 待摘除的到期链表节点。
 */
function unlinkSelfSentExpiryNode(node: SelfSentExpiryNode): void {
  const older: SelfSentExpiryNode | null = node.older;
  const newer: SelfSentExpiryNode | null = node.newer;
  if (older === null) selfSentExpiryQueue.head = newer;
  else older.newer = newer;
  if (newer === null) selfSentExpiryQueue.tail = older;
  else newer.older = older;
  node.older = null;
  node.newer = null;
  selfSentExpiryQueue.size--;
}

/**
 * 将游离节点追加到自发消息侵入式到期双向链表队尾（最晚到期端）。
 * @param node 待追加的到期链表节点。
 */
function appendSelfSentExpiryNode(node: SelfSentExpiryNode): void {
  const tail: SelfSentExpiryNode | null = selfSentExpiryQueue.tail;
  node.older = tail;
  node.newer = null;
  if (tail === null) selfSentExpiryQueue.head = node;
  else tail.newer = node;
  selfSentExpiryQueue.tail = node;
  selfSentExpiryQueue.size++;
}

/**
 * 按队首最早到期时刻排期单共享清扫定时器；已有定时器在途或队列为空时直接返回。
 * @param now 当前单调时钟毫秒值（`performance.now()`）。
 */
function scheduleSelfSentSweep(now: number): void {
  if (selfSentExpiryQueue.timer !== null) return;
  const head: SelfSentExpiryNode | null = selfSentExpiryQueue.head;
  if (head === null) return;
  const delayMs: number = Math.max(0, Math.ceil(head.expiresAt - now));
  const generation: number = selfSentExpiryQueue.generation;
  const timer: ReturnType<typeof setTimeout> = setTimeout(
    sweepExpiredSelfSent,
    delayMs,
    generation
  );
  timer.unref();
  selfSentExpiryQueue.timer = timer;
}

/**
 * 单共享定时器到期回调：忽略复位前的迟到代际，批量摘除全部已达单调到期时刻的队首节点，
 * 同步清理空内层表，并在队列仍非空时按新队首续挂下一次定时器。
 * @param generation 排期本定时器时捕获的复位代际号。
 */
function sweepExpiredSelfSent(generation: number): void {
  if (generation !== selfSentExpiryQueue.generation) return;
  selfSentExpiryQueue.timer = null;
  const now: number = performance.now();
  let node: SelfSentExpiryNode | null = selfSentExpiryQueue.head;
  while (node !== null && node.expiresAt <= now) {
    const next: SelfSentExpiryNode | null = node.newer;
    unlinkSelfSentExpiryNode(node);
    const byMessage: Map<number, SelfSentExpiryNode> | undefined =
      sentMessages.get(node.chatId);
    if (byMessage?.get(node.messageId) === node) {
      byMessage.delete(node.messageId);
      if (byMessage.size === 0) sentMessages.delete(node.chatId);
    }
    node = next;
  }
  scheduleSelfSentSweep(now);
}

/**
 * 标记到达时一次唤醒同一原帖的频道帖与关联讨论组副本。
 * @param chatId 目标会话或频道 ID。
 * @param messageId 自发消息 ID。
 */
function settleSelfSentWaiters(chatId: number, messageId: number): void {
  const byMessage: Map<number, Set<SelfSentWaiter>> | undefined =
    pendingSelfSentWaiters.get(chatId);
  if (byMessage === undefined) return;
  const waiters: Set<SelfSentWaiter> | undefined = byMessage.get(messageId);
  if (waiters === undefined) return;
  byMessage.delete(messageId);
  if (byMessage.size === 0) pendingSelfSentWaiters.delete(chatId);
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve(true);
  }
}

/**
 * 该 chat 的在途发送全部结算后，仍未等到登记的 waiter 一律判为外部消息。
 * @param chatId 目标会话或频道 ID。
 */
function settleUnmatchedSelfSentWaiters(chatId: number): void {
  const byMessage: Map<number, Set<SelfSentWaiter>> | undefined =
    pendingSelfSentWaiters.get(chatId);
  if (byMessage === undefined) return;
  pendingSelfSentWaiters.delete(chatId);
  for (const waiters of byMessage.values()) {
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
  }
}

/**
 * 超时或结算后摘掉自己那一个 waiter，空 Set 与空内层表同步删除。
 * @param chatId 目标会话或频道 ID。
 * @param messageId 等待匹配的消息 ID。
 * @param waiter 待移除的等待项。
 */
function removeSelfSentWaiter(
  chatId: number,
  messageId: number,
  waiter: SelfSentWaiter
): void {
  const byMessage: Map<number, Set<SelfSentWaiter>> | undefined =
    pendingSelfSentWaiters.get(chatId);
  if (byMessage === undefined) return;
  const waiters: Set<SelfSentWaiter> | undefined = byMessage.get(messageId);
  if (waiters === undefined) return;
  waiters.delete(waiter);
  if (waiters.size > 0) return;
  byMessage.delete(messageId);
  if (byMessage.size === 0) pendingSelfSentWaiters.delete(chatId);
}

/**
 * 当前消息是否属于可能跨线程晚到标记的 Telegram 回投形态。
 *
 * 普通群聊和私聊不会回投机器人自己发送的消息，调用方可据此保留同步快速路径；
 * 频道帖及频道自动转发仍必须进入有界 rendezvous，不能只做一次即时查询。
 * @param message 入站 Telegram 消息对象。
 * @returns 属于频道帖或频道自动转发时返回 true，否则返回 false。
 */
export function needsBotOwnMessageWait(message: Message): boolean {
  if (message.chat.type === "channel") return true;
  return message.is_automatic_forward === true && message.forward_origin?.type === "channel";
}

/**
 * 登记一条刚发出的消息；以单调时钟 `performance.now()` 记账并由单共享定时器到期清理。
 * 同一 `(chatId, messageId)` 重复登记时原地刷新到期时刻并 O(1) 移至队尾，不膨胀过期队列。
 * 仅主线程需要写入，工作线程零分配短路。
 * @param chatId 消息发往的会话或频道 ID。
 * @param messageId 发送成功返回的消息 ID。
 */
export function markSelfSent(chatId: number, messageId: number): void {
  if (!Bun.isMainThread) return;
  const now: number = performance.now();
  const expiresAt: number = now + SELF_SENT_MESSAGE_TTL_MS;
  let byMessage: Map<number, SelfSentExpiryNode> | undefined =
    sentMessages.get(chatId);
  if (byMessage === undefined) {
    byMessage = new Map<number, SelfSentExpiryNode>();
    sentMessages.set(chatId, byMessage);
  }
  const existing: SelfSentExpiryNode | undefined = byMessage.get(messageId);
  if (existing !== undefined) {
    existing.expiresAt = expiresAt;
    if (existing !== selfSentExpiryQueue.tail) {
      unlinkSelfSentExpiryNode(existing);
      appendSelfSentExpiryNode(existing);
    }
  } else {
    const node: SelfSentExpiryNode = {
      chatId,
      messageId,
      expiresAt,
      older: null,
      newer: null,
    };
    byMessage.set(messageId, node);
    appendSelfSentExpiryNode(node);
  }
  scheduleSelfSentSweep(now);
  settleSelfSentWaiters(chatId, messageId);
}

/**
 * 一次会登记自发消息的出站请求即将发往 chatId；必须与 endSelfSentSend 成对。仅主线程生效，工作线程短路。
 * @param chatId 出站请求发往的会话或频道 ID。
 */
export function beginSelfSentSend(chatId: number): void {
  if (!Bun.isMainThread) return;
  inFlightSelfSends.set(chatId, (inFlightSelfSends.get(chatId) ?? 0) + 1);
}

/**
 * 结算一次 beginSelfSentSend。成功时必须在 `markSelfSent` 之后的同一同步段调用；
 * 该 chat 最后一次在途发送结算时，仍在等待的频道回投以 false 放行。仅主线程生效，工作线程短路。
 * @param chatId 出站请求发往的会话或频道 ID。
 */
export function endSelfSentSend(chatId: number): void {
  if (!Bun.isMainThread) return;
  const count: number | undefined = inFlightSelfSends.get(chatId);
  if (count === undefined) return;
  if (count > 1) {
    inFlightSelfSends.set(chatId, count - 1);
    return;
  }
  inFlightSelfSends.delete(chatId);
  settleUnmatchedSelfSentWaiters(chatId);
}

/**
 * 某条消息是否是机器人自己刚发出的。
 * @param chatId 目标会话或频道 ID。
 * @param messageId 待判定的消息 ID。
 * @returns 在本线程 TTL 窗口内登记为自发消息时返回 true，否则返回 false。
 */
export function isSelfSent(chatId: number, messageId: number): boolean {
  if (sentMessages.size === 0) return false;
  return sentMessages.get(chatId)?.has(messageId) === true;
}

/**
 * 识别机器人自己发送内容的频道/关联讨论组回弹。任何会对消息产生输出的入口
 * 都必须先过这一关（见本文件头注）。自动流水线与注册在其前面的 `/<中文字>`
 * 动作命令共用此边界。
 * @param message 入站 Telegram 消息对象。
 * @returns 确认为机器人自发消息或其频道自动转发副本时返回 true，否则返回 false。
 */
export function isBotOwnMessage(message: Message): boolean {
  if (isSelfSent(message.chat.id, message.message_id)) return true;
  const origin: MessageOrigin | undefined = message.forward_origin;
  return message.is_automatic_forward === true &&
    origin?.type === "channel" &&
    isSelfSent(origin.chat.id, origin.message_id);
}

/**
 * 跨线程发送专用门禁：标记已到则立即返回；可能回投的频道消息只在目标 chat 有
 * 在途发送时等待，最多等 timeoutMs：`markSelfSent` 立即以 true 唤醒，该 chat 的
 * 在途发送全部结算时以 false 唤醒。普通群/私聊与无在途发送的频道不创建 timer。
 * @param message 入站 Telegram 消息对象。
 * @param timeoutMs 有界汇合等待的最大毫秒数。
 * @returns 确认为机器人自发消息时解析为 true，确认为外部消息或超时时解析为 false。
 */
export function waitForBotOwnMessage(
  message: Message,
  timeoutMs: number = SELF_SENT_RENDEZVOUS_TIMEOUT_MS
): Promise<boolean> {
  if (isBotOwnMessage(message)) return Promise.resolve(true);
  // rendezvous 目标与 needsBotOwnMessageWait 判定的两种形态一一对应：频道帖等自己，
  // 关联讨论组的自动转发等它的频道原帖。其余形态 Telegram 不会回投，不建等待项。
  let chatId: number;
  let messageId: number;
  if (message.chat.type === "channel") {
    chatId = message.chat.id;
    messageId = message.message_id;
  } else {
    const origin: MessageOrigin | undefined = message.forward_origin;
    if (
      message.is_automatic_forward !== true ||
      origin?.type !== "channel"
    ) return Promise.resolve(false);
    chatId = origin.chat.id;
    messageId = origin.message_id;
  }
  if (!inFlightSelfSends.has(chatId)) return Promise.resolve(false);
  return new Promise((resolve: (matched: boolean) => void): void => {
    let byMessage: Map<number, Set<SelfSentWaiter>> | undefined =
      pendingSelfSentWaiters.get(chatId);
    if (byMessage === undefined) {
      byMessage = new Map<number, Set<SelfSentWaiter>>();
      pendingSelfSentWaiters.set(chatId, byMessage);
    }
    let waiters: Set<SelfSentWaiter> | undefined = byMessage.get(messageId);
    if (waiters === undefined) {
      waiters = new Set<SelfSentWaiter>();
      byMessage.set(messageId, waiters);
    }
    const waiter: SelfSentWaiter = {
      resolve,
      timer: setTimeout((): void => {
        removeSelfSentWaiter(chatId, messageId, waiter);
        resolve(false);
      }, timeoutMs),
    };
    waiter.timer.unref();
    waiters.add(waiter);
  });
}
