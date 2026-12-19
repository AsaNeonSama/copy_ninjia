# 11 パフォーマンスベンチマーク

<p align="center">
  <a href="../cn/11-performance.md">简体中文</a> · <a href="../en/11-performance.md">English</a> · <b>日本語</b>
</p>

<p align="center">
  <a href="content-table.md">📚 ドキュメントホーム</a> · <a href="10-mini-app.md">← 前のページ：10 Mini App の設定方法と推奨構成</a> · <a href="12-faq.md">次のページ：12 よくある質問 →</a>
</p>

---

下の全量ベンチマークの計測値は `bun run perf:full -- --write-doc` によって自動生成され、リリースごとにブロック全体が一括更新されます。
**下の 2 つのマーカーに挟まれた領域は手動で編集しないでください**（3 言語のドキュメントがスクリプトで同時に同期されます）。

- **構造化 JSON レポートの同時出力**：`--write-doc` を付けて実行すると、本ページのベンチマークブロックと同一実行の**構造化レポート全文**（ハードウェア環境、セクション構成、項目別の平均所要時間と変動係数）が、リポジトリルートの `performance-result.json` 内 `fullSuite.lastRun` にアトミックに書き出されます。
- **リリース計測と日常品質ゲートの分離**：全量ベンチマークはリリース時または明示的な指示があった場合のみ実行され、通常の `bun run check` 品質ゲートには含まれません。本番ホットパスの GC・RSS・JIT ハードゲートは `bun run perf:hot-path-gate` が独立して検査します（詳細は [05 開発フローと品質ゲート](05-dev-workflow.md) を参照）。
- **個別シナリオ検証**：個別シナリオおよび `bun run perf:disk-transport` の測定境界と再現手順は [05 開発フロー](05-dev-workflow.md#個別シナリオと伝送ストレス検証) を参照してください。個別検証やホットパスゲートの結果が下の全量ベンチマークブロックを上書きすることはありません。

直近のホットパスゲートは 2026-12-19 04:16 UTC に Bun 1.5.0（`9749a871a`）で合格し、レイテンシと GC のソフト警告はいずれも 0 件でした。校正では 16 シナリオを対象に、定常プロファイリングと残存メモリの測定をそれぞれシナリオごとに独立した 10 個の子プロセスで実行しました。校正値とゲートの実測結果は [`performance-result.json`](../../performance-result.json) の `hotPathProfileGate` に記録されています。

<!-- performance-benchmark:start -->

**直近の全量ベンチマーク** · Bun 1.4.5 · 3 ラウンドの平均 · 2026-12-13T06:01:19Z · プロセス起動からローカル復元完了まで 354.9 ms · グループメッセージ 1 件を基本ディスパッチする 106.1 ns · ai_chat：返信 1 ターンを生成・送信する（通信と擬人的な間を除く） 183.1 µs / 4,551 回/s · 広告検出：グループメッセージ 1 件を判定・処置する（通信を除く） 1.71 ms / 534 回/s

## 実行環境

| 指標 | 計測値 |
| --- | --- |
| ランタイム | Bun 1.4.5 (`a7733435cf40429e3b35c36072769df2052b80f1`) |
| カーネル | linux 6.8.0-155-generic · x64 |
| CPU コア数 | 4 |
| メモリ | 7.76 GiB |
| ラウンド数 | 3 |
| モックデータルート | `performance/` |
| 計測日時 | 2026-12-13T06:01:19Z |

## 総スループットと総 I/O（1 ラウンドあたり）

> I/O は `/proc/self/io` から取得し、コールドスタート・チェーン・ストレージ各子プロセスの全生存期間（フィクスチャ作成を含む）を対象とする。ホットパスと容量線の子プロセスはプロセス内計算のみでファイル I/O を伴わない。「ブロックデバイス読み込み」が 0 のままなのは正常で、書き込んだ直後のフィクスチャを読むため OS のページキャッシュにすべて当たる（本ベンチマークはページキャッシュを破棄しない）。

| 指標 | 計測値 |
| --- | --- |
| 計測オペレーション数 | 448,448,253 |
| プロセス読み込み | 184.32 MiB |
| プロセス書き込み | 185.48 MiB |
| ブロックデバイス読み込み | 44.00 KiB |
| ブロックデバイス書き込み | 235.67 MiB |
| 読み込みシステムコール | 50,047 |
| 書き込みシステムコール | 128,335 |
| モックルート使用量 | 15.11 MiB |
| モックルートファイル数 | 144 |

## コールドパス · 起動リカバリ

> 満載のフィクスチャ上で実際の起動リカバリを実行し、`packages/app/lifecycle.ts` の init 順に段階ごとに計測する。`bot.init()`、コマンドメニュー登録、ブロックリスト再スキャンなどの通信を伴う処理と、2 つの業務 Worker の生成は含まない。

| 段階 | 所要時間 | 変動 |
| --- | --- | --- |
| 本番モジュールを読み込む<br><code>module-graph</code> | 116.3 ms | ±0.9% |
| データルートの単一インスタンスロックを取得する<br><code>instance-lock</code> | 11.93 ms | ±13.0% |
| 中断された原子的書き込みの一時ファイルを削除し、設定ディレクトリ構成を検査する<br><code>orphan-cleanup</code> | 1.69 ms | ±9.8% |
| 実行時状態を読み込み厳密に解析する<br><code>state-load</code> | 1.38 ms | ±3.3% |
| デプロイ設定と AI ペルソナを検証する<br><code>deployment-inputs</code> | 5.55 ms | ±0.9% |
| Disk I/O Worker を生成する<br><code>disk-io-init</code> | 767.5 µs | ±8.2% |
| SQLite とスナップショットからデータを復元する<br><code>persisted-load</code> | 199.0 ms | ±2.6% |
| メインスレッドのホットキャッシュを満たす<br><code>hydrate</code> | 4.92 ms | ±0.9% |
| プロセス起動からローカル復元完了まで<br><code>ready-total</code> | 354.9 ms | ±1.4% |

> このラウンドの復元：ホワイトリスト 8,192 件 · ブロックリスト 8,192 件 · チャット状態 25 件 · チャット Q&A 375 件 · AI メモリスナップショット 25 件、プロセスのピーク RSS 125.47 MiB。

## ホットパス · 本番関数

> シナリオごとに独立プロセスで実行し、ウォームアップ後 7 サンプルの中央値を取る。スループットはその中央値から換算。

| シナリオ | 典型的な 1 回の時間 | 毎秒呼び出し数 | ピーク RSS | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| グループメッセージ 1 件を基本ディスパッチする<br><code>incoming-message-spine</code> | 106.1 ns | 9,431,204 回/s | 100.83 MiB | 15.60 KiB | ±2.2% |
| 直接呼びかけられたメディア 1 件のトリガー文脈と記録ペイロードを構築する<br><code>ai-media-direct-trigger</code> | 3.1 ns | 328,441,917 回/s | 108.09 MiB | 23.55 KiB | ±12.4% |
| username のない送信者を解決する<br><code>sender-no-username</code> | 1.1 ns | 904,568,003 回/s | 92.46 MiB | 27.82 KiB | ±0.8% |
| username が変わらない送信者を解決する<br><code>sender-stable-username</code> | 12.6 ns | 79,661,330 回/s | 93.33 MiB | 28.68 KiB | ±0.5% |
| 同一 chat で user と channel 名義が交互に発言する際の送信者解決<br><code>sender-mixed-identity</code> | 31.3 ns | 31,914,045 回/s | 94.71 MiB | 29.07 KiB | ±0.6% |
| Bot 自身からの空メッセージを拒否する<br><code>self-sent-empty</code> | 0.8 ns | 1,197,797,020 回/s | 91.16 MiB | 28.38 KiB | ±1.0% |
| Bot が直前に送信している状態で、群メッセージが自身の折り返しかを判定する<br><code>self-sent-active</code> | 43.2 ns | 23,240,565 回/s | 92.98 MiB | 28.64 KiB | ±7.1% |
| 現在のチャット状態を直接読む<br><code>chat-state-read</code> | 4.0 ns | 250,445,564 回/s | 91.84 MiB | 27.68 KiB | ±1.1% |
| 状態 Map から 1 チャットを検索する<br><code>chat-state-map-read</code> | 9.5 ns | 105,388,323 回/s | 92.26 MiB | 27.89 KiB | ±1.7% |
| AI 活動スライディングウィンドウを更新する<br><code>ai-activity-window</code> | 31.4 ns | 31,880,592 回/s | 95.71 MiB | 28.97 KiB | ±1.5% |
| AI 活動 LRU の未登録項目を作成する<br><code>ai-activity-lru-miss</code> | 1.102 µs | 908,119 回/s | 118.21 MiB | 24.45 KiB | ±2.2% |
| ローカルの ID 権限を検索する<br><code>identity-permission-read</code> | 40.1 ns | 24,957,693 回/s | 98.17 MiB | 28.41 KiB | ±1.7% |
| 一時 allowlist の日内 qualified 定常状態と付与境界を進める<br><code>temporary-whitelist-activity</code> | 36.3 ns | 27,634,589 回/s | 103.09 MiB | 25.50 KiB | ±4.6% |
| 既存の連投制御ウィンドウを検索する<br><code>flood-window-hit</code> | 45.3 ns | 22,192,535 回/s | 95.07 MiB | 28.68 KiB | ±6.6% |
| 連投制御ウィンドウを追加・削除する<br><code>flood-window-growth</code> | 186.8 ns | 5,369,708 回/s | 103.80 MiB | 22.08 KiB | ±5.6% |
| 定常状態の連投制御ウィンドウを更新する<br><code>flood-window-steady</code> | 207.7 ns | 4,814,939 回/s | 144.02 MiB | 23.41 KiB | ±1.2% |
| 広告検出の空メタデータ高速経路<br><code>ad-empty-metadata</code> | 4.3 ns | 233,711,921 回/s | 93.26 MiB | 27.31 KiB | ±2.0% |
| 広告候補の Worker ペイロードを複製する<br><code>ad-wire-clone</code> | 2.852 µs | 350,771 回/s | 102.08 MiB | 23.78 KiB | ±2.1% |
| 満杯の広告検出キューを拒否する<br><code>ad-capacity-reject</code> | 20.3 ns | 49,379,745 回/s | 102.86 MiB | 24.12 KiB | ±2.3% |
| AI コンテキストメッセージ 1 件を構築する<br><code>buffered-message-build</code> | 172.2 ns | 5,807,955 回/s | 102.30 MiB | 29.26 KiB | ±1.0% |
| AI チャット文脈をプロンプトに描画する<br><code>transcript-render</code> | 33.48 µs | 29,872 回/s | 114.91 MiB | 23.48 KiB | ±0.7% |
| 返信参照を抽出する<br><code>reply-reference</code> | 28.2 ns | 36,343,431 回/s | 102.98 MiB | 24.14 KiB | ±16.0% |
| Telegram entity から @メンションを抽出する<br><code>mention-facts</code> | 34.2 ns | 29,262,757 回/s | 94.89 MiB | 28.20 KiB | ±4.1% |
| entity のないメンション高速経路<br><code>mention-facts-plain</code> | 4.1 ns | 241,980,536 回/s | 92.84 MiB | 27.53 KiB | ±0.6% |
| gag 発言カウンターを更新する<br><code>gag-speak-counter</code> | 37.0 ns | 26,999,067 回/s | 100.27 MiB | 22.93 KiB | ±0.5% |
| 運勢送信レシートを引き受ける<br><code>luck-receipt-fast-path</code> | 15.7 ns | 63,887,454 回/s | 91.87 MiB | 27.13 KiB | ±1.0% |
| パーセントから運勢ランクを検索する<br><code>luck-tier-table</code> | 14.5 ns | 69,130,955 回/s | 91.51 MiB | 26.47 KiB | ±0.6% |
| 秘匿不要のログテキストを検査する<br><code>redact-clean-log</code> | 75.6 ns | 13,223,047 回/s | 92.00 MiB | 27.15 KiB | ±1.6% |
| Mini App バックエンド：二層認証を検証し管理対象グループ状態一覧を集計する<br><code>mini-app-status-route</code> | 7.131 µs | 140,269 回/s | 105.06 MiB | 25.99 KiB | ±1.5% |
| Mini App フロントエンド：ステータス比較・指標整形・FLIP/スプリング補間を計算する<br><code>mini-app-frontend-render</code> | 545.3 ns | 1,834,081 回/s | 112.48 MiB | 35.15 KiB | ±1.2% |

## 完全処理 · コマンドと永続化アクション

> 各行は本番エントリから名前に示した完了点までを実行し、「完全処理能力」は 1 プロセスが毎秒完了できる回数を示す。先頭 7 行は実際の Disk I/O Worker を駆動し、永続化 ACK までを計測する。広告検出と `ai_chat` はモデルと Telegram 通信をプロセス内の固定応答に置き換えるため、プロンプト、状態機械、処置、直列化、ディスクなどのローカル処理をすべて含むが通信時間は含まない。`ai_chat` は返信送信で完了し、30 秒ごとの一括メモリスナップショットを各返信に強制配賦しない。その費用は AI メモリスナップショット行で別に示す。送信前の 1.5～7.5 秒の擬人的な間も実測して差し引く。この待機はチャット単位で CPU を使わず、他のチャットを止めない。cron 音声の行も音声合成モデルと Telegram を固定応答（約 11 秒の WAV）に置き換え、Base64 デコード、WAV 解析、Opus エンコードと送信境界を含む。本番では合成は AI Worker 上で動くが、この行は同一プロセス内で両側をつなぎ、スレッド間の受け渡しは含まない。cron.json の行は途中変更の費用だけを測り、タスクは実行しない。タスク表は本番の上限（128 タスク、各 16 アクション、ローカルソースはデータルート相対）とし、1 タスクを変更するたびに本番と同じ順序でホットリロード対象の 6 ファイルを読み取って厳密に解析し（ローカルソースを 1 件ずつ確認）、スナップショットを置き換えてタスク名でスケジューラを突き合わせる。書き換えと保存はデプロイ側の作業なので計測せず、ファイル監視のデバウンス待ち、その後の広告検出と AI チャットの可用性の再判定、ホットリロードのログも含まない。Mini App の 5 行は `Bun.serve` ルートハンドラ入口からの主要経路を個別に計測する。API リクエスト行は同期認証パイプライン（ヘッダーガード、Telegram WebApp `initData` の HMAC-SHA256 署名と特権管理者チェック、45 分二次認証セッション検証）、管理対象グループ状態および Q&A・ホットメッセージ件数の集計、実際の Disk I/O Worker 経由での過去 24 時間参加ログ取得と 1～24 時間スライディングウィンドウ集計、および AES-256-GCM 暗号化封筒レスポンスの生成・復号と JSON 解析を通しで実行する。残る 4 行は未認可拒否ページの事前分割属性注入、ページゲート Cookie 通過、TLS モード事前確認の Ed25519 署名付き一時 X25519 ECDH + HKDF 暗号化ログインによる 45 分 AES-256 PSK 発行、暗号化クエリ `?e=` 付き保護ギャラリー画像配信のローカル処理を計測する。

| 本番アクション | 完全処理能力 | 平均 1 回時間 | 典型的な時間 (p50) | 低速時の時間 (p95) | 最も遅い 1 回 | 業務レコード処理能力 | ブロックデバイス書き込み | 変動 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 参加ログ 1 件を追記して永続化 ACK を受け取る<br><code>join-log-append</code> | 852 回/s | 1.18 ms | 1.05 ms | 1.65 ms | 8.45 ms | 852 レコード/s | 3.91 MiB | ±7.5% |
| ID ポリシー 128 件を書き込み永続化 ACK を受け取る<br><code>identity-policy-write</code> | 327 回/s | 3.06 ms | 2.87 ms | 5.41 ms | 12.07 ms | 41,842 レコード/s | 21.42 MiB | ±0.9% |
| 一時 allowlist 活動 1 件を記録して SQLite の正確な ACK を受け取る<br><code>temporary-whitelist-write</code> | 702 回/s | 1.43 ms | 1.28 ms | 2.02 ms | 9.20 ms | 702 レコード/s | 3.15 MiB | ±7.3% |
| チャット状態 1 件を書き込み SQLite 永続化 ACK を受け取る<br><code>chat-state-write</code> | 665 回/s | 1.51 ms | 1.41 ms | 2.13 ms | 5.52 ms | 665 レコード/s | 3.13 MiB | ±6.1% |
| チャット Q&A 1 件を書き込み SQLite 永続化 ACK を受け取る<br><code>chat-qa-write</code> | 652 回/s | 1.55 ms | 1.35 ms | 2.43 ms | 8.26 ms | 652 レコード/s | 3.13 MiB | ±10.1% |
| AI メモリスナップショット 1 件を書き直し永続化 ACK を受け取る<br><code>ai-memory-snapshot</code> | 418 回/s | 2.40 ms | 2.20 ms | 3.45 ms | 10.24 ms | 418 レコード/s | 5.55 MiB | ±5.3% |
| 診断ログ 1 件を追記して永続化 ACK を受け取る<br><code>diagnostic-log</code> | 744 回/s | 1.34 ms | 1.25 ms | 1.88 ms | 8.50 ms | 744 レコード/s | 4.11 MiB | ±3.0% |
| 広告検出：グループメッセージ 1 件を判定・処置する（通信を除く）<br><code>ad-detect-command</code> | 534 回/s | 1.87 ms | 1.71 ms | 2.63 ms | 7.38 ms | 534 レコード/s | 1.82 MiB | ±2.9% |
| ai_chat：返信 1 ターンを生成・送信する（通信と擬人的な間を除く）<br><code>ai-reply-command</code> | 4,551 回/s | 217.7 µs | 183.1 µs | 396.2 µs | 659.2 µs | 4,551 レコード/s | 0 B | ±4.3% |
| cron send_voice：音声 1 件を合成・エンコードして送信する（通信を除く）<br><code>cron-send-voice</code> | 9 回/s | 114.0 ms | 113.7 ms | 118.6 ms | 119.4 ms | 9 レコード/s | 0 B | ±0.5% |
| cron.json のタスク 1 件を途中変更：ホットリロードと再スケジュール（上限規模のタスク表）<br><code>cron-config-reload</code> | 113 回/s | 8.83 ms | 8.50 ms | 10.54 ms | 12.14 ms | 113 レコード/s | 7.31 MiB | ±2.7% |
| Mini App API リクエスト：同期認証パイプライン・グループ詳細集計・参加ログ 24h クエリ（GET /api/chats/detail?e=...）<br><code>mini-app-api-request</code> | 3,078 回/s | 323.9 µs | 285.3 µs | 411.8 µs | 3.72 ms | 3,078 レコード/s | 0 B | ±0.7% |
| Mini App 未認可拒否ページ：診断情報構築と reject.html 属性注入（serveMiniAppRejectHtml）<br><code>mini-app-reject-page</code> | 23,809 回/s | 41.75 µs | 27.42 µs | 74.13 µs | 810.4 µs | 23,809 レコード/s | 0 B | ±1.1% |
| Mini App 単一ページゲート許可：Cookie HMAC-SHA256 検証とロック検査（evaluateMiniAppPageGateRequest）<br><code>mini-app-page-gate-allow</code> | 250,545 回/s | 3.834 µs | 3.168 µs | 7.575 µs | 45.22 µs | 250,545 レコード/s | 25.33 KiB | ±0.6% |
| Mini App ECDH ログインネゴシエーション：事前確認 Ed25519 署名付き一時 X25519 公開鍵・HKDF 鍵導出と暗号化ログインによる 45 分 AES PSK 発行（GET /api/auth/precheck → POST /api/auth/login）<br><code>mini-app-auth-login</code> | 1,464 回/s | 682.1 µs | 647.5 µs | 827.5 µs | 4.01 ms | 1,464 レコード/s | 364.00 KiB | ±0.9% |
| Mini App 保護ギャラリー画像：二層セッション・暗号化クエリ ?e= 検証とキャッシュ応答読込（GET /api/gallery/file?e=...）<br><code>mini-app-gallery-asset</code> | 5,250 回/s | 189.7 µs | 159.7 µs | 266.1 µs | 3.27 ms | 5,250 レコード/s | 0 B | ±1.0% |

## ストレージ · SQLite とメインスレッドキャッシュ

> `bun run perf:identity-database` の実装を再利用。「コールド」は接続のページキャッシュと文キャッシュが空である意味で、OS のページキャッシュを破棄したという意味ではない。

| 操作 | 毎秒呼び出し数 | 平均バッチ時間 | ブロックデバイス書き込み | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| メインスレッドの ID LRU キャッシュを検索する<br><code>main-lru-read</code> | 41,466,106 回/s | 193.0 ns | 0 B | 10.71 KiB | ±1.3% |
| ID を SQLite まで書き通し ACK を待つ<br><code>main-write-through-acked</code> | 44,459 回/s | 2.88 ms | 56.55 MiB | 22.36 KiB | ±2.8% |
| SQLite クエリ（ウォーム接続を再利用）<br><code>storage-read-hot-connection</code> | 395,109 回/s | 20.25 µs | 5.31 MiB | 45.95 KiB | ±0.7% |
| SQLite クエリ（バッチごとに新規接続）<br><code>storage-read-cold-connection</code> | 10,167 回/s | 787.1 µs | 34.02 MiB | 232.42 KiB | ±1.7% |
| SQLite トランザクション書き込み（ウォーム接続を再利用）<br><code>storage-write-hot-connection</code> | 60,888 回/s | 2.10 ms | 73.18 MiB | 163.48 KiB | ±2.6% |
| SQLite トランザクション書き込み（バッチごとに新規接続）<br><code>storage-write-cold-connection</code> | 17,856 回/s | 7.19 ms | 12.62 MiB | 416.48 KiB | ±5.4% |

## コンテナとアルゴリズム

> 本番が実際に使うコンテナとアルゴリズム：通常の上限付きウィンドウと有界の荒らし対策 join ウィンドウは `TimestampDeque`、AI のローリングメモリバッファは `BoundedDeque`。ここではコンテナ自体のコストを計測する。

| コンテナ | 典型的な 1 回の時間 | 毎秒呼び出し数 | ピーク RSS | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| 上限付き時刻スライディングウィンドウの記録と期限切れ削除<br><code>quota-timestamp-window</code> | 16.7 ns | 60,325,310 回/s | 102.30 MiB | 23.11 KiB | ±8.9% |
| 有界 join ウィンドウの飽和記録と期限切れ削除<br><code>join-timestamp-window</code> | 28.3 ns | 35,404,096 回/s | 94.94 MiB | 28.57 KiB | ±2.1% |
| AI 有界ローリングメモリの追加と削除<br><code>bounded-rolling-buffer</code> | 17.7 ns | 57,102,469 回/s | 103.02 MiB | 29.76 KiB | ±10.2% |

## 参加ログ · 25 万件の容量線

> 25 万件を満載した参加ログ上で、現行実装のスナップショットと容量トリムを計測する。

| 操作 | 所要時間 | GC 前の割り当て | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- |
| 参加ログ 25 万件のスナップショットを複製する<br><code>snapshot</code> | 79.26 ms | 1.01 MiB | 4.91 KiB | ±0.4% |
| 参加ログ 25 万件を容量上限まで切り詰める<br><code>capacity</code> | 3.51 ms | 0 B | -5.27 KiB | ±1.1% |

> 再現方法：`bun run perf:full`。

<!-- performance-benchmark:end -->

---

<div align="center">

[← 前のページ：10 Mini App の設定方法と推奨構成](10-mini-app.md) · [📚 ドキュメントホーム](content-table.md) · [⬆️ トップへ戻る](#11-パフォーマンスベンチマーク) · [次のページ：12 よくある質問 →](12-faq.md)

</div>
