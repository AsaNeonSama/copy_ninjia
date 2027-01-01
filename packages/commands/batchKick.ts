import type { CommandContext, Context } from "grammy";
import { batchKickChats } from "../cache/main/batchKick";
import { BATCH_KICK_MAX_DURATION_MS, BATCH_KICK_MIN_DURATION_MS } from "../consts/commands";
import { TELEGRAM_DATE_UNIT_MS } from "../consts/telegram";
import { chatAtmosphere } from "../infra/atmosphere";
import { registerChatTeardown } from "../infra/chatTeardownRegistry";
import { readJoinLog } from "../infra/diskIO";
import { logger } from "../infra/logger";
import { replyCommandNotice } from "../infra/telegram";
import { formatDurationCn, parseDurationTokenMs } from "../libs/durationToken";
import type { AtmosphereTexts } from "../types/atmosphere";
import type { CachedUser } from "../types/chatState";
import type { JoinLogRecord } from "../types/diskIO/storage";
import { commandArgumentTokens } from "./arguments";
import {
  beginBatchKickPreflight,
  endBatchKickPreflight,
  hasLiveBatchKickPreflight,
  isBatchKickChatManaged,
  purgeBatchKickChatState,
} from "./batchKick/preflight";
import { startBatchKickTask } from "./batchKick/runner";
import type { StartBatchKickTaskParams } from "./batchKick/runner";
import { rejectUnlessSuperAdmin } from "./commandActor";

export { startBatchKickTask };
export type { StartBatchKickTaskParams };

registerChatTeardown("batchKick", purgeBatchKickChatState);

/**
 * 把 `/batch_kick` 的单个 m/h/d 参数换算为毫秒数；须落在 BATCH_KICK_MIN_DURATION_MS 与 BATCH_KICK_MAX_DURATION_MS 之间，否则返回 undefined。
 * @param token 原始时长参数字符串（如 `"30m"`、`"2h"`）。
 * @returns 合法区间内的毫秒数；形态非法或越界时返回 undefined。
 */
export function parseBatchKickDurationMs(token: string): number | undefined {
  const durationMs: number | undefined = parseDurationTokenMs(token);
  if (
    durationMs === undefined ||
    durationMs < BATCH_KICK_MIN_DURATION_MS ||
    durationMs > BATCH_KICK_MAX_DURATION_MS
  ) {
    return undefined;
  }
  return durationMs;
}

/**
 * `/batch_kick <Nm|Nh|Nd>`：只允许超级管理员在超级群中执行；初始化状态由
 * app/updatePreamble.ts 前置链的初始化网关保证，本 handler 不重复判断或提示。
 * 按需读取本群入群追写日志中回溯窗口覆盖的记录，并踢出窗口内仍在群的人。
 * 本命令不新增黑名单持久化；与并发 `/block` 冲突、或日志里的人本来就在黑名单上
 * 时，本命令不自己处置，而是在整批结束后请一次补扫，把他们真正交回封禁流程。
 *
 * handler 只做校验与读日志：有记录时同群单飞，交给延迟命令执行器的 background 档后
 * 回「已受理」，批次与战报在后台任务里完成（见 commands/batchKick/runner.ts）。
 * @param ctx grammY 命令上下文。
 */
export async function handleBatchKickCommand(
  ctx: CommandContext<Context>
): Promise<void> {
  const chatId: number = ctx.chat.id;
  const messageId: number | undefined = ctx.msgId;
  const actor: CachedUser | undefined = await rejectUnlessSuperAdmin(
    ctx,
    (_actorLabel: string, atmosphere: AtmosphereTexts): string => atmosphere.NOTICE_TEXTS.batchKickRejected
  );
  if (actor === undefined) return;
  if (ctx.chat.type !== "supergroup") {
    await replyCommandNotice(ctx, chatAtmosphere().NOTICE_TEXTS.batchKickSupergroupOnly);
    return;
  }
  const tokens: string[] = commandArgumentTokens(ctx.match);
  const durationMs: number | undefined = tokens.length === 1
    ? parseBatchKickDurationMs(tokens[0]!)
    : undefined;
  if (durationMs === undefined) {
    await replyCommandNotice(ctx, chatAtmosphere().BATCH_KICK_USAGE_TEXT);
    return;
  }

  // 同群单飞在读日志之前判定：上一批还在后台跑时不读盘。
  if (batchKickChats.has(chatId)) {
    await replyCommandNotice(ctx, chatAtmosphere().NOTICE_TEXTS.batchKickRunning);
    return;
  }

  // 窗口的「现在」取本条命令自带的 Telegram 时间戳，与 joinedAt（来自 `update.date`，
  // 见 antiRaid/updateIngress.ts）同源；`readJoinLog` 用 since/now 比对 joinedAt，
  // 并据此计算窗口覆盖的日文件。文件保留期按宿主时钟判（见 readJoinLog 里的 today），与事件时间无关。
  const preflightSeq: number = beginBatchKickPreflight(chatId);
  const now: number = ctx.msg.date * TELEGRAM_DATE_UNIT_MS;
  let records: readonly JoinLogRecord[];
  try {
    records = await readJoinLog({ chatId, since: now - durationMs, now });
  } catch (error: unknown) {
    const live: boolean = hasLiveBatchKickPreflight(chatId, preflightSeq);
    endBatchKickPreflight(chatId, preflightSeq);
    if (!live || !isBatchKickChatManaged(chatId)) return;
    logger.error("Failed to read join logs for /batch_kick:", { chatId }, error);
    await replyCommandNotice(ctx, chatAtmosphere().NOTICE_TEXTS.joinLogUnavailable);
    return;
  }
  const live: boolean = hasLiveBatchKickPreflight(chatId, preflightSeq);
  endBatchKickPreflight(chatId, preflightSeq);
  if (!live || !isBatchKickChatManaged(chatId)) return;
  if (batchKickChats.has(chatId)) {
    await replyCommandNotice(ctx, chatAtmosphere().NOTICE_TEXTS.batchKickRunning);
    return;
  }

  if (records.length === 0) {
    await replyCommandNotice(ctx, chatAtmosphere().NOTICE_TEXTS.batchKickEmpty(formatDurationCn(durationMs)));
    return;
  }

  const acknowledged: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  if (
    !startBatchKickTask({
      chatId,
      source: "command",
      messageId,
      durationMs,
      records,
      acknowledged: acknowledged.promise,
    })
  ) {
    await replyCommandNotice(ctx, chatAtmosphere().NOTICE_TEXTS.batchKickBusy);
    return;
  }
  try {
    await replyCommandNotice(ctx, chatAtmosphere().NOTICE_TEXTS.batchKickAccepted({
      duration: formatDurationCn(durationMs),
      recordCount: records.length,
    }));
  } finally {
    acknowledged.resolve();
  }
}
