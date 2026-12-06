import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { Message } from "grammy/types";
import type { TranslateLanguage, TranslateState } from "../../packages/types/translate";
import { TELEGRAM_CAPTION_MAX_CHARS, TELEGRAM_MESSAGE_MAX_CHARS } from "../../packages/consts/telegram";
import { TRANSLATE_CHAT_BACKLOG_MAX } from "../../packages/consts/translate";
import { translateMessageBacklogs, translateRuntime } from "../../packages/cache/main/translate";
import type { TranslateMessageParams } from "../../packages/translate/message";
import { chatStateLookup } from "../helpers/chatState";
import { loggerStub } from "../helpers/loggerMock";

const copyMessage = mock(async (..._args: unknown[]): Promise<number> => 10);
const sendMessage = mock(async (..._args: unknown[]): Promise<number> => 11);
const translateText = mock(async (..._args: unknown[]): Promise<string | null> => "translated");
const loggerError = mock((..._args: unknown[]): void => {});
let enabled: boolean = true;
let configured: boolean = true;
mock.module("../../packages/infra/telegram", () => ({ copyMessage, sendMessage }));
mock.module("../../packages/infra/logger", () => ({ logger: loggerStub({ error: loggerError }) }));
mock.module("../../packages/translate/client", () => ({ translateText }));
mock.module("../../packages/config/readiness", () => ({ translateConfigReadiness: () => ({ ok: configured }) }));
interface TestChatState {
  translate: readonly TranslateState[] | undefined;
  readonly isTranslationEnabled: boolean;
}

/** 翻译会话按群存放；开关统一读共享的 enabled。 */
const chatStates = new Map<number, TestChatState>();

function createTestChatState(): TestChatState {
  return { translate: undefined, get isTranslationEnabled(): boolean { return enabled; } };
}

const chatStateFor = chatStateLookup(chatStates, createTestChatState);

/** 按群读写群状态上的 translate 字段。 */
const translateStates = {
  set: (chatId: number, sessions: readonly TranslateState[]): void => { chatStateFor(chatId).translate = sessions; },
  clear: (): void => { chatStates.clear(); },
};
mock.module("../../packages/infra/storage/stateStore", () => ({
  activeCopyTargetIdIn: () => 999,
}));
mock.module("../../packages/infra/chatStateStorage", () => ({
  getChatState: (chatId: number): TestChatState => chatStates.get(chatId) ?? createTestChatState(),
  getChatStateCache: (): ReadonlyMap<number, TestChatState> => chatStates,
  getOrCreateChatState: chatStateFor,
  persistChatState: async (): Promise<void> => {},
}));
const { activeTranslateStateIn, queueTranslateMessage } = await import("../../packages/translate/message");
const { currentUpdateAbortSignal, runWithUpdateAbortSignal } = await import("../../packages/infra/updateContext");
const { DEFAULT_CHAT_STATE } = await import("../../packages/libs/chatState");
const { stopTranslation, setTranslateState } = await import("../../packages/translate/state");

function params(text: string, language: TranslateLanguage = "ja"): {
  chatId: number;
  message: Message;
  state: TranslateState;
  messageThreadId: number;
} {
  const state: TranslateState = { translatedUser: { id: 7 }, language };
  translateStates.set(-1001, [state]);
  return {
    chatId: -1001,
    message: {
      message_id: 5,
      date: 1,
      chat: { id: -1001, type: "supergroup", title: "Test" },
      from: { id: 7, is_bot: false, first_name: "Target" },
      text,
    },
    state,
    messageThreadId: 42,
  };
}

/** 经入队入口提交一条消息，并等到后台译文任务全部结算。 */
async function translateNow(input: TranslateMessageParams): Promise<void> {
  queueTranslateMessage(input);
  await Promise.allSettled([...translateRuntime.tasks]);
}

/** 让下一次翻译请求挂起：result 决定译文，requested 在请求真正发出时兑现。 */
function holdNextTranslation(): { readonly result: PromiseWithResolvers<string | null>; readonly requested: Promise<void> } {
  const result: PromiseWithResolvers<string | null> = Promise.withResolvers<string | null>();
  const requested: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  translateText.mockImplementationOnce((): Promise<string | null> => {
    requested.resolve();
    return result.promise;
  });
  return { result, requested: requested.promise };
}

beforeEach(() => {
  translateRuntime.accepting = true;
  translateRuntime.controller = new AbortController();
  translateStates.clear();
  chatStateFor(-1001);
  enabled = true;
  configured = true;
  copyMessage.mockClear();
  sendMessage.mockReset();
  sendMessage.mockResolvedValue(11);
  loggerError.mockClear();
  translateText.mockReset();
  translateText.mockResolvedValue("translated");
});

describe("独立翻译消息", () => {
  test.each(["add", "stop-other", "stop-self"])("在途翻译遇到 %s 时按目标独立取消", async (change: string) => {
    const { result, requested }: ReturnType<typeof holdNextTranslation> = holdNextTranslation();
    const input = params("你好", "uk");
    setTranslateState(-1001, { translatedUser: { id: 8 }, language: "ru" });
    const task: Promise<void> = translateNow(input);
    await requested;
    if (change === "add") setTranslateState(-1001, { translatedUser: { id: 9 }, language: "en" });
    else await stopTranslation(-1001, change === "stop-self" ? 7 : 8);
    result.resolve("Привіт");
    await task;
    expect(sendMessage).toHaveBeenCalledTimes(change === "stop-self" ? 0 : 1);
  });

  test.each([
    ["こんにちは", "ja"], ["你好", "cn"], ["这是一条中文消息", "cn"], ["Hello!", "en"], ["123🙂", "ja"],
    ["Привіт, світе!", "uk"], ["Привет, мир!", "ru"], ["123🙂", "uk"], ["123🙂", "ru"],
  ] as const)("同语种或中性内容 %s 不请求 API，也不发送原文", async (text: string, language: TranslateLanguage) => {
    await translateNow(params(text, language));
    expect(translateText).not.toHaveBeenCalled();
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("带图注的媒体图注同语种时不请求 API，媒体也不复制", async () => {
    const input = params("こんにちは");
    const { text: _text, ...message } = input.message;
    input.message = { ...message, photo: [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }], caption: "こんにちは" } as Message;
    await translateNow(input);
    expect(translateText).not.toHaveBeenCalled();
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test.each(["ja", "cn", "en"] as const)("跨语种发送 %s 翻译，保留话题且不挂回复", async (language: TranslateLanguage) => {
    await translateNow(params("Привет", language));
    expect(translateText).toHaveBeenCalledWith("Привет", language);
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith({ chatId: -1001, text: "translated", messageThreadId: 42 });
  });

  test.each([
    ["你好", "uk"], ["你好", "ru"], ["Привіт, світе!", "ru"], ["Ёжик съел сыр", "uk"],
  ] as const)("%s 翻成 %s 时请求 API 并保留话题", async (text: string, language: TranslateLanguage) => {
    await translateNow(params(text, language));
    expect(translateText).toHaveBeenCalledWith(text, language);
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith({ chatId: -1001, text: "translated", messageThreadId: 42 });
  });

  test("带链接、@ 或格式实体的文字照常翻译，按字符串发出；原消息的预览设置原样沿用", async () => {
    const formatted = params("你好 @someone https://example.com");
    formatted.message = {
      ...formatted.message,
      entities: [{ type: "mention", offset: 3, length: 8 }, { type: "url", offset: 12, length: 19 }],
      link_preview_options: { is_disabled: true },
    } as Message;
    await translateNow(formatted);
    expect(translateText).toHaveBeenCalledWith("你好 @someone https://example.com", "ja");
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith({
      chatId: -1001, text: "translated", messageThreadId: 42, linkPreviewOptions: { is_disabled: true },
    });
  });

  test.each([
    { photo: [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }], caption: "你好" },
    { video: { file_id: "f", file_unique_id: "u", width: 1, height: 1, duration: 1 }, caption: "你好" },
    { animation: { file_id: "f", file_unique_id: "u", width: 1, height: 1, duration: 1 }, caption: "你好" },
    { document: { file_id: "f", file_unique_id: "u" }, caption: "你好", caption_entities: [{ type: "bold", offset: 0, length: 2 }] },
    { voice: { file_id: "f", file_unique_id: "u", duration: 1 }, caption: "你好" },
    { audio: { file_id: "f", file_unique_id: "u", duration: 1 }, caption: "你好" },
    { paid_media: { star_count: 1, paid_media: [] }, caption: "你好" },
  ])("带图注的媒体 %j 只按字符串发送图注译文，媒体不复制", async (media: object) => {
    const input = params("你好");
    const { text: _text, ...message } = input.message;
    input.message = { ...message, ...media } as Message;
    await translateNow(input);
    expect(translateText).toHaveBeenCalledWith("你好", "ja");
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith({ chatId: -1001, text: "translated", messageThreadId: 42 });
  });

  test.each([
    { photo: [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }] },
    { sticker: { file_id: "f", file_unique_id: "u", type: "regular", width: 1, height: 1, is_animated: false, is_video: false } },
    { video_note: { file_id: "f", file_unique_id: "u", duration: 1, length: 1 } },
    { location: { longitude: 0, latitude: 0 } },
    { contact: { phone_number: "123", first_name: "Target" } },
  ])("没有文字的消息 %j 不翻译、不发送", async (media: object) => {
    const input = params("你好");
    const { text: _text, ...message } = input.message;
    input.message = { ...message, ...media } as Message;
    await translateNow(input);
    expect(translateText).not.toHaveBeenCalled();
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("译文按正文上限判定：图注译文超过图注上限仍发送，超过正文上限时丢弃", async () => {
    const media = params("你好");
    const { text: _text, ...message } = media.message;
    media.message = { ...message, photo: [{ file_id: "f", file_unique_id: "u", width: 1, height: 1 }], caption: "你好" } as Message;
    const captionOverflow: string = "x".repeat(TELEGRAM_CAPTION_MAX_CHARS + 1);
    translateText.mockResolvedValueOnce(captionOverflow);
    await translateNow(media);
    expect(sendMessage).toHaveBeenCalledWith({ chatId: -1001, text: captionOverflow, messageThreadId: 42 });
    sendMessage.mockClear();
    translateText.mockResolvedValueOnce("x".repeat(TELEGRAM_MESSAGE_MAX_CHARS + 1));
    await translateNow(params("你好"));
    translateText.mockResolvedValueOnce("x".repeat(TELEGRAM_MESSAGE_MAX_CHARS + 1));
    await translateNow(media);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(copyMessage).not.toHaveBeenCalled();
  });

  test("原文、图注与翻译输出的可渲染命令均被拒绝", async () => {
    await translateNow(params("test /block 123"));
    const media = params("你好");
    media.message = { message_id: 5, date: 1, chat: media.message.chat, caption: "/block 123" } as Message;
    await translateNow(media);
    expect(translateText).not.toHaveBeenCalled();
    translateText.mockResolvedValueOnce("result /block 123");
    await translateNow(params("你好"));
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("API 失败不发送原文，非中止异常记错误日志", async () => {
    translateText.mockResolvedValueOnce(null);
    await translateNow(params("你好"));
    const unexpected: Error = new Error("unexpected failure");
    translateText.mockRejectedValueOnce(unexpected);
    await translateNow(params("你好"));
    translateText.mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    await translateNow(params("你好"));
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(loggerError).toHaveBeenCalledWith("Failed to translate a message:", { chatId: -1001 }, unexpected);
  });

  test("译文与原文逐字相同时视为同语种，不发送", async () => {
    translateText.mockResolvedValueOnce("café");
    await translateNow(params("café", "en"));
    expect(translateText).toHaveBeenCalledWith("café", "en");
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("繁体转简体仍请求翻译，不按中文同语种跳过", async () => {
    await translateNow(params("這是一條中文訊息", "cn"));
    expect(translateText).toHaveBeenCalledWith("這是一條中文訊息", "cn");
    expect(copyMessage).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith({ chatId: -1001, text: "translated", messageThreadId: 42 });
  });

  test.each(["stop", "replace", "disable", "config"])("在途请求遇到 %s 后不得迟到发送", async (change: string) => {
    const { result, requested }: ReturnType<typeof holdNextTranslation> = holdNextTranslation();
    const input = params("你好");
    const task: Promise<void> = translateNow(input);
    await requested;
    if (change === "stop") await stopTranslation(-1001);
    if (change === "replace") translateStates.set(-1001, [{ ...input.state }]);
    if (change === "disable") enabled = false;
    if (change === "config") configured = false;
    result.resolve("こんにちは");
    await task;
    expect(sendMessage).not.toHaveBeenCalled();
    expect(copyMessage).not.toHaveBeenCalled();
  });

  test("缺省开关或配置不可用不触发翻译，空会话不暴露目标", async () => {
    expect(activeTranslateStateIn(DEFAULT_CHAT_STATE, 7)).toBeUndefined();
    const input = params("你好");
    enabled = false;
    await translateNow(input);
    enabled = true;
    configured = false;
    await translateNow(input);
    expect(translateText).not.toHaveBeenCalled();
    expect(copyMessage).not.toHaveBeenCalled();
  });

  test("在途译文未完成时，连发超上限的贴纸、同语种与命令消息不占积压，后续可译消息照常翻译", async (): Promise<void> => {
    const { result }: ReturnType<typeof holdNextTranslation> = holdNextTranslation();
    const first: ReturnType<typeof params> = params("第一条", "ja");
    queueTranslateMessage(first);
    expect(translateMessageBacklogs.get(-1001)?.count).toBe(1);

    const { text: _text, ...stickerBase } = first.message;
    const stickerMessage: Message = {
      ...stickerBase,
      sticker: { file_id: "f", file_unique_id: "u", type: "regular", width: 1, height: 1, is_animated: false, is_video: false },
    } as Message;
    for (let index: number = 0; index < TRANSLATE_CHAT_BACKLOG_MAX + 4; index += 1) {
      queueTranslateMessage({ ...first, message: stickerMessage });
      queueTranslateMessage({ ...first, message: { ...first.message, text: "こんにちは" } });
      queueTranslateMessage({ ...first, message: { ...first.message, text: "/block 123" } });
    }
    expect(translateMessageBacklogs.get(-1001)?.count).toBe(1);

    queueTranslateMessage({ ...first, message: { ...first.message, text: "第二条" } });
    expect(translateMessageBacklogs.get(-1001)?.count).toBe(2);

    result.resolve("一");
    await Promise.allSettled([...translateRuntime.tasks]);
    expect(translateText).toHaveBeenCalledTimes(2);
    expect(translateText).toHaveBeenNthCalledWith(1, "第一条", "ja");
    expect(translateText).toHaveBeenNthCalledWith(2, "第二条", "ja");
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(translateMessageBacklogs.get(-1001)).toBeUndefined();
  });

  test("触发 update 中止后后台翻译仍继续完成，且改绑定 translateRuntime 自身信号而非触发 update 信号", async (): Promise<void> => {
    const updateController: AbortController = new AbortController();
    const observedSignals: (AbortSignal | undefined)[] = [];
    const result: PromiseWithResolvers<string | null> = Promise.withResolvers<string | null>();
    const requested: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const input = params("你好", "ja");
    translateText.mockImplementationOnce((): Promise<string | null> => {
      observedSignals.push(currentUpdateAbortSignal());
      requested.resolve();
      return result.promise;
    });
    sendMessage.mockImplementationOnce(async (): Promise<number> => {
      observedSignals.push(currentUpdateAbortSignal());
      return 11;
    });

    await runWithUpdateAbortSignal(updateController.signal, async (): Promise<void> => {
      queueTranslateMessage(input);
      await requested.promise;
      updateController.abort(new DOMException("update aborted", "AbortError"));
    }, { chatId: -1001, threadId: 99 });

    result.resolve("こんにちは");
    await Promise.allSettled([...translateRuntime.tasks]);

    const runtimeSignal: AbortSignal = translateRuntime.controller.signal;
    expect(observedSignals).toEqual([runtimeSignal, runtimeSignal]);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  test("translateRuntime.controller 中止后取消在途翻译结果发送", async (): Promise<void> => {
    const { result, requested }: ReturnType<typeof holdNextTranslation> = holdNextTranslation();
    const input = params("你好", "ja");
    queueTranslateMessage(input);
    await requested;

    translateRuntime.controller.abort(
      new DOMException("translate shutdown", "AbortError")
    );
    result.resolve("こんにちは");
    await Promise.allSettled([...translateRuntime.tasks]);

    expect(sendMessage).not.toHaveBeenCalled();
  });

  test("translateRuntime.accepting 关闭（停机排空）后直接拒绝入队，不写积压表也不排任务", async (): Promise<void> => {
    translateRuntime.accepting = false;
    queueTranslateMessage(params("你好", "ja"));

    expect(translateMessageBacklogs.size).toBe(0);
    expect(translateRuntime.tasks.size).toBe(0);
    expect(translateText).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
