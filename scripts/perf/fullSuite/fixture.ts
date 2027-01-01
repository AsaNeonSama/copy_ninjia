/**
 * mock 运行时数据根的 fixture：SQLite 业务表、AI 记忆快照与入群日志。
 *
 * 全部经仓库唯一的当前 schema 夹具入口写出：SQLite 走 `seedStorageDatabase`，
 * `memory/` 下的文件走真实 Disk I/O Worker，不手写落盘格式。
 *
 * 本文件只在子进程里 import，加载生产模块图。
 */

import { chmodSync, mkdirSync } from "node:fs";
import {
  COLD_START_AD_PACK_BLACKLIST_ROWS,
  COLD_START_AI_MEMORY_CHATS,
  COLD_START_AI_MEMORY_MESSAGES,
  COLD_START_AI_MEMORY_SUMMARIES,
  COLD_START_CHAT_QA_ROWS,
  COLD_START_CHAT_STATE_ROWS,
  COLD_START_IDENTITY_ROWS,
  COLD_START_JOIN_LOG_EVENTS,
  COLD_START_REMOVAL_ROWS,
  COLD_START_TEMPORARY_AD_BYPASS_ROWS,
  COLD_START_WED_MEMBER_CHATS,
  COLD_START_WED_MEMBERS_PER_CHAT,
} from "./constants";
import {
  IDENTITY_DATABASE_DIRECTORY_MODE,
  IDENTITY_DATABASE_FILE_MODE,
} from "../../../packages/consts/identityStorage";
import {
  DATABASE_DIR,
  IDENTITY_DATABASE_PATH,
} from "../../../packages/consts/paths";
import { TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD } from
  "../../../packages/consts/temporaryAdBypass";
import { seedStorageDatabase } from "../../fixtures/storageDatabase";
import { bootstrapStorageDatabase } from
  "../../../packages/database/interact/initialization";
import { getTimeZone } from "../../../packages/config/time";
import {
  closeStorageDatabase,
  openStorageDatabase,
} from "../../../packages/database/interact/connection";
import { readStoredAiContexts } from "../../../packages/database/interact/aiContext";
import { encodeChatStateData } from
  "../../../packages/database/codec/chatState";
import { encodeChatQaData } from
  "../../../packages/database/codec/chatQa";
import { encodePendingBlockedRemovalData } from
  "../../../packages/database/codec/identity";
import { CHAT_QA_MAX_PER_CHAT } from "../../../packages/consts/qa";
import { createChatState } from "../../../packages/libs/chatState";
import { formatLocalTime, getDateKey } from "../../../packages/libs/time";
import { BLACK_DATA, WHITE_DATA } from "../identityDatabase/fixtures";
import type { ChatState } from "../../../packages/types/chatState";
import type { PendingBlockedRemoval } from
  "../../../packages/types/blocklist";
import type { JoinLogDiskMessage } from
  "../../../packages/types/diskIO/messages";
import type { SeedStorageDatabaseOptions } from
  "../../fixtures/storageDatabase";
import type {
  StorageDatabase,
  StoredAdPackBlacklistRow,
  StoredChatQaRow,
  StoredChatStateRow,
  StoredIdentityPolicyRow,
  StoredPendingRemovalRow,
} from "../../../packages/types/storageDatabase";
import type { StoredTemporaryAdBypassActivity } from
  "../../../packages/types/temporaryAdBypass";
import type {
  AiMemorySnapshot,
  BufferedMessage,
} from "../../../packages/types/aiChat/memory";

/** 播种子进程写到 stdout 的规模摘要：各表行数与 Worker 写出的事件、快照数；父进程只要求子进程成功退出并输出合法 JSON，不读取其中字段。 */
export interface SeededFixtureCounts {
  readonly permissionList: number;
  readonly blocklistEntries: number;
  readonly chatStates: number;
  readonly chatQaEntries: number;
  readonly pendingRemovals: number;
  readonly adPackBlacklistEntries: number;
  readonly temporaryAdBypassEntries: number;
  readonly aiMemoryChats: number;
  readonly wedMemberChats: number;
  readonly wedMemberEntries: number;
  readonly totpEnabled: boolean;
  readonly joinLogEvents: number;
}

/** 基准群 id 的起点；负安全整数即合法 Telegram 群/频道 id。 */
const BENCHMARK_CHAT_ID_BASE: number = -1_002_000_000_000;

/** 基准成员 id 的起点；取值区间与群 id 分开。 */
const BENCHMARK_USER_ID_BASE: number = 700_000_000;

/** 黑名单 fixture 的主键起点；待踢 outbox 只能冻结这段范围内的身份。 */
const BENCHMARK_BLOCKLIST_ID_BASE: number = COLD_START_IDENTITY_ROWS + 1;

/** 临时广告免检 fixture 的主键起点；与白名单和黑名单主键区间完全不相交。 */
const BENCHMARK_TEMPORARY_AD_BYPASS_ID_BASE: number =
  BENCHMARK_BLOCKLIST_ID_BASE + COLD_START_IDENTITY_ROWS;

/** fixture 时间戳起点；固定值使各轮输入一致。 */
const FIXTURE_EPOCH_MS: number = 1_767_225_600_000;

/**
 * 第 index 个基准群的 id。
 * @param index 群在夹具中的从零起始序号。
 * @returns 负整数形式的基准群 ID。
 */
export function benchmarkChatId(index: number): number {
  return BENCHMARK_CHAT_ID_BASE - index;
}

/**
 * 第 index 个基准成员的 id。
 * @param index 成员在夹具中的从零起始序号。
 * @returns 正整数形式的基准成员 ID。
 */
export function benchmarkUserId(index: number): number {
  return BENCHMARK_USER_ID_BASE + index;
}

/**
 * 构造第 index 个基准群的初始群状态对象。
 * @param index 群在夹具中的从零起始序号。
 * @returns 初始化好功能开关与标题的群状态对象。
 */
function buildChatState(index: number): ChatState {
  const state: ChatState = createChatState();
  state.isInitEnabled = true;
  state.isAntiRaidEnabled = (index & 1) === 0;
  state.isAIChatEnabled = (index % 3) === 0;
  state.isAdDetectEnabled = (index % 4) === 0;
  state.isFloodControlEnabled = true;
  state.title = `Performance fixture chat ${index}`;
  return state;
}

/**
 * 一份撑满生产恢复上限的 AI 记忆快照；正文长度随下标变化。
 * @param chatIndex 群在夹具中的从零起始序号。
 * @returns 序列化后的 AI 记忆快照 JSON 字符串。
 */
export function buildAiMemorySnapshot(chatIndex: number): string {
  const at: string = formatLocalTime(FIXTURE_EPOCH_MS);
  const buffer: BufferedMessage[] = new Array<BufferedMessage>(
    COLD_START_AI_MEMORY_MESSAGES
  );
  for (let index: number = 0; index < COLD_START_AI_MEMORY_MESSAGES; index += 1) {
    buffer[index] = {
      id: benchmarkUserId(index % 64),
      firstName: `Member${index % 64}`,
      lastName: "Fixture",
      username: (index & 1) === 0 ? `member_${index % 64}` : undefined,
      messageId: index + 1,
      text: `性能基准逐字上下文第 ${index} 条，用于把快照撑到生产恢复上限。`.repeat(
        1 + index % 3
      ),
      replyTo: undefined,
      forwardedFrom: undefined,
      at,
      pendingImage: undefined,
    };
  }
  const summaries: string[] = new Array<string>(COLD_START_AI_MEMORY_SUMMARIES);
  for (let index: number = 0; index < COLD_START_AI_MEMORY_SUMMARIES; index += 1) {
    summaries[index] = `第 ${index} 轮压缩摘要（群 ${chatIndex}）。`.repeat(24);
  }
  const snapshot: AiMemorySnapshot = {
    version: 1,
    buffer,
    summaries,
    pendingSummary: null,
    savedAt: FIXTURE_EPOCH_MS,
  };
  return JSON.stringify(snapshot);
}

/**
 * 构造固定行数的身份策略（白名单或黑名单）预置行列表。
 * @param data 预先编码好的身份策略载荷文本。
 * @param firstId 起始身份 ID。
 * @returns 供 `seedStorageDatabase` 写入的身份策略行数组。
 */
function identityRows(
  data: string,
  firstId: number
): readonly StoredIdentityPolicyRow[] {
  const rows: StoredIdentityPolicyRow[] = new Array<StoredIdentityPolicyRow>(
    COLD_START_IDENTITY_ROWS
  );
  for (let index: number = 0; index < COLD_START_IDENTITY_ROWS; index += 1) {
    rows[index] = { id: firstId + index, data };
  }
  return rows;
}

/**
 * 构造冷启动满库规模的群状态预置行列表。
 * @returns 供 `seedStorageDatabase` 写入的群状态行数组。
 */
function chatStateRows(): readonly StoredChatStateRow[] {
  const rows: StoredChatStateRow[] = new Array<StoredChatStateRow>(
    COLD_START_CHAT_STATE_ROWS
  );
  for (let index: number = 0; index < COLD_START_CHAT_STATE_ROWS; index += 1) {
    const chatId: number = benchmarkChatId(index);
    rows[index] = {
      chatId,
      data: encodeChatStateData(buildChatState(index), `chat state ${chatId}`, chatId),
    };
  }
  return rows;
}

/**
 * 构造冷启动满库规模的群问答预置行列表。
 * @returns 供 `seedStorageDatabase` 写入的群问答行数组。
 */
function chatQaRows(): readonly StoredChatQaRow[] {
  const rows: StoredChatQaRow[] = new Array<StoredChatQaRow>(
    COLD_START_CHAT_QA_ROWS
  );
  for (let index: number = 0; index < COLD_START_CHAT_QA_ROWS; index += 1) {
    const chatIndex: number = Math.floor(index / CHAT_QA_MAX_PER_CHAT);
    const questionIndex: number = index % CHAT_QA_MAX_PER_CHAT;
    rows[index] = {
      chatId: benchmarkChatId(chatIndex),
      q: `性能基准问题 ${questionIndex}`,
      data: encodeChatQaData(
        `群 ${chatIndex} 的性能基准答案 ${questionIndex}。`,
        `performance fixture:chat_qa[${chatIndex}:${questionIndex}].data`
      ),
    };
  }
  return rows;
}

/**
 * 构造冷启动满库规模的待踢移除任务预置行列表。
 * @returns 供 `seedStorageDatabase` 写入的待踢移除行数组。
 */
function removalRows(): readonly StoredPendingRemovalRow[] {
  const rows: StoredPendingRemovalRow[] = new Array<StoredPendingRemovalRow>(
    COLD_START_REMOVAL_ROWS
  );
  for (let index: number = 0; index < COLD_START_REMOVAL_ROWS; index += 1) {
    const removalId: number = index + 1;
    const firstBlockedId: number = BENCHMARK_BLOCKLIST_ID_BASE + index;
    const pending: PendingBlockedRemoval = {
      params: {
        chatId: benchmarkChatId(index % COLD_START_CHAT_STATE_ROWS),
        probeMembership: false,
        userIds: [firstBlockedId, firstBlockedId + 1],
        removalId,
      },
      createdAt: FIXTURE_EPOCH_MS + removalId,
      attempts: 0,
      lastFailure: null,
    };
    rows[index] = {
      removalId,
      data: encodePendingBlockedRemovalData(pending),
    };
  }
  return rows;
}

/**
 * 在当前进程的运行时数据根下建库（schema 版本与本进程配置时区的 metadata 由 bootstrapStorageDatabase
 * 写入），再写入给定业务行。
 *
 * 目录与文件权限按 `packages/consts/identityStorage.ts` 的生产口径设置，满足数据根
 * 预检对 `database/` 的权限判据。
 * @param rows 待写入新数据库的各业务表预置行集合。
 */
function createDatabase(rows: SeedStorageDatabaseOptions): void {
  mkdirSync(DATABASE_DIR, {
    recursive: true,
    mode: IDENTITY_DATABASE_DIRECTORY_MODE,
  });
  chmodSync(DATABASE_DIR, IDENTITY_DATABASE_DIRECTORY_MODE);
  bootstrapStorageDatabase(IDENTITY_DATABASE_PATH, getTimeZone());
  const database: StorageDatabase = openStorageDatabase({
    path: IDENTITY_DATABASE_PATH,
  });
  try {
    seedStorageDatabase(database, rows);
  } finally {
    closeStorageDatabase(database);
  }
  chmodSync(IDENTITY_DATABASE_PATH, IDENTITY_DATABASE_FILE_MODE);
}

/**
 * 构造冷启动满库规模的广告包黑名单预置行列表（贴纸包与自定义表情包各半）。
 * @returns 供 `seedStorageDatabase` 写入的广告包黑名单行数组。
 */
export function buildAdPackBlacklistRows(): readonly StoredAdPackBlacklistRow[] {
  const rows: StoredAdPackBlacklistRow[] = new Array<StoredAdPackBlacklistRow>(
    COLD_START_AD_PACK_BLACKLIST_ROWS
  );
  const stickerCount: number = Math.floor(COLD_START_AD_PACK_BLACKLIST_ROWS / 2);
  for (let index: number = 0; index < COLD_START_AD_PACK_BLACKLIST_ROWS; index += 1) {
    const isSticker: boolean = index < stickerCount;
    rows[index] = {
      kind: isSticker ? "sticker" : "emoji",
      pack: isSticker
        ? `BenchmarkStickerPack_${index}`
        : `BenchmarkEmojiPack_${index - stickerCount}`,
    };
  }
  return rows;
}

/**
 * 构造冷启动满库规模的临时广告免检预置行列表；使用当前配置时区当日时间戳以确保通过启动校验并在维护后保留。
 * @param nowMs 当前毫秒时间戳，默认取 `Date.now()`。
 * @returns 供 `seedStorageDatabase` 写入的临时广告免检行数组。
 */
export function buildTemporaryAdBypassRows(
  nowMs: number = Date.now()
): readonly StoredTemporaryAdBypassActivity[] {
  const rows: StoredTemporaryAdBypassActivity[] =
    new Array<StoredTemporaryAdBypassActivity>(COLD_START_TEMPORARY_AD_BYPASS_ROWS);
  const sendCount: number = TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD + 1;
  for (let index: number = 0; index < COLD_START_TEMPORARY_AD_BYPASS_ROWS; index += 1) {
    rows[index] = {
      id: BENCHMARK_TEMPORARY_AD_BYPASS_ID_BASE + index,
      adBypass: true,
      adBypassGrantedAt: nowMs,
      qualifiedDays: 1,
      sendCount,
      countedAt: nowMs,
      qualifiedAt: nowMs,
    };
  }
  return rows;
}

/**
 * 构造单个受管群撑满生产上限的 `/wed` 成员滑窗交替数组 `[id0, enteredAt0, ...]`。
 * @param chatIndex 群在夹具中的从零起始序号。
 * @returns 按进入时间非递减排列的成员滑窗交替数组。
 */
export function buildWedMemberEntries(chatIndex: number): readonly number[] {
  const entries: number[] = new Array<number>(COLD_START_WED_MEMBERS_PER_CHAT * 2);
  const baseTime: number = FIXTURE_EPOCH_MS + chatIndex * 1_000;
  for (let index: number = 0; index < COLD_START_WED_MEMBERS_PER_CHAT; index += 1) {
    entries[index * 2] = benchmarkUserId(index);
    entries[index * 2 + 1] = baseTime + index * 1_000;
  }
  return entries;
}

/** 满库：生产量级的部署数据，供冷启动分区使用。 */
export function createBenchmarkDatabase(): void {
  createDatabase({
    whitelist: identityRows(WHITE_DATA, 1),
    blocklist: identityRows(BLACK_DATA, BENCHMARK_BLOCKLIST_ID_BASE),
    removals: removalRows(),
    chatStates: chatStateRows(),
    chatQa: chatQaRows(),
    adPackBlacklists: buildAdPackBlacklistRows(),
    temporaryAdBypass: buildTemporaryAdBypassRows(),
  });
}

/** 空库，只带 storage_metadata（schema 版本与本进程配置时区）；供链路分区从零开始写。 */
export function createEmptyBenchmarkDatabase(): void {
  createDatabase({
    whitelist: [],
    blocklist: [],
    removals: [],
  });
}

/**
 * 计时结束后从独立只读连接核对留存的临时广告免检行数。
 * @returns `temporary_ad_bypass_entries` 表当前保留的行数。
 */
export function readBenchmarkTemporaryAdBypassCount(): number {
  const database: StorageDatabase = openStorageDatabase({
    path: IDENTITY_DATABASE_PATH,
    readonly: true,
  });
  try {
    const row: { readonly count: number } | null = database.$client
      .query<{ readonly count: number }, []>(
        "SELECT COUNT(*) AS count FROM temporary_ad_bypass_entries;"
      )
      .get();
    return row?.count ?? 0;
  } finally {
    closeStorageDatabase(database);
  }
}

/**
 * 计时结束后从独立只读连接恢复 AI 快照，核对 Worker 实际提交的内容。
 * @returns 按群 ID 索引的已存储 AI 记忆快照 JSON 字符串映射。
 */
export function readBenchmarkAiMemories(): ReadonlyMap<number, string> {
  const database: StorageDatabase = openStorageDatabase({
    path: IDENTITY_DATABASE_PATH,
    readonly: true,
  });
  try {
    return readStoredAiContexts(database, IDENTITY_DATABASE_PATH);
  } finally {
    closeStorageDatabase(database);
  }
}

/**
 * 一条入群日志事件，直接给出生产 wire 形态；返回 `JoinLogDiskMessage`，调用点原样 post。
 * @param index 入群事件在序列中的从零起始序号。
 * @returns 供直接投递给 Disk I/O Worker 的入群日志消息。
 */
export function joinLogEvent(index: number): JoinLogDiskMessage {
  const joinedAt: number = Date.now();
  return {
    type: "joinLog",
    sequence: index + 1,
    chatId: benchmarkChatId(index % COLD_START_CHAT_STATE_ROWS),
    userId: benchmarkUserId(index),
    joinedAt,
    day: getDateKey(joinedAt),
  };
}

/**
 * fixture 的规模摘要；播种子进程按 JSON 打到 stdout。
 * @returns 播种阶段写出的各业务表与事件条数摘要。
 */
export function fixtureCounts(): SeededFixtureCounts {
  return {
    permissionList: COLD_START_IDENTITY_ROWS,
    blocklistEntries: COLD_START_IDENTITY_ROWS,
    chatStates: COLD_START_CHAT_STATE_ROWS,
    chatQaEntries: COLD_START_CHAT_QA_ROWS,
    pendingRemovals: COLD_START_REMOVAL_ROWS,
    adPackBlacklistEntries: COLD_START_AD_PACK_BLACKLIST_ROWS,
    temporaryAdBypassEntries: COLD_START_TEMPORARY_AD_BYPASS_ROWS,
    aiMemoryChats: COLD_START_AI_MEMORY_CHATS,
    wedMemberChats: COLD_START_WED_MEMBER_CHATS,
    wedMemberEntries: COLD_START_WED_MEMBER_CHATS * COLD_START_WED_MEMBERS_PER_CHAT,
    totpEnabled: true,
    joinLogEvents: COLD_START_JOIN_LOG_EVENTS,
  };
}
