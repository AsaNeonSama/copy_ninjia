/**
 * Anti-Raid Worker 向主线程发起非 Telegram 反向双工请求的统一边界：
 * 包含入群验证终态尝试配额申请与广告贴纸/自定义表情包黑名单批量核对
 * （主线程先查 768 LRU 缓存，冷缺失再打到 Disk I/O SQLite）。
 */
import { requestMainThread } from "../../libs/workerDuplex";
import type { AdPackBlacklistKind } from "../../types/adPackBlacklist";
import type {
  AntiRaidWorkerRequest,
  VerificationAttemptPermitResult,
} from "../../types/antiRaid/protocol";

/**
 * Worker 通过既有双工桥向主线程申请一轮进程级验证终态执行许可。
 *
 * @param key 待验证键（`chatId:userId`）。
 * @param generation 当前 Worker 验证代际号。
 * @param revision 当前验证记录的修订号。
 * @returns 主线程对本次终态尝试许可的审批结果。
 */
export function requestVerificationAttemptPermit(
  key: string,
  generation: number,
  revision: number
): Promise<VerificationAttemptPermitResult> {
  return requestMainThread<AntiRaidWorkerRequest, VerificationAttemptPermitResult>({
    operation: "verificationAttemptPermit",
    key,
    generation,
    revision,
  });
}

/**
 * Worker 通过既有双工桥向主线程核对指定种类下首批命中的广告黑名单包名。
 *
 * @param kind 目标黑名单种类（`"sticker"` 或 `"emoji"`）。
 * @param packs 去重后的合法候选包名列表。
 * @returns 首个命中的包名 short name；均未命中时返回 `null`。
 */
export function requestMatchAdPackBlacklist(
  kind: AdPackBlacklistKind,
  packs: readonly string[]
): Promise<string | null> {
  if (packs.length === 0) return Promise.resolve(null);
  return requestMainThread<AntiRaidWorkerRequest, string | null>({
    operation: "matchAdPackBlacklist",
    kind,
    packs,
  });
}
