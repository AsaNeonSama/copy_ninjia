import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import { logger } from "../../packages/infra/logger";
import type { DeleteMessageOutcome } from "../../packages/types/telegram";
import { replyCommandNoticeVia } from "../helpers/common";
import { whitelistPolicyStub } from "../helpers/whitelistPolicyMock";

const sendCommandMessage = mock(async (): Promise<number | undefined> => 1);
async function sendMessageStub(message: { onSent?: (id: number) => void }): Promise<number | undefined> {
  message.onSent?.(55);
  return 55;
}
const sendMessage = mock(sendMessageStub);
const deleteMessageWithOutcome: Mock<(chatId: number, messageId: number) => Promise<DeleteMessageOutcome>> =
  mock(async (_chatId: number, _messageId: number): Promise<DeleteMessageOutcome> => "deleted");
const answerCallbackQuery = mock(async (): Promise<void> => {});
const editMessageText = mock(async (): Promise<boolean> => true);
const permitted: Set<number> = new Set<number>();

mock.module("../../packages/infra/telegram", () => ({
  sendCommandMessage,
  replyCommandNotice: replyCommandNoticeVia(sendCommandMessage),
  sendMessage,
  deleteMessageWithOutcome,
  answerCallbackQuery,
  editMessageText,
  logApiError: (): void => {},
}));
mock.module("../../packages/infra/chatStateStorage", () => ({
  getChatState: (): object => ({}),
}));
mock.module("../../packages/users/userLabel", () => ({
  formatActorLabel: (
    actor: { id: number } | undefined,
    atmosphere: { NOTICE_TEXTS: { unknownActor: string } }
  ): string => (actor === undefined ? atmosphere.NOTICE_TEXTS.unknownActor : `用户${actor.id}`),
}));
mock.module("../../packages/infra/identityPolicy/whitelist", () => whitelistPolicyStub({
  hasWhitelistPermission: (id: number, key: string): boolean =>
    key === "isCanControllQaPermission" && permitted.has(id),
}));

const {
  drainQaForms,
  handleQaCommand,
  teardownQaInChat,
} = await import("../../packages/commands/qa");
const {
  inFlightQaFormDeletions,
  qaFormSessions,
  resetChatQaCacheForTest,
} = await import("../../packages/cache/main/qa");

const CHAT_ID: number = -1001;
const OWNER: number = 42;

function setContext(chatId: number = CHAT_ID): never {
  const chat = { id: chatId, type: "supergroup", title: "T" };
  return {
    chat,
    msgId: 10,
    match: "set",
    msg: { message_id: 10, chat },
    from: { id: OWNER },
  } as never;
}

beforeEach((): void => {
  sendCommandMessage.mockReset();
  sendCommandMessage.mockResolvedValue(1);
  sendMessage.mockReset();
  sendMessage.mockImplementation(sendMessageStub);
  deleteMessageWithOutcome.mockReset();
  deleteMessageWithOutcome.mockResolvedValue("deleted");
  editMessageText.mockReset();
  editMessageText.mockResolvedValue(true);
  permitted.clear();
  permitted.add(OWNER);
  resetChatQaCacheForTest();
});

afterEach((): void => {
  resetChatQaCacheForTest();
});

describe("commands/qa 表单删除在途追踪与排空", () => {
  test("会话已关闭但表单删除仍在途时，drainQaForms 等待在途删除结算、支持超时与零预算判定", async () => {
    await handleQaCommand(setContext(CHAT_ID));
    const pendingDelete: PromiseWithResolvers<DeleteMessageOutcome> = Promise.withResolvers<DeleteMessageOutcome>();
    deleteMessageWithOutcome.mockImplementationOnce((): Promise<DeleteMessageOutcome> => pendingDelete.promise);

    // teardown 关闭会话并经 discardQaForm 发起后台删除；此时 qaFormSessions 已清空但删除仍在途。
    teardownQaInChat(CHAT_ID, "lostAuthority");
    expect(qaFormSessions.size).toBe(0);
    expect(inFlightQaFormDeletions.size).toBe(1);

    // 零预算下仍有在途删除返回 timedOut。
    await expect(drainQaForms(0)).resolves.toBe("timedOut");
    // 短预算内未结算返回 timedOut。
    await expect(drainQaForms(15)).resolves.toBe("timedOut");

    // 放行后 drainQaForms 等到在途删除彻底结算并返回 flushed。
    const draining: Promise<string> = drainQaForms(1_000);
    await Bun.sleep(0);
    pendingDelete.resolve("deleted");
    await expect(draining).resolves.toBe("flushed");
    expect(inFlightQaFormDeletions.size).toBe(0);
  });

  test("表单删除请求拒绝时记录错误且不阻塞 drainQaForms 结算，排空途中迟到 onSent 触发的删除一并等待", async () => {
    const errorSpy = spyOn(logger, "error").mockImplementation((): void => {});
    try {
      await handleQaCommand(setContext(CHAT_ID));
      const failedDelete: PromiseWithResolvers<DeleteMessageOutcome> = Promise.withResolvers<DeleteMessageOutcome>();
      deleteMessageWithOutcome.mockImplementationOnce((): Promise<DeleteMessageOutcome> => failedDelete.promise);

      const draining: Promise<string> = drainQaForms(1_000);
      await Bun.sleep(0);
      expect(inFlightQaFormDeletions.size).toBe(1);
      failedDelete.reject(new Error("telegram delete failed"));
      await expect(draining).resolves.toBe("flushed");
      expect(inFlightQaFormDeletions.size).toBe(0);
      expect(errorSpy).toHaveBeenCalledWith(
        "Failed to delete the qa form:",
        { chatId: CHAT_ID },
        expect.any(Error)
      );

      // 另一场：排空正在等待第一条删除期间，迟到的 onSent 触发第二条删除，drainQaForms 一并等完。
      const sendGate: PromiseWithResolvers<void> = Promise.withResolvers<void>();
      sendMessage.mockImplementationOnce(async (message: { readonly onSent?: (id: number) => void }): Promise<number> => {
        await sendGate.promise;
        message.onSent?.(99);
        return 99;
      });
      const lateSendTask: Promise<void> = handleQaCommand(setContext(CHAT_ID));
      await Bun.sleep(0);

      const otherChatId: number = -2002;
      await handleQaCommand(setContext(otherChatId));
      const firstDelete: PromiseWithResolvers<DeleteMessageOutcome> = Promise.withResolvers<DeleteMessageOutcome>();
      const secondDelete: PromiseWithResolvers<DeleteMessageOutcome> = Promise.withResolvers<DeleteMessageOutcome>();
      deleteMessageWithOutcome
        .mockImplementationOnce((): Promise<DeleteMessageOutcome> => firstDelete.promise)
        .mockImplementationOnce((): Promise<DeleteMessageOutcome> => secondDelete.promise);

      const secondDrain: Promise<string> = drainQaForms(1_000);
      await Bun.sleep(0);
      let secondDrainSettled: boolean = false;
      void secondDrain.then((): void => { secondDrainSettled = true; });

      sendGate.resolve();
      await lateSendTask;
      firstDelete.resolve("deleted");
      await Bun.sleep(0);
      expect(secondDrainSettled).toBeFalse();

      secondDelete.resolve("deleted");
      await expect(secondDrain).resolves.toBe("flushed");
      expect(inFlightQaFormDeletions.size).toBe(0);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
