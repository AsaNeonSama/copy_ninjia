import type {
  RawTemporaryAdBypassActivity,
  TemporaryAdBypassActivity,
} from "./states/temporaryAdBypass";

/** SQLite 临时广告免检表的一行原始记录；用户与频道共用 Telegram 身份主键，进入状态机前经 codec 校验收窄。 */
export interface StoredTemporaryAdBypassActivity extends RawTemporaryAdBypassActivity {
  readonly id: number;
}

/** 主线程保留到 SQLite 精确 revision ACK 的临时广告免检最终值。 */
export interface UnacknowledgedTemporaryAdBypassWrite {
  readonly activity: Readonly<TemporaryAdBypassActivity> | null;
  readonly revision: number;
}

/** Disk I/O Worker 同一身份在事务提交前合并的临时广告免检最终值。 */
export interface PendingTemporaryAdBypassWrite {
  readonly activity: Readonly<TemporaryAdBypassActivity> | null;
  readonly revision: number;
}
