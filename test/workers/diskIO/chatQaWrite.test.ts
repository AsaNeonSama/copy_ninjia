import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { CHAT_QA_MAX_PER_CHAT } from "../../../packages/consts/qa";
import { encodeChatQaData } from "../../../packages/database/codec/chatQa";
import { encodeChatStateData } from "../../../packages/database/codec/chatState";
import { readStoredChatQa } from "../../../packages/database/interact/chatQa";
import { InputValidationError } from "../../../packages/libs/inputValidation";
import { clearStorageBusinessTables } from
  "../../../scripts/fixtures/storageDatabase";
import { CHAT_QA_WRITE_BATCH_MAX_ENTRIES } from "../../../packages/consts/identityStorage";
import {
  knownQaByChat,
  pendingChatQaEntryCount,
  pendingChatQaWrites,
  pendingChatStateWrites,
  rejectedStorageDomains,
  resetStorageDatabaseCache,
  storagePendingBudgets,
} from "../../../packages/cache/workers/diskIO/storageDatabase";
import { STORAGE_PENDING_MAX_ENTRIES } from "../../../packages/consts/diskIO/business";
import { StorageWriteCapacityError } from "../../../packages/libs/storageWriteBudget";
import { hydrateStorageDatabase } from "../../helpers/storageDatabaseHydration";
import { chatStateOf } from "../../helpers/chatState";
import { handleChatQaWrite } from
  "../../../packages/workers/diskIO/storageDatabase/chatQa";
import { handleChatStateWrite } from
  "../../../packages/workers/diskIO/storageDatabase/chatState";
import { flushStorageDatabase } from
  "../../../packages/workers/diskIO/storageDatabase/flush";
import { setStorageFlushHold } from
  "../../../packages/workers/diskIO/storageDatabase/flushHold";
import { requireStorageDatabase } from
  "../../../packages/workers/diskIO/storageDatabase/context";
import type { ChatQaWriteDiskMessage } from "../../../packages/types/diskIO";

const CHAT_ID: number = -1001;
const SOURCE: string = "test";
const noReply: () => void = (): void => {};

function write(q: string, answer: string | null, revision: number): ChatQaWriteDiskMessage {
  return {
    type: "chatQaWrite",
    chatId: CHAT_ID,
    q,
    data: answer === null ? null : encodeChatQaData(answer, SOURCE),
    revision,
  };
}

/** 指定群的一条非空问答写入，供跨群累计批次阈值的用例使用。 */
function writeInChat(chatId: number, q: string, revision: number): ChatQaWriteDiskMessage {
  return { ...write(q, "答案", revision), chatId };
}

beforeEach((): void => {
  resetStorageDatabaseCache();
  hydrateStorageDatabase();
  clearStorageBusinessTables(requireStorageDatabase());
});

describe("Disk I/O Worker 的问答写入闸", () => {
  test("收下最终值并按 (群, 问题) 进缓冲", () => {
    handleChatQaWrite(write("怎么入群？", "点置顶", 1), noReply);

    expect(pendingChatQaWrites.get(CHAT_ID)?.get("怎么入群？")).toMatchObject({ revision: 1 });
  });

  test("迟到的写不得覆盖更新的最终值", () => {
    handleChatQaWrite(write("怎么入群？", "新答案", 5), noReply);
    handleChatQaWrite(write("怎么入群？", "旧答案", 3), noReply);

    expect(pendingChatQaWrites.get(CHAT_ID)?.get("怎么入群？")?.revision).toBe(5);
  });

  test("每群条数上限在进事务缓冲之前就拒绝", () => {
    for (let index: number = 0; index < CHAT_QA_MAX_PER_CHAT; index++) {
      handleChatQaWrite(write(`问题${index}`, "答案", index + 1), noReply);
    }

    expect(() => handleChatQaWrite(write("再来一条", "不行", 99), noReply))
      .toThrow(`at most ${CHAT_QA_MAX_PER_CHAT} entries per chat`);
    expect(pendingChatQaWrites.get(CHAT_ID)?.has("再来一条")).toBeFalse();
  });

  test("删除写不占容量，因此满表时仍可先删再加", () => {
    for (let index: number = 0; index < CHAT_QA_MAX_PER_CHAT; index++) {
      handleChatQaWrite(write(`问题${index}`, "答案", index + 1), noReply);
    }

    handleChatQaWrite(write("问题0", null, 10), noReply);
    handleChatQaWrite(write("新问题", "新答案", 11), noReply);
    expect(pendingChatQaWrites.get(CHAT_ID)?.get("问题0")).toEqual({ data: null, revision: 10 });
    expect(pendingChatQaWrites.get(CHAT_ID)?.get("新问题")).toEqual({
      data: encodeChatQaData("新答案", SOURCE),
      revision: 11,
    });
    expect(flushStorageDatabase(noReply)).toBeTrue();
    const persisted = readStoredChatQa(requireStorageDatabase());
    const questions = persisted.filter((entry): boolean => entry.chatId === CHAT_ID).map((entry): string => entry.q);
    expect(questions).toHaveLength(CHAT_QA_MAX_PER_CHAT);
    expect(questions).not.toContain("问题0");
    expect(questions).toContain("新问题");
  });

  test("storageFlushHold 重放期间延后汇总校验：先到新增再到墓碑可通过，解除时仍超限则丢弃本领域写入、记拒收并回报 fatal", () => {
    for (let index: number = 0; index < CHAT_QA_MAX_PER_CHAT; index++) {
      handleChatQaWrite(write(`问题${index}`, "答案", index + 1), noReply);
    }
    flushStorageDatabase(noReply);

    setStorageFlushHold(true, noReply);
    handleChatQaWrite(write("新问题", "新答案", 100), noReply);
    handleChatQaWrite(write("问题0", null, 101), noReply);
    expect(setStorageFlushHold(false, noReply)).toBeNull();

    setStorageFlushHold(true, noReply);
    handleChatQaWrite(write("超限问题", "超限答案", 102), noReply);
    handleChatStateWrite({
      type: "chatStateWrite",
      chatId: CHAT_ID,
      data: encodeChatStateData(chatStateOf({ isInitEnabled: true })),
      revision: 1,
    }, noReply);
    const error = spyOn(console, "error").mockImplementation((): void => {});
    try {
      expect(setStorageFlushHold(false, noReply)).toEqual({
        type: "recoveryReplayFailed",
        domain: "chatQa",
        error: expect.stringContaining(`at most ${CHAT_QA_MAX_PER_CHAT} entries per chat`),
      });
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
    expect(pendingChatQaWrites.size).toBe(0);
    expect(pendingChatQaEntryCount.current).toBe(0);
    expect(rejectedStorageDomains.has("chatQa")).toBeTrue();
    // 只丢弃复核失败的领域，其余领域的重放写入照常留待提交。
    expect(pendingChatStateWrites.size).toBe(1);
    expect(rejectedStorageDomains.has("chatState")).toBeFalse();
  });

  test("chatStateWrite 拒绝把本群自身写入 deleteMessageTargets，重放解除时对多代发目标丢弃本领域写入、记拒收并回报 fatal", () => {
    expect(() => handleChatStateWrite({
      type: "chatStateWrite",
      chatId: CHAT_ID,
      data: encodeChatStateData(chatStateOf({ isInitEnabled: true, deleteMessageTargets: [CHAT_ID] })),
      revision: 1,
    }, noReply)).toThrow("must be a user or channel ID other than the chat itself");

    setStorageFlushHold(true, noReply);
    handleChatStateWrite({
      type: "chatStateWrite",
      chatId: CHAT_ID,
      data: encodeChatStateData(chatStateOf({ isProxySendEnabled: true })),
      revision: 2,
    }, noReply);
    handleChatStateWrite({
      type: "chatStateWrite",
      chatId: CHAT_ID - 1,
      data: encodeChatStateData(chatStateOf({ isProxySendEnabled: true })),
      revision: 3,
    }, noReply);
    const error = spyOn(console, "error").mockImplementation((): void => {});
    try {
      expect(setStorageFlushHold(false, noReply)).toEqual({
        type: "recoveryReplayFailed",
        domain: "chatState",
        error: expect.stringContaining("at most one active proxy send target"),
      });
    } finally {
      error.mockRestore();
    }
    expect(pendingChatStateWrites.size).toBe(0);
    expect(rejectedStorageDomains.has("chatState")).toBeTrue();
  });

  test("非法问题、非法答案与非法 revision 一律拒绝", () => {
    let badQuestionError: unknown;
    try {
      handleChatQaWrite(write(" 前导空白", "x", 1), noReply);
    } catch (error: unknown) {
      badQuestionError = error;
    }
    expect(badQuestionError).toBeInstanceOf(InputValidationError);
    expect((badQuestionError as InputValidationError).message).toMatch(
      /chat_qa\[-1001\]\.data: \$\.q must be a non-empty question without leading or trailing whitespace\./
    );
    expect((badQuestionError as InputValidationError).message).not.toContain("前导空白");

    let badAnswerError: unknown;
    try {
      handleChatQaWrite(
        { type: "chatQaWrite", chatId: CHAT_ID, q: "a", data: "not json", revision: 1 },
        noReply
      );
    } catch (error: unknown) {
      badAnswerError = error;
    }
    expect(badAnswerError).toBeInstanceOf(InputValidationError);
    expect((badAnswerError as InputValidationError).message).toMatch(
      /chat_qa\[-1001\]\.data: \$ must be valid JSON\./
    );

    expect(() => handleChatQaWrite(write("a", "x", 0), noReply)).toThrow("positive safe integer");
    expect(pendingChatQaWrites.size).toBe(0);
    expect(pendingChatQaEntryCount.current).toBe(0);
  });

  test("提交后缓冲清空，且 ACK 里带 (群, 问题, revision)", () => {
    handleChatQaWrite(write("怎么入群？", "点置顶", 1), noReply);
    const acknowledged: unknown[] = [];

    flushStorageDatabase((reply): void => {
      acknowledged.push(...reply.chatQaWrites);
    });

    expect(acknowledged).toEqual([{ chatId: CHAT_ID, q: "怎么入群？", revision: 1 }]);
    expect(pendingChatQaWrites.has(CHAT_ID)).toBeFalse();
  });

  test("跨群累计到 CHAT_QA_WRITE_BATCH_MAX_ENTRIES 条问答变化立即提交全部待写值", () => {
    const acknowledged: unknown[] = [];
    const reply = (persisted: { chatQaWrites: readonly unknown[] }): void => {
      acknowledged.push(...persisted.chatQaWrites);
    };
    for (let index: number = 0; index < CHAT_QA_WRITE_BATCH_MAX_ENTRIES - 1; index++) {
      const chatId: number = CHAT_ID - Math.floor(index / CHAT_QA_MAX_PER_CHAT);
      handleChatQaWrite(writeInChat(chatId, `问题${index}`, index + 1), reply);
    }
    // 同一条问题的更新只覆盖最终值，不另计一条。
    handleChatQaWrite(write("问题0", "新答案", 100), reply);
    expect(pendingChatQaEntryCount.current).toBe(CHAT_QA_WRITE_BATCH_MAX_ENTRIES - 1);
    expect(acknowledged).toHaveLength(0);

    const lastChatId: number = CHAT_ID - Math.floor((CHAT_QA_WRITE_BATCH_MAX_ENTRIES - 1) / CHAT_QA_MAX_PER_CHAT);
    handleChatQaWrite(writeInChat(lastChatId, "最后一条", 200), reply);

    expect(acknowledged).toHaveLength(CHAT_QA_WRITE_BATCH_MAX_ENTRIES);
    expect(pendingChatQaWrites.size).toBe(0);
    expect(pendingChatQaEntryCount.current).toBe(0);
  });

  test("冷群空读或写入因预算/重放复核被拒时，knownQaByChat 不残留空集合键，提交后懒加载并在清空时回收", () => {
    storagePendingBudgets.chatQa.reserve(STORAGE_PENDING_MAX_ENTRIES, 0);
    expect(() => handleChatQaWrite(write("预算超限问题", "答案", 1), noReply))
      .toThrow(StorageWriteCapacityError);
    expect(knownQaByChat.has(CHAT_ID)).toBeFalse();
    storagePendingBudgets.chatQa.reset();

    // 暂挂重放超限回滚后同样不留空集合键。
    setStorageFlushHold(true, noReply);
    for (let index: number = 0; index <= CHAT_QA_MAX_PER_CHAT; index++) {
      handleChatQaWrite(write(`问题${index}`, "答案", index + 1), noReply);
    }
    const errorSpy = spyOn(console, "error").mockImplementation((): void => {});
    try {
      expect(setStorageFlushHold(false, noReply)).toEqual({
        type: "recoveryReplayFailed",
        domain: "chatQa",
        error: expect.stringContaining(`at most ${CHAT_QA_MAX_PER_CHAT} entries per chat`),
      });
    } finally {
      errorSpy.mockRestore();
    }
    expect(knownQaByChat.has(CHAT_ID)).toBeFalse();

    // 正常写入并提交后，下次容量校验懒加载非空集合，全部删除提交后键被回收。
    handleChatQaWrite(write("正式问题", "答案", 100), noReply);
    expect(knownQaByChat.has(CHAT_ID)).toBeFalse();
    expect(flushStorageDatabase(noReply)).toBeTrue();
    handleChatQaWrite(write("第二问题", "答案", 101), noReply);
    expect(knownQaByChat.get(CHAT_ID)).toEqual(new Set(["正式问题"]));
    expect(flushStorageDatabase(noReply)).toBeTrue();
    expect(knownQaByChat.get(CHAT_ID)).toEqual(new Set(["正式问题", "第二问题"]));

    handleChatQaWrite(write("正式问题", null, 102), noReply);
    handleChatQaWrite(write("第二问题", null, 103), noReply);
    expect(flushStorageDatabase(noReply)).toBeTrue();
    expect(knownQaByChat.has(CHAT_ID)).toBeFalse();
  });
});
