import type { MiniAppFeatureKey } from "../../types/miniApp/chats";
import type { MiniAppServerNoticeParams } from "../../types/miniAppI18n";
import { formatJaAdBlacklistServerNotice } from "../adBlacklists/ja";
import { formatJaConfigServerNotice } from "../configs/ja";

/**
 * 将群功能键映射为日文短名称（供状态码插值文案复用）。
 *
 * @param feature 群功能键
 * @returns 日文功能短名
 */
function resolveJaFeatureShortName(feature: MiniAppFeatureKey): string {
  switch (feature) {
    case "init":
      return "グループ管理総スイッチ (/init)";
    case "aiChat":
      return "AI チャット (/ai_chat)";
    case "translation":
      return "自動翻訳 (/translate)";
    case "adDetect":
      return "広告検知 (/ad_detect)";
    case "floodControl":
      return "連投スパム規制 (/flood_control)";
    case "antiRaid":
      return "入群レイド防衛 (/antiraid)";
    case "proxySend":
      return "個別チャット代送先 (/send)";
  }
}

/**
 * 将服务端英文状态码映射为日文（雑魚♡语气）界面提示文案；未知文本原样返回。
 *
 * @param rawCode 服务端状态码或原始错误串
 * @param params 可选插值参数
 * @returns 本地化后的日文提示文本
 */
export function formatJaServerNotice(
  rawCode: string,
  params?: Readonly<MiniAppServerNoticeParams>
): string {
  const code: string = rawCode.replace(/^\[[A-Z0-9_]+\]\s*/u, "").trim();
  const idText: string = params?.id !== undefined ? String(params.id) : "";
  const featureLabel: string =
    params?.feature !== undefined ? resolveJaFeatureShortName(params.feature) : "この機能";
  const listLabel: string =
    params?.targetList === "blocklist"
      ? "ブラックリスト"
      : params?.targetList === "deleteMessage"
        ? "発言削除対象"
        : params?.targetList === "translate"
          ? "翻訳対象"
          : "ホワイトリスト";
  switch (code) {
    case "MISSING_INIT_DATA":
    case "MALFORMED_INIT_DATA":
    case "MISSING_HASH":
    case "MISSING_USER":
      return `Telegram WebApp initData の検証に失敗したわ（${code}）。外部ブラウザからの直アクセスは禁止よ、雑魚。`;
    case "INVALID_SIGNATURE":
      return `Telegram WebApp 署名の検証に失敗したわ（${code}）。偽造なんて無駄よ、雑魚。`;
    case "EXPIRED_AUTH_DATE":
      return `Telegram WebApp 署名の有効期限が切れているわ（${code}）。Telegram からもう一度パネルを開き直しなさい、雑魚。`;
    case "FORBIDDEN_USER":
      return "設定されたスーパー管理者しかこの Mini App には入れないわ。雑魚は触っちゃダメよ。";
    case "DIRECT_NAVIGATION_FORBIDDEN":
      return "ブラウザのアドレスバーから保護された画像や SVG リソースへ直接アクセスするのは禁止よ。";
    case "CROSS_SITE_FORBIDDEN":
      return `クロスサイトリクエストはブロックされたわ（${code}）。変な場所から呼び出さないでよね、雑魚。`;
    case "PASSWORD_REQUIRED":
      return "Mini App アクセスパスワードが未認証よ。先にパスワードを入力してロック解除しなさい、雑魚。";
    case "SESSION_EXPIRED":
      return "45分の認証セッションが期限切れか無効よ。もう一度パスワードを入力しなさい、雑魚。";
    case "PASSWORD_LOCKED":
      return `3回連続で間違えたから、スーパー管理者 ID は30分間ロックされたわ${params?.remainingMinutes !== undefined ? `（残り約 ${params.remainingMinutes} 分）` : ""}、雑魚。`;
    case "INVALID_PASSWORD":
      return `アクセスパスワードが違うわよ${params?.remainingAttempts !== undefined ? `、残り試行回数は ${params.remainingAttempts} 回` : ""}（3回連続失敗で30分ロックよ）、雑魚！`;
    case "INVALID_TOTP_CODE":
      return params?.remainingAttempts !== undefined
        ? `Google Authenticator の6桁コードが違うわよ、残り試行回数は ${params.remainingAttempts} 回（3回連続失敗で30分ロックよ）、雑魚！`
        : "6桁のワンタイムコードが正しくないわ。Google Authenticator に表示されているコードを確認しなさい、雑魚！";
    case "TOTP_SETUP_EXPIRED":
      return "登録待ちの QR コードが期限切れか存在しないわ。もう一度 QR コードを生成しなさい、雑魚。";
    case "TOTP_ENABLED":
      return "Google Authenticator 認証器を有効化したわよ、雑魚♡";
    case "TOTP_UPDATED":
      return "Google Authenticator 認証器を更新したわよ、雑魚♡";
    case "TOTP_DELETED":
      return "Google Authenticator 認証器を削除して、アクセスパスワード認証に戻したわよ。";
    case "MOOD_SWITCHED":
      return params?.mood
        ? `ふん、アタシの今の気分を「${params.mood}」に切り替えてあげたわよ♡`
        : "ふん、全体感情を切り替えてあげたわよ♡";
    case "MOOD_SWITCH_FAILED":
      return "ちぇっ、感情の切り替えに失敗したわ。AI Worker か感情設定がまだ準備できてないわよ♡";
    case "INVALID_CHAT_ID":
      return "無効なグループチャット ID よ。";
    case "CHAT_NOT_FOUND":
      return "このグループは /init が有効でないか存在しないわ。";
    case "INVALID_CHAT_FEATURE_PARAMS":
      return "リクエストパラメータが不正よ：有効な feature と真偽値 enabled が必要よ。";
    case "CHAT_NOT_INITIALIZED":
      return "このグループは現在 /init が無効で、管理リストから外れているわ。";
    case "CHAT_INIT_ALREADY_ENABLED":
      return "このグループは既に /init が有効になっているわ。";
    case "CHAT_INIT_DISABLED":
      return "グループの /init 総スイッチをオフにして管理リストから外したわ。";
    case "CHAT_INIT_DISABLED_TEARDOWN_FAILED":
      return "/init 総スイッチをオフにしたけれど、一部の実行状態クリーンアップに失敗したわ。";
    case "FEATURE_CONFIG_NOT_READY":
      return `${featureLabel} の設定が未準備${params?.configFile !== undefined ? ` (${params.configFile})` : ""}のため有効化できないわ。`;
    case "FEATURE_ENABLED":
      return `${featureLabel} をオンにしたわ。`;
    case "FEATURE_DISABLED":
      return `${featureLabel} をオフにしたわ。`;
    case "ANTI_RAID_DISABLED_TEARDOWN_FAILED":
      return "入群認証と荒らし対策はオフにしたけれど、開いている認証ウィンドウとプライベートモードの後片付けに失敗したわ。ログを確認して、あとでもう一度オフにして。";
    case "PROXY_SEND_ENABLED":
      return "このグループを個別チャット代送先 (/send) に設定したわ。";
    case "PROXY_SEND_DISABLED":
      return "このグループの個別チャット代送 (/send finish) を停止したわ。";
    case "INVALID_BATCH_KICK_PARAMS":
      return "パラメータが不正よ：1〜24 の整数時間 hours が必要よ。";
    case "CHAT_NOT_SUPERGROUP":
      return "/batch_kick 一括整理はスーパーグループ専用よ♡";
    case "CHAT_KIND_UNAVAILABLE":
      return "Telegram からこのグループがスーパーグループか確認できなかったわ。今回は処理せず終了したから後でやり直しなさい。";
    case "BATCH_KICK_RUNNING":
      return "このグループでは前回の一括整理がまだバックグラウンドで処理中よ、結果が出てからにしなさい♡";
    case "JOIN_LOG_UNAVAILABLE":
      return "参加ログを一時的に読み取れなかったわ。今回は処理せず終了したから後でやり直しなさい。";
    case "BATCH_KICK_EMPTY":
      return `直近 ${params?.hours ?? 1} 時間の新規参加記録はないわ、誰も蹴ってないしBANにも入れてないわよ♡`;
    case "BATCH_KICK_BUSY":
      return "バックグラウンドタスクが多すぎるわ、少し待ってからやり直しなさい♡";
    case "BATCH_KICK_ACCEPTED":
      return `ふん、直近 ${params?.hours ?? 1} 時間・計 ${params?.recordCount ?? 0} 件の参加記録の一括整理を受け付けたわ。完了したらグループに戦報を送るわよ♡`;
    case "INVALID_IDENTITY_PARAMS":
      return "パラメータが不正よ：0以外の安全な整数 id と真偽値 enabled が必要よ。";
    case "INVALID_IDENTITY_ID":
      return "マヌケな雑魚♡、ID の形式が間違ってるわよ（0以外の整数にしなさい）！";
    case "INVALID_PERMISSION_PARAMS":
      return "パラメータが不正よ：有効な権限キー key と真偽値 value が必要よ。";
    case "INVALID_PICKER_PARAMS":
      return "パラメータが不正よ：有効な targetList と subjectKind が必要よ。";
    case "INVALID_PICKER_REQUEST_ID":
      return "パラメータが不正よ：正の整数 requestId が必要よ。";
    case "SUPER_ADMIN_EXEMPT":
      return "雑魚♡、スーパー管理者は最初から全権限を持ってるんだからホワイトリストなんか不要よ！";
    case "BLOCKLIST_SUPER_ADMIN_FORBIDDEN":
      return "マヌケな雑魚♡、スーパー管理者をブラックリストに入れようとするなんて100年早いわ！";
    case "IDENTITY_STORAGE_UNAVAILABLE":
      return "ちぇっ、権限ポリシーストレージが今忙しいみたい。あとでやり直しなさい、雑魚♡";
    case "IDENTITY_IN_BLOCKLIST":
      return `マヌケな雑魚♡、ID ${idText} は今ブラックリストに入ってるわよ。先にBAN解除しなさい！`;
    case "IDENTITY_IN_WHITELIST":
      return `マヌケな雑魚♡、ID ${idText} はホワイトリストで保護されてるから直接ブラックリストには入れられないわ！`;
    case "WHITELIST_DUPLICATE":
      return `マヌケな雑魚♡、ID ${idText} はとっくにホワイトリストに入ってるわよ！重複追加はダメ！`;
    case "WHITELIST_ADDED":
      return `ふん、ID ${idText} をホワイトリストに入れて初期権限を付与してあげたわよ♡`;
    case "WHITELIST_REMOVED":
      return `ふん、ID ${idText} をホワイトリストから追い出してあげたわよ♡`;
    case "WHITELIST_NOT_FOUND":
      return `雑魚♡、ID ${idText} は最初からホワイトリストにいないわよ。`;
    case "WHITELIST_PERSIST_FAILED":
      return "ちぇっ、ホワイトリスト変更のディスク保存に失敗したわ。DB書き込み状態を確認しなさい♡";
    case "BLOCKLIST_PERSIST_FAILED":
      return "ちぇっ、ブラックリスト変更のディスク保存またはBAN処理に失敗したわ。DB書き込みとグループ状態を確認しなさい♡";
    case "BLOCKLIST_DUPLICATE": {
      const fanOutNote: string =
        params?.totalChats !== undefined && params.totalChats > 0
          ? `（${params.affectedChats ?? 0}/${params.totalChats} 個の管理群でBANを再実行）`
          : "";
      const persistNote: string =
        params?.persisted === false ? "（※ディスク保存確認が未完了）" : "";
      return `マヌケな雑魚♡、ID ${idText} はとっくにブラックリストに入ってるわよ！重複追加はダメ！${fanOutNote}${persistNote}`;
    }
    case "BLOCKLIST_ADDED": {
      const fanOutNote: string =
        params?.totalChats !== undefined && params.totalChats > 0
          ? `（${params.affectedChats ?? 0}/${params.totalChats} 個の管理群でBAN実行）`
          : "";
      const persistNote: string =
        params?.persisted === false ? "（※ディスク保存確認が未完了）" : "";
      return `ふん、ID ${idText} をブラックリストに叩き込んであげたわよ${fanOutNote}${persistNote}♡`;
    }
    case "BLOCKLIST_REMOVED":
    case "BLOCKLIST_NOT_FOUND": {
      const fanOutNote: string =
        params?.totalChats !== undefined && params.totalChats > 0
          ? `（${params.affectedChats ?? 0}/${params.totalChats} 個の管理群でBAN解除）`
          : "";
      const persistNote: string =
        params?.persisted === false ? "（※ディスク保存確認が未完了）" : "";
      const base: string =
        code === "BLOCKLIST_REMOVED"
          ? `ふん、ID ${idText} をブラックリストから出してあげたわよ`
          : `雑魚、ID ${idText} は最初からブラックリストにいないわよ`;
      return `${base}${fanOutNote}${persistNote}♡`;
    }
    case "PERMISSION_UPDATED":
      return `ID ${idText} の ${params?.key ?? ""} を ${String(params?.value ?? true)} に設定したわ。`;
    case "PERMISSION_UNCHANGED":
      return `ID ${idText} の ${params?.key ?? ""} は最初から ${String(params?.value ?? true)} よ。`;
    case "ALL_PERMISSIONS_ENABLED":
      return `ID ${idText} の全ホワイトリスト権限をオンにしたわ。`;
    case "ALL_PERMISSIONS_UNCHANGED":
      return `ID ${idText} の全権限は最初からオンになってるわ。`;
    case "PERMISSION_PERSIST_FAILED":
      return "権限変更のディスク保存に失敗したわ。DB書き込み状態を確認しなさい。";
    case "PICKER_PREPARE_FAILED":
      return "Telegram ネイティブ選択ボタンの準備に失敗したわ。savePreparedKeyboardButton 対応を確認するか ID 指定で追加しなさい。";
    case "PICKER_IMPORT_ADDED": {
      const added: number = params?.addedCount ?? 0;
      const skipped: number = params?.skippedCount ?? 0;
      const dup: number = params?.duplicateCount ?? 0;
      const dupSuffix: string =
        dup > 0 ? `、うち ${dup} 件は既に${listLabel}内` : "";
      return `ふん、${added} 件を${listLabel}に追加してあげたわよ${skipped > 0 ? `（${skipped} 件スキップ${dupSuffix}）` : ""}♡`;
    }
    case "PICKER_IMPORT_DUPLICATE":
      return `マヌケな雑魚♡、選択された ${params?.duplicateCount ?? 0} 件は全部とっくに${listLabel}に入ってるわよ！`;
    case "PICKER_IMPORT_EMPTY":
      return `雑魚♡、選択された対象を${listLabel}に追加できなかったわ（${params?.skippedCount ?? 0} 件スキップ）。`;
    case "GALLERY_IMAGE_ADDED":
      return `ふん、SHA-256 で図鑑に登録してあげたわよ：${params?.fileName ?? ""}♡`;
    case "GALLERY_IMAGE_EXISTING":
      return `マヌケな雑魚♡、同じ SHA-256 の画像が既に図鑑にあるわよ：${params?.fileName ?? ""}`;
    case "GALLERY_DIRECTORY_MISSING":
      return "ちぇっ、設定された図鑑ディレクトリが存在しないわよ。先にディレクトリを作りなさい♡";
    case "GALLERY_IMAGE_EMPTY":
      return "マヌケな雑魚♡、アップロードされた画像データが空っぽよ！";
    case "GALLERY_IMAGE_TOO_LARGE":
      return "雑魚♡、画像サイズが 10 MiB の上限を超えてるわよ！";
    case "GALLERY_UNSUPPORTED_FORMAT":
      return "マヌケな雑魚♡、対応しているのは JPEG・PNG・WebP だけよ！";
    case "GALLERY_INVALID_DIMENSIONS":
      return `雑魚♡、画像サイズ (${params?.width ?? 0}×${params?.height ?? 0}) が Telegram 送信基準（縦横合計 ≤ 10000 かつ比率 ≤ 20）を満たしてないわ！`;
    case "GALLERY_UPLOAD_FAILED":
      return "ちぇっ、画像サイズの解析か図鑑ディレクトリへの書き込みに失敗したわ、雑魚♡";
    case "GALLERY_UPLOAD_READ_FAILED":
      return "アップロードされた画像リクエストを読み取れなかったわ。";
    case "GALLERY_IMAGE_DELETED":
      return `ふん、${params?.fileName ?? ""} を図鑑から消してあげたわよ♡`;
    case "GALLERY_IMAGE_NOT_FOUND":
      return "雑魚♡、その画像は既に削除されたか存在しないわよ！";
    case "GALLERY_INVALID_FILE_NAME":
      return "マヌケな雑魚♡、画像ファイル名の形式が間違ってるわよ！";
    case "GALLERY_DELETE_FAILED":
      return "ちぇっ、図鑑からの画像削除に失敗したわ。ディスク権限を確認しなさい♡";
    case "QA_ADDED":
      return "ふん、このQAペアを登録してあげたわよ♡";
    case "QA_UPDATED":
      return "ふん、同じ質問の回答を上書き更新してあげたわよ♡";
    case "QA_REMOVED":
      return "ふん、そのQAペアを削除してあげたわよ♡";
    case "QA_NOT_FOUND":
      return "雑魚♡、そのQAペアは最初から存在しないか既に削除されてるわよ。";
    case "QA_EMPTY_FIELDS":
      return "マヌケな雑魚♡、質問と回答はどっちも空欄にしちゃダメよ！";
    case "QA_QUESTION_TOO_LONG":
      return "雑魚♡、質問文が 256 文字の上限を超えてるわよ！";
    case "QA_ANSWER_TOO_LONG":
      return "雑魚♡、回答文が 3840 文字の上限を超えてるわよ！";
    case "QA_COMMAND_IN_QUESTION":
      return "マヌケな雑魚♡、質問文の中に実行可能な /command を入れちゃダメよ！";
    case "QA_COMMAND_IN_ANSWER":
      return "マヌケな雑魚♡、コードブロック外の通常回答文に /command を入れちゃダメよ！";
    case "QA_LIMIT_REACHED":
      return "雑魚♡、このグループのQAペアは上限の 15 件いっぱいよ。先にいくつか消しなさい！";
    case "QA_STORAGE_FAILED":
      return "ちぇっ、QAペアのディスク保存に失敗したわ。DB書き込み状態を確認しなさい♡";
    case "TARGET_REQUIRED":
      return "マヌケな雑魚♡、対象の数値 ID を入力しなさい！";
    case "TARGET_INVALID":
      return "マヌケな雑魚♡、対象の形式が間違ってるわ（正整数ユーザーID、または -100... チャンネルID）！";
    case "TARGET_NOT_IN_CHAT":
      return "雑魚♡、そのユーザーはこのグループにいないわよ、対象リストには入れられないわ！";
    case "TARGET_SELF_FORBIDDEN":
      return "マヌケな雑魚♡、天才のアタシ自身を対象にするなんて100年早いわ！";
    case "TARGET_CURRENT_CHAT_FORBIDDEN":
      return "マヌケな雑魚♡、このグループ自身を対象にはできないわよ！";
    case "DELETE_TARGET_SUPER_ADMIN_FORBIDDEN":
      return "マヌケな雑魚♡、スーパー管理者を自動削除対象にはできないわよ！";
    case "DELETE_TARGET_MISSING_BOT_PERMISSION":
      return "ちぇっ、このグループで「メッセージ削除」の管理者権限がないわよ。先に権限を付けなさい♡";
    case "DELETE_TARGET_ALREADY_EXISTS":
      return "雑魚♡、その対象は既に自動削除リストに入ってるわよ！";
    case "DELETE_TARGET_LIMIT_REACHED":
      return "雑魚♡、このグループの自動削除対象は上限の 15 件に達してるわよ！";
    case "DELETE_TARGET_ADDED":
      return "ふん、その対象を自動削除リストに追加してあげたわよ♡";
    case "DELETE_TARGET_REMOVED":
      return "ふん、その対象を自動削除リストから外してあげたわよ♡";
    case "DELETE_TARGET_NOT_FOUND":
      return "雑魚♡、その対象は最初から自動削除リストにいないわよ。";
    case "TRANSLATE_CAPABILITY_UNAVAILABLE":
      return "ちぇっ、翻訳機能のエンドポイント設定が未完了よ。agent.json を確認しなさい♡";
    case "TRANSLATE_FEATURE_DISABLED":
      return "マヌケな雑魚♡、先にこのグループの「自動翻訳 (/translate)」スイッチをオンにしなさい！";
    case "TRANSLATE_LANGUAGE_INVALID":
      return "マヌケな雑魚♡、選択された翻訳言語は未対応よ！";
    case "TRANSLATE_TARGET_LIMIT_REACHED":
      return "雑魚♡、このグループの自動翻訳対象は上限の 5 件に達してるわよ！";
    case "TRANSLATE_TARGET_ALREADY_EXISTS":
      return "雑魚♡、その対象は既に同じ言語で自動翻訳中よ！";
    case "TRANSLATE_TARGET_ADDED":
      return "ふん、その対象を自動翻訳リストに追加してあげたわよ♡";
    case "TRANSLATE_TARGET_UPDATED":
      return "ふん、その自動翻訳対象の言語を更新してあげたわよ♡";
    case "TRANSLATE_TARGET_REMOVED":
      return "ふん、その対象の自動翻訳を停止してあげたわよ♡";
    case "TRANSLATE_TARGET_NOT_FOUND":
      return "雑魚♡、その対象は最初から自動翻訳リストにいないわよ。";
    case "INVALID_CHAT_TARGETS_PARAMS":
      return "マヌケな雑魚♡、対象管理リクエストのパラメータ形式が不正よ！";
    default:
      return (
        formatJaAdBlacklistServerNotice(code, params) ??
        formatJaConfigServerNotice(code, params) ??
        code
      );
  }
}
