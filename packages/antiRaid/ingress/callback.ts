/**
 * Anti-Raid 入群验证按钮回调（`callback_query`）主线程入口：解析本人作答或管理员代点「通过」
 * 载荷，校验开关与参数形态后经 durable 边界投递给 Worker。
 */
import type { Context } from "grammy";
import type { CallbackQuery } from "grammy/types";
import {
  VERIFY_ANSWER_ARG_PATTERN,
  VERIFY_ANSWER_SEPARATOR,
  VERIFY_APPROVE_CALLBACK_PREFIX,
  VERIFY_SELF_CALLBACK_PREFIX,
} from "../../consts/antiRaid/verification";
import { chatAtmosphere } from "../../infra/atmosphere";
import { getChatState } from "../../infra/chatStateStorage";
import { answerCallbackQuery } from "../../infra/telegram/actions/messages";
import { parseUserIdArgument } from "../../libs/telegramId";
import type { VerifyCallbackMessage } from "../../types/antiRaid/protocol";
import { postAntiRaidMessagesDurably } from "../durableDelivery";
import { pickMember } from "../memberFacts";

/**
 * 严格解析 callback_data 前缀之后的部分并组装投给 Worker 的点击消息：本人作答为
 * `<userId>:<选项数值>`，「通过」为 `<userId>`。userId 按 libs/telegramId.ts 的
 * parseUserIdArgument 校验，选项数值须匹配 VERIFY_ANSWER_ARG_PATTERN。
 *
 * @param query Telegram 回调查询。
 * @param action 由前缀确定的按钮类型。
 * @param payload 去掉前缀后的 callback_data。
 * @returns 点击消息；形态非法时返回 undefined。
 */
function verificationCallbackMessage(
  query: CallbackQuery,
  action: "self" | "approve",
  payload: string
): VerifyCallbackMessage | undefined {
  if (action === "approve") {
    const targetUserId: number | undefined = parseUserIdArgument(payload);
    if (targetUserId === undefined) return undefined;
    return {
      type: "callback",
      callbackQueryId: query.id,
      chatId: query.message?.chat.id,
      targetUserId,
      from: pickMember(query.from),
      action,
    };
  }
  const separatorIndex: number = payload.indexOf(VERIFY_ANSWER_SEPARATOR);
  if (separatorIndex < 0) return undefined;
  const targetUserId: number | undefined = parseUserIdArgument(payload.slice(0, separatorIndex));
  const answerArgument: string = payload.slice(separatorIndex + VERIFY_ANSWER_SEPARATOR.length);
  if (targetUserId === undefined || !VERIFY_ANSWER_ARG_PATTERN.test(answerArgument)) return undefined;
  return {
    type: "callback",
    callbackQueryId: query.id,
    chatId: query.message?.chat.id,
    targetUserId,
    from: pickMember(query.from),
    action,
    messageId: query.message?.message_id,
    answer: Number(answerArgument),
  };
}

/**
 * 处理入群验证按钮回调（callback_query）：按前缀解析本人作答或管理员代点「通过」，
 * 校验目标用户 ID 与选项数值后经 durable 边界投递给 Worker。
 *
 * @param ctx grammY 更新上下文
 */
export async function handleVerificationCallback(
  ctx: Context
): Promise<void> {
  const query: CallbackQuery | undefined = ctx.callbackQuery;
  const data: string | undefined = query?.data;
  if (!query || data === undefined) return;
  let action: "self" | "approve";
  let prefixLength: number;
  if (data.startsWith(VERIFY_SELF_CALLBACK_PREFIX)) {
    action = "self";
    prefixLength = VERIFY_SELF_CALLBACK_PREFIX.length;
  } else if (data.startsWith(VERIFY_APPROVE_CALLBACK_PREFIX)) {
    action = "approve";
    prefixLength = VERIFY_APPROVE_CALLBACK_PREFIX.length;
  } else {
    return;
  }

  const callbackChatId: number | undefined = query.message?.chat.id;
  if (
    callbackChatId !== undefined &&
    getChatState(callbackChatId).isAntiRaidEnabled !== true
  ) {
    await answerCallbackQuery({
      callbackQueryId: query.id,
      text: chatAtmosphere().VERIFICATION_GUARD_DISABLED_CALLBACK_TEXT,
      showAlert: true,
    });
    return;
  }

  const message: VerifyCallbackMessage | undefined =
    verificationCallbackMessage(query, action, data.slice(prefixLength));
  if (message === undefined) {
    await answerCallbackQuery({
      callbackQueryId: query.id,
      text: chatAtmosphere().VERIFICATION_INVALID_CALLBACK_TEXT,
      showAlert: true,
    });
    return;
  }

  await postAntiRaidMessagesDurably([message]);
}
