import { createMonotonicDeadline, remainingMonotonicTime } from "./monotonicDeadline";

/** 具备实时 `size` 与 `values()` 视图的在途任务容器（`Set<Promise<unknown>>` 或 `Map<K, Promise<unknown>>`）。 */
export interface InFlightTaskCollection {
  /** 当前仍未结算的在途任务数。 */
  readonly size: number;
  /** 返回当前在途任务 Promise 的迭代视图。 */
  values(): IterableIterator<Promise<unknown>>;
}

/**
 * 把 Promise 按本体登记到 Set，成功或失败后再移除；多个并发请求不会覆盖。
 * @param inflight 存放当前在途 Promise 的可变集合。
 * @param request 待登记并追踪生命周期的 Promise。
 * @returns 原样返回传入的 `request` Promise。
 */
export function trackInflight<T>(inflight: Set<Promise<unknown>>, request: Promise<T>): Promise<T> {
  inflight.add(request);
  void request.then(
    (): boolean => inflight.delete(request),
    (): boolean => inflight.delete(request)
  );
  return request;
}

/**
 * 循环等待在途任务容器（含结算期间新派生的任务）全部落定直至 `size === 0`。
 * @param tasks 随结算自动摘除条目的在途任务 `Set` 或 `Map`。
 */
export async function drainInFlightSet(tasks: InFlightTaskCollection): Promise<void> {
  while (tasks.size > 0) {
    await Promise.allSettled(tasks.values());
  }
}

/**
 * 在单调毫秒预算内循环等待在途任务容器（含结算期间新派生的任务）排空至 `size === 0`。
 * @param tasks 随结算自动摘除条目的在途任务 `Set` 或 `Map`。
 * @param timeoutMs 非负有限排空毫秒预算。
 * @returns 预算内全部结算返回 `"flushed"`；预算耗尽仍有在途任务返回 `"timedOut"`。
 */
export async function drainInFlightSetWithinBudget(
  tasks: InFlightTaskCollection,
  timeoutMs: number
): Promise<"flushed" | "timedOut"> {
  const deadline: number = createMonotonicDeadline(timeoutMs);
  while (tasks.size > 0) {
    const remainingMs: number = remainingMonotonicTime(deadline);
    if (remainingMs <= 0) return "timedOut";
    if (!await settleWithinBudget(tasks.values(), remainingMs)) return "timedOut";
  }
  return "flushed";
}

/**
 * 停机 / 排空预算必须是非负有限毫秒数，否则抛 RangeError。
 * @param timeoutMs 调用方收到的预算。
 * @param label 出现在报错里的英文预算名。
 */
export function assertTimeoutMs(timeoutMs: number, label: string): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`${label} must be a non-negative finite number.`);
  }
}

/**
 * 在预算内等待调用时的一批在途任务全部结算；失败同样算结算，不中断底层任务。
 * 调用方负责关闭新任务入口、处理任务错误和零预算策略；计时器不阻止进程退出。
 * @param tasks 待等待结算的在途任务可迭代集合。
 * @param timeoutMs 最大等待毫秒预算。
 * @returns 预算内全部结算完成时兑现为 true，超时先触发时兑现为 false。
 */
export function settleWithinBudget(
  tasks: Iterable<Promise<unknown>>,
  timeoutMs: number
): Promise<boolean> {
  return new Promise((resolve: (settled: boolean) => void): void => {
    const timer: ReturnType<typeof setTimeout> = setTimeout(
      (): void => {
        resolve(false);
      },
      timeoutMs
    );
    timer.unref();
    void Promise.allSettled(tasks).then((): void => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * 按预算排空一组已接纳的在途任务：集合为空，或预算内全部结算（失败同样算结算）
 * 时返回 "flushed"；零预算或预算耗尽时先 abort controller 取消排队与在途任务，
 * 再返回 "timedOut"。调用方负责先用 assertTimeoutMs 校验预算并关闭新任务入口。
 * @param tasks 已接纳的在途任务只读集合。
 * @param controller 超时或零预算时用于中止在途任务的控制器。
 * @param timeoutMs 非负有限排空毫秒预算。
 * @returns 排空完成返回 `"flushed"`，零预算或超时中止后返回 `"timedOut"`。
 */
export async function drainTrackedTasks(
  tasks: ReadonlySet<Promise<unknown>>,
  controller: AbortController,
  timeoutMs: number
): Promise<"flushed" | "timedOut"> {
  if (tasks.size === 0) return "flushed";
  if (timeoutMs > 0 && await settleWithinBudget(tasks, timeoutMs)) return "flushed";
  controller.abort();
  return "timedOut";
}
