import type { AtmosphereTexts } from "../types/atmosphere";
import { chatAtmosphere } from "../infra/atmosphere";
import type { CommandContext, Context } from "grammy";
import type { CachedUser } from "../types/chatState";
import type {
  TelegramIdentityMetadata,
  WhitelistPermissionKey,
  WhitelistPermissions,
} from "../types/identityPolicy";
import type { SetWhitelistPermissionResult } from "../infra/identityPolicy/whitelist";
import { explicitReplyTo, forumTopicThreadId } from "../libs/forumTopic";
import { commandArgumentTokens } from "./arguments";
import {
  NON_WHITELIST_PERMISSIONS,
  WHITELIST_PERMISSION_ALL_COMMAND,
  WHITELIST_PERMISSION_HELP_COMMAND,
  WHITELIST_PERMISSION_JSON_INDENT,
  WHITELIST_PERMISSION_JSON_LANGUAGE,
  WHITELIST_PERMISSION_KEY_BY_LOWERCASE,
  WHITELIST_PERMISSION_KEYS,
  WHITELIST_PERMISSION_QUERY_COMMAND,
} from "../consts/whitelist";
import { clearIdentityAdDetection } from "../antiRaid";
import { isUserBlocked } from "../infra/blocklist/membership";
import {
  enableAllWhitelistPermissions,
  getWhitelistPermissionQueryView,
  isWhitelisted,
  setWhitelistPermission,
} from "../infra/identityPolicy/whitelist";
import { runProtectedIdentityMutation } from "../infra/identityPolicy/coordination";
import { SUPER_ADMIN_USER_ID } from "../config/bot";
import { MARKDOWN_V2_PARSE_MODE } from "../consts/telegramMarkdown";
import { escapeMarkdownV2, markdownV2Pre } from "../libs/telegramMarkdown";

import {
  confirmIdentityPolicyPersisted,
  identityMetadataFromCachedUser,
  isIdentityPolicyCached,
  prefetchIdentityPolicies,
} from "../infra/identityStorage";
import { logger } from "../infra/logger";
import { replyCommandNotice, sendCommandMessage } from "../infra/telegram";
import { formatActorLabel, formatTargetLabel } from "../users/userLabel";
import { resolveCommandActor } from "./commandActor";
import { resolveCommandTarget } from "./targetResolution";

/**
 * 把权限键与说明渲染为 MarkdownV2：转义后的开场白、可复制的 JSON 代码块与用法清单。
 * 开场白、用法清单与 JSON 各按所在上下文转义（见 libs/telegramMarkdown.ts）。
 * @param atmosphere 当前活跃的文案氛围。
 * @returns 渲染好的 MarkdownV2 权限帮助报文。
 */
function formatPermissionHelpMessage(atmosphere: AtmosphereTexts): string {
  return escapeMarkdownV2(atmosphere.PERMISSION_COMMAND_TEXTS.helpPrefix) +
    markdownV2Pre(atmosphere.WHITELIST_PERMISSION_HELP_JSON, WHITELIST_PERMISSION_JSON_LANGUAGE) +
    escapeMarkdownV2(`\n${atmosphere.PERMISSION_COMMAND_TEXTS.helpSuffix}`);
}

/**
 * 把目标身份的完整权限渲染为 MarkdownV2：转义后的开场白加 JSON 代码块。开场白里的
 * 目标昵称是用户可控内容，随开场白整段转义，不会形成格式或链接。
 *
 * 与 `help` 一样长期保留：这份权限看板属获授权的长期保留例外，调用点显式传
 * `preserveInGroup: true`（见 docs/cn/04-invariants.md）。
 * @param permissions 目标身份当前的白名单权限表。
 * @param targetLabel 已格式化的目标展示标签。
 * @param atmosphere 当前活跃的文案氛围。
 * @returns 渲染好的 MarkdownV2 权限查询看板报文。
 */
function formatPermissionQueryMessage(
  permissions: Readonly<WhitelistPermissions>,
  targetLabel: string,
  atmosphere: AtmosphereTexts
): string {
  return escapeMarkdownV2(atmosphere.PERMISSION_COMMAND_TEXTS.queryPrefix(targetLabel)) +
    markdownV2Pre(JSON.stringify(permissions, null, WHITELIST_PERMISSION_JSON_INDENT), WHITELIST_PERMISSION_JSON_LANGUAGE);
}

/**
 * 大小写不敏感地还原为配置中的规范权限键。
 * @param raw 原始权限键参数字符串。
 * @returns 规范化的白名单权限键；未知键名时返回 undefined。
 */
export function parseWhitelistPermissionKey(
  raw: string
): WhitelistPermissionKey | undefined {
  const normalized: string = raw.toLowerCase();
  return WHITELIST_PERMISSION_KEY_BY_LOWERCASE.get(normalized);
}

/**
 * 只接受字面量 true/false（大小写不敏感）。
 * @param raw 原始布尔值参数字符串。
 * @returns 解析出的布尔值；不匹配时返回 undefined。
 */
export function parsePermissionBoolean(raw: string): boolean | undefined {
  const normalized: string = raw.toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return undefined;
}

/**
 * 白名单写盘失败时就地降级：记一行错误日志并回执 mutationFailed，异常不逸出 handler。
 *
 * 失败可能发生在投递、事务 flush 或精确 ACK 边界，最终值都已作为未 ACK revision 留在
 * 主线程 LRU 里，幂等重试与 Worker 重建都会重放；回执只说「没写进硬盘」。降级语义与
 * antiRaid/blocklistGuard.ts 的 claimBlockedJoiner、commands/white.ts 一致。
 * @param ctx grammY 命令上下文。
 * @param targetId 被修改的白名单目标身份 ID。
 * @param error 持久化过程中捕获的异常。
 */
async function reportWhitelistMutationFailure(
  ctx: CommandContext<Context>,
  targetId: number,
  error: unknown
): Promise<void> {
  logger.error(
    "Failed to persist the whitelist permission change:",
    { identityId: targetId },
    error
  );
  await replyCommandNotice(ctx, chatAtmosphere().PERMISSION_COMMAND_TEXTS.mutationFailed);
}

/**
 * `/permission help`：长期保留的权限说明看板。
 * @param ctx grammY 命令上下文。
 */
async function sendPermissionHelp(ctx: CommandContext<Context>): Promise<void> {
  await sendCommandMessage({
    chatId: ctx.chat.id,
    text: formatPermissionHelpMessage(chatAtmosphere()),
    parseMode: MARKDOWN_V2_PARSE_MODE,
    replyToMessageId: ctx.msgId,
    preserveInGroup: true,
    // 显式带上触发消息所在论坛话题（见 SendMessageBaseParams.messageThreadId）。
    messageThreadId: forumTopicThreadId(ctx.msg),
  });
}

/**
 * `/permission query [目标]`：查询自身或指定身份的权限，渲染长期保留的权限看板。
 * @param ctx grammY 命令上下文。
 * @param tokens 已分词的命令参数列表。
 * @param actor 命令发起身份；未指定目标参数且未回复消息时作为默认查询对象。
 */
async function handlePermissionQuery(
  ctx: CommandContext<Context>,
  tokens: readonly string[],
  actor: CachedUser | undefined
): Promise<void> {
  const chatId: number = ctx.chat.id;
  const messageId: number | undefined = ctx.msgId;
  const rawTargetArgument: string = tokens.slice(1).join(" ");
  let target: CachedUser | undefined = actor;
  if (rawTargetArgument.length > 0 || explicitReplyTo(ctx.msg) !== undefined) {
    target = await resolveCommandTarget({
      chatId,
      message: ctx.msg,
      botUserId: ctx.me.id,
      rawArgument: rawTargetArgument,
      acceptUserId: true,
      // 与授权分支同一解析口径：接受负数会话 id。
      acceptChatId: true,
      messages: chatAtmosphere().PERMISSION_COMMAND_TEXTS.target,
    });
  }
  if (target === undefined) return;
  if (!await prefetchIdentityPolicies([target.id])) {
    await replyCommandNotice(ctx, chatAtmosphere().IDENTITY_POLICY_QUERY_UNAVAILABLE_TEXT);
    return;
  }

  // 这里只读预热后的主线程 LRU；非白名单身份复用逐项 false 的静态视图，
  // 不为一次查询创建或写入数据库条目。超级管理员则由配置边界返回全开视图。
  const permissions: Readonly<WhitelistPermissions> =
    getWhitelistPermissionQueryView(target.id);
  const atmosphere: AtmosphereTexts = chatAtmosphere();
  await sendCommandMessage({
    chatId,
    text: formatPermissionQueryMessage(permissions, formatTargetLabel(target, atmosphere), atmosphere),
    parseMode: MARKDOWN_V2_PARSE_MODE,
    replyToMessageId: messageId,
    // 与 help 同一口径的长期保留例外；见 formatPermissionQueryMessage 的 JSDoc。
    // 目标解析失败、修改拒绝与用法提示仍走默认自动清理，本例外只覆盖成功渲染
    // 出的权限看板。
    preserveInGroup: true,
    messageThreadId: forumTopicThreadId(ctx.msg),
  });
}

/** 一次权限修改：全部开启，或把某一项设为给定值。 */
type PermissionMutation =
  | { readonly kind: "all" }
  | { readonly kind: "set"; readonly key: WhitelistPermissionKey; readonly value: boolean };

/** 权限修改临界区内的判定与写入结果。 */
type PermissionMutationOutcome =
  | { readonly kind: "unavailable" }
  | { readonly kind: "blocked" }
  | {
    readonly kind: "updated";
    readonly created: boolean;
    readonly result: SetWhitelistPermissionResult;
  };

/**
 * 超级管理员修改用户或频道权限：`/permission [目标] all` 全部开启，
 * `/permission [目标] <权限名> <true|false>` 设置单项。
 * 目标尚不在永久白名单时：
 * - 单项设为 `false` 幂等返回「原本就是 false」，不创建白名单条目也不写库；
 * - 单项设为 `true` 或执行 `all` 时，先拦截黑名单目标，再自动以其余权限全 `false`
 *   （或全 `true`）写入永久白名单并通知 Worker 清理广告检测状态。
 * @param ctx grammY 命令上下文。
 * @param tokens 已分词的命令参数列表。
 */
async function handlePermissionMutation(
  ctx: CommandContext<Context>,
  tokens: readonly string[]
): Promise<void> {
  const chatId: number = ctx.chat.id;
  const isEnableAll: boolean =
    tokens.at(-1)?.toLowerCase() === WHITELIST_PERMISSION_ALL_COMMAND;
  if (!isEnableAll && tokens.length < 2) {
    await replyCommandNotice(ctx, chatAtmosphere().PERMISSION_COMMAND_TEXTS.usage);
    return;
  }

  let mutation: PermissionMutation = { kind: "all" };
  if (!isEnableAll) {
    const key: WhitelistPermissionKey | undefined = parseWhitelistPermissionKey(tokens.at(-2)!);
    const value: boolean | undefined = parsePermissionBoolean(tokens.at(-1)!);
    if (key === undefined || value === undefined) {
      await replyCommandNotice(ctx, chatAtmosphere().PERMISSION_COMMAND_TEXTS.usageWithKeys(
        WHITELIST_PERMISSION_KEYS.join(", ")
      ));
      return;
    }
    mutation = { kind: "set", key, value };
  }

  const targetArgument: string = tokens
    .slice(0, isEnableAll ? -1 : -2)
    .join(" ");
  const target: CachedUser | undefined = await resolveCommandTarget({
    chatId,
    message: ctx.msg,
    botUserId: ctx.me.id,
    rawArgument: targetArgument,
    acceptUserId: true,
    acceptChatId: true,
    // 黑名单互斥判定、白名单存在性判定与逐项权限写入都读目标的名单结论。
    requireIdentityPolicies: true,
    // 与 /block、/block disable、/white 同一道闸：目标解析得到当前群自己的 identity
    // （匿名管理员皮套）时，发送 currentChatTargetText 并返回 undefined（见
    // targetResolution.ts 的 currentChatTargetText）。
    currentChatTargetText: chatAtmosphere().PERMISSION_COMMAND_TEXTS.currentChatTarget,
    messages: chatAtmosphere().PERMISSION_COMMAND_TEXTS.target,
  });
  if (target === undefined) return;
  // 超级管理员的权限来自身份本身、恒为全开，不落进 SQLite 白名单表
  // （见 consts/whitelist.ts 的 SUPER_ADMIN_WHITELIST_PERMISSIONS），目标是他时在入口拒绝。
  if (target.id === SUPER_ADMIN_USER_ID) {
    await replyCommandNotice(ctx, chatAtmosphere().PERMISSION_COMMAND_TEXTS.superAdminTarget);
    return;
  }

  let outcome: PermissionMutationOutcome;
  try {
    outcome = await runProtectedIdentityMutation(
      async (): Promise<PermissionMutationOutcome> => {
        if (!isIdentityPolicyCached(target.id) && !await prefetchIdentityPolicies([target.id])) {
          return { kind: "unavailable" };
        }
        const wasWhitelisted: boolean = isWhitelisted(target.id);
        if (!wasWhitelisted) {
          if (mutation.kind === "set" && !mutation.value) {
            return {
              kind: "updated",
              created: false,
              result: { changed: false, permissions: NON_WHITELIST_PERMISSIONS },
            };
          }
          if (isUserBlocked(target.id)) {
            return { kind: "blocked" };
          }
          const meta: TelegramIdentityMetadata = identityMetadataFromCachedUser(target);
          return {
            kind: "updated",
            created: true,
            result: mutation.kind === "all"
              ? enableAllWhitelistPermissions(target.id, meta)
              : setWhitelistPermission({
                id: target.id,
                key: mutation.key,
                value: mutation.value,
                meta,
              }),
          };
        }
        return {
          kind: "updated",
          created: false,
          result: mutation.kind === "all"
            ? enableAllWhitelistPermissions(target.id)
            : setWhitelistPermission({ id: target.id, key: mutation.key, value: mutation.value }),
        };
      }
    );
    if (outcome.kind === "updated") {
      if (outcome.created) clearIdentityAdDetection(target.id);
      await confirmIdentityPolicyPersisted("whitelist", target.id, !outcome.result.changed);
    }
  } catch (error: unknown) {
    await reportWhitelistMutationFailure(ctx, target.id, error);
    return;
  }
  if (outcome.kind === "unavailable") {
    await replyCommandNotice(ctx, chatAtmosphere().IDENTITY_POLICY_UNAVAILABLE_TEXT);
    return;
  }
  if (outcome.kind === "blocked") {
    const atmosphere: AtmosphereTexts = chatAtmosphere();
    await replyCommandNotice(ctx, atmosphere.PERMISSION_COMMAND_TEXTS.blocked(formatTargetLabel(target, atmosphere)));
    return;
  }
  const result: SetWhitelistPermissionResult = outcome.result;
  const atmosphere: AtmosphereTexts = chatAtmosphere();
  const targetLabel: string = formatTargetLabel(target, atmosphere);
  let replyText: string;
  if (mutation.kind === "all") {
    replyText = outcome.created
      ? atmosphere.PERMISSION_COMMAND_TEXTS.allCreated(targetLabel)
      : result.changed
        ? atmosphere.PERMISSION_COMMAND_TEXTS.allEnabled(targetLabel)
        : atmosphere.PERMISSION_COMMAND_TEXTS.allAlreadyEnabled(targetLabel);
  } else {
    replyText = atmosphere.PERMISSION_COMMAND_TEXTS.permissionSet({
      targetLabel,
      key: mutation.key,
      value: mutation.value,
      changed: result.changed,
      created: outcome.created,
    });
  }
  await replyCommandNotice(ctx, replyText);
}

/**
 * 处理 `/permission` 指令：
 * - **公开只读子命令**：任意身份均可执行 `help` 查看权限说明，或执行 `query [目标]` 查询自身/指定身份的权限看板。
 * - **超管修改分支**：仅超级管理员可修改权限；对尚不在永久白名单且未拉黑的身份授予单项 `true` 或 `all` 时
 *   自动建立永久白名单条目（单项 `true` 其余项全 `false`，`all` 全部为 `true`），设为 `false` 时幂等返回不写库；
 *   默认权限加入与移除白名单仍由 `/white` 负责。
 * - **超管双重角色**：超级管理员作为发起人是唯一有权修改权限的身份；作为目标则一律被拒（其权限由身份直接赋予且恒为全开，
 *   不写入 SQLite 白名单表，见 `infra/identityPolicy/whitelist.ts` 的 `getEffectiveWhitelistPermissions`）。
 *
 * @param ctx grammY 命令上下文。
 */
export async function handlePermissionCommand(
  ctx: CommandContext<Context>
): Promise<void> {
  const actor: CachedUser | undefined = resolveCommandActor(ctx);
  const tokens: string[] = commandArgumentTokens(ctx.match);
  if (tokens.length === 1 && tokens[0]?.toLowerCase() === WHITELIST_PERMISSION_HELP_COMMAND) {
    await sendPermissionHelp(ctx);
    return;
  }
  if (tokens[0]?.toLowerCase() === WHITELIST_PERMISSION_QUERY_COMMAND) {
    await handlePermissionQuery(ctx, tokens, actor);
    return;
  }
  if (actor?.id !== SUPER_ADMIN_USER_ID) {
    const atmosphere: AtmosphereTexts = chatAtmosphere();
    await replyCommandNotice(ctx, atmosphere.PERMISSION_COMMAND_TEXTS.mutationRejection(formatActorLabel(actor, atmosphere)));
    return;
  }
  await handlePermissionMutation(ctx, tokens);
}
