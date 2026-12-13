import type { WhitelistPermissionKey } from "./identityPolicy";
import type {
  MiniAppAdBlacklistKind,
  MiniAppAdBlacklistStickerSetType,
} from "./miniApp/adBlacklists";
import type {
  MiniAppBatchKickCompletion,
  MiniAppChatDetail,
  MiniAppChatTargetKind,
  MiniAppFeatureDisplayMeta,
  MiniAppFeatureKey,
  MiniAppTranslateLanguage,
} from "./miniApp/chats";
import type {
  MiniAppIdentityAddMode,
  MiniAppIdentitySubTabKey,
  MiniAppPickerTargetList,
} from "./miniApp/identities";
import type {
  MiniAppActiveSessionCounts,
  MiniAppCapabilityDetailItem,
  MiniAppCapabilityStatus,
} from "./miniApp/status";
import type { MiniAppTabKey } from "./miniApp/ui";
import type { MiniAppConfigFileName } from "./miniAppConfigs";

/** 服务端英文状态码映射为多语言提示时的可选插值参数。 */
export interface MiniAppServerNoticeParams {
  /** 切换后的全局情绪名称（仅 `MOOD_SWITCHED` 使用）。 */
  readonly mood?: string | null;
  /** 群功能键（仅群功能开关状态码使用）。 */
  readonly feature?: MiniAppFeatureKey;
  /** 未就绪的配置文件名（仅 `FEATURE_CONFIG_NOT_READY` 使用）。 */
  readonly configFile?: string;
  /** 目标身份 ID（仅白名单/黑名单/权限状态码使用）。 */
  readonly id?: number;
  /** 单个白名单权限键（仅 `PERMISSION_UPDATED` / `PERMISSION_UNCHANGED` 使用）。 */
  readonly key?: WhitelistPermissionKey;
  /** 单个白名单权限布尔值（仅 `PERMISSION_UPDATED` / `PERMISSION_UNCHANGED` 使用）。 */
  readonly value?: boolean;
  /** 磁盘持久化是否已完成（仅黑名单状态码使用）。 */
  readonly persisted?: boolean;
  /** 跨群成功处置的受管群数量（仅黑名单状态码使用）。 */
  readonly affectedChats?: number;
  /** 受管管理员群总数量（仅黑名单状态码使用）。 */
  readonly totalChats?: number;
  /** 原生选择器目标名单类型（仅 `PICKER_IMPORT_*` 使用）。 */
  readonly targetList?: MiniAppPickerTargetList;
  /** 原生选择器新加入数量（仅 `PICKER_IMPORT_*` 使用）。 */
  readonly addedCount?: number;
  /** 原生选择器跳过数量（仅 `PICKER_IMPORT_*` 使用）。 */
  readonly skippedCount?: number;
  /** 原生选择器重复数量（仅 `PICKER_IMPORT_*` 使用）。 */
  readonly duplicateCount?: number;
  /** 图库图片文件名（仅 `GALLERY_*` 使用）。 */
  readonly fileName?: string;
  /** 图片像素宽度（仅 `GALLERY_INVALID_DIMENSIONS` 使用）。 */
  readonly width?: number;
  /** 图片像素高度（仅 `GALLERY_INVALID_DIMENSIONS` 使用）。 */
  readonly height?: number;
  /** 剩余可尝试次数（仅 `INVALID_PASSWORD` / `INVALID_TOTP_CODE` 使用）。 */
  readonly remainingAttempts?: number;
  /** 剩余锁定分钟数（仅 `PASSWORD_LOCKED` 使用）。 */
  readonly remainingMinutes?: number;
  /** 批量踢人回溯小时数（仅 `BATCH_KICK_*` 使用）。 */
  readonly hours?: number;
  /** 批量踢人回溯窗口命中的入群记录条数（仅 `BATCH_KICK_*` 使用）。 */
  readonly recordCount?: number;
  /** 配置语法解析、结构校验或服务重启失败时的详细错误原因（仅配置编辑状态码使用）。 */
  readonly errorDetail?: string;
  /** 广告包黑名单种类（`"sticker"` 或 `"emoji"`，仅 `AD_BLACKLIST_*` 状态码使用）。 */
  readonly kind?: MiniAppAdBlacklistKind;
  /** Telegram 贴纸包或自定义表情包 short name（仅 `AD_BLACKLIST_*` 状态码使用）。 */
  readonly pack?: string;
  /** 内存与实时拦截集合是否已发生实际变更（仅 `AD_BLACKLIST_*` 状态码使用）。 */
  readonly changed?: boolean;
}

/** 内容黑名单管理页面（贴纸包 / 自定义表情包）的多语言文案结构。 */
export interface MiniAppAdBlacklistsTranslations {
  readonly stickerTab: string;
  readonly emojiTab: string;
  readonly refreshButton: string;
  readonly searchPlaceholder: string;
  readonly searchClearAria: string;
  readonly addFoldButton: string;
  readonly addInputPlaceholder: string;
  readonly addButton: string;
  readonly addingButton: string;
  readonly invalidPackNotice: string;
  readonly noticeBannerTitle: string;
  readonly duplicateBannerTitle: string;
  readonly dismissNoticeAria: string;
  readonly previewPackButtonTitle: (kind: MiniAppAdBlacklistKind) => string;
  readonly previewCountBadge: (count: number) => string;
  readonly previewStickerTypeLabel: (
    stickerType: MiniAppAdBlacklistStickerSetType
  ) => string;
  readonly previewLoadMoreButton: (shown: number, total: number) => string;
  readonly previewLoadingMoreButton: string;
  readonly previewRetryButton: string;
  readonly previewCopyLinkButton: string;
  readonly previewLinkCopiedToast: string;
  readonly previewCopyFailedToast: string;
  readonly previewOpenTelegramButton: string;
  readonly previewCloseButton: string;
  readonly previewEmptyHint: string;
  readonly previewAnimatedTag: string;
  readonly previewVideoTag: string;
  readonly removeButton: string;
  readonly confirmRemovePack: (kind: MiniAppAdBlacklistKind, pack: string) => string;
  readonly emptySearchHint: (query: string) => string;
  readonly emptyListHint: (kind: MiniAppAdBlacklistKind) => string;
}

/** 配置编辑页面（动态配置 / 静态配置 / JSON 代码高亮编辑器）的多语言文案结构。 */
export interface MiniAppConfigsTranslations {
  readonly dynamicTab: string;
  readonly staticTab: string;
  readonly refreshButton: string;
  readonly fileSelectorAria: string;
  readonly fileExistsBadge: string;
  readonly fileMissingBadge: string;
  readonly dirtyBadge: string;
  readonly missingFileHint: (fileName: string) => string;
  readonly editorAriaLabel: (fileName: string) => string;
  readonly editorPlaceholder: string;
  readonly lineStatsText: (lineCount: number, byteLength: number) => string;
  readonly syntaxValidBadge: string;
  readonly syntaxErrorBadge: (line: number, column: number) => string;
  readonly syntaxErrorDetail: (line: number, column: number, reason: string) => string;
  readonly emptyJsonError: string;
  readonly contentTooLargeError: (maxBytes: number) => string;
  readonly errorBannerTitle: string;
  readonly formatButton: string;
  readonly resetButton: string;
  readonly saveButton: string;
  readonly confirmDiscardChanges: (fileName: string) => string;
  readonly confirmRestartAfterSave: (fileName: string) => string;
  readonly restartConfirmCancelButton: string;
  readonly restartConfirmAcceptButton: string;
  readonly fileDescriptions: Readonly<Record<MiniAppConfigFileName, string>>;
}

/** 受管群管理、目标清单与批量清理页面的多语言文案结构。 */
export interface MiniAppChatsTranslations {
  readonly sectionTitle: (count: number) => string;
  readonly refreshButton: string;
  readonly emptyChatsHint: string;
  readonly lockdownBadge: string;
  readonly chatCardMeta: (chatId: number, hotCount: number, qaCount: number) => string;
  readonly detailSectionTitle: string;
  readonly viewMessagesButton: string;
  readonly targetsMenuButton: string;
  readonly targetsKindLabel: Readonly<Record<MiniAppChatTargetKind, string>>;
  readonly targetsModalSubtitle: (
    chatTitle: string,
    count: number,
    maxCount: number
  ) => string;
  readonly targetsCloseButton: string;
  readonly targetsRefreshButton: string;
  readonly qaOpenEditorButton: string;
  readonly qaCancelEditButton: string;
  readonly qaQuestionLabel: string;
  readonly qaQuestionPlaceholder: (maxChars: number) => string;
  /** 「填入编辑」后问题被改动时，提示保存将新增另一条问答对、原问答对保留（参数为截短后的原问题）。 */
  readonly qaRenameKeepsOriginalHint: (original: string) => string;
  readonly qaAnswerLabel: string;
  readonly qaAnswerPlaceholder: (maxChars: number) => string;
  readonly qaSaveButton: string;
  readonly qaSavingButton: string;
  readonly qaEditButton: string;
  readonly qaDeleteButton: string;
  readonly confirmDeleteQa: (q: string) => string;
  readonly qaEmptyHint: string;
  readonly deleteTargetInputPlaceholder: string;
  readonly deleteTargetAddButton: string;
  readonly deleteTargetAddingButton: string;
  readonly deleteTargetRemoveButton: string;
  readonly confirmRemoveDeleteTarget: (displayName: string, id: number) => string;
  readonly deleteTargetEmptyHint: string;
  readonly translateTargetInputPlaceholder: string;
  readonly translateLanguageLabels: Readonly<Record<MiniAppTranslateLanguage, string>>;
  readonly translateTargetAddButton: string;
  readonly translateTargetAddingButton: string;
  readonly translateTargetRemoveButton: string;
  readonly confirmRemoveTranslateTarget: (displayName: string, id: number) => string;
  readonly translateTargetEmptyHint: string;
  readonly closeDetailButton: string;
  readonly botPermProbing: string;
  readonly botPermNone: string;
  readonly botPermGrantedTitle: (count: number) => string;
  readonly botPermLabel: (rawLabel: string) => string;
  readonly detailStatsLine: (detail: Readonly<MiniAppChatDetail>) => string;
  readonly joinCleanSectionTitle: string;
  readonly batchKickRunningBadge: string;
  readonly windowJoinedLabel: string;
  readonly windowJoinedSub: (hours: number) => string;
  readonly windowJoinedValue: (count: number) => string;
  readonly batchKickWindowLabel: string;
  readonly batchKickHourPill: (hours: number) => string;
  readonly batchKickDecreaseAria: string;
  readonly batchKickIncreaseAria: string;
  readonly batchKickTriggerButton: (hours: number) => string;
  readonly batchKickRunningButton: string;
  readonly batchKickCompletedSummary: (
    completion: Readonly<MiniAppBatchKickCompletion>
  ) => string;
  readonly confirmBatchKick: (hours: number) => string;
  readonly featuresSectionTitle: string;
  readonly confirmDisableInit: string;
  readonly featureMeta: Readonly<Record<MiniAppFeatureKey, Readonly<MiniAppFeatureDisplayMeta>>>;
}

/** Mini App 界面三语言（中/日/英）杂鱼语气文案结构定义。 */
export interface MiniAppTranslations {
  readonly languageLabel: string;
  readonly languageMenuAria: string;
  readonly appTitle: string;
  readonly superAdminBadge: string;
  readonly lockButton: string;
  readonly lockSessionToast: string;
  readonly sessionExpiredToast: string;
  readonly toastCloseAria: string;
  readonly themeLightLabel: string;
  readonly themeDarkLabel: string;
  readonly sidebarTitle: string;
  readonly sidebarSubtitle: string;
  readonly sidebarOpenAria: string;
  readonly sidebarCloseAria: string;
  readonly sidebarFooterHint: string;
  readonly tabs: Readonly<Record<MiniAppTabKey, string>>;
  readonly tabDescriptions: Readonly<Record<MiniAppTabKey, string>>;
  /** 将后端返回的英文状态码字串映射为当前语言的提示文案；未知文本原样返回。 */
  readonly serverNotice: (
    code: string,
    params?: Readonly<MiniAppServerNoticeParams>
  ) => string;

  readonly gate: Readonly<{
    readonly deniedTitle: string;
    readonly deniedDescription: string;
    readonly deniedNodeClientSub: string;
    readonly deniedNodeClientTitle: string;
    readonly deniedNodeClientState: string;
    readonly deniedNodeGatewaySub: string;
    readonly deniedNodeGatewayTitle: string;
    readonly deniedNodeGatewayState: (status: number) => string;
    readonly deniedNodeOriginSub: string;
    readonly deniedNodeOriginState: string;
    readonly deniedWhatHappenedTitle: string;
    readonly deniedWhatHappenedDesc: string;
    readonly deniedPolicyDetailLabel: (code: string) => string;
    readonly deniedPolicyReason: (
      code: string,
      fallbackError: string,
      params?: Readonly<MiniAppServerNoticeParams>
    ) => string;
    readonly deniedWhatCanIDoTitle: string;
    readonly deniedWhatCanIDoDesc: string;
    readonly passwordBadge: string;
    readonly passwordTitle: string;
    readonly passwordSubtitle: string;
    readonly passwordPlaceholder: string;
    readonly passwordEmptyHint: string;
    readonly passwordSubmitButton: string;
    readonly totpBadge: string;
    readonly totpTitle: string;
    readonly totpSubtitle: string;
    readonly totpPlaceholder: string;
    readonly totpEmptyHint: string;
    readonly totpSubmitButton: string;
    readonly unlockedToast: string;
  }>;

  readonly totp: Readonly<{
    readonly sectionTitle: string;
    readonly enabledBadge: string;
    readonly disabledBadge: string;
    readonly statusDescEnabled: (maskedSecret: string, updatedAtText: string) => string;
    readonly statusDescDisabled: string;
    readonly addButton: string;
    readonly modifyButton: string;
    readonly deleteButton: string;
    readonly qrGuideText: string;
    readonly secretLabel: string;
    readonly codePlaceholder: string;
    readonly verifyEnableButton: string;
    readonly cancelSetupButton: string;
    readonly confirmDeleteTotp: string;
  }>;

  readonly pagination: Readonly<{
    readonly summary: (total: number, page: number, totalPages: number) => string;
    readonly pageSizeOption: (size: number) => string;
    readonly firstPageAria: string;
    readonly prevPageAria: string;
    readonly nextPageAria: string;
    readonly lastPageAria: string;
  }>;

  readonly confirmDialog: Readonly<{
    readonly title: string;
    readonly confirmButton: string;
    readonly cancelButton: string;
  }>;

  readonly status: Readonly<{
    readonly loadingText: string;
    readonly uptimeLabel: string;
    readonly updatedAtSub: (timeText: string) => string;
    readonly cpuLoadLabel: string;
    readonly cpuLoadSub: string;
    readonly memoryCurrentLabel: string;
    readonly memoryPeakLabel: string;
    readonly memoryHeapLabel: string;
    readonly memoryProcessUsedLabel: string;
    readonly memoryOtherUsedLabel: string;
    readonly memoryTotalUsedLabel: string;
    readonly managedChatsLabel: string;
    readonly managedChatsSub: (whitelistCount: number, blocklistCount: number) => readonly [string, string];
    readonly activeSessionsLabel: string;
    readonly activeSessionsSub: (
      sessions: Readonly<MiniAppActiveSessionCounts>
    ) => readonly [string, string, string, string];
    readonly outboundGateLabel: string;
    readonly outboundGateSub: (retryWaiting: number, retryQueueMax: number) => string;
    readonly capabilitiesSectionTitle: string;
    readonly capabilityReadyBadge: string;
    readonly capabilityMissingBadge: string;
    readonly capabilityItemCount: (count: number) => string;
    readonly moodCurrentLabel: string;
    readonly moodCurrentActiveBadge: string;
    readonly moodUnavailableText: string;
    readonly moodSwitchButton: string;
    readonly capabilityLabel: (capability: Readonly<MiniAppCapabilityStatus>) => string;
    readonly capabilityItem: (
      item: Readonly<MiniAppCapabilityDetailItem>
    ) => Readonly<MiniAppCapabilityDetailItem>;
  }>;

  readonly chats: Readonly<MiniAppChatsTranslations>;

  readonly messages: Readonly<{
    readonly backButton: string;
    readonly refreshButton: string;
    readonly headerTitle: (title: string, total: number, maxCapacity: number) => string;
    readonly headerMeta: (chatId: number) => string;
    readonly emptyHint: string;
    readonly replyBadge: (name: string, preview: string) => string;
    readonly forwardBadge: (from: string) => string;
    readonly emptyMediaPlaceholder: string;
  }>;

  readonly identities: Readonly<{
    readonly whitelistTab: string;
    readonly blocklistTab: string;
    readonly searchPlaceholder: string;
    readonly searchClearAria: string;
    readonly addFoldButton: string;
    readonly addModes: Readonly<Record<MiniAppIdentityAddMode, string>>;
    readonly addModeDescriptions: Readonly<Record<MiniAppIdentityAddMode, string>>;
    readonly idInputPlaceholder: string;
    readonly idConfirmButton: string;
    readonly idCancelButton: string;
    readonly invalidIdToast: string;
    readonly duplicateToast: (idText: string, subTab: MiniAppIdentitySubTabKey) => string;
    readonly duplicateBannerTitle: string;
    readonly pickerUnsupportedHint: string;
    readonly pickerCancelledToast: string;
    readonly pickerWaitingToast: string;
    readonly pickerTimeoutToast: string;
    readonly emptySearchHint: (query: string) => string;
    readonly emptyListHint: (subTab: MiniAppIdentitySubTabKey) => string;
    readonly channelBadge: string;
    readonly userBadge: string;
    readonly blockedAtText: (timeText: string) => string;
    readonly enabledPermCountText: (enabledCount: number, totalCount: number) => string;
    readonly configurePermButton: string;
    readonly removeWhitelistButton: string;
    readonly removeBlocklistButton: string;
    readonly confirmRemoveWhitelist: (displayName: string, id: number) => string;
    readonly confirmRemoveBlocklist: (displayName: string, id: number) => string;
  }>;

  readonly permissionDrawer: Readonly<{
    readonly title: (displayName: string) => string;
    readonly subtitle: (id: number, isChannel: boolean) => string;
    readonly enableAllButton: string;
    readonly closeButton: string;
    readonly labels: Readonly<Record<WhitelistPermissionKey, string>>;
    /**
     * 各权限的说明文案。Mini App 界面固定使用雌小鬼（teasing）语气，不随 bot 的 `atmosphere` 配置切换；
     * zh 文案与服务端 teasing 版 `WHITELIST_PERMISSION_HELP` 逐字一致（test/mini-app-frontend/frontendParity.test.ts 核对）。
     */
    readonly descriptions: Readonly<Record<WhitelistPermissionKey, string>>;
  }>;

  readonly gallery: Readonly<{
    readonly sectionTitle: string;
    readonly refreshButton: string;
    readonly uploadingButton: string;
    readonly uploadButton: string;
    readonly directoryMissingText: (directory: string) => string;
    readonly previewTitle: (shortName: string) => string;
    readonly downloadButton: string;
    readonly downloadingButton: string;
    readonly downloadedToast: (fileName: string) => string;
    readonly deleteButton: string;
    readonly deletingButton: string;
    readonly closePreviewButton: string;
    readonly confirmDeleteImage: (fileName: string) => string;
    readonly deletedToast: (fileName: string) => string;
    readonly emptyMissingDirHint: string;
    readonly emptyGalleryHint: string;
  }>;

  readonly configs: Readonly<MiniAppConfigsTranslations>;
  readonly adBlacklists: Readonly<MiniAppAdBlacklistsTranslations>;
}
