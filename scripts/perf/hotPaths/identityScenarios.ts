/**
 * 身份策略 LRU 的每消息热读场景。
 *
 * 每条群消息会在合并身份缓存上执行权限与黑白名单查询：刷屏门禁路径使用 `canBypassFloodControl`
 * （或复用已查条目的 antiRaid/floodControl.ts 的 canBypassFloodControlFromEntry / createFloodCandidate），
 * 广告候选路径使用 `readEffectiveWhitelistOrBlocked`
 * （antiRaid/adCandidate.ts 的 buildAdCandidate，单次缓存查找合并广告检测豁免与黑名单查询）。
 *
 * 场景覆盖 `libs/lruCache.ts` 的侵入式双向链表命中路径：命中只重连节点指针，
 * 不分配对象，也不对底层 Map 做删除后重插。
 *
 * 缓存整表填满（容量 `IDENTITY_READ_CACHE_MAX_ENTRIES`）：每条 update 的前置预热把
 * 见到的每个身份连同负缓存一起写进来（见 app/updatePreamble.ts）。取键序列固定，
 * 偏斜到反复发言的工作集（`WORKING_SET`），其余散落全表，不依赖时钟。
 */

import { identityPolicyCache } from "../../../packages/cache/main/identityStorage";
import { IDENTITY_READ_CACHE_MAX_ENTRIES } from "../../../packages/consts/identityStorage";
import { DEFAULT_WHITELIST_PERMISSIONS } from "../../../packages/consts/whitelist";
import { SUPER_ADMIN_USER_ID } from "../../../packages/config/bot";
import { canBypassFloodControl } from "../../../packages/antiRaid/memberFacts";
import { readEffectiveWhitelistOrBlocked } from
  "../../../packages/infra/identityPolicy/whitelist";
import { LruCache } from "../../../packages/libs/lruCache";
import { prototypeProbes } from "./jitTiers";
import type { Scenario } from "./types";
import type { WhitelistOrBlocklistStatus } from
  "../../../packages/infra/identityPolicy/whitelist";
import type {
  BlocklistEntryData,
  WhitelistEntryData,
} from "../../../packages/types/identityPolicy";

/** 基准身份的起始 id；远离 fixture 里其它场景使用的号段。 */
const IDENTITY_BASE: number = 7_000_000_000;
/** 活跃群高频发言的工作集身份数；其余槽位填充不在黑白名单内的负缓存条目。 */
const WORKING_SET: number = 500;
/** 固定取键序列的下标掩码：序列长度为 `KEY_SEQUENCE_MASK + 1`（2 的幂，用于按位与取模）。 */
const KEY_SEQUENCE_MASK: number = 65_535;

const BENCHMARK_META: WhitelistEntryData["meta"] = {
  firstName: "fixture",
  lastName: "",
  username: "fixture_user",
};

const WHITELIST_ENTRY: Readonly<WhitelistEntryData> = {
  permissions: DEFAULT_WHITELIST_PERMISSIONS,
  meta: BENCHMARK_META,
};

const BLOCKLIST_ENTRY: Readonly<BlocklistEntryData> = {
  blockedAt: "2026/08/16 12:00:00",
  meta: BENCHMARK_META,
};

/**
 * 换算基准身份的用户 ID：与 `SUPER_ADMIN_USER_ID` 冲突时偏移到号段外，使每次读取均经身份缓存查找。
 *
 * @param index 身份缓存槽位下标
 * @returns 非超级管理员的基准用户 ID
 */
function benchmarkIdentityId(index: number): number {
  const id: number = IDENTITY_BASE + index;
  return id === SUPER_ADMIN_USER_ID ? id + IDENTITY_READ_CACHE_MAX_ENTRIES : id;
}

/**
 * 确定性伪随机取键：偏斜到工作集，其余散落全表。
 *
 * @returns 固定长度的缓存槽位下标序列
 */
function buildKeySequence(): Int32Array {
  const keys: Int32Array = new Int32Array(KEY_SEQUENCE_MASK + 1);
  let state: number = 123_456_789;
  for (let index: number = 0; index < keys.length; index += 1) {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    const roll: number = state / 0x1_0000_0000;
    keys[index] = roll < 0.9
      ? Math.floor((roll / 0.9) * WORKING_SET)
      : Math.floor(((roll - 0.9) / 0.1) * IDENTITY_READ_CACHE_MAX_ENTRIES);
  }
  return keys;
}

/**
 * 构建身份策略 LRU 缓存的每消息热读场景。
 *
 * @returns 身份策略权限热读场景定义
 */
export function createIdentityPermissionReadScenario(): Scenario {
  // Int32Array 装不下 Telegram id，序列里存的是下标，取用时换算成 id。
  const keys: Int32Array = buildKeySequence();
  const ids: Float64Array = new Float64Array(IDENTITY_READ_CACHE_MAX_ENTRIES);
  for (let index: number = 0; index < ids.length; index += 1) {
    ids[index] = benchmarkIdentityId(index);
  }
  return {
    iterations: 3_000_000,
    prepare: (): void => {
      for (let index: number = 0; index < ids.length; index += 1) {
        const id: number = ids[index]!;
        // 绝大多数条目是负缓存（见过、但不在任何名单里）；三项与预热一样整条写入，
        // 临时广告免检的常态热读也进入场景。
        const whitelisted: boolean = index % 50 === 0;
        const blocked: boolean = !whitelisted && index % 97 === 0;
        identityPolicyCache.set(id, {
          whitelist: whitelisted ? WHITELIST_ENTRY : null,
          blocklist: blocked ? BLOCKLIST_ENTRY : null,
          temporaryAdBypass: null,
        });
      }
    },
    run: (iterations: number): number => {
      let checksum: number = 0;
      for (let index: number = 0; index < iterations; index += 1) {
        const id: number = ids[keys[index & KEY_SEQUENCE_MASK]!]!;
        // 与刷屏门禁（canBypassFloodControl / canBypassFloodControlFromEntry + createFloodCandidate）和 buildAdCandidate 的读取口径一致。
        if (canBypassFloodControl(id)) checksum += 1;
        const status: WhitelistOrBlocklistStatus =
          readEffectiveWhitelistOrBlocked(id);
        if (status !== "none") checksum += 1;
      }
      return checksum;
    },
    reset: (): void => {
      identityPolicyCache.clear();
    },
    probes: {
      canBypassFloodControl,
      readEffectiveWhitelistOrBlocked,
      ...prototypeProbes("LruCache", LruCache.prototype, ["get"]),
    },
  };
}
