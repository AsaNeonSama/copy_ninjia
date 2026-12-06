# 11 パフォーマンスベンチマーク

<p align="center">
  <a href="../cn/11-performance.md">简体中文</a> · <a href="../en/11-performance.md">English</a> · <b>日本語</b>
</p>

<p align="center">
  <a href="content-table.md">📚 ドキュメントホーム</a> · <a href="10-mini-app.md">← 前のページ：10 Mini App の設定方法と推奨構成</a> · <a href="12-faq.md">次のページ：12 よくある質問 →</a>
</p>

---

本ページの計測値は `bun run perf:full -- --write-doc` によって自動生成され、リリースごとにブロック全体が一括更新されます。
**下の 2 つのマーカーに挟まれた領域は手動で編集しないでください**（3 言語のドキュメントがスクリプトで同時に同期されます）。

- **構造化 JSON レポートの同時出力**：`--write-doc` を付けて実行すると、本ページのベンチマークブロックと同一実行の**構造化レポート全文**（ハードウェア環境、セクション構成、項目別の平均所要時間と変動係数）が、リポジトリルートの `performance-result.json` 内 `fullSuite.lastRun` にアトミックに書き出されます。
- **リリース計測と日常品質ゲートの分離**：全量ベンチマークはリリース時または明示的な指示があった場合のみ実行され、通常の `bun run check` 品質ゲートには含まれません。本番ホットパスの GC・RSS・JIT ハードゲートは `bun run perf:hot-path-gate` が独立して検査します（詳細は [05 開発フローと品質ゲート](05-dev-workflow.md) を参照）。
- **個別シナリオ検証**：個別シナリオおよび `bun run perf:disk-transport` の測定境界と再現手順は [05 開発フロー](05-dev-workflow.md#個別シナリオと伝送ストレス検証) を参照してください。個別検証やホットパスゲートの結果が下の全量ベンチマークブロックを上書きすることはありません。

<!-- performance-benchmark:start -->

**直近の全量ベンチマーク** · Bun 1.4.5 · 3 ラウンドの平均 · 2026-12-06T08:54:43Z · プロセス起動からローカル復元完了まで 354.9 ms · グループメッセージ 1 件を基本ディスパッチする 108.3 ns · ai_chat：返信 1 ターンを生成・送信する（通信と擬人的な間を除く） 184.1 µs / 4,195 回/s · 広告検出：グループメッセージ 1 件を判定・処置する（通信を除く） 1.75 ms / 538 回/s

## 実行環境

| 指標 | 計測値 |
| --- | --- |
| ランタイム | Bun 1.4.5 (`a7733435cf40429e3b35c36072769df2052b80f1`) |
| カーネル | linux 6.8.0-151-generic · x64 |
| CPU コア数 | 4 |
| メモリ | 7.76 GiB |
| ラウンド数 | 3 |
| モックデータルート | `performance/` |
| 計測日時 | 2026-12-06T08:54:43Z |

## 総スループットと総 I/O（1 ラウンドあたり）

> I/O は `/proc/self/io` から取得し、コールドスタート・チェーン・ストレージ各子プロセスの全生存期間（フィクスチャ作成を含む）を対象とする。ホットパスと容量線の子プロセスはプロセス内計算のみでファイル I/O を伴わない。「ブロックデバイス読み込み」が 0 のままなのは正常で、書き込んだ直後のフィクスチャを読むため OS のページキャッシュにすべて当たる（本ベンチマークはページキャッシュを破棄しない）。

| 指標 | 計測値 |
| --- | --- |
| 計測オペレーション数 | 394,548,253 |
| プロセス読み込み | 184.28 MiB |
| プロセス書き込み | 185.48 MiB |
| ブロックデバイス読み込み | 2.67 KiB |
| ブロックデバイス書き込み | 235.67 MiB |
| 読み込みシステムコール | 50,049 |
| 書き込みシステムコール | 128,326 |
| モックルート使用量 | 15.11 MiB |
| モックルートファイル数 | 144 |

## コールドパス · 起動リカバリ

> 満載のフィクスチャ上で実際の起動リカバリを実行し、`packages/app/lifecycle.ts` の init 順に段階ごとに計測する。`bot.init()`、コマンドメニュー登録、ブロックリスト再スキャンなどの通信を伴う処理と、2 つの業務 Worker の生成は含まない。

| 段階 | 所要時間 | 変動 |
| --- | --- | --- |
| 本番モジュールを読み込む<br><code>module-graph</code> | 120.2 ms | ±2.5% |
| データルートの単一インスタンスロックを取得する<br><code>instance-lock</code> | 12.46 ms | ±9.9% |
| 中断された原子的書き込みの一時ファイルを削除し、設定ディレクトリ構成を検査する<br><code>orphan-cleanup</code> | 1.50 ms | ±3.1% |
| 実行時状態を読み込み厳密に解析する<br><code>state-load</code> | 1.32 ms | ±3.3% |
| デプロイ設定と AI ペルソナを検証する<br><code>deployment-inputs</code> | 5.57 ms | ±4.4% |
| Disk I/O Worker を生成する<br><code>disk-io-init</code> | 651.5 µs | ±5.4% |
| SQLite とスナップショットからデータを復元する<br><code>persisted-load</code> | 195.2 ms | ±1.8% |
| メインスレッドのホットキャッシュを満たす<br><code>hydrate</code> | 4.81 ms | ±2.7% |
| プロセス起動からローカル復元完了まで<br><code>ready-total</code> | 354.9 ms | ±1.7% |

> このラウンドの復元：ホワイトリスト 8,192 件 · ブロックリスト 8,192 件 · チャット状態 25 件 · チャット Q&A 375 件 · AI メモリスナップショット 25 件、プロセスのピーク RSS 124.19 MiB。

## ホットパス · 本番関数

> シナリオごとに独立プロセスで実行し、ウォームアップ後 7 サンプルの中央値を取る。スループットはその中央値から換算。

| シナリオ | 典型的な 1 回の時間 | 毎秒呼び出し数 | ピーク RSS | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| グループメッセージ 1 件を基本ディスパッチする<br><code>incoming-message-spine</code> | 108.3 ns | 9,269,297 回/s | 99.48 MiB | 13.10 KiB | ±5.8% |
| 直接呼びかけられたメディア 1 件のトリガー文脈と記録ペイロードを構築する<br><code>ai-media-direct-trigger</code> | 81.5 ns | 12,369,562 回/s | 102.67 MiB | 22.48 KiB | ±8.8% |
| username のない送信者を解決する<br><code>sender-no-username</code> | 1.1 ns | 869,724,253 回/s | 91.87 MiB | 27.61 KiB | ±1.0% |
| username が変わらない送信者を解決する<br><code>sender-stable-username</code> | 13.1 ns | 76,645,889 回/s | 91.61 MiB | 28.87 KiB | ±3.5% |
| 同一 chat で user と channel 名義が交互に発言する際の送信者解決<br><code>sender-mixed-identity</code> | 31.0 ns | 32,288,621 回/s | 92.35 MiB | 29.22 KiB | ±2.4% |
| Bot 自身からの空メッセージを拒否する<br><code>self-sent-empty</code> | 0.9 ns | 1,089,759,080 回/s | 89.37 MiB | 28.46 KiB | ±16.0% |
| Bot が直前に送信している状態で、群メッセージが自身の折り返しかを判定する<br><code>self-sent-active</code> | 44.0 ns | 22,925,397 回/s | 91.24 MiB | 28.50 KiB | ±8.8% |
| 現在のチャット状態を直接読む<br><code>chat-state-read</code> | 4.0 ns | 247,303,340 回/s | 90.68 MiB | 27.87 KiB | ±2.7% |
| 状態 Map から 1 チャットを検索する<br><code>chat-state-map-read</code> | 9.5 ns | 105,847,248 回/s | 90.79 MiB | 28.58 KiB | ±1.9% |
| AI 活動スライディングウィンドウを更新する<br><code>ai-activity-window</code> | 33.7 ns | 29,709,843 回/s | 94.54 MiB | 28.56 KiB | ±5.0% |
| AI 活動 LRU の未登録項目を作成する<br><code>ai-activity-lru-miss</code> | 1.094 µs | 914,816 回/s | 116.71 MiB | 24.23 KiB | ±2.7% |
| ローカルの ID 権限を検索する<br><code>identity-permission-read</code> | 38.3 ns | 26,102,667 回/s | 96.72 MiB | 27.91 KiB | ±0.8% |
| 一時 allowlist の日内 qualified 定常状態と付与境界を進める<br><code>temporary-whitelist-activity</code> | 39.8 ns | 25,175,001 回/s | 100.62 MiB | 28.97 KiB | ±4.8% |
| 既存の連投制御ウィンドウを検索する<br><code>flood-window-hit</code> | 45.9 ns | 21,778,971 回/s | 93.17 MiB | 28.21 KiB | ±1.7% |
| 連投制御ウィンドウを追加・削除する<br><code>flood-window-growth</code> | 185.4 ns | 5,398,345 回/s | 102.67 MiB | 22.07 KiB | ±3.0% |
| 定常状態の連投制御ウィンドウを更新する<br><code>flood-window-steady</code> | 208.7 ns | 4,793,322 回/s | 141.19 MiB | 22.54 KiB | ±1.3% |
| 広告検出の空メタデータ高速経路<br><code>ad-empty-metadata</code> | 4.3 ns | 230,586,113 回/s | 91.14 MiB | 26.98 KiB | ±2.1% |
| 広告候補の Worker ペイロードを複製する<br><code>ad-wire-clone</code> | 2.820 µs | 354,677 回/s | 100.51 MiB | 23.85 KiB | ±0.6% |
| 満杯の広告検出キューを拒否する<br><code>ad-capacity-reject</code> | 20.1 ns | 49,703,570 回/s | 102.26 MiB | 24.77 KiB | ±1.4% |
| AI コンテキストメッセージ 1 件を構築する<br><code>buffered-message-build</code> | 221.8 ns | 4,509,264 回/s | 100.57 MiB | 23.25 KiB | ±1.1% |
| AI チャット文脈をプロンプトに描画する<br><code>transcript-render</code> | 33.69 µs | 29,688 回/s | 112.61 MiB | 23.86 KiB | ±0.9% |
| 返信参照を抽出する<br><code>reply-reference</code> | 24.4 ns | 41,030,653 回/s | 102.07 MiB | 24.37 KiB | ±4.2% |
| Telegram entity から @メンションを抽出する<br><code>mention-facts</code> | 38.6 ns | 25,941,876 回/s | 112.62 MiB | 29.59 KiB | ±1.2% |
| entity のないメンション高速経路<br><code>mention-facts-plain</code> | 4.0 ns | 253,354,833 回/s | 90.93 MiB | 26.94 KiB | ±3.3% |
| gag 発言カウンターを更新する<br><code>gag-speak-counter</code> | 35.8 ns | 27,967,226 回/s | 98.83 MiB | 23.66 KiB | ±3.3% |
| 運勢送信レシートを引き受ける<br><code>luck-receipt-fast-path</code> | 16.0 ns | 62,622,039 回/s | 91.12 MiB | 28.51 KiB | ±0.9% |
| パーセントから運勢ランクを検索する<br><code>luck-tier-table</code> | 14.5 ns | 69,046,258 回/s | 90.60 MiB | 27.43 KiB | ±1.6% |
| 秘匿不要のログテキストを検査する<br><code>redact-clean-log</code> | 75.9 ns | 13,181,213 回/s | 90.19 MiB | 27.48 KiB | ±2.7% |
| Mini App バックエンド：二層認証を検証し管理対象グループ状態一覧を集計する<br><code>mini-app-status-route</code> | 6.982 µs | 143,222 回/s | 103.63 MiB | 26.01 KiB | ±0.4% |
| Mini App フロントエンド：ステータス比較・指標整形・FLIP/スプリング補間を計算する<br><code>mini-app-frontend-render</code> | 539.7 ns | 1,853,212 回/s | 110.53 MiB | 35.27 KiB | ±1.2% |

## 完全処理 · コマンドと永続化アクション

> 各行は本番エントリから名前に示した完了点までを実行し、「完全処理能力」は 1 プロセスが毎秒完了できる回数を示す。先頭 7 行は実際の Disk I/O Worker を駆動し、永続化 ACK までを計測する。広告検出と `ai_chat` はモデルと Telegram 通信をプロセス内の固定応答に置き換えるため、プロンプト、状態機械、処置、直列化、ディスクなどのローカル処理をすべて含むが通信時間は含まない。`ai_chat` は返信送信で完了し、30 秒ごとの一括メモリスナップショットを各返信に強制配賦しない。その費用は AI メモリスナップショット行で別に示す。送信前の 1.5～7.5 秒の擬人的な間も実測して差し引く。この待機はチャット単位で CPU を使わず、他のチャットを止めない。cron 音声の行も音声合成モデルと Telegram を固定応答（約 11 秒の WAV）に置き換え、Base64 デコード、WAV 解析、Opus エンコードと送信境界を含む。本番では合成は AI Worker 上で動くが、この行は同一プロセス内で両側をつなぎ、スレッド間の受け渡しは含まない。cron.json の行は途中変更の費用だけを測り、タスクは実行しない。タスク表は本番の上限（128 タスク、各 16 アクション、ローカルソースはデータルート相対）とし、1 タスクを変更するたびに本番と同じ順序でホットリロード対象の 6 ファイルを読み取って厳密に解析し（ローカルソースを 1 件ずつ確認）、スナップショットを置き換えてタスク名でスケジューラを突き合わせる。書き換えと保存はデプロイ側の作業なので計測せず、ファイル監視のデバウンス待ち、その後の広告検出と AI チャットの可用性の再判定、ホットリロードのログも含まない。Mini App の 5 行は `Bun.serve` ルートハンドラ入口からの主要経路を個別に計測する。API リクエスト行は同期認証パイプライン（ヘッダーガード、Telegram WebApp `initData` の HMAC-SHA256 署名と特権管理者チェック、45 分二次認証セッション検証）、管理対象グループ状態および Q&A・ホットメッセージ件数の集計、実際の Disk I/O Worker 経由での過去 24 時間参加ログ取得と 1～24 時間スライディングウィンドウ集計、および AES-256-GCM 暗号化封筒レスポンスの生成・復号と JSON 解析を通しで実行する。残る 4 行は未認可拒否ページの事前分割属性注入、ページゲート Cookie 通過、TLS モード事前確認の Ed25519 署名付き一時 X25519 ECDH + HKDF 暗号化ログインによる 45 分 AES-256 PSK 発行、暗号化クエリ `?e=` 付き保護ギャラリー画像配信のローカル処理を計測する。

| 本番アクション | 完全処理能力 | 平均 1 回時間 | 典型的な時間 (p50) | 低速時の時間 (p95) | 最も遅い 1 回 | 業務レコード処理能力 | ブロックデバイス書き込み | 変動 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 参加ログ 1 件を追記して永続化 ACK を受け取る<br><code>join-log-append</code> | 943 回/s | 1.06 ms | 952.0 µs | 1.52 ms | 10.11 ms | 943 レコード/s | 3.91 MiB | ±5.9% |
| ID ポリシー 128 件を書き込み永続化 ACK を受け取る<br><code>identity-policy-write</code> | 330 回/s | 3.04 ms | 2.81 ms | 5.07 ms | 17.32 ms | 42,183 レコード/s | 21.42 MiB | ±4.7% |
| 一時 allowlist 活動 1 件を記録して SQLite の正確な ACK を受け取る<br><code>temporary-whitelist-write</code> | 680 回/s | 1.47 ms | 1.38 ms | 2.00 ms | 7.00 ms | 680 レコード/s | 3.15 MiB | ±1.6% |
| チャット状態 1 件を書き込み SQLite 永続化 ACK を受け取る<br><code>chat-state-write</code> | 646 回/s | 1.56 ms | 1.38 ms | 2.18 ms | 12.44 ms | 646 レコード/s | 3.13 MiB | ±7.7% |
| チャット Q&A 1 件を書き込み SQLite 永続化 ACK を受け取る<br><code>chat-qa-write</code> | 614 回/s | 1.63 ms | 1.50 ms | 2.24 ms | 7.10 ms | 614 レコード/s | 3.13 MiB | ±1.9% |
| AI メモリスナップショット 1 件を書き直し永続化 ACK を受け取る<br><code>ai-memory-snapshot</code> | 413 回/s | 2.42 ms | 2.24 ms | 3.48 ms | 14.09 ms | 413 レコード/s | 5.55 MiB | ±2.7% |
| 診断ログ 1 件を追記して永続化 ACK を受け取る<br><code>diagnostic-log</code> | 794 回/s | 1.26 ms | 1.18 ms | 1.74 ms | 7.14 ms | 794 レコード/s | 4.11 MiB | ±4.0% |
| 広告検出：グループメッセージ 1 件を判定・処置する（通信を除く）<br><code>ad-detect-command</code> | 538 回/s | 1.86 ms | 1.75 ms | 2.48 ms | 5.03 ms | 538 レコード/s | 1.82 MiB | ±3.4% |
| ai_chat：返信 1 ターンを生成・送信する（通信と擬人的な間を除く）<br><code>ai-reply-command</code> | 4,195 回/s | 237.8 µs | 184.1 µs | 421.2 µs | 1.31 ms | 4,195 レコード/s | 0 B | ±8.5% |
| cron send_voice：音声 1 件を合成・エンコードして送信する（通信を除く）<br><code>cron-send-voice</code> | 9 回/s | 116.8 ms | 116.3 ms | 121.8 ms | 123.0 ms | 9 レコード/s | 0 B | ±1.7% |
| cron.json のタスク 1 件を途中変更：ホットリロードと再スケジュール（上限規模のタスク表）<br><code>cron-config-reload</code> | 114 回/s | 8.77 ms | 8.29 ms | 10.18 ms | 13.70 ms | 114 レコード/s | 7.31 MiB | ±2.6% |
| Mini App API リクエスト：同期認証パイプライン・グループ詳細集計・参加ログ 24h クエリ（GET /api/chats/detail?e=...）<br><code>mini-app-api-request</code> | 2,855 回/s | 349.7 µs | 300.9 µs | 482.7 µs | 4.10 ms | 2,855 レコード/s | 0 B | ±3.9% |
| Mini App 未認可拒否ページ：診断情報構築と reject.html 属性注入（serveMiniAppRejectHtml）<br><code>mini-app-reject-page</code> | 24,049 回/s | 41.32 µs | 27.37 µs | 71.01 µs | 798.8 µs | 24,049 レコード/s | 0 B | ±1.2% |
| Mini App 単一ページゲート許可：Cookie HMAC-SHA256 検証とロック検査（evaluateMiniAppPageGateRequest）<br><code>mini-app-page-gate-allow</code> | 249,053 回/s | 3.852 µs | 3.184 µs | 7.668 µs | 32.97 µs | 249,053 レコード/s | 28.00 KiB | ±1.3% |
| Mini App ECDH ログインネゴシエーション：事前確認 Ed25519 署名付き一時 X25519 公開鍵・HKDF 鍵導出と暗号化ログインによる 45 分 AES PSK 発行（GET /api/auth/precheck → POST /api/auth/login）<br><code>mini-app-auth-login</code> | 1,440 回/s | 693.3 µs | 662.0 µs | 839.4 µs | 4.22 ms | 1,440 レコード/s | 364.00 KiB | ±1.2% |
| Mini App 保護ギャラリー画像：二層セッション・暗号化クエリ ?e= 検証とキャッシュ応答読込（GET /api/gallery/file?e=...）<br><code>mini-app-gallery-asset</code> | 5,229 回/s | 190.6 µs | 164.6 µs | 244.3 µs | 4.03 ms | 5,229 レコード/s | 0 B | ±2.0% |

## ストレージ · SQLite とメインスレッドキャッシュ

> `bun run perf:identity-database` の実装を再利用。「コールド」は接続のページキャッシュと文キャッシュが空である意味で、OS のページキャッシュを破棄したという意味ではない。

| 操作 | 毎秒呼び出し数 | 平均バッチ時間 | ブロックデバイス書き込み | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| メインスレッドの ID LRU キャッシュを検索する<br><code>main-lru-read</code> | 41,476,244 回/s | 193.1 ns | 0 B | 10.48 KiB | ±3.0% |
| ID を SQLite まで書き通し ACK を待つ<br><code>main-write-through-acked</code> | 44,045 回/s | 2.91 ms | 56.55 MiB | 21.06 KiB | ±2.2% |
| SQLite クエリ（ウォーム接続を再利用）<br><code>storage-read-hot-connection</code> | 396,744 回/s | 20.17 µs | 5.31 MiB | 29.58 KiB | ±1.6% |
| SQLite クエリ（バッチごとに新規接続）<br><code>storage-read-cold-connection</code> | 9,892 回/s | 808.9 µs | 34.02 MiB | 234.48 KiB | ±1.5% |
| SQLite トランザクション書き込み（ウォーム接続を再利用）<br><code>storage-write-hot-connection</code> | 58,979 回/s | 2.17 ms | 73.18 MiB | 165.06 KiB | ±2.5% |
| SQLite トランザクション書き込み（バッチごとに新規接続）<br><code>storage-write-cold-connection</code> | 18,560 回/s | 6.93 ms | 12.62 MiB | 415.75 KiB | ±6.8% |

## コンテナとアルゴリズム

> 本番が実際に使うコンテナとアルゴリズム：通常の上限付きウィンドウと有界の荒らし対策 join ウィンドウは `TimestampDeque`、AI のローリングメモリバッファは `BoundedDeque`。ここではコンテナ自体のコストを計測する。

| コンテナ | 典型的な 1 回の時間 | 毎秒呼び出し数 | ピーク RSS | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| 上限付き時刻スライディングウィンドウの記録と期限切れ削除<br><code>quota-timestamp-window</code> | 16.7 ns | 59,916,478 回/s | 101.47 MiB | 23.26 KiB | ±1.8% |
| 有界 join ウィンドウの飽和記録と期限切れ削除<br><code>join-timestamp-window</code> | 27.5 ns | 36,381,159 回/s | 93.22 MiB | 28.73 KiB | ±4.3% |
| AI 有界ローリングメモリの追加と削除<br><code>bounded-rolling-buffer</code> | 15.4 ns | 65,672,383 回/s | 101.91 MiB | 28.93 KiB | ±11.0% |

## 参加ログ · 25 万件の容量線

> 25 万件を満載した参加ログ上で、現行実装のスナップショットと容量トリムを計測する。

| 操作 | 所要時間 | GC 前の割り当て | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- |
| 参加ログ 25 万件のスナップショットを複製する<br><code>snapshot</code> | 79.82 ms | 1.01 MiB | 5.05 KiB | ±0.5% |
| 参加ログ 25 万件を容量上限まで切り詰める<br><code>capacity</code> | 3.67 ms | 0 B | -4.76 KiB | ±6.2% |

> 再現方法：`bun run perf:full`。

<!-- performance-benchmark:end -->

---

<div align="center">

[← 前のページ：10 Mini App の設定方法と推奨構成](10-mini-app.md) · [📚 ドキュメントホーム](content-table.md) · [⬆️ トップへ戻る](#11-パフォーマンスベンチマーク) · [次のページ：12 よくある質問 →](12-faq.md)

</div>
