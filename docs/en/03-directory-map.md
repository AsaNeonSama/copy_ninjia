# 03 Directory Map and Code Placement

<p align="center">
  <a href="../cn/03-directory-map.md">简体中文</a> · <b>English</b> · <a href="../ja/03-directory-map.md">日本語</a>
</p>

<p align="center">
  <a href="content-table.md">📚 Developer Docs Home</a> · <a href="02-architecture.md">← Prev: 02 Architecture</a> · <a href="04-invariants.md">Next: 04 Invariants →</a>
</p>

---

This document answers the core organizational question: **"Where does existing code live, and where should new code go?"** Specific coding styles, parameter count limits, and TypeScript import conventions are defined in ESLint and [`AGENTS.md`](../../AGENTS.md).

## Directory Responsibilities

- **`LICENSES/`**
  - **Contents**: The project's MIT [`LICENSE`](../../LICENSES/LICENSE), [`Unicode-3.0.txt`](../../LICENSES/Unicode-3.0.txt) for CJK character variants, [`audio-resample-polyphase-MIT.txt`](../../LICENSES/audio-resample-polyphase-MIT.txt) for polyphase audio resampling, and third-party licenses for Opus audio encoding ([`audio-encode-opus-MIT.txt`](../../LICENSES/audio-encode-opus-MIT.txt) and [`libopus-BSD.txt`](../../LICENSES/libopus-BSD.txt)).
- **`packages/app/`**
  - **Responsibility**: System lifecycle orchestration, startup configuration preflight checks, `config/dynamic/` hot-reload watching and propagation, handler registration, command menu assembly, and the Telegram update polling runner.
  - **Key Modules**: `lifecycle.ts` and `lifecycle/` (`maintenance.ts`, `shutdown.ts`, `signals.ts`), `lifecycleDependencies.ts`, `configReload.ts`, `registerHandlers.ts`, `updatePreamble.ts`, `updateRunner.ts` / `updateFetcher.ts`.
- **`packages/commands/`**
  - **Responsibility**: Explicit Telegram slash command handlers organized by command domain; sub-commands dispatch within their domain and shared permission/config gates are extracted into dedicated modules.
  - **Key Modules**:
    - Core & moderation commands: `copy.ts`, `icon.ts`, `mood.ts`, `block.ts`, `adDetect.ts`, `adDetectBlacklist.ts` and `adDetect/` (`blacklistTargets.ts`), `info.ts`, `deferredCommands.ts`, `blocklistFanOut.ts`, `mute.ts`, `batchKick.ts` and `batchKick/` (`preflight.ts`, `runner.ts`), `targetResolution.ts`, `configGate.ts`, `arguments.ts`.
    - Group Q&A, partner lottery & image library: `qa.ts` and `qa/` (`board.ts`, `fieldRules.ts`, `ingress.ts`, `notices.ts`, `rendering.ts`, `session.ts`), `wed.ts` and `wed/` (`memberReview.ts`, `messages.ts`, `persistence.ts`, `rendering.ts`), `hImage.ts` and `hImage/` (image drawing and collection).
    - Speech restriction, message deletion & fortunes: `/gag` in `gag.ts` (entry), `gag/runtime.ts` (lifecycle), `gag/inline.ts`, `gag/notices.ts`, `gag/refresh.ts`, and `gag/rendering.ts`; `/delete_message` in `deleteMessage.ts` (command and message ingress) and `deleteMessage/queue.ts` (deletion queue and shutdown drain); daily fortune draws in `luckChallenge/` (`cache.ts`, `draw.ts`, `key.ts`, `rateLimit.ts`, `receipt.ts`, `rendering.ts`, `telegramAdapter.ts`).
- **`packages/mini-app-api-server/`**
  - **Responsibility**: Server side of the SuperAdmin-only Telegram Mini App management console, sharing constants, types, and capability modules under `packages/` with the bot service:
    - **Features & Data Views**: 256-bit temporary session keys and AES-256-GCM encrypted business payloads; runtime status & AI mood switching; managed chats with 1–24 hour rolling join counts, `/batch_kick` batch cleanup, per-chat Q&A pairs, delete-message targets, and translate targets; hot 256-message feed; allowlist/blocklist identities & permissions; online deployment JSON configuration editor (`config/{dynamic,static}/*.json`) and service restart; global ad sticker/custom-emoji pack blacklist management and in-app pack preview (`/api/ad-blacklists`, `/api/ad-blacklists/preview`); image gallery; Google Authenticator (TOTP) 2FA persistence; native contact & channel picker sessions (importing allowlist, blocklist, delete-message targets, and translate targets); plus static `/favicon.ico` and the standalone unauthorized `reject.html` page.
    - **Routing & Layering**:
      - `server/serve.ts` starts and stops local `Bun.serve`, while `server/register.ts` combines domain route fragments from `routes/` (mounting `${basePath}`-prefixed aliases when a subpath prefix is configured and handling trailing-slash redirects, gated frontend bundle asset dispatch, protected image-extension auth, and unknown-path/method-mismatch fallbacks).
      - Request handlers live in `handlers/`, the synchronous auth, encrypted-request unwrapping, and AES-256-GCM envelope pipeline plus static route policies in `middleware/`, single-page/bundle gate cookies, TLS-mode ephemeral X25519 handshakes with runtime-generated Ed25519 signatures, temporary session keys, download tickets, lockout, and TOTP verification in `auth/`, native picker sessions in `picker/`, data views and config validation/persistence in `view/`, and AES-GCM/handshake crypto plus business-agnostic request/response/path/filename helpers in `libs/`.
    - **Frontend Bundle Gate**: `server/register.ts` HTML-imports `packages/mini-app-frontend/index.html` (the server's sole reference into `packages/mini-app-frontend/`), materializing and serving bundled frontend assets with the per-startup in-memory Ed25519 public key injected on demand only after passing the SuperAdmin gate while returning `resource/reject.html` for unauthorized single-page requests.
  - **Key Modules**: `server/` (`serve.ts`, `register.ts`), `routes/` (`page.ts`, `auth.ts`, `status.ts`, `totp.ts`, `chats.ts`, `configs.ts`, `adBlacklists.ts`, `identities.ts`, `gallery.ts`), `handlers/` (per-domain handlers named after `routes/`, plus `authPrecheck.ts` handling `GET /api/auth/precheck`), `middleware/` (`pipeline.ts`, `encryptedRequest.ts`, `headerGuard.ts`, `initData.ts`, `sessionToken.ts`), `auth/` (`handshake.ts`, `lockout.ts`, `pageGate.ts`, `sessionLookup.ts`, `sessionCommit.ts`, `sessionLifecycle.ts`, `downloadTicket.ts`, `totpStorage.ts`), `picker/` (`sessions.ts`, `prepare.ts`, `sharedMessage.ts`), `view/` (`status.ts`, `adBlacklists.ts`, `adBlacklistsPreview.ts`, `gallery.ts`, `messages.ts`) with its subdirectories `chats/` (`query.ts`, `toggle.ts`, `batchKick.ts`, `targets.ts`, `targetInput.ts`, `targetsDelete.ts`, `targetsQa.ts`, `targetsTranslate.ts`), `configs/` (`storage.ts`, `validate.ts`), and `identities/` (`whitelist.ts`, `blocklist.ts`, `page.ts`, `metadata.ts`), `libs/` (`crypto.ts`, `handshakeCrypto.ts`, `request.ts`, `response.ts`, `routePath.ts`, `downloadFileName.ts`), `resource/` (`favicon.ico`, `reject.html`); `index.ts` provides a thin stateless public facade.
- **`packages/mini-app-frontend/`**
  - **Responsibility**: Trilingual (`zh`/`ja`/`en`) Light/Dark-themed React + Zustand WebApp frontend of the Mini App:
    - **Data & View Separation**: `api/` is organized by domain module (shared auth headers, AES-256-GCM envelope encryption/decryption, and sliding session renewal in `api/request.ts`); `store/` holds state and async actions per page and domain (`app.ts` is the global singleton, while all other stores are instantiated per mounted component via `libs/componentStore.ts` and automatically invoke `dispose()` on unmount to cancel in-flight requests and timers); `pages/` assembles top-level route views; `components/` holds UI blocks (including top-level render error boundary `AppErrorBoundary.tsx`, `JsonCodeEditor.tsx`, and `ConfigFileSelector.tsx`) with loading skeletons in `components/skeletons/`; and trilingual copy lives under `i18n/languages/`, `i18n/chats/`, `i18n/configs/`, and `i18n/adBlacklists/` (`i18n/index.ts` is the sole entry).
    - **Animation & Collapse Engine**: `components/animations/` houses CSS-coordinated transition hooks, spring sliders, the delayed-unmount inline notice wrapper (`InlineNoticeCollapse`), and the single-clock per-frame collapse engine (`flipCollapse.ts`, `flipCollapseGeometry.ts`, `flipCollapseTransition.ts`) driving panel height, offset, opacity, vertical Flex gap interpolation compensation, and physical-pixel-snapped (`devicePixelRatio`) viewport follow/settle scrolling.
    - **Zero-External-Import Boundary & Parity**: Code inside this directory imports nothing outside `packages/mini-app-frontend/` (including `import type` and HTML/CSS asset references) while sharing root `package.json` npm dependencies. Frontend-only constants (such as `consts/animation.ts`) and copies of server-overlapping constants, types, helpers, and `favicon.ico` live in `consts/`, `types/`, `libs/`, and `resource/`; `test/mini-app-frontend/frontendParity.test.ts` and `test/mini-app-frontend/rejectHtmlErrorCodeParity.test.ts` enforce exact parity (including inline-script CSP SHA-256 hashes and `reject.html` styling, copy, and error-code branches), and `bun run check:conventions` enforces the import boundary.
  - **Key Modules**: `index.html`, `main.tsx`, `App.tsx`, `styles.css` and `styles/` (`base.css`, `shell.css`, `primitives.css`, `skeletons.css`, `status.css`, `chats.css`, `chats-detail.css`, `chats-targets.css`, `configs.css`, `ad-blacklists.css`, `identities.css`, `overlays.css`, `pagination.css`, `gallery.css`, `auth.css`), `api/` (`request.ts`, `authError.ts`, `authPrecheck.ts`, `authLogin.ts`, `status.ts`, `chats.ts`, `chatTargets.ts`, `configs.ts`, `adBlacklists.ts`, `identities.ts`, `picker.ts`, `gallery.ts`, `totp.ts`), `store/` (`app.ts`, `appGateActions.ts`, `status.ts`, `chats.ts`, `chatMutationActions.ts`, `chatTargetsActions.ts`, `chatTargetsMutations.ts`, `messages.ts`, `configs.ts`, `configsHelpers.ts`, `configsPersistence.ts`, `adBlacklists.ts`, `adBlacklistsMutations.ts`, `adBlacklistsPreview.ts`, `identities.ts`, `identitiesMutations.ts`, `nativePicker.ts`, `permissionDrawer.ts`, `gallery.ts`, `totp.ts`), `pages/` (`StatusPage.tsx`, `ChatsPage.tsx`, `ConfigsPage.tsx`, `AdBlacklistsPage.tsx`, `IdentitiesPage.tsx`, `GalleryPage.tsx`, `TotpPage.tsx`, `AuthGatePage.tsx`, `AccessDeniedPage.tsx`) with `pages/configs/` (`ConfigsSections.tsx`, `selectors.ts`), `components/` (including `AppErrorBoundary.tsx`, `AdBlacklistPreviewModal.tsx`, `ConfigFileSelector.tsx`, `JsonCodeEditor.tsx`, `skeletons/`, and `animations/`) with `components/chatTargets/` (`ChatTargetsModalDialog.tsx`, `ConnectedTargetsPanels.tsx`, `selectors.ts`) and `components/jsonCodeEditor/` (`useJsonEditorDocument.ts`, `useJsonEditorScrollSync.ts`), `libs/` (`abort.ts`, `adBlacklistPackInput.ts`, `componentStore.ts`, `credentials.ts`, `sessionKeyStorage.ts`, `crypto.ts`, `customScrollbar.ts`, `useCustomScrollbarDrag.ts`, `handshakeCrypto.ts`, `signingKey.ts`, `galleryImageCache.ts`, `galleryImageMemoryCache.ts`, `galleryImageCacheStorage.ts`, `useGalleryImageUrls.ts`, `useModalEscapeKey.ts`, `jsonHighlight.ts`, `jsonLexer.ts`, `statusQuadGeometry.ts`, `statusQuadFlatValidator.ts`, `statusQuadMosaic.ts`, `storeRequestHelpers.ts`, `telegram.ts`, `formatters.ts`, `loading.ts`, `errorMessage.ts` and others), `i18n/` (`index.ts`, `languages/`, `chats/`, `configs/`, and `adBlacklists/`) with `languages/` (`zh.ts`, `zhServerNotice.ts`, `ja.ts`, `jaServerNotice.ts`, `en.ts`, `enServerNotice.ts`) and `chats/` (`zh.ts`, `ja.ts`, `en.ts`), `consts/` (`miniApp.ts` and `miniApp/` domain files `animation.ts`/`auth.ts`/`chats.ts`/`gallery.ts`/`ui.ts`, `miniAppConfig.ts`, `miniAppCrypto.ts`, `animation.ts`, `statusMosaic.ts`, `whitelist.ts`, `memory.ts`, `time.ts`, `exhaustiveList.ts`), `types/` (test-only `miniApp.ts` compatibility barrel and `miniApp/` domain files `adBlacklists.ts`/`auth.ts`/`chats.ts`/`gallery.ts`/`host.ts`/`identities.ts`/`status.ts`/`ui.ts`, `miniAppConfigs.ts`, and `statusMosaic.ts`), `resource/` (`favicon.ico`, `index.ts`, and `icons/`, including `icons/SvgIconShell.tsx`).
- **`packages/auto/`**
  - **Responsibility**: Non-command automatic behaviors, including message copying, AI chat transcription and trigger evaluation, and reaction synchronization.
  - **Key Modules**: `message/` (including `triggerPolicy.ts`, `mediaDispatch.ts`), `reactionSync.ts`.
- **`packages/aiChat/`**
  - **Responsibility**: Main-thread conversational AI proxy and pure cross-thread helpers, including Worker supervision, memory and sticker catalog mirrors, startup and hot-reload state hydration, availability checks, voice synthesis / web digest job proxies, and stateless formatting / self-record builders shared with the AI Worker.
  - **Key Modules**: `workerBridge.ts`, `hydration.ts`, `messageIngress.ts`, `abuseMark.ts`, `botImages.ts`, `voiceSynthesis.ts`, `webDigest.ts`, `memoryMirror.ts`, `stickerMirror.ts`, `workerJob.ts`, `availability.ts`, `selfRecord.ts`, `stickerDescribe.ts`; `index.ts` provides a thin stateless public facade.
- **`packages/aiProviders/`**
  - **Responsibility**: Dual-worker AI provider SDK construction, refusal-fallback logging, unsupported-media error classification, and response-parsing helpers shared between the AI Chat Worker and Anti-Raid Worker (stateless, with zero dependency on worker-specific caches or main-thread proxies).
  - **Key Modules**: `finishDetails.ts`, `mediaSupportError.ts`, `anthropic/` (`response.ts`, `sdkClient.ts`), `gemini/` (`response.ts`, `sdkClient.ts`), `openai/` (`sdkClient.ts`).
- **`packages/antiRaid/`**
  - **Responsibility**: Main-thread Anti-Raid proxy, including Worker supervision, durable message delivery, join/message update ingress, ad candidate queuing and disposal, auto-blacklist pack persistence to SQLite `ad_pack_blacklists`, blocklist enforcement, and verification scheduling.
  - **Key Modules**: `workerBridge/` (`controller.ts`, `events.ts`, `observers.ts`, `replay.ts`), `durableDelivery.ts`, `updateIngress.ts` (entry re-export module) and `ingress/` (`chatMember.ts`, `message.ts`, `callback.ts`), `adCandidate.ts`, `adDetect.ts`, `adGlobalBlock.ts`, `adBlacklistPersistence.ts`, `adPunishment.ts`; `index.ts` provides a thin stateless public facade.
- **`packages/cron/`**
  - **Responsibility**: Main-thread scheduler for `cron.json` tasks (standard cron expressions, one-shot `just_once`, and random interval `rand_cron`), sequential action execution with retries, and Telegram outbound delivery.
  - **Key Modules**: `scheduler.ts`, `run.ts`, `delivery.ts`, `targets.ts`.
- **`packages/copy/`**
  - **Responsibility**: Message echoing logic, text transformations (reverse, nya), and avatar update queues.
  - **Key Modules**: `echo.ts`, `copyModes.ts`, `avatarQueue.ts`.
- **`packages/translate/`**
  - **Responsibility**: Per-group translation sessions, state recovery, regex language detection, and Google Translation client wrapper.
  - **Key Modules**: `state.ts`, `recovery.ts`, `message.ts`, `language.ts`, `client.ts`.
- **`packages/users/`**
  - **Responsibility**: In-memory sender identity cache, visible sender extraction and label formatting, and shared identity/message metadata resolution.
  - **Key Modules**: `senderIdentity.ts`, `visibleSender.ts`, `userLabel.ts`, `identityMetadata.ts`, `messageContent.ts`, `messageOrigin.ts`.
- **`packages/states/`**
  - **Responsibility**: **Completely I/O-free, pure functional state machines** and admission predicates for join verification transitions, lockdown transitions, blocklist sweep retry/backoff transitions, AI reply admission, ad-detection admission, referenced-ad warning escalation, temporary ad bypasses, and media input support reduction.
  - **Key Modules**: `verification.ts`, `verificationPhase.ts` (pure leaf predicate for terminal verification phases), and `verification/` (`join`/`pending`/`terminal` phases, `adopt.ts` recovery, and `shared.ts` shared constructors/helpers), `lockdown.ts` and `lockdown/` (`apply`/`persistence`/`restore`/`adopt` phases), `blocklistSweep.ts`, `replyAdmission.ts`, `adDetect.ts`, `adReferenceWarning.ts`, `adPunishment.ts`, `temporaryAdBypass.ts`, `mediaInputSupport.ts`.
- **`packages/config/`**
  - **Responsibility**: Strict schema validation, in-memory snapshots, hot-reload diffing, and capability readiness checks for `config/{static,dynamic}/*.json`.
  - **Key Modules**: `bot.ts`, `botInput.ts`, `logLevel.ts`, `layout.ts`, `agent.ts`, `agentCapability.ts`, `agentTts.ts`, `assets.ts`, `cron.ts`, `cronAction.ts`, `mood.ts`, `persona.ts`, `promptFile.ts`, `stickers.ts`, `stickerPackNames.ts`, `adDetectConfig.ts`, `googleAuth.ts`, `time.ts`, `timeZoneInput.ts`, `urlPolicy.ts`, `snapshotHolder.ts`, `readiness.ts`, `reload.ts`.
- **`packages/database/`**
  - **Responsibility**: Shared SQLite database schemas, codecs, row validations, and Drizzle ORM interaction boundaries; runtime database handles are exclusively owned by the Disk I/O Worker.
  - **Key Modules**: `schema/` (including `adPackBlacklist.ts` and `migrations/` `0000`–`0012`, including `packages/database/schema/migrations/0012_ad_pack_blacklists.sql`), `codec/identity.ts`, `codec/chatState.ts`, `codec/chatQa.ts`, `codec/temporaryAdBypass.ts`, `codec/adPackBlacklist.ts`, `interact/` (`connection.ts`, `reader.ts`, `transaction.ts`, `identityPolicy.ts`, `chatState.ts`, `chatQa.ts`, `temporaryAdBypass.ts`, `adPackBlacklist.ts`, `aiContext.ts`, `migration.ts`, `initialization.ts`, `inspection.ts`, `validation.ts`), `validation/storageRows.ts`.
- **`packages/libs/`**
  - **Responsibility**: Domain-agnostic foundation utilities, including atomic file operations, bounded queues, pure media-format sniffing, and concurrency/IPC helpers.
  - **Key Modules**: `atmosphere.ts`, `flushBarrier.ts`, `linkedQueue.ts`, `fifoMap.ts` and `lruCache.ts`, `boundedMap.ts`, `acknowledgedBatchQueue.ts`, `boundedResponse.ts`, `boundedSettledBatch.ts`, `monotonicDeadline.ts`, `digestEqual.ts`, `avatarPhotoType.ts`, `imageFormat.ts`, `video.ts`, `miniAppAuth.ts`, `miniAppTotpFile.ts`, `pagination.ts` and `cursorPageSlice.ts`, `positiveInt.ts`, `stickerPackNames.ts`, `stateFileCodec.ts`, `text.ts`, `errorMessage.ts`, `telegramMarkdown.ts`, `webDigest.ts` and `webDigestMarkdown.ts`, `webDigestUrls.ts`, `workerRequestTable.ts`.
- **`packages/workers/`**
  - **Responsibility**: Internal implementations for the three Worker threads.
  - **Key Modules**: `aiChatWorker.ts`, `antiRaidWorker.ts`, `diskIOWorker.ts`, `businessWorkerPort.ts`, `aiChat/`, `antiRaid/mainThreadRequests.ts`, `antiRaid/verificationAdopt.ts`, `antiRaid/verificationEffects/`, `diskIO/storageDatabase.ts` and `diskIO/storageDatabase/` (including `adPackBlacklist.ts`, `flushHold.ts`), `diskIO/verification{Codec,Recovery,Writes}.ts`.
- **`packages/workers/aiChat/`**
  - **Responsibility**: AI Chat Worker internals, including rolling memory, reply orchestration, provider routing (`provider.ts`, `providerFacades.ts`, `providerLanes.ts`, `capabilityClient.ts`), vendor-specific clients (`gemini/`, `openai/`, `anthropic/`), and AI tool / media / sticker / weather / TTS implementations under `ai/`.
  - **Key Modules**: `rollingMemory.ts`, `replyPipeline.ts`, `replyRound.ts`, `replyModel.ts`, `provider.ts`, `providerFacades.ts`, `providerLanes.ts`, `capabilityClient.ts`, `gemini/`, `openai/`, `anthropic/`, `ai/` (`tools/replyToolset/`, `tools/webSearch.ts`, `webDigest.ts`, `mediaInputSupport.ts`, `utils/`, `stickers/`, `voiceSynthesis.ts`, `ttsUsage.ts`).
- **`packages/workers/antiRaid/adDetect/`**
  - **Responsibility**: Ad detection pipeline, including batch queuing, concurrent join-name candidate ingestion and dual-delivery deduplication, message bundling, multimodal media preparation and budgeting, classifier invocation, referenced-ad warning escalation, and violation disposal.
  - **Key Modules**: `queue.ts`, `joinQueue.ts`, `queueState.ts`, `verdict.ts`, `blacklistFastPath.ts`, `bundle.ts`, `media.ts`, `classifier.ts`, `disposal.ts`, `referencePolicy.ts`, `referencedWarning.ts`, `config.ts`, `ai/` (including `google.ts`, `googleDecision.ts`, `openai.ts`, `openaiDecision.ts`, `decisionShared.ts`, `anthropic.ts`, `provider.ts`, `emptyBodyRetry.ts`).
- **`packages/infra/`**
  - **Responsibility**: Main-thread sole Telegram client and outbound gate, managed-chat admin authority and runtime teardown orchestration, per-chat `chat_states` hot cache and persistence facade, Worker duplex IPC hosts, structured logging, main-thread I/O proxies, and dedicated image library management.
  - **Key Modules & Directories**:
    - `telegram/` (including `telegram/outboundGate.ts`, `telegram/outboundModeration.ts`, `telegram/memberModerationCoordinator.ts`, `telegram/outboundRetryLane.ts`, `telegram/sendLane.ts`, `telegram/sendScheduler.ts`, `telegram/avatar/`, `telegram/actions/`)
    - `diskIO.ts` and `diskIO/` (`businessWrite.ts`, `diagnosticChannel.ts`, `fatal.ts`, `host.ts`, `observers.ts`, `recovery.ts`, `requests.ts`, `storageAdmission.ts`, `transport.ts`)
    - `identityStorage.ts` and `identityStorage/` (`read.ts`, `shared.ts`, `sweep.ts`, `write.ts`)
    - `adPackBlacklistStorage.ts` and `adPackBlacklistStorage/` (`read.ts`, `page.ts`, `write.ts`)
    - `botAdmin.ts`, `chatTeardown.ts`, `chatTeardownRegistry.ts`, `chatFeatureSwitch.ts`, `chatStateStorage.ts`
    - `logger.ts` and `logger/` (`forwarding.ts`, `redaction.ts`, `serialization.ts`, `errorSerialization.ts`)
    - `supervisedWorker.ts`, `workerSupervisor.ts`
    - `aiCacheUsage.ts` and `aiCacheUsage/` (`core.ts`, `openai.ts`, `xai.ts`, `anthropic.ts`, `gemini.ts`)
    - `imageGallery.ts` and `imageGallery/` (`cache.ts`, `inspection.ts`, `operations.ts`), `mediaGroups.ts`
    - `telegram/fileDownload.ts`, `telegram/commandPhotos.ts`, `commandExecutor.ts`
- **`packages/infra/identityPolicy/`**
  - **Responsibility**: Main-thread read boundaries for allowlist permissions, temporary ad bypasses, and list mutual-exclusion coordination.
  - **Key Modules**: `whitelist.ts`, `temporaryAdBypass.ts`, `coordination.ts`.
- **`packages/infra/blocklist/`**
  - **Responsibility**: Main-thread blocklist infrastructure, including membership checks, durable outbox, cross-group member sweeps, and deleted-account detection.
  - **Key Modules**: `membership.ts`, `outbox.ts`, `participantInvalid.ts`, `sweep.ts`, `sweepEligibility.ts`, `sweepReplay.ts`, `sweepRetryState.ts`, `sweepScheduler.ts`, `sweepSettlement.ts`.
- **`packages/infra/storage/`**
  - **Responsibility**: Data root preflight checks, single-instance lock protection, global state (`memory/global/state.json`, carrying global `copy` and `ttsUsage`) facade, and startup cleanup; per-chat `chat_states` caching and persistence live separately in `packages/infra/chatStateStorage.ts`.
  - **Key Modules**: `dataRoot.ts`, `instanceLock.ts`, `stateStore.ts`, `statePersistence.ts`, `cleanup.ts`.
- **`packages/cache/`**
  - **Responsibility**: In-process mutable state containers. **The first directory level strictly corresponds to the owning thread**.
  - **Key Subdirectories**: `main/`, `workers/aiChat/`, `workers/antiRaid/`, `workers/diskIO/`, `perThread/`.
- **`packages/consts/`**
  - **Responsibility**: Immutable literal constants, runtime parameters, and user-facing copy tables organized by domain.
  - **Key Modules**: `atmosphere/{teasing,plain}/`, `commands.ts`, `configUrl.ts`, `whitelist.ts`, `miniApp.ts` and `miniApp/` (`auth.ts`, `features.ts`, `http.ts`), `miniAppConfig.ts`, `miniAppCrypto.ts`, `aiChat/rateLimit.ts`, `antiRaid/` (including `adDetect.ts` compatibility entry and `limits.ts`/`prompts.ts` under `adDetect/`), `diskIO/`.
- **`packages/types/`**
  - **Responsibility**: Cross-module contracts, domain model types, and state machine state/event definitions (`types/states/`).
  - **Key Modules**: `adPackBlacklist.ts`, `chatState.ts`, `commands.ts`, `lifecycle.ts`, `diskIO/` (`messages.ts`, `replies.ts`), `miniApp.ts` (stateless compatibility type re-export), and `miniApp/` (`adBlacklists.ts`, `auth.ts`, `chats.ts`, `configs.ts`, `gallery.ts`, `identities.ts`, `server.ts`).
- **`test/`**
  - **Responsibility**: Bun unit and integration test suites mirroring `packages/`.
- **`scripts/`**
  - **Responsibility**: Convention checks (including the static fault-injection suite & boundary registry in `conventions/faultInjectionRegistry.ts`), LCOV-weighted global/per-directory coverage floor and zero-imported runtime file verification (`checkCoverageMetrics.ts`, `coverageSummary.ts`), package-manager version parsing (`packageManager.ts`), build/release packaging, performance benchmark suites, installer scripts, and offline cold migration scripts (`scripts/migrateWedMemberWindow.ts`, `scripts/migrateAdPackBlacklists.ts`, `scripts/migrations/staging.ts`, and `scripts/migrations/adPackBlacklists/` containing `adDetectConfig.ts` and `database.ts`).

---

## Deciding Where New Code Belongs

When introducing new code or refactoring existing modules, follow this decision order:

1. **Is it a literal parameter, threshold, or user-facing text?**
   - Put it in `packages/consts/<domain>.ts` (or split into `packages/consts/<domain>/` when large); Mini App frontend constants go in `packages/mini-app-frontend/consts/<domain>.ts`.
   - Include Chinese JSDoc explaining its purpose and invariants. Command notices and receipts belong in copy tables rather than inline in handlers.
   - Deployment JSON parsing and validation belong in `packages/config/<domain>.ts`; environment variables may only be read in `packages/consts/paths.ts` and `packages/consts/environment.ts`.
2. **Is it a shared type definition or protocol across modules?**
   - Put it in `packages/types/<domain>.ts`. Pure state machine state, event, and decision contracts go in `packages/types/states/`. Mini App frontend types go in `packages/mini-app-frontend/types/<domain>.ts`, and copies that overlap with the server are registered in `test/mini-app-frontend/frontendParity.test.ts`.
3. **Is it long-lived mutable state (Map, Set, queue, timer, or singleton)?**
   - Put it in `packages/cache/` under the owning thread's subdirectory (`main/`, `workers/<worker>/`, or `perThread/`).
   - Wrap singletons in `{ current: T | null }` holders (never `export let`), and document initialization, cleanup, and Worker crash-recovery behavior in JSDoc.
4. **Is it pure state transition logic (zero I/O, pure computation)?**
   - Put it in `packages/states/`. Actual I/O side effects are executed by the main-thread or Worker interpreter.
5. **Is it operational business logic, side effects, or external integration?**
   - Place it in its owning domain: user commands in `packages/commands/`, non-command automatic behavior in `packages/auto/`, internal Worker logic in `packages/workers/<domain>/`, model capabilities in the domain's `ai/` directory, and shared infrastructure in `packages/infra/`.

> [!CAUTION]
> **Prohibited Patterns**:
> - Declaring module-level `Map` or `Set` collections inside ordinary business files.
> - Scattering constants inside business logic.
> - Reading or writing shared data directly via `fs` inside Worker threads, bypassing the Disk I/O Worker.

---

## Cache Partitioned by Owning Thread

The first directory level under `packages/cache/` declares which thread owns the state—threads communicate exclusively by message passing without shared memory, so importing the same cache module from two threads instantiates two independent copies:

- **`main/`**
  - **Owner**: Main thread.
  - **Contents**: Command and auto-pipeline state, global `memory/global/state.json` mirror (`storage.ts`, managed via the `stateStore.ts` facade), `config/dynamic/assets.json` asset snapshots (`assets.ts`), Mini App deployment-config write chain `deploymentConfigWriteChainHolder` (`configWrite.ts`), SQLite `ad_pack_blacklists` 768-entry shared LRU read cache, counts, and unacknowledged write tracking (`adPackBlacklist.ts`), `chat_states` hot-read map (`chatState.ts`, up to `STATE_MANAGED_CHAT_LIMIT` chats including per-group translation sessions), Disk I/O host state, and **main-thread Worker proxies and recovery mirrors** (`main/aiChat.ts`, `main/antiRaid/`).
- **`workers/aiChat/`**
  - **Owner**: AI Chat Worker.
  - **Contents**: Rolling conversation memory, reply admission counters, bot-sent image description backfill registrations, pure state holders for media input support state and first-probe single-flight slots (`mediaInputSupport.ts`, decoupled from `states/`, with domain helpers in `packages/workers/aiChat/ai/mediaInputSupport.ts`), active mood state, sticker catalogs and sets, in-flight voice synthesis and web digest jobs delegated from the main thread, daily voice synthesis counters, and model provider client singletons.
- **`workers/antiRaid/`**
  - **Owner**: Anti-Raid Worker.
  - **Contents**: Verification and lockdown state machines, flood windows, ad detection queues, read-only ad pack blacklist count mirror (`adPackBlacklistCounts`), and Google/OpenAI/Anthropic moderation clients.
- **`workers/diskIO/`**
  - **Owner**: Disk I/O Worker.
  - **Contents**: Per-domain write buffers, indexes, dirty flags, and coalesced periodic flush timers (`timedFlush.ts`).
- **`perThread/`**
  - **Owner**: Instantiated independently once per thread.
  - **Contents**: Telegram capability implementation holders (real adapter on the main thread, duplex proxy in business Workers), Worker duplex waiters, deployment config singletons, self-sent message registry, update cancellation context storage, and AI cache usage reporting sink.

> [!IMPORTANT]
> `main/antiRaid/` and `workers/antiRaid/` are **two non-shared sets of state**: the authoritative state machine lives inside the Anti-Raid Worker, while the main thread holds only a pure data mirror for crash replay. `bun run check:conventions` verifies ownership against the actual module import graph (see [04 Authoritative Runtime Invariants](04-invariants.md#thread-and-state-ownership)) and prints the full import chain on violation.
>
> Domain modules reused across threads must separate pure functions from thread-exclusive caches: for example, [`packages/aiChat/stickerDescribe.ts`](../../packages/aiChat/stickerDescribe.ts) is shared by the main-thread message pipeline and the AI Worker, while the sticker set cache in [`packages/workers/aiChat/ai/stickers/sets.ts`](../../packages/workers/aiChat/ai/stickers/sets.ts) is owned exclusively by the AI Worker; dual-worker provider helpers live in `packages/aiProviders/`.

---

## Compatibility Entry-Point (Barrel) Convention

When a large file is split into submodules, the original path may remain as a thin, stateless compatibility export entry point (such as `packages/workers/diskIO/storageDatabase.ts` for `packages/workers/diskIO/storageDatabase/`):

- Compatibility entry points serve only gradual migration of existing imports; **all new code must import directly from domain leaf files**.
- Compatibility entry points must never hold mutable state, parse configuration, or introduce import side effects.
- Package `index.ts` files are kept only when callers genuinely need a single package surface; `packages/aiChat/index.ts`, `packages/antiRaid/index.ts`, and `packages/infra/telegram/index.ts` are explicit thin exports with no state (`infra/telegram/index.ts` re-exports only the client, common actions, and command receipt symbols used by existing modules, while new code imports leaf modules such as `client`, `actions/*`, and `commandMessages` directly). Production internals of `aiChat` and `antiRaid` import their owner leaf modules directly, and none of these entry points use unbounded `export *`.

---

## Mirrored Test Structure

Paths under `test/` mirror `packages/` in principle; modules split from one domain may share a domain-level test. For example, `packages/workers/diskIO/verificationCodec.ts`, `verificationRecovery.ts`, and `verificationWrites.ts` are all covered by `test/workers/diskIO/verificationFiles.test.ts`. Tests for other new modules follow the directory structure. Cross-domain test doubles, fixtures, and harnesses reside in `test/helpers/`, and domain-agnostic small utilities in `test/helpers/common.ts`. For details on sandbox isolation and temporary data roots, see [05 Development Workflow](05-dev-workflow.md#test-isolation).

---

<div align="center">

[← Prev: 02 Architecture](02-architecture.md) · [📚 Developer Docs Home](content-table.md) · [⬆️ Back to Top](#03-directory-map-and-code-placement) · [Next: 04 Invariants →](04-invariants.md)

</div>
