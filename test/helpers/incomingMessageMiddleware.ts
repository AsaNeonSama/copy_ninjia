/**
 * `auto/message` 消息入口测试包装器：不注册任何 `mock.module`、不导入被测生产入口，
 * 供需要自行注册模块替身的测试文件按需静态导入。
 */

import type { Context } from "grammy";
import type { ChatState } from "../../packages/types/chatState";
import { DEFAULT_CHAT_STATE } from "../../packages/libs/chatState";

/**
 * 构造与生产前置链一致的 `handleIncomingMessageMiddleware` 测试入口包装器：
 * 读取当前消息所在群的状态快照（缺少群 ID 时回退到 `DEFAULT_CHAT_STATE`），再转交给调用方动态导入的生产入口，
 * 避免提前静态导入 `packages/auto/message` 而破坏 `mock.module` 时序。
 * @param handleIncomingMessageWithState 调用方动态导入的 `packages/auto/message` 入口函数。
 * @param readChatState 群状态读取器。
 * @returns 仅接收测试上下文 `ctx` 的消息入口包装器。
 */
export function createIncomingMessageMiddleware(
  handleIncomingMessageWithState: (
    ctx: Context,
    chatState: Readonly<ChatState>
  ) => Promise<void> | undefined,
  readChatState: (chatId: number) => Readonly<ChatState>
): (ctx: unknown) => Promise<void> | undefined {
  return (ctx: unknown): Promise<void> | undefined => {
    const chatId: number | undefined = (
      ctx as { readonly msg?: { readonly chat?: { readonly id?: number } } } | undefined
    )?.msg?.chat?.id;
    return handleIncomingMessageWithState(
      ctx as Context,
      chatId === undefined ? DEFAULT_CHAT_STATE : readChatState(chatId)
    );
  };
}
