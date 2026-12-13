import { expect, test } from "bun:test";
import { adoptVerificationState } from "../../packages/states/verification/adopt";
import { handleJoin } from "../../packages/states/verification/join";
import { createTokenAllocator } from "../helpers/verificationStateFixtures";
import type { PendingState, VerificationState } from "../../packages/types/states/verification";
import type { VerificationSnapshotBase } from "../../packages/types/antiRaid/verification";

/**
 * 「待验证成员」这组事实在两处各声明一份：`types/states/verification.ts` 的
 * `PendingState`（Anti-Raid Worker 运行态）与 `types/antiRaid/verification.ts` 的
 * `VerificationSnapshotBase`（落盘快照）。两者不共享基类型，字段改动需人工同步；
 * 落盘快照中的 `replyReminderRequested` 与 `reminderSuperseded` 为双射冗余布尔字段，
 * 由 `verificationSnapshot.ts` 据 `welcomeAnchorMessageId !== undefined` 派生，不在运行态保存。
 *
 * 下面用两个 `Record<K, true>` 编译期探针分别覆盖两侧字段：任一侧新增、改名或
 * 删除字段会让对应 Record 缺键或多键，编译失败；运行期按严格键顺序核对两张探针表与
 * `handleJoin`、`adoptVerificationState` 两处运行态构造点的键序均与约定清单一致。
 */

/** 运行态里描述成员事实的字段（去掉判别标签与执行令牌）。 */
type PendingFactKey = Exclude<keyof PendingState, "kind" | "tokenId">;
/** 落盘快照里描述同一组事实的字段（去掉持久化专属的寻址与代际字段）。 */
type SnapshotFactKey = Exclude<
  keyof VerificationSnapshotBase,
  "chatId" | "userId" | "generation" | "revision"
>;

/** 落盘快照中由 `welcomeAnchorMessageId !== undefined` 派生的双射布尔字段。 */
const DERIVED_SNAPSHOT_FACT_KEYS: ReadonlySet<string> = new Set([
  "replyReminderRequested",
  "reminderSuperseded",
]);

/** 落盘快照的成员事实清单（含 2 个派生布尔字段）。 */
const PERSISTED_MEMBER_FACT_KEYS: readonly string[] = [
  "label",
  "isBot",
  "announcementMessageId",
  "trackedMessageTimes",
  "invitedBy",
  "reminderMessageId",
  "replyReminderMessageId",
  "replyReminderRequested",
  "welcomeAnchorMessageId",
  "reminderSuperseded",
  "joinedAt",
  "expiresAt",
];

/** 运行态的成员事实清单；键序与落盘快照去掉派生布尔字段后严格一致。 */
const RUNTIME_MEMBER_FACT_KEYS: readonly string[] = PERSISTED_MEMBER_FACT_KEYS.filter(
  (key: string): boolean => !DERIVED_SNAPSHOT_FACT_KEYS.has(key)
);

test("待验证成员的运行态与落盘快照声明对应字段且键序一致", () => {
  // Record<K, true> 对 K 是全覆盖要求：少一个键报缺失，多一个键报多余属性。
  const runtimeFacts: Record<PendingFactKey, true> = {
    label: true,
    isBot: true,
    announcementMessageId: true,
    trackedMessageTimes: true,
    invitedBy: true,
    reminderMessageId: true,
    replyReminderMessageId: true,
    welcomeAnchorMessageId: true,
    joinedAt: true,
    expiresAt: true,
  };
  const persistedFacts: Record<SnapshotFactKey, true> = {
    label: true,
    isBot: true,
    announcementMessageId: true,
    trackedMessageTimes: true,
    invitedBy: true,
    reminderMessageId: true,
    replyReminderMessageId: true,
    replyReminderRequested: true,
    welcomeAnchorMessageId: true,
    reminderSuperseded: true,
    joinedAt: true,
    expiresAt: true,
  };

  expect(Object.keys(runtimeFacts)).toEqual([...RUNTIME_MEMBER_FACT_KEYS]);
  expect(Object.keys(persistedFacts)).toEqual([...PERSISTED_MEMBER_FACT_KEYS]);
});

test("handleJoin 与 adoptVerificationState 构造的 PendingState 保持一致的固定键顺序", () => {
  const expectedKeys: readonly string[] = ["kind", "tokenId", ...RUNTIME_MEMBER_FACT_KEYS];
  const allocateTokenId = createTokenAllocator();
  const joined: VerificationState | undefined = handleJoin(undefined, {
    type: "join",
    memberId: 42,
    label: "新成员",
    isBot: false,
    identityExempt: false,
    actorSyncExempt: false,
    adminCacheFresh: true,
    lockdownActive: false,
    now: 1_000,
  }, allocateTokenId).next;
  const adopted: VerificationState = adoptVerificationState({
    phase: "pending",
    chatId: -1001,
    userId: 42,
    generation: 1,
    revision: 1,
    label: "新成员",
    isBot: false,
    trackedMessageTimes: [],
    replyReminderRequested: false,
    reminderSuperseded: false,
    joinedAt: 1_000,
    expiresAt: 61_000,
  }, 2_000, allocateTokenId);

  expect(joined?.kind).toBe("pending");
  expect(adopted.kind).toBe("pending");
  expect(joined?.tokenId).toBe(1);
  expect(adopted.tokenId).toBe(2);
  expect(Object.keys(joined!)).toEqual([...expectedKeys]);
  expect(Object.keys(adopted)).toEqual([...expectedKeys]);
});
