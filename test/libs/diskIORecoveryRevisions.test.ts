import { expect, test } from "bun:test";
import { DiskIORecoveryRevisions } from "../../packages/libs/diskIORecoveryRevisions";
import { LinkedQueue } from "../../packages/libs/linkedQueue";
import type { DiskBusinessMessage } from "../../packages/types/diskIO/messages";

type RevisionedMessage = Extract<DiskBusinessMessage, { revision: number }>;
const messages: readonly RevisionedMessage[] = [
  { type: "identityPolicyWrite", table: "whitelist", id: 7, data: null, revision: 2 },
  { type: "identityPolicyWrite", table: "blocklist", id: 7, data: null, revision: 2 },
  { type: "temporaryAdBypassWrite", id: 7, activity: null, revision: 2 },
  { type: "chatStateWrite", chatId: -7, data: null, revision: 2 },
  { type: "chatQaWrite", chatId: -7, q: "一", data: null, revision: 2 },
  { type: "chatQaWrite", chatId: -7, q: "二", data: null, revision: 2 },
  { type: "adPackBlacklistWrite", kind: "sticker", pack: "PackA", blacklisted: true, revision: 2 },
  { type: "adPackBlacklistWrite", kind: "emoji", pack: "PackA", blacklisted: false, revision: 2 },
  { type: "blocklistRemovalWrite", removalId: 7, data: null, revision: 2 },
  { type: "blocklistRemovalWrite", removalId: 8, data: null, revision: 2 },
];

test("每个 SQLite 领域独立按主键覆盖旧 revision，保留镜像后的新值", (): void => {
  const revisions: DiskIORecoveryRevisions = new DiskIORecoveryRevisions();
  const buffered = new LinkedQueue<DiskBusinessMessage>();
  for (const message of messages) {
    expect(revisions.covers(message)).toBeFalse();
    revisions.record(message, buffered);
    expect(revisions.covers({ ...message, revision: 1 })).toBeTrue();
    expect(revisions.covers(message)).toBeTrue();
    expect(revisions.covers({ ...message, revision: 3 })).toBeFalse();
  }
  expect(revisions.covers({ type: "chatQaWrite", chatId: -7, q: "三", data: null, revision: 1 })).toBeFalse();
  expect(revisions.covers({ type: "adPackBlacklistWrite", kind: "sticker", pack: "PackB", blacklisted: true, revision: 1 })).toBeFalse();
  expect(revisions.covers({ type: "chatStateWrite", chatId: -8, data: null, revision: 1 })).toBeFalse();
  expect(revisions.covers({ type: "blocklistRemovalWrite", removalId: 9, data: null, revision: 1 })).toBeFalse();
});

test("无 revision 的贴纸只覆盖当前 FIFO 的同包快照，不按墙钟猜新旧", (): void => {
  const revisions: DiskIORecoveryRevisions = new DiskIORecoveryRevisions();
  const buffered = new LinkedQueue<DiskBusinessMessage>();
  const old: DiskBusinessMessage = { type: "stickerCatalog", revision: 1, pack: "one", snapshot: "old" };
  const other: DiskBusinessMessage = { type: "stickerCatalog", revision: 1, pack: "two", snapshot: "other" };
  const newer: DiskBusinessMessage = { type: "stickerCatalog", revision: 1, pack: "one", snapshot: "newer" };
  buffered.push(old); buffered.push(other);
  revisions.record({ type: "stickerCatalog", revision: 1, pack: "one", snapshot: "mirror" }, buffered);
  buffered.push(newer);
  expect(revisions.covers(old)).toBeTrue(); expect(revisions.covers(other)).toBeFalse();
  expect(revisions.covers(newer)).toBeFalse();
});

test("入群事实按序号覆盖：镜像重放到的最大序号及之前的 FIFO 事实不再投递", (): void => {
  const revisions: DiskIORecoveryRevisions = new DiskIORecoveryRevisions();
  const buffered = new LinkedQueue<DiskBusinessMessage>();
  const join = (sequence: number): DiskBusinessMessage => ({
    type: "joinLog", sequence, chatId: -7, userId: sequence, joinedAt: sequence, day: "2026-09-27",
  });
  expect(revisions.covers(join(1))).toBeFalse();
  revisions.record(join(1), buffered);
  revisions.record(join(2), buffered);
  expect(revisions.covers(join(1))).toBeTrue();
  expect(revisions.covers(join(2))).toBeTrue();
  expect(revisions.covers(join(3))).toBeFalse();
});

test("待验证镜像按字典序 (generation, revision) 覆盖旧代及同代旧版，同时涵盖删除墓碑", (): void => {
  const revisions: DiskIORecoveryRevisions = new DiskIORecoveryRevisions();
  const buffered = new LinkedQueue<DiskBusinessMessage>();
  const upsert = (generation: number, revision: number, userId: number = 42): DiskBusinessMessage => ({
    type: "verificationUpsert",
    critical: true,
    record: {
      chatId: -1001,
      userId,
      generation,
      revision,
      phase: "pending",
      label: "@user",
      isBot: false,
      trackedMessageTimes: [],
      replyReminderRequested: false,
      reminderSuperseded: false,
      joinedAt: 1_000,
      expiresAt: 61_000,
    },
  });
  const del = (generation: number, revision: number, userId: number = 42): DiskBusinessMessage => ({
    type: "verificationDelete",
    chatId: -1001,
    userId,
    generation,
    revision,
  });

  // 镜像记录 gen 2 rev 1（upsert）：覆盖 gen 1 rev 10（旧代更高 revision）以及 gen 2 rev 1 自身，但不覆盖 gen 2 rev 2 或 gen 3 rev 1。
  expect(revisions.covers(upsert(1, 10))).toBeFalse();
  revisions.record(upsert(2, 1), buffered);
  expect(revisions.covers(upsert(1, 10))).toBeTrue();
  expect(revisions.covers(del(1, 10))).toBeTrue();
  expect(revisions.covers(upsert(2, 1))).toBeTrue();
  expect(revisions.covers(del(2, 1))).toBeTrue();
  expect(revisions.covers(upsert(2, 2))).toBeFalse();
  expect(revisions.covers(del(2, 2))).toBeFalse();
  expect(revisions.covers(upsert(3, 1))).toBeFalse();

  // 镜像记录 gen 2 rev 1 删除墓碑（另一用户）：覆盖滞留 FIFO 中 gen 1 rev 10 的 upsert 与 delete，防止复活。
  revisions.record(del(2, 1, 99), buffered);
  expect(revisions.covers(upsert(1, 10, 99))).toBeTrue();
  expect(revisions.covers(del(1, 10, 99))).toBeTrue();
  expect(revisions.covers(upsert(2, 1, 99))).toBeTrue();
  expect(revisions.covers(upsert(2, 2, 99))).toBeFalse();
  expect(revisions.covers(upsert(3, 1, 99))).toBeFalse();
});
