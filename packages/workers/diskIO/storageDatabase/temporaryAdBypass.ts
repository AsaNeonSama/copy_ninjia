/**
 * 临时广告免检活跃度（`temporary_ad_bypass_entries`）在共享 SQLite 中的写入、黑名单互斥校验与跨日过期清理（Disk I/O Worker 侧）。
 */
import {
  storageFlushHold,
  storagePendingBudgets,
  pendingTemporaryAdBypassWrites,
} from "../../../cache/workers/diskIO/storageDatabase";
import { storageWriteCost } from "../../../libs/storageWriteBudget";
import { DAY_MS } from "../../../consts/time";
import { assertTelegramIdentityId } from "../../../database/codec/identity";
import { assertTemporaryAdBypassActivity } from
  "../../../database/codec/temporaryAdBypass";
import {
  deleteStaleTemporaryAdBypassActivities,
} from "../../../database/interact/temporaryAdBypass";
import { getDayStartTimestamp, resolveLocalDayRelation } from "../../../libs/time";
import { isTemporaryAdBypassActivityRetained } from
  "../../../states/temporaryAdBypass";
import type {
  TemporaryAdBypassWriteDiskMessage,
} from "../../../types/diskIO/messages";
import type { IdentityPersistenceReply } from "../../../types/diskIO/replies";
import type {
  PendingTemporaryAdBypassWrite,
} from "../../../types/temporaryAdBypass";
import { hasEffectiveBlocklistIdentity } from "./identityPolicy";
import { assertPositiveRevision, requireStorageDatabase, storageSource } from "./context";
import { flushIfStorageFull, flushStorageDatabase } from "./flush";

/**
 * 收下一条临时广告免检累计最终值；同一主键的迟到 revision 不覆盖新值。
 * @param message 临时广告免检累计写入消息
 * @param reply 持久化回执发送回调
 */
export function handleTemporaryAdBypassWrite(
  message: TemporaryAdBypassWriteDiskMessage,
  reply: IdentityPersistenceReply
): void {
  const source: string = storageSource("temporary_ad_bypass_entries", message.id);
  assertTelegramIdentityId(message.id, source);
  assertPositiveRevision(message.revision, source);
  let activity: TemporaryAdBypassWriteDiskMessage["activity"] = message.activity;
  if (activity !== null) {
    assertTemporaryAdBypassActivity(activity, source);
    if (
      !isTemporaryAdBypassActivityRetained(
        activity,
        resolveLocalDayRelation(Date.now(), activity.countedAt, activity.qualifiedAt)
      )
    ) {
      activity = null;
    }
  }
  const current: PendingTemporaryAdBypassWrite | undefined =
    pendingTemporaryAdBypassWrites.get(message.id);
  if (current !== undefined && current.revision >= message.revision) return;
  if (activity !== null) {
    if (hasEffectiveBlocklistIdentity(message.id)) {
      throw new Error(
        `Identity ${message.id} cannot exist in temporary_ad_bypass_entries and blocklist_entries.`
      );
    }
  }
  storagePendingBudgets.temporaryAdBypass.reserve(current === undefined ? 1 : 0, current === undefined ? storageWriteCost(null) : 0);
  pendingTemporaryAdBypassWrites.set(message.id, {
    activity,
    revision: message.revision,
  });
  flushIfStorageFull(reply);
}

/**
 * 提交在途最终值后，清理未在刚结束的配置时区自然日达标的旧累计。
 * @param reply 持久化回执发送回调
 * @param now 当前毫秒时间戳
 */
export function maintainTemporaryAdBypassActivities(
  reply: IdentityPersistenceReply,
  now: number = Date.now()
): void {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new RangeError("Temporary ad bypass cleanup time must be a current safe integer.");
  }
  const currentDayStart: number = getDayStartTimestamp(now);
  if (currentDayStart < DAY_MS) {
    throw new RangeError("Temporary ad bypass cleanup time must include a previous configured local day.");
  }
  if (storageFlushHold.current) return;
  flushStorageDatabase(reply);
  if (pendingTemporaryAdBypassWrites.size > 0) {
    throw new Error("Temporary ad bypass cleanup requires all pending writes to be committed.");
  }
  deleteStaleTemporaryAdBypassActivities(
    requireStorageDatabase(),
    currentDayStart,
    getDayStartTimestamp(currentDayStart - 1)
  );
}
