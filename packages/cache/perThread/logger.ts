/** owner: perThread。日志转发队列、脱敏凭据快照、运行时日志级别阈值与主线程日志转投出口（packages/infra/logger.ts）。 */

import {
  DEFAULT_LOG_LEVEL,
  LOGGER_FORWARD_BATCH_MAX_MESSAGES,
  LOGGER_FORWARD_MAX_PENDING_MESSAGES,
  LOGGER_FORWARD_MAX_SERIALIZED_BYTES,
} from "../../consts/logger";
import { AcknowledgedBatchQueue } from "../../libs/acknowledgedBatchQueue";
import type { LogLevel, LogMessage } from "../../types/diskIO/messages";
import type { LoggerSecretsSnapshot } from "../../types/logger";

/**
 * 业务 Worker 转发给主线程的单批在途日志队列：Worker 内达到或高于当前 `log_level` 阈值的日志写入，收到主线程 __logBatchAccepted 回执后排空，isolate 销毁后随堆释放、重建后从空队列开始。
 * 容量上限为 LOGGER_FORWARD_MAX_PENDING_MESSAGES 条与 LOGGER_FORWARD_MAX_SERIALIZED_BYTES 字节（单批上限 LOGGER_FORWARD_BATCH_MAX_MESSAGES）；满额时丢弃新日志对象并累加到 forwardedLogDropState。
 */
export const forwardedLogQueue: AcknowledgedBatchQueue<LogMessage> =
  new AcknowledgedBatchQueue<LogMessage>({
    maxBatchMessages: LOGGER_FORWARD_BATCH_MAX_MESSAGES,
    maxMessages: LOGGER_FORWARD_MAX_PENDING_MESSAGES,
    maxCost: LOGGER_FORWARD_MAX_SERIALIZED_BYTES,
  });

/** 业务 Worker 日志转发队列满额时的累计丢弃条数与字节数：溢出时累加，腾出空间并成功补发汇总日志后清零，isolate 重建时归零；单例固定字段。 */
export const forwardedLogDropState: {
  current: {
    droppedMessages: number;
    droppedSerializedBytes: number;
  };
} = {
  current: {
    droppedMessages: 0,
    droppedSerializedBytes: 0,
  },
};

/**
 * 当前线程的日志凭据脱敏快照单例（`infra/logger/serialization.ts` 的 `currentSecrets`）：
 * - 首次写日志或本线程任一配置 holder 引用变化时重新构造并覆盖，保留当前凭据与最近退役凭据；
 * - 数组上限为 `LOGGER_MAX_REDACTED_SECRETS`，超限淘汰最早退役的旧凭据；进程或 Worker 重建后从 `null` 重新按当前配置构造。
 */
export const loggerSecretsMemo: {
  current: LoggerSecretsSnapshot | null;
} = { current: null };

/** 主线程已启用级别日志（`>= log_level`）转投 Disk I/O 的回调单例：initDiskIO 注入 relayLogMessage，terminateDiskIO 在仍指向 relayLogMessage 时清回 null，Worker 线程保持为 null；容量上限 1（单槽位引用），进程重启后从 null 重新安装。 */
export const logRelaySink: { current: ((message: LogMessage, argsBytes?: number) => boolean) | null } = { current: null };

/**
 * 当前线程生效的最低输出与持久化日志级别阈值单例（默认 `DEFAULT_LOG_LEVEL`）：
 * 主线程在加载 bot 配置后、各业务 Worker 在收到初始化或配置重放消息后通过 `adoptLogLevel` 填充；
 * 进程或 Worker isolate 销毁时随线程堆清空，重建时恢复默认值并在重放启动快照后重新设置；
 * 容量上限 1（单槽位标量引用），不淘汰。
 */
export const logLevelState: { current: LogLevel } = { current: DEFAULT_LOG_LEVEL };
