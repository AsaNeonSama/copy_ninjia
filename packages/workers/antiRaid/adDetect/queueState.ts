/**
 * 广告判定队列认领、待检消息束容量记账与处置抑制表访问（Anti-Raid Worker 侧，状态位于
 * `cache/workers/antiRaid/adDetect.ts`，跨模块约束见 `docs/cn/04-invariants.md`）。
 */

import { logger } from "../../../infra/logger";
import {
  adDetectCapacitySaturated,
  adDetectQueue,
  adDetectSaturated,
  inFlightAdDetectKeys,
  pendingAdBundleCount,
  pendingAdMessages,
  queuedAdDetectKeys,
  recentJoinAdminExemptions,
  recentlyDisposedAdKeys,
} from "../../../cache/workers/antiRaid/adDetect";
import {
  AD_DETECT_JUDGED_RETENTION_WINDOW_MS,
  AD_DETECT_MAX_IN_FLIGHT,
  AD_DETECT_MAX_PENDING_SENDERS,
  AD_DETECT_SENDER_NAME_MAX_CHARS,
} from "../../../consts/antiRaid/adDetect";
import { sanitizeInline, truncateInline } from "../../../libs/text";
import { admitAdRequeue } from "../../../states/adDetect";
import { freshHumanAdminIds } from "../adminCache";
import { enforceBundleCapacity, latestSeq, pruneConsumedContext } from "./bundle";
import { requireVerificationKey, verificationKey } from "../../../libs/verificationKey";
import type { ParsedVerificationKey } from "../../../libs/verificationKey";
import type {
  AdCandidateEntry,
  AdCandidateMessage,
  AdMessageBundle,
} from "../../../types/antiRaid/adDetect";
import type { TelegramIdentityMetadata } from "../../../types/identityPolicy";
import type { AdRequeueDecision } from "../../../types/states/adDetectAdmission";

/** 消息束入队前置准入检查的参数（普通候选与入群显示名称候选共用）。 */
export interface PrepareAdBundleAdmissionParams {
  /** 目标群 ID。 */
  readonly chatId: number;
  /** 发送者或入群成员 ID。 */
  readonly senderId: number;
  /** 发送者是否为频道马甲。 */
  readonly isChannel: boolean;
  /** 发送者是否已命中永久黑名单。 */
  readonly blocked: boolean;
  /** 本次观测毫秒时间戳。 */
  readonly now: number;
  /** 为 `true` 时先核查近期入群管理员豁免表，命中则直接跳过。 */
  readonly checkJoinAdminExemption?: boolean;
}

/** 消息束前置准入通过后向入队调用方返回的状态快照。 */
export interface AdBundleAdmissionState {
  /** 已有待检消息束；首次到达时为 `undefined`。 */
  readonly existing: AdMessageBundle | undefined;
  /** 按需计算并复用的 `chatId:senderId` 键；未触碰抑制表且无已有消息束时为 `undefined`。 */
  readonly key: string | undefined;
  /** 该键是否仍处于近期广告处置抑制窗口内。 */
  readonly recentlyDisposed: boolean;
}

/** 消息束发送者送检姓名解析结果。 */
export interface ResolvedBundleSenderName {
  /** 复用已有消息束缓存的姓名；姓或名发生变化或新建消息束时为 `undefined`。 */
  readonly knownSenderName: string | undefined;
  /** 本条候选对应的规范化送检姓名（频道马甲恒为空串）。 */
  readonly senderName: string;
}

/** 创建或就地更新待检消息束（`AdMessageBundle`）的共用参数。 */
export interface UpsertAdMessageBundleParams {
  /** 已有待检消息束；新建时为 `undefined`。 */
  readonly existing: AdMessageBundle | undefined;
  /** 可复用的 `chatId:senderId` 键；缺省时由 `verificationKey` 计算。 */
  readonly key: string | undefined;
  /** 目标群 ID。 */
  readonly chatId: number;
  /** 发送者 ID。 */
  readonly senderId: number;
  /** 候选携带的展示身份元数据字段。 */
  readonly message: Readonly<Pick<AdCandidateMessage, "firstName" | "lastName" | "username">>;
  /** 复用已有消息束缓存的姓名；为 `undefined` 时同步更新 `bundle.meta` 与 `bundle.senderName`。 */
  readonly knownSenderName: string | undefined;
  /** 本次规范化后的送检姓名。 */
  readonly senderName: string;
  /** 是否为频道马甲消息束。 */
  readonly isChannel: boolean;
  /** 本次事件是否标记处于入群验证窗口内（对已有消息束取布尔并集）。 */
  readonly justJoined: boolean;
}

/**
 * 从候选消息自带的 `firstName`、`lastName` 生成单行送检姓名（纯函数，不读缓存，不查询 Telegram）。
 *
 * @param meta 包含 `firstName` 与 `lastName` 的只读身份元数据。
 * @returns 规范化并截断后的单行送检姓名字符串。
 */
export function formatAdSenderName(
  meta: Readonly<Pick<TelegramIdentityMetadata, "firstName" | "lastName">>
): string {
  const firstName: string = truncateInline(sanitizeInline(meta.firstName), AD_DETECT_SENDER_NAME_MAX_CHARS);
  const lastName: string = truncateInline(sanitizeInline(meta.lastName), AD_DETECT_SENDER_NAME_MAX_CHARS);
  if (firstName.length === 0) return lastName;
  return lastName.length === 0 ? firstName : `${firstName} ${lastName}`;
}

/**
 * 执行待检消息束入队前的共用准入流水线：
 * 按序检查已有束、可选入群管理员豁免、近期处置抑制标记、新建容量上限、已消费上下文裁剪及本群真人管理员缓存。
 *
 * @param params 群与发送者标识、频道/黑名单标记与观测时刻。
 * @returns 通过准入时返回现有消息束与抑制标记状态；应跳过入队时返回 `undefined`。
 */
export function prepareAdBundleAdmission({
  chatId,
  senderId,
  isChannel,
  blocked,
  now,
  checkJoinAdminExemption = false,
}: PrepareAdBundleAdmissionParams): AdBundleAdmissionState | undefined {
  const existing: AdMessageBundle | undefined = pendingAdBundle(chatId, senderId);
  let key: string | undefined = existing?.key;
  if (
    checkJoinAdminExemption &&
    recentJoinAdminExemptions.size > 0 &&
    hasActiveJoinAdminExemption(key ??= verificationKey(chatId, senderId))
  ) {
    return undefined;
  }
  const recentlyDisposed: boolean = recentlyDisposedAdKeys.size > 0 &&
    hasActiveAdDisposalMarker(key ??= verificationKey(chatId, senderId));
  if (
    existing === undefined &&
    !blocked &&
    !recentlyDisposed &&
    rejectNewAdBundleAtCapacity()
  ) return undefined;
  if (existing !== undefined) pruneConsumedContext(existing, now);
  if (
    !isChannel &&
    freshHumanAdminIds(chatId, now)?.has(senderId) === true
  ) return undefined;
  return { existing, key, recentlyDisposed };
}

/**
 * 按已有消息束的姓名缓存解析本次送检姓名；姓与名未变时直接复用，频道马甲恒为空串。
 *
 * @param existing 已有待检消息束；新建时为 `undefined`。
 * @param message 候选携带的 `firstName` 与 `lastName`。
 * @param isChannel 发送者是否为频道马甲。
 * @returns 复用缓存结果与最终送检姓名。
 */
export function resolveBundleSenderName(
  existing: AdMessageBundle | undefined,
  message: Readonly<Pick<AdCandidateMessage, "firstName" | "lastName">>,
  isChannel: boolean
): ResolvedBundleSenderName {
  const knownSenderName: string | undefined =
    existing?.meta.firstName === message.firstName && existing.meta.lastName === message.lastName
      ? existing.senderName
      : undefined;
  const senderName: string = isChannel ? "" : knownSenderName ?? formatAdSenderName(message);
  return { knownSenderName, senderName };
}

/**
 * 返回已更新的既有消息束或按固定字段顺序构造的新消息束；
 * 既有消息束仅在姓名变化或 `username` 变化时刷新 `meta` 与 `senderName`，并对 `justJoined` 取并集。
 *
 * @param params 消息束创建或更新所需的全部字段。
 * @returns 准备就绪的待检消息束。
 */
export function upsertAdMessageBundle({
  existing,
  key,
  chatId,
  senderId,
  message,
  knownSenderName,
  senderName,
  isChannel,
  justJoined,
}: UpsertAdMessageBundleParams): AdMessageBundle {
  if (existing !== undefined) {
    if (knownSenderName === undefined || existing.meta.username !== message.username) {
      existing.meta = candidateIdentityMetadata(message);
      existing.senderName = senderName;
    }
    existing.justJoined ||= justJoined;
    return existing;
  }
  return {
    key: key ?? verificationKey(chatId, senderId),
    chatId,
    senderId,
    meta: candidateIdentityMetadata(message),
    senderName,
    isChannel,
    justJoined,
    entries: [],
    pendingDeleteIds: [],
    pendingDeleteOverflowed: false,
    uncheckedEvicted: false,
    nextSeq: 1,
    checkedSeq: 0,
    joinNameTracking: undefined,
    joinAdminExemptedSeq: 0,
  };
}

/**
 * 提取候选消息或入群名称候选携带的发送者身份元数据。
 *
 * @param message 待检候选消息或入群名称候选。
 * @returns 只读的发送者身份元数据。
 */
export function candidateIdentityMetadata(
  message: Readonly<Pick<AdCandidateMessage, "firstName" | "lastName" | "username">>
): Readonly<TelegramIdentityMetadata> {
  return {
    firstName: message.firstName,
    lastName: message.lastName,
    username: message.username,
  };
}

/**
 * 判断消息束中是否已存在携带非空送检文本的条目（即当前发送者姓名已进入送检上下文）。
 *
 * @param entries 消息束现有的条目列表。
 * @returns 任一条目 `text` 非空时返回 `true`。
 */
export function hasTextEntry(
  entries: readonly AdCandidateEntry[] | undefined
): boolean {
  if (entries === undefined) return false;
  for (const entry of entries) {
    if (entry.text.length > 0) return true;
  }
  return false;
}

/**
 * 将新建候选条目写入消息束、裁剪单发送者容量上限，按需登记新消息束并重新排队待检键。
 *
 * @param bundle 待写入的发送者消息束。
 * @param entry 新构造的候选条目。
 * @param isNew 该消息束是否为本次新建且尚未登记进 `pendingAdMessages`。
 */
export function commitAdBundleEntry(
  bundle: AdMessageBundle,
  entry: AdCandidateEntry,
  isNew: boolean
): void {
  bundle.entries.push(entry);
  enforceBundleCapacity(bundle);
  if (isNew) storeBundle(bundle);
  requeueIfUnchecked(bundle.key, bundle);
}

/**
 * 若消息束仍有未判内容且该键未排队、不在途，则同步登记 `queuedAdDetectKeys` 并推入 `adDetectQueue`。
 *
 * @param key `chatId:userId` 格式的队列键。
 * @param bundle 待检消息束。
 */
export function requeueIfUnchecked(key: string, bundle: AdMessageBundle): void {
  const decision: AdRequeueDecision = admitAdRequeue(
    latestSeq(bundle) > bundle.checkedSeq,
    queuedAdDetectKeys.has(key),
    inFlightAdDetectKeys.has(key)
  );
  if (decision === "skip") return;
  queuedAdDetectKeys.add(key);
  adDetectQueue.push(key);
}

/**
 * 读取指定群与发送者的待检消息束。
 *
 * @param chatId 目标群 ID。
 * @param senderId 发送者 ID。
 * @returns 匹配的待检消息束；不存在时返回 `undefined`。
 */
export function pendingAdBundle(chatId: number, senderId: number): AdMessageBundle | undefined {
  return pendingAdMessages.get(chatId)?.get(senderId);
}

/**
 * 按队列键读取待检消息束。
 *
 * @param key `chatId:userId` 格式的队列键。
 * @returns 匹配的待检消息束；不存在时返回 `undefined`。
 */
export function pendingAdBundleForKey(key: string): AdMessageBundle | undefined {
  const parsed: ParsedVerificationKey = requireVerificationKey(key);
  return pendingAdBundle(parsed.chatId, parsed.userId);
}

/**
 * 将新建的消息束存入 `pendingAdMessages` 并递增 `pendingAdBundleCount`、刷新容量饱和状态。
 *
 * @param bundle 新建的待检消息束。
 */
export function storeBundle(bundle: AdMessageBundle): void {
  let bundles: Map<number, AdMessageBundle> | undefined = pendingAdMessages.get(bundle.chatId);
  if (bundles === undefined) {
    bundles = new Map();
    pendingAdMessages.set(bundle.chatId, bundles);
  }
  bundles.set(bundle.senderId, bundle);
  pendingAdBundleCount.current++;
  refreshAdDetectCapacitySaturation();
}

/**
 * 删除指定群与发送者的消息束并刷新容量饱和状态。
 *
 * @param chatId 目标群 ID。
 * @param senderId 发送者 ID。
 */
export function deletePendingAdBundle(chatId: number, senderId: number): void {
  const bundles: Map<number, AdMessageBundle> | undefined = pendingAdMessages.get(chatId);
  if (bundles?.delete(senderId) !== true) return;
  pendingAdBundleCount.current--;
  if (bundles.size === 0) pendingAdMessages.delete(chatId);
  refreshAdDetectCapacitySaturation();
}

/**
 * 删除指定群的全部待检消息束并刷新容量饱和状态。
 *
 * @param chatId 目标群 ID。
 */
export function deletePendingAdBundlesInChat(chatId: number): void {
  const bundles: Map<number, AdMessageBundle> | undefined = pendingAdMessages.get(chatId);
  if (bundles === undefined) return;
  pendingAdBundleCount.current -= bundles.size;
  pendingAdMessages.delete(chatId);
  refreshAdDetectCapacitySaturation();
}

/**
 * 删除指定发送者在各群的待检消息束并刷新容量饱和状态。
 *
 * @param senderId 发送者 ID。
 */
export function deletePendingAdBundlesOfSender(senderId: number): void {
  let deleted: boolean = false;
  for (const [chatId, bundles] of pendingAdMessages) {
    if (!bundles.delete(senderId)) continue;
    deleted = true;
    pendingAdBundleCount.current--;
    if (bundles.size === 0) pendingAdMessages.delete(chatId);
  }
  if (deleted) refreshAdDetectCapacitySaturation();
}

/** 清空全部待检消息束并重置计数。 */
export function clearPendingAdBundles(): void {
  pendingAdMessages.clear();
  pendingAdBundleCount.current = 0;
}

/**
 * 判定处置抑制记录是否仍在 `AD_DETECT_JUDGED_RETENTION_WINDOW_MS` 单调时钟窗口内（见 `docs/cn/04-invariants.md`）。
 *
 * @param disposedAt 记录处置时的单调时钟毫秒读数。
 * @param now 当前单调时钟毫秒读数。
 * @returns 仍在抑制窗口内时返回 `true`。
 */
function adDisposalMarkerActive(disposedAt: number, now: number): boolean {
  const elapsedMs: number = now - disposedAt;
  return elapsedMs >= 0 && elapsedMs < AD_DETECT_JUDGED_RETENTION_WINDOW_MS;
}

/**
 * 查询指定键是否存在未过期的处置抑制记录；已过期记录在读取时即地删除。
 *
 * @param key `chatId:userId` 格式的队列键。
 * @returns 存在未过期处置抑制记录时返回 `true`。
 */
export function hasActiveAdDisposalMarker(key: string): boolean {
  const disposedAt: number | undefined = recentlyDisposedAdKeys.get(key);
  if (disposedAt === undefined) return false;
  if (adDisposalMarkerActive(disposedAt, performance.now())) return true;
  recentlyDisposedAdKeys.delete(key);
  return false;
}

/**
 * 扫描并清理已过期的处置抑制记录。
 *
 * @param now 当前单调时钟毫秒读数，默认取 `performance.now()`。
 */
export function expireAdDetectDisposalMarkers(now: number = performance.now()): void {
  recentlyDisposedAdKeys.forEach((disposedAt: number, key: string): void => {
    if (!adDisposalMarkerActive(disposedAt, now)) recentlyDisposedAdKeys.delete(key);
  });
}

/**
 * 查询指定键是否存在未过期的入群管理员豁免记录；已过期记录在读取时即地删除。
 *
 * @param key `chatId:userId` 格式的队列键。
 * @returns 存在未过期入群管理员豁免记录时返回 `true`。
 */
export function hasActiveJoinAdminExemption(key: string): boolean {
  const exemptedAt: number | undefined = recentJoinAdminExemptions.get(key);
  if (exemptedAt === undefined) return false;
  if (adDisposalMarkerActive(exemptedAt, performance.now())) return true;
  recentJoinAdminExemptions.delete(key);
  return false;
}

/**
 * 扫描并清理已过期的入群管理员豁免记录。
 *
 * @param now 当前单调时钟毫秒读数，默认取 `performance.now()`。
 */
export function expireJoinAdminExemptions(now: number = performance.now()): void {
  recentJoinAdminExemptions.forEach((exemptedAt: number, key: string): void => {
    if (!adDisposalMarkerActive(exemptedAt, now)) recentJoinAdminExemptions.delete(key);
  });
}

/**
 * 判定待检发送者总数是否已达 `AD_DETECT_MAX_PENDING_SENDERS` 上限并记录容量边沿日志。
 *
 * @returns 已达上限需拒绝新建消息束时返回 `true`。
 */
export function rejectNewAdBundleAtCapacity(): boolean {
  if (pendingAdBundleCount.current < AD_DETECT_MAX_PENDING_SENDERS) return false;
  noteAdDetectCapacitySaturation(true);
  return true;
}

/**
 * 在主线程拒绝处置、完成非全局封禁处置或全局封禁取得确定结果后移除该发送者的处置抑制记录。
 *
 * @param chatId 目标群 ID。
 * @param senderId 发送者 ID。
 */
export function releaseAdDetectDedupKey(chatId: number, senderId: number): void {
  recentlyDisposedAdKeys.delete(verificationKey(chatId, senderId));
}

/**
 * 记录在途判定数量触顶或恢复的边沿日志。
 *
 * @param saturated 当前在途判定是否已达上限。
 */
export function noteAdDetectSaturation(saturated: boolean): void {
  if (saturated === adDetectSaturated.current) return;
  adDetectSaturated.current = saturated;
  if (saturated) {
    logger.error(
      "Ad detection reached its in-flight ceiling.",
      { inFlightLimit: AD_DETECT_MAX_IN_FLIGHT, queuedKeys: adDetectQueue.size }
    );
  } else {
    logger.info("Ad detection dropped back below its in-flight ceiling.");
  }
}

/**
 * 记录待检发送者容量触顶或恢复的边沿日志。
 *
 * @param saturated 当前待检发送者数是否已达容量上限。
 */
function noteAdDetectCapacitySaturation(saturated: boolean): void {
  if (saturated === adDetectCapacitySaturated.current) return;
  adDetectCapacitySaturated.current = saturated;
  if (saturated) {
    logger.error(
      "Ad detection reached its pending-key ceiling; new distinct senders will be rejected until capacity recovers.",
      { pendingKeyLimit: AD_DETECT_MAX_PENDING_SENDERS }
    );
  } else {
    logger.info("Ad detection pending-key capacity recovered below its ceiling.");
  }
}

/** 根据当前 `pendingAdBundleCount` 刷新容量饱和状态。 */
function refreshAdDetectCapacitySaturation(): void {
  noteAdDetectCapacitySaturation(
    pendingAdBundleCount.current >= AD_DETECT_MAX_PENDING_SENDERS
  );
}
