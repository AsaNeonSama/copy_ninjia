/**
 * 单个发送者待检消息束（AdMessageBundle）的容量裁剪、引用去重、送检切片与文本格式化。
 *
 * 淘汰时优先移除已判定条目（seq <= checkedSeq）；仅当全部条目均未判定且超出
 * AD_DETECT_MAX_MESSAGES_PER_SENDER 时，才丢弃最旧未判定条目的正文并将其 messageId 转入 pendingDeleteIds。
 */

import { logger } from "../../../infra/logger";
import { isRecordedWithinExclusive } from "../../../libs/clockWindow";
import { sanitizeInline } from "../../../libs/text";
import {
  AD_DETECT_BUNDLE_MAX_CHARS,
  AD_DETECT_JUDGED_RETENTION_WINDOW_MS,
  AD_DETECT_LINK_URL_MAX_CHARS,
  AD_DETECT_MAX_LINK_URLS,
  AD_DETECT_MAX_MESSAGES_PER_SENDER,
  AD_DETECT_MAX_PENDING_DELETE_IDS,
  AD_SAMPLE_CONTEXT_MAX_CHARS,
} from "../../../consts/antiRaid/adDetect/limits";
import type {
  AdBundleSelection,
  AdCandidateEntry,
  AdMessageBundle,
  AdPendingDeleteEntry,
  AdSampleContext,
} from "../../../types/antiRaid/adDetect";

/**
 * 淘汰超出 AD_DETECT_JUDGED_RETENTION_WINDOW_MS（含时钟回拨保护）且已判定（seq <= checkedSeq）的旧上下文条目，
 * 并同步清理已判定且超出保留窗口的预选溢出待删记录（未判定 `seq > checkedSeq` 的溢出记录始终保留）。
 * @param bundle 待裁剪的发送者消息束。
 * @param now 当前毫秒时间戳。
 */
export function pruneConsumedContext(bundle: AdMessageBundle, now: number): void {
  const entries: AdCandidateEntry[] = bundle.entries;
  const length: number = entries.length;
  let dropCount: number = 0;
  while (dropCount < length) {
    const entry: AdCandidateEntry | undefined = entries[dropCount];
    if (
      entry === undefined ||
      entry.seq > bundle.checkedSeq ||
      isRecordedWithinExclusive(entry.receivedAt, now, AD_DETECT_JUDGED_RETENTION_WINDOW_MS)
    ) break;
    dropCount += 1;
  }
  if (dropCount > 0) entries.splice(0, dropCount);

  const pendingDeletes: AdPendingDeleteEntry[] = bundle.pendingDeleteIds;
  if (pendingDeletes.length > 0) {
    let writeIndex: number = 0;
    for (const item of pendingDeletes) {
      if (
        item.seq > bundle.checkedSeq ||
        isRecordedWithinExclusive(item.receivedAt, now, AD_DETECT_JUDGED_RETENTION_WINDOW_MS)
      ) {
        pendingDeletes[writeIndex] = item;
        writeIndex += 1;
      }
    }
    pendingDeletes.length = writeIndex;
  }

  if (
    bundle.joinNameTracking !== undefined &&
    bundle.joinNameTracking.entrySeq <= bundle.checkedSeq &&
    !isRecordedWithinExclusive(
      bundle.joinNameTracking.observedAt,
      now,
      AD_DETECT_JUDGED_RETENTION_WINDOW_MS
    )
  ) {
    bundle.joinNameTracking = undefined;
  }
}

/**
 * `notAd` 裁决后仅结算已裁决范围（`seq <= checkedToSeq`）的溢出待删记录；
 * 异步分类在途期间新到达且 `seq > checkedToSeq` 的未分类溢出记录无条件保留供后续批次结算，不受墙钟回拨影响。
 * @param bundle 待结算的发送者消息束。
 * @param checkedToSeq 本次 `notAd` 裁决推进到的最大序号。
 */
export function settlePendingDeleteIdsOnNotAd(
  bundle: AdMessageBundle,
  checkedToSeq: number
): void {
  const pendingDeletes: AdPendingDeleteEntry[] = bundle.pendingDeleteIds;
  if (pendingDeletes.length === 0) return;
  let writeIndex: number = 0;
  for (const item of pendingDeletes) {
    if (item.seq > checkedToSeq) {
      pendingDeletes[writeIndex] = item;
      writeIndex += 1;
    }
  }
  pendingDeletes.length = writeIndex;
}

/**
 * 将单条待删消息记录追加进 `bundle.pendingDeleteIds`（受 `AD_DETECT_MAX_PENDING_DELETE_IDS` 约束，满载淘汰最早项并记边沿错误日志）。
 * @param bundle 发送者消息束。
 * @param item 待记录的待删消息条目。
 */
export function pushPendingDeleteId(
  bundle: AdMessageBundle,
  item: AdPendingDeleteEntry
): void {
  if (bundle.pendingDeleteIds.length >= AD_DETECT_MAX_PENDING_DELETE_IDS) {
    if (!bundle.pendingDeleteOverflowed) {
      bundle.pendingDeleteOverflowed = true;
      logger.error(
        "Ad detection filled the pending-delete list; the oldest ad messages will stay in the chat even if the sender is flagged.",
        {
          chatId: bundle.chatId,
          senderId: bundle.senderId,
          maxPendingDeleteIds: AD_DETECT_MAX_PENDING_DELETE_IDS,
        }
      );
    }
    bundle.pendingDeleteIds.shift();
  }
  bundle.pendingDeleteIds.push(item);
}

/**
 * 将消息束裁剪至 AD_DETECT_MAX_MESSAGES_PER_SENDER 上限：先淘汰已判定的旧上下文，
 * 仍超限时淘汰最旧未判定条目并将其 messageId（存在时）移入 pendingDeleteIds（上限 AD_DETECT_MAX_PENDING_DELETE_IDS）。
 * @param bundle 待裁剪的发送者消息束。
 */
export function enforceBundleCapacity(bundle: AdMessageBundle): void {
  while (
    bundle.entries.length > AD_DETECT_MAX_MESSAGES_PER_SENDER &&
    (bundle.entries[0]?.seq ?? Number.POSITIVE_INFINITY) <= bundle.checkedSeq
  ) {
    bundle.entries.shift();
  }
  while (bundle.entries.length > AD_DETECT_MAX_MESSAGES_PER_SENDER) {
    const evicted: AdCandidateEntry = bundle.entries.shift()!;
    if (!bundle.uncheckedEvicted) {
      bundle.uncheckedEvicted = true;
      logger.error(
        "Ad detection dropped never-judged message text; the burst filled the per-sender limit before the first tick, so that content never reaches the classifier.",
        {
          chatId: bundle.chatId,
          senderId: bundle.senderId,
          maxMessagesPerSender: AD_DETECT_MAX_MESSAGES_PER_SENDER,
        }
      );
    }
    if (evicted.messageId !== undefined) {
      pushPendingDeleteId(bundle, {
        messageId: evicted.messageId,
        seq: evicted.seq,
        receivedAt: evicted.receivedAt,
      });
    }
  }
}

/**
 * 返回消息束中最新一条消息的序号；消息束为空时返回无待判水位基线。
 * @param bundle 发送者消息束。
 * @returns 最新条目的单调序号；消息束为空时返回 0。
 */
export function latestSeq(bundle: AdMessageBundle): number {
  return bundle.entries[bundle.entries.length - 1]?.seq ?? 0;
}

/**
 * 将隐藏的 text_link URL 拼接在已截断的正文之后（受 AD_DETECT_MAX_LINK_URLS 与 AD_DETECT_LINK_URL_MAX_CHARS 约束）。
 * @param text 已截断的消息正文。
 * @param linkUrls 消息实体中提取的隐藏链接 URL 列表。
 * @returns 拼接去重后隐藏链接的送检文本。
 */
export function appendLinkUrls(
  text: string,
  linkUrls: readonly string[] | undefined
): string {
  if (linkUrls === undefined || linkUrls.length === 0) return text;
  const urls: string[] = [];
  for (const raw of linkUrls) {
    if (urls.length >= AD_DETECT_MAX_LINK_URLS) break;
    const url: string = sanitizeInline(raw).slice(0, AD_DETECT_LINK_URL_MAX_CHARS);
    if (url.length === 0 || text.includes(url) || urls.includes(url)) continue;
    urls.push(url);
  }
  if (urls.length === 0) return text;
  return text.length === 0 ? urls.join(" ") : `${text} ${urls.join(" ")}`;
}

/**
 * 判断消息束现有条目是否已包含指定引文片段。
 * @param entries 消息束现有的条目列表。
 * @param needle 待检查的引文片段。
 * @returns 任一条目正文已包含该片段时返回 true，否则返回 false。
 */
function entriesClaimContextPart(
  entries: readonly AdCandidateEntry[],
  needle: string
): boolean {
  for (const entry of entries) {
    if (entry.text.includes(needle)) return true;
  }
  return false;
}

/**
 * 裁剪单个被引用段或被回复原文（上限 AD_SAMPLE_CONTEXT_MAX_CHARS），为空时返回 undefined。
 * @param raw 原始文本片段。
 * @returns 截断后的非空片段，或 undefined。
 */
export function boundSampleContextPart(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  return raw.length > AD_SAMPLE_CONTEXT_MAX_CHARS
    ? raw.slice(0, AD_SAMPLE_CONTEXT_MAX_CHARS)
    : raw;
}

/**
 * 若单个引文片段非空且尚未出现在 `text` 或同束更早条目中，则追加到 `text` 末尾；避免构造临时上下文对象。
 * @param text 当前条目的发送者姓名与正文。
 * @param part 待检查并追加的单个引文片段（可为 undefined）。
 * @param entries 同束内更早的条目列表。
 * @returns 追加未重复引文片段后的送检文本。
 */
export function claimSampleContextPart(
  text: string,
  part: string | undefined,
  entries: readonly AdCandidateEntry[]
): string {
  if (
    part === undefined ||
    part.length === 0 ||
    text.includes(part) ||
    entriesClaimContextPart(entries, part)
  ) {
    return text;
  }
  return text.length === 0 ? part : `${text} ${part}`;
}

/**
 * 将尚未被当前正文或同束更早条目包含的被引用段（quote）与被回复原文（replyTo）拼接到送检正文末尾。
 * @param text 当前条目的发送者姓名与正文。
 * @param context 裁剪后的被引用段与被回复原文。
 * @param entries 同束内更早的条目列表。
 * @returns 追加未重复引用内容后的完整送检文本。
 */
export function claimSampleContextParts(
  text: string,
  context: AdSampleContext,
  entries: readonly AdCandidateEntry[]
): string {
  const withQuote: string = claimSampleContextPart(text, context.quote, entries);
  return context.replyTo === context.quote
    ? withQuote
    : claimSampleContextPart(withQuote, context.replyTo, entries);
}

/**
 * 在 AD_DETECT_BUNDLE_MAX_CHARS 字符预算内，从最旧的未判定条目（seq > checkedSeq）起依次选入待判条目并推进 checkedToSeq，
 * 剩余预算再逆序向前补入紧邻的已判上下文条目。
 * @param bundle 待切片的发送者消息束。
 * @returns 选入本次送检的条目序列及推进后的已检水位 `checkedToSeq`。
 */
export function selectAdBundleEntries(bundle: AdMessageBundle): AdBundleSelection {
  let budget: number = AD_DETECT_BUNDLE_MAX_CHARS;
  let checkedToSeq: number = bundle.checkedSeq;
  const pending: AdCandidateEntry[] = [];
  let firstPendingIndex: number = bundle.entries.length;
  for (let index: number = 0; index < bundle.entries.length; index++) {
    const entry: AdCandidateEntry | undefined = bundle.entries[index];
    if (entry === undefined || entry.seq <= bundle.checkedSeq) continue;
    if (firstPendingIndex === bundle.entries.length) firstPendingIndex = index;
    if (entry.text.length > budget && pending.length > 0) break;
    budget -= entry.text.length;
    pending.push(entry);
    checkedToSeq = entry.seq;
  }
  const context: AdCandidateEntry[] = [];
  for (let index: number = firstPendingIndex - 1; index >= 0; index--) {
    const entry: AdCandidateEntry | undefined = bundle.entries[index];
    if (entry === undefined) continue;
    if (entry.text.length > budget) break;
    budget -= entry.text.length;
    context.push(entry);
  }
  context.reverse();
  for (const entry of pending) context.push(entry);
  return { entries: context, checkedToSeq };
}

/**
 * 将选中的消息条目拼接为按行连续编号的送检文本；纯贴纸等无文本条目跳过后重新连续编号。
 * @param entries 选入本次送检的条目序列。
 * @returns 按行连续编号的完整送检文本。
 */
export function formatAdBundleText(entries: readonly AdCandidateEntry[]): string {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.text.length === 0) continue;
    lines.push(`${lines.length + 1}. ${entry.text}`);
  }
  return lines.join("\n");
}

/**
 * 拼出只含当前发送者本人姓名与正文的清单；空行跳过后重新连续编号。
 * @param entries 选入本次送检的条目序列。
 * @returns 仅含发送者本人直发内容的按行编号文本。
 */
export function formatDirectAdBundleText(entries: readonly AdCandidateEntry[]): string {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.directText.length === 0) continue;
    lines.push(`${lines.length + 1}. ${entry.directText}`);
  }
  return lines.join("\n");
}

/**
 * 拼出只含未检入群显示名称条目（`entry.seq > minSeqExclusive`）的送检清单；空行跳过后重新连续编号。
 * @param entries 选入本次送检的条目序列。
 * @param minSeqExclusive 仅收录序号严格大于该水位的条目，默认 `0`（收录全部入群名称条目）。
 * @returns 仅含目标入群显示名称条目的按行编号文本。
 */
export function formatJoinNameBundleText(
  entries: readonly AdCandidateEntry[],
  minSeqExclusive: number = 0
): string {
  const lines: string[] = [];
  for (const entry of entries) {
    if (!entry.isJoinName || entry.seq <= minSeqExclusive || entry.text.length === 0) continue;
    lines.push(`${lines.length + 1}. ${entry.text}`);
  }
  return lines.join("\n");
}

/**
 * 是否有引用、回复或转发内容实际进入了本次模型清单（含纯转发图片/贴纸等无文本媒体消息）。
 * @param entries 选入本次送检的条目序列。
 * @returns 任一条目为手工转发或送检文本与本人直发文本不同时返回 true，否则返回 false。
 */
export function containsReferencedAdContent(entries: readonly AdCandidateEntry[]): boolean {
  for (const entry of entries) {
    if (entry.text !== entry.directText || entry.isForwarded) return true;
  }
  return false;
}
