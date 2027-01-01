import {
  MUTED_CHAT_PERMISSIONS,
  UNMUTED_CHAT_PERMISSIONS,
} from "../../../consts/telegram";
import type { TelegramApi } from "../../../types/telegramWorker";
import { telegramApi } from "../client";
import {
  runBooleanTelegramAction,
  runPermissionAwareTelegramAction,
} from "./core";
import { telegramSignal } from "../../../libs/telegramSignal";
import { signalWithTimeout } from "../../../libs/abortSignal";
import type { PermissionAwareOutcome } from "./core";
import { isTelegramRetryPreconditionChanged } from "../errors";

type RestrictMemberApi = Pick<TelegramApi, "restrictChatMember">;
type RestrictMemberPermissions = Parameters<RestrictMemberApi["restrictChatMember"]>[2];
type KickMemberApi = Pick<TelegramApi, "banChatMember" | "unbanChatMember">;
type BanMemberApi = Pick<TelegramApi, "banChatMember">;
type UnbanMemberApi = Pick<TelegramApi, "unbanChatMember">;
type BanSenderChatApi = Pick<TelegramApi, "banChatSenderChat">;
type UnbanSenderChatApi = Pick<TelegramApi, "unbanChatSenderChat">;

/** 权限敏感成员限制动作的私有执行入参。 */
interface RestrictChatMemberOptions<TSucceeded extends "muted" | "unmuted"> {
  /** 日志中记录的 Telegram 动作名称。 */
  readonly action: string;
  /** 目标群聊 ID。 */
  readonly chatId: number;
  /** 目标群成员用户 ID。 */
  readonly userId: number;
  /** 下发给 Bot API 的目标成员权限集合。 */
  readonly permissions: RestrictMemberPermissions;
  /** 可选的 Bot API `until_date` 秒级时间戳；缺省时传空对象。 */
  readonly untilDateSeconds?: number;
  /** 请求成功时返回的语义化结局值。 */
  readonly succeededOutcome: TSucceeded;
  /** 执行成员权限限制的 Telegram API 接口。 */
  readonly api: RestrictMemberApi;
  /** 已合成的请求取消信号。 */
  readonly signal?: AbortSignal;
}

/**
 * 将 `runPermissionAwareTelegramAction` 的通用三态结局映射为具体管理动作的结局字符串。
 * @param outcome 通用权限感知动作结局。
 * @param succeededOutcome 成功时返回的动作专属结局值。
 * @returns 成功结局、`"forbidden"` 或 `"failed"`。
 */
function mapPermissionOutcome<TSucceeded extends string>(
  outcome: PermissionAwareOutcome,
  succeededOutcome: TSucceeded
): TSucceeded | "forbidden" | "failed" {
  if (outcome === "succeeded") return succeededOutcome;
  return outcome === "forbidden" ? "forbidden" : "failed";
}

/**
 * 统一执行 `restrictChatMember`（临时禁言、永久禁言与解除禁言）并映射三态结局。
 * @param options 动作名称、目标成员、目标权限、可选截止时间与接口配置。
 * @returns 对应动作的成功结局、`"forbidden"` 或 `"failed"`。
 */
async function restrictChatMemberWithOutcome<TSucceeded extends "muted" | "unmuted">({
  action,
  chatId,
  userId,
  permissions,
  untilDateSeconds,
  succeededOutcome,
  api,
  signal,
}: RestrictChatMemberOptions<TSucceeded>): Promise<TSucceeded | "forbidden" | "failed"> {
  const outcome: PermissionAwareOutcome = await runPermissionAwareTelegramAction({
    action,
    errorContext: { chatId, userId },
    execute: (requestSignal?: AbortSignal): Promise<true> =>
      api.restrictChatMember(
        chatId,
        userId,
        permissions,
        untilDateSeconds === undefined ? {} : { until_date: untilDateSeconds },
        telegramSignal(requestSignal)
      ),
    signal,
  });
  return mapPermissionOutcome(outcome, succeededOutcome);
}

/** `muteChatMemberWithOutcome` 临时限制群成员发言权限的参数。 */
export interface MuteChatMemberParams {
  /** 目标群聊 ID。 */
  chatId: number;
  /** 被禁言的目标用户 ID。 */
  userId: number;
  /** 禁言结束的绝对时刻（ms）；这里换算成 Bot API 的 until_date（秒）。 */
  mutedUntil: number;
  /**
   * 从计算 `mutedUntil` 到请求实际派发的等待超时上限（到期即放弃禁言）：
   * 约束限流排队耗时，确保请求发出时 `until_date` 仍在 Bot API 合法临时禁言区间内。
   */
  dispatchTimeoutMs: number;
  /** 执行成员权限限制的 Telegram API 接口。 */
  api?: RestrictMemberApi;
  /** 调用方自己的取消源（停机、update 取消等）；与上面的派发截止合成后下传。 */
  signal?: AbortSignal;
}

/** 一次群成员禁言请求的结局；权限拒绝与偶发失败分开返回。 */
export type MuteChatMemberOutcome =
  | "muted"
  | "forbidden"
  | "failed";

/**
 * 临时限制成员在本群的全部发言权限（`until_date` 向上取整到秒，并与 `dispatchTimeoutMs` 合成取消信号）。
 * @param params 成员禁言参数。
 * @returns 禁言成功返回 "muted"，权限拒绝返回 "forbidden"，其余失败返回 "failed"。
 */
export async function muteChatMemberWithOutcome({
  chatId,
  userId,
  mutedUntil,
  dispatchTimeoutMs,
  api = telegramApi,
  signal,
}: MuteChatMemberParams): Promise<MuteChatMemberOutcome> {
  return restrictChatMemberWithOutcome({
    action: "mute chat member",
    chatId,
    userId,
    permissions: MUTED_CHAT_PERMISSIONS,
    untilDateSeconds: Math.ceil(mutedUntil / 1000),
    succeededOutcome: "muted",
    api,
    signal: signalWithTimeout(signal, dispatchTimeoutMs),
  });
}

/** `muteChatMemberPermanentlyWithOutcome` 永久禁言群成员的参数。 */
export interface MuteChatMemberPermanentlyParams {
  /** 目标群聊 ID。 */
  chatId: number;
  /** 被禁言的目标用户 ID。 */
  userId: number;
  /** 执行成员权限限制的 Telegram API 接口。 */
  api?: RestrictMemberApi;
  /** 调用方的取消信号；永久禁言不带 `until_date`，没有派发截止。 */
  signal?: AbortSignal;
}

/**
 * 永久收走成员在本群的全部发言权限：请求不带 `until_date`，Telegram 按永久限制处理，直到管理员解除。
 * @param params 永久禁言参数。
 * @returns 禁言成功返回 "muted"，权限拒绝返回 "forbidden"，其余失败返回 "failed"。
 */
export async function muteChatMemberPermanentlyWithOutcome({
  chatId,
  userId,
  api = telegramApi,
  signal,
}: MuteChatMemberPermanentlyParams): Promise<MuteChatMemberOutcome> {
  return restrictChatMemberWithOutcome({
    action: "mute chat member permanently",
    chatId,
    userId,
    permissions: MUTED_CHAT_PERMISSIONS,
    succeededOutcome: "muted",
    api,
    signal,
  });
}

/** `unmuteChatMemberWithOutcome` 解除群成员禁言的参数。 */
export interface UnmuteChatMemberParams {
  /** 目标群聊 ID。 */
  chatId: number;
  /** 待解除禁言的目标用户 ID。 */
  userId: number;
  /** 执行成员权限恢复的 Telegram API 接口。 */
  api?: RestrictMemberApi;
  /** 调用方的取消信号。 */
  signal?: AbortSignal;
}

/** 一次解除群成员禁言请求的结局；权限拒绝与偶发失败分开返回。 */
export type UnmuteChatMemberOutcome =
  | "unmuted"
  | "forbidden"
  | "failed";

/**
 * 提前恢复一名成员在本群的发言权限。
 * @param params 解除成员禁言参数。
 * @returns 解除成功返回 "unmuted"，权限拒绝返回 "forbidden"，其余失败返回 "failed"。
 */
export async function unmuteChatMemberWithOutcome({
  chatId,
  userId,
  api = telegramApi,
  signal,
}: UnmuteChatMemberParams): Promise<UnmuteChatMemberOutcome> {
  return restrictChatMemberWithOutcome({
    action: "unmute chat member",
    chatId,
    userId,
    permissions: UNMUTED_CHAT_PERMISSIONS,
    succeededOutcome: "unmuted",
    api,
    signal,
  });
}

/** 一次只踢不封请求的结局；权限拒绝与瞬时失败分开返回。 */
export type KickChatMemberOutcome =
  | "kicked"
  | "absent"
  | "forbidden"
  | "failed";

/** `kickChatMemberWithOutcome` 只踢不封移出群成员的参数。 */
export interface KickChatMemberParams {
  /** 目标群聊 ID。 */
  chatId: number;
  /** 待移出群聊的目标用户 ID。 */
  userId: number;
  /**
   * 这个群是不是超级群；调用前必须精确解析，未知不得授权破坏性动作。
   *
   * 「只踢不封」在两类群里用不同的方法：确证普通群走 `banChatMember`（普通群里它是一次
   * 纯移除，不留持久封禁），确证超级群走 `unbanChatMember`（Bot API 将其限定在超级群
   * 或频道）。类型侧强制调用方给出布尔值（见 docs/cn/04-invariants.md 与
   * antiRaid/chatKind.ts）。
   */
  isSupergroup: boolean;
  /** 执行成员移出的 Telegram API 接口。 */
  api?: KickMemberApi;
}

/**
 * 原子地将成员移出群聊但不加入封禁名单，并保留失败类别。
 * 主线程出站闸门对未发出的纯踢人实施同成员封禁协调：若同 `(chatId, userId)` 存在活跃封禁意图或在途封禁，
 * 出站闸门以 `TelegramRetryPreconditionChangedError` 立即取消本次踢人，本函数将其归一化为 `"absent"`。
 * @param params 移出群成员参数。
 * @returns 踢出成功返回 "kicked"，目标已不在群或被封禁意图取代返回 "absent"，权限拒绝返回 "forbidden"，其余失败返回 "failed"。
 */
export async function kickChatMemberWithOutcome({
  chatId,
  userId,
  isSupergroup,
  api = telegramApi,
}: KickChatMemberParams): Promise<KickChatMemberOutcome> {
  const outcome: PermissionAwareOutcome = await runPermissionAwareTelegramAction({
    action: "kick chat member",
    errorContext: { chatId, userId },
    execute: (signal?: AbortSignal): Promise<true> =>
      isSupergroup === false
        ? api.banChatMember(
          chatId,
          userId,
          {},
          telegramSignal(signal)
        )
        : api.unbanChatMember(
          chatId,
          userId,
          {},
          telegramSignal(signal)
        ),
    // 「目标已经不在群」由 claimError 认领：不记 API 错误，结局为 absent。
    claimError: isTelegramRetryPreconditionChanged,
  });
  if (outcome === "claimed") return "absent";
  return mapPermissionOutcome(outcome, "kicked");
}

/**
 * 一次封禁尝试的结局。`forbidden` 是权限拒绝，`failed` 是限流、网络抖动等偶发失败。
 * `participantInvalid` 是 Telegram 以 PARTICIPANT_ID_INVALID 拒绝这个用户 ID，
 * 只由真人封禁产生。
 */
export type BanChatMemberOutcome =
  | "banned"
  | "forbidden"
  | "participantInvalid"
  | "failed";

/**
 * 封禁一名成员，并撤销被移除成员对既有群消息的访问（`revoke_messages: true` 同步作为主线程出站闸门识别封禁语义的判据，
 * 与普通群纯踢人区分，并在同 `(chatId, userId)` 上与纯踢人、显式解封协调顺序及不确定结局复查补偿）。
 * @param chatId 目标群聊 ID。
 * @param userId 待封禁的目标用户 ID。
 * @param api 执行成员封禁的 Telegram API 接口。
 * @returns 封禁的四态结局。
 */
export async function banChatMemberWithOutcome(
  chatId: number,
  userId: number,
  api: BanMemberApi = telegramApi
): Promise<BanChatMemberOutcome> {
  const outcome: PermissionAwareOutcome = await runPermissionAwareTelegramAction({
    action: "ban chat member",
    errorContext: { chatId, userId },
    execute: (signal?: AbortSignal): Promise<true> =>
      api.banChatMember(
        chatId,
        userId,
        { revoke_messages: true },
        telegramSignal(signal)
      ),
  });
  if (outcome === "participantInvalid") return "participantInvalid";
  return mapPermissionOutcome(outcome, "banned");
}

/**
 * 只关心成败的封禁入口；权限与偶发失败的区分见 banChatMemberWithOutcome。
 * @param chatId 目标群聊 ID。
 * @param userId 待封禁的目标用户 ID。
 * @param api 执行成员封禁的 Telegram API 接口。
 * @returns 封禁成功返回 true，否则返回 false。
 */
export async function banChatMember(
  chatId: number,
  userId: number,
  api: BanMemberApi = telegramApi
): Promise<boolean> {
  return (
    await banChatMemberWithOutcome(chatId, userId, api)
  ) === "banned";
}

/**
 * 解除某人在这个群的封禁。请求带 `only_if_banned: true`，目标当前仍是群成员时不会被
 * 移出群聊；主线程出站闸门识别该标志为显式解封，先取代同 `(chatId, userId)` 的封禁意图并排在在途封禁之后执行。
 * @param chatId 目标群聊 ID。
 * @param userId 待解除封禁的目标用户 ID。
 * @param api 执行解除封禁的 Telegram API 接口。
 * @returns 解除成功返回 true，否则返回 false。
 */
export async function unbanChatMemberIfBanned(
  chatId: number,
  userId: number,
  api: UnbanMemberApi = telegramApi
): Promise<boolean> {
  return runBooleanTelegramAction({
    action: "unban chat member",
    errorContext: { chatId, userId },
    execute: (signal?: AbortSignal): Promise<true> =>
      api.unbanChatMember(
        chatId,
        userId,
        { only_if_banned: true },
        telegramSignal(signal)
      ),
  });
}

/**
 * 封禁频道马甲在本群的发言权，并保留权限拒绝与偶发失败的区别。
 * @param chatId 目标群聊 ID。
 * @param senderChatId 待封禁的频道马甲 ID。
 * @param api 执行频道马甲封禁的 Telegram API 接口。
 * @returns 封禁成功返回 "banned"，权限拒绝返回 "forbidden"，其余失败返回 "failed"。
 */
export async function banChatSenderChatWithOutcome(
  chatId: number,
  senderChatId: number,
  api: BanSenderChatApi = telegramApi
): Promise<BanChatMemberOutcome> {
  const outcome: PermissionAwareOutcome = await runPermissionAwareTelegramAction({
    action: "ban sender chat",
    errorContext: { chatId, senderChatId },
    execute: (signal?: AbortSignal): Promise<true> =>
      api.banChatSenderChat(chatId, senderChatId, telegramSignal(signal)),
  });
  return mapPermissionOutcome(outcome, "banned");
}

/**
 * 只关心成败的频道马甲封禁入口。
 * @param chatId 目标群聊 ID。
 * @param senderChatId 待封禁的频道马甲 ID。
 * @param api 执行频道马甲封禁的 Telegram API 接口。
 * @returns 封禁成功返回 true，否则返回 false。
 */
export async function banChatSenderChat(
  chatId: number,
  senderChatId: number,
  api: BanSenderChatApi = telegramApi
): Promise<boolean> {
  return (
    await banChatSenderChatWithOutcome(chatId, senderChatId, api)
  ) === "banned";
}

/**
 * 解除某个频道马甲在这个群的发言封禁。
 * @param chatId 目标群聊 ID。
 * @param senderChatId 待解除封禁的频道马甲 ID。
 * @param api 执行解除频道马甲封禁的 Telegram API 接口。
 * @returns 解除成功返回 true，否则返回 false。
 */
export async function unbanChatSenderChat(
  chatId: number,
  senderChatId: number,
  api: UnbanSenderChatApi = telegramApi
): Promise<boolean> {
  return runBooleanTelegramAction({
    action: "unban sender chat",
    errorContext: { chatId, senderChatId },
    execute: (signal?: AbortSignal): Promise<true> =>
      api.unbanChatSenderChat(chatId, senderChatId, telegramSignal(signal)),
  });
}
