import type { InlineKeyboardButton } from "grammy/types";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { CHAT_QA_ANSWER_MAX_CHARS, CHAT_QA_QUESTION_MAX_CHARS, QA_QUERY_ANSWER_PREVIEW_MAX_CHARS, QA_QUERY_PAGE_CALLBACK_PREFIX, QA_QUERY_PAGE_MAX_ENTRIES, QA_QUERY_PAGE_NOOP_DATA, QA_TRUNCATION_MARK } from "../../packages/consts/qa";
import { QA_QUERY_PAGE_NEXT_TEXT, QA_QUERY_PAGE_PREV_TEXT, QA_COMMAND_TEXTS } from "../../packages/consts/atmosphere/teasing/qa";
import { TELEGRAM_MESSAGE_MAX_CHARS } from "../../packages/consts/telegram";
import { ATMOSPHERE_TEXTS } from "../../packages/consts/atmosphere";
import { chatStateCache } from "../../packages/cache/main/chatState";
import { botAtmosphereState } from "../../packages/cache/main/atmosphere";
import type { Atmosphere } from "../../packages/types/atmosphere";

interface EditCall {
  chatId: number;
  messageId: number;
  text: string;
  entities?: readonly { type: string; offset: number; length: number }[];
  keyboard?: { inline_keyboard: InlineKeyboardButton[][] };
}

const answerCallbackQuery = mock(async (): Promise<void> => {});
const editMessageText = mock(async (_call: EditCall): Promise<boolean> => true);
mock.module("../../packages/infra/telegram", () => ({
  answerCallbackQuery,
  editMessageText,
  logApiError: (): void => {},
}));

const {
  buildQaBoardKeyboard,
  renderQaBoardPageAt,
  handleQaBoardCallback,
} = await import("../../packages/commands/qa/board");
const { chatQaEntries, resetChatQaCacheForTest } = await import("../../packages/cache/main/qa");

const CHAT_ID: number = -1001;
const BOARD_MESSAGE_ID: number = 88;

function callbackContext(data: string): never {
  return {
    callbackQuery: {
      id: "cb-1",
      data,
      from: { id: 42, is_bot: false, first_name: "A" },
      chat_instance: "x",
      message: {
        message_id: BOARD_MESSAGE_ID,
        date: 1,
        chat: { id: CHAT_ID, type: "supergroup", title: "T" },
      },
    },
  } as never;
}

/** 取出一页 JSON 代码块里解析出来的条目。 */
function parsePage(text: string, entity: { offset: number; length: number }): unknown {
  return JSON.parse(text.slice(entity.offset, entity.offset + entity.length));
}

function buttonTexts(keyboard: { inline_keyboard: InlineKeyboardButton[][] } | undefined): string[] {
  return (keyboard?.inline_keyboard[0] ?? []).map(
    (button: InlineKeyboardButton): string => button.text
  );
}

/** preload 接管的本进程风格；改写它的用例结束后还原。 */
const PRELOADED_ATMOSPHERE: Atmosphere | null = botAtmosphereState.current;
afterEach(() => { botAtmosphereState.current = PRELOADED_ATMOSPHERE; });

beforeEach((): void => {
  chatStateCache.clear();
  answerCallbackQuery.mockClear();
  editMessageText.mockClear();
  resetChatQaCacheForTest();
});

describe("看板装页", () => {
  test("装得下就是一页，形状恒为数组；空列表返回 undefined", () => {
    expect(renderQaBoardPageAt([], 0, ATMOSPHERE_TEXTS.teasing)).toBeUndefined();

    const page = renderQaBoardPageAt([{ q: "a", a: "1" }, { q: "b", a: "2" }], 0, ATMOSPHERE_TEXTS.teasing);

    expect(page?.page).toBe(0);
    expect(page?.totalPages).toBe(1);
    expect(parsePage(page!.message.text, page!.message.entities[0]!))
      .toEqual([{ q: "a", a: "1" }, { q: "b", a: "2" }]);
    expect(page!.message.entities[0]).toMatchObject({ type: "pre", language: "json" });
  });

  test("超过每页条数就分页，短问答也照样分", () => {
    // 按条数装页：短问答也按每页条数分页，buildQaBoardKeyboard 在只有一页时返回 undefined，翻页条不出现。
    const trailingCount: number = Math.min(2, QA_QUERY_PAGE_MAX_ENTRIES);
    const entries = Array.from({ length: QA_QUERY_PAGE_MAX_ENTRIES + trailingCount }, (_unused: unknown, index: number) => ({
      q: `问题${index}`,
      a: `答案${index}`,
    }));

    const first = renderQaBoardPageAt(entries, 0, ATMOSPHERE_TEXTS.teasing)!;
    const second = renderQaBoardPageAt(entries, 1, ATMOSPHERE_TEXTS.teasing)!;

    expect(first.totalPages).toBe(2);
    expect(second.totalPages).toBe(2);
    expect(parsePage(first.message.text, first.message.entities[0]!) as unknown[])
      .toHaveLength(QA_QUERY_PAGE_MAX_ENTRIES);
    expect(parsePage(second.message.text, second.message.entities[0]!) as unknown[]).toHaveLength(trailingCount);
    expect(buildQaBoardKeyboard(first.page, first.totalPages, ATMOSPHERE_TEXTS.teasing)).toBeDefined();
  });

  test("每页恰好装满时不留空页，越界页号自动夹紧", () => {
    const entries = Array.from({ length: QA_QUERY_PAGE_MAX_ENTRIES * 2 }, (
      _unused: unknown,
      index: number
    ) => ({ q: `问题${index}`, a: `答案${index}` }));

    const first = renderQaBoardPageAt(entries, 0, ATMOSPHERE_TEXTS.teasing)!;
    const second = renderQaBoardPageAt(entries, 1, ATMOSPHERE_TEXTS.teasing)!;
    const clamped = renderQaBoardPageAt(entries, 9, ATMOSPHERE_TEXTS.teasing)!;

    expect(first.totalPages).toBe(2);
    expect(clamped.page).toBe(1);
    for (const rendered of [first, second]) {
      expect(parsePage(rendered.message.text, rendered.message.entities[0]!) as unknown[])
        .toHaveLength(QA_QUERY_PAGE_MAX_ENTRIES);
    }
  });

  test("满页三条在两项都取上限时仍在 Telegram 单条上限之内", () => {
    // 问题受 CHAT_QA_QUESTION_MAX_CHARS 约束、答案被看板预览上限压过，按条数装页不再叠加长度闸。
    const entries = Array.from({ length: QA_QUERY_PAGE_MAX_ENTRIES }, () => ({
      q: "问".repeat(CHAT_QA_QUESTION_MAX_CHARS),
      a: "答".repeat(CHAT_QA_ANSWER_MAX_CHARS),
    }));

    const rendered = renderQaBoardPageAt(entries, 0, ATMOSPHERE_TEXTS.teasing)!;

    expect(rendered.totalPages).toBe(1);
    expect(rendered.message.text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX_CHARS);
  });

  test("分页不得吞条目：各页拼起来与入参等长", () => {
    for (const count of [
      1,
      QA_QUERY_PAGE_MAX_ENTRIES - 1,
      QA_QUERY_PAGE_MAX_ENTRIES,
      QA_QUERY_PAGE_MAX_ENTRIES + 1,
      2 * QA_QUERY_PAGE_MAX_ENTRIES - 1,
      2 * QA_QUERY_PAGE_MAX_ENTRIES + 1,
    ]) {
      const entries = Array.from({ length: count }, (_unused: unknown, index: number) => ({
        q: `问题${index}`,
        a: "长".repeat(QA_QUERY_ANSWER_PREVIEW_MAX_CHARS),
      }));

      const expectedPages: number = Math.ceil(count / QA_QUERY_PAGE_MAX_ENTRIES);
      let total: number = 0;
      for (let pageIndex: number = 0; pageIndex < expectedPages; pageIndex++) {
        const rendered = renderQaBoardPageAt(entries, pageIndex, ATMOSPHERE_TEXTS.teasing)!;
        expect(rendered.page).toBe(pageIndex);
        expect(rendered.totalPages).toBe(expectedPages);
        total += (parsePage(rendered.message.text, rendered.message.entities[0]!) as unknown[]).length;
      }
      expect(total).toBe(count);
    }
  });

  test("答案截断到上限并补省略号，问题一字不改", () => {
    const question: string = "问".repeat(200);
    const answer: string = "答".repeat(QA_QUERY_ANSWER_PREVIEW_MAX_CHARS + 100);

    const rendered = renderQaBoardPageAt([{ q: question, a: answer }], 0, ATMOSPHERE_TEXTS.teasing)!;
    const parsed = parsePage(rendered.message.text, rendered.message.entities[0]!) as { q: string; a: string }[];

    // 问题是 /qa remove 的入参，看板里的问题一字不改。
    expect(parsed[0]!.q).toBe(question);
    expect(parsed[0]!.a).toHaveLength(QA_QUERY_ANSWER_PREVIEW_MAX_CHARS);
    expect(parsed[0]!.a.endsWith(QA_TRUNCATION_MARK)).toBeTrue();
  });

  test("没到上限的答案原样保留，不补省略号", () => {
    const rendered = renderQaBoardPageAt([{ q: "a", a: "点置顶" }], 0, ATMOSPHERE_TEXTS.teasing)!;
    const parsed = parsePage(rendered.message.text, rendered.message.entities[0]!) as { a: string }[];

    expect(parsed[0]!.a).toBe("点置顶");
  });

  test("代码块答案在看板上按字面围栏显示", () => {
    const rendered = renderQaBoardPageAt([{ q: "a", a: "```json\n[]\n```" }], 0, ATMOSPHERE_TEXTS.teasing)!;
    const parsed = parsePage(rendered.message.text, rendered.message.entities[0]!) as { a: string }[];

    expect(parsed[0]!.a).toBe("```json\n[]\n```");
  });
});

describe("翻页条", () => {
  test("只有一页时不画按钮", () => {
    expect(buildQaBoardKeyboard(0, 1, ATMOSPHERE_TEXTS.teasing)).toBeUndefined();
  });

  test("首页没有上一页，末页没有下一页", () => {
    expect(buttonTexts(buildQaBoardKeyboard(0, 3, ATMOSPHERE_TEXTS.teasing))).toEqual([
      "1/3",
      QA_QUERY_PAGE_NEXT_TEXT,
    ]);
    expect(buttonTexts(buildQaBoardKeyboard(2, 3, ATMOSPHERE_TEXTS.teasing))).toEqual([
      QA_QUERY_PAGE_PREV_TEXT,
      "3/3",
    ]);
    expect(buttonTexts(buildQaBoardKeyboard(1, 3, ATMOSPHERE_TEXTS.teasing))).toEqual([
      QA_QUERY_PAGE_PREV_TEXT,
      "2/3",
      QA_QUERY_PAGE_NEXT_TEXT,
    ]);
  });
});

describe("翻页回调", () => {
  test("翻页正文和按钮随本进程文案风格使用同一版，空看板也一致", async () => {
    const multiPageCount: number = QA_QUERY_PAGE_MAX_ENTRIES + 1;
    botAtmosphereState.current = "plain";
    chatQaEntries.set(CHAT_ID, new Map(Array.from({ length: multiPageCount }, (_, index) => [`问题${index}`, "答案"])));
    await handleQaBoardCallback(callbackContext(`${QA_QUERY_PAGE_CALLBACK_PREFIX}1`));
    let call: EditCall = editMessageText.mock.calls.at(-1)![0];
    expect(call.text).toStartWith(ATMOSPHERE_TEXTS.plain.QA_COMMAND_TEXTS.queryPrefix);
    expect(buttonTexts(call.keyboard)).toContain(ATMOSPHERE_TEXTS.plain.QA_QUERY_PAGE_PREV_TEXT);

    chatQaEntries.clear();
    await handleQaBoardCallback(callbackContext(`${QA_QUERY_PAGE_CALLBACK_PREFIX}0`));
    expect(editMessageText.mock.calls.at(-1)![0].text).toBe(ATMOSPHERE_TEXTS.plain.QA_COMMAND_TEXTS.queryEmpty);

    botAtmosphereState.current = "teasing";
    chatQaEntries.set(CHAT_ID, new Map(Array.from({ length: multiPageCount }, (_, index) => [`问题${index}`, "答案"])));
    await handleQaBoardCallback(callbackContext(`${QA_QUERY_PAGE_CALLBACK_PREFIX}1`));
    call = editMessageText.mock.calls.at(-1)![0];
    expect(call.text).toStartWith(QA_COMMAND_TEXTS.queryPrefix);
    expect(buttonTexts(call.keyboard)).toContain(QA_QUERY_PAGE_PREV_TEXT);
  });

  test("不是本领域前缀时同步返回 false，不认领", () => {
    const claimed: boolean | Promise<boolean> = handleQaBoardCallback(callbackContext("verify:42:3"));
    expect(claimed).toBe(false);
    expect(answerCallbackQuery).not.toHaveBeenCalled();
  });

  test("认领后当场应答，并按目标页改写同一条消息", async () => {
    chatQaEntries.set(CHAT_ID, new Map(
      Array.from({ length: QA_QUERY_PAGE_MAX_ENTRIES + 1 }, (_unused: unknown, index: number): [string, string] =>
        [`问题${index}`, "长".repeat(QA_QUERY_ANSWER_PREVIEW_MAX_CHARS)])
    ));

    expect(await handleQaBoardCallback(callbackContext(`${QA_QUERY_PAGE_CALLBACK_PREFIX}1`)))
      .toBeTrue();

    expect(answerCallbackQuery).toHaveBeenCalled();
    const call: EditCall = editMessageText.mock.calls.at(-1)![0];
    expect(call.chatId).toBe(CHAT_ID);
    expect(call.messageId).toBe(BOARD_MESSAGE_ID);
    expect(buttonTexts(call.keyboard)).toContain(QA_QUERY_PAGE_PREV_TEXT);
  });

  test("页码指示按钮只应答，不发编辑请求", async () => {
    chatQaEntries.set(CHAT_ID, new Map([["a", "1"]]));

    expect(await handleQaBoardCallback(callbackContext(QA_QUERY_PAGE_NOOP_DATA))).toBeTrue();

    expect(answerCallbackQuery).toHaveBeenCalled();
    expect(editMessageText).not.toHaveBeenCalled();
  });

  test("页号越界时夹回现有范围，不报错", async () => {
    chatQaEntries.set(CHAT_ID, new Map([["a", "1"]]));

    await handleQaBoardCallback(callbackContext(`${QA_QUERY_PAGE_CALLBACK_PREFIX}9`));

    const call: EditCall = editMessageText.mock.calls.at(-1)![0];
    expect(parsePage(call.text, call.entities![0]!)).toEqual([{ q: "a", a: "1" }]);
    // 只剩一页，翻页条要跟着收走。
    expect(call.keyboard).toBeUndefined();
  });

  test("条目已被删光时就地收敛成空看板", async () => {
    await handleQaBoardCallback(callbackContext(`${QA_QUERY_PAGE_CALLBACK_PREFIX}0`));

    const call: EditCall = editMessageText.mock.calls.at(-1)![0];
    expect(call.text).toBe(QA_COMMAND_TEXTS.queryEmpty);
    expect(call.keyboard).toBeUndefined();
  });

  // 后面几种是裸 `Number()` 会放行、而本 bot 从不生成的非规范写法。
  test.each(["abc", "", "-1", "1e3", "0x10", " 1", "1.0", "+1", "01"])(
    "页号 %p 不是规范十进制时只应答，不改写",
    async (page: string) => {
      chatQaEntries.set(CHAT_ID, new Map([["a", "1"]]));

      expect(await handleQaBoardCallback(callbackContext(`${QA_QUERY_PAGE_CALLBACK_PREFIX}${page}`)))
        .toBeTrue();

      expect(answerCallbackQuery).toHaveBeenCalled();
      expect(editMessageText).not.toHaveBeenCalled();
    }
  );
});
