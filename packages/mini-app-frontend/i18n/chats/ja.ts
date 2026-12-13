import type {
  MiniAppBatchKickCompletion,
  MiniAppChatDetail,
} from "../../types/miniApp/chats";
import type { MiniAppChatsTranslations } from "../../types/miniAppI18n";

/**
 * 返回日文（雑魚♡语气）的受管群管理与目标弹窗专属文案字典。
 *
 * @returns 日文受管群文案对象
 */
export function getJaChatsTranslations(): Readonly<MiniAppChatsTranslations> {
  return {
    sectionTitle: (count: number): string => `/init 有効な管理グループ (${count})`,
    refreshButton: "更新",
    emptyChatsHint:
      "ちぇっ、/init が有効なグループが1つもないじゃない。雑魚、グループで /init enable を撃ってきなさい♡",
    lockdownBadge: "封鎖クールダウン中",
    chatCardMeta: (chatId: number, hotCount: number, qaCount: number): string =>
      `ID: ${chatId} · 熱発言 ${hotCount} 件 · QA ${qaCount} 件`,
    detailSectionTitle: "設定・管理",
    viewMessagesButton: "発言を覗く",
    targetsMenuButton: "対象・QA",
    targetsKindLabel: {
      qa: "QAペア",
      deleteMessage: "自動削除対象",
      translate: "自動翻訳対象",
    },
    targetsModalSubtitle: (
      chatTitle: string,
      count: number,
      maxCount: number
    ): string => `${chatTitle} · 登録数 ${count}/${maxCount}`,
    targetsCloseButton: "閉じる",
    targetsRefreshButton: "更新",
    qaOpenEditorButton: "QAペアを追加・編集",
    qaCancelEditButton: "閉じる",
    qaQuestionLabel: "質問キーワード (Q)",
    qaQuestionPlaceholder: (maxChars: number): string =>
      `質問を入力（最大 ${maxChars} 文字、同一質問は上書き）…`,
    qaRenameKeepsOriginalHint: (original: string): string =>
      `質問を変えたから、保存すると別のQAペアとして追加されるわ。元の「${original}」は残るから、置き換えたいなら元のほうを削除しなさい。`,
    qaAnswerLabel: "自動回答 (A)",
    qaAnswerPlaceholder: (maxChars: number): string =>
      `回答を入力（最大 ${maxChars} 文字、コードブロック可）…`,
    qaSaveButton: "QAを保存",
    qaSavingButton: "保存中…",
    qaEditButton: "編集読込",
    qaDeleteButton: "削除",
    confirmDeleteQa: (q: string): string =>
      `雑魚♡、QAペア「${q}」を本当に削除するの？`,
    qaEmptyHint: "上のボタンからQAを追加しなさい♡",
    deleteTargetInputPlaceholder: "早く書きなさい、雑魚",
    deleteTargetAddButton: "削除対象を追加",
    deleteTargetAddingButton: "追加中…",
    deleteTargetRemoveButton: "解除",
    confirmRemoveDeleteTarget: (displayName: string, id: number): string =>
      `雑魚、本当に ${displayName} (${id}) を削除対象リストから外すの？`,
    deleteTargetEmptyHint: "上のボタンから削除対象を追加しなさい♡",
    translateTargetInputPlaceholder: "早く書きなさい、雑魚",
    translateLanguageLabels: {
      ja: "日本語 (ja)",
      cn: "中国語 (cn)",
      en: "英語 (en)",
      uk: "ウクライナ語 (uk)",
      ru: "ロシア語 (ru)",
    },
    translateTargetAddButton: "翻訳対象を追加",
    translateTargetAddingButton: "追加中…",
    translateTargetRemoveButton: "解除",
    confirmRemoveTranslateTarget: (displayName: string, id: number): string =>
      `雑魚、本当に ${displayName} (${id}) を翻訳対象リストから外すの？`,
    translateTargetEmptyHint: "要 /translate オン、最大 5 名♡",
    closeDetailButton: "閉じる",
    botPermProbing: "Bot 管理者権限：まだ未検出よ。グループで何かコマンドを撃ちなさい",
    botPermNone: "Bot 管理者権限：管理者権限が1つもないわよ、早く権限を付けなさい",
    botPermGrantedTitle: (count: number): string =>
      `保有している Bot 管理者権限 (${count} 項目)`,
    botPermLabel: (rawLabel: string): string => {
      const map: Readonly<Record<string, string>> = {
        管理员身份: "管理者権限",
        匿名身份: "匿名管理者",
        管理聊天: "チャット管理",
        删除消息: "メッセージ削除",
        管理视频聊天: "ビデオチャット管理",
        限制与封禁成员: "メンバー制限・BAN",
        任免管理员: "管理者の追加",
        修改聊天资料: "グループ情報変更",
        邀请用户: "ユーザー招待",
        管理成员标签: "メンバータグ管理",
        发布故事: "ストーリー投稿",
        编辑故事: "ストーリー編集",
        删除故事: "ストーリー削除",
        频道发布消息: "チャンネル投稿",
        编辑频道消息: "チャンネル編集",
        置顶消息: "メッセージ固定",
        管理论坛话题: "トピック管理",
        管理频道私信: "チャンネルDM管理",
      };
      return map[rawLabel] ?? rawLabel;
    },
    detailStatsLine: (detail: Readonly<MiniAppChatDetail>): string =>
      `群 ID: ${detail.chatId}`,
    joinCleanSectionTitle: "参加統計・一括整理",
    batchKickRunningBadge: "実行中",
    windowJoinedLabel: "時間枠内の参加",
    windowJoinedSub: (hours: number): string => `直近 ${hours} 時間の重複除外集計`,
    windowJoinedValue: (count: number): string => `${count} 人`,
    batchKickWindowLabel: "遡り整理ウィンドウ (1〜24 時間)",
    batchKickHourPill: (hours: number): string => `${hours} 時間`,
    batchKickDecreaseAria: "1時間減らす",
    batchKickIncreaseAria: "1時間増やす",
    batchKickTriggerButton: (hours: number): string =>
      `直近 ${hours} 時間の参加者を整理`,
    batchKickRunningButton: "バックグラウンドで一括整理中…",
    batchKickCompletedSummary: (c: Readonly<MiniAppBatchKickCompletion>): string =>
      `直近の整理完了 (${c.hours}h · ${c.scanned}/${c.recordCount} 件)：追放 ${c.kicked} · 退室済 ${c.absent} · 保護 ${c.protected} · BAN ${c.blocked} · 権限不足 ${c.forbidden} · 失敗 ${c.failed}${c.aborted ? "（中断）" : ""}`,
    confirmBatchKick: (hours: number): string =>
      `雑魚、直近 ${hours} 時間の参加記録から新規メンバーを一括整理して本当にいいの？`,
    featuresSectionTitle: "グループ機能スイッチ（即時同期）",
    confirmDisableInit:
      "雑魚、本当にこのグループの /init 総スイッチを切るの？実行中キャッシュが全部消えて一覧から外れるわよ！",
    featureMeta: {
      init: {
        label: "グループ管理総スイッチ (/init)",
        command: "/init",
        description: "オフにすると管理一覧から外してメモリ状態も綺麗に掃除するわよ",
      },
      aiChat: {
        label: "AI チャット＆記憶 (/ai_chat)",
        command: "/ai_chat",
        description: "アタシの AI 返信・ホット文脈バッファ・要約記憶を有効化するわ",
      },
      translation: {
        label: "自動翻訳 (/translate)",
        command: "/translate",
        description: "グループ全体の自動翻訳と特定メンバーの追尾翻訳を切り替えるわ",
      },
      adDetect: {
        label: "AI 広告検知 (/ad_detect)",
        command: "/ad_detect",
        description: "白リスト外の新規発言を広告判定して自動処置するわよ",
      },
      floodControl: {
        label: "連投スパム規制 (/flood_control)",
        command: "/flood_control",
        description: "短時間に騒ぎすぎる連投メンバーを自動でミュートにするわ",
      },
      antiRaid: {
        label: "入群レイド防衛 (/antiraid)",
        command: "/antiraid",
        description: "不審な大量入群を検知して自動で封鎖モードに入るわよ",
      },
      proxySend: {
        label: "個別チャット代送先 (/send)",
        command: "/send",
        description: "雑魚が個別チャットで /send した時の送信先グループにするわ",
      },
    },
  };
}
