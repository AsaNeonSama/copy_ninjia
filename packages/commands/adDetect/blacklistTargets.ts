/**
 * `/ad_detect <sticker|emoji> <add|remove>` 的目标包名提取、回复推断、校验与有界文案格式化辅助。
 */

import type { CommandContext, Context } from "grammy";
import type { Message, Sticker } from "grammy/types";
import { STICKER_PACK_NAME_PATTERN } from "../../consts/aiChat/stickers";
import {
  AD_DETECT_BLACKLIST_INVALID_ECHO_MAX_CHARS,
  AD_DETECT_BLACKLIST_INVALID_MAX_PACKS,
  AD_DETECT_BLACKLIST_NOTICE_MAX_PACKS,
} from "../../consts/commands";
import { TELEGRAM_CUSTOM_EMOJI_STICKERS_MAX_IDS } from "../../consts/telegram";
import { chatAtmosphere } from "../../infra/atmosphere";
import { replyCommandNotice } from "../../infra/telegram";
import { runTelegramAction } from "../../infra/telegram/actions/core";
import { telegramApi } from "../../infra/telegram/client";
import { explicitReplyTo } from "../../libs/forumTopic";
import { deduplicatePreservingOrder } from "../../libs/stickerPackNames";
import { telegramSignal } from "../../libs/telegramSignal";
import { sanitizeDisplayName, truncateInline } from "../../libs/text";
import type { AdPackBlacklistKind } from "../../types/adPackBlacklist";
import type { AdDetectBlacklistTexts } from "../../types/atmosphere";

/** 广告包黑名单变更子动作。 */
export type BlacklistMutationAction = "add" | "remove";

/** 解析待变更目标包名列表的参数。 */
export interface ResolveTargetPacksParams {
  /** grammY 命令上下文。 */
  readonly ctx: CommandContext<Context>;
  /** 通过权限校验的发起身份 ID。 */
  readonly actorId: number;
  /** 目标黑名单种类（`"sticker"` 或 `"emoji"`）。 */
  readonly kind: AdPackBlacklistKind;
  /** 变更动作（`"add"` 或 `"remove"`）。 */
  readonly action: BlacklistMutationAction;
  /** 命令行显式提供的包名参数。 */
  readonly rawPacks: readonly string[];
  /** 当前氛围下的黑名单子命令文案表。 */
  readonly texts: Readonly<AdDetectBlacklistTexts>;
}

/**
 * 读取指定黑名单种类在当前氛围下的中文展示名。
 *
 * @param kind 黑名单种类（`"sticker"` 或 `"emoji"`）。
 * @param texts 当前氛围下的黑名单文案表。
 * @returns 对应的中文展示名。
 */
export function kindLabelOf(
  kind: AdPackBlacklistKind,
  texts: Readonly<AdDetectBlacklistTexts>
): string {
  return kind === "sticker" ? texts.kindSticker : texts.kindEmoji;
}

/**
 * 有界格式化包名列表，避免超大批次回执超过 Telegram 单条文本上限。
 *
 * @param packs 已校验或待展示的包名列表。
 * @param maxItems 最多完整展示的包名条数。
 * @returns 供纯文本提示展示的拼接串。
 */
export function formatPackList(
  packs: readonly string[],
  maxItems: number = AD_DETECT_BLACKLIST_NOTICE_MAX_PACKS
): string {
  if (packs.length <= maxItems) return packs.join("、");
  return `${packs.slice(0, maxItems).join("、")} 等 ${packs.length} 个`;
}

/**
 * 有界清洗并格式化非法包名参数用于错误回执，剥除双向控制符、中和可点击命令并限制单条长度。
 *
 * @param invalidPacks 未通过 `STICKER_PACK_NAME_PATTERN` 校验的原始参数列表。
 * @returns 清洗与截断后的展示串。
 */
function formatInvalidPackList(invalidPacks: readonly string[]): string {
  const sanitized: string[] = invalidPacks
    .slice(0, AD_DETECT_BLACKLIST_INVALID_MAX_PACKS)
    .map((pack: string): string =>
      truncateInline(sanitizeDisplayName(pack), AD_DETECT_BLACKLIST_INVALID_ECHO_MAX_CHARS)
    );
  if (invalidPacks.length <= AD_DETECT_BLACKLIST_INVALID_MAX_PACKS) return sanitized.join("、");
  return `${sanitized.join("、")} 等 ${invalidPacks.length} 个`;
}

/**
 * 收集被回复消息正文与图注中的全部去重 `custom_emoji_id`，保留首次出现顺序。
 *
 * @param message 用户显式回复的目标 Telegram 消息。
 * @returns 去重后的 `custom_emoji_id` 列表。
 */
function collectReplyCustomEmojiIds(message: Message): readonly string[] {
  const ids: Set<string> = new Set<string>();
  for (const entities of [message.entities, message.caption_entities]) {
    if (entities === undefined) continue;
    for (const entity of entities) {
      if (entity.type !== "custom_emoji") continue;
      if (entity.custom_emoji_id.length === 0) continue;
      ids.add(entity.custom_emoji_id);
    }
  }
  return [...ids];
}

/**
 * 从被回复消息的自定义表情解析所属包名，按 `TELEGRAM_CUSTOM_EMOJI_STICKERS_MAX_IDS` 分批查询 Telegram。
 *
 * @param ctx grammY 命令上下文。
 * @param actorId 发起命令的身份 ID。
 * @param replied 用户显式回复的消息对象。
 * @returns 成功时返回去重非空 `set_name` 列表；缺少表情、接口失败或无所属包名时已回执并返回 `null`。
 */
async function resolveEmojiPacksFromReply(
  ctx: CommandContext<Context>,
  actorId: number,
  replied: Message
): Promise<readonly string[] | null> {
  const texts: Readonly<AdDetectBlacklistTexts> = chatAtmosphere().AD_DETECT_BLACKLIST_TEXTS;
  const emojiIds: readonly string[] = collectReplyCustomEmojiIds(replied);
  if (emojiIds.length === 0) {
    await replyCommandNotice(ctx, texts.replyMissingEmoji);
    return null;
  }

  const resolvedPacks: Set<string> = new Set<string>();
  for (
    let start: number = 0;
    start < emojiIds.length;
    start += TELEGRAM_CUSTOM_EMOJI_STICKERS_MAX_IDS
  ) {
    const batch: string[] = emojiIds.slice(start, start + TELEGRAM_CUSTOM_EMOJI_STICKERS_MAX_IDS);
    const stickers: readonly Sticker[] | undefined = await runTelegramAction({
      action: "resolve custom emoji blacklist packs",
      errorContext: {
        chatId: ctx.chat.id,
        actorId,
        batchSize: batch.length,
      },
      execute: (signal?: AbortSignal): Promise<Sticker[]> =>
        signal === undefined
          ? telegramApi.getCustomEmojiStickers(batch)
          : telegramApi.getCustomEmojiStickers(batch, telegramSignal(signal)),
      map: (result: Sticker[]): readonly Sticker[] => result,
      fallback: undefined,
    });
    if (stickers === undefined) {
      await replyCommandNotice(ctx, texts.replyEmojiQueryFailed);
      return null;
    }
    for (const sticker of stickers) {
      const setName: string | undefined = sticker.set_name?.trim();
      if (setName !== undefined && setName.length > 0) {
        resolvedPacks.add(setName);
      }
    }
  }

  if (resolvedPacks.size === 0) {
    await replyCommandNotice(ctx, texts.replyEmojiNoPack);
    return null;
  }
  return [...resolvedPacks];
}

/**
 * 解析并全量校验本次 `add`/`remove` 的目标包名列表：
 * - 若显式提供参数，则先全量校验每个参数，任一非法即整批拒绝；
 * - 若省略参数，则从显式回复的消息中提取贴纸包或自定义表情所属包名并校验。
 *
 * @param params 命令上下文、发起身份、黑名单种类、动作、原始包名参数与文案表。
 * @returns 通过全部校验并保序去重后的目标包名列表；已发送拒绝提示时返回 `null`。
 */
export async function resolveTargetPacks({
  ctx,
  actorId,
  kind,
  action,
  rawPacks,
  texts,
}: ResolveTargetPacksParams): Promise<readonly string[] | null> {
  let candidatePacks: readonly string[];
  if (rawPacks.length > 0) {
    candidatePacks = rawPacks;
  } else {
    const replied: Message | undefined = explicitReplyTo(ctx.msg);
    if (replied === undefined) {
      await replyCommandNotice(
        ctx,
        texts.missingPacks(kindLabelOf(kind, texts), `/ad_detect ${kind} ${action}`)
      );
      return null;
    }
    if (kind === "sticker") {
      const setName: string | undefined = replied.sticker?.set_name?.trim();
      if (setName === undefined || setName.length === 0) {
        await replyCommandNotice(ctx, texts.replyMissingStickerPack);
        return null;
      }
      candidatePacks = [setName];
    } else {
      const resolved: readonly string[] | null = await resolveEmojiPacksFromReply(ctx, actorId, replied);
      if (resolved === null) return null;
      candidatePacks = resolved;
    }
  }

  const invalidPacks: readonly string[] = candidatePacks.filter(
    (pack: string): boolean => !STICKER_PACK_NAME_PATTERN.test(pack)
  );
  if (invalidPacks.length > 0) {
    await replyCommandNotice(ctx, texts.invalidPacks(formatInvalidPackList(invalidPacks)));
    return null;
  }

  return deduplicatePreservingOrder(candidatePacks);
}
