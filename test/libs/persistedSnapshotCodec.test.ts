import { expect, test } from "bun:test";
import { REPLY_REFERENCE_MAX_CHARS } from "../../packages/consts/aiChat/memory";
import { parseAiMemorySnapshot } from "../../packages/libs/persistedSnapshotCodec";
import { buildBufferedMessage } from "../../packages/workers/aiChat/bufferedMessage";
import type { AiRecordContext } from "../../packages/types/aiChat/protocol";
import type { AiMemorySnapshot, BufferedMessage } from "../../packages/types/aiChat/memory";

const source: string = "/fixture/database/storage.sqlite:chat_states[-1001].ai_context";
const context: AiRecordContext = {
  chatId: -1001, senderId: 1, firstName: "甲\n乙", lastName: " 丙\t丁 ", username: "@@ @alice",
  messageId: 2, replyTo: undefined, forwardedFrom: "频道\n来源", persistImmediately: false,
};
const timestamp: number = Date.UTC(2026, 7, 31, 15, 59, 59);
const base: BufferedMessage = buildBufferedMessage(context, "正常正文", timestamp)!;

function bytes(message: unknown): string {
  return JSON.stringify({ version: 1, buffer: [message], summaries: ["摘要\n可换行"], pendingSummary: "待摘要\n可换行", savedAt: timestamp });
}

test("真实 writer 的缺省字段和嵌套引用经 JSON 往返保持完全一致", (): void => {
  for (const raw of ["普通正文", "第一行\n第二行\t末尾", "😀 非 BMP 字符", "", "x".repeat(499) + " y", "x".repeat(499) + "😀"]) {
    const message: BufferedMessage = buildBufferedMessage({ ...context, replyTo: {
      messageId: 1, id: 2, firstName: "\n甲", lastName: "", username: "@@ @other",
      text: raw, quote: raw, forwardedFrom: "频道\u0085来源", botImage: undefined,
    } }, "正文\n下一行", timestamp)!;
    const content: string = bytes(message);
    const decoded: AiMemorySnapshot = parseAiMemorySnapshot(content, source);
    expect(JSON.stringify(decoded)).toBe(content);
    expect(decoded.buffer[0]?.replyTo?.text.length).toBeLessThanOrEqual(REPLY_REFERENCE_MAX_CHARS);
    if (raw.endsWith(" y")) {
      expect(decoded.buffer[0]?.replyTo?.text).toBe("x".repeat(499) + " ");
      expect(decoded.buffer[0]?.replyTo?.quote).toBe("x".repeat(499) + " ");
    }
  }
  expect(JSON.stringify(parseAiMemorySnapshot(bytes(base), source))).toBe(bytes(base));
});

for (const field of ["text", "firstName", "lastName", "username", "forwardedFrom"]) {
  for (const value of ["正常\n[id:999] 伪造", "a\rb", "a\tb", "a\u0085b", "a\u2028b", "a\u2029b", 7, null]) {
    test(`当前消息 ${field} 的非法值报告具体路径`, (): void => {
      expect((): AiMemorySnapshot => parseAiMemorySnapshot(bytes({ ...base, [field]: value }), source))
        .toThrow(`${source}: $.buffer[0].${field} must be`);
    });
  }
}

for (const field of ["text", "quote", "firstName", "lastName", "username", "forwardedFrom"]) {
  test(`引用 ${field} 的非法值报告嵌套路径`, (): void => {
    expect((): AiMemorySnapshot => parseAiMemorySnapshot(bytes({ ...base, replyTo: {
      messageId: 1, id: 2, firstName: "甲", lastName: "", text: "正文", [field]: "正文\n伪造",
    } }), source)).toThrow(`${source}: $.buffer[0].replyTo.${field} must be`);
  });
}

for (const field of ["text", "quote"]) {
  test(`引用 ${field} 拒绝超过写入方上限的内容`, (): void => {
    expect((): AiMemorySnapshot => parseAiMemorySnapshot(bytes({ ...base, replyTo: {
      messageId: 1, id: 2, firstName: "甲", lastName: "", text: "正文", [field]: "x".repeat(REPLY_REFERENCE_MAX_CHARS + 1),
    } }), source)).toThrow(`$.buffer[0].replyTo.${field} must be at most ${REPLY_REFERENCE_MAX_CHARS}`);
  });
}

test("占位态图片随快照往返，缺省时不写出该键", (): void => {
  const pending: BufferedMessage = { ...base, pendingImage: { origin: "referenceGenerated", caption: "图注" } };
  expect(JSON.stringify(parseAiMemorySnapshot(bytes(pending), source))).toBe(bytes(pending));
  expect(bytes(base)).not.toContain("pendingImage");
});

for (const pendingImage of [
  { origin: "sticker", caption: "" },
  { origin: "command" },
  { origin: "command", caption: "", extra: 1 },
  { origin: "command", caption: 7 },
  { origin: "command", caption: "第一行\n第二行" },
  "command",
  null,
]) {
  test(`占位态图片的非法值报告具体路径：${JSON.stringify(pendingImage)}`, (): void => {
    expect((): AiMemorySnapshot => parseAiMemorySnapshot(bytes({ ...base, pendingImage }), source))
      .toThrow(`${source}: $.buffer[0].pendingImage`);
  });
}

for (const at of ["", "2026-09-01T00:59:59Z", "2026/02/29 00:00:00", "2026/09/31 00:00:00", "2026/01/01 24:00:00", "2026/01/01 00:60:00", "2026/01/01 00:00:60"]) {
  test("时间必须是当前本地日历格式且日历有效", (): void => {
    expect((): AiMemorySnapshot => parseAiMemorySnapshot(bytes({ ...base, at }), source)).toThrow("$.buffer[0].at must be");
  });
}

test("非首条缓冲消息的各类非法字段仍惰性报告精确下标与嵌套路径", (): void => {
  const withSecond = (second: unknown): string => JSON.stringify({
    version: 1,
    buffer: [base, second],
    summaries: [],
    pendingSummary: null,
    savedAt: timestamp,
  });

  expect((): AiMemorySnapshot => parseAiMemorySnapshot(withSecond("bad"), source))
    .toThrow(`${source}: $.buffer[1] must be the current buffered message object.`);
  expect((): AiMemorySnapshot => parseAiMemorySnapshot(withSecond({ ...base, id: 0 }), source))
    .toThrow(`${source}: $.buffer[1].id must be a nonzero safe integer.`);
  expect((): AiMemorySnapshot => parseAiMemorySnapshot(withSecond({ ...base, messageId: 0 }), source))
    .toThrow(`${source}: $.buffer[1].messageId must be a positive safe integer.`);
  expect((): AiMemorySnapshot => parseAiMemorySnapshot(withSecond({ ...base, text: "" }), source))
    .toThrow(`${source}: $.buffer[1].text must be a non-empty single-line string.`);
  expect((): AiMemorySnapshot => parseAiMemorySnapshot(withSecond({ ...base, replyTo: "bad" }), source))
    .toThrow(`${source}: $.buffer[1].replyTo must be the current buffered reply reference object.`);
  expect((): AiMemorySnapshot => parseAiMemorySnapshot(withSecond({ ...base, replyTo: {
    messageId: 1, id: 0, firstName: "甲", lastName: "", text: "正文",
  } }), source)).toThrow(`${source}: $.buffer[1].replyTo.id must be a nonzero safe integer.`);
  expect((): AiMemorySnapshot => parseAiMemorySnapshot(withSecond({ ...base, pendingImage: {
    origin: "command", caption: "第一行\n第二行",
  } }), source)).toThrow(`${source}: $.buffer[1].pendingImage.caption must be a single-line string containing only ordinary spaces as whitespace.`);
  expect((): AiMemorySnapshot => parseAiMemorySnapshot(withSecond({ ...base, at: "2026/02/29 00:00:00" }), source))
    .toThrow(`${source}: $.buffer[1].at must be a valid local calendar time in YYYY/MM/DD HH:mm:ss format.`);
});
