import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverVerificationDay } from "./verificationDayRecovery";
import { decodeVerificationDay, storedVerificationSnapshot } from "../../../packages/workers/diskIO/verificationCodec";
import {
  adoptVerificationDay,
  compactVerificationDay,
  inspectVerificationDay,
  maintainVerificationDay,
  removeOldVerificationDays,
} from "../../../packages/workers/diskIO/verificationRecovery";
import {
  flushVerificationChanges,
  handleVerificationDelete,
  handleVerificationUpsert,
  maintainVerificationDayForToday,
  withVerificationBatchFlush,
} from "../../../packages/workers/diskIO/verificationWrites";
import {
  resetVerificationPersistenceCache,
  verificationBatchFlush,
  verificationFileState,
  verificationPendingChanges,
  verificationWorkerCache,
} from "../../../packages/cache/workers/diskIO/verification";
import type { PendingVerificationSnapshot, VerificationSnapshot, VerificationSnapshotBase } from "../../../packages/types/antiRaid/verification";
import type { VerificationDeleteDiskMessage, VerificationUpsertDiskMessage } from "../../../packages/types/diskIO/messages";
import type { VerificationPersistedReply } from "../../../packages/types/diskIO/replies";
import {
  VERIFICATION_CORRUPT_DAY_FILE_SUFFIX,
  VERIFICATION_FILE_COMPACT_BYTES,
  VERIFICATION_FILE_VERSION,
  VERIFICATION_PRIOR_DAY_DECODE_MAX_ATTEMPTS,
} from "../../../packages/consts/diskIO/verification";
import { VERIFICATION_RECORD_CAPACITY } from "../../../packages/consts/antiRaid/verification";
import { DAY_FILE_JSON_INDENT } from "../../../packages/consts/diskIO/appendOnly";

const DAY_ONE = "2026-07-19";
const DAY_TWO = "2026-07-20";
const DAY_ZERO = "2026-07-18";

let dir: string;
let replies: VerificationPersistedReply[];

function snapshot(
  revision: number,
  overrides: Partial<VerificationSnapshotBase> = {}
): PendingVerificationSnapshot {
  return {
    chatId: -1001,
    userId: 42,
    generation: 1,
    revision,
    phase: "pending",
    label: "@pending_user",
    isBot: false,
    trackedMessageTimes: [1_000],
    replyReminderRequested: false,
    reminderSuperseded: false,
    joinedAt: 1_000,
    expiresAt: 121_000,
    ...overrides,
  };
}

const receiveReply = (reply: VerificationPersistedReply): void => {
  replies.push(reply);
};

async function upsert(
  msg: VerificationUpsertDiskMessage,
  day: string = DAY_ONE
): Promise<void> {
  await handleVerificationUpsert({ msg, reply: receiveReply, dir, day });
}

async function deleteVerification(
  msg: VerificationDeleteDiskMessage,
  day: string = DAY_ONE
): Promise<void> {
  await handleVerificationDelete({ msg, reply: receiveReply, dir, day });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "verification-day-test-"));
  replies = [];
  resetVerificationPersistenceCache();
  // 生产中所有业务消息都晚于 diskIOWorker 的 load 握手；测试同样先接管当天。
  await recoverVerificationDay(DAY_ONE, dir);
});

afterEach(() => {
  resetVerificationPersistenceCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("pending verification daily append JSON", () => {
  test("kickPending 以 critical 快照落盘并完整恢复动作代际", async () => {
    const { phase: _phase, ...base } = snapshot(1, {
      trackedMessageTimes: [],
      joinedAt: 2_000,
      expiresAt: 2_000,
      reminderSuperseded: true,
    });
    const record: VerificationSnapshot = {
      ...base,
      phase: "kickPending",
      requestedAt: 2_000,
      countedJoinAt: 2_000,
    };

    await upsert({ type: "verificationUpsert", record, critical: true });

    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toEqual(record);
    expect(replies).toContainEqual({
      type: "verificationPersisted",
      key: "-1001:42",
      generation: 1,
      revision: 1,
      deleted: false,
    });
  });

  test("同一批内 N 条关键写只追加并 fsync 一次，回执全部晚于这次 fsync；批外关键写照旧当场落盘", async () => {
    const fsync = spyOn(fs, "fsyncSync");
    const events: string[] = [];
    fsync.mockImplementation((fd: number): void => {
      events.push("fsync");
      fs.fdatasyncSync(fd);
    });
    const batchReply = (reply: VerificationPersistedReply): void => {
      events.push(`ack:${reply.key}:${reply.revision}`);
      receiveReply(reply);
    };
    try {
      // 当天文件为空时首条走原子替换；先写一条让后续都走追加路径（每次追加恰好一次 fsync）。
      await handleVerificationUpsert({
        msg: { type: "verificationUpsert", record: snapshot(1, { userId: 100 }), critical: true },
        reply: batchReply, dir, day: DAY_ONE,
      });
      events.length = 0;
      await withVerificationBatchFlush(batchReply, async (): Promise<void> => {
        for (let userId: number = 1; userId <= 16; userId++) {
          await handleVerificationUpsert({
            msg: { type: "verificationUpsert", record: snapshot(1, { userId }), critical: true },
            reply: batchReply, dir, day: DAY_ONE,
          });
        }
        await handleVerificationDelete({
          msg: { type: "verificationDelete", chatId: -1001, userId: 16, generation: 1, revision: 2 },
          reply: batchReply, dir, day: DAY_ONE,
        });
        // 循环期间只登记，不落盘也不回执。
        expect(events).toEqual([]);
        expect(verificationBatchFlush.target).toEqual({ dir, day: DAY_ONE });
      });
      // 16 条关键写（15 条新建 + 第 16 号的新建与终结合并为一条 tombstone）只 fsync 一次。
      expect(events[0]).toBe("fsync");
      expect(events.slice(1).every((event: string): boolean => event.startsWith("ack:"))).toBeTrue();
      expect(events.slice(1)).toHaveLength(16);
      expect(verificationBatchFlush).toEqual({ active: false, target: null });
      const recovered: ReadonlyMap<string, VerificationSnapshot> = await recoverVerificationDay(DAY_ONE, dir);
      expect(recovered.size).toBe(16);
      expect(recovered.has("-1001:16")).toBeFalse();

      events.length = 0;
      await handleVerificationUpsert({
        msg: { type: "verificationUpsert", record: snapshot(1, { userId: 99 }), critical: true },
        reply: batchReply, dir, day: DAY_ONE,
      });
      expect(events).toEqual(["fsync", "ack:-1001:99:1"]);
    } finally {
      fsync.mockRestore();
    }
  });

  test("批内抛错时仍在离开前统一落盘已登记的关键写", async () => {
    await expect(withVerificationBatchFlush(receiveReply, async (): Promise<void> => {
      await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
      throw new Error("batch aborted");
    })).rejects.toThrow("batch aborted");
    expect(replies.map((reply: VerificationPersistedReply): number => reply.revision)).toEqual([1]);
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toMatchObject({ revision: 1 });
    expect(verificationBatchFlush).toEqual({ active: false, target: null });
  });

  test("新建立即写入，同一 key 高频普通更新只追加窗口内最终快照", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    for (let revision = 2; revision <= 500; revision++) {
      await upsert({
        type: "verificationUpsert",
        record: snapshot(revision, { trackedMessageTimes: [revision] }),
        critical: false,
      });
    }

    expect(verificationPendingChanges.size).toBe(1);
    expect(replies.map((reply) => reply.revision)).toEqual([1]);
    await flushVerificationChanges(receiveReply, dir, DAY_ONE);

    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toMatchObject({
      revision: 500,
      trackedMessageTimes: [500],
    });
    expect(replies.map((reply) => reply.revision)).toEqual([1, 500]);
  });

  test("终结以 durable tombstone 覆盖尚未 flush 的旧 upsert，不会复活", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: false });
    await deleteVerification({
      type: "verificationDelete",
      chatId: -1001,
      userId: 42,
      generation: 1,
      revision: 2,
    });

    expect((await recoverVerificationDay(DAY_ONE, dir)).size).toBe(0);
    expect(JSON.parse(await Bun.file(join(dir, `${DAY_ONE}.json`)).text())).toEqual({ "-1001:42": null });
    expect(replies.at(-1)).toMatchObject({ revision: 2, deleted: true });
  });

  test("验证终结只追加 tombstone，不因单次 delete 全量重写其它 active", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    await upsert({
      type: "verificationUpsert",
      record: snapshot(1, { userId: 43, label: "第二位" }),
      critical: true,
    });
    await upsert({
      type: "verificationUpsert",
      record: snapshot(2, { userId: 43, label: "第二位" }),
      critical: true,
    });

    await deleteVerification({
      type: "verificationDelete",
      chatId: -1001,
      userId: 42,
      generation: 1,
      revision: 2,
    });

    const content: string = await Bun.file(join(dir, `${DAY_ONE}.json`)).text();
    expect(content.match(/"-1001:43":/g)).toHaveLength(2);
    expect(JSON.parse(content)).toEqual({
      "-1001:42": null,
      "-1001:43": { version: VERIFICATION_FILE_VERSION, ...snapshot(2, { userId: 43, label: "第二位" }) },
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).has("-1001:42")).toBeFalse();
  });

  test("批量终结按 delete 数线性追加，不在每次终结后重置历史计数", async () => {
    const total: number = 200;
    for (let userId = 1; userId <= total; userId++) {
      await upsert({
        type: "verificationUpsert",
        record: snapshot(1, { userId, label: `member-${userId}` }),
        critical: true,
      });
    }
    expect(verificationFileState.appendedEntries).toBe(total);

    for (let userId = 1; userId <= total; userId++) {
      await deleteVerification({
        type: "verificationDelete",
        chatId: -1001,
        userId,
        generation: 1,
        revision: 2,
      });
    }

    expect(verificationFileState.appendedEntries).toBe(total * 2);
    expect((await recoverVerificationDay(DAY_ONE, dir)).size).toBe(0);
  });

  test("尾部截断时拒绝恢复，并保持原始字节不变", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    await upsert({ type: "verificationUpsert", record: snapshot(2), critical: true });
    const path: string = join(dir, `${DAY_ONE}.json`);
    const full: string = await Bun.file(path).text();
    const truncated: string = full.slice(0, full.lastIndexOf('"revision": 2') + 18);
    await Bun.write(path, truncated);

    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow("must be valid JSON");
    expect(await Bun.file(path).text()).toBe(truncated);
  });

  test("tombstone 后的尾部截断同样拒绝恢复，不猜测最后完整 revision", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    await upsert({
      type: "verificationUpsert",
      record: snapshot(1, { userId: 43, label: "仍在验证" }),
      critical: true,
    });
    await deleteVerification({
      type: "verificationDelete",
      chatId: -1001,
      userId: 42,
      generation: 1,
      revision: 2,
    });
    await upsert({
      type: "verificationUpsert",
      record: snapshot(1, { userId: 44, label: "写到一半" }),
      critical: true,
    });

    const path: string = join(dir, `${DAY_ONE}.json`);
    const full: string = await Bun.file(path).text();
    const tornEntryStart: number = full.lastIndexOf('"-1001:44"');
    const truncated: string = full.slice(0, tornEntryStart + 50);
    await Bun.write(path, truncated);

    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow("must be valid JSON");
    expect(await Bun.file(path).text()).toBe(truncated);
  });

  test("跨日先复制 active 快照到新日文件，再删除旧日文件", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    await upsert({
      type: "verificationUpsert",
      record: snapshot(1, { userId: 43, label: "第二位" }),
      critical: true,
    }, DAY_TWO);

    expect(await Bun.file(join(dir, `${DAY_ONE}.json`)).exists()).toBeFalse();
    const recovered = await recoverVerificationDay(DAY_TWO, dir);
    expect([...recovered.keys()].sort()).toEqual(["-1001:42", "-1001:43"]);
  });

  test("跨午夜停机后从最新旧日迁移 active，再删除旧日", async () => {
    resetVerificationPersistenceCache();
    await Bun.write(
      join(dir, `${DAY_ONE}.json`),
      JSON.stringify({ "-1001:42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1) } }, null, 2)
    );

    const recovered: Map<string, VerificationSnapshot> =
      await recoverVerificationDay(DAY_TWO, dir);

    expect(recovered.get("-1001:42")).toMatchObject({ revision: 1 });
    expect(await Bun.file(join(dir, `${DAY_ONE}.json`)).exists()).toBeFalse();
    expect(JSON.parse(await Bun.file(join(dir, `${DAY_TWO}.json`)).text()))
      .toEqual({ "-1001:42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1) } });
  });

  test("跨日 inspect 不改盘，adopt 只发布内存，maintenance 才 compact 和清旧日", async () => {
    resetVerificationPersistenceCache();
    const priorPath: string = join(dir, `${DAY_ONE}.json`);
    const currentPath: string = join(dir, `${DAY_TWO}.json`);
    await Bun.write(
      priorPath,
      JSON.stringify({ "-1001:42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1) } }, null, 2)
    );

    const inspection = await inspectVerificationDay(DAY_TWO, dir);
    expect(await Bun.file(priorPath).exists()).toBeTrue();
    expect(await Bun.file(currentPath).exists()).toBeFalse();
    expect(verificationFileState.current).toBeNull();

    adoptVerificationDay(inspection);
    expect(await Bun.file(priorPath).exists()).toBeTrue();
    expect(await Bun.file(currentPath).exists()).toBeFalse();

    await maintainVerificationDay(inspection);
    expect(await Bun.file(priorPath).exists()).toBeFalse();
    expect(await Bun.file(currentPath).exists()).toBeTrue();
  });

  test("只以最新旧日为迁移基线，不从更早残留复活已终结成员", async () => {
    resetVerificationPersistenceCache();
    await Bun.write(
      join(dir, `${DAY_ZERO}.json`),
      JSON.stringify({ "-1001:42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1) } }, null, 2)
    );
    // 最新旧日的 active 快照已不含 user 42，等价于更早记录已经终结。
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({}, null, 2));

    const recovered: Map<string, VerificationSnapshot> =
      await recoverVerificationDay(DAY_TWO, dir);

    expect(recovered.has("-1001:42")).toBeFalse();
    expect(await Bun.file(join(dir, `${DAY_ZERO}.json`)).exists()).toBeFalse();
    expect(await Bun.file(join(dir, `${DAY_ONE}.json`)).exists()).toBeFalse();
    expect(JSON.parse(await Bun.file(join(dir, `${DAY_TWO}.json`)).text()))
      .toEqual({});
  });

  test("时钟回拨：晚于今天的日文件一律保留，绝不未读删除", async () => {
    resetVerificationPersistenceCache();
    // 模拟宿主 RTC 快于真实时间写出的未来日文件；inspectVerificationDirectory
    // 的 latestPriorDay 只收 candidate < day，不会把它当迁移基线并删除。
    const DAY_FUTURE: string = "2026-07-21";
    await Bun.write(
      join(dir, `${DAY_FUTURE}.json`),
      JSON.stringify({ "-1001:44": { version: VERIFICATION_FILE_VERSION, ...snapshot(1, { userId: 44 }) } }, null, 2)
    );
    await Bun.write(
      join(dir, `${DAY_ZERO}.json`),
      JSON.stringify({ "-1001:42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1) } }, null, 2)
    );

    const recovered: Map<string, VerificationSnapshot> =
      await recoverVerificationDay(DAY_ONE, dir);

    // 更早的旧日照常并进来并删除；未来那份原封不动留着。
    expect(recovered.has("-1001:42")).toBeTrue();
    expect(recovered.has("-1001:44")).toBeFalse();
    expect(await Bun.file(join(dir, `${DAY_ZERO}.json`)).exists()).toBeFalse();
    expect(await Bun.file(join(dir, `${DAY_FUTURE}.json`)).exists()).toBeTrue();

    // 时钟走到那天时它自己就是当天文件，照常恢复出来——留着不会常驻。
    resetVerificationPersistenceCache();
    expect((await recoverVerificationDay(DAY_FUTURE, dir)).has("-1001:44")).toBeTrue();
  });

  test("运行期清理按字典序处理形如日期但非公历日期的文件：早于今天的删除，晚于今天的保留并告警", async () => {
    const priorLike: string = join(dir, "2026-02-30.json");
    const futureLike: string = join(dir, "2026-13-40.json");
    await Bun.write(priorLike, "{}");
    await Bun.write(futureLike, "{}");
    const consoleError = spyOn(console, "error").mockImplementation((): void => {});
    try {
      await removeOldVerificationDays(DAY_ONE, dir);
      expect(await Bun.file(priorLike).exists()).toBeFalse();
      expect(await Bun.file(futureLike).exists()).toBeTrue();
      expect(String(consoleError.mock.calls[0]?.[0])).toContain("kept 1 verification day file(s)");
    } finally {
      consoleError.mockRestore();
    }
  });

  test("没有旧日可迁移时同样不删未来日文件", async () => {
    resetVerificationPersistenceCache();
    const DAY_FUTURE: string = "2026-07-21";
    await Bun.write(
      join(dir, `${DAY_FUTURE}.json`),
      JSON.stringify({ "-1001:44": { version: VERIFICATION_FILE_VERSION, ...snapshot(1, { userId: 44 }) } }, null, 2)
    );

    expect((await recoverVerificationDay(DAY_ONE, dir)).size).toBe(0);
    expect(await Bun.file(join(dir, `${DAY_FUTURE}.json`)).exists()).toBeTrue();
  });

  test("跨午夜停机恢复以新日 active 和 tombstone 覆盖旧日", async () => {
    resetVerificationPersistenceCache();
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
      "-1001:42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1) },
      "-1001:43": {
        version: VERIFICATION_FILE_VERSION,
        ...snapshot(1, { userId: 43, label: "旧日成员" }),
      },
    }, null, 2));
    await Bun.write(join(dir, `${DAY_TWO}.json`), JSON.stringify({
      "-1001:42": null,
      "-1001:43": {
        version: VERIFICATION_FILE_VERSION,
        ...snapshot(2, { userId: 43, label: "新日成员" }),
      },
    }, null, 2));

    const recovered: Map<string, VerificationSnapshot> =
      await recoverVerificationDay(DAY_TWO, dir);

    expect(recovered.has("-1001:42")).toBeFalse();
    expect(recovered.get("-1001:43")).toMatchObject({
      revision: 2,
      label: "新日成员",
    });
    expect(await Bun.file(join(dir, `${DAY_ONE}.json`)).exists()).toBeFalse();
  });

  test("active 镜像已满时拒收新成员的 upsert，已有成员照常更新", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    for (let index: number = 1; verificationWorkerCache.size < VERIFICATION_RECORD_CAPACITY; index++) {
      verificationWorkerCache.set(`-1001:${1_000 + index}`, snapshot(1, { userId: 1_000 + index }));
    }

    await expect(upsert({
      type: "verificationUpsert",
      record: snapshot(1, { userId: 77 }),
      critical: true,
    })).rejects.toThrow(`Verification persistence capacity (${VERIFICATION_RECORD_CAPACITY}) exceeded.`);
    expect(verificationWorkerCache.has("-1001:77")).toBeFalse();

    await upsert({ type: "verificationUpsert", record: snapshot(2), critical: true });
    expect(verificationWorkerCache.get("-1001:42")?.revision).toBe(2);
  });

  test("跨日 compact 后旧日文件还没删掉时，新日为镜像已删除的旧日 key 写 tombstone，重启不复活", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    await upsert({
      type: "verificationUpsert",
      record: snapshot(1, { userId: 43, label: "第二位" }),
      critical: true,
    });
    // 删除还在待写缓冲里、尚未追加到旧日文件时跨日 compact，随后旧日删除前进程退出。
    verificationWorkerCache.delete("-1001:42");
    await compactVerificationDay(DAY_TWO, dir);

    expect(await Bun.file(join(dir, `${DAY_ONE}.json`)).exists()).toBeTrue();
    expect(JSON.parse(await Bun.file(join(dir, `${DAY_TWO}.json`)).text())).toEqual({
      "-1001:43": { version: VERIFICATION_FILE_VERSION, ...snapshot(1, { userId: 43, label: "第二位" }) },
      "-1001:42": null,
    });
    const recovered: Map<string, VerificationSnapshot> = await recoverVerificationDay(DAY_TWO, dir);
    expect([...recovered.keys()]).toEqual(["-1001:43"]);
    expect(await Bun.file(join(dir, `${DAY_ONE}.json`)).exists()).toBeFalse();
  });

  test("启动 compact 后旧日文件还没删掉时，新日保留覆盖旧日的 tombstone，再次恢复结果不变", async () => {
    resetVerificationPersistenceCache();
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
      "-1001:42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1) },
    }, null, 2));
    await Bun.write(join(dir, `${DAY_TWO}.json`), JSON.stringify({ "-1001:42": null }, null, 2));
    adoptVerificationDay(await inspectVerificationDay(DAY_TWO, dir));
    await compactVerificationDay(DAY_TWO, dir);

    expect(await Bun.file(join(dir, `${DAY_ONE}.json`)).exists()).toBeTrue();
    expect((await inspectVerificationDay(DAY_TWO, dir)).recovered.size).toBe(0);
  });

  test("待迁移旧日损坏时不改写新旧文件，也不清理旧日", async () => {
    resetVerificationPersistenceCache();
    const oldContent: string = "{\"-1001:42\":";
    const currentContent: string = JSON.stringify({
      "-1001:43": {
        version: VERIFICATION_FILE_VERSION,
        ...snapshot(1, { userId: 43, label: "新日成员" }),
      },
    }, null, 2);
    const oldPath: string = join(dir, `${DAY_ONE}.json`);
    const currentPath: string = join(dir, `${DAY_TWO}.json`);
    await Bun.write(oldPath, oldContent);
    await Bun.write(currentPath, currentContent);

    await expect(recoverVerificationDay(DAY_TWO, dir)).rejects.toThrow(oldPath);
    expect(await Bun.file(oldPath).text()).toBe(oldContent);
    expect(await Bun.file(currentPath).text()).toBe(currentContent);
  });

  test("跨日整理连续解码不了最新旧日时，达到上限那一次把它改名为损坏文件，新日按 active 镜像写入", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    const priorPath: string = join(dir, `${DAY_ONE}.json`);
    const corruptPath: string = `${priorPath}${VERIFICATION_CORRUPT_DAY_FILE_SUFFIX}`;
    const corruptContent: string = "{\"-1001:42\":";
    await Bun.write(priorPath, corruptContent);

    for (let attempt: number = 1; attempt < VERIFICATION_PRIOR_DAY_DECODE_MAX_ATTEMPTS; attempt++) {
      await maintainVerificationDayForToday(receiveReply, DAY_TWO, dir);
      expect(await Bun.file(priorPath).text()).toBe(corruptContent);
      expect(await Bun.file(join(dir, `${DAY_TWO}.json`)).exists()).toBeFalse();
    }
    await maintainVerificationDayForToday(receiveReply, DAY_TWO, dir);

    expect(await Bun.file(priorPath).exists()).toBeFalse();
    expect(await Bun.file(corruptPath).text()).toBe(corruptContent);
    expect(JSON.parse(await Bun.file(join(dir, `${DAY_TWO}.json`)).text()))
      .toEqual({ "-1001:42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1) } });
    // 损坏文件不再以 .json 结尾：重启恢复只读新日文件，不被它挡住，也不删它。
    resetVerificationPersistenceCache();
    const recovered: Map<string, VerificationSnapshot> = await recoverVerificationDay(DAY_TWO, dir);
    expect([...recovered.keys()]).toEqual(["-1001:42"]);
    expect(await Bun.file(corruptPath).exists()).toBeTrue();
  });

  test("最新旧日改名为损坏文件后，tombstone 按剩下的旧日计算", async () => {
    resetVerificationPersistenceCache();
    await Bun.write(join(dir, `${DAY_ZERO}.json`), JSON.stringify({
      "-1001:41": { version: VERIFICATION_FILE_VERSION, ...snapshot(1, { userId: 41, label: "更早成员" }) },
    }, null, 2));
    await Bun.write(join(dir, `${DAY_ONE}.json`), "not json");
    for (let attempt: number = 1; attempt < VERIFICATION_PRIOR_DAY_DECODE_MAX_ATTEMPTS; attempt++) {
      await expect(compactVerificationDay(DAY_TWO, dir)).rejects.toThrow(join(dir, `${DAY_ONE}.json`));
    }
    await compactVerificationDay(DAY_TWO, dir);

    expect(await Bun.file(join(dir, `${DAY_ONE}.json${VERIFICATION_CORRUPT_DAY_FILE_SUFFIX}`)).exists()).toBeTrue();
    expect(JSON.parse(await Bun.file(join(dir, `${DAY_TWO}.json`)).text())).toEqual({ "-1001:41": null });
  });

  test("压缩前后恢复结果一致，并移除重复 key 与 null 历史", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    await upsert({ type: "verificationUpsert", record: snapshot(2), critical: true });
    await upsert({
      type: "verificationUpsert",
      record: snapshot(1, { userId: 43, label: "第二位" }),
      critical: true,
    });
    await deleteVerification({ type: "verificationDelete", chatId: -1001, userId: 43, generation: 1, revision: 2 });
    const before = await recoverVerificationDay(DAY_ONE, dir);

    await compactVerificationDay(DAY_ONE, dir);
    expect(await recoverVerificationDay(DAY_ONE, dir)).toEqual(before);
    expect(Object.keys(JSON.parse(await Bun.file(join(dir, `${DAY_ONE}.json`)).text())))
      .toEqual(["-1001:42"]);
  });

  test("增量历史达到条数阈值时自动收敛为 active 快照", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    verificationFileState.appendedEntries = 9_999;

    await upsert({ type: "verificationUpsert", record: snapshot(2), critical: true });

    expect(verificationFileState.appendedEntries).toBe(0);
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")?.revision).toBe(2);
    expect(Object.keys(JSON.parse(await Bun.file(join(dir, `${DAY_ONE}.json`)).text())))
      .toEqual(["-1001:42"]);
  });

  test("增量历史达到字节阈值时自动收敛，但不把 active 基线反复计入历史", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    verificationFileState.appendedBytes = VERIFICATION_FILE_COMPACT_BYTES - 1;

    await upsert({ type: "verificationUpsert", record: snapshot(2), critical: true });

    expect(verificationFileState.appendedEntries).toBe(0);
    expect(verificationFileState.appendedBytes).toBe(0);
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")?.revision).toBe(2);
  });

  test("启动扫描也会收敛已达到条数阈值的当天历史", async () => {
    const entries: Record<string, null> = {};
    for (let userId = 1; userId <= 10_000; userId++) entries[`-1001:${userId}`] = null;
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify(entries, null, 2));

    expect((await recoverVerificationDay(DAY_ONE, dir)).size).toBe(0);
    expect(verificationFileState.appendedEntries).toBe(0);
    expect(verificationFileState.appendedBytes).toBe(0);
    expect(JSON.parse(await Bun.file(join(dir, `${DAY_ONE}.json`)).text())).toEqual({});
  });

  test("同一文件一条合法、一条损坏时 fail closed，且不改写原文件或清理旧日", async () => {
    await Bun.write(join(dir, "2026-07-18.json"), "{}");
    await Bun.write(join(dir, "notes.txt"), "diagnostic");
    const original: string = JSON.stringify({
      "-1001:99": { version: VERIFICATION_FILE_VERSION, ...snapshot(2, { userId: 99 }) },
      "-1001:42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1), expiresAt: "soon" },
      "-1001:50": null,
    }, null, 2);
    await Bun.write(join(dir, `${DAY_ONE}.json`), original);

    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow(
      "$.<record> must be a current verification record or null tombstone"
    );
    expect(await Bun.file(join(dir, `${DAY_ONE}.json`)).text()).toBe(original);
    expect(await Bun.file(join(dir, "2026-07-18.json")).exists()).toBeTrue();
    expect(await Bun.file(join(dir, "notes.txt")).exists()).toBeTrue();
  });

  test("顶层不是对象时 fail closed，并保持文件字节不变", async () => {
    const path: string = join(dir, `${DAY_ONE}.json`);
    const original: string = "[{\"bad\":\"shape\"}]";
    await Bun.write(path, original);

    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow("must be a JSON object of verification records");
    expect(await Bun.file(path).text()).toBe(original);
  });

  test("恢复 active 记录超过硬顶时 fail closed，且不截断或改写文件", async () => {
    const path: string = join(dir, `${DAY_ONE}.json`);
    const records: Record<string, unknown> = {};
    for (
      let index: number = 1;
      index <= VERIFICATION_RECORD_CAPACITY + 1;
      index++
    ) {
      records[`-1001:${index}`] = {
        version: VERIFICATION_FILE_VERSION,
        ...snapshot(1, { userId: index }),
      };
    }
    const original: string = JSON.stringify(records);
    await Bun.write(path, original);

    await expect(recoverVerificationDay(DAY_ONE, dir))
      .rejects.toThrow(`$ must be a JSON object with at most ${VERIFICATION_RECORD_CAPACITY} active verification records`);
    expect(await Bun.file(path).text()).toBe(original);
  });

  test("正数私聊 ID 不能恢复为群级待验证状态", async () => {
    const path: string = join(dir, `${DAY_ONE}.json`);
    const original: string = JSON.stringify({
      "1001:42": {
        version: VERIFICATION_FILE_VERSION,
        ...snapshot(1, { chatId: 1001 }),
      },
    }, null, 2);
    await Bun.write(path, original);

    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow("$.<record>");
    expect(await Bun.file(path).text()).toBe(original);
  });

  test("非法日期文件名不会在启动扫描中被静默忽略", async () => {
    const path: string = join(dir, "2026-02-30.json");
    await Bun.write(path, "{}");

    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow("$filename must be a canonical calendar date");
    expect(await Bun.file(path).text()).toBe("{}");
  });

  test("旧下划线键不再兼容，必须手动改成冒号格式", async () => {
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
      "-1001_42": { version: VERIFICATION_FILE_VERSION, ...snapshot(1) },
    }, null, 2));

    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow(
      "$.<record> must be a current verification record or null tombstone"
    );
  });

  test("旧版验证记录不在代码中兼容，必须停机后手工迁移", async () => {
    const path: string = join(dir, `${DAY_ONE}.json`);
    const original: string = JSON.stringify({
      "-1001:42": { version: 1, ...snapshot(1), messageIds: [7, 8] },
    }, null, 2);
    await Bun.write(path, original);

    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow(
      "$.<record> must be a current verification record or null tombstone"
    );
    expect(await Bun.file(path).text()).toBe(original);
  });

  test("消息窗口随当天快照恢复，缺失当前必填字段时拒绝启动", async () => {
    await upsert({
      type: "verificationUpsert",
      record: snapshot(1, { trackedMessageTimes: [10_000, 20_000] }),
      critical: true,
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")?.trackedMessageTimes).toEqual([10_000, 20_000]);

    const incompatible: Record<string, unknown> = { version: VERIFICATION_FILE_VERSION, ...snapshot(2) };
    delete incompatible.trackedMessageTimes;
    const path: string = join(dir, `${DAY_ONE}.json`);
    const original: string = JSON.stringify({ "-1001:42": incompatible }, null, 2);
    await Bun.write(path, original);
    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow(
      "$.<record> must be a current verification record or null tombstone"
    );
    expect(await Bun.file(path).text()).toBe(original);
  });

  test("成功播报标记只允许出现在 expelling 终态并可完整恢复", async () => {
    // 终态快照不带 pending 独有事实：空发言窗口、无拉人者，回复提醒字段固定为 false、无锚点、true
    // （见 workers/antiRaid/verificationSnapshot.ts）。
    const { phase: _phase, ...pending } = snapshot(1, { trackedMessageTimes: [], reminderSuperseded: true });
    await upsert({
      type: "verificationUpsert",
      record: {
        ...pending,
        phase: "expelling",
        expelReason: "timeout",
        successNoticeSent: true,
      },
      critical: true,
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")?.successNoticeSent).toBe(true);

    const invalidPending: Record<string, unknown> = {
      ...snapshot(2),
      successNoticeSent: true,
    };
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
      "-1001:42": { version: VERIFICATION_FILE_VERSION, ...invalidPending },
    }));
    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow("$.<record> must be a current verification record");
  });

  test("回复提醒三字段不一致的记录整份拒绝：pending 须同真同假，终态须为快照写出的组合", async () => {
    for (const record of [
      { ...snapshot(1, { replyReminderRequested: true, reminderSuperseded: true }) },
      { ...snapshot(1, { welcomeAnchorMessageId: 77 }) },
      { ...snapshot(1), phase: "checkingInviter", terminalInviterId: 88 },
    ]) {
      await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
        "-1001:42": { version: VERIFICATION_FILE_VERSION, ...record },
      }));
      await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow("$.<record> must be a current verification record");
    }
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
      "-1001:42": {
        version: VERIFICATION_FILE_VERSION,
        ...snapshot(1, { replyReminderRequested: true, reminderSuperseded: true, welcomeAnchorMessageId: 77 }),
      },
    }, null, DAY_FILE_JSON_INDENT));
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")?.welcomeAnchorMessageId).toBe(77);
  });

  test("非 pending 阶段带 pending 独有事实、kickPending 带提醒 id 时整份拒绝，不在恢复时丢弃", async () => {
    const { phase: _phase, ...terminalBase } = snapshot(1, { trackedMessageTimes: [], reminderSuperseded: true });
    const kickPendingBase: Record<string, unknown> = {
      ...terminalBase,
      joinedAt: 2_000,
      expiresAt: 2_000,
      phase: "kickPending",
      requestedAt: 2_000,
    };
    const checkingInviter: Record<string, unknown> = {
      ...terminalBase,
      phase: "checkingInviter",
      terminalInviterId: 88,
    };
    const expelling: Record<string, unknown> = { ...terminalBase, phase: "expelling", expelReason: "flood" };
    for (const record of [
      { ...expelling, trackedMessageTimes: [1_000] },
      { ...expelling, invitedBy: 77 },
      { ...checkingInviter, trackedMessageTimes: [1_000] },
      { ...checkingInviter, invitedBy: 77 },
      { ...kickPendingBase, invitedBy: 77 },
      { ...kickPendingBase, reminderMessageId: 55 },
      { ...kickPendingBase, replyReminderMessageId: 56 },
    ]) {
      await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
        "-1001:42": { version: VERIFICATION_FILE_VERSION, ...record },
      }));
      await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow("$.<record> must be a current verification record");
    }
    // 两段处置终态的提醒 id 来自冻结的处置快照，照常恢复。
    const withReminders: VerificationSnapshot = {
      ...terminalBase,
      phase: "expelling",
      expelReason: "flood",
      reminderMessageId: 55,
      replyReminderMessageId: 56,
    };
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
      "-1001:42": { version: VERIFICATION_FILE_VERSION, ...withReminders },
    }, null, DAY_FILE_JSON_INDENT));
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toEqual(withReminders);
  });

  test("expelling 的三种处置原因都能持久化恢复，其它原因整份拒绝", async () => {
    const { phase: _phase, ...pending } = snapshot(1, { trackedMessageTimes: [], reminderSuperseded: true });
    for (const expelReason of ["timeout", "flood", "wrongAnswer"] as const) {
      const record: VerificationSnapshot = { ...pending, phase: "expelling", expelReason };
      await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
        "-1001:42": { version: VERIFICATION_FILE_VERSION, ...record },
      }, null, DAY_FILE_JSON_INDENT));
      expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toEqual(record);
    }
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
      "-1001:42": { version: VERIFICATION_FILE_VERSION, ...pending, phase: "expelling", expelReason: "wrong" },
    }));
    await expect(recoverVerificationDay(DAY_ONE, dir)).rejects.toThrow("$.<record> must be a current verification record");
  });

  test("checkingInviter 阶段可完整持久化并恢复", async () => {
    const { phase: _phase, ...pending } = snapshot(1, { trackedMessageTimes: [], reminderSuperseded: true });
    const record: VerificationSnapshot = {
      ...pending,
      phase: "checkingInviter",
      terminalInviterId: 88,
    };

    await upsert({
      type: "verificationUpsert",
      record,
      critical: true,
    });

    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toEqual(record);
  });

  test("已落盘且待写缓冲为空时，重放同代同版 critical upsert 立即补回 verificationPersisted", async () => {
    const { phase: _phase, ...pending } = snapshot(1, { trackedMessageTimes: [], reminderSuperseded: true });
    const record: VerificationSnapshot = {
      ...pending,
      phase: "expelling",
      expelReason: "timeout",
    };
    await upsert({ type: "verificationUpsert", record, critical: true });
    expect(replies).toEqual([{
      type: "verificationPersisted",
      key: "-1001:42",
      generation: 1,
      revision: 1,
      deleted: false,
    }]);

    // 模拟 Disk I/O Worker 重建后从磁盘加载同代同版终态快照，此时待写缓冲为空。
    replies = [];
    resetVerificationPersistenceCache();
    const recovered: Map<string, VerificationSnapshot> = await recoverVerificationDay(DAY_ONE, dir);
    const reloaded: VerificationSnapshot | undefined = recovered.get("-1001:42");
    expect(reloaded).toEqual(record);
    verificationWorkerCache.set("-1001:42", reloaded!);
    expect(verificationPendingChanges.size).toBe(0);

    await upsert({ type: "verificationUpsert", record, critical: true });
    expect(replies).toEqual([{
      type: "verificationPersisted",
      key: "-1001:42",
      generation: 1,
      revision: 1,
      deleted: false,
    }]);
  });

  test("待写缓冲命中同版普通变更时，收到 critical: true 重放会立即 flush 并回执", async () => {
    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: false });
    expect(replies).toHaveLength(0);
    expect(verificationPendingChanges.size).toBe(1);

    await upsert({ type: "verificationUpsert", record: snapshot(1), critical: true });
    expect(replies).toEqual([{
      type: "verificationPersisted",
      key: "-1001:42",
      generation: 1,
      revision: 1,
      deleted: false,
    }]);
    expect(verificationPendingChanges.size).toBe(0);
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toMatchObject({ revision: 1 });
  });

  test("decodeVerificationDay 仅遍历自有属性、拦截自有 __proto__ 并忽略原型链可枚举键", () => {
    const active: VerificationSnapshot = snapshot(1);
    const validJson: string = JSON.stringify({
      "-1001:42": storedVerificationSnapshot(active),
      "-1001:43": null,
    });
    const decoded = decodeVerificationDay("fixture.json", validJson);
    expect([...decoded.keys()]).toEqual(["-1001:42", "-1001:43"]);
    expect(decoded.get("-1001:42")).toEqual(active);
    expect(decoded.get("-1001:43")).toBeNull();

    // JSON.parse 会将 "__proto__" 解析为自有可枚举属性，必须被校验并拒绝。
    expect(() => decodeVerificationDay("fixture.json", '{"__proto__":null}'))
      .toThrow("$.<record> must be a current verification record or null tombstone");
    expect(() => decodeVerificationDay("fixture.json", '{"-1001:42":null,"__proto__":null}'))
      .toThrow("$.<record> must be a current verification record or null tombstone");

    // 原型链上的可枚举属性必须被 Object.hasOwn 过滤掉。
    const protoKey: string = "__copyNinjiaTestInheritedVerificationKey__";
    Object.defineProperty(Object.prototype, protoKey, {
      value: "not-a-verification-record",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    try {
      const filtered = decodeVerificationDay("fixture.json", validJson);
      expect([...filtered.keys()]).toEqual(["-1001:42", "-1001:43"]);
      expect(filtered.has(protoKey)).toBeFalse();
    } finally {
      delete (Object.prototype as Record<string, unknown>)[protoKey];
    }
  });

  test("maintainVerificationDay 失败时重置 verificationFileState 并向上抛出错误", async () => {
    const active: VerificationSnapshot = snapshot(1);
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
      "-1001:42": storedVerificationSnapshot(active),
    }, null, DAY_FILE_JSON_INDENT));
    const inspection = await inspectVerificationDay(DAY_ONE, dir);
    adoptVerificationDay(inspection);
    expect(verificationFileState.current).not.toBeNull();
    expect(verificationFileState.appendedEntries).toBeGreaterThan(0);
    expect(verificationFileState.appendedBytes).toBeGreaterThan(0);

    // 将目标目录替换成同名普通文件，令 mkdirSync 稳定抛出 EEXIST 进入失败清理分支。
    const blockedDir: string = join(dir, "blocked-dir-file");
    await Bun.write(blockedDir, "blocker");
    await expect(maintainVerificationDay({ ...inspection, dir: blockedDir }))
      .rejects.toThrow(/EEXIST/);
    expect(await Bun.file(blockedDir).text()).toBe("blocker");
    expect(verificationFileState.current).toBeNull();
    expect(verificationFileState.appendedEntries).toBe(0);
    expect(verificationFileState.appendedBytes).toBe(0);
  });
});
