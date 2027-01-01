import type { RawApi, Transformer } from "grammy";
import {
  telegramOutboundAbortController,
  telegramOutboundAccepting,
  telegramOutboundGateState,
} from "../../cache/main/telegram";
import { toErrorOr } from "../../libs/errorMessage";
import { telegramSignal } from "../../libs/telegramSignal";
import type {
  CoordinationActivityHold,
  InFlightPureKickSession,
  MemberModerationOp,
  MemberPureKickKind,
  PendingPureKickRegistration,
  RunCoordinatedGateJobOptions,
} from "../../types/telegramModeration";
import type {
  CreateTelegramOutboundJobOptions,
  TelegramCategorizedRequestOptions,
  TelegramOutboundJob,
  TelegramRetryCategory,
} from "../../types/telegramOutbound";
import { classifyChatMemberBanStatus } from "./actions/membership";
import { TelegramRetryPreconditionChangedError } from "./errors";
import {
  classifyMemberModerationOp,
  promotePureKickToWire,
  registerPendingPureKick,
  shouldSuppressPureKick,
} from "./memberModerationCoordinator";
import {
  isDefinitiveClientRejection,
  isRawServerErrorResponse,
  isRawSuccess,
  runCoordinatedBan,
  runCoordinatedExplicitUnban,
} from "./outboundModeration";
import type {
  BanChatMemberPayload,
  OutboundModerationGate,
  PreviousCall,
  UnbanChatMemberPayload,
} from "./outboundModeration";
import {
  abortJob,
  cancelJobWithError,
  enqueueOrStart,
  resetRecoveryIfIdle,
} from "./outboundRetryLane";
import {
  telegramRetryAfterMilliseconds,
  telegramRetryCategoryFor,
} from "./outboundRetryPolicy";
import {
  abortReason,
  jobAbortReason,
  releaseResponseBody,
  settleDrainWaitersIfIdle,
} from "./outboundSettle";
import { admitSendJob } from "./sendScheduler";

export { abortJob, resetRecoveryIfIdle };

/** 受协调纯踢人请求的调度参数。 */
interface CoordinatedPureKickRequestOptions {
  /** grammY 下游调用函数。 */
  readonly previous: PreviousCall;
  /** Bot API 方法名。 */
  readonly method: "banChatMember" | "unbanChatMember";
  /** Bot API 原始载荷。 */
  readonly payload: BanChatMemberPayload | UnbanChatMemberPayload;
  /** 已识别的纯踢人动作描述符。 */
  readonly op: Readonly<{ chatId: number; userId: number; kind: MemberPureKickKind }>;
  /** 合并调用方与出站生命周期后的取消信号。 */
  readonly jobSignal: AbortSignal;
}

/**
 * 超级群的纯踢出由不带 `only_if_banned` 的 `unbanChatMember` 实现；每次重放前先经
 * `getChatMember` 确认目标仍在群，目标已离群（含 `restricted` 且 `is_member === false`）
 * 或已封禁（`kicked`）时抛 `TelegramRetryPreconditionChangedError`。
 * @param previous grammY 下游调用函数。
 * @param payload `unbanChatMember` 的调用参数。
 * @param signal 任务取消信号。
 */
async function revalidateUnbanKickRetry(
  previous: PreviousCall,
  payload: UnbanChatMemberPayload,
  signal: AbortSignal
): Promise<void> {
  const response: unknown = await runTelegramCategorizedRequestInternal({
    category: "query",
    signal,
    execute: (requestSignal: AbortSignal): Promise<unknown> => previous("getChatMember", {
      chat_id: payload.chat_id,
      user_id: payload.user_id,
    }, telegramSignal(requestSignal)),
  }, true);
  if (!isRawSuccess(response)) {
    throw new Error("Telegram kick retry membership revalidation failed.");
  }
  switch (classifyChatMemberBanStatus(response.result)) {
    case "admin":
    case "present":
      return;
    case "left":
    case "banned":
      throw new TelegramRetryPreconditionChangedError();
    case "unknown":
      throw new Error("Telegram kick retry returned an unknown member status.");
  }
}

/**
 * 在协调等待或复查间隙持有一次全局活跃计数，并在信号中止时同步归零以匹配零预算排空语义。
 * @param signal 任务取消信号。
 * @returns 幂等的活跃占位释放句柄。
 */
function acquireCoordinationActivityHold(signal: AbortSignal): CoordinationActivityHold {
  let held: boolean = true;
  telegramOutboundGateState.activeCount++;
  const release = (): void => {
    if (!held) return;
    held = false;
    signal.removeEventListener("abort", release);
    telegramOutboundGateState.activeCount--;
    settleDrainWaitersIfIdle();
  };
  signal.addEventListener("abort", release, { once: true });
  return { release };
}

/**
 * 以统一闸门与 429 退避车道执行单步协调子任务，并在任务同步结算时、排空检查前触发 `onSettled`。
 * @param options 子任务类别、取消信号、静默放行标记、执行回调与结算钩子。
 * @returns 子任务的兑现结果。
 */
function runCoordinatedGateJob({
  category,
  signal,
  allowDuringQuiesce,
  execute,
  onSettled,
}: RunCoordinatedGateJobOptions): Promise<unknown> {
  if (!telegramOutboundAccepting.current && !allowDuringQuiesce) {
    return Promise.reject(abortReason());
  }
  if (signal.aborted) return Promise.reject(jobAbortReason(signal));
  return new Promise<unknown>((
    resolve: (value: unknown) => void,
    reject: (reason?: unknown) => void
  ): void => {
    enqueueOrStart(createOutboundJob({
      signal,
      category,
      beforeRetry: undefined,
      call: execute,
      resolve: (value: unknown): void => {
        onSettled?.({ ok: true, response: value });
        resolve(value);
      },
      reject: (reason: unknown): void => {
        onSettled?.({ ok: false, error: reason });
        reject(toErrorOr(reason, "Telegram outbound call failed."));
      },
    }));
  });
}

/**
 * 调度受协调的纯踢人请求（普通群 `banChatMember` 不撤消息、超级群 `unbanChatMember` 不带 `only_if_banned`）：
 * 首发与重放前按 `(chatId, userId)` 复核封禁抑制，429 排队与 `beforeRetry` 探测期间可被封禁意图立即取消，
 * 落到网络层后通过 `promotePureKickToWire` 跟踪真实在途结算与不确定结局。
 * @param options 下游调用、方法载荷、纯踢人描述符与取消信号。
 * @returns 原始 Bot API 响应或拒绝错误。
 */
function runCoordinatedPureKick({
  previous,
  method,
  payload,
  op,
  jobSignal,
}: CoordinatedPureKickRequestOptions): Promise<unknown> {
  if (shouldSuppressPureKick(op.chatId, op.userId)) {
    return Promise.reject(new TelegramRetryPreconditionChangedError());
  }
  return new Promise<unknown>((
    resolve: (value: unknown) => void,
    reject: (reason?: unknown) => void
  ): void => {
    const jobHolder: { current: TelegramOutboundJob | null } = { current: null };
    const pendingHolder: { current: PendingPureKickRegistration | null } = { current: null };
    const probeAbortHolder: { current: AbortController | null } = { current: null };
    const cleanupPending = (): void => {
      pendingHolder.current?.unregister();
      pendingHolder.current = null;
      probeAbortHolder.current?.abort();
      probeAbortHolder.current = null;
    };
    const cancelPureKick = (): void => {
      pendingHolder.current = null;
      probeAbortHolder.current?.abort();
      probeAbortHolder.current = null;
      if (jobHolder.current !== null) {
        cancelJobWithError(jobHolder.current, new TelegramRetryPreconditionChangedError());
      }
    };
    const initialRegistration: PendingPureKickRegistration | null =
      registerPendingPureKick({ chatId: op.chatId, userId: op.userId, cancel: cancelPureKick });
    if (initialRegistration === null) {
      reject(new TelegramRetryPreconditionChangedError());
      return;
    }
    pendingHolder.current = initialRegistration;
    const beforeRetry: (() => Promise<void>) | undefined = op.kind === "supergroupKick"
      ? async (): Promise<void> => {
        if (shouldSuppressPureKick(op.chatId, op.userId)) {
          throw new TelegramRetryPreconditionChangedError();
        }
        const probeController: AbortController = new AbortController();
        probeAbortHolder.current = probeController;
        const probeSignal: AbortSignal = AbortSignal.any([jobSignal, probeController.signal]);
        try {
          await revalidateUnbanKickRetry(previous, payload, probeSignal);
        } catch (error: unknown) {
          if (probeController.signal.aborted && !jobSignal.aborted) {
            throw new TelegramRetryPreconditionChangedError();
          }
          throw error;
        } finally {
          if (probeAbortHolder.current === probeController) probeAbortHolder.current = null;
        }
        if (shouldSuppressPureKick(op.chatId, op.userId)) {
          throw new TelegramRetryPreconditionChangedError();
        }
      }
      : undefined;
    const job: TelegramOutboundJob = createOutboundJob({
      signal: jobSignal,
      category: "kick",
      beforeRetry,
      call: (requestSignal: AbortSignal): Promise<unknown> => {
        const wireSession: InFlightPureKickSession | null = promotePureKickToWire({
          chatId: op.chatId,
          userId: op.userId,
          kind: op.kind,
          registration: pendingHolder.current,
        });
        pendingHolder.current = null;
        if (wireSession === null) {
          return Promise.reject(new TelegramRetryPreconditionChangedError());
        }
        let wirePromise: Promise<unknown>;
        try {
          wirePromise = previous(method, payload, telegramSignal(requestSignal));
        } catch (error: unknown) {
          wireSession.settle(isDefinitiveClientRejection(error) ? "settled" : "ambiguous");
          throw error;
        }
        return wirePromise.then(
          (response: unknown): unknown => {
            if (telegramRetryAfterMilliseconds(response) !== undefined) {
              wireSession.settle("retry429");
              if (job.state !== "active" || job.signal.aborted) return response;
              if (shouldSuppressPureKick(op.chatId, op.userId)) {
                releaseResponseBody(response);
                throw new TelegramRetryPreconditionChangedError();
              }
              const reRegistered: PendingPureKickRegistration | null = registerPendingPureKick({
                chatId: op.chatId,
                userId: op.userId,
                cancel: cancelPureKick,
              });
              if (reRegistered === null) {
                releaseResponseBody(response);
                throw new TelegramRetryPreconditionChangedError();
              }
              pendingHolder.current = reRegistered;
              return response;
            }
            wireSession.settle(isRawServerErrorResponse(response) ? "ambiguous" : "settled");
            return response;
          },
          (error: unknown): never => {
            wireSession.settle(isDefinitiveClientRejection(error) ? "settled" : "ambiguous");
            throw error;
          }
        );
      },
      resolve: (value: unknown): void => {
        cleanupPending();
        resolve(value);
      },
      reject: (reason: unknown): void => {
        cleanupPending();
        reject(toErrorOr(reason, "Telegram outbound call failed."));
      },
    });
    jobHolder.current = job;
    enqueueOrStart(job);
  });
}

/**
 * 把调用方取消与当前出站 owner 代际合并，并把生命周期信号传到真实网络层。
 * @param signal 调用方传入的取消信号。
 * @returns 合并当前出站生命周期后的取消信号。
 */
function outboundSignal(signal: AbortSignal | undefined): AbortSignal {
  const lifecycleSignal: AbortSignal =
    telegramOutboundAbortController.current.signal;
  if (signal === undefined || signal === lifecycleSignal) return lifecycleSignal;
  return AbortSignal.any([signal, lifecycleSignal]);
}

/**
 * 出站 job 的唯一构造点：按固定顺序一次初始化全部字段（含递增的接纳序号），
 * 再挂上一次性 abort 监听。每条出站请求都经过这里，字段集合与顺序不得在调用点
 * 各自展开。
 * @param options 出站任务构造选项。
 * @returns 初始化并挂载 abort 监听后的出站任务。
 */
function createOutboundJob({
  signal,
  category,
  beforeRetry,
  call,
  resolve,
  reject,
}: CreateTelegramOutboundJobOptions): TelegramOutboundJob {
  const job: TelegramOutboundJob = {
    signal,
    previous: null,
    next: null,
    admissionSeq: telegramOutboundGateState.nextAdmissionSeq++,
    category,
    state: "created",
    fromRetryQueue: false,
    sendLane: null,
    sendCost: 0,
    abortListener: undefined,
    beforeRetry,
    call,
    resolve,
    reject,
  };
  job.abortListener = (): void => abortJob(job);
  job.signal.addEventListener("abort", job.abortListener, { once: true });
  return job;
}

/**
 * 分类请求的唯一构造点；quiesce 例外只供本文件内已接纳请求的前置复核。
 * @param options 分类请求选项。
 * @param allowDuringQuiesce 是否允许在静默排空阶段接纳。
 * @returns 请求兑现结果。
 */
function runTelegramCategorizedRequestInternal<T>({
  category,
  execute,
  signal,
}: TelegramCategorizedRequestOptions<T>, allowDuringQuiesce: boolean): Promise<T> {
  if (!telegramOutboundAccepting.current && !allowDuringQuiesce) {
    return Promise.reject(abortReason());
  }
  const jobSignal: AbortSignal = outboundSignal(signal);
  if (jobSignal.aborted) return Promise.reject(jobAbortReason(jobSignal));
  return new Promise<T>((
    resolve: (value: T | PromiseLike<T>) => void,
    reject: (reason?: unknown) => void
  ): void => {
    enqueueOrStart(createOutboundJob({
      signal: jobSignal,
      category,
      beforeRetry: undefined,
      call: execute,
      resolve: resolve as (value: unknown) => void,
      reject,
    }));
  });
}

/**
 * 让 Telegram 文件下载（download）与外部抓取（externalFetch）等非 Bot API HTTP 请求
 * 复用同一组分类型退避队列与出站生命周期。execute 只能发起一次尝试；返回限流响应时
 * 调度器会在对应域内重新调用它。
 * @param options 分类请求选项。
 * @returns 请求兑现结果。
 */
export function runTelegramCategorizedRequest<T>(
  options: TelegramCategorizedRequestOptions<T>
): Promise<T> {
  return runTelegramCategorizedRequestInternal(options, false);
}

/**
 * 主线程唯一 Telegram 出站闸门：经 `telegramRetryCategoryFor(method)` 分类后，`message` 类别交给每聊天发送调度器
 * （`./sendScheduler.ts` 的 `admitSendJob`）按公开限额控速与按聊天冻结退避；成员纯踢人、封禁与显式解封按
 * `(chatId, userId)` 协调执行顺序与封禁意图租约（封禁与显式解封执行位于 `./outboundModeration.ts`）；其余类别交给
 * 分类型退避车道（`./outboundRetryLane.ts` 的 `enqueueOrStart`），收到限流响应后仅在该类别内按 `retry_after` 排队并渐进恢复。
 * @returns 安装到 grammY 客户端的出站闸门 transformer。
 */
export function telegramOutboundGate(): Transformer<RawApi> {
  const moderationGate: OutboundModerationGate = {
    acquireActivityHold: acquireCoordinationActivityHold,
    runGateJob: runCoordinatedGateJob,
  };
  // grammY 的 transformer 固定为四参数泛型回调，参数类型由 Transformer 完整约束。
  // eslint-disable-next-line @typescript-eslint/typedef, @typescript-eslint/explicit-function-return-type, max-params
  const transformer: Transformer<RawApi> = (previous, method, payload, signal) => {
    // getUpdates 是入站长轮询，不属于任何出站退避域。
    if (method === "getUpdates") return previous(method, payload, signal);
    if (!telegramOutboundAccepting.current) return Promise.reject(abortReason());
    const jobSignal: AbortSignal = outboundSignal(signal as AbortSignal | undefined);
    if (jobSignal.aborted) return Promise.reject(jobAbortReason(jobSignal));
    const moderationOp: MemberModerationOp | null =
      classifyMemberModerationOp(method, payload);
    if (moderationOp !== null) {
      const coordinated: Promise<unknown> = moderationOp.kind === "ban"
        ? runCoordinatedBan({
          previous,
          payload: payload as BanChatMemberPayload,
          op: moderationOp,
          jobSignal,
          gate: moderationGate,
        })
        : moderationOp.kind === "explicitUnban"
          ? runCoordinatedExplicitUnban({
            previous,
            payload: payload as UnbanChatMemberPayload,
            op: moderationOp,
            jobSignal,
            gate: moderationGate,
          })
          : runCoordinatedPureKick({
            previous,
            method: method as "banChatMember" | "unbanChatMember",
            payload: payload as BanChatMemberPayload | UnbanChatMemberPayload,
            op: {
              chatId: moderationOp.chatId,
              userId: moderationOp.userId,
              kind: moderationOp.kind,
            },
            jobSignal,
          });
      // resolve 的实际泛型由上面的 Transformer 上下文给出，grammY 未公开 Payload。
      // eslint-disable-next-line @typescript-eslint/typedef
      return new Promise((resolve, reject): void => {
        void coordinated.then(resolve as (value: unknown) => void, reject);
      });
    }
    const category: TelegramRetryCategory = telegramRetryCategoryFor(method);
    // resolve 的实际泛型由上面的 Transformer 上下文给出，grammY 未公开 Payload。
    // eslint-disable-next-line @typescript-eslint/typedef
    return new Promise((resolve, reject): void => {
      const job: TelegramOutboundJob = createOutboundJob({
        signal: jobSignal,
        category,
        beforeRetry: undefined,
        call: (requestSignal: AbortSignal): Promise<unknown> =>
          previous(method, payload, telegramSignal(requestSignal)),
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      if (category === "message") admitSendJob(job, method, payload);
      else enqueueOrStart(job);
    });
  };
  return transformer;
}
