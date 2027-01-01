/**
 * `packages/infra/telegram/outboundRetryLane.ts` 专项单元测试：
 * 覆盖队列顺序（含在途 429 按 `admissionSeq` 回归队首）、429 退避与渐进恢复、
 * 单任务取消（`abortJob` 区分 AbortError/TimeoutError 与发送车道委派）、
 * `cancelJobWithError` 业务错误即时取消、队列满载策略与停机排空路径。
 */

import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import {
  telegramOutboundAbortController,
  telegramOutboundAccepting,
  telegramOutboundGateState,
} from "../../packages/cache/main/telegram";
import {
  TELEGRAM_429_RECOVERY_MAX_CONCURRENT,
  TELEGRAM_429_RETRY_QUEUE_MAX,
  TELEGRAM_TIMER_MAX_DELAY_MS,
} from "../../packages/consts/telegram";
import { logger } from "../../packages/infra/logger";
import { enqueueRetryJob, laneFor } from "../../packages/infra/telegram/outboundQueue";
import {
  abortJob,
  cancelJobWithError,
  enqueueOrStart,
  resetRecoveryIfIdle,
} from "../../packages/infra/telegram/outboundRetryLane";
import { TelegramRetryQueueFullError } from "../../packages/infra/telegram/outboundRetryPolicy";
import type { FlushResult, FlushWaiter } from "../../packages/types/lifecycle";
import type {
  TelegramOutboundJob,
  TelegramRetryCategory,
  TelegramRetryLane,
} from "../../packages/types/telegramOutbound";
import { resetTelegramOutboundGateState } from "../helpers/telegramOutboundGate";

/** 测试用例构造单条出站任务的句柄。 */
interface ManagedJob {
  readonly job: TelegramOutboundJob;
  readonly controller: AbortController;
  readonly promise: Promise<unknown>;
}

/** `createJob` 可选参数。 */
interface CreateJobOptions {
  readonly category?: TelegramRetryCategory;
  readonly signal?: AbortSignal;
  readonly admissionSeq?: number;
  readonly beforeRetry?: () => Promise<void>;
  readonly call: (signal: AbortSignal) => Promise<unknown>;
}

/**
 * 构造绑定了标准 abort 监听器的非发送类 `TelegramOutboundJob`，便于直接驱动 `outboundRetryLane`。
 * @param options 任务所属退避类别、取消信号、接纳序号、重试前置钩子与执行回调。
 * @returns 任务对象、控制器与结算 Promise。
 */
function createJob({
  category = "query",
  signal,
  admissionSeq = telegramOutboundGateState.nextAdmissionSeq++,
  beforeRetry,
  call,
}: CreateJobOptions): ManagedJob {
  const controller: AbortController = new AbortController();
  const effectiveSignal: AbortSignal = signal ?? controller.signal;
  const deferred: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
  const job: TelegramOutboundJob = {
    signal: effectiveSignal,
    previous: null,
    next: null,
    admissionSeq,
    category,
    state: "created",
    fromRetryQueue: false,
    sendLane: null,
    sendCost: 0,
    abortListener: undefined,
    beforeRetry,
    call,
    resolve: deferred.resolve,
    reject: deferred.reject,
  };
  const onAbort = (): void => abortJob(job);
  job.abortListener = onAbort;
  effectiveSignal.addEventListener("abort", onAbort, { once: true });
  return { job, controller, promise: deferred.promise };
}

/** 向全局 `drainWaiters` 登记一个可观测的排空等待者。 */
function registerDrainWaiter(): Promise<FlushResult> {
  return new Promise<FlushResult>((resolve: (result: FlushResult) => void): void => {
    const waiter: FlushWaiter = {
      resolve,
      timer: setTimeout((): void => resolve("timedOut"), 60_000).unref(),
    };
    telegramOutboundGateState.drainWaiters.add(waiter);
  });
}

/** 构造带 `retry_after` 的 Bot API 429 响应。 */
function botApi429(retryAfterSeconds: number): {
  readonly ok: false;
  readonly error_code: 429;
  readonly parameters: { readonly retry_after: number };
} {
  return {
    ok: false,
    error_code: 429,
    parameters: { retry_after: retryAfterSeconds },
  };
}

/** 冲刷微任务队列，确保异步 `.then` 回调结算完毕。 */
async function flushMicrotasks(rounds: number = 6): Promise<void> {
  for (let index: number = 0; index < rounds; index++) {
    await Promise.resolve();
  }
}

afterEach((): void => {
  jest.useRealTimers();
  resetTelegramOutboundGateState();
});

describe("telegram outboundRetryLane", () => {
  test("队列按 admissionSeq 保序执行，在途 429 重排回到更晚到达任务之前", async () => {
    jest.useFakeTimers();
    const warnSpy = spyOn(logger, "warn").mockImplementation((): void => {});
    try {
      const started: string[] = [];
      const firstGate: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
      const secondGate: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();

      let firstAttempts: number = 0;
      let secondAttempts: number = 0;
      const first: ManagedJob = createJob({
        category: "kick",
        call: (): Promise<unknown> => {
          firstAttempts++;
          started.push(`first#${firstAttempts}`);
          if (firstAttempts === 1) return firstGate.promise;
          return Promise.resolve("first-ok");
        },
      });
      const second: ManagedJob = createJob({
        category: "kick",
        call: (): Promise<unknown> => {
          secondAttempts++;
          started.push(`second#${secondAttempts}`);
          if (secondAttempts === 1) return secondGate.promise;
          return Promise.resolve("second-ok");
        },
      });
      const third: ManagedJob = createJob({
        category: "kick",
        call: (): Promise<unknown> => {
          started.push("third");
          return Promise.resolve("third-ok");
        },
      });

      enqueueOrStart(first.job);
      enqueueOrStart(second.job);
      expect(started).toEqual(["first#1", "second#1"]);

      // first 命中 429 进入退避；此时新到的 third 必须排队，随后 second 也命中更短的 429 不得缩短退避。
      firstGate.resolve(botApi429(2));
      await flushMicrotasks();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(first.job.state).toBe("retryQueued");

      enqueueOrStart(third.job);
      expect(third.job.state).toBe("retryQueued");
      expect(started).toEqual(["first#1", "second#1"]);

      secondGate.resolve(botApi429(1));
      await flushMicrotasks();
      // 更短的 429 不重记 warn，且 second 排在 first 之后、third 之前。
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const lane: TelegramRetryLane = laneFor("kick");
      expect(lane.head).toBe(first.job);
      expect(lane.head?.next).toBe(second.job);
      expect(lane.tail).toBe(third.job);

      // 到期后先单并发探测 first；成功后 recoveryLimit 升至 2，并发放行 second 与 third。
      jest.advanceTimersByTime(2_000);
      await flushMicrotasks();

      await expect(first.promise).resolves.toBe("first-ok");
      await expect(second.promise).resolves.toBe("second-ok");
      await expect(third.promise).resolves.toBe("third-ok");
      expect(started).toEqual(["first#1", "second#1", "first#2", "second#2", "third"]);
      expect(lane.recovering).toBeFalse();
      expect(lane.recoveryLimit).toBe(1);
      expect(lane.retryTimer).toBeNull();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("429 退避支持更长 retry_after 延长、超长分段定时与渐进并发上限封顶", async () => {
    jest.useFakeTimers();
    const warnSpy = spyOn(logger, "warn").mockImplementation((): void => {});
    try {
      const firstGate: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
      const secondGate: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
      let firstCalls: number = 0;

      const first: ManagedJob = createJob({
        category: "delete",
        call: (): Promise<unknown> => {
          firstCalls++;
          return firstCalls === 1 ? firstGate.promise : Promise.resolve("ok-1");
        },
      });
      const second: ManagedJob = createJob({
        category: "delete",
        call: (): Promise<unknown> => secondGate.promise,
      });

      enqueueOrStart(first.job);
      enqueueOrStart(second.job);

      // 先挂 1 秒退避，再被超长（超出 TELEGRAM_TIMER_MAX_DELAY_MS）的 429 延长。
      firstGate.resolve(botApi429(1));
      await flushMicrotasks();
      expect(warnSpy).toHaveBeenCalledTimes(1);

      const overMaxSeconds: number = Math.ceil((TELEGRAM_TIMER_MAX_DELAY_MS + 5_000) / 1_000);
      secondGate.resolve(botApi429(overMaxSeconds));
      await flushMicrotasks();
      // 等待窗口内的延长不重复打印 warn。
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // 推进第一段最大定时器延迟：仍未到 retryAt，必须续挂而不是提前恢复。
      jest.advanceTimersByTime(TELEGRAM_TIMER_MAX_DELAY_MS);
      await flushMicrotasks();
      const lane: TelegramRetryLane = laneFor("delete");
      expect(firstCalls).toBe(1);
      expect(lane.retryTimer).not.toBeNull();

      // 推进剩余时间：开始探测并逐步提升 recoveryLimit，且不超过 TELEGRAM_429_RECOVERY_MAX_CONCURRENT。
      secondGate.resolve("unused");
      const extraJobs: ManagedJob[] = [];
      for (let index: number = 0; index < TELEGRAM_429_RECOVERY_MAX_CONCURRENT + 4; index++) {
        const job: ManagedJob = createJob({
          category: "delete",
          call: (): Promise<unknown> => Promise.resolve(index),
        });
        enqueueOrStart(job.job);
        extraJobs.push(job);
      }
      // 让 second 第二次尝试成功返回。
      second.job.call = (): Promise<unknown> => Promise.resolve("ok-2");

      let maxObservedLimit: number = 0;
      const originalRecoveringLimit = (): number => lane.recoveryLimit;
      jest.advanceTimersByTime(10_000);
      await flushMicrotasks(20);
      maxObservedLimit = Math.max(maxObservedLimit, originalRecoveringLimit());

      await expect(first.promise).resolves.toBe("ok-1");
      await expect(second.promise).resolves.toBe("ok-2");
      for (let index: number = 0; index < extraJobs.length; index++) {
        await expect(extraJobs[index]!.promise).resolves.toBe(index);
      }
      expect(maxObservedLimit).toBeLessThanOrEqual(TELEGRAM_429_RECOVERY_MAX_CONCURRENT);
      expect(lane.head).toBeNull();
      expect(lane.recovering).toBeFalse();
      expect(lane.recoveryLimit).toBe(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("429 队列满载时新任务拒绝 TelegramRetryQueueFullError，在途任务原样收到 429 Response 且不释放 body", async () => {
    const warnSpy = spyOn(logger, "warn").mockImplementation((): void => {});
    try {
      const lane: TelegramRetryLane = laneFor("download");
      lane.recovering = true;
      const fillers: ManagedJob[] = [];
      for (let index: number = 0; index < TELEGRAM_429_RETRY_QUEUE_MAX; index++) {
        const item: ManagedJob = createJob({
          category: "download",
          call: (): Promise<unknown> => Promise.resolve("filler"),
        });
        expect(enqueueRetryJob(item.job)).toBeTrue();
        fillers.push(item);
      }

      // 队列已满时，新接纳任务走 enqueueOrStart 直接拒绝 TelegramRetryQueueFullError。
      const overflow: ManagedJob = createJob({
        category: "download",
        call: (): Promise<unknown> => Promise.resolve("never"),
      });
      enqueueOrStart(overflow.job);
      await expect(overflow.promise).rejects.toBeInstanceOf(TelegramRetryQueueFullError);
      expect(overflow.job.state).toBe("settled");

      // 另一类别上的活跃任务拿到 HTTP 429 Response，因全局队列已满无法重排，原样透传 Response 且不取消 body。
      const rateLimitedResponse: Response = new Response("slow down", {
        status: 429,
        headers: { "retry-after": "3" },
      });
      let bodyCancelled: boolean = false;
      const body: ReadableStream<Uint8Array> | null = rateLimitedResponse.body;
      if (body !== null) {
        const origCancel: (reason?: unknown) => Promise<void> = body.cancel.bind(body);
        body.cancel = async (reason?: unknown): Promise<void> => {
          bodyCancelled = true;
          return origCancel(reason);
        };
      }
      const active: ManagedJob = createJob({
        category: "query",
        call: (): Promise<unknown> => Promise.resolve(rateLimitedResponse),
      });
      enqueueOrStart(active.job);
      await expect(active.promise).resolves.toBe(rateLimitedResponse);
      expect(bodyCancelled).toBeFalse();
      expect(laneFor("query").retryTimer).not.toBeNull();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("beforeRetry 钩子与同步 call 抛错均按失败结算并继续推进同车道队列", async () => {
    jest.useFakeTimers();
    const warnSpy = spyOn(logger, "warn").mockImplementation((): void => {});
    try {
      const gate: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
      let probeCalls: number = 0;
      const probe: ManagedJob = createJob({
        category: "restrict",
        call: (): Promise<unknown> => {
          probeCalls++;
          return probeCalls === 1 ? gate.promise : Promise.resolve("probe-ok");
        },
      });
      enqueueOrStart(probe.job);
      gate.resolve(botApi429(1));
      await flushMicrotasks();

      let skippedCallInvoked: boolean = false;
      const syncBeforeThrow: ManagedJob = createJob({
        category: "restrict",
        beforeRetry: (): Promise<void> => {
          throw new Error("sync beforeRetry boom");
        },
        call: (): Promise<unknown> => {
          skippedCallInvoked = true;
          return Promise.resolve("never");
        },
      });
      const asyncBeforeReject: ManagedJob = createJob({
        category: "restrict",
        beforeRetry: async (): Promise<void> => {
          throw new Error("async beforeRetry boom");
        },
        call: (): Promise<unknown> => {
          skippedCallInvoked = true;
          return Promise.resolve("never");
        },
      });
      const syncCallThrow: ManagedJob = createJob({
        category: "restrict",
        beforeRetry: async (): Promise<void> => {},
        call: (): Promise<unknown> => {
          throw "non-error sync throw";
        },
      });
      const survivor: ManagedJob = createJob({
        category: "restrict",
        call: (): Promise<unknown> => Promise.resolve("survivor-ok"),
      });

      enqueueOrStart(syncBeforeThrow.job);
      enqueueOrStart(asyncBeforeReject.job);
      enqueueOrStart(syncCallThrow.job);
      enqueueOrStart(survivor.job);

      jest.advanceTimersByTime(1_000);
      await flushMicrotasks(12);

      await expect(probe.promise).resolves.toBe("probe-ok");
      await expect(syncBeforeThrow.promise).rejects.toThrow("sync beforeRetry boom");
      await expect(asyncBeforeReject.promise).rejects.toThrow("async beforeRetry boom");
      await expect(syncCallThrow.promise).rejects.toThrow("Telegram outbound call threw.");
      await expect(survivor.promise).resolves.toBe("survivor-ok");
      expect(skippedCallInvoked).toBeFalse();
      expect(telegramOutboundGateState.activeCount).toBe(0);
      expect(telegramOutboundGateState.retryPendingCount).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("单任务 abortJob 覆盖 active/retryQueued/settled、TimeoutError 区分与后续队列推进", async () => {
    const lane: TelegramRetryLane = laneFor("edit");
    const activeGate: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
    const activeJob: ManagedJob = createJob({
      category: "edit",
      call: (): Promise<unknown> => activeGate.promise,
    });
    enqueueOrStart(activeJob.job);

    // 模拟 activeJob 占满恢复探测名额（recoveryActive === recoveryLimit === 1），
    // 再挂入两个排队任务：第一个以普通取消中止，第二个在 activeJob 取消后被推进执行。
    activeJob.job.fromRetryQueue = true;
    lane.recovering = true;
    lane.recoveryLimit = 1;
    lane.recoveryActive = 1;
    const queuedCancelled: ManagedJob = createJob({
      category: "edit",
      call: (): Promise<unknown> => Promise.resolve("should-not-run"),
    });
    const queuedNext: ManagedJob = createJob({
      category: "edit",
      call: (): Promise<unknown> => Promise.resolve("next-ok"),
    });
    enqueueOrStart(queuedCancelled.job);
    enqueueOrStart(queuedNext.job);
    expect(lane.pendingCount).toBe(2);

    // 取消排队中任务：立即摘链并拒绝 AbortError，不打断其它任务。
    queuedCancelled.controller.abort();
    await expect(queuedCancelled.promise).rejects.toMatchObject({ name: "AbortError" });
    expect(queuedCancelled.job.state).toBe("settled");
    expect(lane.head).toBe(queuedNext.job);
    expect(lane.pendingCount).toBe(1);

    // 重复取消已结算任务无副作用。
    abortJob(queuedCancelled.job);
    expect(lane.pendingCount).toBe(1);

    // 以 TimeoutError 原因取消活跃任务：立即拒绝 TimeoutError 并推进 queuedNext。
    activeJob.controller.abort(new DOMException("timed out", "TimeoutError"));
    await expect(activeJob.promise).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(queuedNext.promise).resolves.toBe("next-ok");
    expect(telegramOutboundGateState.activeCount).toBe(0);
    expect(telegramOutboundGateState.retryPendingCount).toBe(0);
    expect(lane.recovering).toBeFalse();
  });

  test("cancelJobWithError 立即以指定业务错误拒绝排队中与在途任务，跳过已结算与发送车道任务", async () => {
    const lane: TelegramRetryLane = laneFor("kick");
    const firstGate: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
    const activeJob: ManagedJob = createJob({
      category: "kick",
      call: (): Promise<unknown> => firstGate.promise,
    });
    enqueueOrStart(activeJob.job);

    activeJob.job.fromRetryQueue = true;
    lane.recovering = true;
    lane.recoveryLimit = 1;
    lane.recoveryActive = 1;
    const queuedJob: ManagedJob = createJob({
      category: "kick",
      call: (): Promise<unknown> => Promise.resolve("never"),
    });
    const trailingJob: ManagedJob = createJob({
      category: "kick",
      call: (): Promise<unknown> => Promise.resolve("trailing-ok"),
    });
    enqueueOrStart(queuedJob.job);
    enqueueOrStart(trailingJob.job);

    const queuedError: Error = new Error("precondition invalidated while queued");
    expect(cancelJobWithError(queuedJob.job, queuedError)).toBeTrue();
    await expect(queuedJob.promise).rejects.toBe(queuedError);
    expect(queuedJob.job.state).toBe("settled");
    expect(cancelJobWithError(queuedJob.job, new Error("duplicate"))).toBeFalse();

    const activeError: Error = new Error("precondition invalidated while active");
    expect(cancelJobWithError(activeJob.job, activeError)).toBeTrue();
    await expect(activeJob.promise).rejects.toBe(activeError);
    await expect(trailingJob.promise).resolves.toBe("trailing-ok");
    expect(telegramOutboundGateState.activeCount).toBe(0);
    expect(telegramOutboundGateState.retryPendingCount).toBe(0);

    // sendLane 非空的发送类任务不受 cancelJobWithError 处置。
    const sendLike: ManagedJob = createJob({
      category: "message",
      call: (): Promise<unknown> => Promise.resolve("send"),
    });
    sendLike.job.sendLane = { key: "chat:-1001" } as unknown as TelegramOutboundJob["sendLane"];
    expect(cancelJobWithError(sendLike.job, new Error("must ignore send job"))).toBeFalse();
    expect(sendLike.job.state).toBe("created");
  });

  test("停机排空等待全部任务结算，非接纳态与中止态清理退避定时器并兑现 drainWaiters", async () => {
    jest.useFakeTimers();
    const warnSpy = spyOn(logger, "warn").mockImplementation((): void => {});
    try {
      const gate: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
      const job: ManagedJob = createJob({
        category: "callback",
        call: (): Promise<unknown> => gate.promise,
      });
      enqueueOrStart(job.job);
      gate.resolve(botApi429(5));
      await flushMicrotasks();

      const lane: TelegramRetryLane = laneFor("callback");
      expect(lane.retryTimer).not.toBeNull();
      expect(telegramOutboundGateState.retryPendingCount).toBe(1);

      // 登记排空等待者并关闭新任务接纳；在途排队任务尚未清空时排空不得提前兑现。
      const drained: Promise<FlushResult> = registerDrainWaiter();
      telegramOutboundAccepting.current = false;
      let drainResolved: boolean = false;
      void drained.then((): void => { drainResolved = true; });
      await flushMicrotasks();
      expect(drainResolved).toBeFalse();

      // 取消最后一条排队任务：resetRecoveryIfIdle 同步清理非接纳态下的残留退避 timer 并兑现排空。
      expect(cancelJobWithError(job.job, new Error("shutdown cancelled"))).toBeTrue();
      await expect(job.promise).rejects.toThrow("shutdown cancelled");
      await expect(drained).resolves.toBe("flushed");
      expect(lane.retryTimer).toBeNull();
      expect(lane.recovering).toBeFalse();
      expect(lane.retryAt).toBe(0);

      // 模拟生命周期信号中止后挂起的退避 timer 到期：onRetryTimer 归零状态并兑现排空等待者。
      const lateGate: PromiseWithResolvers<unknown> = Promise.withResolvers<unknown>();
      telegramOutboundAccepting.current = true;
      const job2: ManagedJob = createJob({
        category: "inline",
        call: (): Promise<unknown> => lateGate.promise,
      });
      enqueueOrStart(job2.job);
      lateGate.resolve(botApi429(2));
      await flushMicrotasks();

      const inlineLane: TelegramRetryLane = laneFor("inline");
      // 模拟停机中止已清空任务但 timer 仍待触发：先按全局 aborting 摘除任务，验证不提前泵送。
      telegramOutboundGateState.aborting = true;
      abortJob(job2.job);
      await expect(job2.promise).rejects.toMatchObject({ name: "AbortError" });
      telegramOutboundGateState.aborting = false;
      // 手动保持 timer 存在并中止全局控制器，验证 onRetryTimer 的 aborted 收口分支。
      expect(inlineLane.retryTimer).not.toBeNull();
      const drainedAfterAbort: Promise<FlushResult> = registerDrainWaiter();
      telegramOutboundAbortController.current.abort();
      jest.advanceTimersByTime(2_000);
      await expect(drainedAfterAbort).resolves.toBe("flushed");
      expect(inlineLane.retryTimer).toBeNull();
      expect(inlineLane.recovering).toBeFalse();
      expect(inlineLane.retryAt).toBe(0);
      resetRecoveryIfIdle(inlineLane);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
