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

直近のホットパスゲートは 2027-01-01 12:35 UTC に Bun 1.5.0（`9749a871a`）で合格し、レイテンシと GC のソフト警告はいずれも 0 件でした。校正では 16 シナリオを対象に、定常プロファイリングと残存メモリの測定をそれぞれシナリオごとに独立した 10 個の子プロセスで実行しました。校正値とゲートの実測結果は [`performance-result.json`](../../performance-result.json) の `hotPathProfileGate` に記録されています。

<!-- performance-benchmark:start -->

**直近の全量ベンチマーク** · Bun 1.5.0 · 3 ラウンドの平均 · 2027-01-01T12:38:58Z · プロセス起動からローカル復元完了まで 353.6 ms · グループメッセージ 1 件を基本ディスパッチする 108.7 ns · ai_chat：返信 1 ターンを生成・送信する（通信と擬人的な間を除く） 183.7 µs / 4,327 回/s · 広告検出：グループメッセージ 1 件を判定・処置する（通信を除く） 1.87 ms / 514 回/s

## 実行環境

| 指標 | 計測値 |
| --- | --- |
| ランタイム | Bun 1.5.0 (`9749a871ac9f4fec0bc51eea60116890314e5e37`) |
| カーネル | linux 6.8.0-163-generic · x64 |
| CPU コア数 | 4 |
| メモリ | 7.76 GiB |
| ラウンド数 | 3 |
| モックデータルート | `performance/` |
| 計測日時 | 2027-01-01T12:38:58Z |

## 総スループットと総 I/O（1 ラウンドあたり）

> I/O は `/proc/self/io` から取得し、コールドスタート・チェーン・ストレージ各子プロセスの全生存期間（フィクスチャ作成を含む）を対象とする。ホットパスと容量線の子プロセスはプロセス内計算のみでファイル I/O を伴わない。「ブロックデバイス読み込み」が 0 のままなのは正常で、書き込んだ直後のフィクスチャを読むため OS のページキャッシュにすべて当たる（本ベンチマークはページキャッシュを破棄しない）。

| 指標 | 計測値 |
| --- | --- |
| 計測オペレーション数 | 448,448,253 |
| プロセス読み込み | 188.75 MiB |
| プロセス書き込み | 185.48 MiB |
| ブロックデバイス読み込み | 85.33 KiB |
| ブロックデバイス書き込み | 235.67 MiB |
| 読み込みシステムコール | 50,785 |
| 書き込みシステムコール | 128,383 |
| モックルート使用量 | 17.57 MiB |
| モックルートファイル数 | 172 |

## コールドパス · 起動リカバリ

> 満載のフィクスチャ上で実際の起動リカバリを実行し、`packages/app/lifecycle.ts` の init 順に段階ごとに計測する。`bot.init()`、コマンドメニュー登録、ブロックリスト再スキャンなどの通信を伴う処理と、2 つの業務 Worker の生成は含まない。

| 段階 | 所要時間 | 変動 |
| --- | --- | --- |
| 本番モジュールを読み込む<br><code>module-graph</code> | 99.15 ms | ±0.6% |
| データルートの単一インスタンスロックを取得する<br><code>instance-lock</code> | 12.95 ms | ±11.9% |
| 中断された原子的書き込みの一時ファイルを削除し、設定ディレクトリ構成を検査する<br><code>orphan-cleanup</code> | 1.43 ms | ±2.4% |
| 実行時状態を読み込み厳密に解析する<br><code>state-load</code> | 1.53 ms | ±3.7% |
| デプロイ設定と AI ペルソナを検証する<br><code>deployment-inputs</code> | 5.69 ms | ±0.8% |
| Disk I/O Worker を生成する<br><code>disk-io-init</code> | 929.8 µs | ±3.6% |
| SQLite とスナップショットからデータを復元する<br><code>persisted-load</code> | 202.7 ms | ±0.3% |
| メインスレッドのホットキャッシュを満たす<br><code>hydrate</code> | 16.88 ms | ±0.1% |
| プロセス起動からローカル復元完了まで<br><code>ready-total</code> | 353.6 ms | ±0.8% |

> このラウンドの復元：ホワイトリスト 8,192 件 · ブロックリスト 8,192 件 · 広告パックブロックリスト 768 件 · 一時免除 8,192 件 · チャット状態 25 件 · チャット Q&A 375 件 · AI メモリスナップショット 25 件 · `/wed` 名簿 25 グループ（51,200 名） · TOTP 有効、プロセスのピーク RSS 119.11 MiB。

## ホットパス · 本番関数

> シナリオごとに独立プロセスで実行し、ウォームアップ後 7 サンプルの中央値を取る。スループットはその中央値から換算。

| シナリオ | 典型的な 1 回の時間 | 毎秒呼び出し数 | ピーク RSS | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| グループメッセージ 1 件を基本ディスパッチする<br><code>incoming-message-spine</code> | 108.7 ns | 9,214,112 回/s | 91.84 MiB | 23.68 KiB | ±4.5% |
| 直接呼びかけられたメディア 1 件のトリガー文脈と記録ペイロードを構築する<br><code>ai-media-direct-trigger</code> | 3.1 ns | 322,967,381 回/s | 100.60 MiB | 24.17 KiB | ±11.0% |
| username のない送信者を解決する<br><code>sender-no-username</code> | 1.1 ns | 887,397,337 回/s | 82.60 MiB | 29.47 KiB | ±1.0% |
| username が変わらない送信者を解決する<br><code>sender-stable-username</code> | 13.2 ns | 76,045,551 回/s | 82.86 MiB | 29.06 KiB | ±3.3% |
| 同一 chat で user と channel 名義が交互に発言する際の送信者解決<br><code>sender-mixed-identity</code> | 30.6 ns | 32,718,092 回/s | 83.87 MiB | 28.67 KiB | ±0.5% |
| Bot 自身からの空メッセージを拒否する<br><code>self-sent-empty</code> | 0.8 ns | 1,190,539,418 回/s | 80.39 MiB | 27.07 KiB | ±1.1% |
| Bot が直前に送信している状態で、群メッセージが自身の折り返しかを判定する<br><code>self-sent-active</code> | 42.4 ns | 23,598,567 回/s | 82.11 MiB | 27.62 KiB | ±2.4% |
| 現在のチャット状態を直接読む<br><code>chat-state-read</code> | 4.0 ns | 248,581,904 回/s | 80.98 MiB | 27.64 KiB | ±1.8% |
| 状態 Map から 1 チャットを検索する<br><code>chat-state-map-read</code> | 9.3 ns | 107,753,057 回/s | 82.23 MiB | 28.18 KiB | ±3.3% |
| AI 活動スライディングウィンドウを更新する<br><code>ai-activity-window</code> | 32.0 ns | 31,463,246 回/s | 84.94 MiB | 26.14 KiB | ±8.0% |
| AI 活動 LRU の未登録項目を作成する<br><code>ai-activity-lru-miss</code> | 419.1 ns | 2,387,082 回/s | 104.69 MiB | 28.23 KiB | ±2.0% |
| ローカルの ID 権限を検索する<br><code>identity-permission-read</code> | 39.6 ns | 25,244,260 回/s | 87.78 MiB | 28.17 KiB | ±0.6% |
| 一時 allowlist の日内 qualified 定常状態と付与境界を進める<br><code>temporary-whitelist-activity</code> | 31.3 ns | 31,949,085 回/s | 92.70 MiB | 28.71 KiB | ±1.1% |
| 既存の連投制御ウィンドウを検索する<br><code>flood-window-hit</code> | 45.0 ns | 22,218,609 回/s | 85.10 MiB | 28.27 KiB | ±0.8% |
| 連投制御ウィンドウを追加・削除する<br><code>flood-window-growth</code> | 181.2 ns | 5,518,970 回/s | 94.18 MiB | 20.44 KiB | ±0.7% |
| 定常状態の連投制御ウィンドウを更新する<br><code>flood-window-steady</code> | 212.0 ns | 4,726,785 回/s | 133.79 MiB | 21.75 KiB | ±4.5% |
| 広告検出の空メタデータ高速経路<br><code>ad-empty-metadata</code> | 4.4 ns | 228,827,824 回/s | 82.01 MiB | 28.64 KiB | ±2.0% |
| 広告候補の Worker ペイロードを複製する<br><code>ad-wire-clone</code> | 80.6 ns | 12,403,672 回/s | 89.14 MiB | 23.59 KiB | ±1.2% |
| 満杯の広告検出キューを拒否する<br><code>ad-capacity-reject</code> | 20.1 ns | 49,822,849 回/s | 107.96 MiB | 26.09 KiB | ±0.5% |
| AI コンテキストメッセージ 1 件を構築する<br><code>buffered-message-build</code> | 131.0 ns | 7,631,606 回/s | 99.28 MiB | 28.28 KiB | ±0.9% |
| AI チャット文脈をプロンプトに描画する<br><code>transcript-render</code> | 33.66 µs | 29,711 回/s | 107.56 MiB | 21.34 KiB | ±1.4% |
| 返信参照を抽出する<br><code>reply-reference</code> | 28.0 ns | 36,465,623 回/s | 92.36 MiB | 24.30 KiB | ±15.3% |
| Telegram entity から @メンションを抽出する<br><code>mention-facts</code> | 31.8 ns | 31,433,176 回/s | 84.40 MiB | 28.41 KiB | ±0.9% |
| entity のないメンション高速経路<br><code>mention-facts-plain</code> | 4.1 ns | 245,412,152 回/s | 82.18 MiB | 29.24 KiB | ±2.1% |
| gag 発言カウンターを更新する<br><code>gag-speak-counter</code> | 36.5 ns | 27,426,485 回/s | 90.57 MiB | 23.27 KiB | ±3.3% |
| 運勢送信レシートを引き受ける<br><code>luck-receipt-fast-path</code> | 16.5 ns | 60,656,162 回/s | 81.49 MiB | 29.10 KiB | ±3.4% |
| パーセントから運勢ランクを検索する<br><code>luck-tier-table</code> | 13.2 ns | 75,766,486 回/s | 82.21 MiB | 28.54 KiB | ±1.3% |
| 秘匿不要のログテキストを検査する<br><code>redact-clean-log</code> | 69.6 ns | 14,376,527 回/s | 81.49 MiB | 27.25 KiB | ±1.5% |
| Mini App バックエンド：二層認証を検証し管理対象グループ状態一覧を集計する<br><code>mini-app-status-route</code> | 5.778 µs | 173,147 回/s | 100.38 MiB | 28.11 KiB | ±2.1% |
| Mini App フロントエンド：ステータス比較・指標整形・FLIP/スプリング補間を計算する<br><code>mini-app-frontend-render</code> | 676.3 ns | 1,478,731 回/s | 102.18 MiB | 32.84 KiB | ±0.5% |

## 完全処理 · コマンドと永続化アクション

> 各行は本番エントリから名前に示した完了点までを実行し、「完全処理能力」は 1 プロセスが毎秒完了できる回数を示す。先頭 7 行は実際の Disk I/O Worker を駆動し、永続化 ACK までを計測する。広告検出と `ai_chat` はモデルと Telegram 通信をプロセス内の固定応答に置き換えるため、プロンプト、状態機械、処置、直列化、ディスクなどのローカル処理をすべて含むが通信時間は含まない。`ai_chat` は返信送信で完了し、30 秒ごとの一括メモリスナップショットを各返信に強制配賦しない。その費用は AI メモリスナップショット行で別に示す。送信前の 1.5～7.5 秒の擬人的な間も実測して差し引く。この待機はチャット単位で CPU を使わず、他のチャットを止めない。cron 音声の行も音声合成モデルと Telegram を固定応答（約 11 秒の WAV）に置き換え、Base64 デコード、WAV 解析、Opus エンコードと送信境界を含む。本番では合成は AI Worker 上で動くが、この行は同一プロセス内で両側をつなぎ、スレッド間の受け渡しは含まない。cron.json の行は途中変更の費用だけを測り、タスクは実行しない。タスク表は本番の上限（128 タスク、各 16 アクション、ローカルソースはデータルート相対）とし、1 タスクを変更するたびに本番と同じ順序でホットリロード対象の 6 ファイルを読み取って厳密に解析し（ローカルソースを 1 件ずつ確認）、スナップショットを置き換えてタスク名でスケジューラを突き合わせる。書き換えと保存はデプロイ側の作業なので計測せず、ファイル監視のデバウンス待ち、その後の広告検出と AI チャットの可用性の再判定、ホットリロードのログも含まない。Mini App の 5 行は `Bun.serve` ルートハンドラ入口からの主要経路を個別に計測する。API リクエスト行は同期認証パイプライン（ヘッダーガード、Telegram WebApp `initData` の HMAC-SHA256 署名と特権管理者チェック、45 分二次認証セッション検証）、管理対象グループ状態および Q&A・ホットメッセージ件数の集計、実際の Disk I/O Worker 経由での過去 24 時間参加ログ取得と 1～24 時間スライディングウィンドウ集計、および AES-256-GCM 暗号化封筒レスポンスの生成・復号と JSON 解析を通しで実行する。残る 4 行は未認可拒否ページの事前分割属性注入、ページゲート Cookie 通過、TLS モード事前確認の Ed25519 署名付き一時 X25519 ECDH + HKDF 暗号化ログインによる 45 分 AES-256 PSK 発行、暗号化クエリ `?e=` 付き保護ギャラリー画像配信のローカル処理を計測する。

| 本番アクション | 完全処理能力 | 平均 1 回時間 | 典型的な時間 (p50) | 低速時の時間 (p95) | 最も遅い 1 回 | 業務レコード処理能力 | ブロックデバイス書き込み | 変動 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 参加ログ 1 件を追記して永続化 ACK を受け取る<br><code>join-log-append</code> | 961 回/s | 1.04 ms | 948.8 µs | 1.40 ms | 7.23 ms | 961 レコード/s | 3.91 MiB | ±2.6% |
| ID ポリシー 128 件を書き込み永続化 ACK を受け取る<br><code>identity-policy-write</code> | 349 回/s | 2.87 ms | 2.58 ms | 5.33 ms | 17.10 ms | 44,625 レコード/s | 21.42 MiB | ±3.6% |
| 一時 allowlist 活動 1 件を記録して SQLite の正確な ACK を受け取る<br><code>temporary-whitelist-write</code> | 735 回/s | 1.37 ms | 1.31 ms | 1.89 ms | 4.05 ms | 735 レコード/s | 3.15 MiB | ±9.6% |
| チャット状態 1 件を書き込み SQLite 永続化 ACK を受け取る<br><code>chat-state-write</code> | 714 回/s | 1.40 ms | 1.27 ms | 1.89 ms | 8.56 ms | 714 レコード/s | 3.13 MiB | ±1.6% |
| チャット Q&A 1 件を書き込み SQLite 永続化 ACK を受け取る<br><code>chat-qa-write</code> | 705 回/s | 1.43 ms | 1.36 ms | 1.81 ms | 7.11 ms | 705 レコード/s | 3.13 MiB | ±8.2% |
| AI メモリスナップショット 1 件を書き直し永続化 ACK を受け取る<br><code>ai-memory-snapshot</code> | 413 回/s | 2.43 ms | 2.21 ms | 3.37 ms | 15.26 ms | 413 レコード/s | 5.55 MiB | ±6.3% |
| 診断ログ 1 件を追記して永続化 ACK を受け取る<br><code>diagnostic-log</code> | 739 回/s | 1.36 ms | 1.26 ms | 1.82 ms | 7.47 ms | 739 レコード/s | 4.11 MiB | ±8.4% |
| 広告検出：グループメッセージ 1 件を判定・処置する（通信を除く）<br><code>ad-detect-command</code> | 514 回/s | 1.94 ms | 1.87 ms | 2.49 ms | 4.47 ms | 514 レコード/s | 1.82 MiB | ±2.1% |
| ai_chat：返信 1 ターンを生成・送信する（通信と擬人的な間を除く）<br><code>ai-reply-command</code> | 4,327 回/s | 228.9 µs | 183.7 µs | 455.1 µs | 1.14 ms | 4,327 レコード/s | 0 B | ±5.2% |
| cron send_voice：音声 1 件を合成・エンコードして送信する（通信を除く）<br><code>cron-send-voice</code> | 9 回/s | 114.5 ms | 114.7 ms | 118.0 ms | 119.5 ms | 9 レコード/s | 0 B | ±1.3% |
| cron.json のタスク 1 件を途中変更：ホットリロードと再スケジュール（上限規模のタスク表）<br><code>cron-config-reload</code> | 120 回/s | 8.30 ms | 7.83 ms | 10.32 ms | 13.19 ms | 120 レコード/s | 7.31 MiB | ±0.8% |
| Mini App API リクエスト：同期認証パイプライン・グループ詳細集計・参加ログ 24h クエリ（GET /api/chats/detail?e=...）<br><code>mini-app-api-request</code> | 3,140 回/s | 317.5 µs | 276.7 µs | 420.2 µs | 3.90 ms | 3,140 レコード/s | 0 B | ±2.3% |
| Mini App 未認可拒否ページ：診断情報構築と reject.html 属性注入（serveMiniAppRejectHtml）<br><code>mini-app-reject-page</code> | 31,064 回/s | 32.00 µs | 18.53 µs | 63.51 µs | 793.6 µs | 31,064 レコード/s | 0 B | ±0.9% |
| Mini App 単一ページゲート許可：Cookie HMAC-SHA256 検証とロック検査（evaluateMiniAppPageGateRequest）<br><code>mini-app-page-gate-allow</code> | 265,537 回/s | 3.592 µs | 2.918 µs | 5.688 µs | 56.78 µs | 265,537 レコード/s | 28.00 KiB | ±1.7% |
| Mini App ECDH ログインネゴシエーション：事前確認 Ed25519 署名付き一時 X25519 公開鍵・HKDF 鍵導出と暗号化ログインによる 45 分 AES PSK 発行（GET /api/auth/precheck → POST /api/auth/login）<br><code>mini-app-auth-login</code> | 1,451 回/s | 688.1 µs | 648.3 µs | 867.6 µs | 3.64 ms | 1,451 レコード/s | 364.00 KiB | ±0.3% |
| Mini App 保護ギャラリー画像：二層セッション・暗号化クエリ ?e= 検証とキャッシュ応答読込（GET /api/gallery/file?e=...）<br><code>mini-app-gallery-asset</code> | 5,591 回/s | 178.1 µs | 149.9 µs | 244.5 µs | 3.36 ms | 5,591 レコード/s | 0 B | ±0.9% |

## ストレージ · SQLite とメインスレッドキャッシュ

> `bun run perf:identity-database` の実装を再利用。「コールド」は接続のページキャッシュと文キャッシュが空である意味で、OS のページキャッシュを破棄したという意味ではない。

| 操作 | 毎秒呼び出し数 | 平均バッチ時間 | ブロックデバイス書き込み | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| メインスレッドの ID LRU キャッシュを検索する<br><code>main-lru-read</code> | 41,002,494 回/s | 195.1 ns | 0 B | 15.17 KiB | ±0.8% |
| ID を SQLite まで書き通し ACK を待つ<br><code>main-write-through-acked</code> | 44,479 回/s | 2.88 ms | 56.55 MiB | 19.12 KiB | ±3.1% |
| SQLite クエリ（ウォーム接続を再利用）<br><code>storage-read-hot-connection</code> | 390,886 回/s | 20.47 µs | 5.31 MiB | 120.96 KiB | ±1.1% |
| SQLite クエリ（バッチごとに新規接続）<br><code>storage-read-cold-connection</code> | 7,601 回/s | 1.05 ms | 34.02 MiB | 267.75 KiB | ±2.0% |
| SQLite トランザクション書き込み（ウォーム接続を再利用）<br><code>storage-write-hot-connection</code> | 57,673 回/s | 2.22 ms | 73.18 MiB | 166.73 KiB | ±2.2% |
| SQLite トランザクション書き込み（バッチごとに新規接続）<br><code>storage-write-cold-connection</code> | 18,591 回/s | 6.90 ms | 12.62 MiB | 440.35 KiB | ±5.1% |

## コンテナとアルゴリズム

> 本番が実際に使うコンテナとアルゴリズム：通常の上限付きウィンドウと有界の荒らし対策 join ウィンドウは `TimestampDeque`、AI のローリングメモリバッファは `BoundedDeque`。ここではコンテナ自体のコストを計測する。

| コンテナ | 典型的な 1 回の時間 | 毎秒呼び出し数 | ピーク RSS | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| 上限付き時刻スライディングウィンドウの記録と期限切れ削除<br><code>quota-timestamp-window</code> | 16.9 ns | 59,255,558 回/s | 84.67 MiB | 23.99 KiB | ±4.7% |
| 有界 join ウィンドウの飽和記録と期限切れ削除<br><code>join-timestamp-window</code> | 27.4 ns | 36,523,258 回/s | 85.24 MiB | 28.46 KiB | ±3.4% |
| AI 有界ローリングメモリの追加と削除<br><code>bounded-rolling-buffer</code> | 16.5 ns | 61,669,683 回/s | 93.21 MiB | 28.86 KiB | ±12.0% |

## 参加ログ · 25 万件の容量線

> 25 万件を満載した参加ログ上で、現行実装のスナップショットと容量トリムを計測する。

| 操作 | 所要時間 | GC 前の割り当て | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- |
| 参加ログ 25 万件のスナップショットを複製する<br><code>snapshot</code> | 83.48 ms | 1.05 MiB | 6.21 KiB | ±0.6% |
| 参加ログ 25 万件を容量上限まで切り詰める<br><code>capacity</code> | 3.39 ms | 0 B | -7.95 KiB | ±0.5% |

> 再現方法：`bun run perf:full`。

<!-- performance-benchmark:end -->

---

<div align="center">

[← 前のページ：10 Mini App の設定方法と推奨構成](10-mini-app.md) · [📚 ドキュメントホーム](content-table.md) · [⬆️ トップへ戻る](#11-パフォーマンスベンチマーク) · [次のページ：12 よくある質問 →](12-faq.md)

</div>
