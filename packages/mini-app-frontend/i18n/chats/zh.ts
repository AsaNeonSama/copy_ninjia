import type {
  MiniAppBatchKickCompletion,
  MiniAppChatDetail,
} from "../../types/miniApp/chats";
import type { MiniAppChatsTranslations } from "../../types/miniAppI18n";

/**
 * 返回简体中文（杂鱼语气）的受管群管理与目标弹窗专属文案字典。
 *
 * @returns 中文受管群文案对象
 */
export function getZhChatsTranslations(): Readonly<MiniAppChatsTranslations> {
  return {
    sectionTitle: (count: number): string => `已启用 /init 的受管群聊 (${count})`,
    refreshButton: "刷新",
    emptyChatsHint:
      "啧，现在连一个开启 /init 的群都没有呢，杂鱼快去群里发送 /init enable 吧♡",
    lockdownBadge: "封锁冷却中",
    chatCardMeta: (chatId: number, hotCount: number, qaCount: number): string =>
      `ID: ${chatId} · 热发言 ${hotCount} 条 · QA ${qaCount} 条`,
    detailSectionTitle: "管理开关",
    viewMessagesButton: "偷看发言",
    targetsMenuButton: "目标与问答",
    targetsKindLabel: {
      qa: "问答对",
      deleteMessage: "删发言目标",
      translate: "翻译目标",
    },
    targetsModalSubtitle: (
      chatTitle: string,
      count: number,
      maxCount: number
    ): string => `${chatTitle} · 已配置 ${count}/${maxCount}`,
    targetsCloseButton: "关闭",
    targetsRefreshButton: "刷新",
    qaOpenEditorButton: "新增 / 编辑问答对",
    qaCancelEditButton: "收起",
    qaQuestionLabel: "触发问题 (Q)",
    qaQuestionPlaceholder: (maxChars: number): string =>
      `输入触发问题（最多 ${maxChars} 字，同名覆盖）…`,
    qaRenameKeepsOriginalHint: (original: string): string =>
      `问题已改动：保存后会新增一条问答对，原问题「${original}」仍保留；要替换请再删除原问答对。`,
    qaAnswerLabel: "自动回答 (A)",
    qaAnswerPlaceholder: (maxChars: number): string =>
      `输入回答内容（最多 ${maxChars} 字，支持代码块）…`,
    qaSaveButton: "保存问答对",
    qaSavingButton: "保存中…",
    qaEditButton: "填入编辑",
    qaDeleteButton: "删除",
    confirmDeleteQa: (q: string): string =>
      `杂鱼♡，确定要删掉问答对「${q}」吗？`,
    qaEmptyHint: "点击上方按钮即可新增问答对♡",
    deleteTargetInputPlaceholder: "快写，杂鱼",
    deleteTargetAddButton: "添加删发言目标",
    deleteTargetAddingButton: "添加中…",
    deleteTargetRemoveButton: "移除",
    confirmRemoveDeleteTarget: (displayName: string, id: number): string =>
      `杂鱼，确定要把 ${displayName} (${id}) 从删发言目标名单移出吗？`,
    deleteTargetEmptyHint: "点击上方按钮添加删发言目标♡",
    translateTargetInputPlaceholder: "快写，杂鱼",
    translateLanguageLabels: {
      ja: "日语 (ja)",
      cn: "中文 (cn)",
      en: "英语 (en)",
      uk: "乌克兰语 (uk)",
      ru: "俄语 (ru)",
    },
    translateTargetAddButton: "添加翻译目标",
    translateTargetAddingButton: "添加中…",
    translateTargetRemoveButton: "移除",
    confirmRemoveTranslateTarget: (displayName: string, id: number): string =>
      `杂鱼，确定要把 ${displayName} (${id}) 从翻译目标名单移出吗？`,
    translateTargetEmptyHint: "需开启 /translate，最多 5 人♡",
    closeDetailButton: "收起",
    botPermProbing: "Bot 管理员权限：本天才还没探测过呢，去群里发条命令吧",
    botPermNone: "Bot 管理员权限：当前没有任何管理员权限呢，杂鱼快给本天才授权吧",
    botPermGrantedTitle: (count: number): string =>
      `Bot 拥有以下 ${count} 项管理员权限`,
    botPermLabel: (rawLabel: string): string => rawLabel,
    detailStatsLine: (detail: Readonly<MiniAppChatDetail>): string =>
      `群 ID: ${detail.chatId}`,
    joinCleanSectionTitle: "入群统计与批量清理",
    batchKickRunningBadge: "清理执行中",
    windowJoinedLabel: "时间窗口内进群",
    windowJoinedSub: (hours: number): string => `最近 ${hours} 小时去重统计`,
    windowJoinedValue: (count: number): string => `${count} 人`,
    batchKickWindowLabel: "回溯清理窗口 (1–24 小时)",
    batchKickHourPill: (hours: number): string => `${hours} 小时`,
    batchKickDecreaseAria: "减少 1 小时",
    batchKickIncreaseAria: "增加 1 小时",
    batchKickTriggerButton: (hours: number): string =>
      `清理近 ${hours} 小时进群成员`,
    batchKickRunningButton: "正在后台执行清理任务…",
    batchKickCompletedSummary: (c: Readonly<MiniAppBatchKickCompletion>): string =>
      `上次执行完成 (${c.hours}h · ${c.scanned}/${c.recordCount} 条)：踢出 ${c.kicked} · 已离群 ${c.absent} · 白名单保护 ${c.protected} · 黑名单 ${c.blocked} · 无权限 ${c.forbidden} · 失败 ${c.failed}${c.aborted ? "（中途中断）" : ""}`,
    confirmBatchKick: (hours: number): string =>
      `杂鱼，确定要按最近 ${hours} 小时入群记录清理本群新成员吗？`,
    featuresSectionTitle: "群功能实时开关",
    confirmDisableInit:
      "杂鱼，确定要关掉这个群的 /init 总开关吗？关掉之后运行时缓存会被彻底清空并移出列表哦！",
    featureMeta: {
      init: {
        label: "群受管总开关 (/init)",
        command: "/init",
        description: "关闭后会把该群从受管列表踢出去，并清理内存热状态",
      },
      aiChat: {
        label: "AI 群聊与记忆 (/ai_chat)",
        command: "/ai_chat",
        description: "启用本天才的群内 AI 回复、热上下文缓冲与滚动摘要",
      },
      translation: {
        label: "全群自动翻译 (/translate)",
        command: "/translate",
        description: "开启或关闭全群消息自动翻译与目标成员追翻",
      },
      adDetect: {
        label: "AI 广告检测 (/ad_detect)",
        command: "/ad_detect",
        description: "对非白名单新发言进行广告分类识别与自动处置",
      },
      floodControl: {
        label: "防刷屏禁言 (/flood_control)",
        command: "/flood_control",
        description: "滑动窗口内高频刷屏时自动禁言吵闹的群成员",
      },
      antiRaid: {
        label: "入群突袭守卫 (/antiraid)",
        command: "/antiraid",
        description: "检测短时间内异常扎堆入群并自动进入私密封锁模式",
      },
      proxySend: {
        label: "私聊代发目标群 (/send)",
        command: "/send",
        description: "把该群设成杂鱼在私聊里用 /send 代发消息的目标群",
      },
    },
  };
}
