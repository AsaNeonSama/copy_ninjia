# 01 環境構築と初回起動

<p align="center">
  <a href="../cn/01-getting-started.md">简体中文</a> · <a href="../en/01-getting-started.md">English</a> · <b>日本語</b>
</p>

<p align="center">
  <a href="content-table.md">📚 開発者ドキュメント TOP</a> · <b>← 前のページ：なし</b> · <a href="02-architecture.md">次のページ：02 アーキテクチャ概要 →</a>
</p>

---

このガイドでは、クリーンな環境から Bot をセットアップし、グループ内で正常稼働させるまでの最短手順を解説します。システム全体の構成やメッセージフローについては、[02 アーキテクチャ概要](02-architecture.md) を参照してください。

## 前提条件

- **`/proc` にアクセス可能な Linux 環境**：インスタンスの二重起動防止ロックは、`/proc/<pid>/stat` とシステムの boot ID に依存しています。その他の OS では安全のため起動を拒否（fail-closed）します。
- **Bun**（バージョンは `package.json` の `packageManager` に準拠）：ソースコードからの実行およびローカル開発に必須です。次のコマンドでインストールできます：
  ```bash
  curl -fsSL https://bun.sh/install | bash -s bun-v1.5.0
  ```
  > [!NOTE]
  > バイナリ配布版には内蔵ランタイムが同梱されているため、ホストマシンへの Bun のインストールは不要です。なお、プロジェクト全体を通じて Node.js は一切使用しません。
- **Telegram Bot Token**：[@BotFather](https://t.me/BotFather) で `/newbot` を実行して Bot を作成し、Token を取得します。
- **各 AI 機能の API キー**：`config/dynamic/agent.json` で有効化する機能（会話、メディア認識、画像生成、音声合成、Web 検索、広告検出）ごとに、API キー、プロバイダ、エンドポイント、モデル名を設定します。[Google AI Studio](https://aistudio.google.com/)、[OpenAI Platform](https://platform.openai.com/)、[Anthropic Console](https://console.anthropic.com/) などの互換プロバイダから取得してください。機能間での自動フォールバックは行われません。
- **Google Cloud サービスアカウント JSON（任意）**：`/translate` 翻訳機能を利用する場合にのみ必要です。`config/static/g-auth.json` として配置します（フォーマットは [サンプル](../../config_example/static/g-auth.json) を参照してください。サンプルのプレースホルダー秘密鍵のままではパーサーによって拒否されます）。
  - **認証情報仕様**：`packages/config/googleAuth.ts` が厳格に検証します。`client_email` と、RS256 署名用の空でない RSA PEM 秘密鍵（EC、Ed25519、RSA-PSS 鍵は拒否）が必須です。`type` は省略可能ですが、指定する場合は `service_account` のみ受け付けます。
  - **省略時の動作**：認証ファイルが存在しなくてもプロセスの起動自体は妨げられません。`/translate` コマンドが実行された際にのみ、ファイルが見つからない旨を返して実行を拒否します。ただし、ファイルが存在するにもかかわらずフォーマットが不正な場合は、起動時の全体検証ゲートにより直ちに終了します。
  - **認証情報の読み込み**：起動時にプロセスレベルの読み取り専用スナップショットが作成され、実行中にディスクから再読み込みされることはありません。エラーメッセージにはファイルパスと期待されるフィールド形式のみが出力され、認証情報そのものは一切ログ出力されません。

---

## インストール

### ワンショットインストール

新規サーバーへの導入には、自動化スクリプト [`install.sh`](../../install.sh) の利用を推奨します：

```bash
curl -fsSL https://raw.githubusercontent.com/AsaNeonSama/copy_ninjia/master/install.sh | bash
```

インストールモードは、引数または環境変数 `COPY_NINJIA_INSTALL_MODE`（`source` または `binary`）で指定できます（両方の同時指定は不可）。未指定の場合は、対話式プロンプトで確認されます（デフォルトは `source`）。`COPY_NINJIA_DIR` でインストール先ディレクトリ名を指定できます（デフォルトは `copy_ninjia`）。

```bash
# バイナリ配布版のインストール（素早いデプロイに推奨、git や Bun の事前導入は不要）
curl -fsSL https://raw.githubusercontent.com/AsaNeonSama/copy_ninjia/master/install.sh | bash -s -- --binary

# ソースコード版のインストール（二次開発やカスタマイズに適しています）
curl -fsSL https://raw.githubusercontent.com/AsaNeonSama/copy_ninjia/master/install.sh | bash -s -- --source
```

#### インストール方式の比較と動作

<table width="100%">
<thead>
  <tr>
    <th width="20%" align="left">比較項目</th>
    <th width="40%" align="left">バイナリ配布版 (<code>--binary</code>)</th>
    <th width="40%" align="left">ソースコード版 (<code>--source</code>)</th>
  </tr>
</thead>
<tbody>
  <tr>
    <td><nobr>📦 <b>配布形式</b></nobr></td>
    <td>GitHub Latest Release からプラットフォーム適合パッケージを自動取得</td>
    <td>対応する Release タグを <code>git clone</code>（detached HEAD）</td>
  </tr>
  <tr>
    <td><nobr>⚙️ <b>依存要件</b></nobr></td>
    <td>ホストの Bun、git、ビルドツールは不要。展開に必要な基本コマンドが不足していればインストーラーが導入を試行</td>
    <td>git および対応バージョンの Bun（<code>package.json</code> の <code>packageManager</code> 参照）が必要。不足ツールはインストーラーが導入を試行しますが、Bun バージョンの不整合は手動解決が必要</td>
  </tr>
  <tr>
    <td><nobr>🚀 <b>ランタイム構成</b></nobr></td>
    <td>Bun ランタイムと Worker 群を内蔵した単一の実行可能バイナリ</td>
    <td><code>bun install --frozen-lockfile</code> による依存関係解決（<code>bunfig.toml</code> の冷却期間ポリシーに準拠）</td>
  </tr>
  <tr>
    <td><nobr>▶️ <b>起動コマンド</b></nobr></td>
    <td>展開された実行ファイル <code>./copy-ninjia</code> を直接実行</td>
    <td><code>bun run start</code> または <code>bun run index.ts</code> を実行</td>
  </tr>
</tbody>
</table>

> [!TIP]
> **インストーラーの実行フロー概要**（`install.sh` の進捗表示と対応。サービスとバックアップの境界については [07 運用](07-operations.md#インストーラーのサービスとバックアップ境界) を参照）：
> 1. **プラットフォーム検証**：Linux 環境、読み取り可能な `/proc`、および対話型端末（`/dev/tty`）を確認します。
> 2. **リポジトリおよびバイナリの取得**：スクリプト実行元、カレントディレクトリ、対象ディレクトリの順に既存環境を探索します。未導入の場合は最新 Release タグをクローンするか、プラットフォーム（x64/arm64、glibc/musl）適合バイナリを取得して SHA-256 を検証します。
> 3. **ツールチェーンと Bun の準備**：ソースモードでは指定バージョンの Bun（`package.json` の `packageManager`）を用意し、バイナリモードでは同梱バイナリを使用します。
> 4. **依存関係のインストール**：ソースモードでは `bun install --frozen-lockfile` を実行します（バイナリモードではスキップ）。
> 5. **設定ディレクトリの検査と展開**：3 階層のホワイトリストで `config/` を検査します（`config/` 直下は `static/` と `dynamic/` のみ、各サブディレクトリは宣言済み設定ファイルのみを許可。`ad_samples.json` などの旧ファイル、誤配置、隠し／バックアップ／スワップファイル、データルート直下の旧 `state.json` / `storage.sqlite` を検知すると即座に停止）。検査通過後、未作成のテンプレートのみを展開し、既存ファイルは上書きしません（`agent.json`、`g-auth.json`、`cron.json` はウィザードまたは手動設定に委ねます）。
> 6. **対話型設定ウィザード**：`config/static/bot.json` の必須項目を案内し、`config/dynamic/agent.json` が未作成なら各 AI 機能（カスタム `base_url` を含む）を順に入力します。既存設定を変更する際はワークツリー外へバックアップを取り、厳格な検証を通過した後にのみアトミック置換します。
> 7. **データベース初期化**：既存の `database/storage.sqlite` があれば `bot.json` の `time_zone` との一致を読み取り専用で照合し（不一致ならサービス登録前に停止）、新規環境では現行スキーマの作成とタイムゾーンマーカーの記録を行います。
> 8. **サービス登録と稼働監視**：systemd 環境では `copy-ninjia.service` を登録・起動し（非対応環境ではフォアグラウンド実行）、`active/running` 状態・再起動ループなし・非ゼロ終了なしを確認してから一時バックアップを削除します。

### ソースからの手動インストール

```bash
# 1. リポジトリをクローン
git clone https://github.com/AsaNeonSama/copy_ninjia.git
cd copy_ninjia

# 2. ロックファイルに従って依存関係を厳格にインストール
bun install --frozen-lockfile

# 3. 設定ファイル用ディレクトリを作成してサンプルを展開
mkdir -p config/static config/dynamic
for example in config_example/static/*.json config_example/dynamic/*.json; do
  case "${example##*/}" in
    agent.json | g-auth.json | cron.json) ;;
    *) cp -n "$example" "config/${example#config_example/}" ;;
  esac
done
```

> [!WARNING]
> `agent.json`、`g-auth.json`、`cron.json` のサンプルにはプレースホルダー資格情報やダミータスクが含まれるため、該当機能を有効化するときのみコピーして記入してください。Mini App を有効化しない場合は `config/static/bot.json` から `mini_app` セクションを削除し、有効化する場合は各項目を設定のうえプレースホルダーの `password` を置き換えてください。コピーした各設定内の `replace-with-…` プレースホルダー（`bot_token`、`mini_app.password`、各 AI 機能の `api_key`）は必ず実際の値に置き換えてください。プレースホルダーが残ったままでは起動時バリデーションでエラー終了します。詳細は [`config_example/README/ja.md`](../../config_example/README/ja.md) を参照してください。

---

## Telegram identity の設定

Bot の基本設定およびグローバルスーパー管理者は `config/static/bot.json` で定義します：

- **`bot_token`**（必須、文字列）
  - BotFather から発行された Telegram Bot API Token。サンプル内のプレースホルダー文字列は拒否されます。
- **`super_admin_user_id`**（必須、正の整数）
  - スーパー管理者の Telegram ユーザー ID（10進数値）。
  - **特権スコープ**：この ID はホワイトリストで管理される**すべての権限**を最初から保有しており、SQLite のホワイトリストテーブルには登録されません。
  - **保護ポリシー**：リピートや画像生成などのクールダウン免除はこの ID のみに付与されます。常にホワイトリストの内側に保護されているため、自動リスク管理の対象外となり、`/block`、`/mute`、`/delete_message`、`/batch_kick`、AI `abuse_mark` で処分することはできません。
  - **専用コマンド**：`/init`、`/batch_kick`、`/delete_message`、`/permission` による権限変更、`/white disable`、個別チャットの `/send` 中継、および Mini App 管理コンソールはこの ID のみに許可されています。
- **`atmosphere`**（任意、列挙型：`"mesugaki"` | `"normal"`）
  - システム通知やメニュー表示の口調スタイル（小悪魔風 / 標準）。
  - 明示指定が最優先されます。省略時は `prompt/persona.md` が存在すれば `"normal"`、存在しなければ `"mesugaki"` が適用されます。前後の空白はトリムされ、不正な値は起動を拒否します。
- **`time_zone`**（任意、IANA タイムゾーン名。省略時は `DEFAULT_BOT_TIME_ZONE`。ホストのローカルタイムゾーンは継承しません）
  - おみくじの日付境界、ログローテーション、広告判定の発言カウント、AI の時刻認識、日次クリーンアップ、タイムゾーン省略時の cron 実行基準となるタイムゾーンです。
  - 前後の空白をトリムし、Temporal 仕様で大文字・小文字を正規化します（エイリアスも保持）。空文字列や未対応のタイムゾーンは起動時に拒否されます。
  - **データルートとの束縛**：初回データベース初期化時に `storage_metadata` の `time-zone` へ記録され、以降そのデータルートはこのタイムゾーンに固定されます。既存データルートでの `time_zone` 変更は起動時に `storage_metadata.time-zone` エラーで拒否されます。
- **`log_level`**（任意、列挙型：`"info"` | `"operation"` | `"warn"` | `"error"`。省略時およびテンプレートの既定値は `"operation"`）
  - コンソール出力と `logs/<YYYY-MM-DD>.json` へのディスク永続化双方に対する最低重大度しきい値（`info` < `operation` < `warn` < `error`）です。指定時は前後の空白を除いて厳格に検証され、不正値は起動時に拒否されます。
  - `info` は主要な内部挙動と上位レベルすべて、`operation` は Telegram の `/` コマンド・`/wed` コールバック・`/qa set` フォーム・Mini App のログイン／ログアウトと状態変更操作（＋`warn`／`error`）、`warn` は警告とエラー、`error` はエラーのみを記録します。`info`・`operation`・`warn` はメインスレッドで最大 32 件または 30 秒間隔でバッファ後に永続化され、`error` ログは即時永続化されます。
- **`mini_app`**（任意、オブジェクト：`{ url: string, port: number, host?: string, password: string }`）
  - スーパー管理者専用の Telegram Mini App 管理コンソールを設定します。省略時は HTTP サーバー・ルート・個人チャットメニューボタンを一切登録せず、セクションを指定する場合は `url`・`port`・`password` が必須、`host` は任意です。
  - **フィールド仕様**：
    - `url`（必須）：公開 `https://` URL（サブパスプレフィックスに対応）。
    - `port`（必須）：ローカル待受ポート（`MINI_APP_PORT_MIN`～`MINI_APP_PORT_MAX` の整数。サンプル設定は `3000`）。
    - `host`（任意）：非空のバインドアドレス（既定値は `MINI_APP_DEFAULT_HOST` の `"127.0.0.1"`）。
    - `password`（必須）：初回画面アクセスパスワード（プレースホルダー以外の文字列で、数字 `0-9` を 6 桁以上含むこと。`config_example/static/bot.json` を手動コピーして Mini App を使わない場合は `mini_app` セクションごと削除してください）。
  - **動作と認証**：ローカル `Bun.serve` HTTP コンソールを起動し、スーパー管理者の個人チャット左下に `MenuButtonWebApp`（`App` ボタン）を設定します。`initData` 署名検証と初回画面資格情報（起動時メモリ生成 `Ed25519` 署名＋一時 `X25519` ECDH ハンドシェイク）の二段階認証および 256-bit 一時鍵による AES-256-GCM 通信暗号化（5 秒～5 分のランダム冷却後に 45 分スライディング更新・最長 2 時間上限）を強制し、オンラインのハイライト付き JSON 設定エディタと Google Authenticator (TOTP) バインド（`memory/mini-app-totp/totp.json` に永続化）にも対応します。詳細は [10 Mini App の設定方法と推奨構成](10-mini-app.md) を参照してください。

---

## プロジェクト側の設定ファイル

`config/` ディレクトリはデプロイ固有のプライベートデータであり、`.gitignore` で Git 管理から完全に除外されています。ファイルのレイアウトは以下のサブディレクトリ構造を厳格に維持する必要があります：

```text
config/
├── static/                 # 静的設定（変更反映にはプロセスの再起動が必要）
│   ├── bot.json            # Bot identity とスーパー管理者設定
│   └── g-auth.json         # Google Cloud サービスアカウント認証情報（任意）
└── dynamic/                # 動的設定（変更検知時にデバウンスを挟んで自動ホットリロード）
    ├── agent.json          # AI モデル・各機能設定
    ├── assets.json         # サムネイル、デフォルトアバター、画像ライブラリパス
    ├── stickers.json       # スタンプパックの許可リスト
    ├── mood.json           # ムード段階と重み配分
    ├── ad_detect.json      # 広告の処罰設定および判定用の参照サンプル
    └── cron.json           # 定期実行タスク定義（任意）
```

> [!IMPORTANT]
> - 設定ファイルが `config/` の直下に置かれていたり、誤ったサブディレクトリに配置されている場合、システムは起動時に fail-closed で直ちに終了します。
> - 稼働中に `config/dynamic/` 配下のファイルを編集すると、デバウンス処理を経て自動的にホットリロードされます。変更後の内容に構文エラーやスキーマ違反が含まれる場合、その回の更新全体が安全にロールバック（直前の正常スナップショットを維持）され、エラーログが記録されます。次回の再起動時までに修正されなければ起動を拒否します。

### コア設定ファイルの詳細

- **`prompt/persona.md`**（任意、プロジェクトルート。[例](../../prompt_example/persona.md)）
  - **役割**：カスタム AI 会話ペルソナ。
  - **挙動**：ファイルが存在しない場合は、内蔵のペルソナ定義（[`persona.ts`](../../packages/consts/aiChat/prompts/persona.ts)）が使用されます。ファイルが存在する場合は、前後の空白を除いた全文がシステムプロンプトのペルソナとして適用されます。通知メッセージのトーン設定については上記の `atmosphere` を参照してください。
  - **検証**：空でない有効な UTF-8 プレーンテキストである必要があります。変更の反映にはプロセスの再起動が必要です。

- **`prompt/voice_tool.md`**（任意、プロジェクトルート。[例](../../prompt_example/voice_tool.md)）
  - **役割**：AI の音声送信ツール `send_voice` のカスタム説明文。
  - **挙動**：ファイルが存在しない場合は、`agent.tts.bot_language` に応じた内蔵の `en` / `zh` / `ja` 説明（[`tools.ts`](../../packages/consts/aiChat/prompts/tools.ts) の `VOICE_LANGUAGE_PROMPTS`）が使用されます。ファイルが存在する場合は、ファイル本文がツールの説明全体を置き換えます（`text` / `tone` 引数の仕様やボイス重複制御は引き続き `bot_language` に基づいて制御されます）。
  - **検証**：空でない有効な UTF-8 プレーンテキストである必要があります（`agent.tts` が未設定の場合でも同様に検証されます）。変更の反映にはプロセスの再起動が必要です。

- **`config/static/bot.json`**（[サンプル](../../config_example/static/bot.json)）
  - 設定項目は前述の「Telegram identity の設定」を参照してください。起動時に厳格な型検証が行われ、未知のキーや不正な型の値が含まれる場合は起動を拒否します。

- **`config/dynamic/stickers.json`**（[サンプル](../../config_example/dynamic/stickers.json)）
  - AI が送信可能なスタンプパックの short name 配列 `packs` を定義します。各要素は有効な Telegram スタンプパックの識別名で重複不可、登録可能数は最大 `MAX_CONFIGURED_STICKER_PACKS` 個です。

- **`config/dynamic/mood.json`**（[サンプル](../../config_example/dynamic/mood.json)）
  - AI の感情ステータス配列 `moods` を定義します。各項目は `name`、`weight`、`instruction` を含み、必要に応じて `weatherMultipliers` や `timeMultipliers` を設定できます。名前の重複は不可、重みは正の整数であり、全要素の合計値が厳密に `MOOD_WEIGHT_TOTAL` と一致する必要があります。

- **`config/dynamic/ad_detect.json`**（[サンプル](../../config_example/dynamic/ad_detect.json)）
  - 広告判定後の処罰方式と分類器への参照サンプルを定義します（広告ステッカーパックおよびカスタム絵文字パックのブラックリストは SQLite `ad_pack_blacklists` に独立永続化され、件数上限は設けずメインスレッドの 768 件共有 LRU キャッシュで検索を高速化し、`/ad_detect sticker|emoji` または Mini App で管理され AI の広告帰属時にも自動登録されます。稼働中に本ファイルを書き換えることはありません）：
    - `punishment`：広告と判定された送信者への処罰。`mute` と `kick` は排他で、**必ず一方のみ**を指定します：
      - `mute`：発生グループで送信者を禁言します（`permanent: true` なら無期限、それ以外は `duration` の期間。新規参加時の広告表示名で命中した場合は本グループからの BAN なしキックへ自動ダウングレード）。
      - `kick`：発生グループから送信者を退出させます（`block: false` なら BAN なし、`block: true` なら `block_scope` に応じて該当グループのみ BAN（`"chat"`）または恒久ブラックリスト登録＋全管理グループ横断 BAN（`"global"`））。
      - チャンネル身元は `"global"` BAN 以外の設定ではメッセージ削除のみを行います。
    - `samples`：AI 広告分類モデルに渡す few-shot 参照サンプル配列。空白正規化・トリム後に非空かつ最大 `AD_SAMPLE_MAX_CHARS` 文字で重複不可（最大 `MAX_CONFIGURED_AD_SAMPLES` 件）。

- **`config/dynamic/agent.json`**（[サンプル](../../config_example/dynamic/agent.json)）
  - AI システムの各機能を定義します。トップレベルキーは `agent` のみです。各機能は独立して設定され、機能間での自動フォールバックは行われません。未知のキーが存在する場合は起動を拒否します：
    1. **会話コア必須機能**（いずれか 1 つでも欠落している場合、AI チャット全体が無効化されます）：
       - `text`：テキスト生成用メインモデル。
       - `summary`：短期・長期コンテキストの要約圧縮モデル。
       - `media`：画像・音声の文字起こしおよびマルチモーダル認識モデル。初回リクエストの自動プローブとエンドポイントの指数バックオフに対応。
    2. **拡張生成機能**（未設定時は該当ツールのみが無効化されます）：
       - `image`：画像生成機能。OpenAI 互換プロトコルでは `image_protocol`（`openai` | `openai-standard` | `xai`）の明示指定が必要です（Google プロバイダではこのフィールドを指定できません）。任意の `max_reference_images`（上限 `IMAGE_GENERATION_MAX_REFERENCE_IMAGES`、既定 `IMAGE_GENERATION_DEFAULT_REFERENCE_IMAGES`）で 1 回の画像生成でモデルに渡す参照画像の最大枚数を指定し、アルバムの画像がアルバム順に残りを埋めます。
       - `tts`：音声合成機能。`voice`（声色）の指定が必須です。OpenAI プロトコルでは `speech_protocol`（`openai` | `xai`）の指定が必要です（Google プロバイダでは指定不可）。任意の `style`（デフォルトの声質定義。省略時は `TTS_DEFAULT_STYLE`。`/send` や cron からも共用されるため、言語名ではなく声質のみを記述します）を指定できます。`xai` プロトコルはモデル名やスタイル指示をサポートしないため、`model` または `style` を指定するとエラーになります。また任意の `language` も指定可能です。
         - `bot_language`（`en` | `zh` | `ja`。省略時は `TTS_DEFAULT_BOT_LANGUAGE`）：AI 音声のセリフ言語を指定します。システムプロンプトが切り替わり、AI 返信の合成リクエスト時に基本スタイルの末尾へ言語指定が自動付与されます（`/send` や cron 経由の合成には付与されません）。なお、`style` および `prompt/voice_tool.md` は自動追従しないため、`bot_language` を変更する際は手動で対応言語の内容に書き換えてください。
         - `daily_limit`（省略時は `TTS_DEFAULT_DAILY_LIMIT`）および `daily_reserve_quota`（省略時は `TTS_DEFAULT_DAILY_RESERVE_QUOTA`。`daily_limit` 未満である必要があります）：1 日あたりの合成回数クォータを AI 返信用と `/send`・cron 共用の予約枠に分割し、それぞれ独立して消費をカウントします。
    3. **検索および安全管理機能**：
       - `web_search`：ローカル Web 検索ツール機能。`max_calls_per_use`（正の整数。省略時は `WEB_SEARCH_DEFAULT_MAX_CALLS_PER_USE`）で 1 ターンあたりの最大呼び出し回数を制限できます。未設定時は `text` モデル内蔵のグラウンディング検索が使用されます。
       - `ad_detect`：グループチャット内の発言に対するマルチモーダル・テキスト広告検出機能（テキスト・画像・ステッカー・カスタム絵文字を検査）。`provider: "google"` および `provider: "openai"` では任意の真偽値 `use_decision`（既定 `false`）でそれぞれの Google / OpenAI Decisions API に切り替え可能です。未設定時は広告検出が無効化されます。
    4. **各機能の共通フィールド**：
       - `provider`：`google` | `openai` | `anthropic`（`image` と `tts` は Google と OpenAI のみ対応）。
       - `api_key`：アクセスキー。サンプル内のプレースホルダー文字列は拒否されます。
       - `model`：モデル識別子文字列。
       - `base_url`：カスタムエンドポイント（`https` のみ。プレーン `http` は `LOOPBACK_HOSTS` のみ許可。userinfo や `#` フラグメントは不可）。
       - `fallback_model`：`anthropic` プロバイダのみ設定可能なフォールバックモデル（`model` と異なること）。`model` が拒否した場合は同じリクエストをこのモデルで再送し、フォールバックモデルも拒否した場合や未設定の場合は再試行せずにそのリクエストを失敗とします。

---

### identity storage の初期化

本システムは起動時にテーブルの自動マイグレーションを行いません。初回デプロイ時は、スクリプトを使用して手動で SQLite データベースを初期化する必要があります：

```bash
mkdir -p database
bun -e '
  import { bootstrapStorageDatabase } from "./packages/database/interact/initialization";
  import { loadBotConfig } from "./packages/config/botInput";
  import { IDENTITY_DATABASE_PATH } from "./packages/consts/paths";

  const { timeZone } = await loadBotConfig();
  bootstrapStorageDatabase(IDENTITY_DATABASE_PATH, timeZone);
'
chmod 2770 database
chmod 660 database/storage.sqlite
```

> [!IMPORTANT]
> `bootstrapStorageDatabase` の実行は必須です。この初期化処理により、スキーマ作成、`storage_metadata` へのスキーマバージョンおよび `bot.json` の `time_zone`（データルートを束縛するタイムゾーンマーカー）の書き込み、ならびに WAL モードの有効化が行われます。必ず Telegram identity の設定完了後に実行してください。この手順をスキップすると、起動時のハイドレーション処理でメタデータが見つからず起動に失敗します。

---

### インラインサムネイルと Bot 既定アバターの差し替え

`config/dynamic/assets.json`（ホットリロード対応）を通じて、各種 UI アセットや画像ライブラリパスをカスタマイズできます：

```json
{
  "onlyPath": {
    "random_h_image_dir": "./h_image"
  },
  "pathOrUrl": {
    "bot_default_avatar": "https://example.com/avatar.png"
  },
  "onlyUrl": {
    "fortune_thumbnail_url": "https://example.com/fortune.png",
    "probability_thumbnail_url": "https://example.com/probability.png",
    "gag_thumbnail_url": "https://example.com/gag.png"
  }
}
```

ファイル自体、各カテゴリブロック、および内部の各フィールドはすべて任意であり、省略された場合は内蔵の既定アセットが使用されます。ただし、指定された値が不正な場合や、未知のキーが含まれている場合は設定ファイル全体が拒否されます。

- **`onlyPath`**：ローカルの絶対パスまたは `./` / `../` 相対パス（データルート基準）のみを受け付けます。`random_h_image_dir` はランダム画像ライブラリのディレクトリであり、`/h_image` コマンドや `cron.json` の `send_image`（ディレクトリ未指定時）で使用されます。
- **`pathOrUrl`**：ローカルファイルパスまたは HTTP(S) の直リンク。`bot_default_avatar` は Bot のデフォルトアバター復元時に使用される素材で、JPEG/PNG 画像（`BOT_PROFILE_PHOTO_MAX_BYTES` 以下）は静止アバター、MP4 動画（`BOT_PROFILE_ANIMATION_MAX_BYTES` 以下で、映像が一辺 `BOT_PROFILE_ANIMATION_MAX_SIDE` 以下の正方形）は動くアバターとして設定されます。URL の 1 回のダウンロードのタイムアウトは `DEFAULT_AVATAR_FETCH_TIMEOUT_MS` です。ローカルファイルを指定する場合は、上記の形式とサイズを満たす通常ファイルである必要があります。
- **`onlyUrl`**：画像バイナリを直接取得可能な `https://` 絶対 URL である必要があります。おみくじ（`/fortune`）、確率判定（`/probability`）、および gag 発言入口のインラインサムネイル画像として使用されます。

---

## Telegram 側の設定（BotFather とグループ内）

[@BotFather](https://t.me/BotFather) で以下の初期設定を行います：

1. **Privacy Mode を無効化**：`/setprivacy` を送信 -> 対象の Bot を選択 -> **Disable** に設定（グループ内の通常メッセージを受信し、リピート、翻訳、AI 会話、グループ Q&A、自動リスク管理を動作させるために必須）。
2. **グループ管理者権限の付与**：Bot を対象グループに追加し、管理者権限（メッセージ削除、ユーザーの BAN / 制限、グループ管理など）を付与します。
3. **Inline Mode の有効化**：`/setinline` を送信 -> **Enable** に設定（おみくじ機能 `@Bot 占いたい内容` および `/gag` 発言入口ボタンで使用）。
4. **Inline フィードバック率の設定**：`/setinlinefeedback` を送信 -> **100%** に設定（`chosen_inline_result` イベントによるおみくじ結果の確定と永続化に使用）。
5. **Bot 間通信の有効化（任意）**：他の Bot による通常メッセージに対してもリピートや翻訳を動作させたい場合は、BotFather でこのモードを有効にします。受信したメッセージは [メインスレッドの受信境界](04-invariants.md) を通じて処理されます。

---

## 初回起動

```bash
# 1. 総合品質ゲートを実行して環境と設定の整合性を確認
bun run check

# 2. ロングポーリングサービスを起動
bun run start
```

サービス起動後、**スーパー管理者**が対象グループ内で以下のコマンドを送信してグループの初期化を完了します：

```text
/init enable      # グループの業務受付を有効化（最優先で実行。未有効化グループのメッセージはすべて破棄されます）
/ai_chat enable   # （任意）該当グループでの AI 会話を有効化
/ad_detect enable # （任意）該当グループでの広告検出を有効化（要管理者権限）
/antiraid enable  # （任意）該当グループでの参加認証およびスパム防御（ロックダウン）を有効化（要管理者権限）
```

### 動作確認

- グループ内で誰かのメッセージに返信して `/copy` を送信：Bot がメッセージのリピートを開始し、対象ユーザーのアバターと同期することを確認します。
- `logs/` ディレクトリを確認：実行ログが正常に出力されていることを確認します。
- `Ctrl+C` による終了テスト：コンソール上で受付遮断、Worker キューのフラッシュ、状態の永続化が順序通り実行され、安全にグレースフルシャットダウンすることを確認します。

---

<div align="center">

**← 前のページ：なし** · [📚 開発者ドキュメント TOP](content-table.md) · [⬆️ トップへ戻る](#01-環境構築と初回起動) · [次のページ：02 アーキテクチャ概要 →](02-architecture.md)

</div>

