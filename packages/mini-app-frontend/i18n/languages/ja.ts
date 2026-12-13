import type { MiniAppIdentitySubTabKey } from "../../types/miniApp/identities";
import type {
  MiniAppActiveSessionCounts,
  MiniAppCapabilityDetailItem,
  MiniAppCapabilityStatus,
} from "../../types/miniApp/status";
import type {
  MiniAppServerNoticeParams,
  MiniAppTranslations,
} from "../../types/miniAppI18n";
import { getJaAdBlacklistsTranslations } from "../adBlacklists/ja";
import { getJaChatsTranslations } from "../chats/ja";
import { getJaConfigsTranslations } from "../configs/ja";
import { formatJaServerNotice } from "./jaServerNotice";

/**
 * 返回日文（雑魚♡语气）的 Mini App 界面文案字典。
 *
 * @returns 日文界面文案对象
 */
export function getJaTranslations(): Readonly<MiniAppTranslations> {
  const capabilityLabels: Readonly<Record<string, string>> = {
    agent: "Agent 能力",
    aiChat: "AI チャット＆マルチモーダル",
    translate: "自動翻訳エンジン",
    adDetect: "AI 広告検知",
    stickers: "ステッカーパック",
    mood: "AI 感情プール",
    cron: "定期配信タスク",
    hImage: "ランダムえっち図鑑 (/h_image)",
  };
  return {
    languageLabel: "日本語",
    languageMenuAria: "表示言語を切り替え",
    appTitle: "雑魚コンソール♡",
    superAdminBadge: "SuperAdmin",
    lockButton: "ロック",
    lockSessionToast: "ふん、うっかり屋の雑魚のためにセッションをロックしてあげたわよ♡",
    sessionExpiredToast: "雑魚、45分のセッションが切れたわよ。大人しくパスワードを入れ直しなさい！",
    toastCloseAria: "通知を閉じる",
    themeLightLabel: "ライト",
    themeDarkLabel: "ダーク",
    sidebarTitle: "ナビメニュー",
    sidebarSubtitle: "雑魚はどのモジュールを覗きたいの？",
    sidebarOpenAria: "サイドバーメニューを開く",
    sidebarCloseAria: "サイドバーメニューを閉じる",
    sidebarFooterHint: "天才のアタシが24時間システムを監視してあげてるんだから感謝しなさい♡",
    tabs: {
      status: "ステータス",
      chats: "管理グループ",
      identities: "権限管理",
      configs: "設定編集",
      adBlacklists: "内容ブラックリスト",
      gallery: "えっち図鑑",
      totp: "認証システム",
    },
    tabDescriptions: {
      status: "CPU・メモリ・送信制御と稼働状態",
      chats: "/init 群スイッチと直近256件発言",
      identities: "白黒リストと18項目の権限管理",
      configs: "動的ホットリロードと静的 JSON 設定編集",
      adBlacklists: "ステッカー＆カスタム絵文字の内容ブラックリスト",
      gallery: "/h_image プレビュー・追加・削除",
      totp: "Google 認証システム (TOTP) の登録・変更・削除",
    },
    serverNotice: formatJaServerNotice,
    gate: {
      deniedTitle: "アクセス拒否よ、雑魚♡",
      deniedDescription:
        "ふん、外部ブラウザや未承認クライアントからこのコンソールを覗く権限なんてないわよ、雑魚。",
      deniedNodeClientSub: "クライアント",
      deniedNodeClientTitle: "雑魚のブラウザ",
      deniedNodeClientState: "稼働中",
      deniedNodeGatewaySub: "アクセスゲートウェイ",
      deniedNodeGatewayTitle: "認証ガード",
      deniedNodeGatewayState: (status: number): string => `${status} 拒否`,
      deniedNodeOriginSub: "オリジンサービス",
      deniedNodeOriginState: "保護中",
      deniedWhatHappenedTitle: "何が起きたの、雑魚？",
      deniedWhatHappenedDesc:
        "このエンドポイントは厳格な Telegram WebApp 署名検証と管理者アクセス制御を強制しているわ。雑魚が送ったリクエストはポリシー検証を通らなかったから、そのまま蹴り返してあげたわよ。",
      deniedPolicyDetailLabel: (code: string): string => `ポリシー詳細 (${code})`,
      deniedPolicyReason: (
        code: string,
        fallbackError: string,
        params?: Readonly<MiniAppServerNoticeParams>
      ): string => {
        const upper: string = code.toUpperCase();
        const byCode: string = formatJaServerNotice(upper, params);
        if (byCode !== upper) return byCode;
        return formatJaServerNotice(fallbackError || code, params);
      },
      deniedWhatCanIDoTitle: "雑魚はどうすればいいの？",
      deniedWhatCanIDoDesc:
        "Telegram 以外からの直接 HTTP アクセスは禁止よ。もし本当にスーパー管理者なら、大人しく Telegram で Bot との個別チャットを開いて App ボタンからアクセスパスワードを入力しなさい、雑魚。",
      passwordBadge: "二次パスワード認証",
      passwordTitle: "合言葉を出せ、雑魚",
      passwordSubtitle:
        "Telegram の署名はギリギリ合格ね。次はコンソール用アクセスパスワードを入れて45分セッションを解除しなさい（3回間違えたら30分ロックよ）。",
      passwordPlaceholder: "ほら、間違えずにパスワードを入力しなさい雑魚…",
      passwordEmptyHint: "マヌケな雑魚、空欄のまま突破できると思ったの？",
      passwordSubmitButton: "ロック解除",
      totpBadge: "Google 認証システム",
      totpTitle: "6桁コードを出せ、雑魚",
      totpSubtitle:
        "Google Authenticator が優先有効化されているわ。現在の6桁ワンタイムコードを入力して45分セッションを解除しなさい（3回失敗で30分ロックよ）。",
      totpPlaceholder: "6桁の認証コードを入力しなさい雑魚…",
      totpEmptyHint: "マヌケな雑魚、6桁の数字コードをちゃんと入力しなさい！",
      totpSubmitButton: "コード照合して解除",
      unlockedToast: "ふん、まあ合格ね。45分間だけ使わせてあげるわ♡",
    },
    totp: {
      sectionTitle: "Google Authenticator 認証",
      enabledBadge: "優先認証 ON",
      disabledBadge: "未設定 (パスワード認証)",
      statusDescEnabled: (maskedSecret: string, updatedAtText: string): string =>
        `現在の認証シークレット：${maskedSecret} · ${updatedAtText} 更新（ログイン時は認証器を優先）`,
      statusDescDisabled:
        "Google 認証システムは未登録よ（現在はパスワード認証）。このコンソールからのみQRコードを生成して1つだけ登録できるわ。",
      addButton: "認証器を追加",
      modifyButton: "認証器を変更",
      deleteButton: "認証器を削除",
      qrGuideText:
        "Google Authenticator で下のQRコードをスキャン（または Base32 キーを手入力）し、6桁コードを入力して有効化しなさい：",
      secretLabel: "Base32 キー：",
      codePlaceholder: "6桁の確認コードを入力…",
      verifyEnableButton: "確認して保存",
      cancelSetupButton: "キャンセル",
      confirmDeleteTotp:
        "雑魚、本当に Google Authenticator 認証器を削除するの？削除後はアクセスパスワード認証に戻るわよ！",
    },
    pagination: {
      summary: (total: number, page: number, totalPages: number): string =>
        `全 ${total} 件 · ${page}/${totalPages} ページ`,
      pageSizeOption: (size: number): string => `${size}/頁`,
      firstPageAria: "先頭",
      prevPageAria: "前へ",
      nextPageAria: "次へ",
      lastPageAria: "末尾",
    },
    confirmDialog: {
      title: "最終確認よ、雑魚",
      confirmButton: "実行する",
      cancelButton: "やっぱりやめる",
    },
    status: {
      loadingText: "ステータスを読み込み中…",
      uptimeLabel: "プロセス稼働時間",
      updatedAtSub: (timeText: string): string => `${timeText} 更新`,
      cpuLoadLabel: "CPU 平均負荷",
      cpuLoadSub: "平滑サンプリング",
      memoryCurrentLabel: "現在メモリ",
      memoryPeakLabel: "ピークメモリ",
      memoryHeapLabel: "JS ヒープ",
      memoryProcessUsedLabel: "当プロセス使用",
      memoryOtherUsedLabel: "他プロセス使用",
      memoryTotalUsedLabel: "合計使用",
      managedChatsLabel: "/init 済み管理群",
      managedChatsSub: (whitelistCount: number, blocklistCount: number): readonly [string, string] => [
        `白リスト ${whitelistCount}`,
        `黒リスト ${blocklistCount}`,
      ],
      activeSessionsLabel: "進行中セッション",
      activeSessionsSub: (
        sessions: Readonly<MiniAppActiveSessionCounts>
      ): readonly [string, string, string, string] => [
        `猿轡 ${sessions.gag}`,
        `嫁ガチャ ${sessions.wed}`,
        `認証 ${sessions.verify}`,
        `QA ${sessions.qaSet}`,
      ],
      outboundGateLabel: "Telegram 送信ゲート",
      outboundGateSub: (retryWaiting: number, retryQueueMax: number): string =>
        `再送キュー ${retryWaiting}/${retryQueueMax}`,
      capabilitiesSectionTitle: "機能設定とサブシステム準備状態",
      capabilityReadyBadge: "準備完了",
      capabilityMissingBadge: "未設定",
      capabilityItemCount: (count: number): string => `${count} 項目`,
      moodCurrentLabel: "現在の感情",
      moodCurrentActiveBadge: "現在有効",
      moodUnavailableText: "未稼働 (AI Worker 停止中)",
      moodSwitchButton: "感情切替",
      capabilityLabel: (capability: Readonly<MiniAppCapabilityStatus>): string =>
        capabilityLabels[capability.key] ?? capability.label,
      capabilityItem: (
        item: Readonly<MiniAppCapabilityDetailItem>
      ): Readonly<MiniAppCapabilityDetailItem> => {
        if (item.label === "广告检测 ad_detect") {
          return { label: "広告検知 ad_detect", value: item.value, sub: item.sub };
        }
        if (item.label === "图库服务") {
          return {
            label: "図鑑サービス",
            value: "/h_image 抽選とパネル管理に対応",
            sub: "SHA-256 重複排除ストレージ",
          };
        }
        if (item.label === "运行状态") {
          return {
            label: "稼働状態",
            value: "未準備",
            sub: "必須設定が不足",
          };
        }
        if (item.label === "翻译服务") {
          return {
            label: "翻訳サービス",
            value: item.value,
            sub: "有効",
          };
        }
        if (item.label === "检测模型") {
          return {
            label: "検知モデル",
            value: item.value,
            sub: item.sub,
          };
        }
        if (item.label === "对话 text") {
          return { label: "会話 text", value: item.value, sub: item.sub };
        }
        if (item.label === "摘要 summary") {
          return { label: "要約 summary", value: item.value, sub: item.sub };
        }
        if (item.label === "多模态 media") {
          return { label: "マルチモーダル media", value: item.value, sub: item.sub };
        }
        if (item.label === "生图 image") {
          return { label: "画像生成 image", value: item.value, sub: item.sub };
        }
        if (item.label === "语音 tts") {
          return {
            label: "音声 tts",
            value: item.value,
            sub: item.sub?.replace("音色 ", "ボイス "),
          };
        }
        if (item.label === "搜索 search") {
          return {
            label: "検索 search",
            value: item.value,
            sub: item.sub
              ?.replace("限 ", "上限 ")
              .replace(" 次/轮", " 回/ターン"),
          };
        }
        if (item.label.startsWith("贴纸包 #")) {
          return {
            label: item.label.replace("贴纸包 #", "ステッカー #"),
            value: item.value,
            sub: item.sub,
          };
        }
        if (item.label === "贴纸包") {
          return { label: "ステッカー", value: "未読込", sub: item.sub };
        }
        if (item.label === "情绪池") {
          return { label: "感情プール", value: "未読込", sub: item.sub };
        }
        if (item.value.startsWith("权重 ")) {
          return {
            label: item.label,
            value: item.value.replace("权重 ", "重み "),
            sub: item.sub,
          };
        }
        if (item.label === "定时任务") {
          return {
            label: "定期タスク",
            value: item.value === "未加载" ? "未読込" : "設定済みタスクなし",
            sub: item.sub,
          };
        }
        if (item.sub !== undefined) {
          return {
            label: item.label,
            value: item.value,
            sub: item.sub
              .replace("全部受管群", "全管理グループ")
              .replace(/排除 (\d+) 群/u, "$1 群を除外")
              .replace(/(\d+) 个指定会话/u, "$1 個の指定チャット"),
          };
        }
        return item;
      },
    },
    chats: getJaChatsTranslations(),
    messages: {
      backButton: "詳細へ戻る",
      refreshButton: "更新",
      headerTitle: (title: string, total: number, maxCapacity: number): string =>
        `${title} · 直近発言 (${total}/${maxCapacity})`,
      headerMeta: (chatId: number): string =>
        `群 ID: ${chatId} · ホットバッファの最新256件だけ見せてあげる（圧縮記憶は秘密よ）`,
      emptyHint: "このグループのホットバッファは空っぽよ、雑魚",
      replyBadge: (name: string, preview: string): string =>
        `${name} への返信${preview.length > 0 ? `: ${preview}` : ""}`,
      forwardBadge: (from: string): string => `${from} から転送`,
      emptyMediaPlaceholder: "(テキストなしメディア)",
    },
    identities: {
      whitelistTab: "権限",
      blocklistTab: "ブラックリスト",
      searchPlaceholder: "はっきり書きなさい",
      searchClearAria: "検索語をクリア",
      addFoldButton: "ユーザー追加",
      addModes: {
        id: "ID 指定で追加",
        users: "連絡先から選択",
        channel: "チャンネルから選択",
      },
      addModeDescriptions: {
        id: "ユーザーの正整数 ID または -100... のチャンネル ID を直接入力",
        users: "Telegram ネイティブの連絡先ピッカーで友達を複数選択",
        channel: "Telegram ネイティブのチャンネルピッカーでチャンネルを選択",
      },
      idInputPlaceholder: "早く書きなさい、雑魚",
      idConfirmButton: "追加する",
      idCancelButton: "閉じる",
      invalidIdToast: "マヌケな雑魚、0以外の整数 ID をちゃんと入力しなさい（例: 123456789 / -1001234567890）！",
      duplicateToast: (idText: string, subTab: MiniAppIdentitySubTabKey): string =>
        `マヌケな雑魚、${idText} はとっくに${subTab === "whitelist" ? "ホワイトリスト" : "ブラックリスト"}に入ってるわよ！重複追加はダメ！`,
      duplicateBannerTitle: "重複追加ブロック",
      pickerUnsupportedHint:
        "雑魚の今の環境は Telegram.WebApp.requestChat 非対応よ。Telegram アプリから開くか「ID 指定で追加」を使いなさい",
      pickerWaitingToast: "Telegram の選択画面を出したわよ、早く選びなさい雑魚…",
      pickerCancelledToast: "ふん、選択を途中でキャンセルするなんて気まぐれな雑魚ね",
      pickerTimeoutToast: "選択結果がなかなか届かないわね、手動で更新してみなさい",
      emptySearchHint: (query: string): string =>
        `ちぇっ、「${query}」に一致する名前や ID は見つからないわよ。タイプミスじゃないの雑魚？`,
      emptyListHint: (subTab: MiniAppIdentitySubTabKey): string =>
        subTab === "whitelist"
          ? "ホワイトリストはまだ空っぽよ。右上の「ユーザー追加」から入れなさい雑魚♡"
          : "ブラックリストにはまだ誰もいないわ。右上の「ユーザー追加」から閉じ込めなさい♡",
      channelBadge: "CH",
      userBadge: "USER",
      blockedAtText: (timeText: string): string => `ブロック日時: ${timeText}`,
      enabledPermCountText: (enabledCount: number, totalCount: number): string =>
        `${enabledCount}/${totalCount} 個の権限が有効`,
      configurePermButton: "権限設定",
      removeWhitelistButton: "外す",
      removeBlocklistButton: "解除",
      confirmRemoveWhitelist: (displayName: string, id: number): string =>
        `雑魚、本当に ${displayName} (${id}) をホワイトリストから外すの？`,
      confirmRemoveBlocklist: (displayName: string, id: number): string =>
        `雑魚、本当に ${displayName} (${id}) をブラックリストから外して全管理群でBAN解除するの？`,
    },
    permissionDrawer: {
      title: (displayName: string): string => `${displayName} の権限スイッチ`,
      subtitle: (id: number, isChannel: boolean): string =>
        `ID: ${id} · ${isChannel ? "チャンネル" : "ユーザー"} · SQLite 即時保存`,
      enableAllButton: "全18項目を一括ON",
      closeButton: "閉じる",
      labels: {
        isCanMute: "/mute 手動ミュート",
        isCanUnMute: "/unmute ミュート解除",
        isCanGag: "/gag ボールギャグ装着",
        isCanViewBotStatus: "/bot_status 稼働状態の閲覧",
        isCanBlock: "/block enable ブラックリスト追加",
        isCanUnBlock: "/block disable ブラックリスト解除",
        isCanWhiteOther: "/white 他人のホワイトリスト追加",
        isCanSwitchMood: "/mood switch アタシの機嫌切替",
        isCanBypassAdDetection: "広告検知バイパス特権",
        isCanBypassFloodControl: "連投規制バイパス特権",
        isCanControllAIPermission: "/ai_chat スイッチ制御",
        isCanClearContext: "/clear_context AI 文脈クリア",
        isCanControllAdDetectPermission: "/ad_detect スイッチ制御",
        isCanControllFloodControlPermission: "/flood_control スイッチ制御",
        isCanControllTranslatePermission: "/translate スイッチ制御",
        isCanControllAntiRaidPermission: "/antiraid スイッチ制御",
        isCanControllQaPermission: "/qa キーワード応答管理",
        isCanAddHImage: "/h_image add えっち画像追加",
      },
      descriptions: {
        isCanMute: "このザコにも /mute で一般メンバーの口を一時的に塞ぐ権限をあげるわ、乱用しちゃダメよ♡",
        isCanUnMute: "このザコにも /unmute で一般メンバーの口を早めに解く権限をあげるわ、まあ多少は役に立つかもね♡",
        isCanGag: "このザコに /gag と /ungag でアタシへの @ メンション以外喋れなくする権限をあげるわ、変なことに使わないでよね♡",
        isCanViewBotStatus: "このザコに /bot_status で全体のモデル稼働、Telegram 送信状況、このグループの機能状態を見せるわ♡",
        isCanBlock: "このザコに /block enable で対象を永久ブラックリストに入れ、管理グループ全体からもBANさせる権限よ♡",
        isCanUnBlock: "このザコに /block disable で対象を永久ブラックリストから外し、全管理グループのBANを解く権限よ♡",
        isCanWhiteOther: "このザコに /white で他人にデフォルトのホワイトリスト権限を配らせるわ。メンバー削除や追加権限の付与は不可よ♡",
        isCanSwitchMood: "このザコに /mood switch でアタシの今の気分を引き直させるわ、アタシを疲れさせないでよね♡",
        isCanBypassAdDetection: "このIDには広告検知と自動処分をスルーしてあげる。アタシが見なかったことにしてやるから、広告ザコを入れないでよね♡",
        isCanBypassFloodControl: "このIDには連投カウントと自動ミュートをスルーしてあげる。押さえつけないから、荒らしザコに渡さないでよね♡",
        isCanControllAIPermission: "このザコに /ai_chat enable|disable で AI おしゃべりを切り替えさせるわ、変にいじらないでよ♡",
        isCanClearContext: "/clear_context でこのグループの AI 会話メモリをリセットすることを許可するわ。",
        isCanControllAdDetectPermission: "このザコに /ad_detect で広告検知の切り替えとステッカー・カスタム絵文字パックのブラックリスト管理をさせるわ、取りこぼしたらアンタのせいだからね♡",
        isCanControllFloodControlPermission: "このザコに /flood_control enable|disable で連投ミュートを切り替えさせるわ、勝手にカチカチしないでよ♡",
        isCanControllTranslatePermission: "このザコに /translate enable|disable で翻訳機能を切り替えさせるわ、このくらいわかるわよね♡",
        isCanControllAntiRaidPermission: "このザコに /antiraid enable|disable で入室認証と荒らし防衛ロックを切り替えさせるわ、切ったらゾンビが雪崩れ込むわよ♡",
        isCanControllQaPermission: "このザコに /qa set と /qa remove でグループの Q&A を編集させるわ、変な返事になってもアタシのせいにしないでよね♡",
        isCanAddHImage: "このザコに /h_image add で返信先の画像をアタシのランダム図鑑へ追加させるわ、変なもの混ぜないでよね♡",
      },
    },
    gallery: {
      sectionTitle: "えっち図鑑",
      refreshButton: "更新",
      uploadingButton: "登録中…",
      uploadButton: "画像を追加",
      directoryMissingText: (_directory: string): string =>
        "図鑑ストレージが未準備よ、自動作成はしないからね",
      previewTitle: (shortName: string): string => `プレビュー · ${shortName}`,
      downloadButton: "保存",
      downloadingButton: "保存中…",
      downloadedToast: (fileName: string): string =>
        `雑魚のために ${fileName} をダウンロードしてあげたわよ♡`,
      deleteButton: "削除",
      deletingButton: "削除中…",
      closePreviewButton: "閉じる",
      confirmDeleteImage: (fileName: string): string =>
        `雑魚、本当にこの画像 (${fileName}) を図鑑から完全に削除するの？元には戻せないわよ！`,
      deletedToast: (fileName: string): string =>
        `ふん、雑魚のために ${fileName} を図鑑から消してあげたわよ♡`,
      emptyMissingDirHint:
        "設定された画像ディレクトリがまだ存在しないわ。サーバーで作ってから出直しなさい雑魚",
      emptyGalleryHint:
        "図鑑に画像が1枚もないじゃない！右上の「画像を追加」から登録しなさい雑魚♡",
    },
    configs: getJaConfigsTranslations(),
    adBlacklists: getJaAdBlacklistsTranslations(),
  };
}
