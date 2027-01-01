import { beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import type { Message } from "grammy/types";
import {
  beginSelfSentSend,
  endSelfSentSend,
  isBotOwnMessage,
  isSelfSent,
  markSelfSent,
  needsBotOwnMessageWait,
  waitForBotOwnMessage,
} from "../../packages/infra/selfSentTracker";
import {
  inFlightSelfSends,
  pendingSelfSentWaiters,
  resetSelfSentTracker,
  selfSentExpiryQueue,
  sentMessages,
} from "../../packages/cache/perThread/selfSentTracker";
import type { SelfSentExpiryNode } from "../../packages/cache/perThread/selfSentTracker";
import { sentMessageCount } from "../helpers/selfSentCount";
import { SELF_SENT_MESSAGE_TTL_MS } from "../../packages/consts/telegram";

beforeEach(resetSelfSentTracker);

describe("跨线程自发消息 rendezvous", () => {
  test("频道 update 先到、sent 后到时立即唤醒并判为机器人自己的消息", async () => {
    const message: Message = {
      message_id: 10,
      date: 1,
      chat: { id: -1001, type: "channel", title: "Channel" },
      text: "bot post",
    } as Message;

    beginSelfSentSend(-1001);
    const matched: Promise<boolean> = waitForBotOwnMessage(message);
    expect(needsBotOwnMessageWait(message)).toBeTrue();
    expect(pendingSelfSentWaiters.size).toBe(1);
    markSelfSent(-1001, 10);
    endSelfSentSend(-1001);

    await expect(matched).resolves.toBeTrue();
    expect(pendingSelfSentWaiters.size).toBe(0);
    expect(inFlightSelfSends.size).toBe(0);
  });

  test("关联讨论组自动转发按频道原帖编号等待标记", async () => {
    const message: Message = {
      message_id: 20,
      date: 1,
      chat: { id: -2002, type: "supergroup", title: "Discussion" },
      is_automatic_forward: true,
      forward_origin: {
        type: "channel",
        date: 1,
        chat: { id: -1001, type: "channel", title: "Channel" },
        message_id: 11,
      },
      text: "forwarded bot post",
    } as Message;

    beginSelfSentSend(-1001);
    const matched: Promise<boolean> = waitForBotOwnMessage(message);
    expect(needsBotOwnMessageWait(message)).toBeTrue();
    markSelfSent(-1001, 11);
    endSelfSentSend(-1001);

    await expect(matched).resolves.toBeTrue();
  });

  test("目标频道没有在途发送时不建等待项，直接按外部消息放行", async () => {
    const message: Message = {
      message_id: 12,
      date: 1,
      chat: { id: -1001, type: "channel", title: "Channel" },
      text: "external post",
    } as Message;
    // 另一个 chat 的在途发送不影响本频道的判定。
    beginSelfSentSend(-9009);

    await expect(waitForBotOwnMessage(message, 60_000)).resolves.toBeFalse();
    expect(pendingSelfSentWaiters.size).toBe(0);
    endSelfSentSend(-9009);
  });

  test("在途发送全部结算而未登记本条时立即以 false 放行，不等满窗口", async () => {
    const message: Message = {
      message_id: 13,
      date: 1,
      chat: { id: -1001, type: "channel", title: "Channel" },
      text: "external post",
    } as Message;
    beginSelfSentSend(-1001);
    beginSelfSentSend(-1001);
    const matched: Promise<boolean> = waitForBotOwnMessage(message, 60_000);
    markSelfSent(-1001, 14);
    endSelfSentSend(-1001);
    expect(pendingSelfSentWaiters.size).toBe(1);
    expect(inFlightSelfSends.get(-1001)).toBe(1);

    endSelfSentSend(-1001);

    await expect(matched).resolves.toBeFalse();
    expect(pendingSelfSentWaiters.size).toBe(0);
    expect(inFlightSelfSends.size).toBe(0);
  });

  test("普通群消息不创建等待项；频道消息超时后按外部消息放行", async () => {
    const groupMessage: Message = {
      message_id: 30,
      date: 1,
      chat: { id: -3003, type: "supergroup", title: "Group" },
      text: "hello",
    } as Message;
    expect(needsBotOwnMessageWait(groupMessage)).toBeFalse();
    await expect(waitForBotOwnMessage(groupMessage)).resolves.toBeFalse();
    expect(pendingSelfSentWaiters.size).toBe(0);

    const channelMessage: Message = {
      message_id: 31,
      date: 1,
      chat: { id: -3004, type: "channel", title: "Channel" },
      text: "external post",
    } as Message;
    beginSelfSentSend(-3004);
    await expect(waitForBotOwnMessage(channelMessage, 0)).resolves.toBeFalse();
    expect(pendingSelfSentWaiters.size).toBe(0);
    endSelfSentSend(-3004);
  });
});

/**
 * 分层表的容量语义：外层 chatId、内层 messageId，内层空了连带摘除外层；
 * isSelfSent 的空表快速路径（`sentMessages.size === 0`）依赖这一点。
 */
describe("自发消息登记的分层容量", () => {
  test("同群多条各自计数，TTL 到期后内层与外层一起摘除", () => {
    jest.useFakeTimers();
    try {
      markSelfSent(-1001, 10);
      markSelfSent(-1001, 11);
      markSelfSent(-2002, 20);

      expect(sentMessageCount()).toBe(3);
      expect(sentMessages.size).toBe(2);
      expect(sentMessages.get(-1001)?.size).toBe(2);
      expect(isSelfSent(-1001, 10)).toBeTrue();
      expect(isSelfSent(-1001, 12)).toBeFalse();
      // 另一个群的同号消息不得串味：外层按 chatId 分表，内层才按 messageId 计数。
      expect(isSelfSent(-2002, 10)).toBeFalse();

      jest.advanceTimersByTime(SELF_SENT_MESSAGE_TTL_MS);

      // 逐条到期后不留下空的内层 Map，空表快速路径保持成立。
      expect(sentMessageCount()).toBe(0);
      expect(sentMessages.size).toBe(0);
      expect(isSelfSent(-1001, 10)).toBeFalse();
    } finally {
      jest.useRealTimers();
    }
  });

  test("重置以 false 结算在途 waiter，迟到登记不改变已经结算的结果", async () => {
    const channelMessage: Message = {
      message_id: 40,
      date: 1,
      chat: { id: -4004, type: "channel", title: "Channel" },
      text: "pending",
    } as Message;

    // 重置同步取消 timer，并让当前等待者得到明确的否定结果。
    beginSelfSentSend(-4004);
    const pending: Promise<boolean> = waitForBotOwnMessage(channelMessage, 60_000);
    markSelfSent(-1001, 10);
    expect(pendingSelfSentWaiters.size).toBe(1);
    expect(sentMessageCount()).toBe(1);

    resetSelfSentTracker();

    expect(pendingSelfSentWaiters.size).toBe(0);
    expect(sentMessages.size).toBe(0);
    expect(inFlightSelfSends.size).toBe(0);
    await expect(pending).resolves.toBeFalse();
    markSelfSent(-4004, 40);
    await expect(pending).resolves.toBeFalse();
    resetSelfSentTracker();
  });

  test("重复登记同一条原地复用节点且只排期单共享 timer，高频续期不膨胀过期队列", () => {
    jest.useFakeTimers();
    const timeoutSpy = spyOn(globalThis, "setTimeout");
    try {
      markSelfSent(-1001, 10);
      const first: SelfSentExpiryNode | undefined =
        sentMessages.get(-1001)?.get(10);
      const initialTimerCalls: number = timeoutSpy.mock.calls.length;
      expect(initialTimerCalls).toBe(1);

      // 连续高频续期同一 (chatId, messageId)：每次只原地刷新 expiresAt，不增设 timer 也不膨胀队列。
      for (let step: number = 1; step <= 200; step++) {
        jest.advanceTimersByTime(50);
        markSelfSent(-1001, 10);
      }
      const second: SelfSentExpiryNode | undefined =
        sentMessages.get(-1001)?.get(10);

      expect(sentMessageCount()).toBe(1);
      expect(selfSentExpiryQueue.size).toBe(1);
      expect(first).toBeDefined();
      expect(second).toBe(first);
      expect(timeoutSpy).toHaveBeenCalledTimes(1);
      expect(SELF_SENT_MESSAGE_TTL_MS).toBeGreaterThan(0);

      // 原先的首轮 timer 在 t = SELF_SENT_MESSAGE_TTL_MS 触发时识别已续期并重排，节点保持有效。
      jest.advanceTimersByTime(SELF_SENT_MESSAGE_TTL_MS - 1);
      expect(isSelfSent(-1001, 10)).toBeTrue();
      expect(selfSentExpiryQueue.size).toBe(1);

      // 到达最后一次续期后的完整 TTL 才清理。
      jest.advanceTimersByTime(1);
      expect(isSelfSent(-1001, 10)).toBeFalse();
      expect(sentMessageCount()).toBe(0);
      expect(selfSentExpiryQueue.size).toBe(0);
      expect(selfSentExpiryQueue.timer).toBeNull();
    } finally {
      timeoutSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  test("队首条目续期后 O(1) 移至队尾，严格按最新单调到期边界跨群逐条清理", () => {
    jest.useFakeTimers();
    try {
      markSelfSent(-1001, 10);
      jest.advanceTimersByTime(5_000);
      markSelfSent(-2002, 10);
      jest.advanceTimersByTime(5_000);
      // 续期原队首 (-1001, 10)：队列重排为 (-2002, 10) -> (-1001, 10)，总长度保持 2。
      markSelfSent(-1001, 10);

      expect(sentMessageCount()).toBe(2);
      expect(selfSentExpiryQueue.size).toBe(2);
      expect(selfSentExpiryQueue.head?.chatId).toBe(-2002);
      expect(selfSentExpiryQueue.tail?.chatId).toBe(-1001);

      // 距离 -2002 登记过去 SELF_SENT_MESSAGE_TTL_MS - 1（总时刻 t = 5_000 + TTL - 1）：两群都在窗内。
      jest.advanceTimersByTime(SELF_SENT_MESSAGE_TTL_MS - 5_001);
      expect(isSelfSent(-2002, 10)).toBeTrue();
      expect(isSelfSent(-1001, 10)).toBeTrue();

      // 恰好到达 -2002 的到期边界：-2002 内外层全部清理，-1001 仍保留。
      jest.advanceTimersByTime(1);
      expect(isSelfSent(-2002, 10)).toBeFalse();
      expect(sentMessages.has(-2002)).toBeFalse();
      expect(isSelfSent(-1001, 10)).toBeTrue();
      expect(selfSentExpiryQueue.size).toBe(1);

      // 再过 5_000ms 到达 -1001 续期后的到期边界：彻底清空且无残余定时器。
      jest.advanceTimersByTime(4_999);
      expect(isSelfSent(-1001, 10)).toBeTrue();
      jest.advanceTimersByTime(1);
      expect(isSelfSent(-1001, 10)).toBeFalse();
      expect(sentMessages.size).toBe(0);
      expect(selfSentExpiryQueue.size).toBe(0);
      expect(selfSentExpiryQueue.timer).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test("墙钟回拨不影响单调时钟 TTL 到期与跨条顺序", () => {
    jest.useFakeTimers();
    let fakeWallClock: number = 1_700_000_000_000;
    const dateNowSpy = spyOn(Date, "now").mockImplementation((): number => fakeWallClock);
    try {
      markSelfSent(-1001, 101);
      // 模拟 NTP 将墙钟向后回拨 1 小时。
      fakeWallClock -= 3_600_000;
      jest.advanceTimersByTime(1_000);
      markSelfSent(-1001, 102);

      jest.advanceTimersByTime(SELF_SENT_MESSAGE_TTL_MS - 1_000);
      expect(isSelfSent(-1001, 101)).toBeFalse();
      expect(isSelfSent(-1001, 102)).toBeTrue();

      jest.advanceTimersByTime(1_000);
      expect(isSelfSent(-1001, 102)).toBeFalse();
      expect(sentMessages.size).toBe(0);
      expect(selfSentExpiryQueue.size).toBe(0);
    } finally {
      dateNowSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  test("resetSelfSentTracker 后触发的旧代际迟到回调不会误清复位后的新条目与新定时器", () => {
    jest.useFakeTimers();
    const captured: { fn: ((...args: unknown[]) => void) | null; args: unknown[] } = {
      fn: null,
      args: [],
    };
    const originalSetTimeout: typeof setTimeout = globalThis.setTimeout;
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ): ReturnType<typeof setTimeout> => {
      if (captured.fn === null) {
        captured.fn = handler;
        captured.args = args;
      }
      return originalSetTimeout(handler, delay, ...args);
    }) as typeof setTimeout);
    try {
      markSelfSent(-1001, 1);
      expect(captured.fn).not.toBeNull();

      resetSelfSentTracker();
      markSelfSent(-1001, 2);
      const timerAfterReset: ReturnType<typeof setTimeout> | null = selfSentExpiryQueue.timer;
      expect(timerAfterReset).not.toBeNull();

      // 推进时间并手动触发复位前捕获的旧回调：旧 generation 必须直接短路，不得清空新定时器。
      jest.advanceTimersByTime(1_000);
      captured.fn!(...captured.args);
      expect(isSelfSent(-1001, 2)).toBeTrue();
      expect(selfSentExpiryQueue.size).toBe(1);
      expect(selfSentExpiryQueue.timer).toBe(timerAfterReset);

      jest.advanceTimersByTime(SELF_SENT_MESSAGE_TTL_MS - 1_000);
      expect(isSelfSent(-1001, 2)).toBeFalse();
      expect(sentMessages.size).toBe(0);
    } finally {
      timeoutSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  test("自动转发按频道原帖判回环，讨论组副本自身编号不参与", () => {
    markSelfSent(-1001, 11);
    const forwarded: Message = {
      message_id: 20,
      date: 1,
      chat: { id: -2002, type: "supergroup", title: "Discussion" },
      is_automatic_forward: true,
      forward_origin: {
        type: "channel",
        date: 1,
        chat: { id: -1001, type: "channel", title: "Channel" },
        message_id: 11,
      },
      text: "forwarded bot post",
    } as Message;

    expect(isBotOwnMessage(forwarded)).toBeTrue();
    expect(isSelfSent(-2002, 20)).toBeFalse();
  });

  test("工作线程调用写入口全部零副作用短路，不建定时器和等待状态", async () => {
    const trackerUrl: string = import.meta.resolve("../../packages/infra/selfSentTracker.ts");
    const cacheUrl: string = import.meta.resolve("../../packages/cache/perThread/selfSentTracker.ts");
    const script: string = `
      import { beginSelfSentSend, endSelfSentSend, markSelfSent } from ${JSON.stringify(trackerUrl)};
      import { inFlightSelfSends, sentMessages } from ${JSON.stringify(cacheUrl)};
      self.onmessage = () => {
        beginSelfSentSend(-1001);
        markSelfSent(-1001, 42);
        const inFlightDuring: number = inFlightSelfSends.size;
        endSelfSentSend(-1001);
        self.postMessage({
          isMainThread: Bun.isMainThread,
          sentSize: sentMessages.size,
          inFlightDuring,
          inFlightAfter: inFlightSelfSends.size,
        });
      };
    `;
    const workerUrl: string = URL.createObjectURL(new Blob([script], { type: "application/typescript" }));
    const worker: Worker = new Worker(workerUrl);
    try {
      const outcome: {
        isMainThread: boolean;
        sentSize: number;
        inFlightDuring: number;
        inFlightAfter: number;
      } = await new Promise((resolve, reject): void => {
        worker.onmessage = (event: MessageEvent): void => resolve(event.data);
        worker.onerror = (event: ErrorEvent): void => reject(event.error ?? new Error(event.message));
        worker.postMessage("run");
      });
      expect(outcome).toEqual({
        isMainThread: false,
        sentSize: 0,
        inFlightDuring: 0,
        inFlightAfter: 0,
      });
    } finally {
      await worker.terminate();
      URL.revokeObjectURL(workerUrl);
    }
  });
});
