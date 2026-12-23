/**
 * 广告检测纯准入规则与引用类广告警告升级单记录状态归约（无 I/O、无容器、无计时器；
 * 容器与执行留在 `packages/workers/antiRaid/adDetect/`）。
 */
import {
  AD_DETECT_MAX_IN_FLIGHT,
  AD_DETECT_MAX_PENDING_SENDERS,
  AD_REFERENCE_WARNING_WINDOW_MS,
} from "../consts/antiRaid/adDetect";
import { isRecordedWithinExclusive } from "../libs/clockWindow";
import type {
  AdCandidateAdmissionInput,
  AdCandidateDecision,
  AdRequeueDecision,
} from "../types/states/adDetectAdmission";
import type {
  ReferencedAdWarningState,
  ReferencedAdWarningWindow,
} from "../types/states/adReferenceWarning";

/**
 * 管理员闸：非频道发送者且已命中 Worker 管理员缓存时跳过广告送检。
 * @param isChannel 发送者是否为频道身份。
 * @param knownAdmin Worker 侧管理员缓存是否认得该发送者；缓存冷时为 false。
 * @returns 非频道且已确认为管理员时返回 true，否则返回 false。
 */
export function isKnownAdminCandidate(isChannel: boolean, knownAdmin: boolean): boolean {
  return !isChannel && knownAdmin;
}

/**
 * 投递闸：决定已过管理员闸的候选消息是否并入该发送者的消息串。
 * 无正文且无贴纸/图片/自定义表情候选时返回 `ignore`。已在永久黑名单时，普通用户返回 `ignore`（封禁带
 * `revoke_messages` 撤回其消息），频道身份返回 `deleteStraggler`（`banChatSenderChat` 不撤回消息）。
 * 处置抑制窗口内一律返回 `deleteStraggler`：禁言、只踢不封与频道封禁都不撤回处置落地前发出的消息。
 * @param input 候选消息的投递准入判定输入。
 * @returns 投递准入决策（accept / ignore / deleteStraggler）。
 */
export function admitAdCandidate(input: AdCandidateAdmissionInput): AdCandidateDecision {
  if (input.textLength === 0 && !input.hasMediaCandidate) return "ignore";
  return admitNonEmptyAdCandidate(input.isChannel, input.blocked, input.recentlyDisposed);
}

/**
 * 已确证携带正文或媒体候选时的零对象分配投递准入判定（与 `admitAdCandidate` 语义完全一致）。
 * @param isChannel 发送者是否为频道或匿名管理员身份。
 * @param blocked 主线程投递时该发送者是否已在永久黑名单中。
 * @param recentlyDisposed 去重 TTL 窗口内该发送者键是否已被判为广告并发出处置。
 * @returns 投递准入决策（accept / ignore / deleteStraggler）。
 */
export function admitNonEmptyAdCandidate(
  isChannel: boolean,
  blocked: boolean,
  recentlyDisposed: boolean
): AdCandidateDecision {
  if (blocked) return isChannel ? "deleteStraggler" : "ignore";
  if (recentlyDisposed) return "deleteStraggler";
  return "accept";
}

/**
 * 排队闸：有未检内容且当前既未排队也不在途时返回 `enqueue`，否则返回 `skip`。
 * @param hasUncheckedContent 消息串中是否存在序号大于 `checkedSeq` 的未检测消息。
 * @param queued 该发送者键当前是否已在待检队列中排队。
 * @param inFlight 该发送者键当前是否有在途的广告检测请求。
 * @returns 排队决策（`enqueue` 或 `skip`）。
 */
export function admitAdRequeue(
  hasUncheckedContent: boolean,
  queued: boolean,
  inFlight: boolean
): AdRequeueDecision {
  if (!hasUncheckedContent) return "skip";
  if (queued || inFlight) return "skip";
  return "enqueue";
}

/**
 * 容量闸：待检发送者数是否已达 AD_DETECT_MAX_PENDING_SENDERS。
 * @param pendingSize 当前待检发送者包的数量。
 * @returns 已达到或超过容量上限时返回 true，否则返回 false。
 */
export function isNewAdBundleAtCapacity(pendingSize: number): boolean {
  return pendingSize >= AD_DETECT_MAX_PENDING_SENDERS;
}

/**
 * 在途闸：当前在途判定数是否已达 AD_DETECT_MAX_IN_FLIGHT。
 * @param inFlight 正在等待广告检测 provider 响应的键数。
 * @returns 已达到或超过在途上限时返回 true，否则返回 false。
 */
export function isAdDispatchSaturated(inFlight: number): boolean {
  return inFlight >= AD_DETECT_MAX_IN_FLIGHT;
}

/**
 * 构造引用类广告警告发送中状态。
 * @param generation 本次警告发送对应的 attempt 序号。
 * @returns 新建的 `sending` 状态对象。
 */
export function sendingReferencedAdWarningState(
  generation: number
): ReferencedAdWarningState {
  return { phase: "sending", generation };
}

/**
 * 在当前记录仍为同代 `sending` 时将其提交为 `warned` 状态；不匹配时原样返回 `current`。
 * @param current 当前键持有的警告状态记录。
 * @param generation 本次警告发送对应的 attempt 序号。
 * @param warnedAt 警告消息发送成功的墙钟毫秒时间戳。
 * @returns 提交后的新 `warned` 状态，或未变化时原样返回 `current`。
 */
export function commitReferencedAdWarning(
  current: ReferencedAdWarningState | undefined,
  generation: number,
  warnedAt: number
): ReferencedAdWarningState | undefined {
  if (current?.phase !== "sending" || current.generation !== generation) {
    return current;
  }
  return {
    phase: "warned",
    generation,
    warnedAt,
    expiresAt: warnedAt + AD_REFERENCE_WARNING_WINDOW_MS,
  };
}

/**
 * 判定发送失败时当前记录是否为待撤销的同代 `sending` 状态。
 * @param current 当前键持有的警告状态记录。
 * @param generation 本次警告发送对应的 attempt 序号。
 * @returns 当前记录为同代 `sending` 时返回 `true`。
 */
export function cancelsReferencedAdWarning(
  current: ReferencedAdWarningState | undefined,
  generation: number
): boolean {
  return current?.phase === "sending" && current.generation === generation;
}

/**
 * 判定警告记录在给定墙钟时刻 `at` 的窗口状态：非 `warned` 为 `none`；
 * `warnedAt <= at < expiresAt` 为 `active`；已到期或墙钟回拨（`at < warnedAt`）为 `stale`。
 * @param state 当前键持有的警告状态记录。
 * @param at 判定用的墙钟毫秒时间戳。
 * @returns 窗口状态（`none` / `active` / `stale`）。
 */
export function referencedAdWarningWindow(
  state: ReferencedAdWarningState | undefined,
  at: number
): ReferencedAdWarningWindow {
  if (state?.phase !== "warned") return "none";
  return isRecordedWithinExclusive(state.warnedAt, at, state.expiresAt - state.warnedAt)
    ? "active"
    : "stale";
}
