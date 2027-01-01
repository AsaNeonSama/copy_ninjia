import { describe, expect, test } from "bun:test";
import {
  CHAT_QA_ANSWER_MAX_CHARS,
  CHAT_QA_MAX_PER_CHAT,
  CHAT_QA_QUESTION_MAX_CHARS,
} from "../../packages/consts/qa";
import { STATE_MANAGED_CHAT_LIMIT } from "../../packages/consts/storage";
import {
  assertChatQaQuestion,
  decodeChatQaData,
  encodeChatQaData,
} from "../../packages/database/codec/chatQa";
import { decodeStoredChatQa } from "../../packages/database/validation/storageRows";
import { InputValidationError } from "../../packages/libs/inputValidation";
import type { StoredChatQaRow } from "../../packages/types/storageDatabase";

const SOURCE: string = "db:chat_qa[-1001]";

function row(chatId: number, q: string, a: string): StoredChatQaRow {
  return { chatId, q, data: JSON.stringify({ a }) };
}

function expectValidationError(fn: () => unknown, expectedMessage: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error: unknown) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(InputValidationError);
  expect((thrown as InputValidationError).message).toBe(expectedMessage);
}

describe("chat_qa codec", () => {
  test("问题必须非空、无首尾空白且不超长", () => {
    expect(assertChatQaQuestion("怎么入群？", SOURCE)).toBeUndefined();
    expectValidationError(
      () => assertChatQaQuestion("", SOURCE),
      `${SOURCE}: $.q must be a non-empty question without leading or trailing whitespace.`
    );
    // 带首尾空白的键被拒绝：用户打不出这种串。
    expectValidationError(
      () => assertChatQaQuestion(" 怎么入群？", SOURCE),
      `${SOURCE}: $.q must be a non-empty question without leading or trailing whitespace.`
    );
    expectValidationError(
      () => assertChatQaQuestion("怎么入群？ ", SOURCE),
      `${SOURCE}: $.q must be a non-empty question without leading or trailing whitespace.`
    );
    expectValidationError(
      () => assertChatQaQuestion("a".repeat(CHAT_QA_QUESTION_MAX_CHARS + 1), SOURCE),
      `${SOURCE}: $.q must be a question of at most ${CHAT_QA_QUESTION_MAX_CHARS} characters.`
    );
  });

  test("编码与解码共用同一组上限：写得进去的一定读得回来", () => {
    const encoded: string = encodeChatQaData("点置顶那条链接", SOURCE);

    expect(decodeChatQaData(encoded, SOURCE)).toEqual({ a: "点置顶那条链接" });
    expectValidationError(
      () => encodeChatQaData("", SOURCE),
      `${SOURCE}: $.a must be a non-empty string.`
    );
    expectValidationError(
      () => encodeChatQaData("a".repeat(CHAT_QA_ANSWER_MAX_CHARS + 1), SOURCE),
      `${SOURCE}: $.a must be an answer of at most ${CHAT_QA_ANSWER_MAX_CHARS} characters.`
    );
  });

  test("未知字段、缺字段与类型不符一律拒绝", () => {
    expectValidationError(
      () => decodeChatQaData(JSON.stringify({ a: "x", extra: 1 }), SOURCE),
      `${SOURCE}: $ must be an object with exactly the answer field.`
    );
    expectValidationError(
      () => decodeChatQaData(JSON.stringify({}), SOURCE),
      `${SOURCE}: $ must be an object with exactly the answer field.`
    );
    expectValidationError(
      () => decodeChatQaData(JSON.stringify({ a: 1 }), SOURCE),
      `${SOURCE}: $.a must be a non-empty string.`
    );
    expectValidationError(
      () => decodeChatQaData("not json", SOURCE),
      `${SOURCE}: $ must be valid JSON.`
    );
  });

  test("整表解码按群归并", () => {
    const decoded: ReadonlyMap<number, ReadonlyMap<string, string>> = decodeStoredChatQa(
      [row(-1001, "a", "1"), row(-1001, "b", "2"), row(-1002, "c", "3")],
      SOURCE
    );

    expect(decoded.get(-1001)?.size).toBe(2);
    expect(decoded.get(-1001)?.get("b")).toBe("2");
    expect(decoded.get(-1002)?.get("c")).toBe("3");
  });

  test("库里已有的行越界同样拒绝：不依赖主线程准入", () => {
    const rows: StoredChatQaRow[] = [];
    for (let index: number = 0; index <= CHAT_QA_MAX_PER_CHAT; index++) {
      rows.push(row(-1001, `问题${index}`, "答案"));
    }

    expect(() => decodeStoredChatQa(rows, SOURCE))
      .toThrow(`at most ${CHAT_QA_MAX_PER_CHAT} entries per chat`);
  });

  test("非法群 id 与非法问题在整表解码时就被拦下", () => {
    expectValidationError(
      () => decodeStoredChatQa([row(0, "a", "1")], SOURCE),
      `${SOURCE}:chat_qa[0:a].data: $.chatId must be a negative safe integer Telegram group or channel ID.`
    );
    expectValidationError(
      () => decodeStoredChatQa([row(-1001, " a", "1")], SOURCE),
      `${SOURCE}:chat_qa[-1001: a].data: $.q must be a non-empty question without leading or trailing whitespace.`
    );
  });

  test("总受管群数超过 STATE_MANAGED_CHAT_LIMIT 时在整表解码拒绝，允许恰好达到上限且不强拒无 chat_states 的孤儿群", () => {
    const withinLimit: StoredChatQaRow[] = [];
    for (let index: number = 0; index < STATE_MANAGED_CHAT_LIMIT; index++) {
      withinLimit.push(row(-1000 - index, "q", "a"));
    }
    expect(decodeStoredChatQa(withinLimit, SOURCE).size).toBe(STATE_MANAGED_CHAT_LIMIT);

    const exceedingLimit: StoredChatQaRow[] = [
      ...withinLimit,
      row(-1000 - STATE_MANAGED_CHAT_LIMIT, "q", "a"),
    ];
    expect(() => decodeStoredChatQa(exceedingLimit, SOURCE)).toThrow(
      `at most ${STATE_MANAGED_CHAT_LIMIT} chats`
    );
  });
});
