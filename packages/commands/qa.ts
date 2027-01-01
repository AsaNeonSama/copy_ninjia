/**
 * 群问答的子命令：`/qa set`、`/qa query`、`/qa remove`。
 *
 * `/qa set` 与 `/qa remove` 需要 `isCanControllQaPermission`（超级管理员恒持有）；
 * `/qa query` 是只读看板，群成员都能用。各子命令只在已 `/init enable` 的群里可达：
 * 未接管群的命令由 infra/updateGate.ts 的 shouldPassInitGate 挡下。
 *
 * 频道身份可用：表单靠「问题:」「回答:」两条格式消息收文本，频道马甲与匿名管理员
 * 在命令侧和投递侧是同一个 `sender_chat` id。写入资格由是否为开表单的身份判定，
 * 权限只在开表单那一步查（见 ./qa/ingress.ts 的文件头注）。
 */

import { chatQaEntries, inFlightQaFormDeletions, qaFormSessions } from "../cache/main/qa";
import type { AtmosphereTexts } from "../types/atmosphere";
import { chatAtmosphere } from "../infra/atmosphere";

import type { CommandContext, Context } from "grammy";
import type { Message } from "grammy/types";
import { CHAT_QA_MAX_PER_CHAT, QA_SUBCOMMAND_PATTERN } from "../consts/qa";

import {
  removeAllChatQa,
  removeChatQa,
  setChatQa,
  ChatQaCapacityError,
} from "../infra/qaStore";
import { forumTopicThreadId } from "../libs/forumTopic";
import { assertTimeoutMs, drainInFlightSetWithinBudget, trackInflight } from "../libs/inflight";
import { logger } from "../infra/logger";
import { runOutsideUpdateScope, throwIfUpdateAborted } from "../infra/updateContext";
import { replyCommandNotice, sendCommandMessage } from "../infra/telegram";
import { registerChatTeardown } from "../infra/chatTeardownRegistry";
import { isChatUnreachable, purgesChatData } from "../libs/chatTeardown";
import { rejectUnlessPermitted } from "./commandActor";
import type { CachedUser } from "../types/chatState";
import type { ChatTeardownReason } from "../types/chatTeardown";
import type { FlushResult } from "../types/lifecycle";
import type { QaEntry, QaFormIngressResult, QaFormSession } from "../types/qa";
import { buildQaBoardKeyboard, renderQaBoardPageAt } from "./qa/board";
import type { RenderedQaBoardPage } from "./qa/board";
import { claimQaFieldMessage } from "./qa/ingress";
import { deleteQaForm, editQaForm, sendQaForm } from "./qa/notices";
import { formatMissingQaQuestionEcho, renderQaFormPrompt } from "./qa/rendering";
import {
  closeQaFormSession,
  closeQaFormSessionsInChat,
  openQaFormSession,
} from "./qa/session";

export { handleQaBoardCallback } from "./qa/board";

/**
 * /qa 统一入口；按子命令分派表单、查询或删除。
 * @param ctx 命令上下文。
 */
export async function handleQaCommand(ctx: CommandContext<Context>): Promise<void> {
  const match: RegExpExecArray | null = QA_SUBCOMMAND_PATTERN.exec(ctx.match.trim());
  // 子命令词不区分大小写；第二组是用户写的问题文本，保持原样。
  const subcommand: string | undefined = match?.[1]?.toLowerCase();
  const argument: string = match?.[2] ?? "";
  if (subcommand === "set" && argument.length === 0) {
    await setQa(ctx);
  } else if (subcommand === "query") {
    await queryQa(ctx, argument);
  } else if (subcommand === "remove") {
    await removeQa(ctx, argument);
  } else {
    await replyCommandNotice(ctx, chatAtmosphere().QA_USAGE_TEXT);
  }
}

/**
 * 维护类命令的权限闸；`/qa query` 不走这里。放行时返回发起身份，拒绝时已回执并返回 undefined。
 * @param ctx 命令上下文。
 * @returns 校验通过时返回命令发起身份，拒绝时返回 undefined。
 */
function requiresQaPermission(ctx: CommandContext<Context>): Promise<CachedUser | undefined> {
  return rejectUnlessPermitted(
    ctx,
    "isCanControllQaPermission",
    (actorLabel: string, atmosphere: AtmosphereTexts): string => atmosphere.QA_COMMAND_TEXTS.rejected(actorLabel)
  );
}

/**
 * 表单被结算（填齐、到期或 teardown）时在脱离当前 update 作用域的边界内收走提示消息，
 * 避免停机中止 update 时 `deleteQaForm` 被中止信号拦截而遗留孤儿表单（见 docs/cn/04-invariants.md）。
 * @param session 待清理提示消息的表单会话。
 */
function discardQaForm(session: QaFormSession): void {
  runOutsideUpdateScope((): void => {
    const deletion: Promise<void> = deleteQaForm(session).catch((error: unknown): void => {
      logger.error("Failed to delete the qa form:", { chatId: session.chatId }, error);
    });
    void trackInflight(inFlightQaFormDeletions, deletion);
  });
}

/**
 * 处理 `/qa set`：开一张表单，等发起者按格式把问题和回答发进来。
 * @param ctx 命令上下文。
 */
async function setQa(ctx: CommandContext<Context>): Promise<void> {
  const chatId: number = ctx.chat.id;
  const messageId: number | undefined = ctx.msgId;
  const actor: CachedUser | undefined = await requiresQaPermission(ctx);
  if (actor === undefined) return;
  if ((chatQaEntries.get(chatId)?.size ?? 0) >= CHAT_QA_MAX_PER_CHAT) {
    await replyCommandNotice(ctx, chatAtmosphere().QA_COMMAND_TEXTS.full);
    return;
  }
  const openedById: number = actor.id;
  // 同一发起人可重开；其他身份不能替换当前会话。
  const existing: QaFormSession | undefined = qaFormSessions.get(chatId);
  if (existing !== undefined && existing.openedById !== openedById) {
    await replyCommandNotice(ctx, chatAtmosphere().QA_COMMAND_TEXTS.formTaken);
    return;
  }

  const messageThreadId: number | undefined = forumTopicThreadId(ctx.msg);
  const session: QaFormSession | null = openQaFormSession({
    chatId,
    openedById,
    messageThreadId,
    onDiscard: discardQaForm,
  });
  if (session === null) {
    await replyCommandNotice(ctx, chatAtmosphere().QA_COMMAND_TEXTS.formBusy);
    return;
  }
  try {
    const formMessageId: number | undefined = await sendQaForm({
      chatId,
      text: renderQaFormPrompt(undefined, undefined, chatAtmosphere()),
      replyToMessageId: messageId,
      messageThreadId,
      // 拿到 id 的同步时点就登记，已发消息的删除责任不依赖返回值。
      onSent: (formMessageId: number): void => {
        session.formMessageId = formMessageId;
        if (qaFormSessions.get(chatId) !== session) discardQaForm(session);
      },
    });
    if (formMessageId === undefined) {
      closeQaFormSession(session);
      discardQaForm(session);
    }
  } catch (error: unknown) {
    closeQaFormSession(session);
    discardQaForm(session);
    throw error;
  }
}

/**
 * 两项填齐后落库并回执；表单在回执之后才删。
 * @param session 填齐的表单会话。
 * @param q 问题文本。
 * @param a 回答文本。
 */
async function settleQaForm(session: QaFormSession, q: string, a: string): Promise<void> {
  const chatId: number = session.chatId;
  const formMessageId: number | undefined = session.formMessageId;
  // 同步取得结算资格（closeQaFormSession）后写入；表单保留到回执完成，回执回复到表单上。
  throwIfUpdateAborted();
  closeQaFormSession(session);
  try {
    let outcome: "created" | "replaced";
    try {
      outcome = setChatQa(chatId, q, a);
    } catch (error: unknown) {
      logger.error("Failed to record the qa entry:", { chatId }, error);
      const failOutcome: "full" | "persistFailed" =
        error instanceof ChatQaCapacityError ? "full" : "persistFailed";
      logger.operation("[TelegramCommand] /qa set persisted", {
        chatId,
        actorId: session.openedById,
        outcome: failOutcome,
      });
      await sendCommandMessage({
        chatId,
        text: error instanceof ChatQaCapacityError ? chatAtmosphere().QA_COMMAND_TEXTS.full : chatAtmosphere().QA_COMMAND_TEXTS.persistFailed,
        replyToMessageId: formMessageId,
        messageThreadId: session.messageThreadId,
      });
      return;
    }
    logger.operation("[TelegramCommand] /qa set persisted", {
      chatId,
      actorId: session.openedById,
      outcome,
    });
    await sendCommandMessage({
      chatId,
      text: outcome === "replaced" ? chatAtmosphere().QA_COMMAND_TEXTS.replaced : chatAtmosphere().QA_COMMAND_TEXTS.created,
      replyToMessageId: formMessageId,
      messageThreadId: session.messageThreadId,
    });
  } finally {
    discardQaForm(session);
  }
}

/**
 * 消息流水线前置认领入口：无会话或不是发起者投递的字段时同步返回 false，不分配 Promise。
 * 进入删除流程后返回 true，禁止下游再次处理该消息；见 docs/cn/04-invariants.md。
 * @param message 入站消息对象。
 * @returns 是否被问答表单认领并消费。
 */
export function handleQaMessageIngress(message: Message): boolean | Promise<boolean> {
  const claiming: Promise<QaFormIngressResult | null> | null = claimQaFieldMessage(message);
  return claiming === null ? false : claimQaFormDelivery(claiming);
}

/**
 * 认领与回执的异步段；只有发起者投递的字段才走到。
 * @param claiming 异步字段认领 Promise。
 * @returns 是否被问答表单认领并消费。
 */
async function claimQaFormDelivery(claiming: Promise<QaFormIngressResult | null>): Promise<boolean> {
  const claimed: QaFormIngressResult | null = await claiming;
  if (claimed === null) return false;
  const session: QaFormSession = claimed.session;
  const chatId: number = session.chatId;
  throwIfUpdateAborted();
  if (qaFormSessions.get(chatId) !== session) {
    logger.operation("[TelegramCommand] /qa set form", {
      chatId,
      actorId: session.openedById,
      outcome: "cancelled",
    });
    return true;
  }

  // 被挡下（超长或含可点命令）的那一项没写进会话，先说明原因；表单留着等一条合规的重发。
  // 同一条消息里另一项合规时它已经进了会话，表单随之更新；两项都被挡下时会话未变，不改写表单。
  if (claimed.rejection !== null) {
    logger.operation("[TelegramCommand] /qa set form", {
      chatId,
      actorId: session.openedById,
      outcome: "rejected",
      rejection: claimed.rejection,
    });
    if (claimed.accepted.q !== undefined || claimed.accepted.a !== undefined) {
      await editQaForm(session, renderQaFormPrompt(session.q, session.a, chatAtmosphere()));
    }
    if (qaFormSessions.get(chatId) !== session) return true;
    await sendCommandMessage({
      chatId,
      text: chatAtmosphere().QA_COMMAND_TEXTS[claimed.rejection],
      // 回复到表单上，并显式沿用表单所在话题。
      replyToMessageId: session.formMessageId,
      messageThreadId: session.messageThreadId,
    });
    return true;
  }

  const q: string | undefined = session.q;
  const a: string | undefined = session.a;
  if (q === undefined || a === undefined) {
    logger.operation("[TelegramCommand] /qa set form", {
      chatId,
      actorId: session.openedById,
      outcome: "saved",
    });
    // 还差一项：先更新表单，再回执已收下的字段；回执自动清理，表单保留填写进度
    // （见 qa/notices.ts 的 editQaForm）。
    await editQaForm(session, renderQaFormPrompt(q, a, chatAtmosphere()));
    if (qaFormSessions.get(chatId) !== session) return true;
    await sendCommandMessage({
      chatId,
      text: claimed.accepted.q !== undefined
        ? chatAtmosphere().QA_COMMAND_TEXTS.questionSaved
        : chatAtmosphere().QA_COMMAND_TEXTS.answerSaved,
      replyToMessageId: session.formMessageId,
      messageThreadId: session.messageThreadId,
    });
    return true;
  }
  await settleQaForm(session, q, a);
  return true;
}

/**
 * 处理 `/qa query`：不带参数列全部，带参数查一条；渲染出的看板长期保留，空列表与查无此条的提示走默认清理。
 * @param ctx 命令上下文。
 * @param wanted 待查询的问题文本（空串表示查询全部）。
 */
async function queryQa(ctx: CommandContext<Context>, wanted: string): Promise<void> {
  const chatId: number = ctx.chat.id;
  const messageId: number | undefined = ctx.msgId;
  const entries: ReadonlyMap<string, string> | undefined = chatQaEntries.get(chatId);
  if (entries === undefined || entries.size === 0) {
    await replyCommandNotice(ctx, chatAtmosphere().QA_COMMAND_TEXTS.queryEmpty);
    return;
  }
  const selected: QaEntry[] = [];
  if (wanted.length > 0) {
    const answer: string | undefined = entries.get(wanted);
    if (answer === undefined) {
      await replyCommandNotice(
        ctx,
        chatAtmosphere().QA_COMMAND_TEXTS.queryMissing(formatMissingQaQuestionEcho(wanted))
      );
      return;
    }
    selected.push({ q: wanted, a: answer });
  } else {
    for (const [q, a] of entries) selected.push({ q, a });
  }
  const atmosphere: AtmosphereTexts = chatAtmosphere();
  const rendered: RenderedQaBoardPage | undefined = renderQaBoardPageAt(selected, 0, atmosphere);
  if (rendered === undefined) return;
  await sendCommandMessage({
    chatId,
    text: rendered.message.text,
    entities: rendered.message.entities,
    keyboard: buildQaBoardKeyboard(rendered.page, rendered.totalPages, atmosphere),
    replyToMessageId: messageId,
    // 与 /permission query 同一口径的长期保留例外；查不到那条的提示仍走默认清理。
    preserveInGroup: true,
    // 显式带上触发消息所在论坛话题（见 SendMessageBaseParams.messageThreadId）。
    messageThreadId: forumTopicThreadId(ctx.msg),
  });
}

/**
 * 处理 `/qa remove <问题文本>`：删掉本群指定问答。
 * @param ctx 命令上下文。
 * @param wanted 待删除的问题文本。
 */
async function removeQa(ctx: CommandContext<Context>, wanted: string): Promise<void> {
  const chatId: number = ctx.chat.id;
  if (await requiresQaPermission(ctx) === undefined) return;
  if (wanted.length === 0) {
    await replyCommandNotice(ctx, chatAtmosphere().QA_COMMAND_TEXTS.removeUsage);
    return;
  }
  let removed: boolean;
  try {
    removed = removeChatQa(chatId, wanted);
  } catch (error: unknown) {
    logger.error("Failed to remove the qa entry:", { chatId }, error);
    await replyCommandNotice(ctx, chatAtmosphere().QA_COMMAND_TEXTS.persistFailed);
    return;
  }
  await replyCommandNotice(
    ctx,
    removed
      ? chatAtmosphere().QA_COMMAND_TEXTS.removed(wanted)
      : chatAtmosphere().QA_COMMAND_TEXTS.removeMissing(formatMissingQaQuestionEcho(wanted))
  );
}

/**
 * 机器人已离群：表单消息删不掉，关闭会话后直接作废消息 id，不发删除请求。
 * @param session 待放弃提示消息的表单会话。
 */
function abandonQaForm(session: QaFormSession): void {
  session.formMessageId = undefined;
}

/**
 * 群 teardown / `/init disable`：收走该群全部未完成表单，并在要删数据时删掉已登记的问答。
 *
 * 表单一律收走，表单消息只在机器人仍能访问本群时删除（isChatUnreachable 为假）；问答只在
 * purgesChatData(reason) 为真时删除（见 libs/chatTeardown.ts），`lostAuthority` 保留问答。
 * @param chatId 目标群 ID。
 * @param reason 清理触发原因。
 */
export function teardownQaInChat(chatId: number, reason: ChatTeardownReason): void {
  closeQaFormSessionsInChat(chatId, isChatUnreachable(reason) ? abandonQaForm : discardQaForm);
  if (purgesChatData(reason)) removeAllChatQa(chatId);
}

/**
 * 停机在 Telegram 总闸关闭前收走全部未完成表单，并在预算内等所有表单删除请求（含先前已在途的删除任务）结算。
 *
 * 表单不挂固定延迟删除，TTL timer 不阻止进程退出。无未完成表单且无在途删除时直接返回 `"flushed"`；
 * 零预算不发起新请求并直接返回 `"timedOut"`；发送仍在途的表单由迟到的 `onSent` 回调接手删除。
 * @param timeoutMs 最大等待毫秒数。
 * @returns 排空完成或超时结果。
 */
export async function drainQaForms(timeoutMs: number): Promise<FlushResult> {
  assertTimeoutMs(timeoutMs, "QA form drain timeout");
  if (qaFormSessions.size === 0 && inFlightQaFormDeletions.size === 0) return "flushed";
  if (timeoutMs <= 0) return "timedOut";
  for (const session of [...qaFormSessions.values()]) {
    closeQaFormSession(session);
    discardQaForm(session);
  }
  return drainInFlightSetWithinBudget(inFlightQaFormDeletions, timeoutMs);
}

registerChatTeardown("qa", teardownQaInChat);
