# 03 目录导览与代码放置

<p align="center">
  <b>简体中文</b> · <a href="../en/03-directory-map.md">English</a> · <a href="../ja/03-directory-map.md">日本語</a>
</p>

<p align="center">
  <a href="content-table.md">📚 开发者文档首页</a> · <a href="02-architecture.md">← 上一页：02 架构总览</a> · <a href="04-invariants.md">下一页：04 权威约束 →</a>
</p>

---

本文档旨在帮助你快速了解项目的代码组织结构，明确各模块的职责分工，以及在新增功能时「代码应该放在哪个目录」。关于 ESLint 与格式规范，请参阅 [`AGENTS.md`](../../AGENTS.md)。

## 目录职责

- **`LICENSES/`**
  - **内容**：存放项目主许可证 [`LICENSE`](../../LICENSES/LICENSE)（MIT），以及第三方字符数据与音频编解码库的许可证：汉字变体表使用的 [`Unicode-3.0.txt`](../../LICENSES/Unicode-3.0.txt)、多相滤波器音频重采样的 [`audio-resample-polyphase-MIT.txt`](../../LICENSES/audio-resample-polyphase-MIT.txt)、Opus 编码依赖的 [`audio-encode-opus-MIT.txt`](../../LICENSES/audio-encode-opus-MIT.txt) 与 [`libopus-BSD.txt`](../../LICENSES/libopus-BSD.txt)。
- **`packages/app/`**
  - **职责**：整个应用的启动与停机生命周期编排、启动前配置文件校验、`config/dynamic/` 动态热重载分发、中间件注册、命令菜单装配，以及 Telegram update 消费 Runner。
  - **代表文件**：`lifecycle.ts` 与 `lifecycle/`（`maintenance.ts`、`shutdown.ts`、`signals.ts`）、`lifecycleDependencies.ts`、`configReload.ts`、`registerHandlers.ts`、`updatePreamble.ts`、`updateRunner.ts` / `updateFetcher.ts`。
- **`packages/commands/`**
  - **职责**：所有用户显式触发的 Telegram 斜杠命令实现，按命令领域组织；子命令在各自领域内分发，公用的权限门禁独立抽离。
  - **代表文件**：
    - **基础与管理命令**：`copy.ts`、`icon.ts`、`mood.ts`、`block.ts`、`adDetect.ts`、`adDetectBlacklist.ts` 与 `adDetect/`（`blacklistTargets.ts`）、`hImage.ts` 与 `hImage/`（抽图、收图）、`info.ts`、`deferredCommands.ts`、`blocklistFanOut.ts`、`mute.ts`、`batchKick.ts` 与 `batchKick/`（`preflight.ts`、`runner.ts`）、`targetResolution.ts`、`configGate.ts`、`arguments.ts`。
    - **群问答与老婆抽取**：`qa.ts` 与 `qa/`（`board.ts`、`fieldRules.ts`、`ingress.ts`、`notices.ts`、`rendering.ts`、`session.ts`）、`wed.ts` 与 `wed/`（`memberReview.ts`、`messages.ts`、`persistence.ts`、`rendering.ts`）。
    - **口球、追着删与运势**：口球由 `gag.ts`（入口）、`gag/runtime.ts`（运行时生命周期）、`gag/inline.ts`、`gag/notices.ts`、`gag/refresh.ts` 与 `gag/rendering.ts` 承接；`/delete_message` 由 `deleteMessage.ts`（命令与消息 ingress）与 `deleteMessage/queue.ts`（待删队列与停机排空）承接；运势抽签由 `luckChallenge/`（`cache.ts`、`draw.ts`、`key.ts`、`rateLimit.ts`、`receipt.ts`、`rendering.ts`、`telegramAdapter.ts`）承接。
- **`packages/mini-app-api-server/`**
  - **职责**：超级管理员专属 Telegram Mini App 管理控制台的服务端，与 bot 服务共享 `packages/` 下的常量、类型与能力模块。
    - **业务覆盖**：本地 `Bun.serve` HTTP 服务、同步请求鉴权与门禁路由、256-bit 会话临时密钥与 AES-256-GCM 业务载荷加密传输、运行指标与 AI 心情切换、受管群开关与 1–24 小时进群统计及 `/batch_kick` 批量清理、群问答与追着删/追着翻目标管理、热 256 消息浏览、黑白名单与细粒度权限、在线部署 JSON 配置编辑与服务重启、全局广告贴纸包/表情包黑名单管理及页内包预览（`/api/ad-blacklists`、`/api/ad-blacklists/preview`）、专用图库管理、Google Authenticator (TOTP) 验证器持久化、原生联系人与频道选择器会话，以及 `/favicon.ico` 与未授权独立拒绝页 `reject.html`。
    - **目录分层**：`server/serve.ts` 负责 `Bun.serve` 启停；`routes/` 按领域声明原生路由片段，由 `server/register.ts` 汇总（配置子路径前缀时同步注册带前缀别名，并兜底处理子路径 `308` 补斜杠、前端打包块门禁分发、受保护图片鉴权及未知路由/方法不匹配）；请求处理在 `handlers/`，鉴权、请求解密与加解密管道及路由策略在 `middleware/`，门禁 Cookie、TLS 模式临时 X25519 握手与每次启动内存 Ed25519 验签、会话临时密钥、下载票据、锁定与 TOTP 在 `auth/`，原生选择器在 `picker/`，数据视图与配置校验落盘在 `view/`，AES-GCM 与握手密钥协商加解密及请求/响应/路径/下载文件名工具在 `libs/`。
    - **前端挂载边界**：`server/register.ts` 以 HTML import 引入 `packages/mini-app-frontend/index.html`（服务端对前端的唯一引用），仅在通过超级管理员门禁后按需物化托管前端产物并注入当次启动内存生成的源站 Ed25519 验签公钥；未授权单页请求返回 `resource/reject.html`。
  - **代表文件**：
    - **入口、路由与中间件**：`index.ts`（薄公开入口）、`server/`（`serve.ts`、`register.ts`）、`routes/`（`page.ts`、`auth.ts`、`status.ts`、`totp.ts`、`chats.ts`、`configs.ts`、`adBlacklists.ts`、`identities.ts`、`gallery.ts`）、`handlers/`（与 `routes/` 同名的各领域处理器，另含承载 `GET /api/auth/precheck` 的 `authPrecheck.ts`）、`middleware/`（`pipeline.ts`、`encryptedRequest.ts`、`headerGuard.ts`、`initData.ts`、`sessionToken.ts`）。
    - **安全认证与原生选择器**：`auth/`（`handshake.ts`、`lockout.ts`、`pageGate.ts`、`sessionLookup.ts`、`sessionCommit.ts`、`sessionLifecycle.ts`、`downloadTicket.ts`、`totpStorage.ts`）、`picker/`（`sessions.ts`、`prepare.ts`、`sharedMessage.ts`）。
    - **领域视图、工具与静态资源**：`view/`（`status.ts`、`adBlacklists.ts`、`adBlacklistsPreview.ts`、`gallery.ts`、`messages.ts`）及其子目录 `chats/`（`query.ts`、`toggle.ts`、`batchKick.ts`、`targets.ts`、`targetInput.ts`、`targetsDelete.ts`、`targetsQa.ts`、`targetsTranslate.ts`）、`configs/`（`storage.ts`、`validate.ts`）与 `identities/`（`whitelist.ts`、`blocklist.ts`、`page.ts`、`metadata.ts`）、`libs/`（`crypto.ts`、`handshakeCrypto.ts`、`request.ts`、`response.ts`、`routePath.ts`、`downloadFileName.ts`）、`resource/`（`favicon.ico`、`reject.html`）。
- **`packages/mini-app-frontend/`**
  - **职责**：Mini App 的 React + Zustand WebApp 前端，支持中/日/英三语（`i18n/languages/`、`i18n/chats/`、`i18n/configs/` 与 `i18n/adBlacklists/`，`i18n/index.ts` 为唯一入口）与亮/暗主题。
    - **数据与视图分层**：`api/` 按功能域分模块组织（公共鉴权头、AES-256-GCM 信封加解密与滑动续期在 `api/request.ts`）；`store/` 按功能域管理状态与异步动作（`app.ts` 为全局单例，其余在组件挂载时经 `libs/componentStore.ts` 创建独占实例、卸载自动调用 `dispose()` 取消在途请求与计时器并销毁）；`pages/` 负责顶层页面组装，`components/` 放置具体 UI 组件块（含顶层渲染错误边界 `AppErrorBoundary.tsx`、JSON 代码编辑器 `JsonCodeEditor.tsx` 与配置文件选择器 `ConfigFileSelector.tsx`），加载骨架位于 `components/skeletons/`。
    - **逐帧动画与折叠引擎**：`components/animations/` 提供过渡/高度测算与弹性滑块组件、页内提示延迟卸载折叠组件（`InlineNoticeCollapse`），以及用单一逐帧时钟同步驱动折叠面板高度、位移、透明度、纵向 Flex 间距补偿与视口滚动（按 `devicePixelRatio` 对齐物理像素网格，展开同帧跟滚、收起平滑回落）的折叠引擎（`flipCollapse.ts`、`flipCollapseGeometry.ts`、`flipCollapseTransition.ts`）。
    - **零外部代码依赖与同构核验**：代码不引用本目录外的任何文件（含 `import type` 与 HTML/CSS 资源引用），npm 依赖共用根 `package.json`；前端专属常量（如 `consts/animation.ts`）与服务端重合的常量、类型、工具函数及 favicon 副本分别置于 `consts/`、`types/`、`libs/`（`formatters.ts`、`errorMessage.ts`、`crypto.ts` 等）与 `resource/`，并连同 `index.html` / `reject.html` 的内联脚本 CSP SHA-256 哈希及 `reject.html` 样式、三语文案与错误码分支分别由 `test/mini-app-frontend/frontendParity.test.ts` 与 `test/mini-app-frontend/rejectHtmlErrorCodeParity.test.ts` 校验一致，目录边界由 `bun run check:conventions` 强制。
  - **代表文件**：
    - **页面壳层与样式**：`index.html`、`main.tsx`、`App.tsx`、`styles.css` 与 `styles/`（`base.css`、`shell.css`、`primitives.css`、`skeletons.css`、`status.css`、`chats.css`、`chats-detail.css`、`chats-targets.css`、`configs.css`、`ad-blacklists.css`、`identities.css`、`overlays.css`、`pagination.css`、`gallery.css`、`auth.css`）。
    - **接口、状态与视图组件**：`api/`（`request.ts`、`authError.ts`、`authPrecheck.ts`、`authLogin.ts`、`status.ts`、`chats.ts`、`chatTargets.ts`、`configs.ts`、`adBlacklists.ts`、`identities.ts`、`picker.ts`、`gallery.ts`、`totp.ts`）、`store/`（`app.ts`、`appGateActions.ts`、`status.ts`、`chats.ts`、`chatMutationActions.ts`、`chatTargetsActions.ts`、`chatTargetsMutations.ts`、`messages.ts`、`configs.ts`、`configsHelpers.ts`、`configsPersistence.ts`、`adBlacklists.ts`、`adBlacklistsMutations.ts`、`adBlacklistsPreview.ts`、`identities.ts`、`identitiesMutations.ts`、`nativePicker.ts`、`permissionDrawer.ts`、`gallery.ts`、`totp.ts`）、`pages/`（`StatusPage.tsx`、`ChatsPage.tsx`、`ConfigsPage.tsx`、`AdBlacklistsPage.tsx`、`IdentitiesPage.tsx`、`GalleryPage.tsx`、`TotpPage.tsx`、`AuthGatePage.tsx`、`AccessDeniedPage.tsx`）及其子目录 `pages/configs/`（`ConfigsSections.tsx`、`selectors.ts`）、`components/`（含 `AppErrorBoundary.tsx`、`AdBlacklistPreviewModal.tsx`、`ConfigFileSelector.tsx`、`JsonCodeEditor.tsx`、`skeletons/` 与 `animations/`）及其子目录 `components/chatTargets/`（`ChatTargetsModalDialog.tsx`、`ConnectedTargetsPanels.tsx`、`selectors.ts`）与 `components/jsonCodeEditor/`（`useJsonEditorDocument.ts`、`useJsonEditorScrollSync.ts`）。
    - **工具、多语言与同构常量**：`libs/`（`abort.ts`、`adBlacklistPackInput.ts`、`componentStore.ts`、`credentials.ts`、`sessionKeyStorage.ts`、`crypto.ts`、`customScrollbar.ts`、`useCustomScrollbarDrag.ts`、`handshakeCrypto.ts`、`signingKey.ts`、`galleryImageCache.ts`、`galleryImageMemoryCache.ts`、`galleryImageCacheStorage.ts`、`useGalleryImageUrls.ts`、`useModalEscapeKey.ts`、`jsonHighlight.ts`、`jsonLexer.ts`、`statusQuadGeometry.ts`、`statusQuadFlatValidator.ts`、`statusQuadMosaic.ts`、`storeRequestHelpers.ts`、`telegram.ts`、`formatters.ts`、`loading.ts`、`errorMessage.ts` 等）、`i18n/`（`index.ts`、`languages/`、`chats/`、`configs/` 与 `adBlacklists/`）及其子目录 `languages/`（`zh.ts`、`zhServerNotice.ts`、`ja.ts`、`jaServerNotice.ts`、`en.ts`、`enServerNotice.ts`）与 `chats/`（`zh.ts`、`ja.ts`、`en.ts`）、`consts/`（`miniApp.ts` 与 `miniApp/` 下的 `animation.ts`/`auth.ts`/`chats.ts`/`gallery.ts`/`ui.ts`、`miniAppConfig.ts`、`miniAppCrypto.ts`、`animation.ts`、`statusMosaic.ts`、`whitelist.ts`、`memory.ts`、`time.ts`、`exhaustiveList.ts`）、`types/`（`miniApp.ts` 测试兼容聚合入口与 `miniApp/` 下的 `adBlacklists.ts`/`auth.ts`/`chats.ts`/`gallery.ts`/`host.ts`/`identities.ts`/`status.ts`/`ui.ts`、`miniAppConfigs.ts`、`statusMosaic.ts` 等）、`resource/`（`favicon.ico`、`index.ts` 与 `icons/`，含 `icons/SvgIconShell.tsx`）。
- **`packages/auto/`**
  - **职责**：非命令形式的自动响应行为，包括自动复读、AI 聊天转录与智能触发、群表情反应同步。
  - **代表文件**：`message/`（含 `triggerPolicy.ts`、`mediaDispatch.ts`）、`reactionSync.ts`。
- **`packages/aiChat/`**
  - **职责**：AI 闲聊模块在主线程侧的代理组件与跨线程纯辅助函数，包括 Worker 监督管理、记忆与贴纸目录镜像、启动与热重载状态注入、可用性检查、语音合成与摘要转交，以及主线程与 AI Worker 共用的纯格式化/自录载荷辅助。
  - **代表文件**：`workerBridge.ts`、`hydration.ts`、`messageIngress.ts`、`abuseMark.ts`、`botImages.ts`、`voiceSynthesis.ts`、`webDigest.ts`、`memoryMirror.ts`、`stickerMirror.ts`、`workerJob.ts`、`availability.ts`、`selfRecord.ts`、`stickerDescribe.ts`；`index.ts` 仅提供统一的薄接口导出。
- **`packages/aiProviders/`**
  - **职责**：AI 闲聊 Worker 与 Anti-Raid 广告检测 Worker 双 Worker 共享的模型供应商 SDK 构造、拒答回退日志、媒体不支持错误分类与响应解析辅助（不持有任何线程独占缓存，也不反向依赖具体 Worker 或主线程代理）。
  - **代表文件**：`finishDetails.ts`、`mediaSupportError.ts`、`anthropic/`（`response.ts`、`sdkClient.ts`）、`gemini/`（`response.ts`、`sdkClient.ts`）、`openai/`（`sdkClient.ts`）。
- **`packages/antiRaid/`**
  - **职责**：Anti-Raid（防冲群与风控）在主线程侧的代理组件，包括 Worker 监督、数据持久化同步、进群消息流转、广告候选排队送检、广告贴纸/表情包自动拉黑至 SQLite `ad_pack_blacklists` 持久化，以及黑名单处置与成员验证调度。
  - **代表文件**：`workerBridge/`（`controller.ts`、`events.ts`、`observers.ts`、`replay.ts`）、`durableDelivery.ts`、`updateIngress.ts`（更新入口重导出模块）与 `ingress/`（`chatMember.ts`、`message.ts`、`callback.ts`）、`adCandidate.ts`、`adDetect.ts`、`adGlobalBlock.ts`、`adBlacklistPersistence.ts`、`adPunishment.ts`；`index.ts` 仅提供统一的薄接口导出。
- **`packages/cron/`**
  - **职责**：`cron.json` 定时任务在主线程的调度执行（支持标准 cron 表达式、一次性任务 `just_once` 与随机间隔 `rand_cron`），动作按序执行与重试，以及 Telegram 出站发送。
  - **代表文件**：`scheduler.ts`、`run.ts`、`delivery.ts`、`targets.ts`。
- **`packages/copy/`**
  - **职责**：普通复读、反转/猫娘文字变换逻辑，以及偷头像更新队列。
  - **代表文件**：`echo.ts`、`copyModes.ts`、`avatarQueue.ts`。
- **`packages/translate/`**
  - **职责**：按群维护的多语言翻译会话、正则语种识别与 Google 翻译客户端封装。
  - **代表文件**：`state.ts`、`recovery.ts`、`message.ts`、`language.ts`、`client.ts`。
- **`packages/users/`**
  - **职责**：发言者身份缓存、发送者身份提取与标签生成，以及风控共用的身份元数据解析。
  - **代表文件**：`senderIdentity.ts`、`visibleSender.ts`、`userLabel.ts`、`identityMetadata.ts`、`messageContent.ts`、`messageOrigin.ts`。
- **`packages/states/`**
  - **职责**：**无任何 I/O 的纯状态机与准入规则**，包括入群验证阶段转换、锁定状态转换、黑名单清扫重试与退避状态机、AI 回复准入判据、广告送检准入、引用类广告警告升级、临时免检累计规则及媒体输入支持度归约。
  - **代表文件**：`verification.ts`、`verificationPhase.ts`（入群验证终态阶段纯叶子判定）与 `verification/`（`join`/`pending`/`terminal` 各阶段、`adopt.ts` 恢复与 `shared.ts` 公共构造/辅助）、`lockdown.ts` 与 `lockdown/`（`apply`/`persistence`/`restore`/`adopt` 各阶段）、`blocklistSweep.ts`、`replyAdmission.ts`、`adDetect.ts`、`adReferenceWarning.ts`、`adPunishment.ts`、`temporaryAdBypass.ts`、`mediaInputSupport.ts`。
- **`packages/config/`**
  - **职责**：`config/{static,dynamic}/*.json` 配置文件的严格 schema 校验、内存快照封装、热重载差异判定与功能可用性检查。
  - **代表文件**：`bot.ts`、`botInput.ts`、`logLevel.ts`、`layout.ts`、`agent.ts`、`agentCapability.ts`、`agentTts.ts`、`assets.ts`、`cron.ts`、`cronAction.ts`、`mood.ts`、`persona.ts`、`promptFile.ts`、`stickers.ts`、`stickerPackNames.ts`、`adDetectConfig.ts`、`googleAuth.ts`、`time.ts`、`timeZoneInput.ts`、`urlPolicy.ts`、`snapshotHolder.ts`、`readiness.ts`、`reload.ts`。
- **`packages/database/`**
  - **职责**：本地共享 SQLite 数据库的 schema、编解码器（codec）、数据行校验及 Drizzle ORM 交互边界；运行时数据库句柄仅归 Disk I/O Worker 独占。
  - **代表目录**：`schema/`（含 `adPackBlacklist.ts` 与 `migrations/` 下的 `0000`–`0012` 迁移 SQL，含 `packages/database/schema/migrations/0012_ad_pack_blacklists.sql`）、`codec/identity.ts`、`codec/chatState.ts`、`codec/chatQa.ts`、`codec/temporaryAdBypass.ts`、`codec/adPackBlacklist.ts`、`interact/`（`connection.ts`、`reader.ts`、`transaction.ts`、`identityPolicy.ts`、`chatState.ts`、`chatQa.ts`、`temporaryAdBypass.ts`、`adPackBlacklist.ts`、`aiContext.ts`、`migration.ts`、`initialization.ts`、`inspection.ts`、`validation.ts`）、`validation/storageRows.ts`。
- **`packages/libs/`**
  - **职责**：与具体业务无关的通用底层基础设施，包括原子文件写入、有界并发队列、纯媒体格式嗅探与通信工具。
  - **代表文件**：`atmosphere.ts`、`flushBarrier.ts`、`linkedQueue.ts`、`fifoMap.ts` 与 `lruCache.ts`、`boundedMap.ts`、`acknowledgedBatchQueue.ts`、`boundedResponse.ts`、`boundedSettledBatch.ts`、`monotonicDeadline.ts`、`digestEqual.ts`、`avatarPhotoType.ts`、`imageFormat.ts`、`video.ts`、`miniAppAuth.ts`、`miniAppTotpFile.ts`、`pagination.ts` 与 `cursorPageSlice.ts`、`positiveInt.ts`、`stickerPackNames.ts`、`stateFileCodec.ts`、`text.ts`、`errorMessage.ts`、`telegramMarkdown.ts`、`webDigest.ts` 与 `webDigestMarkdown.ts`、`webDigestUrls.ts`、`workerRequestTable.ts`。
- **`packages/workers/`**
  - **职责**：三个 Worker 线程内部的实现逻辑。
  - **代表文件**：`aiChatWorker.ts`、`antiRaidWorker.ts`、`diskIOWorker.ts`、`businessWorkerPort.ts`、`aiChat/`、`antiRaid/mainThreadRequests.ts`、`antiRaid/verificationAdopt.ts`、`antiRaid/verificationEffects/`、`diskIO/storageDatabase.ts` 与 `diskIO/storageDatabase/`（含 `adPackBlacklist.ts`、`flushHold.ts` 等）、`diskIO/verification{Codec,Recovery,Writes}.ts`。
- **`packages/workers/aiChat/`**
  - **职责**：AI 闲聊 Worker 内部的滚动记忆、回复编排、模型能力路由（`provider.ts`、`providerFacades.ts`、`providerLanes.ts`、`capabilityClient.ts`）、三家供应商专用客户端（`gemini/`、`openai/`、`anthropic/`），以及 `ai/` 下的工具、媒体解析、贴纸目录、天气与语音合成实现。
  - **代表文件**：`rollingMemory.ts`、`replyPipeline.ts`、`replyRound.ts`、`replyModel.ts`、`provider.ts`、`providerFacades.ts`、`providerLanes.ts`、`capabilityClient.ts`、`gemini/`、`openai/`、`anthropic/`、`ai/`（`tools/replyToolset/`、`tools/webSearch.ts`、`webDigest.ts`、`mediaInputSupport.ts`、`utils/`、`stickers/`、`voiceSynthesis.ts`、`ttsUsage.ts`）。
- **`packages/workers/antiRaid/adDetect/`**
  - **职责**：广告检测处理流水线，包括排队批处理、新成员入群名称并发入队与双路去重、消息串拼接、多模态媒体下载与预算控制、模型判定、仅引用类广告警告升级与违规处置。
  - **代表文件**：`queue.ts`、`joinQueue.ts`、`queueState.ts`、`verdict.ts`、`blacklistFastPath.ts`、`bundle.ts`、`media.ts`、`classifier.ts`、`disposal.ts`、`referencePolicy.ts`、`referencedWarning.ts`、`config.ts`、`ai/`（含 `google.ts`、`googleDecision.ts`、`openai.ts`、`openaiDecision.ts`、`decisionShared.ts`、`anthropic.ts`、`provider.ts`、`emptyBodyRetry.ts`）。
- **`packages/infra/`**
  - **职责**：主线程唯一的 Telegram 客户端连接与出站闸门、受管群权限与运行时拆除编排、群状态热读缓存与持久化门面、Worker 双工通信宿主、系统日志输出、主线程 I/O 代理与专用图库文件管理。
  - **代表文件与目录**：
    - `telegram/`（含 `telegram/outboundGate.ts`、`telegram/outboundModeration.ts`、`telegram/memberModerationCoordinator.ts`、`telegram/outboundRetryLane.ts`、`telegram/sendLane.ts`、`telegram/sendScheduler.ts`、`telegram/avatar/`、`telegram/actions/`）
    - `diskIO.ts` 与 `diskIO/`（`businessWrite.ts`、`diagnosticChannel.ts`、`fatal.ts`、`host.ts`、`observers.ts`、`recovery.ts`、`requests.ts`、`storageAdmission.ts`、`transport.ts`）
    - `identityStorage.ts` 与 `identityStorage/`（`read.ts`、`shared.ts`、`sweep.ts`、`write.ts`）
    - `adPackBlacklistStorage.ts` 与 `adPackBlacklistStorage/`（`read.ts`、`page.ts`、`write.ts`）
    - `botAdmin.ts`、`chatTeardown.ts`、`chatTeardownRegistry.ts`、`chatFeatureSwitch.ts`、`chatStateStorage.ts`
    - `logger.ts` 与 `logger/`（`forwarding.ts`、`redaction.ts`、`serialization.ts`、`errorSerialization.ts`）
    - `supervisedWorker.ts`、`workerSupervisor.ts`
    - `aiCacheUsage.ts` 与 `aiCacheUsage/`（`core.ts`、`openai.ts`、`xai.ts`、`anthropic.ts`、`gemini.ts`）
    - `imageGallery.ts` 与 `imageGallery/`（`cache.ts`、`inspection.ts`、`operations.ts`）、`mediaGroups.ts`
    - `telegram/fileDownload.ts`、`telegram/commandPhotos.ts`、`commandExecutor.ts`
- **`packages/infra/identityPolicy/`**
  - **职责**：主线程读取白名单权限、临时免检身份与名单互斥状态的判定边界。
  - **代表文件**：`whitelist.ts`、`temporaryAdBypass.ts`、`coordination.ts`。
- **`packages/infra/blocklist/`**
  - **职责**：黑名单主线程基础设施，包括名单判定、持久化待办队列（outbox）、全群成员清扫与销号检测。
  - **代表文件**：`membership.ts`、`outbox.ts`、`participantInvalid.ts`、`sweep.ts`、`sweepEligibility.ts`、`sweepReplay.ts`、`sweepRetryState.ts`、`sweepScheduler.ts`、`sweepSettlement.ts`。
- **`packages/infra/storage/`**
  - **职责**：数据根目录预检、单实例锁排他保护、全局状态（`memory/global/state.json`，仅承载全局 `copy` 与 `ttsUsage`）门面与启动清理；按群 `chat_states` 的缓存与落盘由 `packages/infra/chatStateStorage.ts` 独立负责。
  - **代表文件**：`dataRoot.ts`、`instanceLock.ts`、`stateStore.ts`、`statePersistence.ts`、`cleanup.ts`。
- **`packages/cache/`**
  - **职责**：进程内可变状态容器，**第一层目录严格对应持有该状态的宿主线程**。
  - **代表目录**：`main/`、`workers/aiChat/`、`workers/antiRaid/`、`workers/diskIO/`、`perThread/`。
- **`packages/consts/`**
  - **职责**：字面量常量、运行参数与用户可见文案表，按业务领域分文件存放。
  - **代表文件**：`atmosphere/{teasing,plain}/`、`commands.ts`、`configUrl.ts`、`whitelist.ts`、`miniApp.ts` 与 `miniApp/`（`auth.ts`、`features.ts`、`http.ts`）、`miniAppConfig.ts`、`miniAppCrypto.ts`、`aiChat/rateLimit.ts`、`antiRaid/`（含 `adDetect.ts` 兼容入口与 `adDetect/` 下的 `limits.ts`/`prompts.ts`）、`diskIO/`。
- **`packages/types/`**
  - **职责**：跨模块契约、业务领域模型类型、状态机状态与事件定义（`types/states/`）。
  - **代表文件**：`adPackBlacklist.ts`、`chatState.ts`、`commands.ts`、`lifecycle.ts`、`diskIO/`（`messages.ts`、`replies.ts`）、`miniApp.ts`（无状态兼容类型再导出）与 `miniApp/`（`adBlacklists.ts`、`auth.ts`、`chats.ts`、`configs.ts`、`gallery.ts`、`identities.ts`、`server.ts`）。
- **`test/`**
  - **职责**：与 `packages/` 镜像对应的 Bun 单元测试与集成测试。
- **`scripts/`**
  - **职责**：代码规范自检（含 `conventions/faultInjectionRegistry.ts` 故障注入静态清单与边界登记）、LCOV 加权全仓/分目录覆盖率下限与零导入运行时文件门禁（`checkCoverageMetrics.ts`、`coverageSummary.ts`）、包管理器版本解析（`packageManager.ts`）、构建打包、性能基准套件、安装器脚本与停机数据冷迁移脚本（`scripts/migrateWedMemberWindow.ts`、`scripts/migrateAdPackBlacklists.ts`、`scripts/migrations/staging.ts` 与 `scripts/migrations/adPackBlacklists/` 下的 `adDetectConfig.ts`、`database.ts`）。

---

## 新代码放置决策

在新增功能或重构代码时，请按以下顺序判断文件归属：

1. **是字面量参数、阈值或用户可见文案？**
   - 放置在 `packages/consts/<domain>.ts`（若领域庞大则拆分至 `packages/consts/<domain>/`）；Mini App 前端的放在 `packages/mini-app-frontend/consts/<domain>.ts`。
   - 必须附带中文 JSDoc 说明其用途与约束。命令提示与回执应统一汇总在文案表中，禁止在业务代码中临时拼凑。
   - 部署 JSON 文件的读取与校验放入 `packages/config/<domain>.ts`；环境变量仅允许在 `packages/consts/paths.ts` 与 `packages/consts/environment.ts` 中读取。
2. **是跨模块共享的类型定义或协议？**
   - 放置在 `packages/types/<domain>.ts`。纯状态机的状态、事件与决策契约放入 `packages/types/states/`；Mini App 前端的放在 `packages/mini-app-frontend/types/<domain>.ts`，与服务端重合的副本登记到 `test/mini-app-frontend/frontendParity.test.ts`。
3. **是长期存活的可变状态（如 Map、Set、队列、计时器或单例）？**
   - 放置在 `packages/cache/` 对应宿主线程的子目录下（`main/`、`workers/...` 或 `perThread/`）。
   - 必须使用 `{ current: T | null }` 容器封装，严禁直接使用 `export let`；并在 JSDoc 中写明何时初始化、何时清理以及 Worker 重启后的恢复策略。
4. **是纯状态转移逻辑（不包含任何 I/O 操作、纯计算、便于单元测试）？**
   - 放置在 `packages/states/`。实际的 I/O 副作用由主线程或 Worker 解释器执行。
5. **是具体的业务逻辑、副作用或外部交互？**
   - 按所属领域放置：用户命令放入 `packages/commands/`，非命令自动响应放入 `packages/auto/`，Worker 线程内部逻辑放入 `packages/workers/<domain>/`，模型能力放入对应功能的 `ai/` 目录，通用基础设施放入 `packages/infra/`。

> [!CAUTION]
> **严禁的编写方式**：
> - 在普通的业务文件内随意定义全局 Map 或 Set 变量。
> - 常量散落在业务逻辑深处。
> - 在 Worker 线程中直接通过 `fs` 读写共享数据，绕过 Disk I/O Worker 的串行化保护。

## 缓存按线程分权

`packages/cache/` 的第一层目录声明这份状态归哪条线程所有——跨线程只传消息、不共享内存，同一个 cache 模块被两条线程 import 就是两份互不相干的实例：

- **`main/`**
  - **owner**：主线程。
  - **内容**：命令与自动流水线状态、由 `stateStore.ts` 门面管理的 `memory/global/state.json` 全局镜像、`assets.ts` 的 `config/dynamic/assets.json` 素材快照、`configWrite.ts` 的 Mini App 部署配置写链 `deploymentConfigWriteChainHolder`、`adPackBlacklist.ts` 的 SQLite `ad_pack_blacklists` 768 条共享 LRU 热查询缓存、条数统计与未 ACK 写入跟踪、`chatState.ts` 的 `chat_states` 群状态热读副本（`Map`，上限 `STATE_MANAGED_CHAT_LIMIT` 个群，含按群翻译会话）、Disk I/O 宿主，以及
    **主线程侧的 Worker 代理与镜像**（`main/aiChat.ts`、`main/antiRaid/`）。
- **`workers/aiChat/`**
  - **owner**：AI 闲聊 Worker。
  - **内容**：滚动记忆、回复准入、回复机器人图片时的识图回填登记、媒体输入支持度状态与首次探测单飞槽纯状态容器（`mediaInputSupport.ts`，与 `states/` 解耦，领域读写辅助位于 `packages/workers/aiChat/ai/mediaInputSupport.ts`）、心情、贴纸目录与集合、主线程转交的在途语音合成与摘要组稿、语音合成每日计数，以及三家供应商的客户端单例。
- **`workers/antiRaid/`**
  - **owner**：Anti-Raid Worker。
  - **内容**：验证/锁定状态机、刷屏窗口、广告检测队列、广告包黑名单条数只读镜像（`adPackBlacklistCounts`）、Google/OpenAI/Anthropic 客户端。
- **`workers/diskIO/`**
  - **owner**：Disk I/O Worker。
  - **内容**：各领域文件的写入缓冲、索引与脏标记，以及到点定时 flush 的合并集合（`timedFlush.ts`）。
- **`perThread/`**
  - **owner**：每条线程各一份。
  - **内容**：Telegram 能力实现 holder（主线程真实适配器、业务 Worker 双工代理）、
    Worker 双工 waiter、部署配置单例、自发消息登记、update 取消上下文存储、AI 缓存用量上报出口；同一份代码在每条线程独立实例化。

`main/antiRaid/` 与 `workers/antiRaid/` 为互不共享的两套状态：权威状态机在 Worker 内，主线程仅持有供崩溃重放的纯数据镜像。`bun run check:conventions` 按真实模块图核对归属（详见 [04 运行时权威约束](04-invariants.md#线程与状态归属)），违例时打印完整引入链。

多条线程复用的领域模块必须将纯函数与线程独占缓存拆分：例如 [`packages/aiChat/stickerDescribe.ts`](../../packages/aiChat/stickerDescribe.ts) 供主线程消息流水线与 AI Worker 共同调用，而 [`packages/workers/aiChat/ai/stickers/sets.ts`](../../packages/workers/aiChat/ai/stickers/sets.ts) 的贴纸集合缓存由 AI Worker 独占；AI Worker 与 Anti-Raid Worker 共用的供应商解析辅助收敛在 `packages/aiProviders/`。

## 兼容入口（barrel）约定

大文件拆分成子模块后，原文件可以降级为无状态的薄兼容导出入口（如 `packages/workers/diskIO/storageDatabase.ts` 对 `packages/workers/diskIO/storageDatabase/`）。规则：

- 兼容入口只服务旧 import 的渐进迁移；**新代码一律直接从领域子文件导入**。
- 兼容入口不得重新持有状态、解析配置或引入 import 副作用。
- 包内 `index.ts` 仅在调用方确实需要单一 package surface 时作为稳定公开入口：
  - `packages/aiChat/index.ts`、`packages/antiRaid/index.ts` 与 `packages/infra/telegram/index.ts` 均只做显式薄导出、不持有状态，且禁止使用无边界的 `export *`。
  - `packages/infra/telegram/index.ts` 仅重导出现有业务模块经它使用的客户端、常规动作与命令回执符号；新代码直接从 `client`、`actions/*`、`commandMessages` 等叶子模块导入。
  - `aiChat` 与 `antiRaid` 内部实现仍直接导入各自的 owner 叶子模块。

## 测试的镜像结构

`test/` 与 `packages/` 路径原则上一一对应；同一拆分领域可以共享领域级测试，例如 `packages/workers/diskIO/verificationCodec.ts`、`verificationRecovery.ts`、`verificationWrites.ts` 统一由 `test/workers/diskIO/verificationFiles.test.ts` 覆盖。其余新模块的测试文件跟随目录结构创建，跨领域共用的替身、夹具与 harness 放 `test/helpers/`，与领域无关的通用小工具放 `test/helpers/common.ts`，全局隔离机制见 [05 开发流程](05-dev-workflow.md#测试隔离机制)。

---

<div align="center">

[← 上一页：02 架构总览](02-architecture.md) · [📚 开发者文档首页](content-table.md) · [⬆️ 回到顶部](#03-目录导览与代码放置) · [下一页：04 权威约束 →](04-invariants.md)

</div>
