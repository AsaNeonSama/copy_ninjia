import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { AD_SAMPLE_FILE_PATH, AD_SAMPLE_MEMORY_DIR } from "../../../packages/consts/paths";
import { AD_SAMPLE_FILE_MAX_BYTES, PERSISTED_FILE_MODE } from "../../../packages/consts/diskIO/common";
import { FLUSH_MAX_ENTRIES } from "../../../packages/consts/diskIO/appendOnly";
import {
  adSampleArchiveCursor,
  adSampleArchiveSweepDay,
  adSampleBuffer,
  adSampleFileState,
  adSampleTempsSwept,
} from "../../../packages/cache/workers/diskIO/adSample";
import {
  flushAdSampleBuffer,
  handleAdSampleMessage,
  maintainAdSampleFiles,
  sweepExpiredAdSampleArchives,
} from "../../../packages/workers/diskIO/adSampleFile";
import type { AdSampleArchiveEntry } from "../../../packages/workers/diskIO/adSampleFile";
import type { AdSampleDiskMessage } from "../../../packages/types/diskIO";
import { getDateKey } from "../../../packages/libs/time";

function sample(overrides: Partial<AdSampleDiskMessage> = {}): AdSampleDiskMessage {
  return {
    type: "adSample",
    chatId: -1001,
    senderId: 7,
    label: "@spammer",
    detectedAt: "2026/07/28 11:44:01",
    reason: "引流加微信",
    messages: [
      { messageId: 11, type: "text", text: "加我", replyTo: "在吗", quote: undefined },
      { messageId: 12, type: "text", text: "微信 xxx", quote: "别人说过的话", replyTo: undefined },
    ],
    ...overrides,
  };
}

/** 收下一条样本并立即刷出批次，对应统一 flush 的落盘点。 */
async function appendSample(message: AdSampleDiskMessage): Promise<void> {
  await handleAdSampleMessage(message);
  await flushAdSampleBuffer();
}

async function readSamples(): Promise<Record<string, Record<string, unknown>>> {
  return JSON.parse(await Bun.file(AD_SAMPLE_FILE_PATH).text()) as Record<string, Record<string, unknown>>;
}

beforeEach(() => {
  if (adSampleBuffer.timer !== null) clearTimeout(adSampleBuffer.timer);
  adSampleBuffer.timer = null;
  adSampleBuffer.chunks = [];
  adSampleFileState.current = null;
  adSampleTempsSwept.current = false;
  adSampleArchiveSweepDay.current = null;
  adSampleArchiveCursor.current = null;
  rmSync(AD_SAMPLE_MEMORY_DIR, { recursive: true, force: true });
});

describe("广告命中样本旁路", () => {
  test("样本先进批次，由 unref timer 或 flush 落盘，累计 FLUSH_MAX_ENTRIES 条立即追加", async () => {
    await handleAdSampleMessage(sample());
    expect(await Bun.file(AD_SAMPLE_FILE_PATH).exists()).toBeFalse();
    expect(adSampleBuffer.chunks).toHaveLength(1);
    expect(adSampleBuffer.timer?.hasRef()).toBeFalse();

    for (let index: number = 1; index < FLUSH_MAX_ENTRIES; index++) {
      await handleAdSampleMessage(sample({ messages: [{ messageId: 1_000 + index, type: "text", text: "批量", quote: undefined, replyTo: undefined }] }));
    }

    expect(adSampleBuffer.chunks).toHaveLength(0);
    expect(adSampleBuffer.timer).toBeNull();
    expect(Object.keys(await readSamples())).toHaveLength(FLUSH_MAX_ENTRIES);
  });

  test("首条命中自建目录与文件，键是 chatId:首条 messageId", async () => {
    await appendSample(sample());

    const samples = await readSamples();
    expect(Object.keys(samples)).toEqual(["-1001:11"]);
    expect(samples["-1001:11"]).toEqual({
      detectedAt: "2026/07/28 11:44:01",
      chatId: -1001,
      senderId: 7,
      label: "@spammer",
      reason: "引流加微信",
      // 样本按整串记录；引用/回复只出现在样本里，判定不读取。
      messages: [
        { messageId: 11, type: "text", text: "加我", replyTo: "在吗" },
        { messageId: 12, type: "text", text: "微信 xxx", quote: "别人说过的话" },
      ],
    });
    expect((await Bun.file(AD_SAMPLE_FILE_PATH).stat()).mode & 0o777).toBe(PERSISTED_FILE_MODE);
  });

  test("非文本媒体消息落盘仅写 type 与元数据，省略空 text 键", async () => {
    await appendSample(sample({
      messages: [
        { messageId: 2_221, type: "photo", text: undefined, stickerSetName: undefined, quote: undefined, replyTo: undefined },
        { messageId: 2_222, type: "photo", text: "Spammer 扫码", stickerSetName: undefined, quote: undefined, replyTo: undefined },
        { messageId: 2_223, type: "sticker", text: undefined, stickerSetName: "SpamStickerPack", quote: undefined, replyTo: undefined },
        { messageId: 2_224, type: "sticker", text: undefined, stickerSetName: undefined, quote: undefined, replyTo: undefined },
        { messageId: 2_225, type: "custom_emoji", text: undefined, stickerSetName: undefined, quote: undefined, replyTo: undefined },
      ],
    }));

    const samples: Record<string, Record<string, unknown>> = await readSamples();
    const messages: Record<string, unknown>[] = samples["-1001:2221"]?.messages as Record<string, unknown>[];
    expect(messages).toEqual([
      { messageId: 2_221, type: "photo" },
      { messageId: 2_222, type: "photo", text: "Spammer 扫码" },
      { messageId: 2_223, type: "sticker", stickerSetName: "SpamStickerPack" },
      { messageId: 2_224, type: "sticker" },
      { messageId: 2_225, type: "custom_emoji" },
    ]);
    expect("text" in messages[0]!).toBeFalse();
    expect("stickerSetName" in messages[0]!).toBeFalse();
    expect("text" in messages[2]!).toBeFalse();
    expect("text" in messages[3]!).toBeFalse();
    expect("stickerSetName" in messages[3]!).toBeFalse();
    expect("text" in messages[4]!).toBeFalse();
  });

  test("后续命中按位置追加，不整文件重写，旧条目原样保留", async () => {
    await appendSample(sample());
    await appendSample(sample({
      chatId: -1002,
      senderId: 8,
      messages: [{ messageId: 21, type: "text", text: "日入过千", quote: undefined, replyTo: undefined }],
    }));

    const samples = await readSamples();
    expect(Object.keys(samples)).toEqual(["-1001:11", "-1002:21"]);
    expect(samples["-1001:11"]?.reason).toBe("引流加微信");
  });

  test("无 messageId 的入群名称样本使用独立复合键且省略 messageId，不同成员互不覆盖", async () => {
    await appendSample(sample({
      senderId: 71,
      detectedAt: "2026/07/28 11:44:01",
      messages: [{ type: "join_name", text: "高价收U 加V xxx", quote: undefined, replyTo: undefined }],
    }));
    await appendSample(sample({
      senderId: 72,
      detectedAt: "2026/07/28 11:44:01",
      messages: [{ type: "join_name", text: "兼职日结 私聊", quote: undefined, replyTo: undefined }],
    }));

    const samples = await readSamples();
    expect(Object.keys(samples)).toEqual([
      "-1001:join:71:2026/07/28 11:44:01",
      "-1001:join:72:2026/07/28 11:44:01",
    ]);
    const firstMessages = samples["-1001:join:71:2026/07/28 11:44:01"]?.messages as Record<string, unknown>[];
    expect(firstMessages).toEqual([{ type: "join_name", text: "高价收U 加V xxx" }]);
    expect("messageId" in firstMessages[0]!).toBeFalse();
  });

  test("被截断的旧文件按追加机制自愈，不阻塞新样本", async () => {
    mkdirSync(AD_SAMPLE_MEMORY_DIR, { recursive: true });
    await Bun.write(AD_SAMPLE_FILE_PATH, '{\n  "-1001:1": {\n    "reason": "旧的"\n  },\n  "-1001:2": {\n    "rea');

    await appendSample(sample());

    const samples = await readSamples();
    expect(Object.keys(samples)).toEqual(["-1001:1", "-1001:11"]);
  });

  test("涨过上限就整份改名归档，新文件从空写起", async () => {
    await appendSample(sample());
    // 撑到上限：轮转判断在每次追加前跑，不是只在重新打开游标时跑。
    adSampleFileState.current = { size: AD_SAMPLE_FILE_MAX_BYTES, empty: false };
    const archivedBytes: string = await Bun.file(AD_SAMPLE_FILE_PATH).text();

    await appendSample(sample({ messages: [{ messageId: 99, type: "text", text: "换个号继续", quote: undefined, replyTo: undefined }] }));

    expect(Object.keys(await readSamples())).toEqual(["-1001:99"]);
    // 新归档落在 AD_SAMPLE_ARCHIVE_RETENTION_DAYS 的自然日保留窗口内（按配置时区），内容原样保留。
    const archives: string[] = readdirSync(AD_SAMPLE_MEMORY_DIR)
      .filter((name: string): boolean => name !== "sample.json");
    expect(archives).toHaveLength(1);
    expect(await Bun.file(join(AD_SAMPLE_MEMORY_DIR, archives[0]!)).text()).toBe(archivedBytes);
  });

  test("目录扫描缓存最小空缺归档序号，仍保持既有选名规则", async () => {
    mkdirSync(AD_SAMPLE_MEMORY_DIR, { recursive: true });
    const today: string = getDateKey();
    await Bun.write(join(AD_SAMPLE_MEMORY_DIR, `sample.${today}.json`), "{}");
    await Bun.write(join(AD_SAMPLE_MEMORY_DIR, `sample.${today}.3.json`), "{}");
    await Bun.write(AD_SAMPLE_FILE_PATH, "{}");

    await sweepExpiredAdSampleArchives({ today });
    expect(adSampleArchiveCursor.current).toEqual({ day: today, nextIndex: 2 });
    adSampleFileState.current = { size: AD_SAMPLE_FILE_MAX_BYTES, empty: true };
    await appendSample(sample({ messages: [{ messageId: 99, type: "text", text: "gap", quote: undefined, replyTo: undefined }] }));

    expect(await Bun.file(join(AD_SAMPLE_MEMORY_DIR, `sample.${today}.2.json`)).exists()).toBeTrue();
  });

  test("候选归档路径被同名目录占用时跳到下一序号而不误选目录", async () => {
    mkdirSync(AD_SAMPLE_MEMORY_DIR, { recursive: true });
    const today: string = getDateKey();
    const occupiedDir: string = join(AD_SAMPLE_MEMORY_DIR, `sample.${today}.json`);
    mkdirSync(occupiedDir);
    await Bun.write(AD_SAMPLE_FILE_PATH, '{"-1001:1":{"reason":"旧样本"}}');
    adSampleFileState.current = { size: AD_SAMPLE_FILE_MAX_BYTES, empty: false };

    await appendSample(sample({ messages: [{ messageId: 88, type: "text", text: "新样本", quote: undefined, replyTo: undefined }] }));

    expect(existsSync(occupiedDir)).toBeTrue();
    expect(await Bun.file(join(AD_SAMPLE_MEMORY_DIR, `sample.${today}.2.json`)).text())
      .toBe('{"-1001:1":{"reason":"旧样本"}}');
    expect(Object.keys(await readSamples())).toEqual(["-1001:88"]);
  });

  test("归档只按严格文件名保留最近 15 个配置时区的自然日，不误删当前文件、未知项或目录", async () => {
    mkdirSync(AD_SAMPLE_MEMORY_DIR, { recursive: true });
    const removedNames: string[] = [
      "sample.2026-07-13.json",
      "sample.2026-07-13.2.json",
    ];
    const retainedNames: string[] = [
      "sample.json",
      "sample.2026-07-14.json",
      "sample.2026-07-27.3.json",
      "sample.2026-07-28.json",
      "sample.2026-02-31.json",
      "sample.2026-07-01.0.json",
      "sample.2026-07-01.02.json",
      "sample.other.json",
      ".sample.json.1234.abcd.tmp",
    ];
    for (const name of [...removedNames, ...retainedNames]) {
      await Bun.write(join(AD_SAMPLE_MEMORY_DIR, name), "{}");
    }
    const matchingDirectory: string = join(AD_SAMPLE_MEMORY_DIR, "sample.2026-07-01.4.json");
    mkdirSync(matchingDirectory);

    await sweepExpiredAdSampleArchives({ today: "2026-07-28" });

    for (const name of removedNames) {
      expect(await Bun.file(join(AD_SAMPLE_MEMORY_DIR, name)).exists()).toBe(false);
    }
    for (const name of retainedNames) {
      expect(await Bun.file(join(AD_SAMPLE_MEMORY_DIR, name)).exists()).toBe(true);
    }
    expect(existsSync(matchingDirectory)).toBe(true);
  });

  test("归档清扫每天至多一次，单文件删除失败会继续且不阻塞样本追加", async () => {
    const today: string = getDateKey();
    const entries: AdSampleArchiveEntry[] = [
      { name: "sample.2000-01-01.json", isFile: true },
      { name: "sample.2000-01-01.2.json", isFile: true },
    ];
    let listCalls: number = 0;
    const removed: string[] = [];
    const logError = spyOn(console, "error").mockImplementation((): void => {});
    try {
      const listEntries = (): AdSampleArchiveEntry[] => {
        listCalls += 1;
        return entries;
      };
      const removeFile = async (path: string): Promise<void> => {
        if (path.endsWith("sample.2000-01-01.json")) throw new Error("injected unlink failure");
        removed.push(path);
      };

      await sweepExpiredAdSampleArchives({ today, listEntries, removeFile });
      await sweepExpiredAdSampleArchives({ today, listEntries, removeFile });

      expect(listCalls).toBe(1);
      expect(removed).toHaveLength(1);
      expect(removed[0]?.endsWith("sample.2000-01-01.2.json")).toBe(true);
      expect(logError).toHaveBeenCalledTimes(1);
      await appendSample(sample());
      expect(Object.keys(await readSamples())).toEqual(["-1001:11"]);
      expect(listCalls).toBe(1);
    } finally {
      logError.mockRestore();
    }
  });

  test("目录扫描失败也只记录一次，不阻塞同日样本追加", async () => {
    const today: string = getDateKey();
    const logError = spyOn(console, "error").mockImplementation((): void => {});
    try {
      await sweepExpiredAdSampleArchives({
        today,
        listEntries: (): AdSampleArchiveEntry[] => {
          throw new Error("injected readdir failure");
        },
      });
      await appendSample(sample());

      expect(Object.keys(await readSamples())).toEqual(["-1001:11"]);
      expect(logError).toHaveBeenCalledTimes(1);
    } finally {
      logError.mockRestore();
    }
  });

  test("每日维护清掉孤儿临时文件与过期归档，但不创建尚未使用的目录", async () => {
    await maintainAdSampleFiles("2026-07-28");
    expect(existsSync(AD_SAMPLE_MEMORY_DIR)).toBeFalse();

    mkdirSync(AD_SAMPLE_MEMORY_DIR, { recursive: true });
    const orphan: string = join(AD_SAMPLE_MEMORY_DIR, ".sample.json.1234.abcd.tmp");
    const expired: string = join(AD_SAMPLE_MEMORY_DIR, "sample.2000-01-01.json");
    const retained: string = join(AD_SAMPLE_MEMORY_DIR, "sample.2026-07-28.json");
    await Bun.write(orphan, "{ partial");
    await Bun.write(expired, "{}");
    await Bun.write(retained, "{}");
    adSampleTempsSwept.current = false;

    await maintainAdSampleFiles("2026-07-28");

    expect(await Bun.file(orphan).exists()).toBe(false);
    expect(await Bun.file(expired).exists()).toBe(false);
    expect(await Bun.file(retained).exists()).toBe(true);
  });

  test("写盘失败只作废游标、不抛出：旁路绝不能拖住封禁本身", async () => {
    // 显式建父目录 memory/，再把 AD_SAMPLE_MEMORY_DIR 占成普通文件，让 mkdir 失败。
    mkdirSync(dirname(AD_SAMPLE_MEMORY_DIR), { recursive: true });
    rmSync(AD_SAMPLE_MEMORY_DIR, { recursive: true, force: true });
    await Bun.write(AD_SAMPLE_MEMORY_DIR, "not a directory");

    await expect(maintainAdSampleFiles("2026-07-28")).rejects.toThrow("an accessible directory");
    await handleAdSampleMessage(sample());
    await expect(flushAdSampleBuffer()).resolves.toBeUndefined();
    expect(adSampleFileState.current).toBeNull();
    // 失败即弃：这一批不留在缓冲里等重试。
    expect(adSampleBuffer.chunks).toHaveLength(0);
    expect(await Bun.file(AD_SAMPLE_FILE_PATH).exists()).toBe(false);

    rmSync(AD_SAMPLE_MEMORY_DIR, { force: true });
  });
});
