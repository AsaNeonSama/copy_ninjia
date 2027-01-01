/**
 * 主线程出站闸门的封禁与显式解封协调执行器：按 `(chatId, userId)` 串行化封禁与显式解封、
 * 处理不确定封禁结局及并发不确定超级群纯踢人的原始 `getChatMember` 状态复查与补偿封禁，
 * 并提供 Bot API 原始响应分类辅助函数。
 */

import type { RawApi, Transformer } from "grammy";
import { isAbortError } from "../../libs/abortSignal";
import { telegramSignal } from "../../libs/telegramSignal";
import type {
  CoordinatedBanSession,
  CoordinatedExplicitUnbanSession,
  CoordinatedJobOutcome,
  CoordinationActivityHold,
  MemberModerationOp,
  RunCoordinatedGateJobOptions,
} from "../../types/telegramModeration";
import { classifyChatMemberBanStatus } from "./actions/membership";
import type {
  ChatMemberBanStatus,
  RawChatMemberStatusInput,
} from "./actions/membership";
import { telegramErrorDetails } from "./errors";
import {
  beginCoordinatedBan,
  beginCoordinatedExplicitUnban,
} from "./memberModerationCoordinator";
import { TelegramRetryQueueFullError } from "./outboundRetryPolicy";
import { jobAbortReason } from "./outboundSettle";

/** grammY `Transformer<RawApi>` 链向下游发起真实 HTTP 请求的调用函数类型。 */
export type PreviousCall = Parameters<Transformer<RawApi>>[0];
/** Bot API `banChatMember` 的原始请求载荷类型。 */
export type BanChatMemberPayload = Parameters<RawApi["banChatMember"]>[0];
/** Bot API `unbanChatMember` 的原始请求载荷类型。 */
export type UnbanChatMemberPayload = Parameters<RawApi["unbanChatMember"]>[0];

/** 出站闸门提供给封禁与显式解封协调器的底层调度原语。 */
export interface OutboundModerationGate {
  /** 在等待或复查间隙持有一次全局活跃计数占位。 */
  readonly acquireActivityHold: (signal: AbortSignal) => CoordinationActivityHold;
  /** 通过统一闸门与 429 退避车道执行单步协调子任务。 */
  readonly runGateJob: (options: RunCoordinatedGateJobOptions) => Promise<unknown>;
}

/** 受协调封禁或显式解封请求的调度参数。 */
export interface CoordinatedActionRequestOptions<TPayload> {
  /** grammY 下游调用函数。 */
  readonly previous: PreviousCall;
  /** Bot API 原始载荷。 */
  readonly payload: TPayload;
  /** 已识别的动作描述符。 */
  readonly op: MemberModerationOp;
  /** 合并调用方与出站生命周期后的取消信号。 */
  readonly jobSignal: AbortSignal;
  /** 出站闸门底层调度原语。 */
  readonly gate: OutboundModerationGate;
}

/**
 * 判断 Bot API 原始响应是否为 `ok: true` 的成功对象。
 * @param response 待检查的原始响应。
 * @returns 响应对象满足 `ok === true` 时返回 true，否则返回 false。
 */
function isRawApiOk(response: unknown): response is Readonly<{ ok: true }> {
  return typeof response === "object" && response !== null &&
    "ok" in response && response.ok === true;
}

/**
 * 从 Bot API 原始失败响应中提取数字 `error_code`。
 * @param response 待检查的原始响应。
 * @returns 满足 `ok === false` 且含数字 `error_code` 时返回错误码，否则返回 undefined。
 */
function rawApiErrorCode(response: unknown): number | undefined {
  if (
    typeof response === "object" &&
    response !== null &&
    "ok" in response &&
    response.ok === false &&
    "error_code" in response &&
    typeof response.error_code === "number"
  ) {
    return response.error_code;
  }
  return undefined;
}

/**
 * 判断 Bot API 原始响应是否为非限流的 4xx 客户端明确拒收。
 * @param response 待检查的原始响应。
 * @returns 属于 4xx 且不为 429 时返回 true，否则返回 false。
 */
function isRawClientErrorResponse(response: unknown): boolean {
  const code: number | undefined = rawApiErrorCode(response);
  return code !== undefined && code >= 400 && code < 500 && code !== 429;
}

/**
 * 判断 Bot API 原始响应是否为 5xx 服务端错误。
 * @param response 待检查的原始响应。
 * @returns 错误码大于等于 500 时返回 true，否则返回 false。
 */
export function isRawServerErrorResponse(response: unknown): boolean {
  const code: number | undefined = rawApiErrorCode(response);
  return code !== undefined && code >= 500;
}

/**
 * 判断抛出的异常是否为非限流的 4xx 客户端明确拒收。
 * @param error 捕获到的异常值。
 * @returns 携带 4xx 且不为 429 的 Telegram 错误码时返回 true，否则返回 false。
 */
export function isDefinitiveClientRejection(error: unknown): boolean {
  const details: Readonly<{ errorCode: number; description: string }> | undefined =
    telegramErrorDetails(error);
  return details !== undefined &&
    details.errorCode >= 400 &&
    details.errorCode < 500 &&
    details.errorCode !== 429;
}

/**
 * 判断 Bot API 原始响应是否为携带成员状态字段的成功对象。
 * @param response 待检查的原始响应。
 * @returns 满足成功结构且含字符串 status 时返回 true，否则返回 false。
 */
export function isRawSuccess(response: unknown): response is Readonly<{
  ok: true;
  result: RawChatMemberStatusInput;
}> {
  return typeof response === "object" && response !== null &&
    "ok" in response && response.ok === true &&
    "result" in response && typeof response.result === "object" &&
    response.result !== null && "status" in response.result &&
    typeof response.result.status === "string" &&
    (!("is_member" in response.result) ||
      response.result.is_member === undefined ||
      typeof response.result.is_member === "boolean");
}

/**
 * 判断一次 `banChatMember` 尝试的结果是否需要进入 `getChatMember` 状态复查与补偿路径。
 * 取消、429 队列满、明确 4xx 拒收与无并发不确定纯踢人的成功响应均不触发复查。
 * @param outcome 首次封禁请求的同步结算结果。
 * @param hadAmbiguousSupergroupKick 本次封禁前或并发窗口中是否存在不确定结局的超级群纯踢人。
 * @param signal 任务取消信号。
 * @returns 结果不明确需要探测复查时返回 true，否则返回 false。
 */
function isAmbiguousBanOutcome(
  outcome: CoordinatedJobOutcome,
  hadAmbiguousSupergroupKick: boolean,
  signal: AbortSignal
): boolean {
  if (signal.aborted) return false;
  if (!outcome.ok) {
    if (isAbortError(outcome.error)) return false;
    if (outcome.error instanceof TelegramRetryQueueFullError) return false;
    if (isDefinitiveClientRejection(outcome.error)) return false;
    return true;
  }
  if (isRawApiOk(outcome.response)) return hadAmbiguousSupergroupKick;
  if (isRawClientErrorResponse(outcome.response)) return false;
  if (rawApiErrorCode(outcome.response) === 429) return false;
  return true;
}

/**
 * 在封禁复查探测本身失败或返回未知状态时，按首次封禁结果收尾：原失败继续抛出、
 * 并发不确定纯踢人后的成功响应转为核验失败异常，其余原始失败响应原样返回。
 * @param banOutcome 首次封禁请求的同步结算结果。
 * @param cause 可选的底层探测异常。
 * @returns 可原样返回的原始非成功响应。
 */
function settleUnverifiedBanOutcome(
  banOutcome: CoordinatedJobOutcome,
  cause?: unknown
): unknown {
  if (!banOutcome.ok) throw banOutcome.error;
  if (isRawApiOk(banOutcome.response)) {
    throw cause !== undefined
      ? new Error("Telegram ban verification failed after concurrent kick.", { cause })
      : new Error("Telegram ban verification failed after concurrent kick.");
  }
  return banOutcome.response;
}

/**
 * 调度受协调的封禁请求（`banChatMember` 且 `revoke_messages: true`）：
 * 取消同成员待发纯踢人、等待已发到网络层的纯踢人/解封/先前封禁结算后再发封禁，
 * 对不确定结局或并发不确定超级群纯踢人执行原始 `getChatMember` 状态复查与必要补偿封禁。
 * @param options 下游调用、封禁载荷、动作描述符、取消信号与出站闸门原语。
 * @returns 确认后的原始 Bot API 响应。
 */
export async function runCoordinatedBan({
  previous,
  payload,
  op,
  jobSignal,
  gate,
}: CoordinatedActionRequestOptions<BanChatMemberPayload>): Promise<unknown> {
  const session: CoordinatedBanSession = beginCoordinatedBan(op.chatId, op.userId);
  const holdHolder: { current: CoordinationActivityHold | null } = { current: null };
  const ensureHold = (): void => {
    if (holdHolder.current === null && !jobSignal.aborted) {
      holdHolder.current = gate.acquireActivityHold(jobSignal);
    }
  };
  const takeHold = (): CoordinationActivityHold | null => {
    const taken: CoordinationActivityHold | null = holdHolder.current;
    holdHolder.current = null;
    return taken;
  };
  try {
    let hadAmbiguousSupergroupKick: boolean = session.priorAmbiguousSupergroupKick;
    let allowDuringQuiesce: boolean = false;
    if (session.hasPriorWork) {
      ensureHold();
      hadAmbiguousSupergroupKick = await session.waitForPrior(jobSignal);
      allowDuringQuiesce = true;
    }
    const previousBanHold: CoordinationActivityHold | null = takeHold();
    const banPromise: Promise<unknown> = gate.runGateJob({
      category: "kick",
      signal: jobSignal,
      allowDuringQuiesce,
      execute: (requestSignal: AbortSignal): Promise<unknown> =>
        previous("banChatMember", payload, telegramSignal(requestSignal)),
      onSettled: (settled: CoordinatedJobOutcome): void => {
        if (
          !session.isSupersededByExplicitUnban() &&
          isAmbiguousBanOutcome(settled, hadAmbiguousSupergroupKick, jobSignal)
        ) {
          ensureHold();
        }
      },
    });
    previousBanHold?.release();
    let banOutcome: CoordinatedJobOutcome;
    try {
      banOutcome = { ok: true, response: await banPromise };
    } catch (error: unknown) {
      banOutcome = { ok: false, error };
    }
    if (!isAmbiguousBanOutcome(banOutcome, hadAmbiguousSupergroupKick, jobSignal)) {
      if (banOutcome.ok) {
        if (isRawApiOk(banOutcome.response)) session.clearAmbiguousSupergroupKick();
        return banOutcome.response;
      }
      throw banOutcome.error;
    }
    if (session.isSupersededByExplicitUnban() || jobSignal.aborted) {
      if (jobSignal.aborted) throw jobAbortReason(jobSignal);
      if (banOutcome.ok) return banOutcome.response;
      throw banOutcome.error;
    }
    let probeResponse: unknown;
    try {
      const previousProbeHold: CoordinationActivityHold | null = takeHold();
      const probePromise: Promise<unknown> = gate.runGateJob({
        category: "query",
        signal: jobSignal,
        allowDuringQuiesce: true,
        execute: (requestSignal: AbortSignal): Promise<unknown> => previous("getChatMember", {
          chat_id: payload.chat_id,
          user_id: payload.user_id,
        }, telegramSignal(requestSignal)),
        onSettled: (settled: CoordinatedJobOutcome): void => {
          if (
            !jobSignal.aborted &&
            !session.isSupersededByExplicitUnban() &&
            settled.ok &&
            isRawSuccess(settled.response)
          ) {
            const probedStatus: ChatMemberBanStatus =
              classifyChatMemberBanStatus(settled.response.result);
            if (probedStatus === "left" || probedStatus === "present") ensureHold();
          }
        },
      });
      previousProbeHold?.release();
      probeResponse = await probePromise;
    } catch (probeError: unknown) {
      if (jobSignal.aborted || isAbortError(probeError)) throw probeError;
      return settleUnverifiedBanOutcome(banOutcome, probeError);
    }
    if (!isRawSuccess(probeResponse)) return settleUnverifiedBanOutcome(banOutcome);
    const banStatus: ChatMemberBanStatus = classifyChatMemberBanStatus(probeResponse.result);
    if (banStatus === "banned") {
      session.clearAmbiguousSupergroupKick();
      return banOutcome.ok && isRawApiOk(banOutcome.response)
        ? banOutcome.response
        : { ok: true, result: true };
    }
    if (banStatus === "admin") {
      if (!banOutcome.ok) throw banOutcome.error;
      return banOutcome.response;
    }
    if (banStatus === "unknown") return settleUnverifiedBanOutcome(banOutcome);
    if (session.isSupersededByExplicitUnban() || jobSignal.aborted) {
      if (jobSignal.aborted) throw jobAbortReason(jobSignal);
      if (banOutcome.ok) return banOutcome.response;
      throw banOutcome.error;
    }
    const previousCompensationHold: CoordinationActivityHold | null = takeHold();
    const compensationPromise: Promise<unknown> = gate.runGateJob({
      category: "kick",
      signal: jobSignal,
      allowDuringQuiesce: true,
      execute: (requestSignal: AbortSignal): Promise<unknown> => previous(
        "banChatMember",
        { ...payload, revoke_messages: true },
        telegramSignal(requestSignal)
      ),
    });
    previousCompensationHold?.release();
    const compensationResponse: unknown = await compensationPromise;
    if (isRawApiOk(compensationResponse)) session.clearAmbiguousSupergroupKick();
    return compensationResponse;
  } finally {
    session.finish();
    takeHold()?.release();
  }
}

/**
 * 调度受协调的显式解封请求（`unbanChatMember` 且 `only_if_banned: true`）：
 * 取代同成员封禁意图并在必要时排在在途封禁之后执行。
 * @param options 下游调用、解封载荷、动作描述符、取消信号与出站闸门原语。
 * @returns 原始 Bot API 响应。
 */
export async function runCoordinatedExplicitUnban({
  previous,
  payload,
  op,
  jobSignal,
  gate,
}: CoordinatedActionRequestOptions<UnbanChatMemberPayload>): Promise<unknown> {
  const session: CoordinatedExplicitUnbanSession =
    beginCoordinatedExplicitUnban(op.chatId, op.userId);
  let hold: CoordinationActivityHold | null = null;
  try {
    let allowDuringQuiesce: boolean = false;
    if (session.hasPriorWork) {
      hold = gate.acquireActivityHold(jobSignal);
      await session.waitForPrior(jobSignal);
      allowDuringQuiesce = true;
    }
    const previousHold: CoordinationActivityHold | null = hold;
    hold = null;
    const unbanPromise: Promise<unknown> = gate.runGateJob({
      category: "kick",
      signal: jobSignal,
      allowDuringQuiesce,
      execute: (requestSignal: AbortSignal): Promise<unknown> =>
        previous("unbanChatMember", payload, telegramSignal(requestSignal)),
    });
    previousHold?.release();
    return await unbanPromise;
  } finally {
    session.finish();
    hold?.release();
  }
}
