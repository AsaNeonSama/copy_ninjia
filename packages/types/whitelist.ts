import type { CommandTargetMessages } from "./commands";
import type { WhitelistPermissionKey } from "./identityPolicy";

/** /permission 单项授权回执的入参；created 与 changed 决定回执措辞。 */
export interface PermissionSetReplyParams {
  /** 目标身份的展示名。 */
  readonly targetLabel: string;
  /** 本次写入的权限键。 */
  readonly key: WhitelistPermissionKey;
  /** 本次写入的值。 */
  readonly value: boolean;
  /** 本次写入是否实际改变了权限配置。 */
  readonly changed: boolean;
  /** 目标此前不在永久白名单中、本次自动新建了白名单条目时为 `true`。 */
  readonly created: boolean;
}

/**
 * /permission 的全部对外文案。
 *
 * help 与 query 两条回执在正文里嵌一个 JSON 代码块，紧接在开场白之后，
 * helpPrefix / queryPrefix 必须以换行结尾。文案按 MarkdownV2 发送前整段转义
 * （见 commands/permission.ts），这里写的是显示原文。
 * 具体文案表见 packages/consts/atmosphere/ 下各风格的 whitelist.ts。
 */
export interface PermissionCommandTexts {
  /** 参数形态不对时的固定用法说明。 */
  readonly usage: string;
  /** 权限键或布尔值不合法时的用法说明，额外列出全部可用键。 */
  readonly usageWithKeys: (keys: string) => string;
  /** help 回执里 JSON 代码块之前的开场白；必须以换行结尾。 */
  readonly helpPrefix: string;
  /** help 回执里 JSON 代码块之后的用法清单。 */
  readonly helpSuffix: string;
  /** query 回执里 JSON 代码块之前的开场白；返回值必须以换行结尾。 */
  readonly queryPrefix: (targetLabel: string) => string;
  /** 非超级管理员想改权限配置。 */
  readonly mutationRejection: (actorLabel: string) => string;
  /** 目标是超级管理员自己：权限来自身份，不归白名单表管。 */
  readonly superAdminTarget: string;
  /** 目标解析成了当前群自身的身份（匿名管理员身份或误填本群 ID）。 */
  readonly currentChatTarget: string;
  /** 目标还在黑名单里，得先 /block disable。 */
  readonly blocked: (targetLabel: string) => string;
  /** 写盘失败：白名单记录没有被改动。 */
  readonly mutationFailed: string;
  /** 目标尚不在白名单中时，`all` 自动加入白名单并开启全部权限的回执。 */
  readonly allCreated: (targetLabel: string) => string;
  /** `all` 实际开启了已有白名单身份的至少一项权限时的回执。 */
  readonly allEnabled: (targetLabel: string) => string;
  /** `all` 调用前全部权限已开启时的幂等回执。 */
  readonly allAlreadyEnabled: (targetLabel: string) => string;
  /** 单项授权的结果回执。 */
  readonly permissionSet: (params: PermissionSetReplyParams) => string;
  /** 目标解析失败的分场景文案。 */
  readonly target: CommandTargetMessages;
}

/** /white 的全部对外文案。 */
export interface WhiteCommandTexts {
  /** 参数形态不对时的固定用法说明。 */
  readonly usage: string;
  /** 既不是超级管理员、也没有代加权限的身份想改白名单。 */
  readonly rejection: (actorLabel: string) => string;
  /** 有代加权限的普通白名单身份试图删除成员。 */
  readonly delegatedDisableRejection: string;
  /** 目标是超级管理员自己，且动作是 enable。 */
  readonly superAdminEnable: string;
  /**
   * 目标是超级管理员自己、动作是 disable，且白名单表里确实有一条残留被清掉。
   *
   * 超级管理员的白名单身份与权限来自 SUPER_ADMIN_USER_ID 本身（见
   * infra/identityPolicy/whitelist.ts 的 isWhitelisted 与
   * getEffectiveWhitelistPermissions），表里的残留条目不影响其中任何一样。
   */
  readonly superAdminDisableCleared: string;
  /** 目标是超级管理员自己、动作是 disable，且白名单表中无残留条目。 */
  readonly superAdminDisableNoEntry: string;
  /** 目标解析成了当前群自身的身份（匿名管理员身份或误填本群 ID）。 */
  readonly currentChatTarget: string;
  /** 目标还在黑名单里，得先 /block disable。 */
  readonly blocked: (targetLabel: string) => string;
  /** 写盘失败：白名单没有被改动。 */
  readonly mutationFailed: string;
  /** `enable` 新增白名单成员并授予默认权限时的回执。 */
  readonly enabled: (targetLabel: string) => string;
  /** `enable` 调用前已在白名单中时的幂等回执（保留既有权限）。 */
  readonly alreadyEnabled: (targetLabel: string) => string;
  /** `disable` 实际移除白名单成员时的回执。 */
  readonly disabled: (targetLabel: string) => string;
  /** `disable` 调用前不在白名单中时的幂等回执。 */
  readonly alreadyDisabled: (targetLabel: string) => string;
  /** 目标解析失败的分场景文案。 */
  readonly target: CommandTargetMessages;
}
