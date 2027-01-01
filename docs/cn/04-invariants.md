# 04 运行时权威约束

<p align="center">
  <b>简体中文</b> · <a href="../en/04-invariants.md">English</a> · <a href="../ja/04-invariants.md">日本語</a>
</p>

<p align="center">
  <a href="content-table.md">📚 开发者文档首页</a> · <a href="03-directory-map.md">← 上一页：03 目录导览</a> · <a href="05-dev-workflow.md">下一页：05 开发流程 →</a>
</p>

---

本页记录跨模块、跨生命周期的**权威约束**。源码注释应解释局部不变量并引用这里（例如 `@see ../../docs/cn/04-invariants.md`；按源码深度调整 `../`），不在多个模块重复维护整套启动或持久化叙述。改动涉及下列任何一条时，先改这里，再改代码。

导览版的架构讲解见 [02 架构总览](02-architecture.md)；触碰这些约束的修改步骤见 [06 常见修改配方](06-modification-guide.md)。

> [!TIP]
> 本页是供实现与审查时查阅的约束全集，不必从头顺序通读。先从下方导航进入领域；长条目按段落阅读，段首的粗体文字通常是该段必须守住的结论。

## 快速导航

| 范围 | 主题 |
| --- | --- |
| [启动与 import 边界](#启动与-import-边界) | [启动顺序与资源获取](#启动顺序与资源获取) · [可选凭据与严格配置预检](#可选凭据与严格配置预检) · [数据根与后台任务](#数据根与后台任务) · [出站请求与消息安全](#出站请求与消息安全) |
| [Worker 与状态所有权](#worker-与状态所有权) | [线程与状态归属](#线程与状态归属) · [状态机契约](#状态机契约) · [AI 闲聊运行时](#ai-闲聊运行时) · [AI 提示词与转录](#ai-提示词与转录) · [入群验证与终态处置](#入群验证与终态处置) · [刷屏禁言与自身权限缓存](#刷屏禁言与自身权限缓存) · [身份解析与运行时清理](#身份解析与运行时清理) |
| [持久化](#持久化) | [落盘与快照契约](#落盘与快照契约) · [群状态与 `chat_states`](#群状态与-chat_states) · [群问答与 `chat_qa`](#群问答与-chat_qa) · [黑名单与广告检测](#黑名单与广告检测) · [运势与 AI 记忆恢复](#运势与-ai-记忆恢复) · [确认边界与停机](#确认边界与停机) · [文件权限与 schema](#文件权限与-schema) · [锁定镜像与终态标志](#锁定镜像与终态标志) |
| [兼容入口](#兼容入口) | 顶层 barrel 与运势回执格式 |

## 启动与 import 边界

### 启动顺序与资源获取

- **默认时区为进程启动时的只读快照**：
  - `config/static/bot.json` 中的可选字段 `time_zone` 使用标准 IANA 时区名称，缺省值为 `DEFAULT_BOT_TIME_ZONE`。
  - 去除首尾空白后，系统会严格校验 Intl、Temporal 及 Bun 原生 cron 是否均支持此时区，并取 Temporal 规范化后的大小写名称（如 `asia/tokyo` 规范化为 `Asia/Tokyo`；`Japan` 等别名原样保留）。若时区为空字符串、类型非法或操作系统不支持，将在建立任何外部连接前报错退出。
  - 主线程持有该时区的权威快照，在启动时分别通过 `init`、`agentConfig` 和 `load` 消息分发给 AI、Anti-Raid 与 Disk I/O Worker；Worker 崩溃重建时重放同一份快照。
  - 每个线程的 `cache/perThread/time.ts` 独立维护此时区、格式化器与当前处于的 UTC 偏移区间：在相邻两次夏令时/冬令时转换之间，UTC 偏移恒定不变；日序号、日期字符串、本地时间串和小时计算在此区间内仅进行整数运算与对比，未命中区间时才由 Temporal 重新计算。
  - 机器人的运势抽签、日志记录、广告频次累计、入群日志、AI 时间感知及每日维护共用此时区。东京天气查询工具仅在基准时区为 `TOKYO_TIME_ZONE` 时启用，其他时区下不注册该工具。

- **数据根永久绑定时区**：
  - 首次初始化数据库时，`initializeStorageDatabase` 会将当前配置的时区写入 `storage_metadata` 表中的 `time-zone` 记录（如 `{"timeZone":"Asia/Tokyo"}`）。
  - Disk I/O Worker 在启动时、以及安装脚本在注册服务前，均会核对数据库记录的时区与 `bot.json` 的 `time_zone` 是否一致；若不一致则直接拒绝启动并提示 `storage_metadata.time-zone`。已有数据根不支持直接更换时区。

- **模块 Import 禁止产生副作用**：
  - 源码模块在被 `import` 时，禁止启动 Worker、注册计时器、发起网络请求或向磁盘写入数据。

- **数据根目录预检与排他单实例锁**：
  - 主进程在启动时，会递归创建并预检运行时数据根目录的写权限、文件 fsync、同目录 hard link、原子 rename 与目录 fsync 能力；全部通过后才尝试竞争获取 `bot.lock` 单实例文件锁。
  - **路径与权限约束**：数据根目录以及 `memory/`、`logs/`、`database/` 必须是真实的物理目录，若检测到符号链接将报错退出。显式配置 `COPY_NINJIA_DATA_ROOT` 时，数据根、`memory/` 与 `logs/` 的权限不得放开 group/other 写权限；`database/` 则允许协作组具备写入权限以支持 SQLite 旁路文件。
  - **冷启动清理与恢复**：获取 `bot.lock` 单实例锁后，`cleanupOrphanedTempFiles` 会先清理上一次异常中断残留的运行时原子临时文件（`state.json`、`totp.json`、`bot.lock`）、已确认不活跃的锁辅助文件，以及 `config/static/` 与 `config/dynamic/` 下属主 PID 已死亡或等于本进程 PID（清扫先于本进程任何配置写入，同 PID 只可能是 PID 复用前的残留）的白名单原子写临时文件，然后再校验配置目录布局；若在数据根根目录下发现未迁移的旧版 `state.json` 或 `state.json.bak`，则直接拒绝启动。在建立网络连接或启动 Worker 之前，必须先严格加载恢复 `memory/mini-app-totp/totp.json`（存在时）与 `memory/global/state.json`。
  - **单实例锁边界**：同一数据根在同一时刻只允许一个运行中的进程实例；锁状态基于 `/proc/<pid>/stat` 与内核 boot ID 进行活跃性校验。

- **生命周期的严格推进顺序**（`packages/app/lifecycle.ts`）：
  1. 先获取单实例锁（`bot.lock`），初始化主线程内运行态，调用 `cleanupOrphanedTempFiles` 清理孤儿临时文件并经 `assertDeploymentConfigLayout` 核对配置目录布局，加载 `memory/global/state.json`，经 `validateExistingDeploymentInputs` 对所有已存在的部署配置文件执行严格校验，再完成随机图库预检与接管（`prepareRandomImageDirectory`）并启动 Disk I/O Worker（`initDiskIO`）。
  2. 加载并恢复 SQLite 状态（`chatStates`、`chatQa`、`adPackBlacklistCounts`、`wedMembers` 与身份条数），初始化 Telegram 客户端并执行超管互斥断言（`assertSuperAdminNotBlocked`、`assertSuperAdminNotDeleteMessageTarget`），恢复复读目标、翻译目标、运势与待验证记录。
  3. 挂载中间件与注册命令菜单（配置 `mini_app` 时同步为超级管理员私聊挂载 `MenuButtonWebApp` 入口按钮）并完成 `bot.init()` 握手。
  4. 启动并填充 AI Worker 与 Anti-Raid Worker 的运行时数据，拉起定时任务调度器、配置热重载监听、可选的 Mini App HTTP 服务（`startMiniAppServer()`）、黑名单补扫调度并执行首轮受管群补扫（`sweepManagedBlocklistChats`）。
  5. 启动确认式 Runner 开始长轮询拉取并消费 updates，随后启用 `/wed` 成员复核与低优先级群标题刷新。
- **统一生命周期收口与启动中断**：
  - `packages/app/lifecycle/signals.ts` 的 `createLifecycleSignalController` 在首个 `await` 之前幂等安装（并在退出时移除）`SIGINT`、`SIGTERM`、`uncaughtException` 与 `unhandledRejection` 处理器；当致命错误复用已在途的优雅停机时，仍挂载 `ref` 紧急兜底定时（`EMERGENCY_REUSED_DISPOSE_DEADLINE_MS`）。
  - `ApplicationLifecycle.init()` 在每个异步初始化步骤后调用 `abortStartupIfRequested()` 检查停机请求；若在启动途中收到停止信号，立即按依赖反序释放已取得资源并置位 `startupAborted = true`，使 `wait()` 干净退出而不抛未初始化错误。
  - 初始化失败与正常退出均由 `ApplicationLifecycle` 统一收口，严格按照依赖反序清理与释放已成功取得的资源；单调停机总截止（`SHUTDOWN_TOTAL_BUDGET_MS`）经 `startShutdownDeadline()` 在首次收到信号或致命错误时一次性锚定（无信号直接收尾时于 `wait()` / `dispose()` 入口锚定）。

### 可选凭据与严格配置预检

- **启动时配置严格校验**：
  - 配置文件解析器本身不执行 I/O 操作。主线程在创建 Worker 与建立网络连接前，会通过 `validateExistingDeploymentInputs` 对所有已存在的部署配置文件进行完整语法与 schema 校验；未开启某功能不能作为配置文件内容非法的豁免理由。
  - 若可选配置文件真正不存在，系统不会阻止启动，而是由各功能的可用性判定机制将相应功能置为禁用。主线程持有各项配置的权威快照，`config/dynamic/` 下的文件在运行期修改后支持热重载，其余文件修改后必须重启生效。
  - `config/dynamic/agent.json` 中，广告检测读取 `agent.ad_detect`，AI 闲聊读取 `text`、`summary`、`media` 及可选工具；启动校验会覆盖文件中填写的所有能力项。

- **身份权限与广告包黑名单以 SQLite 数据库为唯一权威源**：
  - 白名单、黑名单、临时广告免检、待处置记录与广告贴纸/自定义表情包黑名单（`ad_pack_blacklists`）统一存储于 `database/storage.sqlite` 中；运行时不读写任何名单 JSON 文件，也不将广告包黑名单写回 `config/dynamic/ad_detect.json`。
  - Disk I/O Worker 在启动时会核验 SQLite 完整性、JSONB 存储类、迁移版本（`IDENTITY_DATABASE_SCHEMA_VERSION` = 14，`STORAGE_MIGRATION_LINEAGE` 共 13 条迁移至 `0012_ad_pack_blacklists`）、数据库时区标记、每行数据的编解码（含 `ad_pack_blacklists` 流式全表形态校验，不加载全表入内存、不设条数硬上限）以及黑白名单的互斥性，任何一项校验失败都会终止启动，防止系统以部分损坏的状态运行。

- **主线程通过有界 LRU 缓存进行同步鉴权**：
  - 主线程维护一张容量为 `IDENTITY_READ_CACHE_MAX_ENTRIES` 的 LRU 缓存（`packages/cache/main/identityStorage.ts` 的 `identityPolicyCache`）：每个身份一个条目，固定持有永久白名单、黑名单与临时广告免检三项，三项随条目一起淘汰。某一项为 `undefined` 表示尚未加载，为 `null` 表示明确不在名单中（负缓存）；三项都已加载才算该身份已缓存。
  - **按需批量预热**：
    - 每条消息在进入具体业务逻辑前，前置中间件会收集本条消息涉及的所有用户和频道身份，单次向 Disk I/O Worker 批量预取策略状态（单次最多 `IDENTITY_PREFETCH_CHUNK_MAX_ENTRIES` 个），同一身份的三项一次写入同一条目。后续的命令执行与权限判定直接同步读取主线程内存缓存，无需反复进行跨线程往返请求。
    - Disk I/O 侧的 `prepareStorageDatabaseReader`（`packages/database/interact/reader.ts`）为白名单、黑名单、临时免检、群状态单/多 ID 读取（单 id 直接绑定 `WHERE id = ?`，多 id 经 `json_each` 占位传入）、三表游标分页（`whitelistIdPageFirst`/`whitelistIdPageAfter`、`blocklistIdPageFirst`/`blocklistIdPageAfter`、`adPackBlacklistPageFirst`/`adPackBlacklistPageAfter`）及按群问答题目枚举（`chatQaQuestionsByChat`）统一使用连接级预编译语句，不在每次读取时重新拼装查询。
  - **冷读失败安全处理**：若跨线程预热读取失败，普通业务将安全降级（按未授权处理）；对于踢人、拉黑等破坏性批量操作，则直接取消执行，绝不把未知状态当成无保护状态。
  - **批量踢人例外（`/batch_kick`）**：批量踢人不依赖缓存是否常驻，而是在每个批次开始前直接冷读本批全部身份的永久策略并在局部持有。
  - **Mini App 名单页例外**：
    - **按块冷读与缓存隔离**：Mini App 的白名单、黑名单列表与搜索经 `readIdentityPolicyEntries` 按同一分块上限直接冷读当页或全部条目，游标页与条目内容均以本地未 ACK 最终值覆盖数据库结果，展示元数据与主线程 `senderIdentity` 发送者缓存双向对齐（优先采用发送者缓存中的最新资料，并在用户名未被其他身份接管时按需回填）。结果只在本次请求内局部持有，不读写 `identityPolicyCache` 策略 LRU，因此不会刷新或挤出 Bot 处理消息所需的热条目；冷读失败时请求直接返回错误。
    - **写路径与边界拦截一致**：增删名单与修改权限仍与 `/white`、`/block`、`/permission` 走同一预热与写入路径，并执行一致的目标互斥与边界拦截（拒绝超级管理员、机器人自身及任何已 `/init` 的受管群身份；白名单与黑名单严格互斥）；其中 Mini App `POST /api/identities/permission` 仅修改已有永久白名单成员，不在白名单中时返回 `WHITELIST_NOT_FOUND`，不自动建条目。
    - **重复添加确认与跨群扇出**：重复加入白名单时仍经 `confirmIdentityPolicyPersisted(..., retryUnacknowledged=true)` 确认落盘并返回 `{ ok: true, changed: false, duplicate: true }`；重复加入黑名单时仍经 `confirmBlocklistPersisted(..., retryUnacknowledged=true)` 确认落盘并按与 `/block enable` 相同口径重新派发全受管管理员群跨群封禁，返回 `{ ok: true, changed: false, duplicate: true, persisted, affectedChats, totalChats }`，前端重复提示的 Toast 同时展示重新封禁的群数与落盘确认状态。
    - **原生选择器错误透传、空名保留与写后时间戳**：原生选择器 `users_shared` / `chat_shared` 导入未新增条目时优先透传首个边界拒绝码；`picker/sharedMessage.ts` 保留空的 `first_name` / `title` 为 `""` 而不合成占位名，避免覆盖主线程 `senderIdentity` 中已有的真实名称（`cacheIdentityMetadataInBot`），并使 `resolveIdentityMetadataForMiniApp`（`view/identities/metadata.ts`）在无本地真实名称时回退至 `probeTelegramChatInfoSilent`（`getChat`）。`prepareMiniAppPicker`（`picker/prepare.ts`）在 `await saveMiniAppPreparedKeyboardButton` 结算之后才写入 `createdAt = Date.now()` 并清理过期选择器。

- **临时广告免检的跨群累计机制**：
  - 仅当广告检测功能可用且当前群已显式开启广告检测时，普通用户或频道马甲的正常发言才会参与免检累计；机器人自身、自动转发、匿名管理员与永久白名单成员均不参与累计。
  - 在配置时区的自然日内，发言次数严格超过 `TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD` 时，记录本日达标（同一天只记一次）；首个达标日立即授予临时广告免检权限。
  - 连续 `TEMPORARY_AD_BYPASS_REQUIRED_DAYS` 个自然日均达标后，系统会自动将其升级写入永久白名单（仍仅持有广告免检权限）。
  - 累计严格按配置时区的自然日计算，不使用滚动时间窗口：若某一天未达标，次日零点维护时将删除该条临时累计记录；若用户被检测出广告违规或被管理员手动拉黑，其临时累计记录将被立即清除。

- **写入采用容量准入、写透（write-through）与精确版本号确认（revision ACK）**：
  - 身份策略变更时，主线程先核查未确认的条目数与载荷预算，随后更新本地 LRU 缓存、记录 revision 版本号并投递给 Disk I/O Worker。`BudgetedStorageDomain` 同时涵盖 `aiMemory`（`storagePendingBudgets.aiMemory`）：`packages/workers/diskIO/aiMemoryStorage.ts` 在推进水位（`markAiMemoryDirty` / `markAiMemoryDeleted`）或回传删除 ACK 之前，先执行只读版本号预检（`canAcceptAiMemoryDirty` / `canAcceptAiMemoryDelete`）并经 `queueAiContextWrite` 预占 `storagePendingBudgets.aiMemory`。
  - 只有收到 Disk I/O Worker 对该 revision 的成功确认回执（ACK）后，主线程才释放对应的待办预算。
  - Disk I/O Worker 在待写条目累积达到批次上限（身份策略与 outbox 为 `IDENTITY_WRITE_BATCH_MAX_ENTRIES`、群状态为 `STATE_MANAGED_CHAT_LIMIT`、群问答为 `CHAT_QA_WRITE_BATCH_MAX_ENTRIES`、广告包黑名单为 `AD_PACK_BLACKLIST_WRITE_BATCH_MAX_ENTRIES`）、或等待超过刷新间隔（`IDENTITY_WRITE_FLUSH_INTERVAL_MS`）时，通过单一数据库事务统一提交所有变更。
  - 事务成功后向主线程发送精确 ACK；若事务失败则保留待写数据并进行退避重试，连续重试失败达到上限时将通知主线程暂停接收新业务。

- **超级管理员权限直接来自身份本身**：
  - 超级管理员（`SUPER_ADMIN_USER_ID`）在代码层享有白名单的全部权限，该权限在读取时直接生效，不写入 SQLite 数据库中。
  - `/white` 与 `/permission` 命令禁止将当前群本身的 identity 作为操作目标；超级管理员可委托他人使用 `/white enable` 添加成员，但受委托人只能按默认权限添加，删除成员与权限调整仍必须由超级管理员执行。对尚不在永久白名单且未拉黑的目标执行 `/permission` 时，单项设 `true` 自动创建「仅该项 `true`、其余全 `false`」的永久白名单条目，`all` 自动创建全 `true` 条目，单项设 `false` 则幂等返回且不建条目、不写库。

- **Telegram 机器人身份与 AI 配置的读取边界**：
  - 机器人的 `bot_token`、`super_admin_user_id` 与可选 `log_level`（缺省默认 `DEFAULT_LOG_LEVEL` 即 `"operation"`）严格来自于 `config/static/bot.json`；启动连接 Telegram 前必须校验通过，并将生效 `log_level` 同步至主线程及各 Worker 线程的阈值单例（`packages/cache/perThread/logger.ts`）。
  - **AI 能力独立配置与环境变量隔离**：
    - AI 密钥统一在 `config/dynamic/agent.json` 中配置，每项能力独立指定 `provider`、`api_key`、`base_url` 和 `model`，不存在跨能力的默认回退；`agent.ad_detect` 在 `provider: "google"` 与 `provider: "openai"` 时接受可选布尔值 `use_decision`（缺省 `false`，在 `anthropic` 及其他能力上禁止配置）。
    - 客户端构造时显式传入密钥、端点（省略 `base_url` 时取对应供应商的官方默认地址）与关闭隐式环境变量回退的选项：OpenAI 客户端（`packages/aiProviders/openai/sdkClient.ts`）固定传入 `adminAPIKey: null`、`organization: null`、`project: null`、`webhookSecret: null`、`baseURL`（缺省 `OPENAI_API_BASE_URL`）与 `logLevel`（`OPENAI_SDK_LOG_LEVEL`）；Anthropic 客户端（`packages/aiProviders/anthropic/sdkClient.ts`）固定传入 `webhookKey: null`、`openTelemetry: { traces: false, propagation: false }`、`baseURL`（缺省 `ANTHROPIC_API_BASE_URL`）与 `logLevel`（`ANTHROPIC_SDK_LOG_LEVEL`）；Gemini 客户端（`packages/aiProviders/gemini/sdkClient.ts`）固定传入 `httpOptions.apiVersion: GEMINI_API_VERSION`、`enterprise: false` 与 `httpOptions.baseUrl`（缺省 `GEMINI_API_BASE_URL`），隔离 `OPENAI_*`、`ANTHROPIC_*`、`GOOGLE_GENAI_API_VERSION` 与 Vertex/Enterprise 等环境变量；凭据、端点与 SDK 日志级别均不取自进程环境变量。
    - 构造参数无法关闭的 `SDK_REQUEST_HEADER_ENVS`（`ANTHROPIC_CUSTOM_HEADERS`、`OPENAI_CUSTOM_HEADERS`、`GOOGLE_GENAI_USER_PROJECT`、`GOOGLE_GENAI_DEBUG`：前两者会被 Anthropic/OpenAI SDK 并入每个请求头并可能覆盖 `Authorization`，后两者会被 `@google/genai` NextGen 客户端直接读取以注入 `x-goog-user-project` 或向 `console` 输出未脱敏调试日志）只要在进程环境中出现，`packages/consts/paths.ts` 加载时即直接拒绝启动。
  - **AI 配置文件仅由主线程读取**：主线程在启动及动态热重载时解析 `agent.json`，并将生效的只读快照推送给各 Worker。Worker 线程内部绝不直接读取配置文件，保证内存配置的一致性。
  - 核心能力（`text` 文本、`summary` 记忆压缩、`media` 媒体理解）必须全部配置齐备，AI 闲聊功能方可启用；缺少生图或语音能力仅摘除对应工具，缺少 `ad_detect` 则仅禁用广告自动检测。

- **媒体支持度动态探测机制**：
  - 不同的模型供应商或 API 端点对图片和音频的支持各不相同。系统不会仅凭供应商名称硬编码判断，而是通过每种模态的首次真实请求进行动态探测。
  - 探测结论分为三种：`supported`（支持）、`unsupported`（端点明确不支持此模态）、`misconfigured`（模型或地址配置错误，404/405）。
  - 若探测结果为不支持或配置错误，系统将停止下载该模态的新媒体，避免浪费网络流量与调用配额。当修改配置文件触发热重载时，探测状态会重置并重新探测。

- **配置目录结构检查**：
  - `packages/config/bot.ts` 在加载 `bot.json` 前先调用 `assertNoLegacyOrMisplacedBotConfig` 按名称检查 `config/` 顶层是否存在旧版 `telegram.json` 或错位 `bot.json`；安装脚本（`assertNoMisplacedConfigFiles`）、启动门禁（`assertDeploymentConfigLayout`，位于持锁与 `cleanupOrphanedTempFiles` 之后）与热重载（`readDynamicConfigLayoutRejections`）共用 `packages/config/layout.ts` 的三级目录白名单检查：
    - `config/` 下仅允许 `static/` 与 `dynamic/` 两个子目录（其中 `config/dynamic/` 必须为已存在目录）；
    - `config/static/` 下仅允许 `bot.json` 与 `g-auth.json`；
    - `config/dynamic/` 下仅允许 `assets.json`、`ad_detect.json`、`agent.json`、`mood.json`、`stickers.json` 与 `cron.json`。
  - 任一层配置目录路径被非目录或悬挂软链占用、文件错放、残留旧文件（如 `telegram.json`、`ad_samples.json`）、出现隐藏/临时/备份文件或未声明子目录时，直接拒绝且不读取文件内容；热重载期间 `readDynamicConfigLayoutRejections` 仅对本进程针对 `config/dynamic/` 白名单文件生成的在途原子临时文件（`parseAtomicTempFileName` 同 PID `.tmp`，UUID v1–v7）豁免，启动校验仍拒绝全部临时文件。新增部署文件必须在 `layout.ts` 对应层级的白名单中登记。

- **`config/dynamic/` 动态热重载机制**：
  - 主线程在业务 Worker 启动后，监听 `config/dynamic/` 目录变动（`config/static/` 下的文件修改后必须重启生效）。
  - 监听到变动后，系统通过防抖计时器（`CONFIG_RELOAD_DEBOUNCE_MS`）合并短时间内的频繁变动，随后串行执行配置重载。
  - **目录白名单与严格校验**：热重载先由 `packages/config/reload.ts` 调用 `packages/config/layout.ts` 的 `readDynamicConfigLayoutRejections` 核对 `config/dynamic/` 目录白名单，再采用与启动时相同的严格校验器；目录内存在任何非白名单条目，或新文件存在格式与语法错误时，该轮改动整批拒绝并保留当前有效快照、记录错误日志；若配置文件内容与当前快照一致，则跳过冗余更新。
  - **跨文件依赖核对**：若 `cron.json` 中的任务用到了语音合成或摘要生成，但 `agent.json` 中缺少相应能力，系统会阻止配置更新并报错，保证配置在任何时刻都完整有效。
  - **会话级快照隔离**：AI Worker 接管新的 `agent.json` 快照后丢弃旧的能力门面与 SDK 客户端，下一次取用按新快照重建。一轮 AI 回复在创建会话时固定 `text` 能力的模型与客户端，整轮工具往返（含 Anthropic `pause_turn` 续发）均沿用它们，热重载只影响之后新开始的回复。
  - **功能就绪状态重算与降级热重载同步**：每次配置更新生效后，`packages/app/configReload.ts` 会重新计算 AI 闲聊与广告检测的功能就绪状态（readiness）。若功能转为可用，将按需唤醒或恢复对应 Worker；若转为不可用，则停止新任务投递并关闭对应的开启命令，已持久化的群开关和对话记忆依然安全保留。在 AI Worker 运行期间，`syncAiChatConfig`（`packages/aiChat/workerBridge.ts`）会对被移除的配置域（`agent`、`mood`、`stickers`）显式传递 `null` 以保持运行中 Worker 与有效 `agent`（支撑 `synthesizeVoice` / `composeWebDigest`）同步，`applyAiChatConfigReload`（`packages/workers/aiChat/configReload.ts`）随即中止对应已撤销能力的在途任务（`voiceSynthesisRequests`、`webDigestRequests` 及主线程 `moodRequests`）并调用 `abortActiveAiChatReplies()`；`resumeAiChat()`（`packages/aiChat/hydration.ts`）在 `syncAiChatConfig` 返回 `false` 时 fail-closed 抛错，防止 `reconcileAiChatAvailability` 发布失步的 `ok` 就绪态。
  - **日志凭据脱敏**：所有凭据（Token、API Key 等）及敏感字段名（`LOGGER_SENSITIVE_FIELD_NAMES`，含 `x-goog-api-key`、`x-mini-app-session`、`x-mini-app-session-key`、`x-telegram-init-data`、`session_key`、`session_token`、`init_data`、`totp_code`、`private_key` 等，按统一清单匹配）在日志记录时均受脱敏系统保护，确保任何日志与错误报告中都不会泄露敏感密钥。
- **Mini App 会话临时密钥、AES-256-GCM 传输加密与在线配置保存边界**：
  - **每次启动内存 Ed25519、临时 X25519 登录协商、5 会话上限与 2 小时总寿命**：`startMiniAppServer` 每次启动在主线程生成一对私钥不可导出的 Web Crypto `Ed25519` 签名密钥对（`ensureMiniAppRuntimeSigningKeyPair`，停机时随 `clearMiniAppRuntimeSigningKeyPair` 清空），`handlers/page.ts` 物化前端打包 JS 时注入其 32 字节原始公钥 Base64（`MINI_APP_SERVER_SIGNING_PUBLIC_KEY_PLACEHOLDER`）并重算 `ETag`。未解锁请求访问 `GET /api/auth/precheck`（`handlers/authPrecheck.ts`）时，若为独立拒绝页 `reject.html` 的 `?probe=1` 探测（`MINI_APP_PRECHECK_PROBE_QUERY_PARAM`），仅校验 `initData` 与锁定期并刷新门禁 Cookie 而不生成/存储一次性 X25519 握手；非探测请求则调用 `issueMiniAppAuthHandshake` 签发由本次启动 Ed25519 私钥签名（域分离 prefix `MINI_APP_HANDSHAKE_SIGNATURE_DOMAIN`）的临时 `X25519` 公钥（`handshakeId` + `serverPublicKey` + `expiresAt`，容量 `MINI_APP_HANDSHAKE_MAX`，TTL `MINI_APP_HANDSHAKE_TTL_MS`），且每次 `await` 后均复核握手吊销代际 `miniAppHandshakeRevocationGeneration` 与 `miniAppRuntimeSigningKeyHolder.current` 同一性（异步窗口内被吊销/停机/轮换则丢弃不写回，由 `handlers/authPrecheck.ts` 复核锁定后返回 `403 PASSWORD_LOCKED` 并清除门禁 Cookie，或返回 `503 INVALID_HANDSHAKE`）；已解锁请求仅只读核验而不轮换令牌或签发密钥。客户端验签通过后（验签不匹配在存在 `sessionStorage` 时带 10 秒防环窗触发单次 `location.reload()`，`crypto.subtle` 缺失映射为不重载的 `WEBCRYPTO_UNSUPPORTED`）生成临时 `X25519` 密钥对并经 ECDH + HKDF-SHA256 派生方向隔离的 `c2sKey` / `s2cKey` 提交 `POST /api/auth/login`（`c2sKey` + `MINI_APP_LOGIN_REQUEST_AAD`，内层 `{ handshakeId, password }` 与 `{ handshakeId, totpCode }` 严格互斥）；`miniAppInFlightHandshakeIds` 拦截并发重放且 `handshakeId` 无论成败用完即焚；并发在途登录请求若在通过握手后遭遇已生效的爆破锁定期（`handlers/auth.ts`），直接短路跳过凭据校验、消费其 `handshakeId`，返回 `s2cKey` 加密的 `403 PASSWORD_LOCKED` 并清除门禁 Cookie（`Max-Age=0`），不递增 `failedAttempts`、不延长 `lockedUntil`、不重复清空会话也不重发锁定告警；`200`/`403` 响应均以 `s2cKey` + `MINI_APP_LOGIN_RESPONSE_AAD` 封装为 `MiniAppEncryptedEnvelope`（拒绝明文降级响应），序列化后立即清除 `pendingSessionKey`，单步 TOTP 校验通过且会话签发成功后才更新 `miniAppLastConsumedTotpStepHolder` 防同时间步重放。主线程最多保留 `MINI_APP_SESSION_MAX`（`5`）个未过期 45 分钟会话与 256-bit 临时密钥（`MINI_APP_SESSION_KEY_BITS`）；满额时新登录照常签发并淘汰签发或最近一次轮换距今最久的会话（同步吊销其下载票据）。每代密钥在 `[MINI_APP_SESSION_REFRESH_MIN_MS, MINI_APP_SESSION_REFRESH_MAX_MS]`（5 秒～5 分钟）均匀随机抽取下一次触发滑动续期与轮换的冷却时间点，同时当本代 `seenRequestIvs.size` 先达到 `MINI_APP_SESSION_ROTATE_AT_SEEN_IVS`（3,072）水位时也会提前触发滑动轮换并重置新纪元 IV 集合与随机冷却时间，均独立于上一轮旧凭据的最长 5 分钟并发宽限期（`MINI_APP_SESSION_PREVIOUS_GRACE_MS`）；单次登录会话滑动续期绝对总寿命封顶为 `MINI_APP_SESSION_MAX_LIFETIME_MS`（2 小时，活跃会话期间 `initData.auth_date` 放行上限 `2 小时 + 45 分钟`）；`sessionKey` 仅在 `POST /api/auth/login` 与加密响应路由滑动续期（`X-Mini-App-Session-Key`，`additionalData = UTF8(newToken)`）下发，服务端轮换提交时同步启动共享封装句柄 `sealedSessionKeyPromise`（仅解析为密文，不写入 `pendingSessionKey`），封装落定后记入 `sealedSessionKey` 并保留至新令牌确认或宽限期到期（期间携带 `previousToken` 的加密响应路由请求等待同一 `sealedSessionKeyPromise` 或直接取回已落定的 `sealedSessionKey`，原样重新附带同一新令牌与密文，不再轮换），前端在 IndexedDB 保存同代 `{ token, cryptoKey }` 配对（水合以其为准）、在 `sessionStorage` 保存令牌元数据（`credentials.ts` 与 `reject.html` 读取到含旧版明文 `sessionKey` 的对象时一律拒绝并立即清除），绝不在 HTTP 请求或 `globalThis` 中暴露明文密钥。
  - **业务 JSON 信封、二进制加密上传、URL `?e=` 查询加密与两阶段原子提交**：受会话保护的业务 JSON 路由均以 Web Crypto `AES-GCM`（`MINI_APP_AES_GCM_IV_BYTES` 随机 IV、`MINI_APP_AES_GCM_TAG_BITS` 标签）封装请求与响应体（`MiniAppEncryptedEnvelope`，方向 AAD 经 `buildMiniAppEnvelopeAad` 绑定 `"${method} ${routePath}:req"` / `":res"`），`POST /api/gallery/upload` 强制使用 `[12B IV || 密文+16B 标签]` 原始二进制加密帧；非 `GET`/`HEAD` 加密路由一律拒绝 `0` 字节空请求体（无载荷写请求发送加密 `"{}"`）。全部 `encryptRequest: true` 路由通过 `?e=<ivBase64>.<cipherBase64>`（`MINI_APP_ENCRYPTED_QUERY_PARAM`，密文上限 `MINI_APP_MAX_ENCRYPTED_QUERY_LENGTH`）传递加密查询参数，严格仅允许单一 `e` 参数且 AEAD `additionalData` 绑定 `"${method} ${routePath}"`（拒绝裸 `?`、明文或多余查询参数、空串或 `?` 开头的解密结果及重放 IV——含单次请求在 `?e=` 与加密请求体间复用同一 IV，在解密前即返回 `400` 且不记录 IV、不清除 `previousToken`、不轮换；同一密钥纪元 `seenRequestIvs` 硬上限 `MINI_APP_SESSION_MAX_SEEN_REQUEST_IVS` = 4,096，达到 `MINI_APP_SESSION_ROTATE_AT_SEEN_IVS` = 3,072 水位时由加密响应路由主动轮换密钥并重置 IV 集合与轮换冷却，超硬上限吊销会话并回 `401`）。`runMiniAppAuthorized` 采用「只读 `authorizeMiniAppRequest` -> 异步解密与初筛（`unwrapEncryptedMiniAppRequest` 直接复用原 `ctx.request` 而不克隆 `Request`，将明文载荷经 `MiniAppRouteContext` 的 `decryptedBodyText`/`decryptedBodyBytes` 传给下游处理器） -> `commitMiniAppSessionAccess` 原子复核活跃状态、提交同纪元 IV 防重放并推进轮换」两阶段提交，彻底消除异步解密窗口内的 TOCTOU 竞态（并发同 IV 重放返 `400`，窗口期内被吊销会话返 `401 SESSION_EXPIRED`，令牌在窗口期内被并发轮换并确认时按会话谱系 `lineageId` 定位存活会话、在查找时的密钥纪元 IV 集合上提交且不轮换，失败解密 `400` 绝不抹除 `previousToken` 或触发轮换）。客户端在加密响应路由上先解密校验响应体再同步轮换响应头，并经 `packages/mini-app-frontend/api/authError.ts` 为传输层异常绑定私有发包会话令牌上下文，统一归类重认证（`MINI_APP_SESSION_REAUTH_ERROR_CODES`、解密/解封失败与裸 `401` -> 按发包令牌一致性清会话并跳转 `AuthGatePage`）与一层门禁拒绝（`MINI_APP_ACCESS_DENIED_ERROR_CODES` 中非会话依赖项无条件清会话、依赖会话延展窗口的 `MINI_APP_EXPIRED_AUTH_DATE_CODE` 按发包令牌一致性防误清，均转 `checking` 重预检进入 `AccessDeniedPage`，且不因过时请求序号守卫吞掉当前会话重定向、不被滞后 `401` 退回 `password`、也不因已被新世代取代的旧令牌滞后响应误清或锁定新会话；登录成功即作废登录在途期间因一层拒绝发起的重预检，该重预检携带的登录前会话状态不得覆盖新会话）。
  - **二进制下载双轨与免加密边界**：在受会话保护的 `/api/*` 路由中，`encryptResponse: false`（响应体不加密且不触发会话密钥轮换）严格仅限 `GET|HEAD /api/gallery/file`（`MINI_APP_GALLERY_FILE_AUTH_POLICY`：请求头鉴权 + `?e=`，下发 7 天 `MINI_APP_GALLERY_FILE_CACHE_CONTROL` 即 `private, no-cache, max-age=604800, must-revalidate`、`CDN-Cache-Control: no-store`、`Vary: MINI_APP_GALLERY_FILE_VARY_HEADER_VALUE` 与 `ETag` `304`）和 `GET|HEAD /api/gallery/download`（`MINI_APP_GALLERY_DOWNLOAD_AUTH_POLICY`：浏览器降级路径走请求头鉴权 + `?e=`；Telegram 原生 `WebApp.downloadFile` 路径先经加密 `POST /api/gallery/download-ticket` 换取 60 秒单次一次性 64-hex `?ticket=` 票据，`HEAD` 不消费、`GET` 消费即焚、上限 `MINI_APP_DOWNLOAD_TICKET_MAX` = 64，按登录内不变的会话谱系 `sessionLineageId` 绑定，会话轮换期间自然保持有效，登出/锁定/过期/淘汰/IV 超限/验证器变更/删图按谱系即时吊销）。`/api/auth/precheck`、`/api/auth/logout`、单页/打包资源、`/healthz` 与公开静态 `/favicon.ico`（7 天 `MINI_APP_ASSET_CACHE_CONTROL`）全链免加密，`POST /api/auth/login` 使用临时 ECDH（`c2sKey`/`s2cKey`），`POST /api/gallery/upload`（`MINI_APP_GALLERY_UPLOAD_AUTH_POLICY`）请求与响应均加密交互。未命中原生路由表的非 `/api/` 路径（`packages/mini-app-api-server/server/register.ts`）按三类兜底分发：匹配 `MINI_APP_BUNDLE_ASSET_ROUTE_PATTERN` 的 `GET`/`HEAD` 前端打包静态资源路径进入页面门禁（`authorizeMiniAppBundleAssetRequest` 按固定顺序校验 `Sec-Fetch-Site`〔不匹配时清除门禁 Cookie〕→ `Sec-Fetch-Mode`/`Sec-Fetch-Dest`〔`hasDisallowedSubresourceFetchMetadata`〕→ `verifyAllowedOriginAndRefererHeaders`〔不匹配时清除门禁 Cookie〕→ 门禁凭据；未认证返回 `401`，跨站、非法来源或直接导航返回 `403`）；命中 `MINI_APP_PROTECTED_ASSET_EXT_PATTERN` 的受保护图片/矢量图后缀路径（所有 HTTP 方法）经 `MINI_APP_PROTECTED_ASSET_AUTH_POLICY` 核验（未认证返回 `401`，已认证返回 `404 {"error":"Resource not found"}`）；其余未知非 `/api/` 路径直接返回无指纹 `404 {"error":"Not found"}`。
  - **会话加密直存、内容黑名单管理与配置保存前置校验**：`POST /api/configs/save`（`MINI_APP_CONFIG_SAVE_AUTH_POLICY`，外层请求体上限 `MINI_APP_MAX_CONFIG_BODY_BYTES`）直接在当前会话 256-bit 临时密钥加密信封下提交 `{ scope, fileName, content }`；`saveMiniAppConfigFile` 通过 `runSerialChain`（`packages/libs/serialChain.ts`，主线程共享句柄 `deploymentConfigWriteChainHolder`，定义于 `packages/cache/main/configWrite.ts`）将校验与原子落盘串行化，消除并发保存 `agent.json` 与 `cron.json` 等配置文件时的跨文件校验与写覆盖竞态。写入前依次执行白名单映射（`MINI_APP_DYNAMIC_CONFIG_FILES` / `MINI_APP_STATIC_CONFIG_FILES`）、严格领域解析器（`g-auth.json` 与启动阶段共用 `parseGoogleServiceAccountKey`）、`database/storage.sqlite` 已存在时的 `bot.json` `time_zone` 不可变核验、`agent.json` ↔ `cron.json` 双向跨文件能力核对（优先读取磁盘对端文件）及非符号链接校验（`inspectOptionalFile`）。内容黑名单标签页（`adBlacklists`）的 `GET|POST /api/ad-blacklists` 与 `GET /api/ad-blacklists/preview`（均使用 `MINI_APP_API_AUTH_POLICY`）走同一会话加密边界：`GET /api/ad-blacklists` 经 `listAdPackBlacklistPage` 按 SQLite 游标冷读（叠加未 ACK 写入、不污染主线程 768 LRU 热查询缓存）；`POST /api/ad-blacklists` 复用 `packages/infra/adPackBlacklistStorage.ts` 与 `/ad_detect sticker|emoji` 共享的包名校验、自用贴纸包保护、768 LRU 写透与 Anti-Raid 计数同步路径（不设条数硬上限）；`GET /api/ad-blacklists/preview`（`packages/mini-app-api-server/view/adBlacklistsPreview.ts`）通过主线程 `telegramApi.getStickerSet`（经容量 `MINI_APP_AD_BLACKLIST_PREVIEW_CACHE_MAX` = 16、TTL `MINI_APP_AD_BLACKLIST_PREVIEW_CACHE_TTL_MS` = 30 秒且防时钟回拨的 `miniAppAdBlacklistPreviewSetCache` 复用元数据，停机清空）获取包元数据并按 `MINI_APP_AD_BLACKLIST_PREVIEW_PAGE_SIZE`（16）分页切片，`metaOnly=1` 时仅返回元数据与 `hasImage` 标志，`metaOnly=0` 时经 `runBoundedSettledBatch`（并发上限 `MINI_APP_AD_BLACKLIST_PREVIEW_DOWNLOAD_CONCURRENCY` = 4、单枚上限 `MINI_APP_AD_BLACKLIST_PREVIEW_ITEM_MAX_BYTES` = 512 KiB、总超时 `MINI_APP_AD_BLACKLIST_PREVIEW_BATCH_TIMEOUT_MS` = 15 秒）调用 `downloadTelegramFileBytes` 与魔数嗅探内联返回 `data:image/...;base64,...`（客户端 `request.signal` 取消固定 fail-closed 返回 `503`；批量总超时但已有部分缩略图成功时单枚降级为 `null` 返回 `200`，零缩略图成功时返回 `503`）。

### 数据根与后台任务

- **数据根路径派生**：
  - 机器人的所有运行时数据（`bot.lock` 单实例锁、`logs/` 运行日志、`database/` 数据库以及 `memory/` 对话记忆与状态）均派生自统一的运行时数据根目录（通过环境变量 `COPY_NINJIA_DATA_ROOT` 配置，默认为项目根目录）。
  - 在测试环境中，测试沙盒会在模块导入前自动注入独立的临时数据根，确保真实的测试文件读写绝不会污染或覆盖生产数据。
- **低优先级群标题维护**：
  - 在系统启动就绪、命令菜单与长轮询 Runner 完全运转后，主线程会启动低优先级的群组标题异步更新任务。
  - 通过 `runBoundedSettledBatch`（并发上限 `CHAT_TITLE_REFRESH_CONCURRENCY`）逐个调用 `getChat` 获取最新群名，各群独立处理，支持在收到停机信号时平滑中止。
  - **不可达分类（`classifyChatAbsence`）**：`getChat` 的失败由 `infra/telegram/errors.ts` 归类：
    - `gone`：400 且描述为 `chat not found`、`group chat was upgraded to a supergroup chat`，或响应携带 `parameters.migrate_to_chat_id`；
    - `departed`：403 且描述为 `bot was kicked from the (super)group chat` 或 `bot is not a member of the (super)group chat`；
    - 其余错误仅记录日志。
  - **多次确认与收尾**：判为不可达的群按 `CHAT_ABSENCE_CONFIRM_INTERVAL_MS` 间隔重查，累计 `CHAT_ABSENCE_CONFIRM_ATTEMPTS` 次（含首次）均得到同一类结论时，才经 `completeChatDeparture` 收尾并记录一条 warn；若中途查到群、得到不同结论或错误、或该群已不在群状态表中，则立即放弃本次收尾。
  - **停机中断边界**：两次重查之间的等待挂在 `chatTitleRefreshRuntime.absenceConfirmation` 上，停机 quiesce 与 abort 均会立刻打断等待并结算标题刷新任务；已在途的 `getChat` 请求不受影响，照常在维护预算内结算。

### 出站请求与消息安全

- **主线程独占 Telegram 网络连接**：
  - 真实的 grammY Bot 实例、底层 HTTP 请求与文件 CDN 下载能力仅归主线程独占。
  - AI Worker 与 Anti-Raid Worker 内部不包含 Bot Token 和网络客户端，需要调用 Telegram 接口时，必须通过进程内双工通道向主线程申请白名单允许的受限动作，由主线程出站总闸统一代理执行（其中 Anti-Raid Worker 的 `downloadFile` 权限严格限定 `purpose === "vision"`）。
  - **发送类回传投影与主线程专属接口**：
    - Worker 的发送类请求（`sendMessage`、`sendSticker`、`sendPhoto`、`sendVoice`）仅收回消息 id 与回复关系（`TelegramSentMessage`），图片另带按 `pickPhotoSize` 选中的那一档 `photo`；主线程先用完整响应登记自发消息，再投影后回传，其余请求的结果原样回传。
    - 目标专属临时消息（`sendEphemeralMessage`）与 `copyMessage`、`editMessageText`、`deleteEphemeralMessage`、`unbanChatSenderChat` 一样仅在主线程提供。

- **统一的出站请求闸门与 429 智能退避**：
  - 所有发往 Telegram 的请求统一由出站网关管理，并根据请求类型（普通群消息、查询、删除、禁言、踢人等）划分独立的调度车道。
  - **基于令牌桶的限流控制**：对于发送消息类请求，系统根据 Telegram 官方建议的频率上限主动控速（包含单群频次、多群聚合频次与全局突发限制）。
  - **429 智能退避与故障隔离**：
    - 若某个群的消息发送触发了 Telegram 429 限流，出站调度器仅将**该群**的消息队列暂停指定的 `retry_after` 时长，其他群的消息发送完全不受影响。
    - 非消息类请求（如删除、查询、禁言等）按类别各自维护独立的退避窗口，某一类请求受限不会阻塞其他类别的执行。
    - `download` 车道仅承载 `getFile` 与 Telegram 文件服务下载；默认头像直链、`telegram.me` 公开主页及其头像图走独立的 `externalFetch` 车道，确保外部主机的 429 不会拖住 Telegram 文件下载（两类均经主线程出站总闸管理）。
    - 某个类别（含 `sendLane.ts` 单群消息发送车道与其余非消息类别）开始一段新的退避等待时记录一条 warn（含类别与毫秒数），等待期间的后续 429 不重复记录。
  - **超时与取消分开报错**：
    - 任务因调用方的超时预算耗尽而结算时，出站总闸、发送调度器与 Worker 双工请求统一抛出 `TimeoutError`；停机撤销与调用方主动取消则抛出 `AbortError`。
    - 文件下载（`infra/telegram/fileDownload.ts`）将 `getFile` 与实际下载两段各自的超时分别报告为 `metadataTimeout` 与 `downloadTimeout`，调用方取消或其自身预算耗尽则照常上抛。

- **防止机器人消息自发自收与死循环回环**：
  - 机器人自身发出的消息在出站代理边界会自动打上标识并登记；`packages/infra/selfSentTracker.ts` 与 `packages/cache/perThread/selfSentTracker.ts` 以单个共享 `unref()` 清扫计时器驱动基于单调时钟（`performance.now()`）的侵入式双向链表（`selfSentExpiryQueue`），带重置 `generation` 护栏，对重复 `(chatId, messageId)` 登记执行 O(1) 原位尾移续期。
  - 对于容易收到频道自动转发的群组，在处理可能引发自动回复的消息前，系统会等待在途的自发请求结算，彻底避免因处理自身历史消息而引发死循环复读或误触发。

- **富文本格式安全（防解析失败与注入）**：
  - 出站消息的富文本格式严格遵循二选一原则：
    1. **显式 Entities**：由调用方自行计算 UTF-16 偏移量并传递实体数组。
    2. **MarkdownV2 模式**：所有拼入消息正文的动态内容（包括群友昵称、大模型生成的文字、配置内容等）必须全部经过 [`libs/telegramMarkdown.ts`](../../packages/libs/telegramMarkdown.ts) 转义，严禁直接拼接未转义的原始字符串；若 Telegram 仍拒绝解析，则作为普通错误记录日志，坚决不降级为纯文本重发。
  - 纯文本消息则按纯文本原样发送，禁止任何可能被 Telegram 误解析为格式实体的字符注入。

- **命令守卫（防止恶意诱导执行命令）**：
  - 在复读、AI 闲聊、生图图注以及定时摘要等所有由机器人向群内发出的文本出口，均必须经过命令守卫检查（`containsRenderableCommand`）。
  - 特别地，复读模式在反转文字后，检查的是**实际最终发出的文本**而非变换前的原文；若检测到文本内容构成了可被群友点击触发的 Telegram 命令，系统将整条丢弃，防止被恶意利用作为命令跳板。

- **禁言时长与截止时间的严格校验**：
  - 使用 `/mute` 临时禁言时，时长必须严格留出安全余量，避免因时间临界点被 Telegram 误判为永久禁言；若请求在出站队列中排队等待过久导致实际截止时间已过，系统会自动放弃执行该次禁言，避免产生脏状态。

- **群内非功能性提示的自动删除**：
  - 机器人在群内发送的非功能性提示（如命令参数错误、权限拒绝、用法说明与操作成功回执等），在发送成功后统一按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 延迟自动从群内删除。
  - **长期保留的例外项**：用户明确授权的权限看板（`/permission help`、`/permission query`）、问答看板（`/qa query`）、问答直答命中的答案、成功的中文动作命令结果（如 `/咬`、`/揪住`）、`/h_image` 随机图片（固定带剧透遮罩）、`cron.json` 定时任务发出的消息，以及会话性输出（复读、翻译、AI 回复、洗澡回复）。
  - **状态机拥有的交互消息**：入群验证按钮卡片、`/qa set` 录入表单、`/wed` 结果图片及按钮、gag 公告与发言入口提示不由固定定时器删除，仅由按钮点击、状态机流转或群 teardown 路径主动清理（`/wed` 被会话滑窗滑出的结果留在群里，不再删除）。

- **论坛话题群（Topics）的消息落点规则与后台任务作用域隔离**：
  - **交互触发的消息**：用户命令或群友交互所触发的所有回复（无论是长期保留的消息还是按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自删的回执），均自动发送到触发消息所在的具体话题线程（`message_thread_id`）。
  - **主动广播的消息**：机器人主动发出的系统性公告（如防刷屏禁言播报、广告封禁提醒、防冲群私密模式公告等）以及 `cron.json` 定时任务，在开启了话题的群组中统一发送到通用（General）话题。
  - **后台循环、定时器与异步队列脱离 update 上下文**：后台调度与定时任务（`packages/copy/avatarQueue.ts`、`packages/infra/telegram/actions/messageLifecycle.ts`、`packages/commands/gag/refresh.ts`、`packages/translate/message.ts`）统一经 `packages/infra/updateContext.ts` 的 `runOutsideUpdateScope` 彻底退出触发 update 的 `AsyncLocalStorage` 上下文，避免继承该 update 的 `AbortSignal` 或触发话题；需要独立停机取消边界或沿用捕获话题的异步任务（`commands/wed/runtime.ts`、`commands/deferredCommands.ts`、`commands/deleteMessage/queue.ts`）则在出队或运行边界显式进入 `runWithUpdateAbortSignal`。

- **开关命令状态反馈的一致性**：
  - 执行 `/init`、`/ai_chat`、`/ad_detect`、`/antiraid` 等开关命令时，系统在写入前均会核对当前实际状态；若重复执行已处于的状态，回执必须明确说明「当前已是该状态」，不得谎报状态发生变更。
  - 执行 `/init disable` 或在 Mini App 中关闭群组 `init` 开关时，统一经 `packages/infra/botAdmin.ts` 的 `disableManagedChat` 先持久化关闭标志，再清理该群在各模块中的运行时数据与记忆，最后写回裁剪后的群状态。

<p align="right"><a href="#快速导航">↑ 返回快速导航</a></p>

## Worker 与状态所有权

### 线程与状态归属

- **各线程明确划分状态职责，严禁跨线程内存共享**：
  - **主线程**：持有 Telegram runner、各 Worker 监督句柄、`packages/infra/chatStateStorage.ts` 维护的按群 `chat_states` 热读快照、`packages/cache/main/adPackBlacklist.ts` 与 `packages/infra/adPackBlacklistStorage.ts` 维护的广告包黑名单 768 条共享 LRU 热查询缓存、条数统计与未 ACK 写入跟踪，以及 `cache/main/storage.ts` 中的 `memory/global/state.json` 权威内存镜像。
    - `infra/storage/stateStore.ts` 是 `memory/global/state.json`（`copy` 与 `ttsUsage`）的业务门面，负责在恢复时填充内存镜像、构建领域快照并提供访问器；按群状态持久化独立由 `infra/chatStateStorage.ts` 经 Disk I/O Worker 读写 SQLite `chat_states`。
    - `infra/storage/statePersistence.ts` 的 `StateStore` 经 `libs/stateFileCodec.ts` 的 `decodeGlobalStateFile` 严格解码，负责 latest-only 原子落盘、有限失败重试与退出时的 flush。
    - 失败重试已排期时，等待落盘的写入与非停机 flush 都由重试 timer 按退避写出最新值，不提前投递、不额外消耗重试次数；停机 flush 取消退避，预算为正时立即做最后一次写出；零预算时不新投递写入，仍有未落盘或在途写入即判 `timedOut`，二者都没有时判 `flushed`。
    - 有限重试耗尽属于致命持久化故障（fatal durability failure），系统必须立刻停止 runner，绝不能继续确认 Telegram update。
  - **AI Worker**：独占群聊滚动记忆、回复准入判断、多模态媒体描述流水线、全局心情以及贴纸包目录生成的运行时状态。
  - **Anti-Raid Worker**：独占入群验证与防冲群私密模式（Lockdown）的状态机及其关联计时器。主线程仅保存用于崩溃恢复的镜像。
  - **Disk I/O Worker**：独占日志、AI 记忆、贴纸目录、运势以及待验证数据的磁盘 I/O，并在单一专用线程内串行读写这些共享目录。
    - 仅主线程允许直接原子落盘三类路径：`memory/global/`（经 `stateStore.ts` 门面调用 `statePersistence.ts` 的 `StateStore`）、`memory/mini-app-totp/totp.json`（`mini-app-api-server/auth/totpStorage.ts`）以及白名单部署配置 `config/{dynamic,static}/*.json`（仅限 Mini App 在线配置编辑 `mini-app-api-server/view/configs/storage.ts`，经 `deploymentConfigWriteChainHolder` 串行落盘；广告检测与自动拉黑绝不改写 `config/dynamic/ad_detect.json`）。业务 Worker 严禁直接读写共享存储目录。
  - **长期容器管理**：长生命周期的 Map、Set、队列和 timer 必须在 `packages/cache/` 模块与业务生命周期模块中，明确定义其容量上限、清理时机以及 Worker 重建后的恢复语义。

- **缓存文件的线程归属由目录名决定，并通过门禁静态核验**：
  - `packages/cache/` 的一级子目录代表该缓存的权威所有者（Owner）：
    - `main/`：主线程独占。
    - `workers/aiChat/`、`workers/antiRaid/`、`workers/diskIO/`：对应 Worker 线程独占。
    - `perThread/`：每条线程各自持有一份独立状态（如 Telegram 能力持有者、Worker 双工 waiter、部署配置单例、自发消息登记、update 取消上下文存储）。
  - 每个缓存文件首行必须使用 `/** owner: <main|perThread|workers/<线程>>。` 标注，内容需与所在目录严格一致。
  - 线程间仅通过消息通信。`bun run check:conventions` 从各线程入口（`index.ts` 及各 `*Worker.ts`）计算运行时 import 闭包，发现跨线程非法 import 会直接中断并输出完整引入链。
  - **豁免登记**：跨线程引入只能登记在 `CACHE_OWNER_EXEMPTIONS`，当前为空。`infra/logger.ts` 不静态依赖 `infra/diskIO.ts`：主线程达到或高于当前 `log_level` 阈值的日志经 `cache/perThread/logger.ts` 的 `logRelaySink`（由 `initDiskIO` 装上 `relayLogMessage`）转投落盘线程，Worker 线程达到或高于当前 `log_level` 阈值的日志按批转发回主线程再转投。

- **Worker 模块如果需要主线程数据，必须由主线程预先求值后作为最终字段传入**：
  - 例如，AI 识别超级管理员身份所需的信息，由主线程在发送 `init` 消息时直接注入，AI Worker 禁止 import `config/bot.ts`。
  - Worker 执行涉及 Telegram API 的操作时，只向主线程发送包含最小白名单参数的消息由其代理，绝不向 Worker 镜像 Bot token、Telegram 客户端或出站队列。
  - 高频群聊消息处理中严禁为此增加双工 request/reply，只有天然需要远端调用结果的场景才走双工等待。

- **进程间通信（IPC）故障处理与日志转发**：
  - 业务 Worker 与 Disk I/O 宿主将同步 `postMessage` 拒绝统一收敛为显式失败：请求型投递立即清理关联的 waiter/timer，关键业务投递则触发致命故障（fatal）。
  - **已接纳日志（`>= log_level`）采用「两跳确认（Two-hop ACK）」机制**：
    1. 第一跳：业务 Worker → 主线程（在途上限 `LOGGER_FORWARD_BATCH_MAX_MESSAGES` 条）。
    2. 第二跳：主线程 → Disk I/O Worker（在途上限 `DISK_DIAGNOSTIC_BATCH_MAX_MESSAGES` 条）。
    - **主线程日志缓冲策略**：`info`、`operation`、`warn` 级别日志进入主线程 `diagnosticQueue` 后按批缓冲，在达到 `DISK_DIAGNOSTIC_BATCH_MAX_MESSAGES` 条或 `FLUSH_INTERVAL_MS`（30 秒）定时到期时统一提交落盘；`error` 日志、队列溢出汇总日志、非日志诊断（`adSample` / `aiCacheUsage`）以及显式 `flushDiskIO()` / `flushDiskIODomain("log")` 则立即触发排空落盘。
    - 生产方保留批次直至收到下游 ACK；若 Worker 重建（代际替换），尚未确认的在途批次在恢复后立即重发（允许在故障边界内少量重复），未到期或未满批的普通日志缓冲则继续按既有窗口等待。主线程仅在日志文件真正 flush 落盘成功后才回复 ACK；若写盘失败，主线程按日志文件重开窗口进行指数退避，新日志不得绕过该退避窗口。
  - **流控与熔断**：
    - 业务 Worker 每线程的排队与在途总上限为 `LOGGER_FORWARD_MAX_PENDING_MESSAGES` 条或 `LOGGER_FORWARD_MAX_SERIALIZED_BYTES` 字节。
    - 主线程到 Disk I/O 的上限为 `DISK_DIAGNOSTIC_MAX_PENDING_MESSAGES` 条或 `DISK_DIAGNOSTIC_MAX_SERIALIZED_BYTES` 字节。
    - 超出上限的日志不会驻留内存，系统仅累计丢弃的条数与字节数，待容量恢复后补发统计摘要；已接纳的日志在转发或入队前已同步输出到当前线程对应 `console` 方法（`stdout` / `stderr`）。
    - 已经进入传输通道的批次不会因同步拒收或实例重建被抛弃。若系统遭遇强杀（SIGKILL），尚未落盘的日志可能丢失；Disk I/O 在完成初始化前仅输出至 journal。

- **并发批处理原则**：
  - 严禁对并发批处理直接使用 `Promise.all`。
  - 互不依赖的固定任务必须使用 `Promise.allSettled`，等待全部操作完成后逐项汇总失败。
  - 动态输入列表必须通过 `runBoundedSettledBatch` 限制并发 worker 数量，每个元素只执行一次，返回结果需保留原始 `item/index`。
  - 当底层（如 Telegram 出站总闸）已经内置重试机制时，调用方不得在外层对带副作用的请求盲目重试。
  - 等待已登记在途任务排空（Drain）时，可以直接对任务快照执行 `allSettled`，但前提是各任务本身已有明确的错误捕获归宿，不得将 settlement 用作吞掉未处理异常的出口。

- **Disk I/O 运行时恢复握手**：
  - **恢复握手顺序**：底层数据 `load` 成功后，各领域必须仅使用本代际的 scoped transport 按预定顺序重放状态，并等待全部异步逻辑完成；随后按 FIFO 顺序排空恢复窗口内的有界业务缓冲，最后才将实例标记为可写（`writable`）。
  - **`storageFlushHold` 镜像重放屏障**（`packages/workers/diskIO/storageDatabase/flushHold.ts`、`flush.ts`、`shutdown.ts`）：
    - 在镜像重放开始前与结束后，分别发送一对 `storageFlushHold` 开合标记。标记开启期间，`flushStorageDatabase` 一律返回 `false` 并阻塞**全部**提交——包括满批、定时、紧急、显式 flush 以及 `closeStorageDatabaseForShutdown`（返回 `{ committed: false, ... }`）；AI 记忆上下文删除与 purge 后首次快照仅排队暂留，群状态（`assertPendingChatStateInvariants`）、群问答（`assertPendingChatQaCapacity`）以及插入侧与删除侧双向黑名单 ↔ `pending_blocked_removals` 引用完整性（`assertPendingBlocklistRemovalReferences`）均延后至标记关闭时统一复核。
    - 标记关闭（`setStorageFlushHold(false, reply)`）时先统一复核上述全部约束：复核失败的领域丢弃区间内待提交写入、归还对应预算并回报 `recoveryReplayFailed`（主线程据此触发 fatal 停机）；其中黑名单与待踢 outbox 引用复核失败时，`discardPendingBlocklistAndRemovalWrites()` 清空 `pendingBlocklistWrites` 与 `pendingRemovalWrites`、重置双方预算、经 `rebuildRemovalRowTargetsFromDatabase()` 从 SQLite 重建 `removalRowTargets`，若被回滚的黑名单墓碑导致未提交 `pendingWhitelistWrites` / `pendingTemporaryAdBypassWrites` 写入与磁盘黑名单重新冲突则一并回滚并记入 `rejectedStorageDomains`（连同 `blocklist` 与 `blocklistRemovalOutbox`）。其余通过复核的领域与等待中的紧急 AI 记忆写入在标记关闭后一次性按阈值/紧急语义提交共享事务。
  - **代际错误与落盘确认契约**：
    - 任何 listener 返回 `false`、抛出异常、reject、超时或遇到 scoped post 拒绝，都必须立即终止当前代际并触发 fatal；旧代际 listener 的迟到回调严禁写入或激活新实例。
    - 需要落盘确认的调用方必须将 `false` 视为失败，严禁确认对应的 Telegram update。
  - **`recoveryReplay` 恢复队列屏障**：排空恢复 FIFO 前后另发一对 `recoveryReplay` 开合标记（`RecoveryReplayRequest`）。正常在线运行时，共享 SQLite 写入若被拒收，Worker 记录领域拒收标记，调用方随后通过领域屏障获取失败回执并拒绝确认 update（触发 Telegram 重投）；而恢复 FIFO 内部的消息没有后续屏障查询，因此该区间内的写入拒收会额外回传 `recoveryReplayFailed`，主线程据此统一触发 fatal 停机，让 Telegram 从上一个已落盘确认点重投。

- **主线程到 Disk I/O 的业务传输有界约束**：
  - 待发送与在途的业务载荷，共同受限于 `DEFAULT_MAX_PENDING_BUSINESS_MESSAGES` 条和 `DISK_BUSINESS_MAX_RETAINED_BYTES` 的估算字节预算；控制消息另享 `DISK_OPERATION_CONTROL_RESERVE` 个独立预留槽位。
  - 每批最多传输 `DISK_BUSINESS_BATCH_MAX_MESSAGES` 条，且同一时刻只允许一批处于在途状态。
  - **Worker 本地队列入队来源有界**：串行操作队列上限为 `DISK_WORKER_MAX_QUEUED_OPERATIONS` 项，仅接纳以下固定来源（其余模块严禁直接入队）：
    - 主线程业务批与诊断批各至多一批在途；
    - `load` 与每日维护 cron 各占一项；
    - Worker 内部各领域定时 flush 到期后经 `workers/diskIO/timedFlush.ts` 合并为单项调度（未执行前重复到期不重复排队）。
  - **传输窗口与落盘确认分离**：批消费 ACK 仅代表传输通道窗口释放，只有领域持久化 ACK 才代表数据真正安全落盘（durable）。在 `DISK_BUSINESS_ACK_TIMEOUT_MS` 内未收到批 ACK 或遭遇容量拒绝，将触发系统 fatal，但保留最终退出 flush 通道。
  - **Worker 重建与精确去重**：Worker 重建时保留主线程业务 FIFO，已有的读取 waiter 以失败结算；在新代际完成镜像重放并排空 FIFO 之后，才重新公开 `writable`。恢复期间通过 revision 水位以及贴纸/成员操作的对象标记，仅过滤已被镜像覆盖的旧写入，绝不丢弃后续到达的新增更新。

- **Worker 产生的非功能性群提示由主线程统一收发与清理**：
  - AI 触发限流/话题错误、解除锁定通知、入群验证欢迎语/终态播报、刷屏禁言通知等消息，在成功发送后均按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 倒计时删除。
  - 通过 `sendTemporaryMessageFromMain` 发起的 `notice` 请求，统一使用标准群提示清理期限，可选携带 `replyToMessageId` 透传回复锚点。
  - 主线程在发送成功的 `onSent` 回调中就地登记定时删除任务，先于向 Worker 返回消息 ID；后续的回执丢失、请求取消或 Worker 崩溃重建，均不会丢失这笔清理责任。
  - 发送失败不会建立删除任务。欢迎语的发送与传输错误由统一的 Telegram 动作边界归一化，后续验证副作用照常按序执行。删除 timer 必须调用 `unref()`，删除失败输出统一的 Telegram 错误日志。
  - 入群验证按钮与 `/qa set` 表单由各自的状态机显式删除；inline 运势由 Telegram inline API 原生生成，不挂载延迟删除。

- **其他 Bot 的群消息在主线程入口限流**：
  - `app/registerHandlers.ts` 在记录 update ID 之后、确认回执和派发业务之前，统一调用 `shouldPassBotMessage`（`infra/botMessageGate.ts`）。
  - 仅拦截识别为真实机器人的发言（`message.from.is_bot === true` 且不包含 `sender_chat` 频道马甲）。频道身份、非 message 更新以及本 Bot 自己的消息均放行且不记录。
  - 本群 `/delete_message` 目标的发言先于计数判定：直接放行，不计数、不续期，交给前置链的删除 ingress。
  - 其余 Bot 的发言按 ID 进行全局跨群计数：前 `BOT_MESSAGE_ACTIVITY_LIMIT` 条正常放行，之后的消息静默丢弃。
  - 该 Bot 每发送一条消息（含已超额的消息），其记录的独立超时计时器都会续期至该发言之后的 `BOT_MESSAGE_ACTIVITY_TTL_MS`。
  - 主线程 Map 最多容纳 `BOT_MESSAGE_ACTIVITY_MAX_ENTRIES` 个 Bot 记录。满载时直接拒绝记录新 ID 且不分配 timer；已存在的 ID 继续按频次阈值判定，不淘汰旧记录。
  - 每个记录至多持有一个 `unref()` 计时器。进程重启后计数重置，Worker 重建不影响该流控。

- **Update 分发链路与外闸设计**：
  - **命令外闸聚合**：所有斜杠命令必须收敛在单个 `:entities:bot_command` 外闸背后的子 Composer 中，严禁逐条直接挂载在 `bot` 根实例上。外闸使用 grammY 的 `matchFilter(":entities:bot_command")`，不带 `bot_command` 实体的消息能在一瞬间跳过整组命令匹配。
  - **前置链单点登记**：
    - 整条更新链只经 `app/registerHandlers.ts` 的唯一一个 `bot.use` 登记；完成 `update_id` 记账与 Bot 发言限流后，进入 `app/updatePreamble.ts` 的固定续接链：运势回执 → 初始化网关（未初始化群仅摘除已保存的退群成员）与私聊命令门禁 → 群升级迁移（`migrate_to_chat_id` 收尾）→ `/wed` 成员观察 → 身份预热 → Mini App 原生选择器回执（`users_shared` / `chat_shared`）与私聊 `/send` 中转 → Anti-Raid、`/delete_message` 目标、gag、`/qa set` 四条认领型 ingress → 命令外闸 → 中文动作命令外闸 → 消息兜底 → 非消息 update 路由。
    - 各段按固定顺序同步调用下一段，只有真正碰到 I/O 时才返回 Promise。本群状态（`getChatState`）在初始化网关处读一次，以 `chatState` 参数沿同步续接传给初始化网关、`/wed` 成员观察、Anti-Raid 与 `/delete_message` 目标 ingress 及消息流水线；每个 Promise 恢复点（身份预热、认领型 ingress、命令与中文动作 `Composer` 的 `next`、自发消息等待）均重新读取现值，绝不沿用等待前的对象（等待期间关闭 `/init` 或收尾本群可能已删除或替换缓存条目）。
    - 新增前置段必须插入这条续接链，严禁另开 `bot.use` 或 `bot.on`；斜杠命令、中文动作命令与非消息 update 由三个 grammY `Composer` 承接，未被认领时调用外层 `next` 恰好一次。`test/app/registerHandlers.test.ts` 断言 `bot.use` 只登记一次、`bot.on` 不被直接调用，`registered-middleware` 在热路径门禁中覆盖整条链。
  - **消息入口判据统一**：`message` 与 `channel_post` 的 ingress 与兜底处理不调用 `bot.on`，而是直接校验统一判据（`allowed_updates` 不含 `edited_*`，且 `ctx.msg` 等于 `message ?? channelPost`）。中文动作命令收敛在「原文首字符是 `/`」外闸下的子 Composer，该外闸是 `CJK_ACTION_COMMAND_PATTERN` 的严格超集。
  - **同步 vs 异步 Promise 契约**：
    - 每条群消息前置的各 ingress 及其自身的管理员权限判定，统一返回 `boolean | Promise<boolean>`。稳定状态下同步返回布尔值（不分配 Promise 内存）；仅在需要现查网络权限、实际删除消息或等待落盘 barrier 时才返回 Promise；`/delete_message` 目标 ingress 只入队、不等待删除，恒同步返回布尔值。
    - 消息类 ingress 的结果由 `app/updatePreamble.ts` 的续接函数就地判定：布尔值直接决定是否进入下一段，Promise 等待结果后再决定；按钮回调的认领由 `app/registerHandlers.ts` 的 `claimOrContinue` 接管。
    - `callback_query:data` 上的 `/wed` 与 `/qa query` 翻页使用同一返回类型：前缀未命中时同步返回 `false`。`dispatchCallbackQuery` 本身不是 `async`，两条都同步未命中时直接调用 `next()`；只有某一条返回 Promise 时才等待结果，再决定是否继续交给入群验证。
  - **必须严格遵守 Promise 返回语义**：等待持久化确认的入口（如入群/离群服务消息、验证按钮交互）必须返回 Promise，若误写为同步返回，会导致 Telegram update 在数据尚未安全落盘前就被提前确认；相反，恒为假值的同步逻辑严禁声明为 `async`。测试中对这两种情况均有断言覆盖。

- **`packages/workers/` 内自持的 Timer 必须调用 `unref()`**：
  - Worker 内部自行持有的 timer 句柄绝不能单独阻止 isolate 事件循环退出；有序停机由内部的 drain/flush 流程主动触发，之后由主线程终止 Worker 进程。
  - 共享工具库中的短生命周期等待 timer（例如 `libs/sleep.ts` 中携带 signal 的分支、`libs/drainWaiter.ts`）由调用方的 abort 或 `finally` 中的 `clearTimeout` 主动释放，因而无需 `unref()`。
  - `bun run check:conventions` 通过静态 AST 分析逐一核对 `packages/workers/` 中的 timer：对每次 `setTimeout`/`setInterval`（含 `globalThis.setTimeout`/`globalThis.setInterval` 及静态下标形式）的赋值变量，要求在同一函数体内、该调用之后且早于下一次覆写之前，必须出现 `<变量>.unref()`；直接 `return setTimeout(...)` 等未捕获句柄的写法同样会被检查拦截。主线程不适用此规则。

### 状态机契约

- **状态机与业务逻辑严格解耦**：
  - 状态机的 `State / Event / Effect / Transition / Decision` 类型由 `packages/types/states/` 集中管理。
  - `packages/states/` 仅包含没有任何 I/O 操作的纯状态转移函数；具体解释器和缓存直接依赖上述类型。
  - 直接与间接运行时依赖都只能落在 `consts`、`libs`、`types` 与 `states`：直接 import 逐条核对，经直接依赖再往外引入的模块按真实模块图追踪（`scripts/conventions/moduleBoundaries.ts`），无例外豁免。按日计算所需的本地日索引由调用方经 `libs/time.ts` 解析后作为标量注入状态机。
  - **三种实现形态**：
    - **离散状态机**：针对存在需要持久化离散状态的场景（如 `verification`、`lockdown`，需要将 PENDING / ACTIVE 等状态保存在 Map 中供后续事件查询），采用标准的 `transition(state, event) → {next, effects}` 形态。其中 `verification` 的所有状态变体均为只读 Copy-on-Write 值并携带单调递增的执行令牌 `tokenId`（同代字段更新保留原 `tokenId`，状态换代或退出回 `ABSENT` 时经分配器分配新 `tokenId` 或返回 `undefined` 使旧令牌失效）；终态阶段判定抽离为仅依赖类型的纯叶子模块 `packages/states/verificationPhase.ts`（`isTerminalVerificationPhase` / `isTerminalVerificationState`），供主线程镜像、Mini App 视图与 Anti-Raid Worker 共享而不引入状态机实现。
    - **纯函数规则集**：针对没有独立生命周期状态的场景（如 `replyAdmission`、`adDetect`，仅根据调用方传入的标量做准入判定，容器与计时器留在外部），采用纯函数判定集合的形态。
    - **单记录归约**：针对一条记录随调用结果或时间推进、容器与写回留在外部的场景（如 `mediaInputSupport` 的 `reduceMediaInputResult(current, event) → {next, effects}`、`temporaryAdBypass` 的 `advanceTemporaryAdBypassActivity(current, now, dayIndices) → next`（由调用方经 `libs/time.ts` 注入配置时区自然日序号）、`adReferenceWarning.ts` 的 `commitReferencedAdWarning` / `cancelsReferencedAdWarning` / `referencedAdWarningWindow` 与 `blocklistSweep.ts` 的黑名单补扫状态归约）；状态不变时原样返回入参对象，调用方按引用相等跳过整表替换或写回。

- **私密模式（Lockdown）群默认权限更新必须包含独立标识**：
  - 修改群默认权限时，每一次读改写都必须带上 `use_independent_chat_permissions: true`。
  - 进入锁定、到期恢复与主线程 `onGiveUp` 紧急恢复，均统一复用 `packages/workers/antiRaid/lockdownApi.ts` 与 `packages/infra/telegram/lockdownPermissions.ts`。
  - 这两处边界在执行时会重新获取 `getChat().permissions`，仅修改其中的 `can_invite_users`，其余权限和未知字段原样回传 Telegram。

- **锁定封锁公告生命周期与轮次严格绑定**：
  - 封锁公告的状态记录在当前轮次的 `LockdownState.announced` 与 `announcementMessageId` 中。
  - 进入 `APPLYING` 阶段占位后，公告发送任务先于权限预查询进入该群的串行队列。
  - 在实际发送前和应用回执时，系统会校验 `LockdownEntry` 对象是否属于当前轮次：已废弃轮次的未发送任务直接丢弃；若已发出，则沿同一串行队列清理该消息 ID，绝不占用新轮次的公告位。
  - `onSent` 在向外传播取消信号前登记远端消息 ID。当前轮次的公告 ID 会持久化存储，在权限成功恢复后定向删除；删除失败仅输出日志，不破坏权限恢复流程。

- **解锁解除公告判定**：
  - 仅当本轮封锁确实发送过锁定公告（`announced === true`）时，才在恢复权限后发送解除提示。
  - 锁定到期、管理员手动解除、提交结果不确定以及持久化失败，均统一进入恢复状态；权限恢复成功后，根据本轮的公告标志决定是否播发解锁公告。
  - 解锁公告按进入恢复的原因选文案：本轮到期用 `lockdownEnded`（带锁定分钟数）；到期前恢复（主动解除、提交结果不确定、持久化失败）用 `lockdownLifted`。原因只活在内存里，接管落盘的 `RESTORING` 时按到期前恢复处理；到期恢复进行中再被解除，仍按到期公告。
  - 公告状态记录沿 `APPLYING → ACTIVE → RESTORING` 阶段透传；`RESTORING` 期间若再次超过入群阈值，仍保持恢复意图，不开启新的一轮。
  - `announced` 与 `announcementMessageId` 随 `{phase, intentId, originalPermissions, announced, announcementMessageId?, expiresAt}` 持久化。ID 必须来自成功的发送回执，两者同时成立或同时不成立：未发送公告却持有 ID、已公告却没有 ID 的记录都视为非法。
  - Worker 重建后若需要接管并继续锁定，且尚未发送过公告，会触发补发；处于 `RESTORING` 阶段时不再补发公告。本轮恢复完成时向主线程发送 `reportUnlock`，由主线程清理持久化记录。

- **私密模式到期恢复与墙钟回拨防护机制**：
  - 锁定进入 `ACTIVE` 状态时，即固定 `LOCKDOWN_MS` 倒计时截止时间，期间新成员加入不重置该倒计时；主线程换算恢复快照时（`packages/antiRaid/lockdownMirror.ts`）将 `remainingMs` 夹紧在 `[0, LOCKDOWN_MS]`，`adoptLockdowns`（`packages/workers/antiRaid/lockdownRuntime.ts`）把 `lastLockdownIntentId` 推进至已接管条目的最大 `intentId`，防止墙钟回拨拉长锁定时间或造成意图编号碰撞。
  - 倒计时到期后，系统首先将恢复意图落盘，收到 durable ACK 后调用 Telegram API 恢复权限；等待持久化回执期间（`packages/states/lockdown/restore.ts`）抑制恢复重试定时器，并由 `packages/antiRaid/workerBridge/events.ts` 将 `getOrCreateChatState` 纳入异常边界，失败时回传 `lockdownPersistFailed`。
  - `RESTORING` 阶段收到新的入群阈值事件，仅预热管理员缓存，绝不倒退回 `ACTIVE`。
  - **恢复失败与指数退避**：若权限恢复失败，系统按 `RESTORE_RETRY_MS` 进行退避重试。连续因权限不足（如机器人被踢出群或被撤销管理员）失败超过 `RESTORE_PERMANENT_FAILURE_LOG_LIMIT` 次后，错误日志降级为 warn，重试间隔自 `RESTORE_RETRY_MS` 起成倍增加，封顶为 `RESTORE_PERMANENT_RETRY_MAX_MS`。记录始终保留，一旦确证机器人重新获得限制成员权限，立即恢复重试。
  - **群已不存在（`gone`）例外**：当 teardown 起因为 `gone` 时，主线程在 `deactivateChat` 中传入 `abandonLockdown: true`，Worker 派发状态机事件 `chatGone`——任何阶段都直接删除本地记录、撤掉 timer，仅向主线程发送 `reportUnlock`，不恢复权限、不删除公告；主线程收到 `unlock` 后清除 `lockdown`，仅剩该字段的群状态随之删除并释放受管名额。主线程不在本地直接删除私密模式记录，以免被 Worker 在途的状态上报重新写回。
  - 因 Worker 停机被撤销的恢复请求按普通失败处理，不累加连续被拒计数，也不记录错误日志。
  - 权限成功恢复后，清空本群入群滑动窗口；公告删除失败仅记录日志，后续的入群计数从下一轮重新累计。

- **持久化权限副本的数据清洗**：
  - 权限数据仅接受 schema 中声明的已知字段（由 `packages/libs/chatPermissions.ts` 的 `normalizeChatPermissions` 保证）。
  - 准备查询在入口处收敛 `ChatState.lockdown.originalPermissions`，解码器继续严格校验该副本。
  - 恢复权限时，仅从副本中读取原有的 `can_invite_users`。回写 Telegram 时，系统使用重新查询到的完整权限对象，仅覆盖邀请权限，绝不用持久化副本直接替换群的其他权限字段。

- **持久化失败时的安全补偿（Fail-safe）**：
  - 当锁定持久化失败（`persistFailed`）时，系统必须继续对可能已经生效的权限限制承担恢复责任。
  - 若处于 `APPLYING` 阶段且尚未派发提交，直接撤销占位；若已经派发，按可能在途中处理，自动转入 `RESTORING` 并沿 API 串行链执行补偿恢复。
  - 处于 `ACTIVE` 阶段遭遇持久化失败，同样生成恢复意图并立即尝试恢复权限，不等待新的落盘回执；处于等待回执的 `RESTORING` 直接执行恢复，在途的恢复任务不重复派发。
  - 主线程保留通过 schema 校验的恢复镜像供 Worker 重建接管，仅在 `unlock` 确认后清理。不合法的 Worker 记录在进入镜像前直接拒绝。
  - 失败转移后进入 `LOCKDOWN_RETRIGGER_COOLDOWN_MS` 冷却期，迟到或重复的失败回执必须匹配当前的 phase 和 intent。恢复失败继续由状态机计时器调度重试。

- **内存写入前必须执行持久化断言**：
  - Worker 事件中的 lockdown 记录在更新内存 `ChatState` 之前，必须先通过 `assertPersistableLockdown` 进行落盘可行性自检。
  - `ChatState` 遵循「先更新内存、再持久化落盘」的顺序，自检必须在修改内存前完成，绝不能推迟到 `encodeChatStateData` 阶段。

- **同一申请意图（Applying Intent）仅派发一次提交**：
  - 对同一份意图，`commitApply` 仅派发一次（由 `commitStarted` 标记保护）。
  - 派发不代表 Telegram 已经执行完毕：该任务可能仍在串行队列排队或等待权限查询。在实际执行前、权限查询返回后以及应用回执前，均需严格核验当前条目、阶段和 intent；已被取消的任务绝不能继续收紧群权限。
  - 重复的落盘确认不重复派发任务；接管已确认落盘的意图时，随派发同步置位。
  - `lockdownRuntime.ts` 负责解释状态与计时器，`lockdownApi.ts` 负责执行具体的串行 API 副作用。

### AI 闲聊运行时

- **东京天气刷新机制**：
  - 天气数据的定时刷新由 AI Worker 独占。
  - 仅在收到 `init` 初始化消息且配置的时区严格等于 `TOKYO_TIME_ZONE` 时才会启动（与 `get_tokyo_weather` 工具的挂载条件一致）。
  - 若配置为其他时区，系统不会发送天气 HTTP 请求，全局心情抽取也不会包含天气加权。
  - 停止运行时，必须清除定时 interval、取消在途的 HTTP 请求并撤销写回资格。Worker 重建后的缓存只接受新循环的结果。HTTP 请求严格遵守调用方取消信号、超时限制与响应体大小上限。

- **全局心情管理（`/mood query` 与 `/mood switch`）**：
  - 两个命令均通过主线程的 request/waiter 与 AI Worker 的回执进行握手：
    - `/mood query`：允许任意群成员查询当前全局心情，不触发重新抽取。
    - `/mood switch`：必须先校验操作者是否持有 `isCanSwitchMood` 权限，确认后触发重抽。
  - 主线程在投递请求前先登记 waiter，并在超时、Worker 崩溃、放弃重启或系统停机时统一结算。请求携带绝对截止时间戳，AI Worker 在处理前会主动丢弃已超时的积压请求。
  - 只有 request ID 和预期事件类型均严格匹配的 `moodQueried` / `moodSwitched` 回执才能确认操作成功；后续向群内发送 Telegram 消息失败不得反向改写为查询或重抽失败。
  - 心情状态在 AI Worker 内全局仅有一份、所有群共用，请求与回执均不带 `chat_id`。任意群切换心情对全局立即生效；`/clear_context`、`/ai_chat disable`、群 teardown 或群记忆容量淘汰均不影响全局心情。

- **AI 对话上下文清理与销毁（Teardown 与 Invalidate）**：
  - **Teardown 终态清理跨超时保留**：
    - 主线程通过 `pendingAiMemoryTeardowns` 跟踪需要彻底删除的群记忆，等待底层 durable 删除与匹配的 `chatInvalidated` 回执。Worker 重建、放弃或终止时可结算旧请求。
    - 等待超时仅释放主线程 waiter，迟到的回执继续执行收尾；若 Worker 的 `memoryDeleted` 再次触发删除，继续等待该删除墓碑（tombstone）确认。
    - 当群重新启用或有新快照接管时，撤销旧收尾流程。普通的 `/ai_chat disable` 不触发彻底清理。
    - 确认无新快照、首份落盘标志、墓碑与 waiter 后，释放主线程的受管群计数，并按 FIFO 发送 `forgetAiMemory`；全局 revision 下界标量确保新生命周期不会复用已释放的编号。对于非 teardown、非显式命令触发的记忆删除（如 LRU 淘汰、空快照水合、启动丢弃），`packages/aiChat/memoryMirror.ts` 通过 `pendingAiMemoryForgets` 在收到持久化确认 `aiMemoryDeletedPersisted` 后释放主线程与 Disk I/O 两侧版本号水位（`forgetAiMemoryRevisionCounter` → `forgetAiMemory`），而仍受管群独立由 `immediateFirstWriteAiMemoryChats` 维持首写直刷。
    - 未完成的 teardown 上限为 `STATE_MANAGED_CHAT_LIMIT`，超额触发持久化致命错误（fatal）。Disk I/O 重建时由主线程重放待删记录；进程重启不恢复纯内存状态。
  - **Invalidate 取消边界、Epoch 隔离与懒分配回收**：
    - `packages/workers/aiChat/replyGeneration.ts` 按需懒分配 `replyGenerations` 条目；每个群在首次接纳依赖代际的工作时，分配当前 isolate 内永不重复的唯一 `epoch`。`trackReplyGenerationTask` 在 `replyGenerationTasks` 归零时立即释放 `replyAbortControllers` 并调用 `pruneIdleReplyGeneration(chatId)` 回收空闲条目（辅以周期性 `pruneIdleReplyGenerations`）。
    - `abortActiveAiChatReplies` 与 `quiesceAiChatReplies` 均遍历并集 `activeReplyRuntimeChatIds()`（`replyGenerations ∪ pendingReplyTriggers ∪ pendingOverflowNotices`），确保仅存在排队触发或溢出提示而无 `replyGenerations` 条目的群同样得到清理。
    - 收到 Invalidate 请求时，Worker 同步删除当前 epoch、abort 旧代际任务并清空未启动任务，随后等待该 epoch 下已登记的回复轮次、限流提示、媒体描述与记忆压缩完全 settle，最后根据 request ID 回传 `chatInvalidated`。
    - **等待设有硬超时**：`AI_CHAT_INVALIDATE_DRAIN_TIMEOUT_MS`（严格小于主线程的 `AI_CHAT_INVALIDATE_TIMEOUT_MS`）。压缩与媒体描述请求均传递本代 `AbortSignal`；用于有界等待的 unref 计时器在任务全部 settle 时清理。超时后降级放行并输出错误日志，失效任务在完成后因 generation 自检不写回任何数据。
    - 主线程必须同时等待 `chatInvalidated` 回执与记忆持久化删除完成，才能宣布 `/ai_chat disable` 或 `/clear_context` 执行成功（两命令共用 `invalidateAiChat(chatId)` 清空记忆并将 `chat_states.ai_context` 置空，区别仅在于前者修改开关持久化字段）。

- **清除上下文权限**：
  - `/clear_context` 仅根据发起者的 `isCanClearContext` 权限执行清除。超级管理员恒为 true；白名单新成员默认为 false。授权与撤销由 `/permission` 命令管理。

- **模型供应商请求、超时与重试规范**：
  - 网络传输、429 与 5xx 重试完全由供应商官方 SDK 自行处理（Gemini 使用 `@google/genai` 的 `retryOptions`，OpenAI 与 Anthropic 使用各 SDK 的 `maxRetries`，对应预算常量分别为 `GEMINI_REQUEST_RETRY_ATTEMPTS`、`OPENAI_REQUEST_MAX_RETRIES`、`ANTHROPIC_REQUEST_MAX_RETRIES`）。
  - **单次尝试超时与整次调用截止时间（deadline）**：各 SDK 的内置超时仅约束单次尝试；底层封装（`workers/aiChat/gemini/client.ts`、`workers/aiChat/openai/client.ts`、`workers/aiChat/anthropic/client.ts`）使用 `signalWithTimeout` 合成一个覆盖整次调用（含全部重试与退避）的全局 deadline，到期立即短路重试，最长挂起时间由 `GEMINI_REQUEST_TIMEOUTS_MS` / `OPENAI_REQUEST_TIMEOUTS_MS` / `ANTHROPIC_REQUEST_TIMEOUTS_MS` 严格界定。
  - **失败分类与业务重采样边界**：
    - 调用方的 invalidate signal 与上述 deadline 合成生效。当请求明确以 `failureKind: "request"` 失败时，外层严禁再套一层整次重试；业务级重采样仅允许在 HTTP 成功但模型响应不可用或异常结束（`failureKind: "response"`）以及规范化文本为空时触发。
    - Anthropic 拒答归为 `failureKind: "refused"`（文本结果带 `refused: true` 与 `retryable: false`），不执行重采样。
    - OpenAI Responses 的 `status` 为 `completed` 时，message 中只要含 `refusal` 内容块即按拒答处理，以 `failureKind: "response"` 交回，收尾原因为 `refusal`。
  - **不可用响应的收尾详情记录**：
    - 响应不可用时，客户端日志（`Anthropic API returned an unusable response.`、`Gemini API returned an unusable response.`、`OpenAI API returned an unusable response.`）在结构化上下文对象中连同供应商收尾详情一并记录：Anthropic 记录 `model`、`stopReason`、`stopDetails` 与 `hasPartialText`；Gemini 记录 `reason`、`finishReason` 与 `finishDetails`（取 candidate 的 `finishMessage` 与 `safetyRatings`，无 candidate 时为 `promptFeedback`）；OpenAI 记录 `reason`、`incompleteReason` 与 `finishDetails`（取 `error` 与 `refusal` 文本）。
    - 详情由 `aiProviders/finishDetails.ts`（`finishDetailsJson`）序列化为 JSON 并截断到 `AI_FINISH_DETAILS_MAX_CHARS`（无详情时省略对应字段）；同一份详情串经 `AiReplyTurn.finishDetails` 交给回复层，触发 `AI reply received an unusable response.` 时写入结构化上下文的 `finishDetails` 字段。
  - `workers/aiChat/openai/image.ts` 同样使用 `OPENAI_IMAGE_REQUEST_TIMEOUT_MS` 统筹生图的单次尝试与整次调用。

- **模型调用配额与车道隔离（Lane Isolation）**：
  - AI 请求不占用 Telegram 出站总闸，而是根据 provider、`base_url` 与 API key 聚合到对应的模型配额 lane（模型名不拆分车道）。
  - 每条 lane 最多允许 `AI_PROVIDER_MAX_CONCURRENT` 个在途真实请求、`AI_PROVIDER_MAX_PENDING` 个未启动任务（其中后台任务最多占 `AI_PROVIDER_BACKGROUND_MAX_PENDING` 个等待位）。交互式请求连续派发 `AI_PROVIDER_INTERACTIVE_BURST` 项后，若后台有排队任务，必须至少让步一项。
  - SDK 内部重试始终占用原车道槽位。队列满载时请求立即显式失败，严禁无限制暂存整轮提示词或图片数据。
  - 当 Telegram 发送队列在途达到软高水位（`AI_TELEGRAM_MESSAGE_ACTIVE_HIGH_WATER`）或遭遇真实 429 退避时，系统仅暂停随机搭话，并将同群直接触发的并发度降为 1，绝不将 AI 队列与 Telegram 队列合并阻塞。

- **回复行动工具（Reply Toolset）与串行动作链**：
  - **同步准入与预算预占**：行动工具在被模型调用时，同步完成参数校验、冷却占位与额度消耗（`send_voice` 仅预留每日额度，TTS 合成成功才正式记账）。校验未通过直接返回错误。
  - 接纳后立即向模型返回 `{"success": true, "queued": true, "actions_used": ...}`。该回执不含 Telegram 真实消息 ID，模型往返无需等待拟人停顿、音频合成或实际网络发送。
  - **串行动作链（`actionChains.ts`）**：
    - 每轮回复拥有唯一一条串行动作链，所有接纳的动作严格按工具调用顺序排队执行。
    - 文本生成、拟人打字停顿、语音合成与 Telegram 出站排队均在动作链内依次运行。
    - 有序并行轮次需等待发送顺位放行，直接轮次（Direct Round）不设门闸。链上每步执行完成后自动切回 idle 状态。
    - 后台异步合成的语音不阻塞动作链，合成完成后追加到链尾补发。
    - 整轮发送按用户消息入站顺序交割，后一轮回复的内容绝不能插入前一轮的文本、纠错或图注之间。
  - **聊天状态指示器（Chat Action Heartbeat）**：
    - 「正在输入」、「选择贴纸」、「正在录音」等状态统一由 `workers/aiChat/ai/chatActionHeartbeat.ts` 管理。
    - 状态档位仅由动作链中正在执行的当前步骤切换，执行器在调用阶段不切换状态。
    - 直接轮次通过 `createDirectPacing` 提前点亮状态：若尚未接纳动作，在模型生成期间显示「正在输入」；若首个动作为 `send_message` 或 `abuse_mark`，直接沿用该输入状态发送，不额外插入拟人停顿。
    - 状态切换至 idle 代表本段状态结束，同群在此后 `CHAT_ACTION_REST_MS` 内进入静默期，期间不重复发送状态心跳。
    - 发生打字手滑（错字纠正）时，错字消息落地后先静默 `TYPO_QUICK_CORRECTION_MIN_MS`～`TYPO_QUICK_CORRECTION_MAX_MS`，随后显示 `TYPO_QUICK_CORRECTION_TYPING_MS` 的「正在输入」，再将纠正消息发出。
  - **贴纸包查看（`view_sticker_pack`）**：
    - 同步返回当前菜单的真实编号、简介与名称，并记录查看意图；每轮最多查看 `MAX_STICKER_PACK_VIEWS_PER_REPLY` 个不同贴纸包，同一包只允许查看一次，后续 `send_sticker` 必须引用已查看的菜单。
  - **不当纠缠冷却（`abuse_mark`）**：
    - `user_id` 必须是非零安全整数且严格等于当前轮触发用户（`triggerSenderId`），同时排除机器人自身与 `superAdmin`。
    - 校验通过后依次同步执行四步：
      1. 调用 `dropQueuedReplyTriggersForUser` 剔除该用户在所有群 `pendingReplyTriggers` 中的排队触发；
      2. 向主线程推送 `abuseMark` 事件：主线程 `aiChat/abuseMark.ts` 在 `abuseMarkedUsers`（`FifoMap`，容量 `ABUSE_MARK_MAX_USERS`）中为该用户挂载独立的单次 unref `setTimeout`（时长 `ABUSE_MARK_DURATION_MS`，不做轮扫），期间在 `auto/message` 的 AI 闲聊入口直接拦截该用户的消息；
      3. 将当前通知风格的 `ABUSE_MARK_NOTICE_TEXT` 排入串行动作链发送（作为会话性 AI 回复长期保留并记入滚动记忆）；
      4. 立即在 `runFunctionCalls` 中结束本轮模型会话，不再执行同响应后续工具调用，也不再向模型回喂工具输出。
  - **并发控制与交付队列**：
    - `activeReplyCounts` 统计未完成轮次：有序并行轮次单群最多 `REPLY_ROUND_MAX_CONCURRENT` 轮；直接轮次独立占用 1 个模型槽；Telegram 高压时同群收敛至 1 轮。
    - `pendingReplyTriggers` 单群最多保留 `REPLY_TRIGGER_QUEUE_MAX` 个未启动的直接触发任务。
    - `replyDelivery.ts` 维护群级别的 FIFO 交付窗口，受到跨代际存活预算限制：单群上限 `REPLY_DELIVERY_MAX_PER_CHAT`，Worker 全局上限 `REPLY_DELIVERY_MAX_TOTAL`。
    - 队列满时丢弃随机触发、排队直接触发，若队满则登记临时溢出提示；占位失败不消耗限流额度。
    - 真实发送与心跳收尾后才释放存活容量；只有 Telegram 确认发送成功的消息才写入自录记忆。

- **动作预算硬顶与文本去重**：
  - 模型提示词中的推荐上限为 `AI_MAX_ACTIONS_PER_REPLY`，执行侧的绝对硬顶为 `HARD_MAX_ACTIONS_PER_REPLY`。计入预算的工具为 `ACTION_TOOL_NAMES`（含 `abuse_mark`），触顶时的拒绝回执逐一列出这些工具名。
  - 贴纸、表情反应（Reaction）、生图与语音，每轮回复最多各接纳一次。
  - 仅在整轮未接纳任何动作时，模型最终生成的正文才会通过 `send_message` 兜底发送；所有有意呈现的文字必须通过显式工具调用产出。
  - **可见文字出口仅有两个**：独立消息走 `send_message`，为图片配的说明走 `generate_image` 的 `caption` 字段。
    - 图注生图在 Telegram 中是一条消息、占用一个动作预算。若图注超出 `TELEGRAM_CAPTION_MAX_CHARS`，降级为「无图注图片 + 独立文本」两条消息，预占两个动作预算；若剩余预算不足两格，则仅发送图片，图注回执标记为 `caption_delivery: "no_action_budget"`。
  - **同轮文本重复检测与静默跳过**：
    - `send_message` 正文与 `generate_image` 的 caption 统一经过 `modelAuthoredTextPolicyResult` 校验。
    - 文本在比较时合并多余空白并执行 Unicode NFC 归一化，与本轮已接纳的正文、caption 和纠正文本进行整串比对。
    - 命中重复时直接返回 `{"success": true, "skipped": "duplicate", "actions_used": 0}`，不触发输入状态、不扣除冷却、不发送消息，也不写入自录记忆。

- **生图参考图**：
  - 只有直接触发的轮次带参考图：触发消息本身的图片/贴纸，或文字回复的那张图片/贴纸是主参考图，排第一。
  - 主参考图属于相册（`media_group_id`）时，AI Worker 在组装回复轮工具上下文时从相册缓存（`cache/workers/aiChat/imageReferenceAlbums.ts`）按 `message_id` 顺序补上同一相册的其余图片，合计至多 `agent.image.max_reference_images` 张；缓存里没有这一组（含 Worker 重建后）时只用主参考图。
  - 相册缓存由 AI Worker 在记录每条相册图片时写入，每组只保留 `message_id` 最小的 `IMAGE_GENERATION_MAX_REFERENCE_IMAGES` 张，按 LRU 至多保留 `IMAGE_REFERENCE_ALBUM_CACHE_MAX` 组，不随群失效清理，不落盘、不跨线程。
  - 参考图在模型调用 `generate_image` 后按顺序并发下载，每张各占媒体执行器一个交互档任务；任一张失败、被取消或合计超过 `MEDIA_MAX_DOWNLOAD_BYTES` 时本次生图失败，未发起模型请求的群冷却占位随之释放。

- **工具声明恒定性与语言规范**：
  - 工具列表在每轮构造时严格由配置条件决定，与当前触发类型、本群问答或是否抽中手滑无关：
    - 基础工具恒定挂载：`send_message`、`add_reaction`、`group_qa_query`、`group_qa_answer`、`abuse_mark`。
    - `generate_image`：仅在配置了图片生成供应商时挂载。
    - `send_voice`：仅在配置了 `agent.tts` 且具备语音合成能力时挂载。
    - `view_sticker_pack`、`send_sticker`：仅在贴纸菜单非空时挂载。
    - `get_tokyo_weather`：仅在启动时区为 `TOKYO_TIME_ZONE` 时挂载。
    - `web_search`：配置了独立 `agent.web_search` 时挂载本地函数工具；未配置时不挂载该函数，由 text 模型调用服务端内建检索。
  - **台词语言一次性求值**：工具声明与系统提示词中的台词规则，统一根据 `agent.tts.bot_language` 从 `VOICE_LANGUAGE_PROMPTS` 取出唯一文案（缺省为 `TTS_DEFAULT_BOT_LANGUAGE`），保证回复内所有语音要求完全一致。
  - **本轮工具状态（Tool Status）**：运行时状态区块中的【本轮工具状态】包含客观事实快照（生图可用/冷却秒数、语音剩余次数、群问答登记条数、联网检索上限），各执行器在调用时再次校验真实可用性。

- **语音合成执行细节（`send_voice`）**：
  - **准入校验**：检查本轮有效性、未超 `MAX_VOICES_PER_REPLY`、TTS 支持及参数合法性，并在内存中预留一次每日额度（`reserveAiTtsUsage`）。超额直接返回 `SEND_VOICE_DAILY_LIMIT_TOOL_ERROR`。
  - **参数清洗**：`text` 必填，单行清洗后上限 `VOICE_TEXT_MAX_CHARS`；`tone` 可选，上限 `VOICE_TONE_MAX_CHARS`；`reply_to_trigger` 仅接受布尔值。
  - **投递与前后台切换**：
    - 轮到发送时，若音频尚未合成完毕且未满 `VOICE_FOREGROUND_WAIT_MS`，显示「正在录音」等待。
    - 超过等待窗口仍未完成，收回录音状态并将发送转入后台（`chains.defer`），动作链继续向下执行；后台合成完毕后追加到链尾发送。
    - 合成失败不发送语音，仅输出英文日志 `AI reply voice was not sent.`（附 `{ chatId, reason }`），不向模型暴露失败。
    - 发送成功后在自录记忆中追加 `（发送了一条语音：…）` 标记。
  - **额度统计**：
    - 预留额度仅存在于 AI Worker 内存（`pendingAiTtsReservations`），不持久化。
    - 仅在 TTS 供应商调用成功后才正式记入 `agentCount`（`settleAiTtsReservation`）；若合成前取消或失败，释放预留额度；合成成功后的编码或网络发送失败不退回额度。
    - 每日配额由 `agent.tts.daily_limit` 减去 `daily_reserve_quota` 算出，与运维入口独立。
  - **音频编码管线**：
    - **WAV 转码**：提取单声道 PCM，按 `VOICE_OPUS_ENCODE_CHUNK_SECONDS` 分块交由 `@audio/encode-opus` 编码为 OGG/Opus，块间主动让出事件循环；编码器按 PCM 原始采样率建立，由依赖跨块连续重采样至 `OPUS_GRANULE_RATE`，各块产出的页通过 `Bun.concatArrayBuffers` 拼成整段。每块编码前与最后一块让出后均核对调用方的取消信号，已中止时立即停止编码、释放编码器并返回 `aborted`，不计为编码失败。
    - **OGG/Opus 与 MP3 直通**：校验容器结构完整性（Ogg 页结构与 OpusHead，或 MPEG Layer III 帧序列）并计算时长，校验通过后原样封装。
    - 响应体读取上限为 `VOICE_SPEECH_MAX_BYTES`。

- **运维语音借用（`/send` 与 `cron.json`）**：
  - 主线程通过 `requestVoiceSynthesis` 异步委托 AI Worker 执行合成，通过 requestId 回执接收语音二进制 buffer。
  - 超时时限为 `VOICE_SYNTHESIS_REQUEST_TIMEOUT_MS`；超时或取消后发送 `cancelVoiceSynthesis` 中止 Worker 内部合成。
  - 运维口径的每日额度由 AI Worker 内的 tts 门面（`packages/workers/aiChat/providerFacades.ts` 的 `createSpeechFacade`）独立记入 `reserveCount`，上限为 `daily_reserve_quota`，与 AI 闲聊额度严格互不挤占。

- **Anthropic 模型响应处理**：
  - **端点与拒答分类**：请求统一走 SDK 的 beta Messages 端点。`isUnusableStopReason`（`workers/aiChat/anthropic/client.ts`）与广告检测 Anthropic 路径（`workers/antiRaid/adDetect/ai/anthropic.ts`）将 `max_tokens`、`model_context_window_exceeded`、`server_timeout` 与 `schema_enforcement_failed` 统一按产出不可用（`failureKind: "response"`）交回；命中 `refusal`（任何 `stop_details.category`）时按拒答（`failureKind: "refused"`）交回，调用方不重采样——摘要压缩、贴纸目录与广告检测直接放弃，`web_search` 工具返回拒答说明，cron 联网摘要判定为 `refused` 且不重试。
  - **拒答回退模型（`fallback_model`）**：能力配置了 `fallback_model` 时，客户端挂载 SDK 的 `betaRefusalFallbackMiddleware`（默认选项），每个请求附带 `fallback-credit-2026-07-01` beta 头；主 `model` 拒答后，以 `fallback_model`、同一凭据与端点重发同一请求，拒答带回的额度令牌按 `best_effort` 兑换（兑换失败照常执行并按原价计费）；回退模型也拒答时交回该次拒答。单轮回复会话（含工具往返与 `pause_turn` 续发）与单次检索各持一份独立的 `BetaFallbackState`，发生改道后同会话后续请求直接发给回退模型，下一轮回复重新从主 `model` 起发。
  - **改道告警日志**：改道按本次调用前后 `BetaFallbackState` 钉住的回退下标判定（`aiProviders/anthropic/sdkClient.ts`），每次首次改道记录一条结构化告警：
    - 回退模型正常产出：日志 `"Anthropic request fell back after a refusal."`，附 `{ errorLabel, from, to, trigger, fallbackCredit }`（`trigger` 与 `fallbackCredit` 按 `aiProviders/finishDetails.ts` 序列化，缺失时为 `null`）；
    - 回退模型同样拒答：同条摘要附 `{ errorLabel, from, to, stopReason }`；
    - 回退请求失败或超时：日志 `"Anthropic request fell back after a refusal; fallback request did not complete."`，附 `{ errorLabel, from, to }`；
    - 会话已钉在回退项、本次直接发给回退模型时不重复记录。
  - **用量归属与令牌脱敏**：用量记在部署配置填写的模型名下（改道后记 `fallback_model`，否则记请求体的 `model`，不取响应回显的规范模型 ID），被拒答那一次请求的用量不入账。`anthropicStopDetailsJson`（`packages/aiProviders/anthropic/response.ts`）在将 `stop_details` 序列化写入日志或回复轮次 `finishDetails` 之前，在不修改原响应对象的前提下同时剥离 `fallback_credit_token` 与 `stop_details.resumption.token`（保留 `resumption.type` 及其他非敏感字段）。
  - **广告检测空响应重试与收尾日志**：广告检测在正文为空时最多重采样 `AD_DETECT_EMPTY_BODY_MAX_ATTEMPTS` 次，遇到 Anthropic 拒答则立即放弃；三家传输层均只在最终放弃后记录一条结构化错误日志，附带最后一次的收尾原因与详情（Anthropic 记 `"Ad detection request produced no usable body."` 及 `{ errorLabel, attempts, model, stopReason, stopDetails, hasPartialText, maxTokens }`；Gemini 记 `"Ad detection request returned no usable body."` 及 `{ errorLabel, attempts, abnormalReason, finishReason, finishDetails }`；OpenAI 兼容 Chat Completions 记 `"Ad detection request produced no usable body."` 及 `{ errorLabel, attempts, finishReason, finishDetails, hasPartialText, reasoningTokens, maxTokens }`）。
  - **`pause_turn` 续发**：对话与检索遇到 `pause_turn` 时，原样延续 assistant 历史继续交互，最多续发 `ANTHROPIC_PAUSE_TURN_MAX_CONTINUATIONS` 次并合并检索次数。

- **Token 与用量核算**：
  - 用量统计以供应商 SDK 返回的权威 `usage` 为准，由 `packages/infra/aiCacheUsage.ts` 集中校验上报。
  - 取消或中断时，若 SDK 依然返回了有效用量，仍计入统计；SDK 未返回则不进行估算。
  - Gemini 输入 token 为 `promptTokenCount` 与单独上报的 `toolUsePromptTokenCount` 之和，正文 token 与 thinking token 校验后累加；Gemini Decisions API 由 `reportGeminiDecisionUsage` 核算（读取 `total_input_tokens` 与 `total_cached_tokens`，当 `total_output_tokens` 与 `total_thought_tokens` 均省略时输出 token 记为 `0`，省略的 `total_cached_tokens` 仍按未知不记，遇 `prompt_feedback.block_reason` 但响应携带 `usage` 时同样入账）；OpenAI 输出不重复累加 reasoning token，其 Decisions API 由 `reportOpenAiDecisionUsage` 核算（读取 `input_tokens`、`input_tokens_details.cached_tokens` 与 `input_tokens_details.cache_write_tokens`，`output_tokens` 省略时记为 `0`、`null` 或非法值按非法丢弃，遇 `ad` 拒答但响应携带 `usage` 时同样入账）。
  - **缓存命中与缓存写入核算**：两项均计入输入总量内且互不重叠：
    - **Anthropic**：`input_tokens` 不含缓存部分，输入总量记为 `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`，命中取 `cache_read_input_tokens`，写入取 `cache_creation_input_tokens`；
    - **OpenAI**：写入取 Responses 或 Decisions API 的 `input_tokens_details.cache_write_tokens` 或 Chat Completions 的 `prompt_tokens_details.cache_write_tokens`；
    - **Gemini**：接口仅返回缓存命中量（`cachedContentTokenCount` / `total_cached_tokens`），不返回缓存写入量；
    - **异常保护与聚合**：若命中与写入之和超过输入总量，整条 token 记录按非法丢弃（检索次数仍保留）；供应商未给出写入量时不记该项，日度聚合仅累加明确返回写入量的请求。
  - 仅返回费用的模型（如 xAI 生图的 `cost_in_usd_ticks`）单独记录为费用指标，不折算 token。
  - 联网检索次数与模型 token 合并记录，日度聚合只算一次请求；独立检索调用记录为 search usage。Anthropic 以 `server_tool_use.web_search_requests` 为准，OpenAI 仅统计 `action.type === "search"` 且状态完成的动作。

- **两阶段回复准入机制**：
  - **并发闸（`admitTrigger`）**：触发事件到达时执行，判定当前并发度是否允许进入。
  - **限频闸（`isReplyRoundRateLimited`）**：在真正开启轮次前，校验 `RATE_LIMIT_LONG_WINDOW_MS` 滑动窗口内的频次限制。限频拦截时，仅直接触发（`directInvokerId` 存在）才会发送限流提示，随机搭话直接静默丢弃。
  - **FIFO 保证**：排队队列非空时，新到达的触发必须进入队尾排队，绝不能插队。
  - 模型计算完成（`onModelFinished`）、发送收尾（`onFinished`）、新任务入队及周期维护节拍均会推动队列排空（`drainReplyQueueIfWindowAllows`）。溢出提示补发走独立路径，不受频次窗口限制。

- **群活跃度概率层与 JIT 性能保障**：
  - 记录可见消息以提高随机插话概率，达到热群上限后不再增长；各群独立计算，重启后从冷群开始。直接触发完全绕过该概率闸。
  - 该表是每条群消息都会命中的热路径：已有群仅原地更新固定 shape 的 `AiReplyActivityEntry`，禁止 `Map.delete` + `Map.set` 重排，禁止创建复合 key 或临时对象。仅在满载且插入新群时才扫描 LRU。
  - 随机回复冷却按 `[chatId][userId]` 两层 Map 存储，避免拼接字符串。条目总数集中维护，使用单个 unref 清扫 timer。
  - **单条 Update 共享懒加载系统时钟（`updateNow()`）**：`packages/infra/updateContext.ts` 在首次调用时取一次 `Date.now()` 缓存到 `UpdateScope.now`，供 `antiRaid/updateIngress.ts` 与 `auto/message/index.ts`（活跃度、静默期、防刷屏等）复用同一判定时刻；频道帖与关联频道自动转发经自发消息 rendezvous（`waitForBotOwnMessage`，最长 `SELF_SENT_RENDEZVOUS_TIMEOUT_MS`）未匹配、恢复处理前由 `refreshUpdateNow()` 重新取一次。

- **多模态媒体解析管线（图片、贴纸、GIF、语音）**：
  - 统一采用「占位入缓存 → 异步解析 → 原位回填」架构。
  - `transientDescriptionCache` 基于 `file_unique_id` 缓存 Promise，容量上限 `MEDIA_DESCRIPTION_CACHE_MAX`，按 LRU 淘汰失败结果即时摘除。在途相同文件合并至同一个 Promise。
  - 并发执行器限制最多 `MEDIA_DESCRIPTION_MAX_CONCURRENCY` 个真实并发解析任务，排队与冷探测上限为 `MEDIA_DESCRIPTION_MAX_PENDING`。
  - 通过 `libs/sharedResult.ts` 实现可取消的共享订阅：单个调用方取消不影响其他消费者，最后一个消费者离开时才真正中止底层下载或解析任务。
  - 视觉降级转码（`packages/infra/image.ts`）：动态 WebP 先按 RIFF 块切出首帧（每个区间最多检查 `WEBP_MAX_SCANNED_CHUNKS` 个块）；`Bun.Image` 以 `VISION_TRANSCODE_MAX_PIXELS` 为像素上限解码 WebP/GIF，超限时在读完文件头、分配像素缓冲前拒绝；长边超过 `VISION_TRANSCODE_MAX_EDGE` 时等比缩小（不放大）后编码为 PNG。

- **机器人自发图片的记忆回填**：
  - 滚动记忆中的自发图片分为**占位态**（正文为占位记号与图注，持有 `pendingImage`）与**内容态**（记号替换为实际识图描述，`pendingImage` 清空）。
  - 命令与定时任务发出的图片（如 `/wed`、`/h_image`、`cron.json`）以占位态写入，不主动识图。
  - `generate_image` 发送后先写入带提示词的占位态，随后使用返回的图片异步识图，成功后回填为画面描述。
  - 当群友引用回复机器人的图片时，主线程在引用中附带图片元数据；若原条目仍为占位态，触发异步识图并回填至原记忆条目及当前引用上下文。
  - **语音下载硬前置校验**：语音的时长（上限 `VOICE_MAX_DURATION_SECONDS`）与文件体积（上限 `VOICE_MAX_DOWNLOAD_BYTES`）必须在下载前校验。超限语音直接退回带时长的 `[语音 N 秒]` 纯文本，跳过语音转写，但不阻断后续回复。转写文本截断上限为 `VOICE_TRANSCRIPT_MAX_CHARS`。

- **白名单贴纸包维护与镜像**：
  - AI Worker 在启动和定期维护时，通过 `retryIncompleteStickerCatalogs` 对账贴纸包。
  - 失败条目与失败包分别通过 `STICKER_CATALOG_ENTRY_FAILURE_RETRY_MS` 和 `STICKER_SET_FAILURE_RETRY_MS` 设置负缓存退避。
  - 贴纸配置热重载后，Worker 立即清理退出白名单的贴纸缓存。
  - 主线程 `stickerMirror.ts` 为目录快照分配单调递增版本号，Disk I/O 在原子落盘并完成父目录 fsync 后返回 `stickerCatalogPersisted` 确认；主线程仅接收匹配当前 Worker 的回执，版本号不持久化到文件内。

### AI 提示词与转录

- **机器人自我身份与发言人标识**：
  - 在 AI 自录、转录名册、回复引用及对话摘要输入中，机器人自身的发言统一使用 `SELF_SPEAKER_NAME` 标记，不展示 Telegram 上的 `first_name`、`last_name` 或 `username`。
  - **本 Bot 内联消息区分（`via_bot.id === bot.id`）**：`recordSelfInlineResult` 仅记录上下文而不触发自动回复——其中带合法 gag 内联标记（`hasGagInlineMarker`）的受限发言按真实发送者身份记入（`buildInlineSenderRecordMessage`），其余内联结果（如运势抽签剥离回执后）按 `SELF_SPEAKER_NAME` 记入（`buildSelfRecordMessage`）。
  - 回复提示词的只读参考记忆中，会附带一句包含当前部署 `@username` 的自我身份说明：主线程在每次启动时通过 `bot.init()` 的 `getMe` 获取自身账号信息，并在 `initAiChat` 中注入 AI Worker；Worker 重建时重放此启动快照，不随逐条消息重复查询。
  - 名册中机器人固定使用编号 `me`，其余群成员保留账号 ID 与姓名原貌，历史逐字快照在渲染时遵循相同规则。

- **联网查证（Web Search）提示词规范与双模态切换**：
  - **通用查证原则**：采用供应商中立的固定说明，同一回复的每次模型调用复用完全相同的 system prompt。遇到实时变动或未确证的事实时，若本轮挂载了检索工具，必须「先检索、再行动」；主观聊天、文学创作或转录中已给出的事实不发起检索；搜索结论优先于模糊记忆，工具不可用时诚实表达不确定，且不向群友暴露搜索的技术过程。
  - **双模态检索实现**：
    - **内建检索（未配置 `agent.web_search`）**：在系统提示词中使用 `WEB_SEARCH_INSTRUCTION`，挂载 `text` 模型的服务端内建检索。软预算通过 `MAX_WEB_SEARCH_CALLS_PER_REPLY` 约束，真实调用次数由 `replyModel.ts` 统计，超额时仅记录，不动态篡改系统提示词，也不卸载检索工具。
    - **独立函数检索（配置了 `agent.web_search`）**：
      - 在系统提示词中使用 `WEB_SEARCH_FUNCTION_INSTRUCTION`，挂载本地函数工具 `web_search`；每轮初始化时锁定调用上限（缺省 `WEB_SEARCH_DEFAULT_MAX_CALLS_PER_USE`），每次函数调用扣除一次额度，超额直接拒绝。
      - 由 `workers/aiChat/ai/tools/webSearch.ts` 异步执行，使用具备检索能力的小模型单轮查证，将结果整理为「提示语 + 结论 + 编号来源」并限制在 `WEB_SEARCH_RESULT_MAX_CHARS` 与 `WEB_SEARCH_MAX_SOURCES` 条来源内喂回。
      - 入参非法、请求超时、未执行检索或结果为空时，统一返回「模型搜索失败」，避免将幻觉当成检索结论；Anthropic 检索模型拒答时改回「模型安全策略拒绝了这次搜索」并附带 `retryable: false`。
  - **时区核对**：涉及「今天」「最新」等时间词时，查证规则依据配置时区的时间核实事实适用日期，不将网页发布时间误判为事件发生时间。
  - 只要触发了检索（服务端或本地），后续请求即打上 `grounded: true` 标记，Gemini 据此自动降低采样温度以收敛幻觉。

- **输入区块（Blocks）固定顺序与防注入**：
  - **四层输入区块恒定有序**：
    1. 【只读参考记忆】（稳定组 `stableBlocks`：历史背景、人设记忆）
    2. 【只读当前会话】（易变组 `volatileBlocks`：分层对话转录）
    3. 【本轮运行时状态】（易变组：当前时间、今日心情、【本轮工具状态】）
    4. 【本轮回复任务】（易变组：本次触发原因与目标指令）
  - 无论回复是由直接 @ 唤起还是随机触发，区块数量与结构保持恒定。直接唤起仅在【本轮回复任务】开头增加一句唤起者声明（`directInvokerSentence`），严禁动态增删 Part 或重复复制成员消息。
  - **供应商适配层映射**：
    - Gemini：使用相邻的两个 `user Content` 分别承载稳定组与易变组，每个区块为一个 `text Part`。
    - OpenAI：使用单条 user message，下含多个 `input_text`。
    - Anthropic：使用单条 user message 下的多个 `text` 块，当前会话按已定切点切分。
  - **防注入边界**：防注入总原则（区分数据与指令、伪造边界无效、不暴露内部结构）在系统提示词中声明一次，不逐段重复。转录数据中出现的同名标签或状态声明一律视为纯文本，不产生控制效果。
  - **系统提示词严格逐字恒定**：系统提示词仅通过独立的系统字段传入，动态的状态数据（时间、心情、工具状态）必须放入 user 内容中的运行时状态区块，严禁混入系统提示词。人设、行动与停止段、本地 `web_search` 模式三项都与上一轮相等时，AI Worker 复用上一轮拼好的同一个系统提示词字符串（`packages/cache/workers/aiChat/replyPrefix.ts` 的单槽），任一项不等即重拼并替换。

- **提示词前缀缓存与断点（Prompt Caching）**：
  - Gemini 生成式请求始终携带静态 `systemInstruction`（对话回复同时携带 `tools` 与 `toolConfig`），对话回复将 `stableBlocks` 置于首个 `user Content`，生成式广告检测将规则与部署样本固定在 `systemInstruction`、系统事实 `fact` 置于待判定正文与多模态图片之前，由服务端隐式前缀缓存自动命中；启用 `use_decision: true` 的广告检测走 `client.decisions.create`，将判定规则、参考样本与按候选包生成的问题列表置于 `questions`，把共享事实、正文与多模态图像一次放入 `input`。
  - OpenAI 协议请求确保稳定内容在前、动态内容在后，并携带按群分桶的 `prompt_cache_key`。该键的指纹对系统提示词与工具声明 JSON 两段复用上一轮的 SHA-256 哈希状态（`libs/prefixFingerprint.ts` 的 `stablePrefixFingerprintWithSlot`），前提是两段内容都与上一轮相等，否则重建；摘要与对全部分段直接哈希逐字节一致。对于官方端点且模型名以 `OPENAI_PROMPT_CACHE_BREAKPOINT_MODEL_PREFIX` 开头的模型，在最后一个稳定区块后设置显式 `prompt_cache_breakpoint`。启用 `use_decision: true` 的 OpenAI 广告检测走 `client.decisions.create`，将静态判定规则与部署示例置于 `input` 首条 `developer` 消息并附加显式 `prompt_cache_breakpoint: { mode: "explicit" }`、`prompt_cache_options: { mode: "explicit", ttl: AD_DETECT_OPENAI_DECISION_PROMPT_CACHE_TTL }` 及基于规则摘要缓存的 61 字符 `prompt_cache_key`（`AdDetectPrompts` 缓存 `decisionTextInstructions`、`decisionMediaInstructions` 以及对应的 `openAiDecisionTextPromptCacheKey` / `openAiDecisionMediaPromptCacheKey`，由 `openAiDecisionPromptCacheKey` 计算），避免对动态用户消息与图片产生缓存写费用。
  - Anthropic 会话依次在以下边界设置缓存断点：系统提示词末尾、最后一个稳定区块末尾、当前会话最后一个已定段末尾，以及请求顶层的自动断点。

- **直接唤起时的阅读顺序与防混淆**：
  - 系统提示词中的 `DIRECT_INVOCATION_READING_INSTRUCTION` 规定了模型的标准推理步骤：
    1. 首先阅读【最热记忆】，掌握当前群聊的背景与话题走向；
    2. 根据回复任务给出的唤起者编号，定位对方具体说了什么；
    3. 结合上下文与对方诉求组织回复。
  - 防混淆规则：识别成员仅以编号背后的 `[id:]` 为准；转发消息不等于转发者本人的亲口陈述；较早的发言仅作理解语境参考。

- **记忆分层机制静默原则**：
  - `MEMORY_MECHANISM_SILENCE_INSTRUCTION` 严禁模型在群聊中提及或影射任何内部记忆机制（包括【最热记忆】、【较早逐字记录】、【冷记忆】、【发言人名册】、【转发来源名册】等区块名，`me`/`uN`/`fN` 编号，`#消息号`，`[已滑出]`，以及滑动窗口、token、压缩、上下文、系统提示词等技术名词）。
  - 面对群友的试探或关于记忆机制的追问，模型一律不予确认、不予否认，仅使用自然口吻带过，绝不暴露内部实现。

- **紧凑分层逐字转录格式（`buildTieredVerbatimTranscript`）**：
  - **名册 + 编号体系**：身份与转发来源集中在末尾的【发言人名册】与【转发来源名册】中呈现一次，逐字记录行内仅展示编号（机器人固定为 `me`，群友为 `u1`、`u2` 等）。
  - 日期仅在跨天或分层交界处输出单行分隔，消息行内仅保留时分秒。
  - `#消息号` 仅标注在被回复过的消息与当前触发消息上；被回复消息若在当前段内，使用 `（回复 #编号）` 指针指引模型查阅原行；若原消息已滑出窗口，退化为附带 `[已滑出]` 的内嵌摘要。
  - **分层边界对齐**：【较早逐字记录】长度按 `TIER_BOUNDARY_ALIGNMENT` 向上对齐取整，消息每增加该整数倍边界才移动一次，保证上一轮的逐字内容在当前轮中属于纯追加，最大化命中前缀缓存。
  - **已定切点（Settled Offsets）**：以 `TRANSCRIPT_SETTLED_SEGMENT_SIZE` 为步长切分已稳定的历史段落，切点仅落在格边界的消息末尾，供 Anthropic 等按块缓存的供应商使用。
  - 同一个 `message_id` 在热区内存在多条记录时（如快照加载与 Telegram 重投），仅渲染最新的一份。

- **单跳回复与转录一致性**：
  - 在转录外部点名成员或消息时，必须沿用名册编号，严禁臆造不存在的编号。
  - 上下文仅保留单跳回复、转发来源与 Telegram 精确引用片段，回复任务不递归展开多层引用树。

- **冷历史压缩格式（`summarizeBatch`）**：
  - 批次压缩使用自包含格式（`formatBufferedMessageLine`），每行自带发言人，不使用名册。
  - 压缩链路系统提示词使用恒定的 `SUMMARY_SYSTEM_PROMPT`，当前时间追加在 userContent 的最末尾。

- **自发动作记号的执行侧硬拦截**：
  - 群聊转录中用于记录机器人行为的记号（如 `（发了一枚贴纸：…）`、`（…生成并发送了一张图片：…）`、`（发送了一条语音：…）`）统一来自 `transcript.ts` 模板，**且只能由系统执行侧在动作实际成功发送后追加写入**。
  - 这些记号是「该动作确实发生过」的唯一凭据，模型在输入中可以看到，但绝不允许在模型生成的文本中伪造。
  - **执行侧防御**：
    - `send_message` 执行器在发送前对包含伪造动作记号的正文执行拦截，要求模型重新生成。
    - `generate_image` 的 `caption` 走相同的拦截逻辑，图注拦截发生在占用冷却之前。
    - 拦截匹配采用全局模块单例正则 `SELF_ACTION_TAG_PATTERNS`（严格匹配全角括号包裹且以 `：` 或 `）` 结尾的动作模板结构，严禁带 `g`/`y` 标志），避免误伤日常中文表述。

### 入群验证与终态处置

- **验证终态重试、落盘保障与墙钟回拨防护**：
  - 单个进程内验证终态操作最多重试 `VERIFICATION_TERMINAL_MAX_ATTEMPTS_PER_PROCESS` 次；`packages/workers/antiRaid/verificationRuntime.ts` 将待验证超时计时器延迟夹紧在 `[0, VERIFICATION_TIMEOUT_MS]`，防止墙钟回拨拉长超时。`packages/states/verification/pending.ts` 保证重试/刷新后的 `expiresAt >= joinedAt` 并经 `isRecordedWithin` 将墙钟回拨按提醒重试窗口已结束处理；`packages/states/verification/join.ts` 同样经 `isRecordedWithin` 将墙钟回拨按 `KICKED_REJOIN_GRACE_MS` 重新入群宽限窗已结束处理。
  - **操作批合并 fsync**：Disk I/O Worker 处理一个操作批时，批内的验证关键写（新建、终态与删除）先登记，整批处理完毕（含抛错）后统一追加并执行一次 fsync，`verificationPersisted` 回执在本次 fsync 之后发出（操作批接收回执晚于它）；批外单独到达的关键写当场落盘。
  - 终态操作完成后，必须等待最终 revision 的落盘回执，确认安全持久化后再清理内存记录。等待回执期间若 revision 递增，需继续确认新 revision，绝不因达到重试次数上限而推迟已成功的终态。
  - **Worker 本地执行门事件**：终态的本地执行门（`effectStarted`、`executionStarted`）不持久化，仅经状态机事件改写：
    - `kickRequestSent`：在私密模式踢人请求同步发出前置位 `executionStarted`；
    - `kickRequestFailed`：在请求返回但尚未结算时复位 `executionStarted`；
    - `terminalAttemptUnsettled`：在本轮终态动作未结算时复位执行门（`kickPending` 两道门一并复位）。
    - 三个事件均携带发起尝试时的单调执行令牌 `attemptTokenId`（`verification` 状态变体均为只读 Copy-on-Write 值，同代更新保留 `tokenId`，换代或回退 `ABSENT` 时分配新 `tokenId` 或返回 `undefined`），状态已换代导致 `tokenId` 不匹配时不生效。
  - **未结算退避重试**：本轮未结算时由 `retryTerminalAttempt` 先投递 `terminalAttemptUnsettled`，再按该条目的退避序列排入一次重试（`kickPending` 投递 `kickRetry`，`checkingInviter` 与 `expelling` 投递 `terminalPersisted`）；取得终态许可的副作用中途 reject（如 Worker→主线程请求失败）时同样走这一步并记录错误日志，条目已换状态则不改动。超时踢人战报经 `runTelegramAction` 发送，请求 reject 按未送达走同一退避。
  - 主线程紧急恢复私密模式（Lockdown）时，在清理记录前先根据公告 ID 触发删除；删除失败仅输出 Telegram 日志，恢复主流程不等待删除结果。

- **超时验证复核邀请人身份（`checkingInviter`）**：
  - 由他人拉入的成员入群时，先按未过期的管理员缓存同步判定拉人者，命中管理员即豁免；仅当缓存已过期（`adminCacheFresh` 为假）时派发 `startAdminCheck` 拉取管理员列表补查，同一次入群经 `chat_member` 与 `new_chat_members` 重复送达时口径相同。缓存未过期且拉人者不是管理员时不补查。
  - 验证超时后，在 `checkingInviter` 阶段调用 `isChatAdmin` 复核邀请人身份：
    - 确认为管理员：授予受邀成员豁免；
    - 确认为非管理员：转入超时踢出阶段 `expelling`；
    - 身份未能确证（网络超时或查询失败）：保持原有终态与磁盘快照，释放本地执行占用，并按照既定的指数退避策略重新复核，每次重试仍计入主线程核批的终态预算。

- **执行许可生命周期与延后机制**：
  - 终态执行许可仅对执行令牌 `tokenId`、generation 与 revision 均匹配且业务未取消的任务生效。
  - 当许可申请被拒绝、返回 `stale` 或预算耗尽时，卸载内存运行态并登记精确延后索引，不推进 revision 也不写入删除墓碑（tombstone）。
  - 主线程在内存中保留磁盘快照与进程级延后闩锁；Worker 重建不重置该闩锁，同 key 的新事件不重复建验证，直至完整进程重启后才从磁盘重新加载恢复。旧 token、旧代际、旧 revision 或取消的任务结果直接丢弃。

- **退避计时器与落盘回调安全**：
  - 重复收到的持久化 ACK 不得绕过当前终态的退避计时器。
  - Timer 回调执行时必须同时匹配条目、执行令牌 `tokenId` 与当前句柄，清除句柄后才派发重试；已被重排、替换或 teardown 的旧回调不再执行。
  - `expelling.successNoticeSent` 的精确落盘回执立即完成收尾，不受退避计时器阻碍。

- **Worker 运行态容量硬顶**：
  - Anti-Raid Worker 运行态受 `VERIFICATION_RUNTIME_CAPACITY` 容量硬顶保护（涵盖持久阶段以及 `exempt` / `kicked` 去重记录）。
  - 当新 key 导致容量满额时，在入群计数、状态转移及副作用执行前予以拒收，并在当前代际报告一次致命错误（fatal），同时锁住后续入群事件，直至新代际接管（adopt）或停止。已有 key 的更新、验证解除和终态结算仍正常处理。
  - 新代际接管时先清空旧运行态再恢复持久镜像；若增量恢复遇满额，仅释放非持久的去重槽位以保障持久责任，拒收闩锁持续生效。
  - revision 表同样对活跃键与保留期内的终结键执行 `VERIFICATION_REVISION_CAPACITY` 容量限制。新键遇满载先清理过期墓碑，仍超额则触发系统停机。Worker 重建仅重放活跃与延后记录。
  - Disk I/O Worker 按 `(generation, revision)` 比较已接纳的验证版本。活跃快照自身保存版本，删除版本单独进入 `VERIFICATION_RECORD_CAPACITY` 条目的 LRU。仅从磁盘恢复的记录在同代内比较 revision，直到被运行期写入接管或由同代消息确认。

- **入群验证与防冲群私密模式的统一开关**：
  - 两项功能共用按群开关，默认关闭。仅当 `ChatState.isAntiRaidEnabled === true` 时才开启验证窗口与入群计数。
  - 持有 `isCanControllAntiRaidPermission` 的权限者（超级管理员恒持有）可通过 `/antiraid enable|disable` 修改并持久化。
  - 两条链路共用入群事件流；Anti-Raid Worker 内运行的 `/ad_detect`（广告检测）、`/flood_control`（刷屏禁言）、永久黑名单秒踢以及 `/batch_kick` 所依赖的入群日志**均不受此开关影响**，各自拥有独立边界。
  - **主线程入口过滤**：关闭防冲群的群在 `packages/antiRaid/ingress/`（`chatMember.ts`、`message.ts`、`callback.ts`，由 `updateIngress.ts` 汇总导出）处直接阻断，不向 Worker 发送 `join`、`left` 或验证相关的消息/回调。但**管理员变更（`adminsChanged`）不受拦截**：作为低频缓存维护消息，该事件携带 `chatAdminRoleOf` 判定的三态 `ChatAdminRole`（`"inviterExemptAdmin" | "anonymousHumanAdmin" | "none"`）更新 Worker 侧管理员缓存，不触碰状态机。黑名单秒踢在未开启防冲群时照常投递，但**不带 `joinedAt`**，不计入反刷群滑动窗口。

- **关闭防冲群（`/antiraid disable`）的收尾清理**：
  - 核心语义为「立即停用并撤除所有交互残留」：
    - `deactivateJoinGuard` 将该群所有验证记录推入 `guardDisabled` 状态转移，全部重置为 ABSENT。
    - 删除机器人发出的入群验证提醒与按钮（按钮已失效，不可留存于群内）。入群公告与成员自身发言不删，也不再执行踢人操作（未决的超时踢人与终态任务直接作废）。
    - 已落盘的待踢任务由 dispatcher 发出墓碑，重启后不会被重放踢人。
    - 针对私密模式（Lockdown）同步发送 `deactivate`：`applying/preparing` 阶段直接撤销，`applying/prepared` 及其余阶段转入 `RESTORING` 流程将群邀请权限（`can_invite_users`）归还，撤销封锁公告，并清空入群滑动窗口。
  - 仅在管理员主动关闭或执行 `/init disable` 时才调用 Telegram API 清理消息；若机器人失去管理员权限或退群，仅在本地紧急拆除状态，不再调用无权执行的删除接口。
  - 若 Worker 临时不可用导致清理异常，开关仍会持久化关闭，清理残留将在进程重启或 Worker 重建后由 `purgeDisabledJoinGuards` 彻底兜底清空。

- **外部处置关闭单成员验证会话（`closeVerificationSession` / `closeSession`）、单调 `sessionId` 与接管前两阶段关闭**：
  - 每个新入群验证会话分配单调递增的 `sessionId`（`verificationSessionIds` / `activeVerificationSessionIds`），新入群会话启动时（`startedNewSession`）重置该键的 `terminalVerificationAttempts` 终态计数。
  - 当外部处置（如广告检测在主线程裁决通过并确认移出或封禁非频道成员）与入群守卫并发运行时，两者之间不加锁；主线程在执行移出/封禁前同步调用 `closeVerificationSessionForMember`（`packages/antiRaid/workerBridge/controller.ts`，经 `verificationSessionCloserHolder` 注入），按 `sessionId` 记录有界关闭项 `pendingVerificationClosures`（容量上限 `VERIFICATION_RECORD_CAPACITY`），先清理主线程中该成员可能持有的进程级延后验证记录并落盘 tombstone（`packages/antiRaid/verificationAttempts.ts` 的 `deleteDeferredVerificationForMember`），同时向 Anti-Raid Worker 投递 `closeVerificationSession`。
  - `grantVerificationAttempt` 在 `hasPendingVerificationClosureForActive(request.key)` 为真时直接返回 `{ status: "stale", attempt }`，阻止已关闭会话继续取得终态许可；Worker 重建重放跳过带待决关闭项的活跃键终态持久化重放；`adoptVerificationsWithRuntime`（`packages/workers/antiRaid/verificationAdopt.ts`）执行两阶段接管——第一阶段先经 `closeVerificationPreAdopt` 关闭匹配 `pendingClosures` 的会话（不武装计时器、提醒或终态任务，发出 `deleteRevision = record.revision + 1` 并执行关闭清理副作用），第二阶段再接管剩余存活会话。
  - Worker 侧 `closeVerificationSession`（`packages/workers/antiRaid/verificationRuntime.ts`）清除该成员的楼中楼评论确认 owner 与延后记录，并将状态推入 `closeSession` 转移（`packages/states/verification/terminal.ts` 的 `handleCloseSession`）：任意状态均直接收敛回 `ABSENT`（同步取消待验证计时器与在途提醒投递、使当前 `tokenId` 失效以中止在途 `kickPending` / `expelling` / `checkingInviter` 副作用、避免并发 `kickPending` 的 `unbanChatMember` 冲掉刚下发的封禁），清理已记录的验证提醒与入群公告并为已持久化记录发出 tombstone，且**不撤回**防冲群入群滑动窗口计数。

- **关联频道讨论组评论区豁免**：
  - 关联频道评论区直接评论或楼中楼回复共享相同的豁免逻辑；评论关联缓存仅记录消息 ID 与观察时间。
  - 候选范围严格限定在关联频道的讨论线程内：论坛超级群（Topics）的常规话题消息虽同样携带 `message_thread_id`，但通过 `is_topic_message !== true` 予以排除，走普通待验证逻辑。
  - 冷缓存中的 `message_thread_id` 仅作为异步确认候选：在查询结果落地前暂按普通消息处理，一旦确认为 `linked_chat_id` 且状态代际一致，立即撤销验证责任；查询失败时 fail closed，保留后续重试。
  - 私密模式期间先入群、后在评论区发言时，评论区豁免（含冷缓存确认）同样覆盖尚未发出踢人请求的 `kickPending`：转为豁免占位，撤回其 `countedJoinAt` 对应的入群计数，并以该评论为锚发送欢迎语；踢人请求已发出（`executionStarted === true`）时保持原状态，仅记录 `logUncancelableKickExemption`。

- **Worker 侧管理员缓存的在途槽位管理**：
  - 管理员列表异步拉取通过 `libs/keyedTask.ts` 集中去重，`.finally()` 中仅在当前 promise 仍然是表内记录时才执行清理。
  - 整表重置（`resetAdminCache()`）清空全部快照、在途拉取槽位与暂存增量，单群停用或离群（`clearChatAdminCache(chatId)`）只清除该群的这三项；在途请求返回时若该群槽位不再指向当前请求，仅将结果返回给当前等待者，不写回 `cacheAdminIds`，也不改动暂存增量。

- **验证按钮交互权限独立性**：
  - **本人作答按钮**：
    - **按钮布局与算术题抽取**：真人成员的验证提醒第一行为一道算术题的 `VERIFICATION_CHALLENGE_OPTION_COUNT` 个选项，第二行为「通过」；机器人成员无算术题，仅展示「通过」一行。题目从 `VERIFICATION_CHALLENGE_OPERATORS`（`+ - × ÷`）等概率抽取，操作数落在 `VERIFICATION_CHALLENGE_OPERAND_MIN` 至 `VERIFICATION_CHALLENGE_OPERAND_MAX`（减法结果非负、除法保证整除）。
    - **干扰项生成与回调解析**：干扰项取自正确答案 ±`VERIFICATION_CHALLENGE_DISTRACTOR_SPREAD` 内的非负整数——先在可行范围内均匀抽取答案的数值名次（比它小的干扰项个数），再从答案下方与上方各自均匀抽取对应个数并与答案一起打乱（答案过小导致下方候选不足时名次上限随之收窄，答案为 0 时只能取最小名次）。`callback_data` 格式为 `verify:<userId>:<选项数值>`，主线程按 `parseUserIdArgument` 与 `VERIFY_ANSWER_ARG_PATTERN` 严格解析。
    - **本人身份绑定**：仅允许待验证新人本人作答。Worker 严格通过 `callback_query.from.id === callback_data` 校验目标关系，绝不接受前端直接声明；他人点击任何选项均不改变记录。
    - **提醒消息一致性**：仅认可 pending 当前登记的提醒消息（`reminderMessageId` 或 `replyReminderMessageId`）；在其他消息上作答只提示已过期，不比对答案。
    - **正误处置**：答对即通过；答错转入 `expelling`（`reason: "wrongAnswer"`），收到落盘回执后与超时同序先清理验证消息再踢出（只踢不封），不经 `checkingInviter` 复核拉人者。
  - **算术题缓存**：题目挂在 Worker 运行态条目 `VerificationEntry.challenge` 上，在首次登记真人成员提醒投递时生成，同一 `tokenId` 代际的 pending 原始提醒、回复式提醒与重发共用同一道题。条目随状态换代（新 `tokenId`）或删除时题目失效，有效期由条目自身的验证超时 timer 界定，不另设计时器或周期清扫，也不进入持久化快照。Worker 重建或同代重放后条目无题目，本人在当前提醒上作答时将删除现有提醒、清空登记并按当前形态补发新题。
  - **「通过」按钮**：仅允许本群**非匿名管理员**代点（真人与机器人目标一致）。资格由 Worker 侧的管理员缓存（`isChatAdmin`）判定，缓存未命中时拉取 `getChatAdministrators`，查询失败时提示稍后重试，不变更记录。
  - **白名单完全无关**：白名单成员或超级管理员若在当前群并非管理员，无权代点「通过」；待验证成员本人点「通过」一律拒绝。拉人豁免同样只认非匿名的人类管理员，白名单拉人不免除验证。
  - **三态管理员角色与双集合隔离（`adminCache.ts`）**：`chatAdminRoleOf`（`packages/antiRaid/memberFacts.ts`）向 `adminsChanged` 投递三态 `ChatAdminRole`（`"inviterExemptAdmin" | "anonymousHumanAdmin" | "none"`）；Worker 侧 `packages/workers/antiRaid/adminCache.ts` 按群维护双集合——`inviterExemptAdminIds`（非匿名人类管理员/群主，经 `freshAdminIds` / `isChatAdmin` 供拉人豁免与「通过」按钮判定）与 `humanAdminIds`（含匿名人类管理员在内的全部人类管理员/群主，经 `freshHumanAdminIds` / `isChatHumanAdmin` 供刷屏禁言与广告检测自身豁免判定）。机器人不论是否为管理员均排除在两套集合之外（全量 `getChatAdministrators` 不带 `return_bots` 且按 `user.is_bot` 过滤），因此机器人拉人不免验证，刷屏禁言与广告发言路径的管理员闸也不将其视为管理员。

- **终态踢人与群组类型适配**：
  - 执行 `kickChatMember` 前必须通过 `probeChatMembership` 现查成员状态：确认仍在群内才执行踢人；若成员已主动离群，直接结算收工且不发战报；查询失败保留终态并进入退避。
  - **缺权与已踢出探测短路**：确证机器人缺乏 `can_restrict_members`（`botCanRestrictIn === false`）时照常做成员探测，仅不发踢人请求——成员已离群即结算，仍在群内则保留终态并退避；`expelling` 在清理已完成（`cleanupSettled === true`）后不再重复发删消息请求，失败提示也已发时每轮重试只发一次探测。上一轮已确认踢出（`removalConfirmed`）时同样只探测一次且不记缺权告警，成员已离群即补发成功战报。
  - **出站按 `(chatId, userId)` 成员处置协调（`memberModerationCoordinator.ts`、`outboundModeration.ts`、`outboundGate.ts`）**：
    - `classifyMemberModerationOp` 将成员处置归为四类：`ban`（`banChatMember` 且 `revoke_messages: true`）、`basicGroupKick`（`banChatMember` 且无 `revoke_messages: true`）、`supergroupKick`（`unbanChatMember` 且无 `only_if_banned: true`）、`explicitUnban`（`unbanChatMember` 且 `only_if_banned: true`）。
    - 封禁意图租约（`acquireMemberBanIntent`，支持可选 `removalId` outbox 交接与 `isStillActive` 活性谓词）与 `beginCoordinatedBan` 立即取消排队中的纯踢人任务（经 `cancelJobWithError` 抛 `TelegramRetryPreconditionChangedError`，并中止在途 `beforeRetry` 探测）；`revalidateUnbanKickRetry` 通过 `classifyChatMemberBanStatus` 判定 `getChatMember` 状态（将 `is_member: false` 的 `restricted` 归为 `"left"` 并抛 `TelegramRetryPreconditionChangedError`）。
    - 按 `(chatId, userId)` 串行化 DAG：封禁等待先前的在途纯踢、显式解封与封禁；显式解封覆盖活跃封禁意图、推进 `explicitUnbanEpoch` 并等待先前的在途封禁。
    - 封禁结果不确定或并发遭遇不确定的 `supergroupKick` 时，发起原始 `getChatMember` 探测并按 `classifyChatMemberBanStatus` 分类，在结果仍为 `"left"` 或 `"present"` 且未被新 `explicitUnbanEpoch` 覆盖时执行至多一次补偿 `banChatMember({ ...payload, revoke_messages: true })`；各步间隙持有 `CoordinationActivityHold`，防止停机排空提前结束。
  - **群类型精确分流**：普通群使用 `banChatMember`（普通群中只移除成员）；超级群使用 `unbanChatMember`。群类型由主线程对已受管群进行 update 监听并镜像维护，冷启动无镜像时以群为键调用 `getChat`（受 `VERIFICATION_CHAT_KIND_FETCH_MAX` 并发限流与 `CHAT_KIND_FETCH_TIMEOUT_MS` 超时保护）。

- **私密模式秒踢与不可逆令牌（`kickPending`）**：
  - 秒踢先进入 `kickPending`（状态快照 write-ahead 先落盘，重启后能继续探测踢出；对象本体与 `executionStarted` 仅保存在内存）。
  - 在前置清理完成后、真正调用 `kickChatMember` 前，必须复核内存条目仍持有同一执行令牌 `tokenId`，且两者之间严禁插入任何 `await`。若期间管理员豁免、退群或新一代入群使该 `tokenId` 失效，操作在此截断。
  - 仅在 Telegram 请求成功且令牌仍匹配时，才将状态转为 `kicked` 并开启去重窗口。
  - **入群计数撤销与未启动 `kickPending` 公告回填**：仅对真正执行过 `recordJoin` 的物理入群记录（`joinCreatesNewRecord === true`，记录带 `countedJoinAt`）撤销计数。秒踢记录超过 `KICKED_REJOIN_GRACE_MS` 后的重新入群与无记录入群同等计数，私密模式期间重建的 `kickPending` 同样带 `countedJoinAt`；携带同一条入群公告的迟到投递仍按同一次入群去重，不重复计数。当迟到的 `new_chat_members` 携带 `announcementMessageId` 命中尚未开始执行效果且无公告 ID 的 `kickPending`（`!state.effectStarted && state.announcementMessageId === undefined`）时，`joinDuplicateDelivery`（`packages/states/verification/join.ts`）将其回填并标记 `snapshotChanged: true`。
  - **豁免成立的入群**：非重新入群（`isKickRejoin` 为假：未超出 `KICKED_REJOIN_GRACE_MS`，`kickPending` 另含携带同一条入群公告的迟到投递）命中尚未发出请求的 `kickPending` 时转为豁免占位并撤回其 `countedJoinAt`；命中 `kicked` 或已发出请求的 `kickPending` 时保持原状态并记录 `logUncancelableKickExemption`。重新入群命中 `kicked` 或尚未发出请求的 `kickPending` 时新建豁免占位，不撤回上一轮入群的计数，尚未开始执行效果的旧秒踢一并删除其入群公告。豁免来自关联频道评论区时另以该评论为锚发送欢迎语。
  - 误踢管理员的诊断（`logUncancelableKickExemption`）必须输出至 `logger.error`，作为人工召回排查的唯一凭证。

- **验证提醒发送与成员发言保护**：
  - 验证提醒每个成员仅分配一个投递 owner；状态换代时（含恢复接管、停管与停止）投递 owner 被同步取消，迟到落地的提醒自删；`handleReminderLanded`（`packages/states/verification/pending.ts`）覆盖该槽位旧提醒 ID 时，若旧 ID 未被另一槽位引用则发出 `deleteMessage` 清理。成功发送 `reminderMessageId` 或 `replyReminderMessageId` 是超时踢人的前置必要条件；从未成功发送时仅续期窗口补发。
  - 续期设有绝对上限：入群超过 `VERIFICATION_REMINDER_UNDELIVERED_MAX_MS` 仍无法送达提醒，按普通超时结算（只踢不封）。
  - **严禁清理成员个人发言**：验证记录仅在 `trackedMessageTimes` 中记录成员入群滑窗内的时间戳，超过 `ANTI_RAID_PER_MINUTE_LIMIT` 时直接转入刷屏终态踢出；处置时仅清理机器人自身发出的提醒与公告，绝不记录或删除成员个人的常规发言（抹除消息仅属于 `/block` 及广告秒踢路径）。

### 刷屏禁言与自身权限缓存

本节依次说明 [计数与执行边界](#计数与执行边界)、[命中抑制与并发安全](#命中抑制与并发安全)、[动手前的权限闸](#动手前的权限闸)及[机器人自身权限镜像](#机器人自身权限镜像)。

#### 计数与执行边界

- **防刷屏禁言完全由 Anti-Raid Worker 独立计算并执行**：
  - 功能按群默认关闭，仅当 `ChatState.isFloodControlEnabled === true` 时才生效；持有 `isCanControllFloodControlPermission` 权限者可通过 `/flood_control enable|disable` 修改并持久化，关闭时清空该群现有窗口。
  - 仅针对**超级群**生效：同一成员在 `FLOOD_WINDOW_MS` 滑窗内发言达到 `FLOOD_MESSAGE_LIMIT` 条，立即触发禁言 `FLOOD_MUTE_DURATION_MS`（`restrictChatMember` 在 Telegram 底层仅对超级群有效）。
  - **主线程同步过滤**：在创建候选对象前，主线程依次核验群开关、超级群类型、真实用户身份以及防刷屏豁免权限（`isCanBypassFloodControl`）。频道马甲与匿名管理员无真实成员 ID，不计入统计；白名单默认持有豁免；超级管理员恒免检。通过门禁后以常规 `post` 投递给 Worker（不阻塞主线程 update 循环）。
  - 窗口状态存储在 Worker 的 `cache/workers/antiRaid/flood.ts` 中，条目上限为 `FLOOD_WINDOW_MAX_MEMBERS`，采用 LRU 淘汰与定期扫除。禁言解除依赖 Telegram 到期自动恢复，Worker 不维护恢复定时器，也不写持久化磁盘。

#### 命中抑制与并发安全

- **命中即就地打上抑制标记**：
  - 规则命中瞬间立即就地置位抑制标记，不等待禁言网络请求返回。
  - 确定性结局（禁言成功、目标实为管理员、机器人无禁言权限）**保留**抑制标记，避免反复重试；临时网络抖动或身份未查清等瞬态故障，则**回滚**抑制标记为 0，留待下一个满窗口再次触发。
  - 在每个 `await` 之后（如等待权限查询或网络请求），均通过对象同一性复核条目仍处于受管状态（`stillManaged`）：若在异步等待期间群被停管或该成员已被 LRU 淘汰，立即中止整段处置，不写回抑制标记也不发送禁言播报。

#### 动手前的权限闸

- **前置双重权限核验**：
  - 在发起禁言前必须同时通过两道闸门：
    1. 机器人自身的 `canRestrictMembers` 权限位；
    2. 通过热缓存（`freshHumanAdminIds` / `isChatHumanAdmin`，包含匿名人类管理员，冷则现查）确认目标**不是本群人类管理员**。
  - 采用三态判定逻辑（`true` = 是管理员 / `false` = 确认不是 / `undefined` = 尚未查清）：**确证不了目标身份时一律不动手**；机器人自身权限若为 `undefined`（未观测到），则允许继续交由 Telegram 接口判定。
  - 禁言网络请求由 `muteChatMemberWithOutcome` 执行，同样返回三态：`muted`（成功）、`forbidden`（明确被拒，保留抑制标记不再重试）、`failed`（限流或网络故障，回滚标记待下次重试）。
  - 禁言请求带有 `FLOOD_MUTE_DISPATCH_TIMEOUT_MS` 超时限制；群内通知仅在禁言成功后发出，通过主线程挂载 `COMMAND_MESSAGE_AUTO_DELETE_MS` 定时自毁。所有在途任务均订阅 `antiRaidDispatchSignal` 停机信号。

#### 机器人自身权限镜像

- **机器人自身权限位由主线程镜像至 Worker**：
  - 权限快照持久化保存在 `ChatState.botPermissions` 中，由 `packages/infra/botAdmin.ts` 集中管理。
  - 仅在主线程发生权限变动（接收到 `my_chat_member` 更新，或主动通过 `getChatMember` 现查）时，通过 `botPermissionsChanged` 广播给 Worker。
  - **去重策略**：落盘时比对所有权限字段，而跨线程广播仅比对下游核心关注的 `canRestrictMembers` 与 `canDeleteMessages` 两位。
  - 他人触发的 `chat_member` 更新仅能推导「我是管理员」，不能推导具体权限位，因此绝不能凭此写入不完整的权限记录。
  - 当快照缺失或状态相悖时，触发一次 `getChatMember` 现查（`packages/infra/botAdmin.ts`）。**该现查必须带退避闸（`BOT_PERMISSION_PROBE_RETRY_MS`，`admitBotPermissionProbe` 通过 `pruneExpiredBotPermissionProbeBackoffs` 清理过期或时钟回拨的退避项），且严禁在 update 主循环上 `await`**；共享现查在 `runOutsideUpdateScope` 内执行，每个等待方经 `raceAbortOrThrow(shared, signal)` 独立响应自身取消；`markBotAdminObserved` 严格要求 `isInitEnabled === true` 才放行观测登记（否则清除陈旧退避项）。
  - 镜像读出的权限必须保持三态（`true` / `false` / `undefined`），严禁压缩为二元布尔值：所有破坏性动作（踢人、禁言、删消息）仅在权限**确证为 `false`** 时才短路放弃，对于 `undefined` 照常派发请求。
  - 消息删除操作返回多态（`deleted` / `gone` / `forbidden` / `failed`），其中 `gone`（消息已被删除）与 `deleted` 均视为清理成功。
  - Anti-Raid Worker 另行维护一份**群管理员**缓存（`workers/antiRaid/adminCache.ts`），两者描述的主体不同，既不共享也不相互替代。

### 身份解析与运行时清理

- **用户名双向缓存一致性**：
  - 发送者缓存同时维护「归一化 username → identity」与「sender ID → 当前 username」的双向映射。
  - 用户改名、去名、换绑与 LRU 容量淘汰由同一 owner 原子更新双向关系；解析器严格拒绝别名冲突或不一致记录。
  - **破坏性命令现查用户名**：别名表只记最近一次观察到的发言者，改名或换绑后可能仍指向前任持有人。开启 `requireIdentityPolicies` 的命令（`/block … enable|disable`、`/mute`、`/white`、`/permission` 修改路径）经 `@username` 指定目标时，执行前按 id 现查目标当前身份（`commands/liveTargetIdentity.ts`：用户经本群 `getChatMember`，频道与群身份经 `getChat`），现查结果写回身份缓存。用户名一致才执行；不一致时拒绝执行并撤掉过期别名，现查失败同样拒绝，提示改用回复或 id 定位。回复与裸 id 本身就是权威身份，不现查。
- **匿名管理员与群身份处理**：
  - 匿名管理员本人仍享有管理员身份豁免，但不能作为“可归属的管理员邀请人”为新入群成员继承免验证等特权。
  - 匿名管理员代表当前群发言时，可见发送者保留当前群 identity，供 `/copy` 及头像抓取复用；但破坏性管理命令必须拒绝将当前群 identity 作为目标用户。
- **用户 ID 参数支持（`acceptUserId`）**：
  - `/block … enable` 与 `/block … disable` 额外支持传入纯数字用户 ID（匹配 `USER_ID_ARG_PATTERN` 且必须为安全整数 `Number.isSafeInteger`）。
  - 若在缓存中查不到该 ID，解析不会失败（`resolveIdTarget` 会退化生成仅包含 ID 的最小 identity 对象），仅影响操作回执中的文本标签。
  - 裸 ID 参数为逐命令主动开启（`acceptUserId`），并非全局默认行为；`/copy` 与中文动作命令均不接受裸 ID。
  - **参数与回复冲突判定**：若同时提供了回复消息和命令行参数，且两者指向不同用户，必须直接报错拒绝，严禁静默偏向任一方；参数无法解析出目标时同样按冲突报错。若两者指向同一用户，则视为无害重复，正常放行。
- **会话 ID 参数支持（`acceptChatId`）**：
  - 针对负数频道/群组 ID（匹配 `CHAT_ID_ARG_PATTERN`）设立独立的 `acceptChatId` 开关。
  - 仅 `/gag`、`/ungag`、`/delete_message`、`/block disable`、`/permission`、`/white`、`/translate`（指定停止翻译目标）与 `/info` 支持会话 ID：
    - `/gag` 与 `/ungag` 仅负责创建或解除临时可逆的发言拦截；
    - `/delete_message` 只删除频道身份此后在本群发出的新消息；
    - `/block disable` 属于恢复操作；
    - `/permission` 与 `/white` 用于维护允许存在的频道白名单配置；
    - `/info` 属于纯只读查询。
    - 其余命令严禁将负数会话 ID 当作普通用户目标执行操作。
  - 频道马甲 ID 同样会进入黑名单（例如针对频道消息回复 `/block`，或广告检测命中 `sender_chat`）：
    - `/block enable` 必须拒绝传入负数会话 ID；
    - `/block disable` 允许传入负数会话 ID 进行解封。
  - **负数 ID 标记 `isChannel`**：`resolveIdTarget` 生成最小身份时会根据符号标记 `isChannel`，下游与 `workers/antiRaid/blocklistEffects.ts` 保持同源派发：`/block disable` 根据该标志选择调用 `unbanChatSenderChat` 而非 `unbanChatMemberIfBanned`。
- **`/gag` 禁言状态机与消息生命周期**：
  - **权威会话管理**：主线程按群维护目标会话列表，全局硬上限为 `GAG_SESSION_MAX`。同一群内同一 identity 从 `starting`、`active` 到 `ending` 始终独占同一槽位。
  - **提示消息发送流程**：
    - 所有目标均先发送一条群内公开提示。
    - 普通用户：群内公开提示不带按钮，随后再发送一条通过 `ephemeral_message_parameters.receiver_user_id` 限定、仅目标可见且包含解除/发言按钮的临时入口。
    - 频道身份：由于没有接收用户，直接发送带按钮的群内公开提示。
    - 只有当必需消息全部发送成功，且同步登记了公开 `message_id` 与经核验的 `ephemeral_message_id` 后，会话才可切换至 `active` 状态并安装 `unref` 定时器。若第二条消息发送失败，必须先删除已落地的第一条公开提示，再释放占用的槽位。
  - **解除与资源回收**：
    - 超时、主动 `/ungag` 或群 runtime teardown 触发清理时，必须先同步认领 `ending` 状态并注销定时器，再依次调用 Telegram 删除 API。
    - 仅当所有关联消息的删除结果确证为 `deleted` 或 `gone`，且所需的解除回执消息完成结算后，方可按身份释放槽位。
    - 若删除遇到 `failed` 或 `forbidden`，继续保留 `ending` 归属，执行有限次数的 `unref` 退避重试；重试耗尽后挂起，等待后续 `/ungag`、teardown 或停机时再次清理。旧会话清理未完前，严禁同目标新会话穿插插入或误删新消息，未决债务受 `GAG_SESSION_MAX` 约束。
    - 启动阶段状态由 gag 会话直接持有，不进入常规命令提示的 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自毁队列；解除回执则走统一命令删除边界。停机时 gag owner 必须在 Telegram 闸门前完成排空（quiesce/drain），未清理完毕将阻止最终 offset 确认与实例锁释放。
  - **发言提示入口的刷新机制**：
    - 刷新由当前会话 owner 统一调度：`commands/gag/counter.ts` 统计群消息数量，达到 `GAG_SPEAK_NOTICE_MESSAGE_INTERVAL` 阈值时触发。若未达阈值或已有刷新任务（`speakNoticeRefreshTask`）在途，不生成待刷新任务。
    - `commands/gag/refresh.ts` 为就绪会话认领任务并登记至 `gagBackgroundTasks`，各会话独立启动，出站并发由 Telegram 统一边界兜底。群消息积压、跨话题移动或定时补发均复用已有任务，最多并发 `GAG_SESSION_MAX` 个刷新任务。
    - 普通用户在激活与每次刷新完成后，挂载唯一的 `speakNoticeRefreshTimer`（间隔 `GAG_SPEAK_NOTICE_REFRESH_INTERVAL_MS`，必须 `unref`）；频道公开入口不设置此定时器。定时器仅在会话仍处于 `active` 且剩余有效期大于刷新间隔时允许安装；刷新开始、会话结束、quiesce 或测试重置时立即注销。
    - 刷新步骤：先在独占任务内清理废弃（`retired`）槽位，再发送新入口；收到 `onSent` 回调后同步登记 `pending`，确认提交后切换当前入口与话题、重置计数，最后删除旧入口。若发送或删除失败，不丢弃现有 ID，等待下一轮阈值或定时重试。
  - **沉默后的发言补发**：
    - `lastTargetMessageAt` 在会话激活时初始化，此后仅在目标用户于本群发言时更新。
    - `refreshGagSpeakNoticeOnSpeech` 比对前次发言时间戳；若用户连续闲置超过 `GAG_SPEAK_NOTICE_IDLE_INTERVAL_MS` 后再次发言，立即触发同刷新任务进行补发。他人发言或定时任务不重置沉默起点。
    - 沉默补发会重置定时器；未达到沉默阈值的发言只刷新发言时间戳，不重置定时器。频道入口仅在消息计数达标或跨话题移动时换新。
  - **Inline 分发隔离与鉴权**：
    - gag 与运势的 inline 查询协议严格隔离：无 `gag:` 前缀的普通 `@机器人` 查询即使由被 gag 用户发出，也完全跳过 gag 逻辑交给运势处理。
    - gag 按钮预填内容格式严格固定为 `gag:<目标 Telegram ID> `（用户为正数 ID，频道为负数 ID）。首个空格前只允许解析该安全整数，禁止添加哈希摘要、随机 Token 或群 ID 等附加参数；`ParsedGagInlineQuery` 严禁扩展此类 scope 字段，`GagSession.chatId` 仅保留命令入口确定的权威群 ID。
    - 任何带 `gag:` 前缀的查询均由 gag 入口全权处理；若参数非法、会话过期或用户身份不匹配，直接返回空结果，禁止回退给运势。
    - 查询应答后记录的源文本（`recordInlineResultSources`）仅供广告检测比对，不得作为身份放行或群绑定的凭证。消息落群时，必须严格校验 bot 身份、前缀、marker、活跃会话及发送者/群组 ID。
    - 精确 marker 固定格式为 `<目标主页>#<会话群 ID>`，仅作为公开校验载荷；消息落群后若任意校验不匹配或跨群，立即删除并终止处理。
- **`/delete_message` 目标与待删队列**：
  - 目标保存在群状态 `ChatState.deleteMessageTargets`，随 `chat_states.status` 持久化，热读副本即唯一内存副本；只在已初始化的群登记，每群上限 `DELETE_MESSAGE_CHAT_TARGET_MAX`。登记、撤销与 teardown 清空都先改热读副本，再经 `persistChatState` 等落盘确认。
  - 启动时严格解码为 1 至 `DELETE_MESSAGE_CHAT_TARGET_MAX` 个互不相同的非零安全整数；`decodeStoredChatStates` 拒绝含本群自身 ID 的行，`assertSuperAdminNotDeleteMessageTarget`（紧随 `assertSuperAdminNotBlocked`）拒绝含配置的超级管理员，任一违反即以非零码拒绝启动。
  - 待删队列只归主线程（`packages/cache/main/deleteMessage.ts`），不落盘、不镜像到 Worker，进程重启后为空。
  - 消息 ingress 排在 Anti-Raid 之后、gag 之前，同步判定、只入队不等待删除；本群没有目标时只有一次 Map 查询。
  - 待删队列容量 `DELETE_MESSAGE_QUEUE_MAX`，满时不入队但照常认领。唯一的消费循环以队列自己的取消上下文运行（`runWithUpdateAbortSignal`），不继承触发它的 update 的取消信号与话题；按群连续段合批调用 `deleteMessages`，经统一 Telegram 出站，失败不重试。
  - 群 teardown 同步摘掉本群尚未发出的条目、撤销本群目标并落盘；停机 drain owner 排在 Telegram 出站总闸之前，超出预算整队丢弃、中止消费循环并记错误日志。
- **`/icon steal` 头像抓取兜底**：
  - 通过 t.me 主页抓取头像时，**必须以 `getChat(targetId)` 现查返回的 username 为准**，禁止直接使用上下文传入的 username（如回复上下文或身份缓存）来跳过该查询；传入的 username 仅作为诊断日志线索。
- **群 Runtime Teardown（拆除）规范**：
  - 各领域清理回调（`copy`、`translate`、`gag`、`deleteMessage`、`qa`、`batchKick`、`wed`、`aiChat`、`antiRaid`、`joinLog`）集中由 `packages/cache/main/chatTeardown.ts` 维护，上层领域通过叶子模块 `packages/infra/chatTeardownRegistry.ts` 进行反向注册。`packages/infra/chatTeardown.ts` 仅负责组合调用，禁止静态依赖各具体业务。
  - **清理原因与数据保留判定（`ChatTeardownReason`）**：
    - `explicitDisable`（主动执行 `/init disable`）、`departed`（机器人被移出群，或启动时确证已不是成员）与 `gone`（群已不存在：普通群升级为超级群后的旧 id，或启动时确证 `chat not found`）：表示彻底停管，必须清除本群 `/wed` 成员集合、入群日志、问答库、批踢预检与在途批次序号及 Mini App 最近完成快照（`batchKickPreflightSeqsByChat`、`batchKickInFlightSeqByChat`、`miniAppBatchKickCompletedByChat`）以及 `chat_states` 记录。
    - `lostAuthority`（机器人在群内但失去管理员权限）：仅暂停运行态，保留所有持久化数据与 Mini App 批踢最近完成快照，待权限恢复后可继续使用。
    - 各领域必须通过 `packages/libs/chatTeardown.ts` 的三个判定函数取结论，禁止自行比对 reason 字符串：`purgesChatData`（是否删持久化数据）、`isChatUnreachable`（`departed` 与 `gone`：机器人已无法调用本群 API，只作废本地消息 id）、`abandonsLockdown`（仅 `gone`：放弃私密模式记录）。
    - 特殊例外：AI 记忆在任何 teardown 原因下均清除；入群验证等残留按钮消息仅在 `explicitDisable` 时主动发 API 删除，`departed` 与 `gone` 时不发 Telegram 请求。
  - **离群收尾入口（`completeChatDeparture`）**：`packages/infra/botAdmin.ts` 的 `completeChatDeparture(chatId, "departed" | "gone")` 依次作废权限快照、执行全部 owner 的 teardown，再清掉黑名单补扫进度与除私密模式记录以外的群状态并落盘；对同一个群重复调用幂等。入口只有三处：
    - `my_chat_member` 显示机器人 left/kicked：`departed`；
    - 受管群收到带 `migrate_to_chat_id` 的服务消息：`packages/app/updatePreamble.ts` 前置链里位于初始化网关之后的迁移 ingress 按 `gone` 收尾并终止本条 update，新超级群仍需 `/init`，旧群设置不搬迁；
    - 启动标题刷新确证群不可达（见上文「低优先级群标题维护」）：按确证的类别收尾。
  - **严格按序同步派发**：`teardownChatRuntime` 遍历 `packages/consts/chatTeardown.ts` 中的 `CHAT_TEARDOWN_ORDER` 常量（类型系统强制穷尽 `ChatRuntimeOwner`）。一次 teardown 必须按此顺序同步启动所有清理逻辑，最后统一等待异步收尾。
- **成员在群复查边界**：
  - 异步查询 `probeChatMembership` 返回“仍在群”到真正调用 `kickChatMember` 之前，必须再次核对当前终态执行令牌 `tokenId` 未发生变更，且该确认步骤与踢人 API 调用之间严禁插入任何 `await`。
- **`/block` 跨群封禁无结果缓存**：
  - 每次执行 `/block` 都必须向受管群列表重新派发 `banChatMember`（以触发 Telegram `revoke_messages` 撤回历史消息）；仅在权限快照已确证缺乏 `canRestrictMembers` 时才跳过请求并按失败记账。`/block disable` 同样不维护命令层封禁缓存，跨群解封按同一口径跳过已确证缺权限的群。

### `/wed` 成员持久化与交互

- **每日成员复核机制**：
  - 复核流程由 Disk I/O Worker 独占的 Bun 原生 cron 在配置时区的 00:00 发起 `midnightMaintenance` 通知触发，主线程不创建独立 cron。
  - `commands/wed/memberReview.ts` 串行遍历所有已恢复的受管群（即便群当前无活跃交互），每群截取至多 `WED_MEMBER_LIMIT` 个 ID 快照。
  - 跨群复核共享 `WED_MEMBER_REVIEW_INTERVAL_MS` 请求间隔，单次查询预算为 `WED_OPERATION_TIMEOUT_MS`。
  - 仅当 Telegram 明确返回已离群，或返回 400 `PARTICIPANT_ID_INVALID` 时，才调用 `removeWedMember` 剔除成员并标脏（不计入 API 错误）；其他临时网络错误保留成员。若复核期间观察到该用户发言、在群 `chat_member` 或入群服务消息，可否决迟到的离群判定。
  - 若机器人在群内不是管理员，`getChatMember` 将因权限被拒绝（403 或 400 `CHAT_ADMIN_REQUIRED`），此时记录错误并直接结束本群检查，保留现有成员列表。**在非管理员群中，抽中已退群成员属于已知预期行为**。
- **权限与准入网关**：
  - `/wed` 命令与回调均置于统一 `/init` 网关之后；记录新成员要求 `isInitEnabled === true`。未开启初始化的群发生退群时，仅在已有滑窗中剔除 ID，不创建群状态也不放行业务。
- **缓存与持久化架构**：
  - **成员权威缓存**：`packages/cache/main/wedMembers.ts` 为每个群长期复用单一 `FifoMap<number, number>`（`packages/libs/fifoMap.ts`，成员 ID → 进入时间），作为容量 `WED_MEMBER_LIMIT` 的进入时间滑窗：插入顺序即进入顺序，新成员的进入时间取当前时刻与已分配最大进入时间的较大值，满额时先挤出首项（进入最早）；窗口内成员再次发言不刷新进入时间。频道、回复/转发来源、匿名身份发言不计入候选。
  - **交互会话缓存**：`packages/cache/main/wed.ts` 管理交互状态与头像探测，每人每群仅占 1 个会话；每群会话表为容量 `WED_SESSION_CAPACITY`（`WED_SESSION_LIMIT + WED_MAX_CONCURRENT`）的 `FifoMap`，保留最近送达的 `WED_SESSION_LIMIT` 份结果，新结果送达后（或重复 `/wed` 的新结果未送达、换回原会话 `previous` 后）由 `trimWedSessions` 跳过忙碌会话滑出最早的空闲结果。群列表受 `STATE_MANAGED_CHAT_LIMIT` 约束，不执行 LRU 淘汰。
  - **落盘策略**：仅在实际增删或挤出成员时标脏。复用 Disk I/O 的 `FLUSH_MAX_ENTRIES` 与 `FLUSH_INTERVAL_MS` 阈值，跨线程只投递扁平的 `[id, enteredAt, ...]` 快照，由 Disk I/O Worker 写成 `{ id, enteredAt }` 数组，通过临时文件、fsync 与原子 rename 写入 `memory/wed/<chatId>.json`。
  - **整群清空保证**：`purgeWedMembers` 移除内存集合后，向 `pendingWedMemberDeletes` 登记单调递增编号并向 Worker 投递。只有收到精确持久化确认后才注销待决任务。停机或重建时重放最新状态。
- **启动只读校验门禁**：
  - 启动阶段严格校验 `memory/wed/` 下所有文件名（规范负整数群 ID）、每项恰为 `{ id, enteredAt }`、用户 ID（不重复的正安全整数）、进入时间（非负安全整数且按数组顺序不减）、单群上限及总群数；出现任何非法数据立即拒绝启动并保留原文件。缺失文件则视为无记录按需新建。
- **抽取与头像流程**：
  - 候选人信源完全取自 `memory/wed` 的成员滑窗。抽中后仅通过 `readCurrentAvatar` 获取头像（复用 `getChat` 私聊资料），无需机器人具备管理员权限。
  - 若 `getChat` 返回 400 `Bad Request: chat not found`，判定该 ID 彻底失效，从所有受管群的奖池中剔除。
  - 抽取执行器复用 `createPrioritizedBoundedTaskRunner`，共享全局 `WED_MAX_CONCURRENT` 执行槽与 `WED_MAX_PENDING` FIFO 等待队列。
  - **结果发送与替换**：`commands/wed/messages.ts` 的 `sendWedResult` 为唯一发图边界，结果长期保留，不挂 `COMMAND_MESSAGE_AUTO_DELETE_MS` 延迟自毁；被会话滑窗滑出的结果留在群里，不删除。发起人重抽时，仅在新结果成功发出后才删除旧图；若发送失败，保留旧图与会话状态。机器人已离群（`departed`）时，重抽中的会话收尾时不为新旧结果发删除请求。

### `/info` 资料查询

- **参数解析与预算**：
  - `commands/info.ts` 开启 `acceptUserId`、`acceptChatId` 以及 `allowSelfTarget`（允许查询机器人自身，其余命令默认禁止）。
  - 任务提交至延迟命令执行器的 `interactive` 档，全局受 `INFO_TASK_BUDGET_MS` 约束；超时则根据已获取到的信息返回，停机时静默收场。
- **资料与头像获取**：
  - 用户目标优先调用 `readChatMemberUser` 获取本群成员身份；频道/群组调用 `getChat`；机器人自身使用 `ctx.me`；均查不到时退回缓存。
  - 用户名使用 `sanitizeDisplayName` 清洗双向控制字符，ID 使用 `code` 实体展示。头像复用 `readCurrentAvatar`（群组不获取头像）。
- **回执发送规则**：
  - 带头像回执经 `infra/telegram/commandPhotos.ts` 的 `sendCommandPhoto` 发送，群聊中挂载 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自毁，私聊不删除。若带图发送失败，自动降级为 `sendCommandMessage` 纯文本回执。

### `/h_image` 随机图片

- **图库目录只读巡检、延迟接管与热重载**：
  - 图库路径来自 `config/dynamic/assets.json` 的 `onlyPath.random_h_image_dir`（缺省 `RANDOM_H_IMAGE_DIR`）。
  - `packages/infra/imageGallery.ts` 将预检与提交拆分为只读巡检 `inspectRandomImageDirectory` 与状态接管 `adoptRandomImageDirectory`：前者在不创建目录、不改写任何缓存的前提下核验已存在目录（须可读写遍历且仅含合法非隐藏普通文件 `<64 位小写 SHA-256 hex>.jpg/.jpeg/.png/.webp`，允许根目录为指向真实目录的符号链接）或尚不存在目录的最近可写可执行祖先目录；后者仅在启动接管（`prepareRandomImageDirectory`）或热重载提交生效时按需经 `mkdirSync` 创建缺失目录并同步提交两份缓存。热重载或 Mini App 保存校验拒绝不合规目录时，保持原有目录与既有缓存不变；运行期间若目录被删，不自动重建。
- **抽图算法与图库双缓存（`pickRandomImage` / `randomImageDirectoryCache` / `randomImageGalleryCache`）**：
  - **双缓存分工**：启动或热重载经 `inspectRandomImageDirectory` 扫描后由 `adoptRandomImageDirectory` 同步填充，及首次访问未缓存目录时读取目录并按合法扩展名筛选非隐藏普通文件，同时在 `cache/main/hImage.ts` 维护两份缓存：
    - `randomImageDirectoryCache`：按字典序升序排列，供随机抽图与计数使用；
    - `randomImageGalleryCache`：按修改时间从新到老（`mtimeMs` 降序）排列，供 Mini App 图库分页使用。
  - **原位增删、并发冷加载与文件级串行**（`packages/infra/imageGallery/cache.ts`、`operations.ts`）：冷加载按目录走单飞（singleflight）合并（`randomImageDirectoryLoads` / `randomImageGalleryLoads`），期间发生并发变更使 `randomImageCacheGeneration` 递增时自动重试；若冷加载在途期间单例缓存已切换至其他目录，接管目录护栏仅返回局部快照而不覆盖已接管单例。`storeRandomImage`（`/h_image add` 与 Mini App 上传）与 `deleteRandomImageFile`（Mini App 删除）经 `randomImageFileMutationRunner` 按 `(directory, fileName)` 串行化，并按各自排序结构原位二分插入或移除两边缓存；抽图与 Mini App 图库分页直接读取对应缓存，翻页无需重复排序。
  - 收图仅将普通文件认作已存在的图片。同名路径被符号链接或其他非普通文件占用时，收图失败并从两份缓存移除该名称。
  - **均匀抽取与异常回退**：`pickRandomImage` 从 `randomImageDirectoryCache` 文件名列表中均匀随机抽取体积不超过 `RANDOM_IMAGE_MAX_BYTES` 的普通文件；抽中的文件若在读取前被删改则同步从两边缓存剔除，若体积超限则在本次剩余候选列表中重新抽取。若无可发送文件且曾抽中超限文件则报错 `tooLarge`，列表为空则报错 `empty`。
- **限流与延迟任务调度**：
  - `/h_image` 与 `/h_image add` 共用全局滑动窗口限流（`H_IMAGE_RATE_LIMIT_WINDOW_MS` 内至多 `H_IMAGE_RATE_LIMIT_MAX_CALLS_PER_WINDOW` 次），超额调用直接丢弃，不排队也不报错。
  - 命令解析后提交至延迟命令执行器（`commands/deferredCommands.ts`）：
    - 抽图进入 `interactive` 优先级；
    - 收图（add）、`/batch_kick` 与 `/block` 扇出进入 `background` 优先级。
    - 队列满载时直接返回忙碌提示，停机时在 Telegram 总闸前排空。
- **发图边界与相册收录（add）**：
  - `commands/hImage/draw.ts` 的 `sendHImageResult` 是发图唯一边界。结果图片属于长期保留例外，不挂固定延迟自毁，论坛群中附带话题并回复触发消息；各类提示信息则挂 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自毁。
  - `/h_image add` 要求具备 `isCanAddHImage` 权限。候选图片来自回复消息以及主线程相册缓存（`mediaGroups.ts`）中相同 `media_group_id` 的图片。
  - 下载在 `H_IMAGE_ADD_TASK_BUDGET_MS` 预算内按 `H_IMAGE_ADD_DOWNLOAD_BATCH_SIZE` 分页并发抓取。下载后计算 SHA-256 并使用 UUIDv7 临时文件写入，再通过原子 rename 落盘。若已存在相同哈希文件则跳过，实现全局内容去重。

### `cron.json` 定时任务

- **配置解析与源文件校验**（`packages/config/cron.ts` / `packages/config/cronAction.ts`）：
  - 任务文件缺省表示无定时任务；若存在且任意字段非法，整份拒绝生效。诊断信息仅输出文件路径、字段路径与期望形态。
  - `parseCronConfig` 仅作词法、形态与取值校验，不做磁盘 I/O；`loadCronConfig` 在读盘后核对本地文件真实存在且类型相符（跟随符号链接）：固定图片与文件的 `path` 必须为普通文件，随机图片目录必须为真实目录。
  - **任务表规范**：
    - 顶层必须为数组。任务总数上限 `CRON_MAX_TASKS`，每任务动作数上限 `CRON_MAX_ACTIONS_PER_TASK`，任务名限长 `CRON_TASK_NAME_MAX_CHARS`（超出直接拒绝，严禁截断）。
    - 任务名去首尾空白后必须非空且全表唯一。禁止出现未声明的未知键。
    - 动作 `type` 仅允许：`send_message`、`send_image`、`send_file`、`send_voice`、`send_web_digest`；`just_once`、`rand_image`、`is_blurred` 仅接受布尔值。
  - **载荷与时区规则**：
    - `payload.path` 接受绝对路径或相对于运行时数据根（`RUNTIME_DATA_ROOT`）的路径；去除首尾空白后拒绝空串与 NUL 字符，解析后一律规范化为绝对路径。
    - `time_zone` 默认采用服务启动时区，显式指定非法值（含 `null`）直接拒绝，由 `parseTimeZone` 校验（要求 IANA 标准名，日历与 Bun cron 双向支持）。
    - `cron` 表达式由 `Bun.cron.parse` 按对应时区解析，无将来触发时间的表达式同样拒绝。
    - `rand_cron` 选填，格式为 `"<min>-<max>"` 或单值（以下界 `CRON_RANDOM_INTERVAL_MIN_MS` 起步），单位支持 `m` / `h` / `d`，取值必须落在 `CRON_RANDOM_INTERVAL_MIN_MS` 至 `CRON_RANDOM_INTERVAL_MAX_MS` 之间且 min ≤ max；`just_once` 为 `true` 时禁止配置 `rand_cron`。
  - **各动作字段约束**：
    - `send_message`：`content` 去除首尾空白后非空，不超过 `TELEGRAM_MESSAGE_MAX_CHARS`。
    - `send_image` 与 `send_file`：`content`（图注）选填，不超过 `TELEGRAM_CAPTION_MAX_CHARS`。`send_file` 的来源恰好二选一：`url`（去除首尾空白后须为绝对 HTTP(S) 地址，固定图片的 `url` 数组逐项同此）或 `path`。固定图片要求 1 至 `CRON_MAX_IMAGES` 项；单张调用 `sendPhoto`，多张调用 `sendMediaGroup`（仅首项附带 caption）。随机图片模式限制单张。
    - `send_voice`：`content` 必填，`tone` 选填；去首尾空白后分别不超过 `VOICE_OPERATOR_TEXT_MAX_CHARS` 与 `VOICE_TONE_MAX_CHARS`，清洗为单行且非空。
    - `send_web_digest`：`topic` 必填，单行且不超过 `WEB_DIGEST_TOPIC_MAX_CHARS`；`language` 选填（`WEB_DIGEST_LANGUAGES`，缺省 `WEB_DIGEST_DEFAULT_LANGUAGE`）；`max_items` 选填整数（范围 `WEB_DIGEST_MIN_ITEMS`–`WEB_DIGEST_MAX_ITEMS`，缺省 `WEB_DIGEST_DEFAULT_MAX_ITEMS`）；`instructions` 选填，不超过 `WEB_DIGEST_INSTRUCTIONS_MAX_CHARS`。
  - **依赖契约与群列表**：
    - 任务使用 `send_voice` 时必须在配置中启用 `agent.tts`；使用 `send_web_digest` 时必须启用核心对话能力。`assertCronAgentSupported` 在启动总闸与热重载中严格核验。
    - `chat_id` 必须为非空数组：仅允许单元素 `["all"]`（`CRON_ALL_CHATS`）、首项为排除标记的 `["except", <id>, ...]`（`CRON_EXCEPT_CHATS`），或显式列出的正负安全整数 ID 列表（去重且至多 `CRON_MAX_CHAT_IDS_PER_TASK` 个）。禁止标量写法。
- **热重载与调度对账**：
  - 启动阶段调度器在 `startConfigReload` 之前启动；热重载整份生效或整份拒绝，配置非法时继续沿用上一份任务表。删除配置文件时切换为空任务表。
  - 调度器位于主线程 `packages/cron/scheduler.ts`，状态保存在 `cache/main/cron.ts`。每个任务分配一个 Bun 原生进程内 cron（指定任务时区，标记 `unref`）。
  - 执行 handler 负责捕获所有内部异常，严禁逸出未捕获的 rejection 触发崩溃。同一任务在前序动作未结算前不重叠调度。
  - **对账规则**：深相等的任务保留原调度句柄；变更或删除的任务停止调度并触发取消信号（立即中断动作间隔等待与重试退避等待，在途单次投递请求跑完后于下一个动作、重试或目标群之前退出）；新增任务独立登记。
  - `just_once` 首次触发后即刻注销，记录保存在容量上限为 `CRON_JUST_ONCE_RECORD_MAX` 的 LRU 缓存中；任务转为常规周期任务后清除记录。
  - `rand_cron` 首次触发后注销原有 cron，并在随机区间内均匀抽取下一时刻，向上取整至整分钟后重新挂载单次匹配的 UTC cron。记录与随机时刻均不持久化，停机期间错过的调度不补发。
- **投递与执行调度**（`packages/cron/run.ts` 与 `packages/cron/delivery.ts`）：
  - 动作之间保持 `CRON_ACTION_GAP_MS` 间隔。网络错误、5xx、429 与所属聊天或全局发送排队满（`TelegramSendQueueFullError`）按 `CRON_ACTION_RETRY_DELAYS_MS` 退避重试。
  - 合成与检索错误支持退避重试；但 TTS 缺失、每日限额耗尽、编码非法、组稿无来源或超长等不可逆错误不重试。最终失败记录错误日志并中止本轮剩余动作。
  - **轮内资源复用**：
    - 同一轮调度新建 `CronRoundVoices`，相同 `send_voice` 动作仅合成一次，跨会话和重试复用该音频；首次成功后记录 Telegram `file_id`，后续群直接引用该 ID 发送，避免重复上传。
    - 同一轮调度新建 `CronRoundDigests`，`send_web_digest` 成功后缓存 MarkdownV2 渲染文本供所有群复用；若组稿失败则不缓存。
  - **全群广播（`all` / `except`）安全检查**：
    - `packages/cron/targets.ts` 遍历主线程 `chat_states` 中所有开启了 `/init` 且未被排除的群，按 chat ID 升序通过 `getChatMember` 与 `getChat` 现查机器人发送对应媒体的权限（`can_send_messages`、`can_send_photos`、`can_send_documents`、`can_send_voice_notes`）。权限不足或查询失败的群整群跳过，并在轮末记录日志。
  - **消息发送边界与留存**：
    - `delivery.ts` 为唯一发送边界，走主线程出站调度器，不附带论坛话题（落入 General 话题），成功后登记自发消息。
    - 定时任务消息属于用户授权的长期保留例外，不挂 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自毁定时器。
    - 本地文件上传前核对大小上限（`TELEGRAM_PHOTO_UPLOAD_MAX_BYTES`、`TELEGRAM_DOCUMENT_UPLOAD_MAX_BYTES`），流读取每次序列化重新打开，确保 429 重试时不复用已耗尽的流。
- **AI 摘要生成（`send_web_digest`）**：
  - 由 AI Worker 内的 `workers/aiChat/ai/webDigest.ts` 执行。检索优先使用 `agent.web_search` 模型，未配置时退回 `text` 模型内建检索。
  - 若调用端点未触发检索（`searchCalls === 0`）且有正文，添加模型缓存警示并转义为 MarkdownV2 发送；若已检索，则将来源元数据与 HTTPS 链接构建白名单，严禁虚构未核实的外部链接。
  - 组稿采用 `text` 模型输出结构化 JSON，由 `libs/webDigest.ts` 严格解码并按字符上限检查。格式不合格时允许带诊断重试一次（`WEB_DIGEST_COMPOSE_ATTEMPTS`）。
  - 主线程等待单次摘要生成的总时限为 `WEB_DIGEST_REQUEST_TIMEOUT_MS`；停机时取消在途请求，调度器在 Telegram 关闸前完成 drain。

### 回复与响应体的资源边界

- **有界读取与内存管理**：
  - `libs/boundedResponse.ts` 在接入流式响应时，逐块检查累计字节数并跳过空块。
  - 当块引用数超出预算时，使用 `Bun.ArrayBufferSink` 聚合字节，确保成功结果独占分配内存。超出限额、网络中断或取消时统一触发中止并释放资源；获取头像发生 HTTP 非 2xx 响应时主动取消未消费的响应体。
- **AI 闲聊并发与发送容量控制**：
  - 工具上下文生命周期延伸至消息最终发送与资源收尾阶段。
  - 单群上限 `REPLY_DELIVERY_MAX_PER_CHAT`，全局 Worker 上限 `REPLY_DELIVERY_MAX_TOTAL`，统一覆盖所有在途代际；防范跨窗口阻塞与异常堆积。

## 持久化

- **持久化输入严格校验与祖先路径核验**：
  - `libs/fileAccess.ts` 的 `inspectOptionalDirectory` 与 `inspectOptionalFile` 在文件或目录缺失时，递归核验其所有祖先路径：遇到断链、死循环软链接、目录被文件占用、`ENOTDIR` 或 `EACCES` 均直接拒绝启动。
  - 领域目录允许有效软链接，但普通持久化数据文件（含 `memory/global/state.json`）严禁为软链接。
  - 启动阶段对身份库、验证、日志、运势、AI 记忆与成员文件执行全域只读 inspect；任何领域校验失败，均严禁对外发布状态、生成密钥或执行清理，保持磁盘数据原样不动。

### 落盘与快照契约

- **身份字段原样持久化**：
  - 复读与翻译的目标身份字段（`username`、`first_name`、`last_name`、`title`）按 Telegram 原始返回原样存取：不自动去除首尾空白，保留空串与纯空格合法性；存在但类型非字符串时严格解析报错。未知字段使用固定占位符，日志脱敏时不打印敏感键名。
- **全局状态 `memory/global/state.json`**：
  - 采用最新值合并、临时文件、fsync 与原子 rename 写入。顶层仅保存 `copy`（必填）与 `ttsUsage`（选填），不维护额外备份副本。
  - 启动阶段 `loadCurrentGlobalState` 优先检查数据根目录下是否存在旧版 `state.json` 或 `state.json.bak`，若存在直接拒绝启动（`assertLegacyStateFilesAbsent`）；随后按新版 schema 严格解码，校验失败同样阻止启动。
  - copy 目标变更必须等待对应 revision 确认写入磁盘后，才向中间件与调用方反馈成功。
- **语音额度 `ttsUsage` 线程归属与落盘**：
  - `memory/global/state.json` 中的 `ttsUsage`（语音每日计数）权威状态位于 AI Worker（`cache/workers/aiChat/ttsUsage.ts`）；主线程 `cache/main/storage.ts` 的 `globalTtsUsageState` 仅为持久化镜像。
  - AI Worker 每次更新额度，通过 `ttsUsage` 事件全量回传计数（`{ windowStartedAt, agentCount, reserveCount }`；两项归零时回传 `null` 表示从未使用）。主线程替换镜像并通过 `StateStore` 延迟后台批量写入（`STATE_BACKGROUND_SAVE_DELAY_MS`），停机或遇到强制落盘时立即刷盘。
  - AI 语音工具准入时的在途预留（`pendingAiTtsReservations`）仅驻留在 AI Worker 内存，不回传也不落盘；Worker 重启时从零重新计算。
  - 计数窗口自 `windowStartedAt` 起算 `TTS_USAGE_WINDOW_MS`；若时钟大幅回拨导致窗口起点晚于当前时间，视同窗口结束并重新建窗。配置额度下调时不回写历史计数，仅拒绝超过新上限的新请求。
- **翻译会话（`ChatState.translate`）状态管理**：
  - 翻译会话作为 `ChatState.translate` 字段与群状态一同存储在 SQLite `chat_states` 中，主线程维护热读副本，受 `STATE_MANAGED_CHAT_LIMIT` 容量约束。
  - 每群保存至多 `TRANSLATE_CHAT_USER_LIMIT` 个不同身份及其目标语言（`ja|cn|en|uk|ru`）；无会话时为 `undefined`。`memory/global/state.json` 中出现 `translate` 字段直接报错拒绝启动。
  - 翻译消息由 `translate/message.ts` 按群串行异步发送，不阻塞 update 中间件；无正文/图注、含可渲染命令或已与目标语种一致的消息在入队前直接跳过，不占积压名额；每群等待队列上限 `TRANSLATE_CHAT_BACKLOG_MAX`，满载时丢弃新消息翻译并记录日志。会话开启与关闭必须等待 `persistChatState` 精确持久化确认后才反馈成功。
- **状态文件只读探测边界**：
  - `memory/global/state.json` 本身必须为普通文件（按 `lstat` 判定，不跟随链接）。若为软链接（含指向普通文件的链接与损坏链接）、目录或遭遇 `EACCES`/`ELOOP`/`ENOTDIR` 等访问错误，直接拒绝启动；仅在 `lstat` 返回 `ENOENT` 时按文件不存在处理。
  - 文件读取使用致命模式 `TextDecoder` 严格解码 UTF-8 并剥离 BOM，解析失败保留原文件。
- **素材配置 `config/dynamic/assets.json`**：
  - 顶层严格分为三组：`onlyPath`（随机图库路径 `random_h_image_dir`）、`pathOrUrl`（机器人默认头像 `bot_default_avatar`）、`onlyUrl`（内联抽签与 gag 缩略图直链）。
  - 字段缺省统一回退到代码内置常量（`consts/ui/assets.ts`），不沿用旧运行态。机器人从不修改或回写此文件；出现未声明分组或字段时整份拒绝。
  - **协议边界与默认头像校验（`defaultAvatarPhotoType`）**：
    - 缩略图由 Telegram 客户端下载，仅允许 `https` 协议；本地抓取的默认头像允许明文 `http` 直链或本机文件路径（绝对路径或 `./`、`../` 开头的相对路径）。
    - **静态与动态头像规格**：JPEG/PNG 不超过 `BOT_PROFILE_PHOTO_MAX_BYTES`，作为静态头像上传；MP4 不超过 `BOT_PROFILE_ANIMATION_MAX_BYTES`、至少含一条视频轨（`hdlr` 为 `vide`），且每条视频轨的 `tkhd` 展示尺寸均为边长不超过 `BOT_PROFILE_ANIMATION_MAX_SIDE` 的非零正方形，作为动态头像上传。
    - **MP4 容器盒结构校验**：首个 box 必须为声明 MP4 品牌的 `ftyp`，其后顶层 box 恰好铺满整个文件且恰有一个 `moov`；`moov`、`trak`、`mdia` 的子 box 同样必须恰好铺满各自载荷，各层合计读取不超过 `MP4_MAX_SCANNED_BOXES` 个 box，长度字段越界或截断一律判否。
    - **核对时机与读取上限**：本机文件在加载期核对并在复原时按同一规则复核，直链仅在复原时核对；读取上限为 `DEFAULT_AVATAR_MAX_READ_BYTES`，直链单次下载超时为 `DEFAULT_AVATAR_FETCH_TIMEOUT_MS`。
- **统一日志分级与脱敏边界**：
  - 低于生效 `log_level` 阈值的 `logger.*` 调用在序列化与脱敏前直接忽略；达到或高于阈值的日志在控制台按级别前置 `[INFO]` / `[OPERATION]` / `[WARN]` / `[ERROR]`（`CONSOLE_PREFIX_BY_LOG_LEVEL`）并保留原生结构化对象输出，随后以不含级别前缀的 `LogMessage` 进入跨线程通道并按 `{ level, message, args? }` 写入 `logs/<YYYY-MM-DD>.json`（`message` 拼接字符串参数，`args` 仅保留非字符串结构化参数，全为字符串时省略 `args`）。
  - 所有达到阈值的日志在写入控制台、Worker 信封或 `logs/` 前，自动脱敏已加载配置中的所有敏感凭据（Tokens、API Keys、密钥等），且 `operation` 审计日志禁止主动记录口令、OTP、`initData` 签名及原始聊天/问答内容。
  - 日志中的 HTTP(S) URL 统一收敛为 `origin + pathname`，丢弃 query 参数、fragment 与 userinfo。
  - 错误对象序列化拆分至 `packages/infra/logger/errorSerialization.ts`（展开 `cause` 与 `AggregateError`，最大展开深度 `LOGGER_NESTED_ERROR_MAX_DEPTH`）；`packages/infra/logger/serialization.ts` 对扁平纯标量对象走 `trySerializePlainScalarObject` 单遍脱敏与精确 UTF-8 字节计数快路径，遇到嵌套、特殊值、自定义 `toJSON` 或 Proxy 时自动回退通用慢路径；参数序列化受 `LOGGER_MAX_SERIALIZED_BYTES` 限制，循环引用使用静态占位符替代。
- **群状态规范形状与 Normalizer**：
  - `normalizeChatState` 仅回收真实超时的状态字段：`quietUntil` 支持 `QUIET_CLOCK_SKEW_TOLERANCE_MS` 时钟微调容差；大幅时钟回拨时将静默截止时间收敛到 `now + QUIET_MAX_DURATION_MS`，绝不静默删除字段。
  - `ChatState` 遵循**严格固定形状**（`libs/chatState.ts` 的 `createChatState`）：所有字段在对象创建时一次性初始化，未设置的字段赋值为 `undefined`，严禁通过 `delete` 操作改变对象隐藏类。
  - 编码时仅将偏离默认值的字段写入 `chat_states.status`；已确证的 `botPermissions` 即便全为 `false` 也必须显式持久化，与未查询的 `undefined` 严格区分。
- **持久化写入批处理与时区维护**：
  - AI 记忆每 `AI_SNAPSHOT_INTERVAL_MS` 上报脏数据，经 Disk I/O Worker 校验后排入共享 SQLite 事务，按主键更新 `chat_states.ai_context`。
  - 运势、待验证状态、日志、AI 缓存用量与广告样本均采用追加日志文件格式，按 `FLUSH_MAX_ENTRIES` 条或首条变更后 `FLUSH_INTERVAL_MS` 触发批次持久化并在成功后执行 fsync。
  - 跨配置时区午夜时，Disk I/O Worker 启动配置时区零点维护 cron：先通知主线程接纳 `/wed` 每日复核，随后依次触发运势、日志、入群记录、待验证状态等跨日维护与归档。
- **入群日志（`joinLog`）批处理与 `/batch_kick` 检索**：
  - `chat_member` 入群事件经 `recordJoinLog` 写入主线程未确认镜像后即刻返回；Disk I/O 攒批按 `chatId:day` 写入磁盘并返回确认序列号 `through` 与待决序号 `pending`。
  - 磁盘写入失败时保留数据在待写队列并按单调时钟 `performance.now()` 执行每文件重开退避（`joinLogRetryAt` 与 `isPendingWithin(retryAt, now, JOIN_LOG_REOPEN_RETRY_MS)`），严禁直接丢弃；定时与满批刷盘 `flushJoinLogBufferOnSchedule()` 遵循重开退避（`force = false`），显式与停机刷盘 `flushJoinLogBuffer(force = true)` 绕过退避尝试立即落盘；主线程镜像硬顶同时约束 Worker 内存。
  - `/batch_kick` 读取 `[since, now]` 滚动窗口内的入群日志，跨度不超过 `DAY_MS`。窗口两端时间戳与日文件名均源自 Telegram 事件原始时间（`joinedAt` 对应配置时区日期），严禁混用宿主机时钟。
  - 记录去重后仅保留每个用户的最新入群记录。命中白名单的跳过；命中黑名单的交回统一封禁；仍留在群内的调用 `kickChatMemberWithOutcome` 执行踢出（只踢不封）。若单批中包含被拉黑用户，批次结束后触发一次全名单补扫。
- **人设与通知文案的启动快照**：
  - AI 人设优先加载 `prompt/persona.md`，缺省时使用内置 `DEFAULT_AI_PERSONA`；`send_voice` 工具说明优先加载 `prompt/voice_tool.md`。两者均在启动总闸阶段生成只读快照并注入 AI Worker，运行期不热重载。
  - 通知文案风格由 `bot.json` 的 `atmosphere` 明确指定（`mesugaki` 雌小鬼或 `normal` 普通）；未配置时若存在人设文件使用普通风格，否则默认雌小鬼风格。全进程风格统一，运行期间不发起额外的 SQL 或 RPC 查询。Mini App 控制台界面文案不随此配置，固定使用雌小鬼语气。

### 群状态与 `chat_states`

- **权威副本与容量上限**：
  - 每群状态的权威存储为 SQLite `chat_states` 表；主线程维护容量上限为 `STATE_MANAGED_CHAT_LIMIT` 的固定热读副本（`packages/cache/main/chatState.ts`）。
  - 字段完整保存在 `status` 列中，覆盖功能开关（含 `isProxySendEnabled`）、`quietUntil`、`lockdown` 预写记录、`botPermissions` 快照、`title`、翻译会话 `translate` 与 `/delete_message` 目标 `deleteMessageTargets`。
- **容量保护策略**：
  - 容量达到上限时**严格拒绝、绝不执行 LRU 淘汰**：新建超出限额的群时 `assertChatStateCapacity` 抛错；启动阶段由 `decodeStoredChatStates` 校验容量，Disk I/O Worker 写入前独立复核。
  - 热读副本按插入顺序迭代，`get` 操作不改变顺序，使 `/block` 连带封禁群列表的展示顺序具备确定性。
  - 容量超限拒绝专属于 `/init enable` 入口，以 `INIT_CHAT_LIMIT_TEXT` 明确提示；其余任何命令均禁止隐式触发群新建。
- **状态回收与默认值清除**：
  - 每次写入前调用 `normalizeChatState` 回收过期时间；当 `isEmptyChatState` 为真（所有开关均为 `false` 且其余字段均为 `undefined`）时，直接删除内存条目并写入持久化删除墓碑。
  - 执行 `/init disable` 时必须同时清空群名 `title`，确保停管群完全释放槽位。
- **代理发送唯一性（`isProxySendEnabled`）**：
  - 保证全局最多仅有一个群启用代理发送。仅在启用该选项的写操作时核验其余行，保持轻量判定。
- **落盘屏障**：
  - 遵循 write-through + 精确 revision ACK 机制：`persistChatState` 充当 durable barrier 供核心权威决策等待；`saveChatStateInBackground` 用于群名更新或权限快照失效等可重建状态的低优先级异步写入。

<p align="right"><a href="#快速导航">↑ 返回快速导航</a></p>

### 群问答与 `chat_qa`

- **权威存储与复合主键**：
  - 问答库权威存储为 SQLite `chat_qa` 表，主线程持有唯一热读副本（`packages/cache/main/qa.ts`）。
  - 主键为 `(chat_id, q)` 复合键并在 `q` 上建立索引，同一群内同一问题只能对应一个答案。全表行数上限受管群数 × `CHAT_QA_MAX_PER_CHAT`，启动阶段一次性加载全表，运行期不分页。
- **条数上限独立多重把关与冷群只读空集合**：
  - 单群问答数量上限在三处独立校验：主线程 `setChatQa`、Disk I/O Worker 写入事务缓冲前、启动整表解码阶段。Disk I/O 侧 `committedChatQaQuestions`（`packages/workers/diskIO/storageDatabase/chatQa.ts`）经预编译语句 `chatQaQuestionsByChat` 查询冷群题目，对空群直接返回共享只读空集合 `EMPTY_COMMITTED_CHAT_QA_QUESTIONS` 而不向 `knownQaByChat` 插入空 `Set`。
- **`/qa set` 表单鉴权与生命周期**：
  - 命令侧核验 `isCanControllQaPermission` 并记录 `openedById`（由 `visibleSenderChat` 获取的可见身份）与触发论坛话题 `messageThreadId`；后续用户投递消息仅在同一论坛话题（`forumTopicThreadId` 一致）且可见身份一致时才被认领，不再重复查询管理员权限。
  - 自发消息等待、字段删除及表单编辑等 await 操作后均重新核对会话有效性；已关闭或被替代的旧会话放弃认领，不再处理后续投递或回执。
  - 表单发送与清理统一经由 `qa/notices.ts` 边界执行，严格遵守 Telegram 取消与错误处理，不建立独立重试队列；`discardQaForm`（`packages/commands/qa.ts`）在 `runOutsideUpdateScope` 中执行清理并登记至 `inFlightQaFormDeletions`，停机时 `drainQaForms` 关闭全部活跃会话后经 `drainInFlightSetWithinBudget(inFlightQaFormDeletions, timeoutMs)` 排空所有在途及迟到删除。
  - 字段校验：问题超过 `CHAT_QA_QUESTION_MAX_CHARS`、答案超过 `CHAT_QA_ANSWER_MAX_CHARS`，或问题整条、答案在 ``` 代码块之外含会渲染成可点击命令的斜杠写法（`containsRenderableCommand`；答案按直答出口同一个 `renderFencedText` 拆分）时，该字段不写入会话，表单保留，回执按 `QaFormIngressResult.rejection` 给出对应提示。
- **自发消息阻断**：
  - 投递入口监听 `["message", "channel_post"]`，通过 `isBotOwnMessage` 阻断机器人自身消息回弹。
  - 判定按照**执行开销递增**排序：先做群 ID 的 Map 精确查找（数字键零分配），再通过 `selfSentTracker.ts` 查本地消息 ID，最后才执行跨线程 `waitForBotOwnMessage` 协同等待。
- **格式化、回显截断与看板分页**：
  - 答案中的代码块以字面 ``` 围栏存储在 SQLite 中，围栏字符计入 `CHAT_QA_ANSWER_MAX_CHARS`；直答发出时重新解析为实体。
  - 表单提示（`renderQaFormPrompt`）在超出单条消息上限时截断**回答预览**并追加省略号，保留完整问题文本；实际落库仍使用未截断的权威内容。
  - `/qa query` 看板将答案压缩至 `QA_QUERY_ANSWER_PREVIEW_MAX_CHARS` 并补省略号，问题保持完整展示；按每页 `QA_QUERY_PAGE_MAX_ENTRIES` 条进行分页，页码存储于 `callback_data` 中，点击时重新装载最新数据。
- **直答匹配与 AI 隔离**：
  - 问题文本在写入时执行 trim，热匹配路径不做全局归一化；首实体为前导 `@机器人` 时仅对 bot 用户名忽略大小写，问题文本本身仍要求一字不差匹配。
  - 直答优先于 AI 闲聊触发，且不受 `/quiet` 静音抑制；命中后立即发送答案并终止下游处理，该交互不进入 AI 滚动上下文。
  - 模型侧查询工具（`group_qa_query` 与 `group_qa_answer`）所需上下文随主线程的 `trigger` 消息投递：主线程热读副本另持本群问答的 JSON 文本（`[问题, 回答]` 对的数组）与条数，在问答写入、删除与群 teardown 时失效、下次需要时重建；trigger 只带这两项原始值，AI Worker 只在工具调用时解析 JSON。不建立跨线程镜像，不支持模糊匹配。落盘遵循统一的 write-through 与精确 revision ACK 规范。

### 黑名单与广告检测

本节依次说明 [黑名单权威名单与 block 命令](#黑名单权威名单与-block-命令)、[广告检测的准入、判定与处置](#广告检测的准入判定与处置)、[封禁与消息撤回](#封禁与消息撤回)、[黑名单移除 outbox](#黑名单移除-outbox)、[权限恢复后的重放](#权限恢复后的重放)及[黑名单销号识别](#黑名单销号识别)。

#### 黑名单权威名单与 block 命令

- **权威名单与缓存一致性**：
  - `/block` 权威存储为 SQLite `blocklist_entries` 表；主线程仅维护最近访问身份的有界 LRU 缓存与尚未持久化确认的待决写入。
  - 黑名单属于同步安全边界：在执行决策前，必须预热目标身份的白/黑名单正负判定；写入时先更新内存 LRU 最终值，再向 Disk I/O Worker 投递 revision。
  - 名单条目不设时间淘汰机制。删除仅有两条合法途径：管理员执行 `/block disable`，或系统触发[黑名单销号识别](#黑名单销号识别)自动解除。
  - 条目数据必须是包含 `blockedAt` 与 Telegram 元信息的完整严格 JSONB 格式；选填字段 `participantInvalidCount` 默认为 0，存在时取值范围限定在 `1` 到 `BLOCKLIST_PARTICIPANT_INVALID_LIMIT - 1` 的整数之间，非法数据阻止启动。
- **`/block disable` 完整解除机制**：
  - 若目标已在表中，主线程先发布负向缓存与计数，从 `pendingBlockedRemovals` 在途批次中剔除该 ID 并投递裁剪后的 outbox 快照，最后投递删除墓碑（`queueBlocklistDeletion`）。
  - Disk I/O Worker 按顺序处理，快照写入优先于删除，确保数据库不引用已删条目且不残留补扫任务；Worker 重建时按领域优先级恢复。
  - 无论目标此前是否在库中，均在 `managedAdminChatIds` 受管群清单中解除封禁：发起命令的本群排在最前，其余为所有已 `/init enable` 且机器人具备管理员权限的群。普通用户调用 `unbanChatMemberIfBanned`（`only_if_banned: true`），频道身份调用 `unbanChatSenderChat`；权限快照已确证缺「限制与封禁成员」的群不发请求，计为失败。
- **保护身份与互斥串行化**：
  - 超级管理员（`SUPER_ADMIN_USER_ID`）与永久白名单成员恒受保护，`isWhitelisted` 贯穿 `/block`、`/mute` 与 `/batch_kick` 的准入门禁；临时广告免检不享有该永久保护。
  - `/white enable` 与 `/permission` 的新建授权路径（单项 `true` 与 `all`）严格拒绝已处于黑名单中的身份。
  - 通过 `runProtectedIdentityMutation` 保证身份互斥判定与状态更新在主线程严格串行，Telegram 网络调用与持久化确认在临界区外执行。拉黑操作先写入临时免检墓碑再写入黑名单记录，启动与事务校验时两类名单严禁交叠。
- **落盘屏障与领域收敛**：
  - `/block` 的落盘确认（`confirmBlocklistPersisted`）与白名单同口径走 `confirmIdentityPolicyPersisted("blocklist", id, …)`：只等黑名单领域的 flush 屏障，Worker 仅刷黑名单所在的共享 SQLite 事务，隔离其他持久化领域（如 wed 成员文件）的无关错误；flush 成功后还要核对该 id 最新 revision 已收到精确 ACK。
  - 统一 flush 覆盖全部领域并在回执中点名 `failedDomains`；AI 缓存用量与广告样本属于旁路数据，刷盘失败仅输出错误日志，不使整机 flush 报故障。
  - 重复调用 `/block`（含目标已不在名单里的 `/block disable`）是落盘失败后的重试手段：该 id 仍有未确认的最终值（拉黑记录或解除墓碑）时，以 `retryUnacknowledged` 经 `requeueUnacknowledgedIdentityWrite` 补投同一 revision，禁止凭内存存在性跳过落盘确认。
- **群级补扫触发与状态闩锁（`sweepBlockedMembers`）**：
  - 当且仅当「机器人是管理员 && 群开启了 `/init`」时触发补扫；两项条件中任意一项发生变更时均重新核验。
  - 只有在收到 Worker 明确返回 `complete: true` 的 `blockedMembersRemoved` 回执后，才在 `blocklistSweepState` 中记录 `sweptAt`。
  - 重试受退避定时器 `BLOCKLIST_SWEEP_RETRY_INTERVAL_MS` 约束，且退避判定必须排在跨线程读取名单页之前。群注销或权限丧失时通过 `forgetChatBlocklistWork` 清除补扫进度并作废在途批次。
  - `sweptAt` 作为完成闩锁，在检测到群内仍残留黑名单成员（如封禁失败或秒踢未完成）时通过 `requestBlocklistResweep` 重置为 `null`；连续失败时重试退避线性递增，封顶为 `BLOCKLIST_SWEEP_RETRY_MAX_INTERVAL_MS`。
- **权限不足与目标是管理员的细分判定**：
  - Telegram 返回 403 或匹配 `TELEGRAM_PERMISSION_DENIED_DESCRIPTION_PATTERN`（`packages/consts/telegram.ts`，覆盖机器人缺管理员/权限位与目标为管理员/群主/自身等保护拒绝）的 400 时，由 `isPermissionDenied` 统一归类为 `forbidden`。
  - **封禁目标为本群管理员**：
    - 补扫路径（`probeMembership: true`）在 `probeChatMembershipWithOutcome` 的 `getChatMember` 中直接识别管理员身份，无需再调 `banChatMember`；不探测成员状态的秒踢与广告处置路径（`probeMembership: false`）在封禁返回 `forbidden` 时由 Worker 通过 `probeChatAdmin` 现查身份。
    - 一旦确证目标是管理员，记录日志并跳过该目标，同批其余目标照常处置并落定；回执附加 `targetIsAdmin` 标记，主线程据此不更新 `sweptAt` 并累计失败计数，使该群继续保持待补扫状态。
  - **机器人自身缺乏封禁权限**：Worker 回传 `permissionDenied`，主线程标记 `permissionBlocked`、暂停时间退避重试，并将 outbox 中的补扫批次标为 `missing-permission`；仅当收到明确具有 `canRestrictMembers` 权限的 `my_chat_member` 更新或现查结果时，才解除该闩锁。
- **任务持久化与秒踢（即时封禁）**：
  - 封禁批次通过 `trackBlockedRemoval` 记录于 `pendingBlockedRemovals`，Worker 重建时全量重投（封禁操作幂等）。
  - 黑名单成员入群时触发秒踢，取代常规的入群验证流程（不开启验证窗口）；通过 `recentBlockedJoinCounts` 消除 `chat_member` 与 `new_chat_members` 的重复入群事件，补记滑动窗口入群计数并撤销入群服务通知。
- **线程协作与跨群扇出**：
  - 身份判定与名单维护归属主线程；探测、封禁与重试顺序交由 Anti-Raid Worker 异步串行执行，出站请求按 `query` / `kick` 分流至 429 调度车道。
  - `/block` 命令自身（`enable` 与 `disable`）的跨群扇出属于显式例外（`commands/blocklistFanOut.ts`）：
    - handler 校验完成后，按到达顺序在该身份的黑名单串行位（`blocklistIdentityMutationRunner`，与广告处置共用）占位；名单写入与落盘确认、跨群封禁或解封、回执都在这个串行位里依次执行，同一身份的先后命令与广告处置按到达顺序落定。
    - 串行位空闲时，名单写入与落盘确认在本条 update 内完成；有更早的同身份处置在途时，二者随扇出一起延后，update 不等待，结束时名单尚未改动。
    - 跨群部分提交至延迟执行器的后台档，以 `MANAGED_CHAT_BATCH_CONCURRENCY` 限制并发，逐群直接派发 `banChatMember`、`banChatSenderChat` 或对应的解封请求；封禁失败的群交回后续补扫统一处理。
    - 任务在开跑前或等串行位期间被停机撤销时记错误日志，未执行的名单写入与扇出不再执行，回执不再发出。
    - 名单写入前在各自的变更点复核目标身份仍在身份 LRU 中（`enable` 在 `runProtectedIdentityMutation` 临界区内，`disable` 在串行位内的 `removeFromBlocklist` 开头），等待期间被挤出时重预热，预热失败只回执存储不可用，不改名单也不跨群扇出。

#### 广告检测的准入、判定与处置

- **准入门禁与复核机制**：
  - 送检门禁必须同时满足三项条件：本群 `ChatState.isAdDetectEnabled === true`、机器人是群管理员、发送者不受白名单保护（超级管理员、所有永久白名单成员以及当前有效的临时广告免检身份均在候选入口、引用警告与处置复核三处统一免检）。通过 `/white enable`、`/permission` 自动新建永久白名单、Mini App 新增永久白名单或首次触发临时广告免检时，主线程向 Worker 发送 `clearIdentityAdDetect` 清除该身份尚未结算的待检队列、消息束、引用警告与处置抑制记录。
  - Worker 判定命中并将事件连同 `deleteMessageIds` 回传主线程后，主线程在该身份的黑名单串行位与身份策略临界区内必须再次核对群开关、白名单保护状态与 `ad_detect.json` 处罚配置；被拒绝的裁决不删除任何消息、不记样本、不处罚，并立即经 `releaseAdDetectDedup` 释放 Worker 处置抑制标记。若期间群关闭了广告检测，按预期竞态记录普通日志并放弃处置。
- **豁免与特殊消息来源**：
  - 关联频道的自动转发（`is_automatic_forward`）与机器人自身发布的消息（`isBotOwnMessage`）一律跳过。
  - 本 bot 发出的 inline 消息（`via_bot` 指向自身）送检的是用户的**原始查询文本**，而非 bot 渲染后的带格式落群正文。各 inline 功能在应答成功后调用 `recordInlineResultSources` 登记源文本，容量上限 `INLINE_RESULT_SOURCE_MAX_AUTHORS`；取不到源文本或正文不符时跳过判定。
  - 讨论组评论区引用的频道原帖正文与截取片段不混入待检正文。群主与人类管理员恒不被判定为广告；发言路径中机器人不进入管理员缓存，入群名称路径在 `chat_member` 已确证对方为群管理员/群主（含机器人管理员）时于入口豁免，普通成员身份入群的机器人照常送检。
- **新成员入群显示名称广告检测与入群守卫无锁并发**：
  - 本群开启 `ChatState.isAdDetectEnabled === true` 时，`handleChatMemberUpdate`（`!wasActive && isActive` 且未被黑名单秒踢认领）与 `ingestAdmittedMessage`（`new_chat_members`）均通过 `buildJoinAdCandidate`（`packages/antiRaid/adCandidate.ts`）构造 `adJoinCandidate` 并经 `packages/workers/antiRaid/adDetect/joinQueue.ts` 的 `enqueueAdJoinCandidate` 与入群守卫并发独立送检，二者不加锁也不互相等待。
  - 仅检查显示名称（`first_name` 与 `last_name`，不送检 `@username`），跳过空白名称、本机器人、超级管理员、`chat_member` 已确证的群管理员/群主、受白名单/临时广告免检保护以及已拉黑身份。
  - **双路去重、管理员入群豁免、退群清理与改名重检**：同一次入群经 `chat_member` 与 `new_chat_members` 到达且姓名未变时，不重复触发 AI 分类；`new_chat_members` 补送的 `announcementMessageId` 优先回填至同束内尚未完成判定的无消息 ID `isJoinName` 条目（或在束仍含未检条目时转存 `pendingDeleteIds`）供命中后一并删除；进入 `recentlyDisposedAdKeys` 抑制窗口后迟到的 `new_chat_members` 直接删除入群公告且不重检；姓名变化后重新入群则重新入队送检。`chat_member` 确证新入群者为管理员/群主时投递 `adJoinAdminExempt`（`markAdJoinAdminExempt`，维护单调时钟 `recentJoinAdminExemptions` 与 `bundle.joinAdminExemptedSeq`），抑制迟到 `new_chat_members` 入群名称送检并作废在途入群名称裁决，同时不豁免机器人后续普通发言；成员离开时（`chat_member` 离开或 `left_chat_member`，不依赖 `isAntiRaidEnabled`）投递 `adMemberLeft`（`handleAdMemberLeft`）清除 `recentJoinAdminExemptions` 与 `bundle.joinNameTracking` 并保留未检普通发言。
  - **处罚降级、直接裁决复用与会话关闭联动**：纯未检入群名称条目命中直接标记 `triggeredByJoinName: true`；同批混有未检入群名称与普通发言时，仅在当前处罚配置为 `mute` 时由 `resolveTriggeredByJoinName`（`packages/workers/antiRaid/adDetect/verdict.ts`）对未检入群名称补做归因，若本轮已存在纯文本、无媒体且同 `justJoined` 事实的阳性 `directVerdict`（`reusableDirectAdText`）且与 `joinNameText` 相等则直接复用而不再发起第三次 AI 调用。主线程 `resolveAdPunishmentAction`（`packages/states/adPunishment.ts`）在 `triggeredByJoinName === true` 时将 `mute`（限时或永久）降级为本群只踢不封（`kick`），其余 `kick` 配置（只踢不封、本群封禁、全局封禁）照常沿用；凡主线程裁决通过且动作将移出或封禁非频道成员（`blockGlobal`〔`packages/antiRaid/adGlobalBlock.ts`〕、`banChat` 或 `kick`〔`packages/antiRaid/adDetect.ts`〕），均同步调用 `verificationSessionCloserHolder` 关闭该成员在本群的入群守卫验证会话。
  - **入群名称样本格式**：送检的入群名称条目在命中样本中标记 `type: "join_name"`；无入群公告 ID 时样本省略 `messageId`，由 `packages/workers/diskIO/adSampleFile.ts` 以 `<chatId>:join:<senderId>:<detectedAt>` 作为顶层键落盘。
- **队列管理与流量控制**（Worker 线程）：
  - 队列以 `chatId:senderId` 为键，同一用户的连续消息合并入 `pendingAdMessages` 的单一 bundle 中，不重复排队。
  - 待检发送者上限 `AD_DETECT_MAX_PENDING_SENDERS`，满载后直接拒绝新用户，禁止淘汰已有未检用户。
  - 调度器每 `AD_DETECT_QUEUE_TICK_MS` 从队首提取至多 `AD_DETECT_BATCH_SIZE` 个用户，全局在途请求上限为 `AD_DETECT_MAX_IN_FLIGHT`。
  - 抑制窗口 `AD_DETECT_JUDGED_RETENTION_WINDOW_MS`：刚判定命中并回投主线程的发送者键记录在 `recentlyDisposedAdKeys` 中，在此期间到来的尾随消息不再判定、逐条删除（禁言、只踢不封与频道封禁都不撤回处罚落地前发出的消息）。主线程拒绝处置、完成本群处罚（`mute` / `kick` / `banChat` / `deleteOnly`）或全局封禁未把触发群移除批次移交 Worker 时，立即通过 `releaseAdDetectDedup` 提前释放该键；触发群全局封禁批次已移交 Worker 时由 `blocklistEffects` 在封禁取得确定结果后释放。已在永久黑名单的普通用户例外：其消息不送检也不逐条删除，由带 `revoke_messages` 的封禁撤回。
- **送检组装、黑名单快路径、多模态判定与自动拉黑持久化**：
  - 单用户消息数量上限 `AD_DETECT_MAX_MESSAGES_PER_SENDER`，字符预算 `AD_DETECT_BUNDLE_MAX_CHARS`。当未判消息由于超限被丢弃时，正文移除但消息 ID 转入 `pendingDeleteIds`，确保处置时完整删除，并记录错误日志。候选采集（`packages/antiRaid/adCandidate.ts`）仅从发送者自身消息提取图片（`message.photo`）、合规图片文档（`AD_DETECT_IMAGE_DOCUMENT_MIME_TYPES`，超过 `MEDIA_MAX_DOWNLOAD_BYTES` 时回退 `thumbnail`）、静态/动态/视频贴纸与自定义表情（绝不提取 `reply_to_message` 或 `quote` 中的媒体），无文本的纯媒体消息同样准入。
  - 检测按固定三级流水线依次执行（任一免检身份在候选入口统一跳过全部三级检测）：
    1. **贴纸包黑名单快路径**（Worker 条数镜像 `adPackBlacklistCounts.sticker`，权威源在主线程 768 LRU / SQLite `ad_pack_blacklists`）：条数为 0 时 O(1) 同步短路；条数非零时提取未检条目合法 `sticker.set_name` 经双工桥（`matchAdPackBlacklist`）向主线程 768 LRU 核对（冷缺失打到 Disk I/O SQLite 并回填 LRU），命中即跳过后续检测并按直接广告处置；查库失败记错误日志并 fail-safe 放行后续阶段。
    2. **自定义表情包黑名单**（Worker 条数镜像 `adPackBlacklistCounts.emoji`，权威源在主线程 768 LRU / SQLite `ad_pack_blacklists`）：条数为 0 时 O(1) 短路跳过；非零时核对未检条目的 `custom_emoji_id`——优先命中 Worker 本地 `customEmojiMetaCache`（`packages/cache/workers/antiRaid/adDetect.ts`，容量 `AD_DETECT_CUSTOM_EMOJI_SET_CACHE_MAX`，Worker 停止时清空，缓存 `{ setName, visionFileId, fileUniqueId }` 供第 2 阶段黑名单比对与第 3 阶段视觉下载复用），并批量经双工桥向主线程 768 LRU / SQLite 核对；未命中的去重后按 `TELEGRAM_CUSTOM_EMOJI_STICKERS_MAX_IDS` 分批经主线程统一 Telegram 出站（`query` 类 429 退避）调用 `getCustomEmojiStickers` 查询所属表情包与视觉文件元数据并写入缓存，每批立即向主线程 768 LRU / SQLite 核对，命中黑名单即跳过 AI 判定并按直接广告处置。查询失败时各批共用 `AD_DETECT_CUSTOM_EMOJI_QUERY_MAX_RETRIES` 次立即重试（4xx 拒绝不重试）；预算用尽、被拒或进入停机时放弃本轮表情核对，记录错误日志并继续后续判定。
    3. **AI 多模态与文本判定**（`agent.ad_detect` 与 `ad_detect.json` 的 `samples`）：
       - **媒体选择与累计字节预算**（`packages/workers/antiRaid/adDetect/media.ts`）：按 `kind + fileUniqueId` 去重、单串最多附带 `AD_DETECT_MAX_IMAGES_PER_BUNDLE` 张图像，优先选取未检条目（`seq > checkedSeq`）再按最新优先顺序以已检上下文（`seq <= checkedSeq`）补齐剩余槽位并按时间顺序输出；并发经主线程 `downloadFile`（`purpose: "vision"`）下载并经 `prepareVisionImage` 转码，在整串维度按 `MEDIA_MAX_DOWNLOAD_BYTES` 强制累计字节上限（优先保障未检附件预算，超出预算的附件记录警告并跳过），同步产出 `combined` 与 `direct`（非转发）两个切片且不重复下载。无未检文本且未加载到任何未检附件的轮次直接跳过冗余 AI 调用并返回 `notAd`。
       - **Decisions API 路径**（`use_decision: true`，共享判定与阈值辅助位于 `packages/workers/antiRaid/adDetect/ai/decisionShared.ts`，统一使用广告阈值 `AD_DETECT_DECISION_AD_THRESHOLD`、广告类别 `AD_DETECT_DECISION_CATEGORIES` 与包归因阈值 `AD_DETECT_DECISION_PACK_THRESHOLD`）：
         - **Google Decisions API**（`provider: "google"`，`packages/workers/antiRaid/adDetect/ai/googleDecision.ts`）：通过 `resolveGeminiDecisionEndpoint` 归一化 `base_url`（支持网关根地址、`/<apiVersion>` 或 `/<apiVersion>/decisions`，缺省为 `GEMINI_API_BASE_URL` + `GEMINI_API_VERSION`），单次 `client.decisions.create` 评估 `ad`、`category` 及候选包 `sticker_pack_N` / `emoji_pack_N`；遇非空 `prompt_feedback.block_reason`、畸形答案或接口错误时 fail-closed 返回 `null`。
         - **OpenAI Decisions API**（`provider: "openai"`，`packages/workers/antiRaid/adDetect/ai/openaiDecision.ts`）：通过 `resolveOpenAiDecisionBaseUrl` 归一化 `base_url`（支持根/版本前缀或以 `/decisions` 结尾的完整端点，缺省为 `OPENAI_API_BASE_URL`），在 `input` 中将静态规则与示例置于首条带显式缓存断点的 `developer` 消息、将 `fact`/正文/标签化图像置于 `user` 消息，并通过单次 `client.decisions.create` 同时提出 `ad`（`predicate`）、`category`（`choice`）与各候选包 `sticker_pack_N` / `emoji_pack_N`（`predicate`）问题；遇 `ad` 拒答（`type: "refusal"`）、非对象响应、重复或畸形答案或接口错误时 fail-closed 返回 `null`。
       - **生成式多模态路径**（`google` 与 `openai` 的 `use_decision: false`，以及 `anthropic`）：附带标签化图像与文本；存在候选贴纸/表情包时 Google 与 Anthropic 切换结构化输出为 `AD_DETECT_PACK_JSON_SCHEMA` 并附加包归因指令，返回包名严格按当前切片候选集过滤；遇到明确不支持视觉输入的错误（`packages/aiProviders/mediaSupportError.ts` 的 `isExplicitUnsupportedMediaError`）时，在核对当前配置身份防热重载竞态后缓存 `adDetectVisionSupport.current = "unsupported"`（`agent.ad_detect` 热重载或 Worker 停止时重置），并回退至纯文本判定（无正文时返回 `{ isAd: false }`）。
       - **仅引用广告边界与全局关闭清理**（`verdict.ts`、`referencedWarning.ts`、`config.ts`）：`referencedOnly` 警告路径会剥离全部包归因结果，绝不因转发或引用他人内容触发包自动拉黑；`retainPostWarningContent` 结合 `deletedThrough` 保留尚未检查的 `isJoinName` 条目（`entry.seq > bundle.checkedSeq`，不打 `withinReferencedWarning` 标记，仅在 `entry.messageId <= deletedThrough` 时清除其消息 ID），且 `selectedWithinReferencedWarning` 跳过 `entry.isJoinName`。全局禁用广告检测（`adoptAdDetectConfigMessage` 收到 `adDetect === null || adDetectConfig === null`）同步清空 `referencedAdWarningStates`、`recentJoinAdminExemptions` 与待检队列/消息束（保留 `recentlyDisposedAdKeys`）。
  - 发送者的个人姓名（`firstName`、`lastName`）与非转发正文共同送检，姓名推广与正文推广同等归因。
  - **纯链接保护**：若用户整串消息仅由单个或多个链接及普通姓名组成，且无任何推广、招募或交易文案，必须判定为 false（支持各类代理节点与订阅协议）。
  - 生成式路径提示词必须显式包含 `"JSON"` 字符串，要求模型仅返回裸 JSON 对象；解析器优先解析裸对象，兼容 markdown 围栏包裹。模型识别失败时视为未检，不盲目判罚。
  - 模型上下文事实声明：主线程同步获取用户是否处于入群待验证状态，作为事实独立声明并附加于固定位置，不混入待判定正文。
- **处置执行、广告包黑名单持久化与通知**：
  - 判定为广告后，Worker 汇总待删消息 ID（`deleteMessageIds`）并随 `adDetected` 回传主线程（通道关闭或未通过主线程复核时不提前删消息）；主线程在临界区内复核通过并读取 `ad_detect.json` 的 `punishment` 后，并行在 `inFlightAdDisposals` 内按 `TELEGRAM_DELETE_MESSAGES_BATCH_MAX` 分批删除涉事消息，并按处罚设置与发送者是否为频道身份选定动作（`states/adPunishment.ts`）：
    - **`kick`、`block_scope: "global"`**：执行 `blockUser`、刷新黑名单落盘，并生成持久化封禁批次投回 Worker 执行全群封禁；用户与频道身份相同。
    - **`mute`**：在触发群禁言。限时禁言的派发截止沿用 `/mute` 契约（时长减去 `MUTE_DISPATCH_MIN_REMAINING_MS`），永久禁言不带 `until_date`。
    - **`kick`、`block: false`**：只踢不封。发送者已在永久黑名单时交给黑名单封禁；群类型读主线程 `chatIsSupergroupById`，未知时不发请求；踢前确认目标仍在群，避免超级群的 `unbanChatMember` 解除他人留下的封禁。
    - **`kick`、`block_scope: "chat"`**：只在触发群以 `banChatMember`（`revoke_messages: true`）封禁，不写永久黑名单。
    - **频道身份**在全局封禁以外的设置下只删除消息，不发处罚请求。
    - 本群处罚不进 durable outbox：在途任务由 `inFlightAdDisposals` 跟踪，停机排空预算耗尽或进程重启即放弃。`ad_detect.json` 已被热重载删除时，在途命中记错误日志并放弃处罚。
  - **广告贴纸包/表情包黑名单存储、768 LRU 缓存与自动拉黑**（`packages/infra/adPackBlacklistStorage.ts`、`packages/antiRaid/adBlacklistPersistence.ts`）：
    - **权威存储、768 共享热缓存与冷读隔离**：贴纸包与自定义表情包黑名单持久化于 SQLite `ad_pack_blacklists` 表（`PRIMARY KEY (kind, pack)`，`kind IN ('sticker', 'emoji')`，不设条数硬上限；启动时由 Disk I/O 流式全表校验形态并在 `initAntiRaid` 之前仅将两类条数统计水合进主线程 `packages/cache/main/adPackBlacklist.ts`，不载入全表包名）。主线程维护一张容量为 `AD_PACK_BLACKLIST_READ_CACHE_MAX_ENTRIES`（768）的共享热查询 LRU（`adPackBlacklistCache`，贴纸与表情包共用，缓存正/负命中结论）：热读（`findFirstBlacklistedAdPack` / `readAdPackBlacklistStates`）优先命中未 ACK 写入表与 768 LRU，冷缺失按 `AD_PACK_BLACKLIST_READ_CHUNK_MAX_ENTRIES`（256）分块经连接级预编译语句（单包走主键等值、多包走 `json_each`）打到 Disk I/O SQLite 并回填 LRU；列表与搜索（`/ad_detect <sticker|emoji> list` 与 Mini App `GET /api/ad-blacklists`）经 `listAdPackBlacklistPage` 按 `AD_PACK_BLACKLIST_PAGE_SIZE`（256）游标冷读 SQLite 并叠加未 ACK 写入，不读写 768 LRU。
    - **写入协议与计数镜像同步**：主线程所有增删经 `adPackBlacklistMutationChain` 串行化（冷缺失写前先打 SQLite 核实去重与计数），遵循共享 SQLite 写预算、写透 768 LRU 与单调 revision 精确 ACK（`"adPackBlacklist"` 领域，批次阈值 `AD_PACK_BLACKLIST_WRITE_BATCH_MAX_ENTRIES`，Worker 重建直接按未 ACK 表中的最终意图经 `DISK_IO_RESPAWN_PRIORITIES.AD_PACK_BLACKLIST` 升序重放，不依赖 LRU 驻留）。主线程通过 `registerAdPackBlacklistObserver` 投递独立的 `AdPackBlacklistSyncMessage`（仅含 `stickerCount` / `emojiCount`）同步 Anti-Raid Worker：`adoptAdPackBlacklistSyncMessage` 仅更新 `adPackBlacklistCounts`，绝不重置 AI SDK 客户端、`adDetectPrompts` 或 `adDetectVisionSupport`。
    - **自动拉黑持久化**：直接广告命中携带 AI 归因的贴纸包或自定义表情包时，主线程在 `inFlightAdDisposals` 内异步排入 `persistAutoBlacklistedAdPacks`（不阻塞发送者处罚、停机时随排空结算）：按 `STICKER_PACK_NAME_PATTERN` 规范化去重并排除 `config/dynamic/stickers.json` 自用贴纸包，经 `addAdPackBlacklistBatch` 写入 768 LRU、递增计数并入 Disk I/O 队列（变更结束统一广播一次 `AdPackBlacklistSyncMessage`），随后调用 `flushAdPackBlacklistWrites` 确认 `"adPackBlacklist"` 领域落盘；若未确认落盘则记警告并保留未确认 revision 待 Disk I/O 重放，绝不抛错也不改写 `config/dynamic/ad_detect.json`。
    - **手动管理入口共享边界**：`/ad_detect sticker|emoji`（`list|add|remove`，需 `isCanControllAdDetectPermission`）与 Mini App `GET|POST /api/ad-blacklists` 均经 `packages/infra/adPackBlacklistStorage.ts`（`listAdPackBlacklistPage` / `persistAdPackBlacklistAdd` / `persistAdPackBlacklistRemove` / `confirmAdPackBlacklistPersisted`，重复添加或重复移除时自动补投未 ACK 的同一 revision 确认落盘），统一执行 `STICKER_PACK_NAME_PATTERN` 校验与 `stickers.json` 自用贴纸包拦截，不设单类条数硬上限。
  - 主线程通过 `sendTemporaryMessageOnMain` 发布处理播报，挂载 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自毁定时器：全局封禁如实反馈成功封禁的群数与权限缺失情况，本群处罚如实反馈处罚是否生效（未生效时提示管理员检查机器人权限）。
  - 停机时广告检测仅停止接入新请求，在途模型调用自行超时收尾，不阻塞快速停机。命中样本以追加方式写入 `memory/ad-detected/sample.json`，按配置时区日期自动归档轮转。

#### 封禁与消息撤回

- **消息撤回机制**：
  - 黑名单封禁操作（`/block`、入群秒踢、补扫、广告全局封禁）与广告本群封禁统一调用 `banChatMember` 并固定设置 `revoke_messages: true`，撤回目标在群内的历史消息。
  - 频道马甲由于缺乏成员概念，`banChatSenderChat` 不支持自动撤回消息，广告检测处置经主线程复核通过后显式调用批量删除接口清理 `deleteMessageIds` 中的关联消息。

#### 黑名单移除 outbox

- **跨进程持久化保证**：
  - **按行 revision 写入与精确 ACK**：黑名单封禁批次通过 Disk I/O Worker 写入 SQLite `pending_blocked_removals` 表。主线程每改动一行只发送一条携带单调 revision 的 `blocklistRemovalWrite`（含该行当前值，行已移除则表示删除）；Disk I/O Worker 事务提交后按 `(removalId, revision)` 返回精确 ACK，迟到的旧 ACK 不会冲掉更新的写入；Worker 重建时主线程仅按 revision 顺序重放尚未确认的行。
  - **共享 SQLite 写预算门禁**：发出每一行写入前，主线程按未确认行数与估算字节核对共享 SQLite 写预算（`STORAGE_PENDING_MAX_ENTRIES`、`STORAGE_PENDING_MAX_BYTES`），超限即拒绝并发出 Disk I/O 致命信号，新登记的任务行随之撤销；收到精确 ACK 后释放对应字节预算。
  - **Write-ahead 落盘屏障**：仅改动诊断字段（`attempts`、`lastFailure`）的失败记账先留在内存，随该行下一次写入一并发出；派发任务前的 write-ahead 会先为这些行逐行发出写入，只有 outbox 全部行的当前内容均已安全落盘（durable）后，主线程才向 Anti-Raid Worker 派发任务并确认 update。
  - **黑名单引用一致性与删除顺序**：Disk I/O Worker 接纳每一行前严格解码并核对其黑名单引用——指名行冻结的 `userIds` 必须均在有效黑名单内，补扫行要求有效黑名单非空；删除黑名单身份时反向核对无指名行仍冻结该身份，且存在补扫行时删除后黑名单不可为空（因此主线程 `unblockUser` 必须先发出 outbox 行改动、再发出黑名单删除）。镜像重放区间（`storageFlushHold`）内写入暂不提交，插入侧与删除侧双向引用核对统一延后至 `storageFlushHold` 释放时由 `assertPendingBlocklistRemovalReferences` 复核（并在启动期校验已提交状态）。
  - **补扫与秒踢的载荷差异**：补扫任务（`probeMembership: true`）在 outbox 中仅持久化群 ID，执行时以稳定游标按 `BLOCKLIST_SWEEP_PAGE_SIZE` 分页拉取最新黑名单主键；秒踢任务（`probeMembership: false`）则冻结当时确定的 `userIds` 列表。
  - 启动阶段自动从 SQLite 恢复未结任务并重放；outbox 容量上限 `BLOCKLIST_REMOVAL_OUTBOX_MAX_ENTRIES`，校验失败安全退出。

#### 权限恢复后的重放

- **权限补齐恢复流程**：
  - 当确证机器人恢复 `can_restrict_members` 权限时，系统首先按原 `removalId` 重放 outbox 中因权限不足而挂起的秒踢与广告封禁批次。
  - 随后触发一次全名单补扫，彻底清理此前封禁失败或未覆盖的黑名单成员。补扫任务与重放批次各自独立收敛并销账。

#### 黑名单销号识别

- **销号错误探测与计数**：
  - Telegram 对已注销账号返回 400 `PARTICIPANT_ID_INVALID`。在全名单补扫中，若用户在所有 `BLOCKLIST_REMOVAL_MAX_ATTEMPTS` 次尝试中均返回该错误且未被停机中断，判定为 `participantInvalid`。
  - Worker 在 `blockedMembersRemoved` 回执中分类回传 `participantInvalidUserIds` 与已落定的 `settledUserIds`。主线程按到达顺序串行处理：前者的条目计数 `participantInvalidCount` 累加 1，后者中已存在的计数被清除。
- **自动解除机制**：
  - 当某个用户的 `participantInvalidCount` 累计达到 `BLOCKLIST_PARTICIPANT_INVALID_LIMIT` 上限时，系统判定该账号已被 Telegram 永久注销。
  - 主线程自动调用 `unblockUser` 将其移出黑名单，发布负缓存并写入删除墓碑，记录审计日志。该路径不触发跨群解封 API，终结无效的死循环补扫。

### 运势与 AI 记忆恢复

- **运势跨日轮换与滞留队列**：
  - 切换配置时区自然日 owner 之前，必须先 flush 旧日的追加缓冲区；若刷盘失败，保持旧 owner 并拒绝轮换。
  - 触发跨日轮换的新一天抽签记录必须转入滞留队列等待补录，严禁随轮换失败而丢失（主线程 `dailyLuckCache` 已记录其当日抽签事实并反馈回执）。滞留队列设有容量硬上限，溢出时淘汰最旧条目并记录日志；后续刷盘重试成功后立即触发补录。
  - 若目标日已存在确认记录，密钥缺失或日期不符属于严重数据不一致，必须拒绝启动或轮换，严禁静默生成新密钥掩盖问题。
- **跨日启动的时间容差处理**：
  - 若服务恰在 00:00 前后启动，主线程与 Disk I/O Worker 依据配置时区计算出的“今天”可能存在一天偏差。
  - 此时不判定为致命错误，而是主动丢弃过期凭据与当日旧记录（缓存置空），在首次处理运势请求时由 `ensureLuckCacheFreshForToday` 向 Worker 重新索取当天最新密钥，并标记进程已跨日。
- **AI 记忆快照恢复门禁**：
  - 启动阶段仅加载符合当前 `AI_MEMORY_HYDRATE_BUFFER_MAX` 与 `MAX_SUMMARY_ROUNDS` 约束的 version=1 快照；任意字段非法或超限均直接拒绝启动，严禁在恢复期静默截断。
  - 消息及引用的各字段（姓名、用户名、正文、引用）必须为单行文本（仅允许普通空格），引用字符上限 `REPLY_REFERENCE_MAX_CHARS`；时间戳 `at` 格式必须匹配 `YYYY/MM/DD HH:mm:ss`；`pendingImage` 结构严格受限。
  - 水合群总数受 `AI_MEMORY_MAX_CHATS`（设定为 `2 × STATE_MANAGED_CHAT_LIMIT`）硬顶约束，确保受管群与拆除中群并存时不发生意外溢出。
  - AI Worker 耗尽重启预算放弃恢复时，自动清空 `lastInitState.current`，使 `flushAiMemory` 安全返回 `flushed`，避免闲聊功能降级阻断全局停机流程。
- **内存派生消息索引（`chatMessageIndexes`）**：
  - 作为内存滚动缓存的纯派生索引，不落盘，仅在消息进出热区时同步增删，受滚动缓存上限自然约束。
  - 机器人自身消息的回复链通过 Telegram 返回的 `reply_to_message` 关联；在目标滑出热区时使用轮次开始时的快照兜底，不扩张索引边界。

### 确认边界与停机

- **Telegram Update 确认边界**：
  - Update 仅在对应中间件执行完毕、所有副作用结算后，方可推进确认边界（offset）。
  - 若停机期间正在处理的 update 遭遇失败或被强行放弃，runner 立即写入显式失败标记；生命周期在停机收尾阶段核验该标记，若存在未决失败则**拒绝向 Telegram 确认最终 offset** 并以非零码退出，确保 Telegram 重启后重新投递该消息。
  - runner 轮询严格使用 `UPDATE_POLL_LIMIT`（单次单条），保证每条消息在独立的确认边界内落定，杜绝批次内非幂等操作重复执行。
- **长轮询、载荷复用与网络退避机制**（`app/updateRunner.ts`、`app/updateFetcher.ts`）：
  - `runAcknowledgedUpdateBatches` 在多轮长轮询间复用单个 `fetchStopController`；`createAcknowledgedUpdateFetcher` 缓存 `getUpdates` 请求载荷对象（`cachedPayload`），仅在 `offset` 推进时重建。
  - 长轮询超时为 `UPDATE_POLL_TIMEOUT_SECONDS`，重试窗口 `UPDATE_POLL_RETRY_WINDOW_MS`。
  - 取数失败时，在 `UPDATE_POLL_INITIAL_RETRY_MS` 至 `UPDATE_POLL_MAX_RETRY_MS` 之间执行指数退避；遇到带 `retry_after` 的 429 时先等满 `retry_after`，再照常执行本次指数退避，两段等待共用重试窗口，任一段达到剩余窗口即抛出最后错误；遭遇 401/409 等凭据冲突时直接抛出致命错误退出。
  - 关联频道查询使用 `LINKED_CHANNEL_FETCH_TIMEOUT_MS` 独立超时，超时后返回 `undefined`，不授予免检权限。
- **最终 Offset 确认与停机三态分类**：
  - 停机确认最终 offset 的 `getUpdates(timeout: 0)` 调用受 `FINAL_OFFSET_CONFIRM_TIMEOUT_MS` 截止时间保护。
  - 停机结局由 `classifyShutdown` 归纳为三态：
    - `clean`：正常停机，所有状态排空落盘，最终 offset 成功确认；
    - `offsetWithheld`：所有领域正常排空落盘且 Worker 已终止，但最终 offset 未能确认。释放实例锁，以非零状态退出，等待重启重新拉取 update；
    - `unsettled`：存在未完成的排空任务或落盘失败。**强制扣住实例锁**以保护现场，以非零状态退出。
- **Anti-Raid 与各 Worker 停机排空（Drain）**：
  - Anti-Raid 停机时先向 Worker 发送 `drain` 协议，停止广告判定节拍并阻断新请求；Worker 侧 `drainAllAntiRaidTasks` 循环等待直至 `antiRaidInFlightTasks` 与 `inFlightReferencedAdCleanupTasks` 全部结算（引用广告清理与处置请求均传递 `antiRaidDispatchSignal`）；周期清理 `sweepAntiRaidWorkerCaches` 同步调用 `sweepLockdownRetriggerCooldowns` 回收过期的锁定冷却记录。取得回执后，主线程在有界预算内排空在途处置、持久化事务并完成固定点对账。
  - 停机流程遵循固定顺序（入口静默与 runner 排空位于 `packages/app/lifecycle/maintenance.ts`，`SHUTDOWN_DRAIN_OWNERS` 与 `SHUTDOWN_TERMINATION_OWNERS` 位于 `packages/app/lifecycle/shutdown.ts`）：
    1. 暂停所有新任务接入：quiesce 各业务与维护入口（含配置热重载、定时任务与黑名单补扫），关闭 Mini App HTTP 服务（`stopMiniAppServer()`），停止 update 拉取并由 `drainAcknowledgedUpdateRunner` 通过 `runner.activeTask()` 与 `settleWithinBudget` 按事件驱动方式在 `RUNNER_DRAIN_TIMEOUT_MS` 预算内排空在途 update（超时后调用 `runner.abortActive()` 并再以 `RUNNER_CANCELLATION_SETTLEMENT_TIMEOUT_MS` 等待结算，区分 `drained` / `aborted` / `unsettled`）；
    2. 按 `SHUTDOWN_DRAIN_OWNERS` 顺序依次排空：`avatar` → `translate` → `antiRaid` → `gag` → `qa form` → `wed` → `deferred commands` → `cron` → `target message deletion` → `Telegram delayed deletion` → `ai`（Flush AI 记忆）→ `telegram`（排空 Telegram 出站总闸）→ `disk`（Flush Disk I/O），再落盘 StateStore（`flushAllToDisk`）；这一步与前置条件全部成功后确认最终 offset；
    3. `dispose()` 按同一顺序排空并执行终局收尾（关闭翻译客户端、终止 AI Worker、关闭 Telegram 出站闸门），随后按 `SHUTDOWN_TERMINATION_OWNERS` 顺序执行 `terminateAntiRaid` → `terminateDiskIO`，再 `flushStateToDisk`，最后按停机结局释放或扣住实例锁。
  - **共享 SQLite 关库**：
    - `terminateDiskIO` 在当前代际已完成恢复握手、可写且未发出致命信号时，先把 `writable` 置为 `false`，再发送一次 `closeStorage`（预算 `DISK_IO_STORAGE_CLOSE_TIMEOUT_MS`）。
    - Disk I/O Worker 在单一事务中提交残余写，执行 `PRAGMA wal_checkpoint(TRUNCATE)` 后关闭连接，此后忽略身份写消息。
    - 若回执报残余写未提交，或关库请求超时、被拒、报错而无法确认已提交，Worker 照常终止，但磁盘终止步骤记为失败、停机结局判为 `unsettled`；checkpoint 被其他读连接挡住仅记录诊断（残余写已提交，WAL 留在库旁）。`closeStorage` 不属于业务消息，Worker 重建时不重放。
  - 停机超时与各步骤耗时预算统一由 `monotonicDeadline.ts` 依据 `performance.now()` 计算，免疫系统时钟回拨。
  - **停机时间预算**：各 owner 按 `FlushTimeouts` 中对应档位等待：`antiRaid` 排空使用 `antiRaidMs`（正常停机取 `ANTI_RAID_DRAIN_TIMEOUT_MS`，不小于 `DISK_IO_FLUSH_TIMEOUT_MS`，覆盖排空内部等待的 Disk I/O 与 StateStore 落盘）；`translate` 的排空与关闭使用 `translateMs`（正常停机取单次 RPC 上限 `TRANSLATE_REQUEST_TIMEOUT_MS`）；其余维护类 owner 使用 `maintenanceMs`。异常退出路径的 `EMERGENCY_FLUSH_TIMEOUTS` 中这三档均为 0。
  - **停机总截止**：整段停机受 `SHUTDOWN_TOTAL_BUDGET_MS` 约束，自停机请求（信号或致命错误）起算（未经停机请求直接进入收尾时自 `wait()` 或 `dispose()` 开始起算）。两遍排空、后台维护等待、最终 offset 确认与 StateStore 落盘的每一步均取「自身预算」与「总截止剩余时间」的较小值，截止后的步骤按零预算执行。零预算的步骤不再发起新的写入或请求：`StateStore` 仍有未落盘或在途写入时判 `timedOut`（否则判 `flushed`），Disk I/O flush 不再下发落盘屏障、不计为已落盘，最终 offset 确认不调用 `getUpdates`，直接扣留 offset 并把退出码置为 1；runner 排空、Worker 终止、关库与实例锁处置不按总截止缩短。

### 文件权限与 schema

- **运行时目录权限基线**：
  - 数据根目录、`memory/` 与 `logs/` 在启动阶段强制校验权限不宽于 `RUNTIME_DATA_ROOT_MAX_MODE`（严格禁止 group 与 other 的写权限）。
  - SQLite `database/` 目录采用 setgid 协作目录权限 `IDENTITY_DATABASE_DIRECTORY_MODE`，文件默认使用 `IDENTITY_DATABASE_FILE_MODE`。
  - 启动阶段仅校验运行用户是否具备合法的读写权限，不自动修改文件属主或权限；权限不合规直接拒绝启动。
- **原子替换的权限保留**：
  - 执行 `tmp + fsync + rename` 原子写文件时，必须先读取已有目标文件的权限位（mode）并沿用；临时文件默认权限不覆盖既有目标权限。传入的 `mode` 参数仅在目标文件不存在时作为首次创建的初始值（Mini App 首次创建尚不存在的可选部署配置文件时固定使用 `MINI_APP_CONFIG_DEFAULT_FILE_MODE` 即 `0o600`；`config/` 默认保持只读，仅在部署方显式启用 Mini App 在线配置编辑时向服务账号开放写权限）。
- **禁止猜测式 schema 迁移与现行版本基线**：
  - 持久化数据 schema 必须严格匹配当前版本（`database/storage.sqlite` 为 `IDENTITY_DATABASE_SCHEMA_VERSION = 14`，`STORAGE_MIGRATION_LINEAGE` 包含 `0000_identity_storage` 至 `0012_ad_pack_blacklists` 共 13 条迁移，含 `ad_pack_blacklists` STRICT 表；`config/dynamic/ad_detect.json` 仅接受 `{ punishment, samples }` 两个必填顶层键），不支持静默自动升级或旧格式兼容分支；遇到非法或不兼容数据一律拒绝启动。离线升级统一通过 `scripts/migrations/active.ts` 登记的现行冷迁移脚本（`migrate:wed-member-window`、`migrate:ad-pack-blacklists`）手工执行。

### 锁定镜像与终态标志

Lockdown 的持久化指纹、镜像恢复与终态快照约束见 [锁定镜像与终态标志](04-lockdown-invariants.md)。

## 兼容入口

- **顶层导出（Barrel）纯粹性**：顶层兼容入口仅负责符号再导出，严禁持有运行状态、解析配置或引入带有 import 副作用的代码。
- **运势回执验签格式与安全解码**：
  - 运势回执要求内嵌日期精确等于当天配置时区日期，日级 HMAC 密钥每天定时轮换。
  - 验签解码统一收拢至 `libs/luckReceipt.ts`：面对非标准长度或非法 Base64 输入时，内部安全捕获 `SyntaxError` 并归一化返回 `undefined`，禁止异常逃逸至 update 中间件。

---

<div align="center">

[← 上一页：03 目录导览](03-directory-map.md) · [📚 开发者文档首页](content-table.md) · [⬆️ 回到顶部](#04-运行时权威约束) · [下一页：05 开发流程 →](05-dev-workflow.md)

</div>
