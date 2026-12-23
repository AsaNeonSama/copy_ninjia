import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverVerificationDay } from "./verificationDayRecovery";
import { storedVerificationSnapshot } from "../../../packages/workers/diskIO/verificationCodec";
import {
  handleVerificationDelete,
  handleVerificationUpsert,
  withVerificationBatchFlush,
} from "../../../packages/workers/diskIO/verificationWrites";
import {
  resetVerificationPersistenceCache,
  verificationDeletionVersions,
  verificationWorkerCache,
} from "../../../packages/cache/workers/diskIO/verification";
import type {
  PendingVerificationSnapshot,
  VerificationSnapshotBase,
} from "../../../packages/types/antiRaid/verification";
import type { VerificationPersistedReply } from "../../../packages/types/diskIO/replies";
import { DAY_FILE_JSON_INDENT } from "../../../packages/consts/diskIO/appendOnly";
import { VERIFICATION_RECORD_CAPACITY } from "../../../packages/consts/antiRaid/verification";

const DAY_ONE: string = "2026-07-19";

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

function receiveReply(reply: VerificationPersistedReply): void {
  replies.push(reply);
}

beforeEach(async (): Promise<void> => {
  dir = mkdtempSync(join(tmpdir(), "verification-gen-test-"));
  replies = [];
  resetVerificationPersistenceCache();
  await recoverVerificationDay(DAY_ONE, dir);
});

afterEach((): void => {
  resetVerificationPersistenceCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("pending verification 跨代字典序保护", (): void => {
  test("删除版本缓存达到容量后，仍保留活动记录的版本防线", async (): Promise<void> => {
    const current: PendingVerificationSnapshot = snapshot(1, { generation: 2 });
    await handleVerificationUpsert({
      msg: { type: "verificationUpsert", record: current, critical: true },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    for (let offset: number = 1; offset <= VERIFICATION_RECORD_CAPACITY; offset += 1) {
      verificationDeletionVersions.set(`-1001:${current.userId + offset}`, { generation: 2, revision: 2 });
    }
    await handleVerificationUpsert({
      msg: { type: "verificationUpsert", record: snapshot(8), critical: true },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    await handleVerificationDelete({
      msg: { type: "verificationDelete", chatId: current.chatId, userId: current.userId, generation: 1, revision: 9 },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    expect(verificationWorkerCache.get("-1001:42")).toEqual(current);
    expect(replies).toHaveLength(1);
  });

  test("按字典序 (generation, revision) 拦截旧代高 revision 覆盖、误删与已落盘墓碑复活", async (): Promise<void> => {
    await handleVerificationUpsert({
      msg: { type: "verificationUpsert", record: snapshot(1, { generation: 2, label: "gen2" }), critical: true },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    await handleVerificationUpsert({
      msg: { type: "verificationUpsert", record: snapshot(10, { generation: 1, label: "stale-gen1" }), critical: true },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    await handleVerificationDelete({
      msg: { type: "verificationDelete", chatId: -1001, userId: 42, generation: 1, revision: 11 },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toMatchObject({
      generation: 2,
      revision: 1,
      label: "gen2",
    });

    await handleVerificationDelete({
      msg: { type: "verificationDelete", chatId: -1001, userId: 42, generation: 2, revision: 2 },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    await handleVerificationUpsert({
      msg: { type: "verificationUpsert", record: snapshot(99, { generation: 1, label: "resurrect" }), critical: true },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).has("-1001:42")).toBeFalse();

    // 批内待落盘墓碑同样阻止旧代高 revision upsert 覆盖。
    await withVerificationBatchFlush(receiveReply, async (): Promise<void> => {
      await handleVerificationUpsert({
        msg: { type: "verificationUpsert", record: snapshot(1, { userId: 50, generation: 2 }), critical: true },
        reply: receiveReply,
        dir,
        day: DAY_ONE,
      });
      await handleVerificationDelete({
        msg: { type: "verificationDelete", chatId: -1001, userId: 50, generation: 2, revision: 2 },
        reply: receiveReply,
        dir,
        day: DAY_ONE,
      });
      await handleVerificationUpsert({
        msg: { type: "verificationUpsert", record: snapshot(10, { userId: 50, generation: 1 }), critical: true },
        reply: receiveReply,
        dir,
        day: DAY_ONE,
      });
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).has("-1001:50")).toBeFalse();

    // 同代更高 revision 与更高代 rev 1 照常接纳。
    await handleVerificationUpsert({
      msg: { type: "verificationUpsert", record: snapshot(3, { generation: 2, label: "rejoin" }), critical: true },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toMatchObject({
      generation: 2,
      revision: 3,
      label: "rejoin",
    });
    await handleVerificationUpsert({
      msg: { type: "verificationUpsert", record: snapshot(1, { generation: 3, label: "gen3" }), critical: true },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toMatchObject({
      generation: 3,
      revision: 1,
      label: "gen3",
    });
    expect(replies.some((r: VerificationPersistedReply): boolean => r.key === "-1001:42" && r.generation === 2 && r.revision === 1)).toBeTrue();
    expect(replies.some((r: VerificationPersistedReply): boolean => r.key === "-1001:42" && r.generation === 1)).toBeFalse();
    expect(replies.some((r: VerificationPersistedReply): boolean => r.key === "-1001:50" && r.generation === 1)).toBeFalse();
    expect(replies.some((r: VerificationPersistedReply): boolean => r.key === "-1001:42" && r.generation === 3 && r.revision === 1)).toBeTrue();
  });

  test("进程冷启动恢复旧进程高代次磁盘快照后，新进程 gen 1 写入与删除仍可正常推进", async (): Promise<void> => {
    resetVerificationPersistenceCache();
    await Bun.write(join(dir, `${DAY_ONE}.json`), JSON.stringify({
      "-1001:42": storedVerificationSnapshot(snapshot(3, { generation: 9, label: "prev-proc" })),
    }, null, DAY_FILE_JSON_INDENT));
    await recoverVerificationDay(DAY_ONE, dir);

    await handleVerificationUpsert({
      msg: { type: "verificationUpsert", record: snapshot(4, { generation: 1, label: "new-proc" }), critical: true },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).get("-1001:42")).toMatchObject({
      generation: 1,
      revision: 4,
      label: "new-proc",
    });

    await handleVerificationDelete({
      msg: { type: "verificationDelete", chatId: -1001, userId: 42, generation: 1, revision: 5 },
      reply: receiveReply,
      dir,
      day: DAY_ONE,
    });
    expect((await recoverVerificationDay(DAY_ONE, dir)).has("-1001:42")).toBeFalse();
    expect(replies.some((r: VerificationPersistedReply): boolean => r.key === "-1001:42" && r.generation === 1 && r.revision === 4)).toBeTrue();
    expect(replies.some((r: VerificationPersistedReply): boolean => r.key === "-1001:42" && r.generation === 1 && r.revision === 5)).toBeTrue();
  });
});
