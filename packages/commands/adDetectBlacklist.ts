/**
 * `/ad_detect <sticker|emoji> <list [页码]|add [包名...]|remove [包名...]>` 子命令实现。
 *
 * - **存储与生效**：直接读写主线程权威广告包黑名单边界（`infra/adPackBlacklistStorage.ts`），
 *   不检查 `ad_detect.json` 配置就绪度；所有写操作经观察者立即同步至 Anti-Raid Worker 并等待
 *   Disk I/O Worker 事务落盘确认。
 * - **权限边界**：统一校验 `isCanControllAdDetectPermission`（超级管理员恒持有）。
 * - **提示留存与话题**：所有回复均经 `replyCommandNotice` 发送且不设置 `preserveInGroup: true`，
 *   群聊内 30 秒后自动删除，并自动继承触发消息所在的论坛话题。
 */

import type { CommandContext, Context } from "grammy";
import { stickerPacksForRecovery } from "../config/stickers";
import { AD_DETECT_BLACKLIST_LIST_PAGE_SIZE } from "../consts/commands";
import {
  confirmAdPackBlacklistWritesPersisted,
  getAdPackBlacklistCount,
  listAdPackBlacklistPage,
} from "../infra/adPackBlacklistStorage";
import type { AdPackBlacklistPageSlice } from "../infra/adPackBlacklistStorage";
import {
  addAdPackBlacklistEntry,
  removeAdPackBlacklistEntry,
  requeueUnacknowledgedAdPackBlacklistWrite,
} from "../infra/adPackBlacklistStorage/write";
import { chatAtmosphere } from "../infra/atmosphere";
import { logger } from "../infra/logger";
import { replyCommandNotice } from "../infra/telegram";
import { parsePositiveSafeInteger } from "../libs/positiveInt";
import type { AdPackBlacklistKind } from "../types/adPackBlacklist";
import type { AdDetectBlacklistTexts, AtmosphereTexts } from "../types/atmosphere";
import type { CachedUser } from "../types/chatState";
import {
  formatPackList,
  kindLabelOf,
  resolveTargetPacks,
} from "./adDetect/blacklistTargets";
import type { BlacklistMutationAction } from "./adDetect/blacklistTargets";
import { rejectUnlessPermitted } from "./commandActor";

/** 执行黑名单变更所需的上下文与参数。 */
interface BlacklistMutationParams {
  /** grammY 命令上下文。 */
  readonly ctx: CommandContext<Context>;
  /** 通过权限校验的发起身份 ID。 */
  readonly actorId: number;
  /** 目标黑名单种类（`"sticker"` 或 `"emoji"`）。 */
  readonly kind: AdPackBlacklistKind;
  /** 变更动作（`"add"` 或 `"remove"`）。 */
  readonly action: BlacklistMutationAction;
  /** 命令行显式提供的包名参数（已分词、保留原始大小写）。 */
  readonly rawPacks: readonly string[];
}

/**
 * 处理 `/ad_detect <sticker|emoji> list [page]`：以固定每页 20 条游标冷读纯文本分页输出全局黑名单（不污染 768 LRU 热缓存）。
 *
 * @param ctx grammY 命令上下文。
 * @param kind 黑名单种类（`"sticker"` 或 `"emoji"`）。
 * @param restArgs `list` 之后的可选页码参数。
 */
async function handleBlacklistList(
  ctx: CommandContext<Context>,
  kind: AdPackBlacklistKind,
  restArgs: readonly string[]
): Promise<void> {
  const texts: Readonly<AdDetectBlacklistTexts> = chatAtmosphere().AD_DETECT_BLACKLIST_TEXTS;
  if (restArgs.length > 1) {
    await replyCommandNotice(ctx, texts.listInvalidPage);
    return;
  }
  const rawPage: string | undefined = restArgs[0];
  const page: number | undefined = rawPage === undefined
    ? 1
    : parsePositiveSafeInteger(rawPage);
  if (page === undefined) {
    await replyCommandNotice(ctx, texts.listInvalidPage);
    return;
  }

  const pageSize: number = AD_DETECT_BLACKLIST_LIST_PAGE_SIZE;
  let slice: Readonly<AdPackBlacklistPageSlice>;
  try {
    slice = await listAdPackBlacklistPage({
      kind,
      page,
      pageSize,
      clampPage: false,
    });
  } catch (error: unknown) {
    logger.error("Failed to list ad pack blacklist page:", {
      chatId: ctx.chat.id,
      kind,
      page,
    }, error);
    await replyCommandNotice(ctx, texts.storageFailed);
    return;
  }

  const kindLabel: string = kindLabelOf(kind, texts);
  if (slice.total === 0) {
    await replyCommandNotice(ctx, texts.listEmpty(kindLabel));
    return;
  }
  if (slice.outOfRange) {
    await replyCommandNotice(
      ctx,
      texts.listOutOfRange({
        kindLabel,
        page,
        totalPages: slice.totalPages,
        total: slice.total,
      })
    );
    return;
  }

  const start: number = (slice.page - 1) * pageSize;
  const lines: string[] = [
    texts.listHeader({
      kindLabel,
      page: slice.page,
      totalPages: slice.totalPages,
      total: slice.total,
    }),
    ...slice.packs.map((pack: string, index: number): string => `${start + index + 1}. ${pack}`),
  ];
  await replyCommandNotice(ctx, lines.join("\n"));
}

/**
 * 处理 `/ad_detect <sticker|emoji> <add|remove> [pack...]`：校验包名与己方贴纸包护栏后逐条落库并审计。
 *
 * @param params 命令上下文、发起身份、黑名单种类、变更动作与原始包名参数。
 */
async function handleBlacklistMutate({
  ctx,
  actorId,
  kind,
  action,
  rawPacks,
}: BlacklistMutationParams): Promise<void> {
  const texts: Readonly<AdDetectBlacklistTexts> = chatAtmosphere().AD_DETECT_BLACKLIST_TEXTS;
  const packs: readonly string[] | null = await resolveTargetPacks({
    ctx,
    actorId,
    kind,
    action,
    rawPacks,
    texts,
  });
  if (packs === null) return;

  if (kind === "sticker" && action === "add") {
    const ownPacks: readonly string[] | null = stickerPacksForRecovery();
    if (ownPacks !== null && ownPacks.length > 0) {
      const ownPackSet: ReadonlySet<string> = new Set<string>(ownPacks);
      const blockedOwnPacks: readonly string[] = packs.filter(
        (pack: string): boolean => ownPackSet.has(pack)
      );
      if (blockedOwnPacks.length > 0) {
        await replyCommandNotice(
          ctx,
          texts.ownStickerPacksBlocked(formatPackList(blockedOwnPacks))
        );
        return;
      }
    }
  }

  const changedPacks: string[] = [];
  const unchangedPacks: string[] = [];
  const packsToConfirm: string[] = [];
  let hasUnconfirmedPersist: boolean = false;
  let storageFailed: boolean = false;

  for (const pack of packs) {
    try {
      const changed: boolean = action === "add"
        ? (await addAdPackBlacklistEntry(kind, pack)) === "added"
        : await removeAdPackBlacklistEntry(kind, pack);
      if (changed) {
        changedPacks.push(pack);
        packsToConfirm.push(pack);
      } else {
        unchangedPacks.push(pack);
        if (requeueUnacknowledgedAdPackBlacklistWrite(kind, pack)) {
          packsToConfirm.push(pack);
        }
      }
    } catch (error: unknown) {
      storageFailed = true;
      logger.error("Failed to mutate ad pack blacklist:", {
        chatId: ctx.chat.id,
        actorId,
        kind,
        action,
        pack,
      }, error);
      break;
    }
  }

  if (packsToConfirm.length > 0) {
    try {
      if (!(await confirmAdPackBlacklistWritesPersisted(kind, packsToConfirm))) {
        hasUnconfirmedPersist = true;
      }
    } catch (error: unknown) {
      hasUnconfirmedPersist = true;
      logger.error("Failed to flush ad pack blacklist writes:", {
        chatId: ctx.chat.id,
        actorId,
        kind,
        action,
        packs: packsToConfirm,
      }, error);
    }
  }

  const allPersisted: boolean = !storageFailed && !hasUnconfirmedPersist;

  logger.operation("[TelegramCommand] /ad_detect blacklist", {
    chatId: ctx.chat.id,
    actorId,
    kind,
    action,
    packs,
    changed: changedPacks,
    persisted: allPersisted,
  });

  const kindLabel: string = kindLabelOf(kind, texts);
  const lines: string[] = [];
  if (changedPacks.length > 0 || unchangedPacks.length > 0) {
    lines.push(texts.mutationHeader(kindLabel, getAdPackBlacklistCount(kind)));
  }
  if (changedPacks.length > 0) {
    lines.push(
      action === "add"
        ? texts.addedLine(formatPackList(changedPacks))
        : texts.removedLine(formatPackList(changedPacks))
    );
  }
  if (unchangedPacks.length > 0) {
    lines.push(
      action === "add"
        ? texts.alreadyExistsLine(formatPackList(unchangedPacks))
        : texts.notFoundLine(formatPackList(unchangedPacks))
    );
  }
  if (storageFailed) {
    lines.push(texts.storageFailed);
  }
  if (hasUnconfirmedPersist) {
    lines.push(texts.persistUnconfirmedLine);
  }
  await replyCommandNotice(ctx, lines.join("\n"));
}

/**
 * `/ad_detect <sticker|emoji>` 黑名单管理子命令入口：先核验 `isCanControllAdDetectPermission`，
 * 再按大小写不敏感动作词分派至 `list`、`add` 或 `remove`。
 *
 * @param ctx grammY 命令上下文。
 * @param kind 已规范化的黑名单种类（`"sticker"` 或 `"emoji"`）。
 * @param args 紧随种类词之后的命令参数分词列表。
 */
export async function handleAdDetectBlacklistCommand(
  ctx: CommandContext<Context>,
  kind: AdPackBlacklistKind,
  args: readonly string[]
): Promise<void> {
  const actor: CachedUser | undefined = await rejectUnlessPermitted(
    ctx,
    "isCanControllAdDetectPermission",
    (actorLabel: string, atmosphere: AtmosphereTexts): string =>
      atmosphere.AD_DETECT_TOGGLE_TEXTS.rejection(actorLabel)
  );
  if (actor === undefined) return;

  const action: string | undefined = args[0]?.toLowerCase();
  const restArgs: readonly string[] = args.slice(1);
  if (action === "list") {
    await handleBlacklistList(ctx, kind, restArgs);
    return;
  }
  if (action === "add" || action === "remove") {
    await handleBlacklistMutate({
      ctx,
      actorId: actor.id,
      kind,
      action,
      rawPacks: restArgs,
    });
    return;
  }
  await replyCommandNotice(ctx, chatAtmosphere().AD_DETECT_BLACKLIST_TEXTS.usage);
}
