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

直近のホットパスゲートは 2026-12-23 08:52 UTC に Bun 1.5.0（`9749a871a`）で合格し、レイテンシと GC のソフト警告はいずれも 0 件でした。校正では 16 シナリオを対象に、定常プロファイリングと残存メモリの測定をそれぞれシナリオごとに独立した 10 個の子プロセスで実行しました。校正値とゲートの実測結果は [`performance-result.json`](../../performance-result.json) の `hotPathProfileGate` に記録されています。

<!-- performance-benchmark:start -->

**直近の全量ベンチマーク** · Bun 1.5.0 · 3 ラウンドの平均 · 2026-12-23T08:55:34Z · プロセス起動からローカル復元完了まで 335.2 ms · グループメッセージ 1 件を基本ディスパッチする 106.9 ns · ai_chat：返信 1 ターンを生成・送信する（通信と擬人的な間を除く） 184.6 µs / 4,617 回/s · 広告検出：グループメッセージ 1 件を判定・処置する（通信を除く） 1.67 ms / 518 回/s

## 実行環境

| 指標 | 計測値 |
| --- | --- |
| ランタイム | Bun 1.5.0 (`9749a871ac9f4fec0bc51eea60116890314e5e37`) |
| カーネル | linux 6.8.0-155-generic · x64 |
| CPU コア数 | 4 |
| メモリ | 7.76 GiB |
| ラウンド数 | 3 |
| モックデータルート | `performance/` |
| 計測日時 | 2026-12-23T08:55:34Z |

## 総スループットと総 I/O（1 ラウンドあたり）

> I/O は `/proc/self/io` から取得し、コールドスタート・チェーン・ストレージ各子プロセスの全生存期間（フィクスチャ作成を含む）を対象とする。ホットパスと容量線の子プロセスはプロセス内計算のみでファイル I/O を伴わない。「ブロックデバイス読み込み」が 0 のままなのは正常で、書き込んだ直後のフィクスチャを読むため OS のページキャッシュにすべて当たる（本ベンチマークはページキャッシュを破棄しない）。

| 指標 | 計測値 |
| --- | --- |
| 計測オペレーション数 | 448,448,253 |
| プロセス読み込み | 184.50 MiB |
| プロセス書き込み | 185.48 MiB |
| ブロックデバイス読み込み | 121.33 KiB |
| ブロックデバイス書き込み | 235.67 MiB |
| 読み込みシステムコール | 49,989 |
| 書き込みシステムコール | 128,340 |
| モックルート使用量 | 15.11 MiB |
| モックルートファイル数 | 144 |

## コールドパス · 起動リカバリ

> 満載のフィクスチャ上で実際の起動リカバリを実行し、`packages/app/lifecycle.ts` の init 順に段階ごとに計測する。`bot.init()`、コマンドメニュー登録、ブロックリスト再スキャンなどの通信を伴う処理と、2 つの業務 Worker の生成は含まない。

| 段階 | 所要時間 | 変動 |
| --- | --- | --- |
| 本番モジュールを読み込む<br><code>module-graph</code> | 101.0 ms | ±3.2% |
| データルートの単一インスタンスロックを取得する<br><code>instance-lock</code> | 13.14 ms | ±23.2% |
| 中断された原子的書き込みの一時ファイルを削除し、設定ディレクトリ構成を検査する<br><code>orphan-cleanup</code> | 1.46 ms | ±0.5% |
| 実行時状態を読み込み厳密に解析する<br><code>state-load</code> | 1.45 ms | ±2.5% |
| デプロイ設定と AI ペルソナを検証する<br><code>deployment-inputs</code> | 5.93 ms | ±3.1% |
| Disk I/O Worker を生成する<br><code>disk-io-init</code> | 967.6 µs | ±3.6% |
| SQLite とスナップショットからデータを復元する<br><code>persisted-load</code> | 192.5 ms | ±3.3% |
| メインスレッドのホットキャッシュを満たす<br><code>hydrate</code> | 6.09 ms | ±15.2% |
| プロセス起動からローカル復元完了まで<br><code>ready-total</code> | 335.2 ms | ±2.8% |

> このラウンドの復元：ホワイトリスト 8,192 件 · ブロックリスト 8,192 件 · チャット状態 25 件 · チャット Q&A 375 件 · AI メモリスナップショット 25 件、プロセスのピーク RSS 101.29 MiB。

## ホットパス · 本番関数

> シナリオごとに独立プロセスで実行し、ウォームアップ後 7 サンプルの中央値を取る。スループットはその中央値から換算。

| シナリオ | 典型的な 1 回の時間 | 毎秒呼び出し数 | ピーク RSS | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| グループメッセージ 1 件を基本ディスパッチする<br><code>incoming-message-spine</code> | 106.9 ns | 9,358,160 回/s | 89.34 MiB | 24.54 KiB | ±1.2% |
| 直接呼びかけられたメディア 1 件のトリガー文脈と記録ペイロードを構築する<br><code>ai-media-direct-trigger</code> | 3.0 ns | 334,689,361 回/s | 99.44 MiB | 23.44 KiB | ±5.4% |
| username のない送信者を解決する<br><code>sender-no-username</code> | 1.1 ns | 904,343,173 回/s | 82.16 MiB | 29.31 KiB | ±0.7% |
| username が変わらない送信者を解決する<br><code>sender-stable-username</code> | 13.6 ns | 73,730,189 回/s | 82.53 MiB | 27.31 KiB | ±0.8% |
| 同一 chat で user と channel 名義が交互に発言する際の送信者解決<br><code>sender-mixed-identity</code> | 31.5 ns | 31,785,590 回/s | 83.40 MiB | 26.51 KiB | ±0.8% |
| Bot 自身からの空メッセージを拒否する<br><code>self-sent-empty</code> | 0.8 ns | 1,194,320,196 回/s | 80.26 MiB | 27.49 KiB | ±1.2% |
| Bot が直前に送信している状態で、群メッセージが自身の折り返しかを判定する<br><code>self-sent-active</code> | 42.7 ns | 23,444,584 回/s | 82.23 MiB | 27.43 KiB | ±2.6% |
| 現在のチャット状態を直接読む<br><code>chat-state-read</code> | 4.1 ns | 242,259,156 回/s | 80.61 MiB | 28.72 KiB | ±2.4% |
| 状態 Map から 1 チャットを検索する<br><code>chat-state-map-read</code> | 9.8 ns | 102,065,183 回/s | 81.83 MiB | 28.39 KiB | ±4.0% |
| AI 活動スライディングウィンドウを更新する<br><code>ai-activity-window</code> | 33.1 ns | 30,482,909 回/s | 85.16 MiB | 28.48 KiB | ±9.7% |
| AI 活動 LRU の未登録項目を作成する<br><code>ai-activity-lru-miss</code> | 436.3 ns | 2,292,395 回/s | 103.82 MiB | 28.24 KiB | ±1.5% |
| ローカルの ID 権限を検索する<br><code>identity-permission-read</code> | 41.8 ns | 23,896,751 回/s | 87.23 MiB | 27.42 KiB | ±0.5% |
| 一時 allowlist の日内 qualified 定常状態と付与境界を進める<br><code>temporary-whitelist-activity</code> | 31.5 ns | 31,784,485 回/s | 92.10 MiB | 28.63 KiB | ±2.6% |
| 既存の連投制御ウィンドウを検索する<br><code>flood-window-hit</code> | 46.5 ns | 21,514,614 回/s | 84.60 MiB | 29.06 KiB | ±1.2% |
| 連投制御ウィンドウを追加・削除する<br><code>flood-window-growth</code> | 194.9 ns | 5,139,461 回/s | 94.53 MiB | 19.91 KiB | ±4.4% |
| 定常状態の連投制御ウィンドウを更新する<br><code>flood-window-steady</code> | 223.8 ns | 4,478,429 回/s | 133.64 MiB | 22.72 KiB | ±4.6% |
| 広告検出の空メタデータ高速経路<br><code>ad-empty-metadata</code> | 4.9 ns | 205,488,581 回/s | 81.80 MiB | 27.26 KiB | ±6.3% |
| 広告候補の Worker ペイロードを複製する<br><code>ad-wire-clone</code> | 81.5 ns | 12,272,921 回/s | 88.71 MiB | 24.38 KiB | ±1.6% |
| 満杯の広告検出キューを拒否する<br><code>ad-capacity-reject</code> | 21.4 ns | 46,831,327 回/s | 93.92 MiB | 25.12 KiB | ±1.8% |
| AI コンテキストメッセージ 1 件を構築する<br><code>buffered-message-build</code> | 145.2 ns | 6,891,094 回/s | 101.34 MiB | 31.07 KiB | ±2.4% |
| AI チャット文脈をプロンプトに描画する<br><code>transcript-render</code> | 35.57 µs | 28,123 回/s | 107.10 MiB | 21.88 KiB | ±1.6% |
| 返信参照を抽出する<br><code>reply-reference</code> | 28.4 ns | 35,919,392 回/s | 92.13 MiB | 23.21 KiB | ±14.1% |
| Telegram entity から @メンションを抽出する<br><code>mention-facts</code> | 32.2 ns | 31,091,838 回/s | 83.56 MiB | 27.25 KiB | ±1.5% |
| entity のないメンション高速経路<br><code>mention-facts-plain</code> | 4.1 ns | 243,218,857 回/s | 82.15 MiB | 27.79 KiB | ±2.6% |
| gag 発言カウンターを更新する<br><code>gag-speak-counter</code> | 35.6 ns | 28,222,171 回/s | 90.37 MiB | 24.35 KiB | ±5.8% |
| 運勢送信レシートを引き受ける<br><code>luck-receipt-fast-path</code> | 17.1 ns | 58,350,375 回/s | 82.05 MiB | 28.35 KiB | ±1.6% |
| パーセントから運勢ランクを検索する<br><code>luck-tier-table</code> | 13.8 ns | 72,777,022 回/s | 81.49 MiB | 27.49 KiB | ±6.5% |
| 秘匿不要のログテキストを検査する<br><code>redact-clean-log</code> | 72.2 ns | 13,848,105 回/s | 81.34 MiB | 27.12 KiB | ±1.6% |
| Mini App バックエンド：二層認証を検証し管理対象グループ状態一覧を集計する<br><code>mini-app-status-route</code> | 6.066 µs | 164,884 回/s | 101.03 MiB | 29.71 KiB | ±1.4% |
| Mini App フロントエンド：ステータス比較・指標整形・FLIP/スプリング補間を計算する<br><code>mini-app-frontend-render</code> | 693.7 ns | 1,441,551 回/s | 101.74 MiB | 33.75 KiB | ±0.5% |

## 完全処理 · コマンドと永続化アクション

> 各行は本番エントリから名前に示した完了点までを実行し、「完全処理能力」は 1 プロセスが毎秒完了できる回数を示す。先頭 7 行は実際の Disk I/O Worker を駆動し、永続化 ACK までを計測する。広告検出と `ai_chat` はモデルと Telegram 通信をプロセス内の固定応答に置き換えるため、プロンプト、状態機械、処置、直列化、ディスクなどのローカル処理をすべて含むが通信時間は含まない。`ai_chat` は返信送信で完了し、30 秒ごとの一括メモリスナップショットを各返信に強制配賦しない。その費用は AI メモリスナップショット行で別に示す。送信前の 1.5～7.5 秒の擬人的な間も実測して差し引く。この待機はチャット単位で CPU を使わず、他のチャットを止めない。cron 音声の行も音声合成モデルと Telegram を固定応答（約 11 秒の WAV）に置き換え、Base64 デコード、WAV 解析、Opus エンコードと送信境界を含む。本番では合成は AI Worker 上で動くが、この行は同一プロセス内で両側をつなぎ、スレッド間の受け渡しは含まない。cron.json の行は途中変更の費用だけを測り、タスクは実行しない。タスク表は本番の上限（128 タスク、各 16 アクション、ローカルソースはデータルート相対）とし、1 タスクを変更するたびに本番と同じ順序でホットリロード対象の 6 ファイルを読み取って厳密に解析し（ローカルソースを 1 件ずつ確認）、スナップショットを置き換えてタスク名でスケジューラを突き合わせる。書き換えと保存はデプロイ側の作業なので計測せず、ファイル監視のデバウンス待ち、その後の広告検出と AI チャットの可用性の再判定、ホットリロードのログも含まない。Mini App の 5 行は `Bun.serve` ルートハンドラ入口からの主要経路を個別に計測する。API リクエスト行は同期認証パイプライン（ヘッダーガード、Telegram WebApp `initData` の HMAC-SHA256 署名と特権管理者チェック、45 分二次認証セッション検証）、管理対象グループ状態および Q&A・ホットメッセージ件数の集計、実際の Disk I/O Worker 経由での過去 24 時間参加ログ取得と 1～24 時間スライディングウィンドウ集計、および AES-256-GCM 暗号化封筒レスポンスの生成・復号と JSON 解析を通しで実行する。残る 4 行は未認可拒否ページの事前分割属性注入、ページゲート Cookie 通過、TLS モード事前確認の Ed25519 署名付き一時 X25519 ECDH + HKDF 暗号化ログインによる 45 分 AES-256 PSK 発行、暗号化クエリ `?e=` 付き保護ギャラリー画像配信のローカル処理を計測する。

| 本番アクション | 完全処理能力 | 平均 1 回時間 | 典型的な時間 (p50) | 低速時の時間 (p95) | 最も遅い 1 回 | 業務レコード処理能力 | ブロックデバイス書き込み | 変動 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 参加ログ 1 件を追記して永続化 ACK を受け取る<br><code>join-log-append</code> | 750 回/s | 1.33 ms | 1.19 ms | 1.81 ms | 11.98 ms | 750 レコード/s | 3.91 MiB | ±2.5% |
| ID ポリシー 128 件を書き込み永続化 ACK を受け取る<br><code>identity-policy-write</code> | 343 回/s | 2.92 ms | 2.65 ms | 5.42 ms | 16.75 ms | 43,947 レコード/s | 21.42 MiB | ±3.9% |
| 一時 allowlist 活動 1 件を記録して SQLite の正確な ACK を受け取る<br><code>temporary-whitelist-write</code> | 717 回/s | 1.40 ms | 1.30 ms | 1.82 ms | 6.80 ms | 717 レコード/s | 3.15 MiB | ±7.2% |
| チャット状態 1 件を書き込み SQLite 永続化 ACK を受け取る<br><code>chat-state-write</code> | 679 回/s | 1.48 ms | 1.31 ms | 1.98 ms | 9.55 ms | 679 レコード/s | 3.13 MiB | ±6.5% |
| チャット Q&A 1 件を書き込み SQLite 永続化 ACK を受け取る<br><code>chat-qa-write</code> | 699 回/s | 1.43 ms | 1.30 ms | 1.78 ms | 7.70 ms | 699 レコード/s | 3.13 MiB | ±2.6% |
| AI メモリスナップショット 1 件を書き直し永続化 ACK を受け取る<br><code>ai-memory-snapshot</code> | 454 回/s | 2.20 ms | 2.04 ms | 3.03 ms | 9.58 ms | 454 レコード/s | 5.55 MiB | ±2.8% |
| 診断ログ 1 件を追記して永続化 ACK を受け取る<br><code>diagnostic-log</code> | 790 回/s | 1.27 ms | 1.19 ms | 1.78 ms | 5.26 ms | 790 レコード/s | 4.11 MiB | ±3.3% |
| 広告検出：グループメッセージ 1 件を判定・処置する（通信を除く）<br><code>ad-detect-command</code> | 518 回/s | 1.94 ms | 1.67 ms | 3.50 ms | 9.66 ms | 518 レコード/s | 1.82 MiB | ±6.7% |
| ai_chat：返信 1 ターンを生成・送信する（通信と擬人的な間を除く）<br><code>ai-reply-command</code> | 4,617 回/s | 213.3 µs | 184.6 µs | 412.4 µs | 549.8 µs | 4,617 レコード/s | 0 B | ±2.9% |
| cron send_voice：音声 1 件を合成・エンコードして送信する（通信を除く）<br><code>cron-send-voice</code> | 9 回/s | 116.4 ms | 116.1 ms | 120.8 ms | 122.0 ms | 9 レコード/s | 0 B | ±1.6% |
| cron.json のタスク 1 件を途中変更：ホットリロードと再スケジュール（上限規模のタスク表）<br><code>cron-config-reload</code> | 105 回/s | 9.53 ms | 8.84 ms | 12.67 ms | 15.19 ms | 105 レコード/s | 7.31 MiB | ±4.2% |
| Mini App API リクエスト：同期認証パイプライン・グループ詳細集計・参加ログ 24h クエリ（GET /api/chats/detail?e=...）<br><code>mini-app-api-request</code> | 2,925 回/s | 340.8 µs | 297.7 µs | 470.4 µs | 4.03 ms | 2,925 レコード/s | 0 B | ±0.9% |
| Mini App 未認可拒否ページ：診断情報構築と reject.html 属性注入（serveMiniAppRejectHtml）<br><code>mini-app-reject-page</code> | 29,876 回/s | 33.25 µs | 18.76 µs | 63.61 µs | 888.9 µs | 29,876 レコード/s | 0 B | ±1.8% |
| Mini App 単一ページゲート許可：Cookie HMAC-SHA256 検証とロック検査（evaluateMiniAppPageGateRequest）<br><code>mini-app-page-gate-allow</code> | 260,825 回/s | 3.664 µs | 2.959 µs | 5.937 µs | 45.06 µs | 260,825 レコード/s | 28.00 KiB | ±2.3% |
| Mini App ECDH ログインネゴシエーション：事前確認 Ed25519 署名付き一時 X25519 公開鍵・HKDF 鍵導出と暗号化ログインによる 45 分 AES PSK 発行（GET /api/auth/precheck → POST /api/auth/login）<br><code>mini-app-auth-login</code> | 1,402 回/s | 712.1 µs | 670.4 µs | 913.2 µs | 3.80 ms | 1,402 レコード/s | 364.00 KiB | ±1.2% |
| Mini App 保護ギャラリー画像：二層セッション・暗号化クエリ ?e= 検証とキャッシュ応答読込（GET /api/gallery/file?e=...）<br><code>mini-app-gallery-asset</code> | 5,219 回/s | 190.9 µs | 158.6 µs | 268.8 µs | 3.47 ms | 5,219 レコード/s | 0 B | ±1.9% |

## ストレージ · SQLite とメインスレッドキャッシュ

> `bun run perf:identity-database` の実装を再利用。「コールド」は接続のページキャッシュと文キャッシュが空である意味で、OS のページキャッシュを破棄したという意味ではない。

| 操作 | 毎秒呼び出し数 | 平均バッチ時間 | ブロックデバイス書き込み | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| メインスレッドの ID LRU キャッシュを検索する<br><code>main-lru-read</code> | 39,398,633 回/s | 203.1 ns | 0 B | 13.20 KiB | ±1.8% |
| ID を SQLite まで書き通し ACK を待つ<br><code>main-write-through-acked</code> | 50,321 回/s | 2.54 ms | 56.55 MiB | 17.10 KiB | ±2.2% |
| SQLite クエリ（ウォーム接続を再利用）<br><code>storage-read-hot-connection</code> | 355,333 回/s | 22.54 µs | 5.31 MiB | 23.05 KiB | ±3.2% |
| SQLite クエリ（バッチごとに新規接続）<br><code>storage-read-cold-connection</code> | 8,905 回/s | 898.9 µs | 34.02 MiB | 218.49 KiB | ±2.4% |
| SQLite トランザクション書き込み（ウォーム接続を再利用）<br><code>storage-write-hot-connection</code> | 57,255 回/s | 2.24 ms | 73.18 MiB | 156.63 KiB | ±4.2% |
| SQLite トランザクション書き込み（バッチごとに新規接続）<br><code>storage-write-cold-connection</code> | 17,995 回/s | 7.13 ms | 12.62 MiB | 440.46 KiB | ±4.9% |

## コンテナとアルゴリズム

> 本番が実際に使うコンテナとアルゴリズム：通常の上限付きウィンドウと有界の荒らし対策 join ウィンドウは `TimestampDeque`、AI のローリングメモリバッファは `BoundedDeque`。ここではコンテナ自体のコストを計測する。

| コンテナ | 典型的な 1 回の時間 | 毎秒呼び出し数 | ピーク RSS | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- | --- |
| 上限付き時刻スライディングウィンドウの記録と期限切れ削除<br><code>quota-timestamp-window</code> | 16.8 ns | 59,860,688 回/s | 84.57 MiB | 24.13 KiB | ±6.6% |
| 有界 join ウィンドウの飽和記録と期限切れ削除<br><code>join-timestamp-window</code> | 27.7 ns | 36,117,451 回/s | 84.66 MiB | 28.59 KiB | ±3.6% |
| AI 有界ローリングメモリの追加と削除<br><code>bounded-rolling-buffer</code> | 17.6 ns | 57,239,855 回/s | 92.34 MiB | 30.51 KiB | ±6.7% |

## 参加ログ · 25 万件の容量線

> 25 万件を満載した参加ログ上で、現行実装のスナップショットと容量トリムを計測する。

| 操作 | 所要時間 | GC 前の割り当て | GC 後の残存 | 変動 |
| --- | --- | --- | --- | --- |
| 参加ログ 25 万件のスナップショットを複製する<br><code>snapshot</code> | 84.34 ms | 1.05 MiB | 6.20 KiB | ±0.8% |
| 参加ログ 25 万件を容量上限まで切り詰める<br><code>capacity</code> | 3.49 ms | 0 B | -7.38 KiB | ±2.2% |

> 再現方法：`bun run perf:full`。

<!-- performance-benchmark:end -->

---

<div align="center">

[← 前のページ：10 Mini App の設定方法と推奨構成](10-mini-app.md) · [📚 ドキュメントホーム](content-table.md) · [⬆️ トップへ戻る](#11-パフォーマンスベンチマーク) · [次のページ：12 よくある質問 →](12-faq.md)

</div>
