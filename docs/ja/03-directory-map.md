# 03 ディレクトリ構成とコード配置

<p align="center">
  <a href="../cn/03-directory-map.md">简体中文</a> · <a href="../en/03-directory-map.md">English</a> · <b>日本語</b>
</p>

<p align="center">
  <a href="content-table.md">📚 開発者ドキュメント TOP</a> · <a href="02-architecture.md">← 前のページ：02 アーキテクチャ</a> · <a href="04-invariants.md">次のページ：04 不変条件 →</a>
</p>

---

このドキュメントでは、「どの機能のコードがどこにあるか」「新しいコードをどこに配置すべきか」を整理します。コーディングスタイルや引数の上限数、`import type` などの詳細ルールは ESLint および [`AGENTS.md`](../../AGENTS.md) で定義されているため、ここでは配置と責務に焦点を当てます。

## ディレクトリの責務

- **`LICENSES/`**
  - **内容**：プロジェクトの MIT [`LICENSE`](../../LICENSES/LICENSE)、漢字異体字データの [`Unicode-3.0.txt`](../../LICENSES/Unicode-3.0.txt)、ポリフェーズ音声リサンプリングの [`audio-resample-polyphase-MIT.txt`](../../LICENSES/audio-resample-polyphase-MIT.txt)、および Opus 音声エンコード関連の [`audio-encode-opus-MIT.txt`](../../LICENSES/audio-encode-opus-MIT.txt) と [`libopus-BSD.txt`](../../LICENSES/libopus-BSD.txt)。
- **`packages/app/`**
  - **責務**：起動・停止ライフサイクル、既存デプロイ設定の起動時バリデーション、`config/` ホットリロードの監視と伝播、ハンドラー登録、コマンドメニュー初期化、update runner、各種ライフサイクルの依存注入（composition）。
  - **代表ファイル**：`lifecycle.ts`、`lifecycle/`（`maintenance.ts`、`shutdown.ts`、`signals.ts`）、`lifecycleDependencies.ts`、`configReload.ts`、`registerHandlers.ts`、`updatePreamble.ts`、`updateRunner.ts` / `updateFetcher.ts`。`ApplicationLifecycleDependencies` は composition オブジェクトから型推論して同階層に配置。
- **`packages/commands/`**
  - **責務**：明示的なスラッシュコマンドハンドラーを機能単位で集約。サブコマンドは各領域内で振り分け、共通の権限・設定ゲートは専用モジュールへ分離。
  - **代表ファイル**：
    - 基本・管理コマンド：`copy.ts`、`icon.ts`、`mood.ts`、`block.ts`、`adDetect.ts`、`adDetectBlacklist.ts` と `adDetect/`（`blacklistTargets.ts`）、`info.ts`、`deferredCommands.ts`（`/h_image`、`/info`、`/send` の非同期音声合成、`/batch_kick`、`/block enable` の横断 BAN で共用される遅延コマンドエグゼキューター）、`blocklistFanOut.ts`（全グループ横断 BAN のファンアウト）、`mute.ts`、`batchKick.ts` と `batchKick/`（`preflight.ts`、`runner.ts`）、`targetResolution.ts`、`configGate.ts`、`arguments.ts`。
    - グループ Q&A・抽選・画像庫：`qa.ts` と `qa/`（`board.ts`、`fieldRules.ts`、`ingress.ts`、`notices.ts`、`rendering.ts`、`session.ts`）、`wed.ts` と `wed/`（`memberReview.ts`、`messages.ts`、`persistence.ts`、`rendering.ts`）、`hImage.ts` と `hImage/`（抽選・追加）。
    - 発言制限・削除・おみくじ：`/gag` は入口を `gag.ts`、ライフサイクル・インライン・通知・更新・純粋描画を `gag/runtime.ts`、`gag/inline.ts`、`gag/notices.ts`、`gag/refresh.ts`、`gag/rendering.ts` に分離。`/delete_message` はコマンドとメッセージ ingress を `deleteMessage.ts`、削除キューと停止時ドレインを `deleteMessage/queue.ts` が担当。インラインおみくじは `luckChallenge/`（`cache.ts`、`draw.ts`、`key.ts`、`rateLimit.ts`、`receipt.ts`、`rendering.ts`、`telegramAdapter.ts`。`index.ts` は薄い公開ファサード）が担当。
- **`packages/mini-app-api-server/`**
  - **責務**：スーパー管理者専用の Telegram Mini App 管理コンソールのサーバー側。`packages/` 配下の定数・型・機能モジュールを bot サービスと共有します：
    - **機能とデータビュー**：256-bit 一時セッション鍵と AES-256-GCM 業務ペイロード暗号化通信、実行状態と AI 機嫌切替、初期化済みグループ管理（1–24 時間ローリング参加人数集計・`/batch_kick` 一括退会・カスタム Q&A・発言削除対象・翻訳対象）、ホット 256 メッセージ、ホワイトリスト／ブラックリストと権限、オンラインのデプロイ JSON 設定編集（`config/{dynamic,static}/*.json`）とサービス再起動、グローバル広告ステッカー／絵文字パックブラックリスト管理とアプリ内パックプレビュー（`/api/ad-blacklists`、`/api/ad-blacklists/preview`）、画像庫ビュー、Google Authenticator (TOTP) 2FA の永続化、ネイティブ連絡先／チャンネルピッカーセッション（ホワイトリスト・ブラックリスト・削除対象・翻訳対象のインポート）、ならびに `/favicon.ico` と未認可時の独立 `reject.html`。
    - **ルーティングと層構造**：`server/serve.ts` がローカル `Bun.serve` の起動・停止を担当。領域別の `routes/` 断片を `server/register.ts` が統合し（サブパスプレフィックス設定時は `${basePath}` 付きエイリアスも登録）、末尾スラッシュのリダイレクト、フロントエンド静的アセットのゲート配信、保護画像拡張子パスの認証、未知パス／メソッド不一致のフォールバックを担います。ハンドラは `handlers/`、同期認証・暗号化リクエスト復号・AES-256-GCM 封筒パイプラインとルートポリシーは `middleware/`、ゲート Cookie・TLS モード一時 X25519 ハンドシェイクと起動時メモリ生成 Ed25519 署名検証・一時セッション鍵・ダウンロードチケット・ロック・TOTP は `auth/`、ピッカーは `picker/`、データビューと設定検証・保存は `view/`、AES-GCM・ハンドシェイク暗号化と共通のリクエスト／レスポンス／パス／ファイル名処理は `libs/` に配置。
    - **フロントエンド配信ゲート**：`server/register.ts` が `packages/mini-app-frontend/index.html` を HTML import で取り込み（サーバーからフロントエンドへの唯一の参照）、スーパー管理者ゲート通過後にのみ起動時メモリ生成 Ed25519 公開鍵を注入したフロントエンド成果物をオンデマンドで実体化して配信し、未認可の単一ページ要求には `resource/reject.html` を返します。
  - **代表ファイル**：`server/`（`serve.ts`、`register.ts`）、`routes/`（`page.ts`、`auth.ts`、`status.ts`、`totp.ts`、`chats.ts`、`configs.ts`、`adBlacklists.ts`、`identities.ts`、`gallery.ts`）、`handlers/`（`routes/` と同名の領域別ハンドラ、および `GET /api/auth/precheck` を担う `authPrecheck.ts`）、`middleware/`（`pipeline.ts`、`encryptedRequest.ts`、`headerGuard.ts`、`initData.ts`、`sessionToken.ts`）、`auth/`（`handshake.ts`、`lockout.ts`、`pageGate.ts`、`sessionLookup.ts`、`sessionCommit.ts`、`sessionLifecycle.ts`、`downloadTicket.ts`、`totpStorage.ts`）、`picker/`（`sessions.ts`、`prepare.ts`、`sharedMessage.ts`）、`view/`（`status.ts`、`adBlacklists.ts`、`adBlacklistsPreview.ts`、`gallery.ts`、`messages.ts`）とその配下の `chats/`（`query.ts`、`toggle.ts`、`batchKick.ts`、`targets.ts`、`targetInput.ts`、`targetsDelete.ts`、`targetsQa.ts`、`targetsTranslate.ts`）・`configs/`（`storage.ts`、`validate.ts`）・`identities/`（`whitelist.ts`、`blocklist.ts`、`page.ts`、`metadata.ts`）、`libs/`（`crypto.ts`、`handshakeCrypto.ts`、`request.ts`、`response.ts`、`routePath.ts`、`downloadFileName.ts`）、`resource/`（`favicon.ico`、`reject.html`）。`index.ts` は薄い公開ファサードを提供。
- **`packages/mini-app-frontend/`**
  - **責務**：中・日・英 3 言語とライト／ダークテーマに対応した Mini App の React + Zustand WebApp フロントエンド：
    - **データと描画の分離**：`api/` は機能領域ごとのモジュールに整理（共通認証ヘッダー・AES-256-GCM 封筒暗号化／復号・スライディング更新は `api/request.ts`）、`store/` はページ・領域単位で状態と非同期アクションを保持（`app.ts` はグローバル単一インスタンス、他はマウント時に `libs/componentStore.ts` で専有生成しアンマウント時に自動で `dispose()` を呼んで進行中リクエストやタイマーを破棄）、`pages/` はトップレベル画面、`components/` は UI ブロック（トップレベル描画エラー境界 `AppErrorBoundary.tsx`、`JsonCodeEditor.tsx` や `ConfigFileSelector.tsx` を含み、読み込みスケルトンは `components/skeletons/`）、3 言語文言は `i18n/languages/`、`i18n/chats/`、`i18n/configs/`、`i18n/adBlacklists/`（`i18n/index.ts` が唯一のエントリ）に配置。
    - **アニメーションと折りたたみエンジン**：`components/animations/` に CSS 連携トランジション、バネ感スライダー、遅延アンマウント通知ラッパー（`InlineNoticeCollapse`）、および単一のフレーム時計でパネルの高さ・位置・透明度・縦 Flex 間隔補間補正・物理ピクセル整列（`devicePixelRatio`）された追従／復帰スクロールを同期駆動する折りたたみエンジン（`flipCollapse.ts`、`flipCollapseGeometry.ts`、`flipCollapseTransition.ts`）を配置。
    - **外部非依存の境界と整合検証**：このディレクトリ外のファイルを一切参照せず（`import type` や HTML／CSS リソース参照を含む）、npm 依存のみルート `package.json` を共用します。フロントエンド固有定数（`consts/animation.ts` など）およびサーバーと重なる定数・型・関数・`favicon.ico` の複製は `consts/`、`types/`、`libs/`、`resource/` に置き、`test/mini-app-frontend/frontendParity.test.ts` と `test/mini-app-frontend/rejectHtmlErrorCodeParity.test.ts` が CSP SHA-256 ハッシュおよび `reject.html` のスタイル・文言・エラーコード分岐を含めて完全一致を検証し、`bun run check:conventions` が import 境界を強制します。
  - **代表ファイル**：`index.html`、`main.tsx`、`App.tsx`、`styles.css` と `styles/`（`base.css`、`shell.css`、`primitives.css`、`skeletons.css`、`status.css`、`chats.css`、`chats-detail.css`、`chats-targets.css`、`configs.css`、`ad-blacklists.css`、`identities.css`、`overlays.css`、`pagination.css`、`gallery.css`、`auth.css`）、`api/`（`request.ts`、`authError.ts`、`authPrecheck.ts`、`authLogin.ts`、`status.ts`、`chats.ts`、`chatTargets.ts`、`configs.ts`、`adBlacklists.ts`、`identities.ts`、`picker.ts`、`gallery.ts`、`totp.ts`）、`store/`（`app.ts`、`appGateActions.ts`、`status.ts`、`chats.ts`、`chatMutationActions.ts`、`chatTargetsActions.ts`、`chatTargetsMutations.ts`、`messages.ts`、`configs.ts`、`configsHelpers.ts`、`configsPersistence.ts`、`adBlacklists.ts`、`adBlacklistsMutations.ts`、`adBlacklistsPreview.ts`、`identities.ts`、`identitiesMutations.ts`、`nativePicker.ts`、`permissionDrawer.ts`、`gallery.ts`、`totp.ts`）、`pages/`（`StatusPage.tsx`、`ChatsPage.tsx`、`ConfigsPage.tsx`、`AdBlacklistsPage.tsx`、`IdentitiesPage.tsx`、`GalleryPage.tsx`、`TotpPage.tsx`、`AuthGatePage.tsx`、`AccessDeniedPage.tsx`）とその配下の `pages/configs/`（`ConfigsSections.tsx`、`selectors.ts`）、`components/`（`AppErrorBoundary.tsx`、`AdBlacklistPreviewModal.tsx`、`ConfigFileSelector.tsx`、`JsonCodeEditor.tsx`、`skeletons/`、`animations/` を含む）とその配下の `components/chatTargets/`（`ChatTargetsModalDialog.tsx`、`ConnectedTargetsPanels.tsx`、`selectors.ts`）・`components/jsonCodeEditor/`（`useJsonEditorDocument.ts`、`useJsonEditorScrollSync.ts`）、`libs/`（`abort.ts`、`adBlacklistPackInput.ts`、`componentStore.ts`、`credentials.ts`、`sessionKeyStorage.ts`、`crypto.ts`、`customScrollbar.ts`、`useCustomScrollbarDrag.ts`、`handshakeCrypto.ts`、`signingKey.ts`、`galleryImageCache.ts`、`galleryImageMemoryCache.ts`、`galleryImageCacheStorage.ts`、`useGalleryImageUrls.ts`、`useModalEscapeKey.ts`、`jsonHighlight.ts`、`jsonLexer.ts`、`statusQuadGeometry.ts`、`statusQuadFlatValidator.ts`、`statusQuadMosaic.ts`、`storeRequestHelpers.ts`、`telegram.ts`、`formatters.ts`、`loading.ts`、`errorMessage.ts` など）、`i18n/`（`index.ts`、`languages/`、`chats/`、`configs/`、`adBlacklists/`）とその配下の `languages/`（`zh.ts`、`zhServerNotice.ts`、`ja.ts`、`jaServerNotice.ts`、`en.ts`、`enServerNotice.ts`）・`chats/`（`zh.ts`、`ja.ts`、`en.ts`）、`consts/`（`miniApp.ts` と `miniApp/` 配下の `animation.ts`/`auth.ts`/`chats.ts`/`gallery.ts`/`ui.ts`、`miniAppConfig.ts`、`miniAppCrypto.ts`、`animation.ts`、`statusMosaic.ts`、`whitelist.ts`、`memory.ts`、`time.ts`、`exhaustiveList.ts`）、`types/`（テスト互換バレル `miniApp.ts` と `miniApp/` 配下の `adBlacklists.ts`/`auth.ts`/`chats.ts`/`gallery.ts`/`host.ts`/`identities.ts`/`status.ts`/`ui.ts`、`miniAppConfigs.ts`、`statusMosaic.ts` を含む）、`resource/`（`favicon.ico`、`index.ts` と `icons/`、`icons/SvgIconShell.tsx` を含む）。
- **`packages/auto/`**
  - **責務**：リピート、AI トリガーおよび文字起こし、リアクション同期など、明示的なスラッシュコマンド以外の自動応答パイプライン。
  - **代表ファイル**：`message/`（発火ポリシーの `triggerPolicy.ts`、AI メディア記録ディスパッチの `mediaDispatch.ts` を含む）、`reactionSync.ts`。
- **`packages/aiChat/`**
  - **責務**：メインスレッド側の AI 会話プロキシとスレッド横断の純粋ヘルパー。Worker 監視、メモリおよびスタンプ目録のミラー、起動時・ホットリロード時のステート投入、利用可能判定、音声合成・Web ダイジェスト委託プロキシ、ならびにメインスレッドと AI Worker が共用する純粋整形・自己記録ビルダーを担当。
  - **代表ファイル**：`workerBridge.ts`、`hydration.ts`、`messageIngress.ts`、`abuseMark.ts`、`botImages.ts`（Bot 自身の送信画像のプレースホルダー自己記録）、`voiceSynthesis.ts`（`/send` や cron からの音声合成ジョブ待機・解決）、`webDigest.ts`（cron による Web ダイジェスト生成待機・解決）、`memoryMirror.ts`、`stickerMirror.ts`（スタンプ目録スナップショットのメインスレッドミラー）、`workerJob.ts`（AI Worker へのキャンセル可能ジョブ発行基盤）、`availability.ts`、`selfRecord.ts`、`stickerDescribe.ts`。`index.ts` は薄い公開エクスポートのみ提供。
- **`packages/aiProviders/`**
  - **責務**：AI 会話 Worker と Anti-Raid 広告検出 Worker の両スレッドが共用するモデルプロバイダ SDK 構築・拒否フォールバックログ・メディア非対応エラー分類・応答パース補助（スレッド専有キャッシュを持たず、特定 Worker やメインスレッドプロキシにも依存しない）。
  - **代表ファイル**：`finishDetails.ts`、`mediaSupportError.ts`、`anthropic/`（`response.ts`、`sdkClient.ts`）、`gemini/`（`response.ts`、`sdkClient.ts`）、`openai/`（`sdkClient.ts`）。
- **`packages/antiRaid/`**
  - **責務**：メインスレッド側の Anti-Raid プロキシ。Worker 監視、確実なメッセージ配信（durable delivery）、update 受付、広告候補の収集・判定・処分、広告パック自動ブラックリストの SQLite `ad_pack_blacklists` 永続化、ブラックリスト／認証／スパム（flood）防御のオーケストレーション。
  - **代表ファイル**：`workerBridge/`（`controller.ts`、`events.ts`、`observers.ts`、`replay.ts`）、`durableDelivery.ts`、`updateIngress.ts`（更新入口の再エクスポートモジュール）と `ingress/`（`chatMember.ts`、`message.ts`、`callback.ts`）、`adCandidate.ts`、`adDetect.ts`、`adGlobalBlock.ts`、`adBlacklistPersistence.ts`、`adPunishment.ts`。`index.ts` は薄い公開エクスポートのみ提供。
- **`packages/cron/`**
  - **責務**：`cron.json` による定期タスクのメインスレッドスケジューリング（Bun ネイティブ cron、1 回限り実行、ランダム間隔の再スケジュール）、タスクの順次実行と再試行、単一 Telegram 送信境界へのディスパッチ。
  - **代表ファイル**：`scheduler.ts`、`run.ts`、`delivery.ts`、`targets.ts`（`chat_id: ["all"]` や `["except", ...]` の権限検証）。設定パーサーは `packages/config/cron.ts` / `packages/config/cronAction.ts`、実行時状態は `packages/cache/main/cron.ts`。
- **`packages/copy/`**
  - **責務**：メッセージリピート、テキスト変換、アバター同期キュー。
  - **代表ファイル**：`echo.ts`、`copyModes.ts`、`avatarQueue.ts`。
- **`packages/translate/`**
  - **責務**：グループ別翻訳セッション、状態復元、正規表現による言語判定、Google Cloud 翻訳クライアントの遅延初期化。
  - **代表ファイル**：`state.ts`、`recovery.ts`、`message.ts`、`language.ts`、`client.ts`。
- **`packages/users/`**
  - **責務**：送信者身元キャッシュ、表示用送信者判定、ユーザーラベル生成、名簿・広告判定が共用するメタデータ・メッセージ内容・発信元解決。
  - **代表ファイル**：`senderIdentity.ts`、`visibleSender.ts`、`userLabel.ts`、`identityMetadata.ts`、`messageContent.ts`、`messageOrigin.ts`。
- **`packages/states/`**
  - **責務**：**I/O を一切行わない**純粋な状態遷移ロジック。参加認証、ロックダウン、ブラックリスト掃討のリトライ・バックオフ状態遷移、AI 返信受付、広告判定受付、引用型広告の警告エスカレーション、一時広告バイパス、メディア入力サポート度のルールセット。
  - **代表ファイル**：`verification.ts`、`verificationPhase.ts`（参加認証終端フェーズの純粋リーフ判定）と `verification/`（`join` / `pending` / `terminal` フェーズ、永続化スナップショットから状態を再構築する `adopt.ts`、共通構築・補助の `shared.ts`）、`lockdown.ts` と `lockdown/`（`apply` / `persistence` / `restore` / `adopt` フェーズ）、`blocklistSweep.ts`、`replyAdmission.ts`、`adDetect.ts`、`adReferenceWarning.ts`、`adPunishment.ts`、`temporaryAdBypass.ts`、`mediaInputSupport.ts`。
- **`packages/config/`**
  - **責務**：デプロイ設定 `config/{static,dynamic}/*.json` の厳格なスキーマ検証、プロセススナップショット作成、ホットリロード判定、機能ごとの readiness（利用可能）判定。ID ポリシーの永続化データは扱いません。
  - **代表ファイル**：`bot.ts`、`botInput.ts`、`logLevel.ts`、`layout.ts`、`agent.ts`、`agentCapability.ts`、`agentTts.ts`、`assets.ts`、`cron.ts`、`cronAction.ts`、`mood.ts`、`persona.ts`、`promptFile.ts`、`stickers.ts`、`stickerPackNames.ts`、`adDetectConfig.ts`、`googleAuth.ts`、`time.ts`、`timeZoneInput.ts`、`urlPolicy.ts`、`snapshotHolder.ts`、`readiness.ts`、`reload.ts`。
- **`packages/database/`**
  - **責務**：共有 SQLite（identity ポリシー、広告パックブラックリスト、グループ状態）のスキーマ定義、codec、行バリデーション、Drizzle 接続境界。ランタイムハンドルは Disk I/O Worker のみが排他的に所有。
  - **代表ディレクトリ・ファイル**：`schema/`（`adPackBlacklist.ts` と `migrations/` 配下の `0000`–`0012` マイグレーション SQL、`packages/database/schema/migrations/0012_ad_pack_blacklists.sql` を含む）、`codec/identity.ts`、`codec/chatState.ts`、`codec/chatQa.ts`、`codec/temporaryAdBypass.ts`、`codec/adPackBlacklist.ts`、`interact/`（`connection.ts`、`reader.ts`、`transaction.ts`、`identityPolicy.ts`、`chatState.ts`、`chatQa.ts`、`temporaryAdBypass.ts`、`adPackBlacklist.ts`、`aiContext.ts`、`migration.ts`、`initialization.ts`、`inspection.ts`、`validation.ts`）、`validation/storageRows.ts`。
- **`packages/libs/`**
  - **責務**：アトミックファイル操作、有界キュー、純粋なメディア形式判定、並行制御など、ドメインに依存しない共通ユーティリティ群。
  - **代表ファイル**：`atmosphere.ts`、`flushBarrier.ts`、`linkedQueue.ts`、`fifoMap.ts` と `lruCache.ts`（挿入順 FIFO と、それを継承する LRU）、`boundedMap.ts`、`acknowledgedBatchQueue.ts`、`boundedResponse.ts`、`boundedSettledBatch.ts`、`monotonicDeadline.ts`、`digestEqual.ts`、`avatarPhotoType.ts`、`imageFormat.ts`、`video.ts`、`miniAppAuth.ts`、`miniAppTotpFile.ts`、`pagination.ts` と `cursorPageSlice.ts`、`positiveInt.ts`、`stickerPackNames.ts`、`stateFileCodec.ts`、`text.ts`、`errorMessage.ts`（catch した `unknown` を文面または Error に正規化する唯一の境界）、`telegramMarkdown.ts`（Telegram MarkdownV2 エスケープの唯一の境界）、`webDigest.ts` と `webDigestMarkdown.ts`（Web ダイジェスト JSON のデコードと MarkdownV2 整形）、`webDigestUrls.ts`（ダイジェスト用 URL 許可リスト）、`workerRequestTable.ts`（メインスレッドから Worker へのリクエスト管理テーブル：リクエスト ID、待機プロミス、タイムアウト、キャンセル、Worker 異常終了時の解決）。
- **`packages/workers/`**
  - **責務**：3 つの Worker スレッド内部の実装ロジック。
  - **代表ファイル**：`aiChatWorker.ts`、`antiRaidWorker.ts`、`diskIOWorker.ts`、`businessWorkerPort.ts`（業務 Worker 共通のスレッド通信ポート：Telegram プロキシ、双方向出站、受信ルーティング）、`aiChat/`、`antiRaid/mainThreadRequests.ts`、`antiRaid/verificationAdopt.ts`、`antiRaid/verificationEffects/`、`diskIO/storageDatabase.ts` と `diskIO/storageDatabase/`（`adPackBlacklist.ts`、`flushHold.ts` を含む）、`diskIO/verification{Codec,Recovery,Writes}.ts`。
- **`packages/workers/aiChat/`**
  - **責務**：AI 会話 Worker 内部のローリングメモリ、返信オーケストレーション、モデルプロバイダルーティング（`provider.ts`、`providerFacades.ts`、`providerLanes.ts`、`capabilityClient.ts`）、ベンダー別クライアント（`gemini/`、`openai/`、`anthropic/`）、および `ai/` 配下のツール・メディア・スタンプ・天気・音声合成の実装。
  - **代表ファイル**：`rollingMemory.ts`、`replyPipeline.ts`、`replyRound.ts`、`replyModel.ts`、`provider.ts`、`providerFacades.ts`、`providerLanes.ts`、`capabilityClient.ts`、`gemini/`、`openai/`、`anthropic/`、`ai/`（`tools/replyToolset/`、`tools/webSearch.ts`、`webDigest.ts`、`mediaInputSupport.ts`、`utils/`、`stickers/`、`voiceSynthesis.ts`、`ttsUsage.ts`）。
- **`packages/workers/antiRaid/adDetect/`**
  - **責務**：プロバイダルーティングされる広告判定パイプライン。バッチキュー、新規参加メンバー表示名の並行受付と二重配信重複排除、送信者ごとのメッセージバンドル、マルチモーダルメディア取得・容量予算管理、分類判定、引用型広告の警告エスカレーション、命中時の処分実行。
  - **代表ファイル**：`queue.ts`、`joinQueue.ts`、`queueState.ts`、`verdict.ts`（判定と処分のオーケストレーション）、`blacklistFastPath.ts`、`bundle.ts`、`media.ts`、`classifier.ts`、`disposal.ts`、`referencePolicy.ts`、`referencedWarning.ts`、`config.ts`（メインスレッドからの設定スナップショット受信）、`ai/`（`provider.ts` が設定に応じて `google.ts`、`googleDecision.ts`、`openai.ts`、`openaiDecision.ts`、`anthropic.ts` のいずれかを選択し、Decisions 共通処理は `decisionShared.ts`、空本文の再試行は `emptyBodyRetry.ts` が担う）。
- **`packages/infra/`**
  - **責務**：メインスレッド側の唯一の Telegram クライアントと送信ゲート、管理対象グループの権限およびランタイム解体オーケストレーション、`chat_states` のホットキャッシュ・永続化ファサード、Worker 監視ホスト、ロガー、メインスレッド I/O プロキシ、画像ライブラリ・ファイル管理。
  - **代表ディレクトリ・ファイル**：
    - `telegram/`（`telegram/outboundGate.ts`、`telegram/outboundModeration.ts`、`telegram/memberModerationCoordinator.ts`、`telegram/outboundRetryLane.ts`、`telegram/sendLane.ts`、`telegram/sendScheduler.ts`、`telegram/avatar/`、`telegram/actions/` を含む）
    - `diskIO.ts` と `diskIO/`（`businessWrite.ts`、`diagnosticChannel.ts`、`fatal.ts`、`host.ts`、`observers.ts`、`recovery.ts`、`requests.ts`、`storageAdmission.ts`、`transport.ts`）
    - `identityStorage.ts` と `identityStorage/`（`read.ts`、`shared.ts`、`sweep.ts`、`write.ts`）
    - `adPackBlacklistStorage.ts` と `adPackBlacklistStorage/`（`read.ts`、`page.ts`、`write.ts`）
    - `botAdmin.ts`、`chatTeardown.ts`、`chatTeardownRegistry.ts`、`chatFeatureSwitch.ts`、`chatStateStorage.ts`
    - `logger.ts` と `logger/`（`forwarding.ts`、`redaction.ts`、`serialization.ts`、`errorSerialization.ts`）
    - `supervisedWorker.ts`、`workerSupervisor.ts`
    - `aiCacheUsage.ts` と `aiCacheUsage/`（`core.ts`、`openai.ts`、`xai.ts`、`anthropic.ts`、`gemini.ts`。Prompt キャッシュ消費量集計）
    - `imageGallery.ts` と `imageGallery/`（`cache.ts`、`inspection.ts`、`operations.ts`）、`mediaGroups.ts`
    - `telegram/fileDownload.ts`、`telegram/commandPhotos.ts`、`commandExecutor.ts`
- **`packages/infra/identityPolicy/`**
  - **責務**：ホワイトリスト権限、一時広告免除、ブラックリスト排他制御を司るメインスレッド側の読み取り境界。
  - **代表ファイル**：`whitelist.ts`、`temporaryAdBypass.ts`、`coordination.ts`。
- **`packages/infra/blocklist/`**
  - **責務**：メインスレッド側ブラックリスト基盤。身元判定、同期メンバーシップ、durable outbox、グループ定期クリーンアップ、退会アカウント検知。
  - **代表ファイル**：`membership.ts`、`outbox.ts`、`participantInvalid.ts`、`sweep.ts`、`sweepEligibility.ts`、`sweepReplay.ts`、`sweepRetryState.ts`、`sweepScheduler.ts`、`sweepSettlement.ts`。
- **`packages/infra/storage/`**
  - **責務**：データルート事前検査、インスタンス排他ロック、グローバル状態ファサード（`memory/global/state.json`：グローバルの `copy` と `ttsUsage` のみを保持、データルート直下の旧 `state.json` の拒否を含む）、起動時クリーンアップ。グループ別の `chat_states` キャッシュと永続化は `packages/infra/chatStateStorage.ts` が独立して担当。
  - **代表ファイル**：`dataRoot.ts`、`instanceLock.ts`、`stateStore.ts`、`statePersistence.ts`、`cleanup.ts`。`stateStore.ts` は業務メモリとスナップショット、`statePersistence.ts` は厳格デコード、最新値専用書き込み、リトライ、flush を担当。
- **`packages/cache/`**
  - **責務**：プロセス内可変状態コンテナ。**第 1 階層のディレクトリが状態を所有するスレッドを明示**。
  - **代表ディレクトリ**：`main/`、`workers/aiChat/`、`workers/antiRaid/`、`workers/diskIO/`、`perThread/`。
- **`packages/consts/`**
  - **責務**：リテラル定数、設定しきい値、UI メッセージ文字列テーブルをドメイン別に集約。
  - **代表ファイル**：`atmosphere/{teasing,plain}/`、`commands.ts`、`configUrl.ts`、`whitelist.ts`、`miniApp.ts` と `miniApp/`（`auth.ts`、`features.ts`、`http.ts`）、`miniAppConfig.ts`、`miniAppCrypto.ts`、`aiChat/rateLimit.ts`、`antiRaid/`（`adDetect.ts` 互換エントリと `adDetect/` 配下の `limits.ts`/`prompts.ts` を含む）、`diskIO/`。
- **`packages/types/`**
  - **責務**：モジュール間インターフェース型、ドメイン型、`types/states/` のステートマシン契約型。
  - **代表ファイル**：`adPackBlacklist.ts`、`chatState.ts`、`commands.ts`、`lifecycle.ts`、`diskIO/`（`messages.ts`、`replies.ts`）、`miniApp.ts`（状態を持たない互換型再エクスポート）および `miniApp/`（`adBlacklists.ts`、`auth.ts`、`chats.ts`、`configs.ts`、`gallery.ts`、`identities.ts`、`server.ts`）。
- **`test/`**
  - **責務**：`packages/` と 1 対 1 で対応する Bun 単体テスト・結合テストスイート。
- **`scripts/`**
  - **責務**：規約自検ゲート（障害注入スイート・境界の静的レジストリ `conventions/faultInjectionRegistry.ts` を含む）、LCOV 加重の全体・ディレクトリ別カバレッジ下限およびゼロインポート実行ファイル検証（`checkCoverageMetrics.ts`、`coverageSummary.ts`）、パッケージマネージャバージョン解決（`packageManager.ts`）、ビルド・リリース、性能ベンチマークスイート、インストーラースクリプト、および停止時専用のデータコールドマイグレーションスクリプト（`scripts/migrateWedMemberWindow.ts`、`scripts/migrateAdPackBlacklists.ts`、`scripts/migrations/staging.ts`、`scripts/migrations/adPackBlacklists/` 配下の `adDetectConfig.ts`・`database.ts`）。

---

## 新しいコードの配置判断

新しいロジックを追加する際は、以下の優先順で配置場所を決定します：

1. **リテラル定数、しきい値、またはユーザー向け表示文言か？** → `packages/consts/<domain>.ts`（規模が大きい場合は `packages/consts/<domain>/`。Mini App フロントエンドの定数は `packages/mini-app-frontend/consts/<domain>.ts`）。用途と不変条件を説明する中国語 JSDoc を付与します。コマンドの返信テキストはハンドラー内に直接記述せず、必ずコマンド固有の定数テーブルに定義してください。設定 JSON の解析スキーマは `packages/config/<domain>.ts` に配置し、環境変数の読み込みは `packages/consts/paths.ts` と `packages/consts/environment.ts` のみに限定します。
2. **モジュール間で共有される型定義またはプロトコルか？** → `packages/types/<domain>.ts`。ステートマシンの `State/Event/Effect/Transition/Decision` 契約型は `packages/types/states/` に配置します。Mini App フロントエンドの型は `packages/mini-app-frontend/types/<domain>.ts` に置き、サーバーと重なる複製は `test/mini-app-frontend/frontendParity.test.ts` に登録します。
3. **Map、Set、AsyncLocalStorage、キュー、タイマー、シングルトンなど長期生存する可変状態か？** → `packages/cache/`。**必ずその状態を所有するスレッドのディレクトリを選択し**（後述）、ドメインごとにファイルを分割します。`export let` による直接公開は禁止し、holder オブジェクト（`{ current: T | null }`）を使用します。JSDoc には格納・破棄の契機、Worker 再起動時の再構築手順を明記してください。保持件数とクリーンアップポリシーは [04 実行時の正式な不変条件](04-invariants.md) の制約を満たす必要があります。
4. **I/O を伴わない、単体テスト可能な純粋状態遷移ロジックか？** → `packages/states/`。副作用の実行はメインスレッドまたは Worker 側のインタープリターに委譲します。
5. **副作用を伴う実行処理またはオーケストレーションか？** → 責務の所有者に応じて配置します。ユーザーコマンドは `packages/commands/`、自動応答は `packages/auto/`、Worker 内部のロジックは `packages/workers/<domain>/`、モデル機能は該当ドメインの `ai/` サブディレクトリ、インフラ共通基盤は `packages/infra/` に配置します。

> [!CAUTION]
> **禁止パターン**：
> - 通常の業務ファイル内でモジュールレベルのグローバル `Map` や `Set` を宣言すること。
> - 定数を呼び出し側の業務ロジック内に散在させること。
> - Disk I/O Worker を迂回して Worker スレッドが `fs` で共有データを直接読み書きすること。

## スレッド別に分けたキャッシュ

`packages/cache/` の第 1 階層ディレクトリは、その状態を排他的に所有するスレッドを表します。スレッド間はシリアライズされたメッセージ通信のみを行いメモリを共有しないため、同じキャッシュモジュールを 2 つのスレッドが import した場合、それぞれ独立した無関係な別インスタンスが生成されます。

- **`main/`**
  - **所有スレッド**：メインスレッド。
  - **管理内容**：コマンドおよび自動パイプラインの実行状態、`stateStore.ts` ファサードが管理するグローバル `memory/global/state.json` ミラー（`storage.ts`）、`assets.ts` の `config/dynamic/assets.json` アセットスナップショット、`configWrite.ts` の Mini App デプロイ設定書き込みチェーン `deploymentConfigWriteChainHolder`、`adPackBlacklist.ts` の SQLite `ad_pack_blacklists` 768 件共有 LRU 読み取りキャッシュ・件数統計・未 ACK 書き込み管理、`chatState.ts` の `chat_states` インメモリキャッシュ（`Map`、最大 `STATE_MANAGED_CHAT_LIMIT` グループ。グループ別翻訳セッションを含む）、Disk I/O ホスト、および **各 Worker のメインスレッド側プロキシ・ミラー**（`main/aiChat.ts`、`main/antiRaid/`）。
- **`workers/aiChat/`**
  - **所有スレッド**：AI 会話 Worker。
  - **管理内容**：ローリング会話メモリ、返信受付判定カウンタ、Bot 送信画像への返信時に使用する画像説明補完タスク、メディア入力サポート状態と初回プローブのシングルショット枠のみを保持する純粋な状態ホルダー（`mediaInputSupport.ts`、`states/` から分離されておりドメイン読み書き補助は `packages/workers/aiChat/ai/mediaInputSupport.ts` に配置）、感情ステート、スタンプ目録とセット情報、メインスレッドから委託された進行中の音声合成・ダイジェスト生成ジョブ、音声合成の日次利用枠、および各モデルプロバイダのクライアントシングルトン。
- **`workers/antiRaid/`**
  - **所有スレッド**：Anti-Raid Worker。
  - **管理内容**：参加認証およびロックダウンのステートマシン、スパム検知用スライディングウィンドウ、広告判定キュー、広告パックブラックリスト件数読み取り専用ミラー（`adPackBlacklistCounts`）、各広告検出クライアント。
- **`workers/diskIO/`**
  - **所有スレッド**：Disk I/O Worker。
  - **管理内容**：ドメインごとの書き込みバッファ、インデックス、dirty フラグ、期限切れの定期フラッシュをまとめるコレクション（`timedFlush.ts`）。
- **`perThread/`**
  - **所有スレッド**：スレッドごとに独立して 1 つずつ生成。
  - **管理内容**：Telegram クライアントホルダー（メインスレッドの実体アダプタ、または Worker 側の双方向プロキシ）、Worker 応答待機テーブル、デプロイ設定シングルトン、自己送信メッセージ記録、update キャンセルコンテキスト、Prompt キャッシュ使用量の集計先。同一コードが各スレッドで独立してインスタンス化されます。

`main/antiRaid/` と `workers/antiRaid/` は**メモリを共有しない全く別の状態**です：公式なステートマシンは Worker 内にのみ存在し、メインスレッド側はクラッシュ復旧用の純粋なデータミラーのみを保持します。`bun run check:conventions` が実際のモジュール依存グラフに基づき帰属を検証し（詳細は [04 実行時の正式な不変条件](04-invariants.md#スレッドと状態の帰属) を参照）、違反時は import チェーン全体を出力します。

複数スレッドで再利用されるドメインモジュールでは、純粋関数とスレッド専有キャッシュを分離する必要があります：たとえば [`packages/aiChat/stickerDescribe.ts`](../../packages/aiChat/stickerDescribe.ts) はメインスレッドのメッセージパイプラインと AI Worker の双方から呼び出され、[`packages/workers/aiChat/ai/stickers/sets.ts`](../../packages/workers/aiChat/ai/stickers/sets.ts) のスタンプセットキャッシュは AI Worker が専有します。AI Worker と Anti-Raid Worker が共用するプロバイダ補助は `packages/aiProviders/` に集約されます。

## 互換エントリ（barrel）の規約

肥大化したファイルを複数のサブモジュールに分割した際、移行元のファイルは状態を持たない薄い互換 export エントリとして残すことができます（例：`packages/workers/diskIO/storageDatabase/` に対する `packages/workers/diskIO/storageDatabase.ts`）。その際の運用規則は以下のとおりです：

- 互換エントリは、既存の import を段階的に移行するためにのみ存在します。**新規コードを作成する際は、必ず対象ドメインの具体的なサブファイルを直接 import してください。**
- 互換エントリ自体が可変状態を保持したり、設定ファイルをパースしたり、モジュール import 時に副作用を発生させてはなりません。
- パッケージ直下の `index.ts` は、外部の呼び出し元が真に単一の公開 API サーフェスを必要とする場合にのみ配置します。現行の `packages/aiChat/index.ts`、`packages/antiRaid/index.ts`、`packages/infra/telegram/index.ts` は薄い明示的エクスポートのみで構成され、内部状態を持ちません。`infra/telegram/index.ts` は既存の業務モジュールが使用する client、通常アクション、コマンド受領シンボルのみを再エクスポートしており、新しいコードは `client`、`actions/*`、`commandMessages` などの末端モジュールを直接 import します。aiChat および antiRaid のプロダクション内部は各 owner の末端モジュールを直接 import しており、いずれの公開エントリも無制限な `export *` は行いません。

## テストのミラー構造

`test/` ディレクトリは原則として `packages/` の階層構造と 1 対 1 で対応させます。ただし、密接に関連するサブドメイン群は 1 つのドメインテストファイルに集約できます。たとえば `packages/workers/diskIO/` 配下の `verificationCodec.ts`、`verificationRecovery.ts`、`verificationWrites.ts` は、`test/workers/diskIO/verificationFiles.test.ts` でまとめて検証します。それ以外の新規モジュールの単体テストは、本番コードと同じディレクトリ階層に作成してください。ドメイン横断で利用されるテストダブル、フィクスチャ、テストハーネスは `test/helpers/` に、ドメイン非依存の汎用ヘルパーは `test/helpers/common.ts` に配置します。テスト環境の分離メカニズムについては [05 開発フロー](05-dev-workflow.md#テスト分離) を参照してください。

---

<div align="center">

[← 前のページ：02 アーキテクチャ](02-architecture.md) · [📚 開発者ドキュメント TOP](content-table.md) · [⬆️ トップへ戻る](#03-ディレクトリ構成とコード配置) · [次のページ：04 不変条件 →](04-invariants.md)

</div>
