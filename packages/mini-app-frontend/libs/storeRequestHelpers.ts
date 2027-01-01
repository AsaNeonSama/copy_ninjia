import { waitMinimumLoadingDuration } from "./loading";

/** 单次有序异步加载任务的执行选项。 */
export interface SequencedLoadRunOptions<T> {
  /** 是否跳过最短加载时长等待与开始回调（默认 `false`）。 */
  readonly silent?: boolean;
  /** 发起请求前执行的同步回调（仅在非静默模式下调用，常用于写入 `loading: true`）。 */
  readonly onStart?: () => void;
  /** 执行实际异步数据拉取的函数。 */
  readonly fetcher: () => Promise<T>;
  /** 除请求序号匹配外的额外有效性校验（例如选中的群 ID 未切换）。 */
  readonly isStillValid?: () => boolean;
  /** 请求成功且仍为最新有效序号时执行的状态提交回调。 */
  readonly onSuccess: (data: T) => void;
  /** 请求失败且仍为最新有效序号时执行的错误处理回调（过期失败会自动转交 `onStaleError`）。 */
  readonly onError: (error: unknown) => void;
  /** 无论成功或失败，当本次请求仍为当前最新序号时执行的收尾回调（常用于复位加载态）。 */
  readonly onFinallyCurrent?: () => void;
}

/** 单调序号异步加载器句柄：确保并发或乱序请求仅采纳最后一次结果，并防止过期鉴权错误被静默吞没。 */
export interface SequencedLoader {
  /** 递增并返回新的单调请求序号（可用于手动占位并作废此前在途请求）。 */
  readonly next: () => number;
  /** 读取当前最新请求序号。 */
  readonly current: () => number;
  /** 判断给定请求序号是否仍为当前最新序号。 */
  readonly isCurrent: (seq: number) => boolean;
  /** 递增请求序号以作废所有在途请求（常用于变更提交或组件 `dispose`）。 */
  readonly invalidate: () => void;
  /**
   * 发起一次带单调序号与可选最短骨架时长的有序异步加载：
   * - 成功且序号及 `isStillValid` 仍有效时调用 `onSuccess` 并返回 `true`；
   * - 被后发请求覆盖或 `isStillValid` 失效时丢弃结果并返回 `false`（异常时转交 `onStaleError`）；
   * - 有效失败时调用 `onError` 并返回 `false`；
   * - 若结束时序号仍匹配，调用 `onFinallyCurrent`。
   */
  readonly run: <T>(
    options: Readonly<SequencedLoadRunOptions<T>>
  ) => Promise<boolean>;
}

/**
 * 创建基于单调递增序号的异步加载协调器，统一各页面仓库的乱序丢弃、最短骨架时长等待与过期错误转发逻辑。
 *
 * @param onStaleError 可选回调：在已过期或已失配请求抛出异常时触发（常传入 `notifyMiniAppIfAuthError`）
 * @returns 单调序号异步加载器句柄
 */
export function createSequencedLoader(
  onStaleError?: (error: unknown) => void
): Readonly<SequencedLoader> {
  let seq: number = 0;

  return {
    next: (): number => {
      seq += 1;
      return seq;
    },
    current: (): number => seq,
    isCurrent: (reqId: number): boolean => reqId === seq,
    invalidate: (): void => {
      seq += 1;
    },
    run: async <T>({
      silent = false,
      onStart,
      fetcher,
      isStillValid,
      onSuccess,
      onError,
      onFinallyCurrent,
    }: Readonly<SequencedLoadRunOptions<T>>): Promise<boolean> => {
      const reqId: number = ++seq;
      const startedAt: number = Date.now();
      if (!silent) {
        onStart?.();
      }
      try {
        const data: T = await fetcher();
        if (!silent) {
          await waitMinimumLoadingDuration(startedAt);
        }
        if (reqId !== seq || isStillValid?.() === false) {
          return false;
        }
        onSuccess(data);
        return true;
      } catch (error: unknown) {
        if (!silent) {
          await waitMinimumLoadingDuration(startedAt);
        }
        if (reqId !== seq || isStillValid?.() === false) {
          onStaleError?.(error);
          return false;
        }
        onError(error);
        return false;
      } finally {
        if (reqId === seq) {
          onFinallyCurrent?.();
        }
      }
    },
  };
}

/** `createClampedPageDeduplicator` 分页夹紧后续请求去重器的配置选项。 */
export interface ClampedPageDeduplicatorOptions {
  /** 最多保留的待跳过去重键数量（默认 `1`）。 */
  readonly maxKeys?: number;
  /** 命中检查未匹配时是否清空既有去重键（缺省在单槽模式 `maxKeys <= 1` 时为 `true`，多槽队列模式为 `false`）。 */
  readonly clearOnMismatch?: boolean;
}

/** 服务端夹紧页码或跨页签变更后，用于跳过紧随触发的重复拉取请求的去重器句柄。 */
export interface ClampedPageDeduplicator {
  /** 登记一条待跳过一次的规范化请求键（同键刷新至队尾，超出上限时淘汰最早项）。 */
  readonly remember: (key: string) => void;
  /** 检查并消费一条已登记的去重键；命中时移除该键并返回 `true`，未命中时按 `clearOnMismatch` 策略决定是否清空。 */
  readonly consume: (key: string) => boolean;
  /** 清空全部已登记的去重键（常用于主动变更刷新或组件卸载）。 */
  readonly clear: () => void;
}

/**
 * 创建分页夹紧与切签防重拉去重器：
 * - 单槽模式（默认 `maxKeys = 1`、`clearOnMismatch = true`）在任意一次不匹配的 `consume` 时立即清空旧键，防止滞后夹紧键误吞后续同参翻页；
 * - 多槽队列模式（如 `maxKeys = 4`、`clearOnMismatch = false`）按有界 FIFO 队列保留最近登记的跳过键，仅在精确命中时移除对应条目。
 *
 * @param options 容量上限与失配清空策略
 * @returns 分页夹紧去重器句柄
 */
export function createClampedPageDeduplicator(
  options?: Readonly<ClampedPageDeduplicatorOptions>
): Readonly<ClampedPageDeduplicator> {
  const maxKeys: number = Math.max(1, Math.trunc(options?.maxKeys ?? 1));
  const clearOnMismatch: boolean = options?.clearOnMismatch ?? maxKeys <= 1;
  const skipKeys: string[] = [];

  return {
    remember: (key: string): void => {
      const existingIndex: number = skipKeys.indexOf(key);
      if (existingIndex >= 0) {
        skipKeys.splice(existingIndex, 1);
      }
      if (skipKeys.length >= maxKeys) {
        skipKeys.shift();
      }
      skipKeys.push(key);
    },
    consume: (key: string): boolean => {
      const index: number = skipKeys.indexOf(key);
      if (index < 0) {
        if (clearOnMismatch && skipKeys.length > 0) {
          skipKeys.length = 0;
        }
        return false;
      }
      skipKeys.splice(index, 1);
      return true;
    },
    clear: (): void => {
      skipKeys.length = 0;
    },
  };
}
