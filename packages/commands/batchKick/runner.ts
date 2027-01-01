/**
 * `/batch_kick` 后台批次执行引擎：分块冷读永久身份策略、单条成员探测与只踢不封处置、
 * 并发拉黑补封与补扫交回、战报发送及延迟命令单飞任务登记。
 */

import { batchKickChats } from "../../cache/main/batchKick";
import { BATCH_KICK_CONCURRENCY } from "../../consts/commands";
import { IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES } from "../../consts/identityStorage";
import { chatAtmosphere } from "../../infra/atmosphere";
import { isUserBlocked } from "../../infra/blocklist/membership";
import { requestBlocklistResweep, sweepBlockedMembers } from "../../infra/blocklist/sweep";
import { isWhitelisted } from "../../infra/identityPolicy/whitelist";
import { readIdentityPolicyVerdicts } from "../../infra/identityStorage";
import { logger } from "../../infra/logger";
import type { BanChatMemberOutcome, KickChatMemberOutcome } from "../../infra/telegram";
import {
  banChatMemberWithOutcome,
  kickChatMemberWithOutcome,
  probeChatMembership,
  sendCommandMessage,
} from "../../infra/telegram";
import { currentUpdateAbortSignal, throwIfUpdateAborted } from "../../infra/updateContext";
import { runBoundedSettledBatch } from "../../libs/boundedSettledBatch";
import type { BoundedBatchExecution, BoundedBatchResult } from "../../libs/boundedSettledBatch";
import { formatDurationCn } from "../../libs/durationToken";
import type { AtmosphereTexts } from "../../types/atmosphere";
import type { BatchKickStats } from "../../types/batchKick";
import type { JoinLogRecord } from "../../types/diskIO/storage";
import type { IdentityPolicyVerdicts } from "../../types/identityStorage";
import type { BatchKickTriggerSource } from "../../types/miniApp/chats";
import { submitDeferredCommand } from "../deferredCommands";
import {
  beginBatchKickExecution,
  endBatchKickExecution,
  isBatchKickTaskLive,
} from "./preflight";

/** 单条入群日志记录的批踢处置参数。 */
interface ProcessJoinRecordParams {
  /** 目标超级群 ID。 */
  chatId: number;
  /** 本批次登记的生命周期序号。 */
  taskSeq: number;
  /** 当前任务的停机取消信号。 */
  updateSignal: AbortSignal | undefined;
  /** 单条入群日志记录。 */
  record: JoinLogRecord;
  /** 本批次共享的可变统计计数器。 */
  stats: BatchKickStats;
  /** 本块开始前直接冷读的永久策略结论；与实时缓存取并集判定是否跳过。 */
  verdicts: IdentityPolicyVerdicts;
}

/**
 * 处理单条日志：先确认仍在群（probeChatMembership），再调用只踢不封接口；
 * 顺序固定，`unbanChatMember` 对已封禁身份有解除封禁语义。
 * @param params 目标群 `chatId`、批次序号 `taskSeq`、取消信号 `updateSignal`、入群记录 `record`、可变统计 `stats` 与本块永久策略结论 `verdicts`。
 */
async function processJoinRecord({
  chatId,
  taskSeq,
  updateSignal,
  record,
  stats,
  verdicts,
}: ProcessJoinRecordParams): Promise<void> {
  // isWhitelisted 已经把超级管理员算进白名单边界（infra/identityPolicy/whitelist.ts）。
  if (verdicts.whitelisted.has(record.userId) || isWhitelisted(record.userId)) {
    stats.protected++;
    return;
  }
  if (verdicts.blocked.has(record.userId) || isUserBlocked(record.userId)) {
    stats.blocked++;
    stats.blockedHandoffs++;
    return;
  }
  const present: boolean | undefined = await probeChatMembership(
    chatId,
    record.userId
  );
  if (updateSignal?.aborted === true || !isBatchKickTaskLive(chatId, taskSeq)) return;
  if (present === false) {
    stats.absent++;
    return;
  }
  if (present === undefined) {
    stats.failed++;
    return;
  }
  // membership 探测与只踢请求之间可能并发执行 `/block`：这里做第二次同步判定，
  // 请求完成后再判一次并补封，先写内存名单的永久封禁最终生效。
  if (isUserBlocked(record.userId)) {
    stats.blocked++;
    stats.blockedHandoffs++;
    return;
  }
  // 群内命令与 Mini App API 两个入口均只放行已确认的超级群（见 handleBatchKickCommand 与 triggerManagedChatBatchKick），isSupergroup 传 true。
  const outcome: KickChatMemberOutcome = await kickChatMemberWithOutcome({
    chatId,
    userId: record.userId,
    isSupergroup: true,
  });
  // 网络失败也可能发生在 Telegram 已执行 unban 之后；只要权威名单已变为 blocked，
  // 不论 outcome 都补封。
  if (isUserBlocked(record.userId)) {
    const restored: BanChatMemberOutcome = await banChatMemberWithOutcome(
      chatId,
      record.userId
    );
    if (restored === "banned") {
      stats.blocked++;
      return;
    }
    requestBlocklistResweep(chatId);
    try {
      await sweepBlockedMembers(chatId);
    } catch (error: unknown) {
      // durable outbox 已经保留重放依据；命令战报仍按失败结算并留下原因。
      logger.error(
        "Failed to dispatch the blocklist repair after /batch_kick:",
        { chatId },
        error
      );
    }
    stats.failed++;
    return;
  }
  if (outcome === "kicked") {
    stats.kicked++;
  } else if (outcome === "absent") {
    stats.absent++;
  } else if (outcome === "forbidden") {
    stats.forbidden++;
  } else {
    stats.failed++;
  }
}

/** 分块并发执行 `/batch_kick` 入群记录处置的参数。 */
interface RunBatchKickParams {
  /** 目标超级群 ID。 */
  chatId: number;
  /** 本批次登记的生命周期序号。 */
  taskSeq: number;
  /** 窗口内读取到的入群日志记录列表。 */
  records: readonly JoinLogRecord[];
}

/**
 * 分块并发消费入群日志记录：每块最多 `IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES` 条，块内并发上限为 `BATCH_KICK_CONCURRENCY`。
 *
 * - **分块策略冷读**：每块开始前经 `readIdentityPolicyVerdicts` 批量读取本块身份的持久化策略结论，
 *   白名单与黑名单判定取「块级冷读结论 ∪ 主线程实时缓存」；冷读失败（返回 `null`）时置 `aborted` 并停止处理剩余记录。
 * - **错误隔离与限流**：单条记录的意外异常记为 `failed`，不截断其余记录；429 退避统一由 Telegram 出站总闸处理。
 * - **取消与失管中断**：每块前后检查停机取消信号与批次生命周期（`isBatchKickTaskLive`）；停机取消时向上抛出中止任务，
 *   群中途脱离接管或跨越 `/init` 周期时置 `unmanaged` 并提前返回。
 *
 * @param params 目标超级群 `chatId`、批次序号 `taskSeq` 与时间窗口内的入群日志记录列表 `records`。
 * @returns 批次处置完成或中断时的统计结果。
 */
async function runBatchKick({
  chatId,
  taskSeq,
  records,
}: RunBatchKickParams): Promise<BatchKickStats> {
  const stats: BatchKickStats = {
    kicked: 0,
    absent: 0,
    protected: 0,
    blocked: 0,
    forbidden: 0,
    failed: 0,
    blockedHandoffs: 0,
    scanned: 0,
    aborted: false,
    unmanaged: false,
  };
  const updateSignal: AbortSignal | undefined = currentUpdateAbortSignal();
  throwIfUpdateAborted(updateSignal);
  if (!isBatchKickTaskLive(chatId, taskSeq)) {
    stats.unmanaged = true;
    return stats;
  }
  for (
    let offset: number = 0;
    offset < records.length;
    offset += IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES
  ) {
    throwIfUpdateAborted(updateSignal);
    if (!isBatchKickTaskLive(chatId, taskSeq)) {
      stats.unmanaged = true;
      return stats;
    }
    const chunk: readonly JoinLogRecord[] = records.slice(
      offset,
      offset + IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES
    );
    const verdicts: IdentityPolicyVerdicts | null = await readIdentityPolicyVerdicts(
      chunk.map((record: JoinLogRecord): number => record.userId)
    );
    if (verdicts === null) {
      stats.aborted = true;
      return stats;
    }
    const results: BoundedBatchResult<JoinLogRecord, void>[] =
      await runBoundedSettledBatch<JoinLogRecord, void>({
        items: chunk,
        maxConcurrent: BATCH_KICK_CONCURRENCY,
        execute: async ({
          item: record,
        }: BoundedBatchExecution<JoinLogRecord>): Promise<void> => {
          if (updateSignal?.aborted === true || !isBatchKickTaskLive(chatId, taskSeq)) return;
          await processJoinRecord({ chatId, taskSeq, updateSignal, record, stats, verdicts });
        },
      });
    throwIfUpdateAborted(updateSignal);
    if (!isBatchKickTaskLive(chatId, taskSeq)) {
      stats.unmanaged = true;
      return stats;
    }
    stats.scanned += chunk.length;
    for (const result of results) {
      if (result.status === "fulfilled") continue;
      stats.failed++;
      logger.error(
        "Unexpected /batch_kick failure:",
        {
          chatId,
          userId: result.item.userId,
          recordIndex: offset + result.index,
        },
        result.reason
      );
    }
  }
  return stats;
}

/** 后台延迟命令执行器中运行 `/batch_kick` 批次处置与战报发送的参数。 */
interface DeliverBatchKickParams {
  /** 目标超级群 ID。 */
  readonly chatId: number;
  /** 本批次登记的生命周期序号。 */
  readonly taskSeq: number;
  /** 触发来源：群内 `/batch_kick` 命令或 Mini App API。 */
  readonly source: BatchKickTriggerSource;
  /** 触发命令的消息 ID；用于挂回复引用。 */
  readonly messageId: number | undefined;
  /** 回溯时间窗口时长（毫秒）。 */
  readonly durationMs: number;
  /** 窗口内读取到的入群日志记录列表。 */
  readonly records: readonly JoinLogRecord[];
  /** 「已受理」回执发完（或发送结束）后兑现；批次在它之后开始，保证战报排在回执之后。 */
  readonly acknowledged: Promise<void>;
  /** 当 `source === "api"` 时在批次执行完成后写入服务端完成状态的回调。 */
  readonly onComplete?: (stats: Readonly<BatchKickStats>) => void;
}

/**
 * 延迟命令执行器里的批次任务：逐条处置、交回黑名单、按 NOTICE_TEXTS.batchKickResult 发战报。
 * 本群途中不再受管或跨 `/init` 生命周期时静默结束，不发战报；停机取消由执行器吞掉。结束时摘除单飞标记与批次序号，
 * 并仅在 `source === "api"` 且批次序号未被删数据类 teardown 作废时触发完成回调同步服务端状态。
 * @param params 目标群 `chatId`、批次序号 `taskSeq`、来源 `source`、触发消息 ID `messageId`、窗口时长 `durationMs`、入群记录 `records`、回执信号 `acknowledged` 及完成回调。
 */
async function deliverBatchKick({
  chatId,
  taskSeq,
  source,
  messageId,
  durationMs,
  records,
  acknowledged,
  onComplete,
}: DeliverBatchKickParams): Promise<void> {
  let completedStats: BatchKickStats | null = null;
  try {
    await acknowledged;
    const stats: BatchKickStats = await runBatchKick({ chatId, taskSeq, records });
    completedStats = stats;
    if (stats.unmanaged || !isBatchKickTaskLive(chatId, taskSeq)) {
      stats.unmanaged = true;
      return;
    }
    if (stats.aborted && stats.scanned === 0) {
      await sendCommandMessage({
        chatId,
        text: chatAtmosphere().IDENTITY_POLICY_UNAVAILABLE_TEXT,
        replyToMessageId: messageId,
      });
      return;
    }
    // processJoinRecord 对命中黑名单的记录直接返回，不探测、不移除；回执渲染成
    // 「黑名单交回封禁」，这里把它们真正交回：整批只派发一次补扫
    // （requestBlocklistResweep + sweepBlockedMembers）。只看 blockedHandoffs，
    // 并发拉黑后补封成功的记录不触发。
    if (stats.blockedHandoffs > 0) {
      requestBlocklistResweep(chatId);
      try {
        await sweepBlockedMembers(chatId);
      } catch (error: unknown) {
        // durable outbox 已经保留重放依据；战报照常发出，原因留在日志里。
        logger.error(
          "Failed to dispatch the blocklist sweep after /batch_kick:",
          { chatId },
          error
        );
      }
    }
    throwIfUpdateAborted();
    if (!isBatchKickTaskLive(chatId, taskSeq)) {
      stats.unmanaged = true;
      return;
    }
    const atmosphere: AtmosphereTexts = chatAtmosphere();
    await sendCommandMessage({
      chatId,
      text:
        atmosphere.NOTICE_TEXTS.batchKickResult({
          duration: formatDurationCn(durationMs),
          recordCount: records.length,
          scanned: stats.scanned,
          kicked: stats.kicked,
          absent: stats.absent,
          protected: stats.protected,
          blocked: stats.blocked,
          forbidden: stats.forbidden,
          failed: stats.failed,
          abortedNotice: stats.aborted ? atmosphere.NOTICE_TEXTS.batchKickAborted : "",
        }),
      replyToMessageId: messageId,
    });
  } finally {
    batchKickChats.delete(chatId);
    const liveExecution: boolean = endBatchKickExecution(chatId, taskSeq);
    if (source === "api" && liveExecution && completedStats !== null) {
      onComplete?.(completedStats);
    }
  }
}

/** 启动后台 `/batch_kick` 延迟任务的参数。 */
export interface StartBatchKickTaskParams {
  /** 目标超级群 ID。 */
  readonly chatId: number;
  /** 触发来源：`"command"`（群内 `/batch_kick` 命令）或 `"api"`（Mini App API）。 */
  readonly source: BatchKickTriggerSource;
  /** 触发命令的消息 ID；Mini App 触发时为 undefined。 */
  readonly messageId?: number;
  /** 回溯时间窗口时长（毫秒）。 */
  readonly durationMs: number;
  /** 窗口内读取到的入群日志记录列表。 */
  readonly records: readonly JoinLogRecord[];
  /** 受理回执完成信号；省略时立即开始处置。 */
  readonly acknowledged?: Promise<void>;
  /** 仅当 `source === "api"` 时生效的执行完成回调。 */
  readonly onComplete?: (stats: Readonly<BatchKickStats>) => void;
}

/**
 * 登记本群 `/batch_kick` 单飞状态与生命周期序号，并将批次任务提交至延迟命令执行器 background 档。
 * @param params 目标群 ID、触发来源、窗口时长、入群记录列表及可选回复消息 ID、回执同步信号与完成回调。
 * @returns 已由延迟命令执行器受理时返回 true；已有同群批次在途或队列满被拒时返回 false。
 */
export function startBatchKickTask({
  chatId,
  source,
  messageId,
  durationMs,
  records,
  acknowledged = Promise.resolve(),
  onComplete,
}: StartBatchKickTaskParams): boolean {
  if (batchKickChats.has(chatId)) return false;
  // 先登记再提交：执行器可能在提交的同步段里就启动任务。
  batchKickChats.add(chatId);
  const taskSeq: number = beginBatchKickExecution(chatId);
  const accepted: boolean = submitDeferredCommand({
    priority: "background",
    task: (): Promise<void> =>
      deliverBatchKick({ chatId, taskSeq, source, messageId, durationMs, records, acknowledged, onComplete }),
    errorLabel: "Unexpected error while processing /batch_kick:",
    onSkipped: (): void => {
      batchKickChats.delete(chatId);
      endBatchKickExecution(chatId, taskSeq);
    },
  });
  if (!accepted) {
    batchKickChats.delete(chatId);
    endBatchKickExecution(chatId, taskSeq);
    return false;
  }
  return true;
}
