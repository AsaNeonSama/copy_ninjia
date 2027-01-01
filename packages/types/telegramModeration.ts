/** 主线程出站成员管理协调（纯踢人、封禁、显式解封与封禁意图租约）的共享类型定义。 */
import type { TelegramRetryCategory } from "./telegramOutbound";

/** 协调阶段单次受控闸门任务的同步结算结果。 */
export type CoordinatedJobOutcome =
  | Readonly<{ ok: true; response: unknown }>
  | Readonly<{ ok: false; error: unknown }>;

/** 协调阶段无子任务运行时的活跃占位句柄，防止排空在等待或复查间隙误判空闲。 */
export interface CoordinationActivityHold {
  /** 幂等释放占位并在全局空闲时唤醒排空等待者。 */
  readonly release: () => void;
}

/** 启动一次带同步结算钩子的协调闸门任务所需参数。 */
export interface RunCoordinatedGateJobOptions {
  /** 退避车道类别。 */
  readonly category: TelegramRetryCategory;
  /** 任务取消信号。 */
  readonly signal: AbortSignal;
  /** 是否允许在静默排空阶段接纳。 */
  readonly allowDuringQuiesce: boolean;
  /** 单次底层请求执行回调。 */
  readonly execute: (requestSignal: AbortSignal) => Promise<unknown>;
  /** 任务同步结算时、排空空闲检查前触发的回调。 */
  readonly onSettled?: (outcome: CoordinatedJobOutcome) => void;
}

/** 主线程出站闸门识别的四类成员管理动作。 */
export type MemberModerationOpKind =
  | "ban"
  | "basicGroupKick"
  | "supergroupKick"
  | "explicitUnban";

/** 纯踢人动作子集（普通群 `banChatMember` 不撤消息、超级群 `unbanChatMember` 不带 `only_if_banned`）。 */
export type MemberPureKickKind = "basicGroupKick" | "supergroupKick";

/** 从 Bot API 方法名与载荷解析出的成员管理动作描述符。 */
export interface MemberModerationOp {
  /** 目标群聊 ID。 */
  readonly chatId: number;
  /** 目标成员用户 ID。 */
  readonly userId: number;
  /** 动作分类。 */
  readonly kind: MemberModerationOpKind;
}

/** 登记封禁意图租约所需的参数。 */
export interface AcquireMemberBanIntentOptions {
  /** 目标群聊 ID。 */
  readonly chatId: number;
  /** 目标成员用户 ID。 */
  readonly userId: number;
  /** 可选关联的黑名单 outbox 任务编号；跨线程交接封禁时传入。 */
  readonly removalId?: number;
  /** 可选活性校验谓词；返回 false 时视作对应交接任务已取消并自动回收租约。 */
  readonly isStillActive?: () => boolean;
}

/** 封禁意图租约释放句柄。 */
export interface MemberBanIntentHandle {
  /** 幂等释放本次登记的封禁意图租约并按需回收空闲协调条目。 */
  readonly release: () => void;
}

/** 登记尚未发往网络层的纯踢人任务所需的参数。 */
export interface RegisterPendingPureKickOptions {
  /** 目标群聊 ID。 */
  readonly chatId: number;
  /** 目标成员用户 ID。 */
  readonly userId: number;
  /** 封禁意图激活或封禁到达时立即取消该纯踢人的回调。 */
  readonly cancel: () => void;
}

/** 尚未落到真实 HTTP 请求层（在队首前、429 排队或 `beforeRetry` 探测中）的纯踢人取消句柄。 */
export interface PendingPureKickCancelHandle {
  /** 封禁意图生效或封禁到达时立即取消该纯踢人并按前置条件失效结算。 */
  readonly cancel: () => void;
}

/** 尚未落到网络层的纯踢人登记句柄。 */
export interface PendingPureKickRegistration {
  /** 内部底层句柄引用，供升级为在途网络请求时摘除。 */
  readonly handle: PendingPureKickCancelHandle;
  /** 幂等撤销待发登记并按需回收空闲协调条目。 */
  readonly unregister: () => void;
}

/** 将纯踢人升级为已发出网络请求所需的参数。 */
export interface PromotePureKickToWireOptions {
  /** 目标群聊 ID。 */
  readonly chatId: number;
  /** 目标成员用户 ID。 */
  readonly userId: number;
  /** 纯踢人所属的群类型操作分类。 */
  readonly kind: MemberPureKickKind;
  /** 升级前持有的待发登记句柄；升级时先从待发集合摘除。 */
  readonly registration: PendingPureKickRegistration | null;
}

/** 纯踢人底层网络请求的结算结果分类。 */
export type PureKickWireOutcome = "settled" | "retry429" | "ambiguous";

/** 已发出底层网络请求的纯踢人结算句柄。 */
export interface InFlightPureKickSession {
  /** 幂等报告底层网络请求的结算结果并唤醒等待中的封禁。 */
  readonly settle: (outcome: PureKickWireOutcome) => void;
}

/** 单次受协调封禁请求的会话句柄。 */
export interface CoordinatedBanSession {
  /** 是否存在需要先等待结算的在途纯踢人、在途显式解封或先前在途封禁。 */
  readonly hasPriorWork: boolean;
  /** 进入本次封禁前是否已存在待复查的不确定超级群纯踢人。 */
  readonly priorAmbiguousSupergroupKick: boolean;
  /** 等待启动前快照到的在途互斥动作全部结算；返回期间是否观测到不确定结局的超级群纯踢人。 */
  readonly waitForPrior: (signal: AbortSignal) => Promise<boolean>;
  /** 判断在本次封禁启动之后是否有显式解封取代了封禁意图。 */
  readonly isSupersededByExplicitUnban: () => boolean;
  /** 封禁已确认生效后清除该成员待复查的不确定纯踢人标记。 */
  readonly clearAmbiguousSupergroupKick: () => void;
  /** 幂等结束本次封禁在途登记并唤醒排在其后的显式解封或封禁。 */
  readonly finish: () => void;
}

/** 单次受协调显式解封请求的会话句柄。 */
export interface CoordinatedExplicitUnbanSession {
  /** 是否存在需要先等待结算的在途封禁。 */
  readonly hasPriorWork: boolean;
  /** 等待启动前快照到的在途封禁全部结算。 */
  readonly waitForPrior: (signal: AbortSignal) => Promise<void>;
  /** 幂等结束本次显式解封在途登记并唤醒后续封禁。 */
  readonly finish: () => void;
}
