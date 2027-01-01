import type { ChatMember, User } from "grammy/types";
import { isAdminStatus, isPresentMember } from "../../../libs/chatMember";
import { telegramApi } from "../client";
import { isChatMemberQueryDenied, isParticipantIdInvalid, logUnlessAborted, runTelegramAction } from "./core";
import { telegramSignal } from "../../../libs/telegramSignal";
import type { ChatMemberPresence } from "../../../types/telegram";
import type { TelegramApi } from "../../../types/telegramWorker";

type ChatMemberApi = Pick<TelegramApi, "getChatMember">;

/** `getChatMember` 查询群成员信息的参数。 */
interface GetChatMemberOptions {
  /** 执行成员查询的 Telegram API 接口。 */
  readonly api: ChatMemberApi;
  /** 目标群或频道 ID。 */
  readonly chatId: number;
  /** 目标用户 ID。 */
  readonly userId: number;
  /** 缺省表示本次调用不参与取消。 */
  readonly signal?: AbortSignal;
}

/**
 * 本模块经 TelegramApi 调用 getChatMember 的唯一入口。grammY 把 signal 放在第三个位置；
 * signal 经 telegramSignal 在类型边界适配后原样传入，缺省时传 undefined，即本次调用不参与取消。
 * @param options 成员查询参数。
 * @returns 查询到的群成员记录。
 */
function getChatMember({
  api,
  chatId,
  userId,
  signal,
}: GetChatMemberOptions): Promise<ChatMember> {
  return api.getChatMember(chatId, userId, telegramSignal(signal));
}

/**
 * 一次成员探测的结局。`admin` 表示目标是群或频道的管理员/所有者，`present` 表示在群的非管理员成员，
 * `absent` 表示确认不在群；`participantInvalid` 是 Telegram 以 PARTICIPANT_ID_INVALID
 * 拒绝这个用户 ID；其余查询失败都是 `failed`。
 */
export type ChatMembershipProbeOutcome =
  | "admin"
  | "present"
  | "absent"
  | "participantInvalid"
  | "failed";

/** 查询成功时由成员记录得出的探测结局。 */
type ChatMembershipStatusOutcome = Exclude<ChatMembershipProbeOutcome, "participantInvalid" | "failed">;

/**
 * 将群成员记录映射为探测状态结局。
 * @param member Telegram 返回的群成员记录。
 * @returns 管理员返回 "admin"，在群普通成员返回 "present"，其余返回 "absent"。
 */
function membershipStatusOutcome(member: ChatMember): ChatMembershipStatusOutcome {
  if (isAdminStatus(member.status)) return "admin";
  return isPresentMember(member) ? "present" : "absent";
}

/**
 * 探测成员身份并保留管理员与 PARTICIPANT_ID_INVALID 分类；取消以外的查询失败照常记 API 错误。
 * @param chatId 目标群或频道 ID。
 * @param userId 目标用户 ID。
 * @param api 执行成员查询的 Telegram API 接口。
 * @returns 成员探测的五态结局。
 */
export async function probeChatMembershipWithOutcome(
  chatId: number,
  userId: number,
  api: ChatMemberApi = telegramApi
): Promise<ChatMembershipProbeOutcome> {
  let participantInvalid: boolean = false;
  const outcome: ChatMembershipStatusOutcome | undefined =
    await runTelegramAction<ChatMember, ChatMembershipStatusOutcome | undefined>({
      action: "probe chat membership",
      errorContext: { chatId, userId },
      execute: (signal?: AbortSignal): Promise<ChatMember> =>
        getChatMember({ api, chatId, userId, signal }),
      map: membershipStatusOutcome,
      fallback: undefined,
      shouldLogError: (error: unknown): boolean => {
        participantInvalid = isParticipantIdInvalid(error);
        return true;
      },
    });
  if (outcome === undefined) return participantInvalid ? "participantInvalid" : "failed";
  return outcome;
}

/**
 * 原始群成员状态在封禁复查口径下的分类：严格区分已确认封禁（`kicked` -> `"banned"`）与已离群（`"left"`），
 * 用于封禁与纯踢人竞态后的补偿判定。
 */
export type ChatMemberBanStatus =
  | "banned"
  | "left"
  | "present"
  | "admin"
  | "unknown";

/** 原始成员状态分类所需的最小字段集合（兼容 grammY `ChatMember` 与原始 Bot API JSON 响应）。 */
export interface RawChatMemberStatusInput {
  /** Bot API 返回的成员 `status` 字段。 */
  readonly status: string;
  /** `status === "restricted"` 时指示成员是否仍在群内。 */
  readonly is_member?: boolean;
}

/**
 * 按原始 Bot API `ChatMember.status` 区分已确认封禁（`"banned"`）、已离群（`"left"`）、在群（`"present"`）、
 * 管理员（`"admin"`）与未知状态（`"unknown"`）。
 * @param member 含原始 `status`（及可选 `is_member`）的群成员对象。
 * @returns 面向封禁复查与补偿的精确成员状态分类。
 */
export function classifyChatMemberBanStatus(
  member: RawChatMemberStatusInput
): ChatMemberBanStatus {
  switch (member.status) {
    case "kicked":
      return "banned";
    case "left":
      return "left";
    case "creator":
    case "administrator":
      return "admin";
    case "member":
      return "present";
    case "restricted":
      return member.is_member === false ? "left" : "present";
    default:
      return "unknown";
  }
}

/**
 * 把「确认不在群」与「查询失败」分开。
 * @param chatId 目标群或频道 ID。
 * @param userId 目标用户 ID。
 * @param api 执行成员查询的 Telegram API 接口。
 * @returns 在群（含管理员）true、确认不在群 false、查询失败 undefined。
 */
export async function probeChatMembership(
  chatId: number,
  userId: number,
  api: ChatMemberApi = telegramApi
): Promise<boolean | undefined> {
  const outcome: ChatMembershipProbeOutcome =
    await probeChatMembershipWithOutcome(chatId, userId, api);
  if (outcome === "admin" || outcome === "present") return true;
  return outcome === "absent" ? false : undefined;
}

/** 管理员探测共用客户端与请求取消边界。 */
export interface ProbeChatAdminOptions {
  /** 目标群或频道 ID。 */
  readonly chatId: number;
  /** 目标用户 ID。 */
  readonly userId: number;
  /** 执行成员查询的 Telegram API 接口。 */
  readonly api?: ChatMemberApi;
  /** 调用方的取消信号。 */
  readonly signal?: AbortSignal;
}

/**
 * 目标此刻是不是这个群或频道的管理员/所有者。
 * @param options 管理员探测参数。
 * @returns 确认是管理员 true、确认不是 false、查询失败 undefined。
 */
export async function probeChatAdmin(
  { chatId, userId, api = telegramApi, signal }: ProbeChatAdminOptions
): Promise<boolean | undefined> {
  return runTelegramAction<ChatMember, boolean | undefined>({
    action: "probe chat admin",
    errorContext: { chatId, userId },
    execute: (requestSignal?: AbortSignal): Promise<ChatMember> =>
      getChatMember({ api, chatId, userId, signal: requestSignal }),
    map: (member: ChatMember): boolean =>
      isAdminStatus(member.status),
    fallback: undefined,
    signal,
  });
}

/** 取成员身份的两条路共用的查询边界：是否解释成员状态由各自的 map 决定。 */
export interface ChatMemberUserOptions {
  /** 目标群或频道 ID。 */
  readonly chatId: number;
  /** 目标用户 ID。 */
  readonly userId: number;
  /** 调用方的取消信号。 */
  readonly signal?: AbortSignal;
}

/**
 * 取本轮查询到的成员身份，不解释成员状态，离群与被踢同样返回身份。
 * 供 `/info` 现查目标资料（commands/info.ts 的 lookUp）与破坏性命令核对 @username 目标
 * （commands/liveTargetIdentity.ts）：要的是名称与用户名，不判断在不在群。
 * @param options 成员身份查询参数。
 * @returns 查询成功返回身份，查询失败返回 undefined。
 */
export function readChatMemberUser({ chatId, userId, signal }: ChatMemberUserOptions): Promise<User | undefined> {
  return runTelegramAction<ChatMember, User | undefined>({
    action: "read chat member identity",
    errorContext: { chatId, userId },
    execute: (requestSignal?: AbortSignal): Promise<ChatMember> =>
      getChatMember({ api: telegramApi, chatId, userId, signal: requestSignal }),
    map: (member: ChatMember): User => member.user,
    fallback: undefined,
    signal,
  });
}

/**
 * 查询目标此刻是否在群，结局语义见 types/telegram.ts 的 ChatMemberPresence。
 * PARTICIPANT_ID_INVALID 按离群处理且不记 API 错误；本群拒绝查询与其它失败除停机
 * 取消外照常记一行 API 错误。
 * @param options 成员在群查询参数。
 * @returns 区分在群用户资料、确认不在群、群拒绝查询与查询失败的结果。
 */
export async function readPresentChatUser({ chatId, userId, signal }: ChatMemberUserOptions): Promise<ChatMemberPresence> {
  let participantInvalid: boolean = false;
  let chatDenied: boolean = false;
  const user: User | null | undefined = await runTelegramAction<ChatMember, User | null | undefined>({
    action: "read chat member",
    errorContext: { chatId, userId },
    execute: (requestSignal?: AbortSignal): Promise<ChatMember> =>
      getChatMember({ api: telegramApi, chatId, userId, signal: requestSignal }),
    map: (member: ChatMember): User | null => isPresentMember(member) ? member.user : null,
    fallback: undefined,
    signal,
    shouldLogError: (error: unknown, actionSignal: AbortSignal | undefined): boolean => {
      participantInvalid = isParticipantIdInvalid(error);
      chatDenied = isChatMemberQueryDenied(error);
      return !participantInvalid && logUnlessAborted(error, actionSignal);
    },
  });
  if (participantInvalid || user === null) return { kind: "absent" };
  if (user !== undefined) return { kind: "present", user };
  return { kind: chatDenied ? "chatDenied" : "failed" };
}
