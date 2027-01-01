/**
 * 广告检测纯准入规则（无 I/O、无容器、无计时器；
 * 容器与执行留在 `packages/workers/antiRaid/adDetect/`，引用类广告警告状态机位于 `packages/states/adReferenceWarning.ts`）。
 */
import type {
  AdCandidateDecision,
  AdRequeueDecision,
} from "../types/states/adDetectAdmission";

/**
 * 已确证携带正文、入群显示名或媒体候选时的零对象分配投递准入判定：
 * 已在永久黑名单时，普通用户返回 `ignore`（封禁带 `revoke_messages` 撤回其消息），
 * 频道身份返回 `deleteStraggler`（`banChatSenderChat` 不撤回消息）。
 * 处置抑制窗口内一律返回 `deleteStraggler`：禁言、只踢不封与频道封禁都不撤回处置落地前发出的消息。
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
