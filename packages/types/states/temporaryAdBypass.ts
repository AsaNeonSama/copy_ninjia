/**
 * 临时广告免检状态机（packages/states/temporaryAdBypass.ts）的状态契约。
 */

/** 尚未授予临时广告免检时的累计记录；时间列均为 Unix epoch 毫秒。 */
export interface TemporaryAdBypassPendingActivity {
  /** 尚未授予临时广告免检。 */
  readonly adBypass: false;
  /** 尚未进入临时广告免检，固定为 null。 */
  readonly adBypassGrantedAt: null;
  /** 当前连续合格的配置时区自然日数量；未授予时固定为 0。 */
  readonly qualifiedDays: 0;
  readonly sendCount: number;
  readonly countedAt: number;
  /** 当天尚未达标，固定为 null。 */
  readonly qualifiedAt: null;
}

/** 已授予临时广告免检后的累计记录；时间列均为 Unix epoch 毫秒。 */
export interface TemporaryAdBypassGrantedActivity {
  /** 当天或刚结束的合格的配置时区自然日仍授予临时广告免检时为 true。 */
  readonly adBypass: true;
  /** 首次进入临时广告免检的时刻（非空 Unix epoch 毫秒）。 */
  readonly adBypassGrantedAt: number;
  /** 当前连续合格的配置时区自然日数量；墙钟回拨重建计数时间轴时可归零。 */
  readonly qualifiedDays: number;
  readonly sendCount: number;
  readonly countedAt: number;
  /** 当前配置时区自然日已计入连续合格日时的首个达标时刻；当天尚未达标时为 null。 */
  readonly qualifiedAt: number | null;
}

/** 临时广告免检累计记录；通过 `adBypass` 判别联合在编译期消除无授予时刻却已免检等非法内存组合。 */
export type TemporaryAdBypassActivity =
  | TemporaryAdBypassPendingActivity
  | TemporaryAdBypassGrantedActivity;

/** 持久化层读取或待校验的扁平临时广告免检原始行；进入纯状态机前须经 `database/codec/temporaryAdBypass.ts` 严格校验。 */
export interface RawTemporaryAdBypassActivity {
  readonly adBypass: boolean;
  readonly adBypassGrantedAt: number | null;
  readonly qualifiedDays: number;
  readonly sendCount: number;
  readonly countedAt: number;
  readonly qualifiedAt: number | null;
}
