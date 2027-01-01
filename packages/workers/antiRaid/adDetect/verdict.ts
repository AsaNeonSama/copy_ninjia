/**
 * 单个待检键的广告分类、引用归因与处置编排（Anti-Raid Worker 侧）：
 * - 送检前由 `selectAdBundleEntries` 定格入选条目与水位；
 * - 先经 `./blacklistFastPath.ts` 执行贴纸与自定义表情包黑名单快路径，未命中时再调用 AI 分类；
 * - 按分类与归因结果分派：非广告/未知仅推进 `checkedSeq`，命中黑名单或本人姓名/正文命中广告直接处置，
 *   仅引用内容命中广告且未处于警告窗口时交由 `./referencedWarning.ts` 发警告并清理警告前消息，警告窗口内再次命中则升级处置。
 */

import {
  matchCustomEmojiBlacklistFastPath,
  matchStickerBlacklistFastPath,
} from "./blacklistFastPath";
import type { CustomEmojiBlacklistMatchResult } from "./blacklistFastPath";
import {
  filterAllowedAdDetectPackNames,
  isAdDetectDecisionEnabled,
} from "./ai/decisionShared";
import { classifyAdText } from "./classifier";
import { disposeAdSender } from "./disposal";
import { resolveAdBundleMedia } from "./media";
import { warnReferencedOnlySender } from "./referencedWarning";
import { adDetectAgentConfigSnapshot } from "../../../config/agent";
import { currentAdDetectPunishment } from "../../../config/adDetectConfig";
import { isChatHumanAdmin } from "../adminCache";
import { logger } from "../../../infra/logger";
import {
  adVerdictTruePublishHolder,
  adDetectStopping,
  adDetectVisionSupport,
  adPackBlacklistCounts,
  inFlightAdDetectKeys,
  recentlyDisposedAdKeys,
  referencedAdWarningStates,
} from "../../../cache/workers/antiRaid/adDetect";
import { EMPTY_RESOLVED_AD_BUNDLE_MEDIA } from "../../../consts/antiRaid/adDetect/limits";
import {
  containsReferencedAdContent,
  formatAdBundleText,
  formatDirectAdBundleText,
  formatJoinNameBundleText,
  selectAdBundleEntries,
  settlePendingDeleteIdsOnNotAd,
} from "./bundle";
import {
  deletePendingAdBundle,
  pendingAdBundle,
  requeueIfUnchecked,
} from "./queueState";
import type {
  AdBundleMediaSlice,
  AdBundleSelection,
  AdCandidateEntry,
  AdMessageBundle,
  AdVerdict,
  ClassifyAdBundleOptions,
  ResolvedAdBundleMedia,
} from "../../../types/antiRaid/adDetect";
import type { AdDetectAgentConfig } from "../../../types/config";

/**
 * 核查发送者是否为本群真人管理员（频道身份直接返回 false，真人成员经 `isChatHumanAdmin` 查询；
 * 含匿名真人管理员本人保护，排除机器人）。
 *
 * @param bundle 待检消息束。
 * @returns 确认为真人管理员返回 `true`，非管理员返回 `false`，无法确认时返回 `undefined`。
 */
async function isAdminSender(bundle: AdMessageBundle): Promise<boolean | undefined> {
  if (bundle.isChannel) return false;
  return await isChatHumanAdmin(bundle.chatId, bundle.senderId, "sender");
}

/** 单次消息束广告分类与引用归因的结果。 */
type AdDetectionOutcome =
  | { readonly kind: "notAd" }
  | { readonly kind: "unknown" }
  | { readonly kind: "directAd"; readonly verdict: AdVerdict; readonly triggeredByJoinName: boolean }
  | { readonly kind: "referencedOnly"; readonly verdict: AdVerdict };

/** 本次送检条目快照中文本与视觉媒体的单遍扫描摘要。 */
interface AdBundleContentSummary {
  /** 任一未检条目（`seq > bundle.checkedSeq`）含有非空送检文本。 */
  readonly hasUncheckedText: boolean;
  /** 任一未检条目（`seq > bundle.checkedSeq`）携带视觉媒体标识。 */
  readonly hasUncheckedMedia: boolean;
  /** 任一条目（含已判上下文）携带视觉媒体标识。 */
  readonly hasAnyMedia: boolean;
}

/**
 * 检查单条候选条目是否携带可供视觉检测的媒体标识（贴纸、普通图片/图片文件或自定义表情）。
 *
 * @param entry 候选条目。
 * @returns 携带任一视觉媒体标识时返回 `true`。
 */
function hasEntryAdMedia(entry: AdCandidateEntry): boolean {
  return (
    entry.stickerFileId !== undefined ||
    entry.imageFileId !== undefined ||
    (entry.customEmojiIds !== undefined && entry.customEmojiIds.length > 0)
  );
}

/**
 * 单遍扫描本次送检条目快照，汇总未检文本、未检视觉媒体与整串视觉媒体的存在性。
 *
 * @param checkedSeqBefore 本轮送检开始前的已检水位。
 * @param judged 本次送检入选的条目快照。
 * @returns 条目快照的文本与视觉媒体摘要。
 */
function summarizeBundleEntries(
  checkedSeqBefore: number,
  judged: readonly AdCandidateEntry[]
): AdBundleContentSummary {
  let hasUncheckedText: boolean = false;
  let hasUncheckedMedia: boolean = false;
  let hasAnyMedia: boolean = false;
  for (const entry of judged) {
    const isUnchecked: boolean = entry.seq > checkedSeqBefore;
    if (isUnchecked && entry.text.length > 0) {
      hasUncheckedText = true;
    }
    if (hasEntryAdMedia(entry)) {
      hasAnyMedia = true;
      if (isUnchecked) hasUncheckedMedia = true;
    }
    if (hasUncheckedText && hasUncheckedMedia) break;
  }
  return { hasUncheckedText, hasUncheckedMedia, hasAnyMedia };
}

/**
 * 组装交给分类器的单次多模态请求入参（保持固定对象形态，空数组字段显式置为 `undefined`）。
 *
 * @param text 按行编号的待判定消息文本。
 * @param justJoined 发送者是否处于入群验证窗口内。
 * @param slice 本轮对应的多模态附件与包归因候选切片。
 * @returns 广告消息束分类入参。
 */
function buildClassifyOptions(
  text: string,
  justJoined: boolean,
  slice: AdBundleMediaSlice
): ClassifyAdBundleOptions {
  return {
    text,
    justJoined,
    attachments: slice.attachments.length > 0 ? slice.attachments : undefined,
    stickerPackCandidates:
      slice.stickerPackCandidates.length > 0 ? slice.stickerPackCandidates : undefined,
    emojiPackCandidates:
      slice.emojiPackCandidates.length > 0 ? slice.emojiPackCandidates : undefined,
  };
}

/**
 * 清洗模型广告判定结果中的贴纸包与自定义表情包归因字段：仅保留本轮候选内且合法的包名，空数组省略。
 *
 * @param verdict 模型返回的原始广告判定结果。
 * @param slice 本轮送检对应的多模态切片。
 * @returns 清洗归因字段后的广告判定结果。
 */
function sanitizePackAttribution(
  verdict: AdVerdict,
  slice: AdBundleMediaSlice
): AdVerdict {
  const adStickerPacks: readonly string[] | undefined =
    filterAllowedAdDetectPackNames(verdict.adStickerPacks, slice.stickerPackCandidates);
  const adEmojiPacks: readonly string[] | undefined =
    filterAllowedAdDetectPackNames(verdict.adEmojiPacks, slice.emojiPackCandidates);
  return {
    isAd: verdict.isAd,
    reason: verdict.reason,
    ...(adStickerPacks !== undefined ? { adStickerPacks } : {}),
    ...(adEmojiPacks !== undefined ? { adEmojiPacks } : {}),
  };
}

/** `resolveTriggeredByJoinName` 归因本次直接广告命中是否由未检入群名称触发的入参。 */
interface ResolveTriggeredByJoinNameParams {
  /** 待检消息束。 */
  readonly bundle: AdMessageBundle;
  /** 本次送检入选的条目快照。 */
  readonly judged: readonly AdCandidateEntry[];
  /** 本轮送检开始前的已检水位。 */
  readonly checkedSeqBefore: number;
  /**
   * 若本轮引用归因已以完全等价的纯文本、空媒体切片与相同 `justJoined` 事实确认 `directVerdict.isAd === true`，
   * 传入该次送检的 `directText`；当未检入群名称文本与之完全一致时直接复用阳性结果，避免重复第 3 次 AI 请求。
   */
  readonly reusableDirectAdText?: string;
}

/**
 * 判断本次直接广告命中是否由新成员入群显示名称触发：
 * - 无未检入群名称条目（`seq > checkedSeqBefore`）时返回 `false`；
 * - 未检条目全为入群名称条目时直接返回 `true`；
 * - 未检条目同时包含入群名称与普通发言时，仅当当前处罚配置为 `mute` 时对未检入群名称补做一次分类归因
 *   （若本轮无媒体直发归因已对完全一致的文本与入群事实得出阳性结论则直接复用），
 *   确认名称本身构成广告返回 `true`（主线程据此将 `mute` 降级为只踢不封），其余配置直接返回 `false`。
 *
 * @param params 消息束、送检条目快照、送检前水位及可选的可复用直发阳性文本。
 * @returns 由入群名称触发且需按移出处理时返回 `true`，否则返回 `false`。
 */
async function resolveTriggeredByJoinName({
  bundle,
  judged,
  checkedSeqBefore,
  reusableDirectAdText,
}: ResolveTriggeredByJoinNameParams): Promise<boolean> {
  let hasUncheckedJoinName: boolean = false;
  let hasUncheckedNonJoinEntry: boolean = false;
  for (const entry of judged) {
    if (entry.seq <= checkedSeqBefore) continue;
    if (entry.isJoinName) hasUncheckedJoinName = true;
    else hasUncheckedNonJoinEntry = true;
  }
  if (!hasUncheckedJoinName) return false;
  if (!hasUncheckedNonJoinEntry) return true;
  if (adDetectStopping.current || currentAdDetectPunishment()?.kind !== "mute") return false;
  const joinNameText: string = formatJoinNameBundleText(judged, checkedSeqBefore);
  if (joinNameText.length === 0) return false;
  if (reusableDirectAdText !== undefined && reusableDirectAdText === joinNameText) {
    return true;
  }
  try {
    const verdict: AdVerdict | null = await classifyAdText({
      text: joinNameText,
      justJoined: bundle.justJoined,
    });
    return verdict?.isAd === true;
  } catch (error: unknown) {
    logger.error(
      "Ad detection failed to attribute join name separately:",
      { chatId: bundle.chatId, senderId: bundle.senderId },
      error
    );
    return false;
  }
}

/**
 * 对选中条目按「贴纸与自定义表情黑名单快路径 -> 视觉素材准备 -> AI 分类与引用归因」顺序执行检测。
 *
 * @param bundle 待检消息束。
 * @param judged 本次送检入选的条目快照。
 * @param checkedSeqBefore 本轮送检开始前的已检水位。
 * @returns 广告分类与引用归因结果。
 */
async function classifyAdBundle(
  bundle: AdMessageBundle,
  judged: readonly AdCandidateEntry[],
  checkedSeqBefore: number
): Promise<AdDetectionOutcome> {
  let combinedVerdict: AdVerdict | null;
  let media: ResolvedAdBundleMedia;
  try {
    if (adPackBlacklistCounts.sticker > 0) {
      const stickerVerdict: AdVerdict | null =
        await matchStickerBlacklistFastPath(bundle, judged);
      if (stickerVerdict !== null) {
        return { kind: "directAd", verdict: stickerVerdict, triggeredByJoinName: false };
      }
    }
    let emojiQueryFailed: boolean = false;
    if (adPackBlacklistCounts.emoji > 0) {
      const emojiMatch: CustomEmojiBlacklistMatchResult =
        await matchCustomEmojiBlacklistFastPath(bundle, judged);
      if (emojiMatch.verdict !== null) {
        return { kind: "directAd", verdict: emojiMatch.verdict, triggeredByJoinName: false };
      }
      emojiQueryFailed = emojiMatch.queryFailed;
    }
    const summary: AdBundleContentSummary = summarizeBundleEntries(checkedSeqBefore, judged);
    if (!summary.hasUncheckedText && !summary.hasUncheckedMedia) return { kind: "notAd" };

    const agentConfig: AdDetectAgentConfig | null = adDetectAgentConfigSnapshot();
    const skipMediaDownloads: boolean =
      adDetectVisionSupport.current === "unsupported" && !isAdDetectDecisionEnabled(agentConfig);
    if (skipMediaDownloads && !summary.hasUncheckedText) return { kind: "notAd" };

    media = !skipMediaDownloads && summary.hasAnyMedia
      ? await resolveAdBundleMedia({
        bundle,
        judged,
        hasUncheckedText: summary.hasUncheckedText,
        skipCustomEmojiNetworkQuery: emojiQueryFailed,
      })
      : EMPTY_RESOLVED_AD_BUNDLE_MEDIA;
    if (!summary.hasUncheckedText && !media.hasUncheckedAttachments) {
      return { kind: "notAd" };
    }
    const combinedOptions: ClassifyAdBundleOptions = buildClassifyOptions(
      formatAdBundleText(judged),
      bundle.justJoined,
      media.combined
    );
    combinedVerdict = await classifyAdText(combinedOptions);
  } catch (error: unknown) {
    logger.error(
      "Ad detection failed to classify sender:",
      { chatId: bundle.chatId, senderId: bundle.senderId },
      error
    );
    return { kind: "unknown" };
  }
  if (combinedVerdict === null) return { kind: "unknown" };
  if (!combinedVerdict.isAd) return { kind: "notAd" };
  if (!containsReferencedAdContent(judged)) {
    const triggeredByJoinName: boolean = await resolveTriggeredByJoinName({
      bundle,
      judged,
      checkedSeqBefore,
    });
    return {
      kind: "directAd",
      verdict: sanitizePackAttribution(combinedVerdict, media.combined),
      triggeredByJoinName,
    };
  }

  const referencedVerdict: AdVerdict = { isAd: true, reason: combinedVerdict.reason };
  const directText: string = formatDirectAdBundleText(judged);
  if (directText.length === 0 && media.direct.attachments.length === 0) {
    return { kind: "referencedOnly", verdict: referencedVerdict };
  }
  try {
    const directJustJoined: boolean = bundle.justJoined;
    const directOptions: ClassifyAdBundleOptions = buildClassifyOptions(
      directText,
      directJustJoined,
      media.direct
    );
    const directVerdict: AdVerdict | null = await classifyAdText(directOptions);
    if (directVerdict === null) {
      logger.error(
        "Ad detection could not attribute referenced content; the direct-content classifier returned no verdict.",
        { chatId: bundle.chatId, senderId: bundle.senderId }
      );
      return { kind: "unknown" };
    }
    if (!directVerdict.isAd) {
      return { kind: "referencedOnly", verdict: referencedVerdict };
    }
    const reusableDirectAdText: string | undefined =
      directJustJoined === bundle.justJoined &&
      media.direct.attachments.length === 0 &&
      media.direct.stickerPackCandidates.length === 0 &&
      media.direct.emojiPackCandidates.length === 0
        ? directText
        : undefined;
    const triggeredByJoinName: boolean = await resolveTriggeredByJoinName({
      bundle,
      judged,
      checkedSeqBefore,
      reusableDirectAdText,
    });
    return {
      kind: "directAd",
      verdict: sanitizePackAttribution(directVerdict, media.direct),
      triggeredByJoinName,
    };
  } catch (error: unknown) {
    logger.error(
      "Ad detection failed to attribute referenced content:",
      { chatId: bundle.chatId, senderId: bundle.senderId },
      error
    );
    return { kind: "unknown" };
  }
}

/**
 * 读取本次送检中最后一条未检普通消息（`seq > checkedSeqBefore` 且 `!entry.isJoinName`）在入队时冻结的警告窗口状态；
 * 跳过入群名称条目，仅有入群名称时不升级引用处罚。
 *
 * @param selection 本次送检入选条目与水位快照。
 * @param checkedSeqBefore 本轮判定开始前的已检水位。
 * @returns 最后一条未检普通消息处于已公开警告窗口内时返回 `true`。
 */
function selectedWithinReferencedWarning(
  selection: AdBundleSelection,
  checkedSeqBefore: number
): boolean {
  for (let index: number = selection.entries.length - 1; index >= 0; index--) {
    const entry: AdCandidateEntry | undefined = selection.entries[index];
    if (entry === undefined || entry.seq <= checkedSeqBefore) break;
    if (entry.isJoinName) continue;
    return entry.withinReferencedWarning;
  }
  return false;
}

/**
 * 判断本次送检的未检入群名称条目是否在分类在途期间被 `adJoinAdminExempt` 豁免。
 *
 * @param judged 本次送检入选的条目快照。
 * @param checkedSeqBefore 本轮送检开始前的已检水位。
 * @param exemptedSeq 消息束已记录的入群管理员豁免最高序号。
 * @returns 存在落入豁免范围的未检入群名称条目时返回 `true`。
 */
function hasExemptedUncheckedJoinName(
  judged: readonly AdCandidateEntry[],
  checkedSeqBefore: number,
  exemptedSeq: number
): boolean {
  if (exemptedSeq <= checkedSeqBefore) return false;
  for (const entry of judged) {
    if (entry.isJoinName && entry.seq > checkedSeqBefore && entry.seq <= exemptedSeq) {
      return true;
    }
  }
  return false;
}

/**
 * 对单个队列键执行广告分类并根据归因结果推进水位、发送引用警告或执行封禁处置。
 *
 * @param key `chatId:userId` 格式的队列键。
 * @param bundle 待检消息束。
 */
export async function detectOne(
  key: string,
  bundle: AdMessageBundle
): Promise<void> {
  const checkedSeqBefore: number = bundle.checkedSeq;
  const selection: AdBundleSelection = selectAdBundleEntries(bundle);
  const judged: readonly AdCandidateEntry[] = selection.entries;
  const withinReferencedWarning: boolean =
    selectedWithinReferencedWarning(selection, checkedSeqBefore);
  let outcome: AdDetectionOutcome;
  let isAdmin: boolean | undefined;
  try {
    outcome = await classifyAdBundle(bundle, judged, checkedSeqBefore);
    if (
      outcome.kind === "directAd" ||
      outcome.kind === "referencedOnly"
    ) isAdmin = await isAdminSender(bundle);
  } finally {
    inFlightAdDetectKeys.delete(key);
  }
  if (adDetectStopping.current) return;
  if (hasExemptedUncheckedJoinName(judged, checkedSeqBefore, bundle.joinAdminExemptedSeq ?? 0)) {
    const current: AdMessageBundle | undefined = pendingAdBundle(bundle.chatId, bundle.senderId);
    if (current !== undefined) requeueIfUnchecked(key, current);
    return;
  }
  if (outcome.kind === "directAd" || outcome.kind === "referencedOnly") {
    adVerdictTruePublishHolder.current?.({
      type: "adVerdictTrue",
      chatId: bundle.chatId,
      senderId: bundle.senderId,
    });
  }
  const current: AdMessageBundle | undefined = pendingAdBundle(bundle.chatId, bundle.senderId);
  if (current !== bundle) {
    if (current !== undefined) requeueIfUnchecked(key, current);
    return;
  }
  bundle.checkedSeq = Math.max(bundle.checkedSeq, selection.checkedToSeq);
  if (outcome.kind === "notAd") {
    settlePendingDeleteIdsOnNotAd(bundle, selection.checkedToSeq);
    requeueIfUnchecked(key, bundle);
    return;
  }
  if (outcome.kind === "unknown") {
    requeueIfUnchecked(key, bundle);
    return;
  }
  if (isAdmin !== false) {
    logger.error(
      isAdmin === true
        ? "Ad detection flagged chat admin; skipping disposal."
        : "Ad detection flagged unverified sender; skipping disposal.",
      {
        chatId: bundle.chatId,
        senderId: bundle.senderId,
        reason: outcome.verdict.reason || null,
      }
    );
    if (isAdmin === true) {
      deletePendingAdBundle(bundle.chatId, bundle.senderId);
    } else {
      requeueIfUnchecked(key, bundle);
    }
    return;
  }
  if (outcome.kind === "referencedOnly" && !withinReferencedWarning) {
    await warnReferencedOnlySender(key, bundle, judged);
    return;
  }
  // 处置前移除待检消息束并写入单调时钟处置抑制表（见 docs/cn/04-invariants.md）。
  deletePendingAdBundle(bundle.chatId, bundle.senderId);
  recentlyDisposedAdKeys.set(key, performance.now());
  referencedAdWarningStates.delete(key);
  disposeAdSender({
    bundle,
    verdict: outcome.verdict,
    judged,
    ...(outcome.kind === "directAd" && outcome.triggeredByJoinName
      ? { triggeredByJoinName: true }
      : {}),
  });
}
