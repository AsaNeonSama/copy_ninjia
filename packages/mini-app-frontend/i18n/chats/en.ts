import type {
  MiniAppBatchKickCompletion,
  MiniAppChatDetail,
} from "../../types/miniApp/chats";
import type { MiniAppChatsTranslations } from "../../types/miniAppI18n";

/**
 * 返回英文（Zaako♡ 杂鱼语气）的受管群管理与目标弹窗专属文案字典。
 *
 * @returns 英文受管群文案对象
 */
export function getEnChatsTranslations(): Readonly<MiniAppChatsTranslations> {
  return {
    sectionTitle: (count: number): string => `/init Managed Groups (${count})`,
    refreshButton: "Refresh",
    emptyChatsHint:
      "Tsk, not a single group has /init enabled yet! Go run /init enable in a group first, Zaako♡",
    lockdownBadge: "Lockdown Active",
    chatCardMeta: (chatId: number, hotCount: number, qaCount: number): string =>
      `ID: ${chatId} · Hot Msgs ${hotCount} · QA ${qaCount}`,
    detailSectionTitle: "Manage",
    viewMessagesButton: "Peek Msgs",
    targetsMenuButton: "Targets & Q&A",
    targetsKindLabel: {
      qa: "Q&A Pairs",
      deleteMessage: "Auto-Delete",
      translate: "Auto-Translate",
    },
    targetsModalSubtitle: (
      chatTitle: string,
      count: number,
      maxCount: number
    ): string => `${chatTitle} · ${count}/${maxCount} configured`,
    targetsCloseButton: "Close",
    targetsRefreshButton: "Refresh",
    qaOpenEditorButton: "Add / Edit Q&A Pair",
    qaCancelEditButton: "Collapse",
    qaQuestionLabel: "Trigger Question (Q)",
    qaQuestionPlaceholder: (maxChars: number): string =>
      `Trigger question (max ${maxChars} chars, overwrites)…`,
    qaRenameKeepsOriginalHint: (original: string): string =>
      `Question changed: saving adds a new Q&A pair and keeps "${original}". Delete the original to replace it.`,
    qaAnswerLabel: "Auto Answer (A)",
    qaAnswerPlaceholder: (maxChars: number): string =>
      `Answer text (max ${maxChars} chars, code fences ok)…`,
    qaSaveButton: "Save Q&A Pair",
    qaSavingButton: "Saving…",
    qaEditButton: "Load to Edit",
    qaDeleteButton: "Delete",
    confirmDeleteQa: (q: string): string =>
      `Zaako♡, are you sure you want to delete the Q&A pair "${q}"?`,
    qaEmptyHint: "Click the button above to add Q&A♡",
    deleteTargetInputPlaceholder: "Write fast, Zaako",
    deleteTargetAddButton: "Add Delete Target",
    deleteTargetAddingButton: "Adding…",
    deleteTargetRemoveButton: "Remove",
    confirmRemoveDeleteTarget: (displayName: string, id: number): string =>
      `Zaako, are you sure you want to remove ${displayName} (${id}) from the delete targets?`,
    deleteTargetEmptyHint: "Click the button above to add delete targets♡",
    translateTargetInputPlaceholder: "Write fast, Zaako",
    translateLanguageLabels: {
      ja: "Japanese (ja)",
      cn: "Chinese (cn)",
      en: "English (en)",
      uk: "Ukrainian (uk)",
      ru: "Russian (ru)",
    },
    translateTargetAddButton: "Add Translate Target",
    translateTargetAddingButton: "Adding…",
    translateTargetRemoveButton: "Remove",
    confirmRemoveTranslateTarget: (displayName: string, id: number): string =>
      `Zaako, are you sure you want to remove ${displayName} (${id}) from the translate targets?`,
    translateTargetEmptyHint: "Requires /translate on, max 5♡",
    closeDetailButton: "Close",
    botPermProbing: "Bot Admin Perms: Not probed yet, run a command in the group first",
    botPermNone: "Bot Admin Perms: No admin permissions granted yet, go promote me first",
    botPermGrantedTitle: (count: number): string =>
      `Granted Bot Admin Permissions (${count})`,
    botPermLabel: (rawLabel: string): string => {
      const map: Readonly<Record<string, string>> = {
        管理员身份: "Administrator",
        匿名身份: "Remain Anonymous",
        管理聊天: "Manage Chat",
        删除消息: "Delete Messages",
        管理视频聊天: "Manage Video Chats",
        限制与封禁成员: "Ban Users",
        任免管理员: "Add New Admins",
        修改聊天资料: "Change Chat Info",
        邀请用户: "Invite Users",
        管理成员标签: "Manage Member Tags",
        发布故事: "Post Stories",
        编辑故事: "Edit Stories",
        删除故事: "Delete Stories",
        频道发布消息: "Post Messages",
        编辑频道消息: "Edit Messages",
        置顶消息: "Pin Messages",
        管理论坛话题: "Manage Topics",
        管理频道私信: "Manage Direct Messages",
      };
      return map[rawLabel] ?? rawLabel;
    },
    detailStatsLine: (detail: Readonly<MiniAppChatDetail>): string =>
      `Chat ID: ${detail.chatId}`,
    joinCleanSectionTitle: "Join Stats & Batch Cleanup",
    batchKickRunningBadge: "Running",
    windowJoinedLabel: "Joined in Window",
    windowJoinedSub: (hours: number): string => `Last ${hours}h deduplicated`,
    windowJoinedValue: (count: number): string => `${count}`,
    batchKickWindowLabel: "Lookback Window (1–24 Hours)",
    batchKickHourPill: (hours: number): string => `${hours}h`,
    batchKickDecreaseAria: "Decrease by 1 hour",
    batchKickIncreaseAria: "Increase by 1 hour",
    batchKickTriggerButton: (hours: number): string =>
      `Kick Joins in Last ${hours}h`,
    batchKickRunningButton: "Running batch cleanup in background…",
    batchKickCompletedSummary: (c: Readonly<MiniAppBatchKickCompletion>): string =>
      `Last run completed (${c.hours}h · ${c.scanned}/${c.recordCount}): Kicked ${c.kicked} · Left ${c.absent} · Protected ${c.protected} · Blocked ${c.blocked} · Forbidden ${c.forbidden} · Failed ${c.failed}${c.aborted ? " (Aborted)" : ""}`,
    confirmBatchKick: (hours: number): string =>
      `Zaako, are you sure you want to kick new members who joined in the last ${hours}h?`,
    featuresSectionTitle: "Live Group Feature Switches",
    confirmDisableInit:
      "Zaako, are you sure you want to disable /init for this group? All runtime caches for it will be wiped and it'll be removed from the list!",
    featureMeta: {
      init: {
        label: "Master Group Switch (/init)",
        command: "/init",
        description: "Turning this off kicks the group out of the managed list and wipes its hot state",
      },
      aiChat: {
        label: "AI Chat & Memory (/ai_chat)",
        command: "/ai_chat",
        description: "Enable this Genius's AI replies, hot context buffer, and rolling summaries",
      },
      translation: {
        label: "Auto Translation (/translate)",
        command: "/translate",
        description: "Toggle group-wide auto translation and targeted member translation",
      },
      adDetect: {
        label: "AI Ad Detection (/ad_detect)",
        command: "/ad_detect",
        description: "Classify non-whitelisted messages for spam ads and auto-moderate",
      },
      floodControl: {
        label: "Flood Mute Guard (/flood_control)",
        command: "/flood_control",
        description: "Automatically mute noisy members spamming within the sliding window",
      },
      antiRaid: {
        label: "Anti-Raid Join Guard (/antiraid)",
        command: "/antiraid",
        description: "Detect abnormal join spikes and trigger private lockdown mode",
      },
      proxySend: {
        label: "Proxy Send Target (/send)",
        command: "/send",
        description: "Set this group as the destination when you use /send in private chat",
      },
    },
  };
}
