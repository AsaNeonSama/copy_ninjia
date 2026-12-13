import * as diskIO from "../diskIO";
import type { DiskBusinessMessage, DiskIORecoveryTransport } from "../../types/diskIO/messages";
import type { DomainFlushOutcome } from "../../types/diskIO/replies";

/**
 * 主线程领域 owner 投递一条业务写：平时走 infra/diskIO.ts 的 postDiskIO；Worker
 * 重建期间的恢复镜像必须改走本代恢复 transport，不得回退到 postDiskIO（见
 * types/diskIO/messages.ts 的 DiskIORecoveryTransport）。
 *
 * @param message 待投递的 Disk I/O 业务写消息。
 * @param transport Worker 重建期间的恢复传输通道；常规在线投递时省略。
 * @returns 投递是否被接受。
 */
export function postWithTransport(
  message: DiskBusinessMessage,
  transport?: DiskIORecoveryTransport
): boolean {
  return transport === undefined
    ? diskIO.postDiskIO(message) === true
    : transport.post(message);
}

/**
 * 领域 flush 未成功时附在报错里的领域说明：有回执时列出失败领域，超时或
 * Worker 崩溃没有回执时说明没有逐领域回执。
 *
 * @param outcome 领域 flush 的结算结果（含可选失败领域列表）。
 * @returns 用于拼入错误消息的失败领域说明文本。
 */
export function describeFlushFailure(outcome: DomainFlushOutcome): string {
  return outcome.failedDomains === undefined
    ? "no per-domain reply"
    : `failed domains: ${outcome.failedDomains.join(", ")}`;
}

/**
 * 计算并校验下一个单调递增的安全整数 revision；溢出 `Number.MAX_SAFE_INTEGER` 时抛错拒绝写入。
 *
 * @param currentRevision 当前已发布的最大 revision。
 * @param label 用于构造错误消息的领域名称前缀（如 `"Chat-state"`）。
 * @returns 校验通过的下一个安全整数 revision。
 */
export function nextSafeRevision(currentRevision: number, label: string): number {
  const nextRevision: number = currentRevision + 1;
  if (!Number.isSafeInteger(nextRevision)) {
    throw new Error(`${label} revision space is exhausted.`);
  }
  return nextRevision;
}

/**
 * 将待重放的未确认写入数组按 `revisionOf` 提取的 revision 升序原地排序并返回原数组。
 *
 * @param items 待排序的未确认写入数组。
 * @param revisionOf 从单条记录提取 revision 的投影函数。
 * @returns 按 revision 升序排列的原数组。
 */
export function sortByRevisionAsc<T>(
  items: T[],
  revisionOf: (item: T) => number
): T[] {
  return items.sort((left: T, right: T): number => revisionOf(left) - revisionOf(right));
}
