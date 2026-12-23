import type { AtmosphereTexts } from "../types/atmosphere";
import { chatAtmosphere } from "../infra/atmosphere";
import type { Context, NextFunction } from "grammy";
import type { Message, MessageEntity } from "grammy/types";
import type { CachedUser } from "../types/chatState";
import {
  CJK_ACTION_COMMAND_PATTERN,
  CJK_ACTION_RATE_LIMIT_MAX_CALLS_PER_WINDOW,
  CJK_ACTION_RATE_LIMIT_WINDOW_MS,
} from "../consts/commands";
import { recentActionCallTimestamps } from "../cache/main/cjkAction";
import { sendCommandMessage } from "../infra/telegram";
import { forumTopicThreadId } from "../libs/forumTopic";
import { tryConsumeSlidingWindow } from "../libs/slidingWindowRateLimit";
import {
  isBotOwnMessage,
  needsBotOwnMessageWait,
  waitForBotOwnMessage,
} from "../infra/selfSentTracker";
import { updateCachedIdentity } from "../users/senderIdentity";
import { resolveVisibleIdentity } from "../users/visibleSender";
import { formatFullName, formatProfileUrl } from "../users/userLabel";
import { resolveCommandTarget } from "./targetResolution";
import { logger } from "../infra/logger";

/** 一段待拼接的回复文本；带 url 的段会挂上 t.me 链接。 */
interface ActionSegment {
  /** 该片段的显示文本。 */
  text: string;
  /** 可选的 `https://t.me/<username>` 个人主页链接；无公开用户名时为 undefined。 */
  url: string | undefined;
}

/** 拼好的动作回复：纯文本，外加逐段算好偏移的链接实体。 */
interface ActionMessage {
  /** 拼接完成后的完整消息正文。 */
  text: string;
  /** 按 UTF-16 偏移量计算的 `text_link` 消息实体列表。 */
  entities: MessageEntity[];
}

/** parseCjkActionCommand 的解析结果。 */
interface CjkActionCommand {
  /** 动作词本身（字数由 CJK_ACTION_COMMAND_PATTERN 限定的中文字）。 */
  actionWord: string;
  /** 命令后紧跟的 `@<BotUsername>` 定向后缀；未指定时为 undefined。 */
  addressedBotUsername: string | undefined;
  /** 命令词之后的参数原文，已去掉首尾空白；没带参数时为空串。 */
  rawArgument: string;
}

/**
 * 从消息原文解析 `/<动作词>` 动作命令，兼容 `@<BotUsername>` 定向后缀。
 * 与 bot.hears 用的是同一条正则（CJK_ACTION_COMMAND_PATTERN，见 consts/commands.ts），
 * 能匹配进 handler 的消息在这里必定也能解析出来。
 * @param text 消息文本原文；没有文本时为 undefined。
 * @returns 解析出的动作命令；不是中文动作命令时为 undefined。
 */
export function parseCjkActionCommand(text: string | undefined): CjkActionCommand | undefined {
  if (text === undefined) return undefined;
  const match: RegExpExecArray | null = CJK_ACTION_COMMAND_PATTERN.exec(text);
  if (!match) return undefined;
  return {
    actionWord: match[1]!,
    addressedBotUsername: match[2],
    rawArgument: text.slice(match[0].length).trim(),
  };
}

/**
 * 全局滑动窗口配额：不分群、不分用户合并计数（窗口与上限见 consts/commands.ts 的
 * CJK_ACTION_RATE_LIMIT_WINDOW_MS 与 CJK_ACTION_RATE_LIMIT_MAX_CALLS_PER_WINDOW，
 * 队列见 cache/main/cjkAction.ts）。超额立即拒绝、不排队。
 * @param now 当前时刻；默认取墙钟，测试可注入固定值。
 * @returns 仍在配额内为 true，本次调用已记账；超额为 false。
 */
export function tryConsumeCjkActionRateLimit(now: number = Date.now()): boolean {
  return tryConsumeSlidingWindow({
    timestamps: recentActionCallTimestamps,
    windowMs: CJK_ACTION_RATE_LIMIT_WINDOW_MS,
    maxCalls: CJK_ACTION_RATE_LIMIT_MAX_CALLS_PER_WINDOW,
    now,
  });
}

/**
 * 把各段文本拼成一条消息，并为带链接的段生成 text_link 实体。偏移按 Telegram
 * 的 UTF-16 code unit 口径累计，与 JS 的 String#length 同口径，昵称里的 emoji
 * （代理对）占 2 个单位。
 * @param segments 按顺序拼接的文本与可选链接片段列表。
 * @returns 拼接后的完整文本及对应的链接实体列表。
 */
function buildActionMessage(segments: readonly ActionSegment[]): ActionMessage {
  const parts: string[] = [];
  const entities: MessageEntity[] = [];
  let offset: number = 0;
  for (const segment of segments) {
    // 空文本不挂实体：length 为 0 的实体会被 Telegram 拒收。
    if (segment.url !== undefined && segment.text.length > 0) {
      entities.push({ type: "text_link", offset, length: segment.text.length, url: segment.url });
    }
    parts.push(segment.text);
    offset += segment.text.length;
  }
  return { text: parts.join(""), entities };
}

/**
 * 菜单占位项 `/x` 的处理器。`/x` 本身不是动作命令，只用于在命令菜单里展示动作命令
 * 的用法（非 ASCII 命令名进不了菜单，见 consts/atmosphere/teasing/commands.ts 的
 * BOT_COMMANDS）。收到 `/x` 时回复 actionUsage，不放行到普通消息流水线。
 * @param ctx grammY 上下文。
 */
export async function handleCjkActionUsageCommand(ctx: Context): Promise<void> {
  const chatId: number | undefined = ctx.chat?.id;
  if (chatId === undefined) return;
  await sendCommandMessage({
    chatId,
    text: chatAtmosphere().NOTICE_TEXTS.actionUsage,
    replyToMessageId: ctx.msg?.message_id,
  });
}

/**
 * 处理 `/<动作词>` 中文动作命令：
 * - **回复格式**：输出「发起人 <动作词>了 目标！」，双方名称采用 `first_name last_name`，对带公开 `username`
 *   的身份通过显式 `text_link` 实体附上 `t.me` 主页链接（不启用 `parse_mode`）。
 * - **目标解析**：复用 `targetResolution.ts`，支持回复消息或身份缓存中的 `@username`；同时提供时须指向同一身份。
 * - **消息留存**：成功的动作结果显式传 `preserveInGroup: true` 长期保留；目标解析失败提示与 `/x` 用法说明仍走 30 秒自动清理。
 * - **路由匹配**：Telegram `bot_command` 实体仅覆盖 ASCII 命令名，本处理器经 `bot.hears` 按正则匹配纯文本消息；
 *   命令菜单由 `/x` 占位说明（见 `handleCjkActionUsageCommand` 与 `consts/atmosphere/teasing/commands.ts` 的 `BOT_COMMANDS`）。
 *
 * @param ctx grammY 上下文。
 * @param next 命令并非发给本机器人或消息形态不符时放行，回到普通消息流水线。
 */
export async function handleCjkActionCommand(ctx: Context, next: NextFunction): Promise<void> {
  const message: Message | undefined = ctx.msg;
  const chatId: number | undefined = ctx.chat?.id;
  if (!message || chatId === undefined) return next();

  // 只认纯文本，不认 caption：bot.hears 对 text 和 caption 都会匹配，caption 形态在这里
  // next() 放行，回到普通消息流水线（handleIncomingMessageMiddleware）；
  // Telegram 命令也只在 text 上产生 bot_command 实体。
  const command: CjkActionCommand | undefined = parseCjkActionCommand(message.text);
  if (!command) return next();

  // 自发消息门禁必须早于任何输出：本 handler 注册在消息流水线之前，用
  // infra/selfSentTracker.ts 的 isBotOwnMessage 与 waitForBotOwnMessage 自行判定，
  // 机器人自己的消息 next() 放行。
  if (isBotOwnMessage(message)) return next();
  if (needsBotOwnMessageWait(message) && await waitForBotOwnMessage(message)) return next();

  // 指名了其它机器人（或当前机器人未配置公开用户名）时放行。
  if (
    command.addressedBotUsername !== undefined &&
    command.addressedBotUsername.toLowerCase() !== ctx.me.username?.toLowerCase()
  ) {
    return next();
  }

  const actor: CachedUser | undefined = resolveVisibleIdentity(message);
  if (!actor) return next();
  // 被本 handler 认领的消息不再流经 handleIncomingMessageMiddleware（cacheSender 只在
  // 那里调用），这里用 updateCachedIdentity 补记发起人的身份缓存。
  updateCachedIdentity(actor);

  if (
    message.is_automatic_forward !== true &&
    (message.from?.is_bot !== true || message.sender_chat !== undefined)
  ) {
    logger.operation("[TelegramCommand] CJK action invoked.", {
      command: `/${command.actionWord}`,
      chatId,
      chatType: message.chat.type,
      actorId: actor.id,
      messageId: message.message_id,
    });
  }

  // 配额在这里消耗：往下每条路径（含目标解析失败的提示）都会发出一条消息。
  // 超额静默丢弃，不 next()。
  if (!tryConsumeCjkActionRateLimit()) return;

  const { actionWord }: CjkActionCommand = command;
  const target: CachedUser | undefined = await resolveCommandTarget({
    chatId,
    message,
    botUserId: ctx.me.id,
    rawArgument: command.rawArgument,
    messages: {
      missingTarget: chatAtmosphere().NOTICE_TEXTS.actionMissingTarget(actionWord, actionWord),
      invalidUsername: (rawArgument: string): string =>
        chatAtmosphere().NOTICE_TEXTS.actionInvalidTarget(rawArgument, actionWord),
      unknownUsername: (rawUsername: string): string =>
        chatAtmosphere().NOTICE_TEXTS.actionUnknownTarget(rawUsername, actionWord),
      conflictingTarget: (rawArgument: string): string =>
        chatAtmosphere().NOTICE_TEXTS.actionConflictingTarget(rawArgument, actionWord),
      selfTarget: chatAtmosphere().NOTICE_TEXTS.actionSelfTarget(actionWord),
    },
  });
  if (!target) return;

  const atmosphere: AtmosphereTexts = chatAtmosphere();
  const { text, entities }: ActionMessage = buildActionMessage([
    { text: formatFullName(actor, atmosphere), url: formatProfileUrl(actor) },
    { text: ` ${actionWord}了 `, url: undefined },
    { text: formatFullName(target, atmosphere), url: formatProfileUrl(target) },
    { text: "！", url: undefined },
  ]);
  await sendCommandMessage({
    chatId,
    text,
    entities,
    replyToMessageId: message.message_id,
    // 关闭链接预览，t.me 主页链接不展开预览卡片。
    disableLinkPreview: true,
    // 获授权的长期保留例外：仅成功动作结果保留；目标校验提示仍走 30 秒自动清理。
    preserveInGroup: true,
    // 显式带上触发消息所在论坛话题（见 SendMessageBaseParams.messageThreadId）。
    messageThreadId: forumTopicThreadId(message),
  });
}
