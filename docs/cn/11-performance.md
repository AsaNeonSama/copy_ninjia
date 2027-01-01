# 11 性能基准

<p align="center">
  <b>简体中文</b> · <a href="../en/11-performance.md">English</a> · <a href="../ja/11-performance.md">日本語</a>
</p>

<p align="center">
  <a href="content-table.md">📚 开发者文档首页</a> · <a href="10-mini-app.md">← 上一页：10 Mini App 设置与推荐配置</a> · <a href="12-faq.md">下一页：12 常见问题 →</a>
</p>

---

下方的全量基准数据由 `bun run perf:full -- --write-doc` 自动测算并生成，每次发版时会重新执行并整体替换数据区块。
**请勿手动编辑下方标记之间的内容**，发布时中、英、日三份文档由脚本统一同步覆盖。

执行该命令时，**结构化报告全文**会被同步写入项目根目录下的 `performance-result.json` 的 `fullSuite.lastRun` 节点（包含硬件环境、测试分区、逐项平均耗时与变异系数）。文档内的基准数据区块与该 JSON 数据由 `--write-doc` 参数原子写入。

全量基准测试仅在发版前或接到明确指令时按需执行，不包含在常规的 `bun run check` 持续集成门禁中；针对生产热路径的 GC 垃圾回收、物理驻留内存（RSS）与 JIT 编译硬门禁，由 `bun run perf:hot-path-gate` 命令独立保障，详见 [05 开发流程与质量门禁](05-dev-workflow.md)。

最近一次热路径门禁于 2027-01-01 12:35 UTC 在 Bun 1.5.0（`9749a871a`）上通过，延迟与 GC 软告警均为 0。校准覆盖 16 个场景，每个场景分别在 10 个独立子进程中测量稳态剖析和留存内存。校准与门禁实测结果见 [`performance-result.json`](../../performance-result.json) 的 `hotPathProfileGate`。

专项测试场景以及 `bun run perf:disk-transport` 的测量边界与复现步骤，请参阅 [05 开发流程与质量门禁](05-dev-workflow.md#专项场景与传输压力验证)。专项测试输出与热路径门禁数据独立记录，不会覆盖下方的全量基准区块。

<!-- performance-benchmark:start -->

**最近一次全量基准** · Bun 1.5.0 · 3 轮取平均 · 2027-01-01T12:38:58Z · 进程启动到本地恢复就绪 353.6 ms · 单条群消息进入主干并完成基础分发 108.7 ns · ai_chat：生成并发送 1 轮回复（不含网络与拟人停顿） 183.7 µs / 4,327 次/s · 广告检测：完整判定并处置 1 条群消息（不含网络） 1.87 ms / 514 次/s

## 运行环境

| 指标 | 读数 |
| --- | --- |
| 运行时 | Bun 1.5.0 (`9749a871ac9f4fec0bc51eea60116890314e5e37`) |
| 内核 | linux 6.8.0-163-generic · x64 |
| CPU 核心数 | 4 |
| 内存 | 7.76 GiB |
| 轮数 | 3 |
| mock 数据根 | `performance/` |
| 出数时间 | 2027-01-01T12:38:58Z |

## 总吞吐与总读写（每轮）

> 读写取自 `/proc/self/io`，覆盖冷启动、链路与存储三类子进程的整个生命周期（含各自建 fixture 的那一段）；热路径与容量线子进程是纯进程内计算，不产生文件读写。「块设备读」常年为 0 是正常的：fixture 刚写完就读，全部命中操作系统页缓存，本基准不清页缓存。

| 指标 | 读数 |
| --- | --- |
| 被测操作数 | 448,448,253 |
| 进程读入 | 188.75 MiB |
| 进程写出 | 185.48 MiB |
| 块设备读 | 85.33 KiB |
| 块设备写 | 235.67 MiB |
| 读系统调用 | 50,785 |
| 写系统调用 | 128,383 |
| mock 根落盘 | 17.57 MiB |
| mock 根文件数 | 172 |

## 冷路径 · 启动恢复

> 满库 fixture 上跑真实启动恢复，按 `packages/app/lifecycle.ts` 的 init 顺序逐段计时；不含 `bot.init()`、命令菜单注册与黑名单补扫等联网握手，也不含两个业务 Worker 的创建。

| 启动阶段 | 耗时 | 波动 |
| --- | --- | --- |
| 加载生产模块<br><code>module-graph</code> | 99.15 ms | ±0.6% |
| 取得数据根单实例锁<br><code>instance-lock</code> | 12.95 ms | ±11.9% |
| 清理中断残留的原子写临时文件并校验配置目录布局<br><code>orphan-cleanup</code> | 1.43 ms | ±2.4% |
| 读取并严格解析运行状态<br><code>state-load</code> | 1.53 ms | ±3.7% |
| 校验部署配置与 AI 人设<br><code>deployment-inputs</code> | 5.69 ms | ±0.8% |
| 创建 Disk I/O Worker<br><code>disk-io-init</code> | 929.8 µs | ±3.6% |
| 从 SQLite 与快照恢复数据<br><code>persisted-load</code> | 202.7 ms | ±0.3% |
| 填充主线程热缓存<br><code>hydrate</code> | 16.88 ms | ±0.1% |
| 进程启动到本地恢复就绪<br><code>ready-total</code> | 353.6 ms | ±0.8% |

> 本轮恢复：8,192 条白名单 · 8,192 条黑名单 · 768 条广告包黑名单 · 8,192 条临时免检 · 25 群状态 · 375 条群问答 · 25 份 AI 记忆快照 · 25 群 `/wed` 名册（51,200 条成员记录） · TOTP 已启用；进程峰值 RSS 119.11 MiB。

## 热路径 · 生产函数

> 每个场景一个独立进程，预热后取 7 个样本的中位数；吞吐由中位延迟折算。

| 场景 | 典型单次耗时 | 每秒调用 | 峰值 RSS | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- | --- |
| 单条群消息进入主干并完成基础分发<br><code>incoming-message-spine</code> | 108.7 ns | 9,214,112 次/s | 91.84 MiB | 23.68 KiB | ±4.5% |
| AI 开启后一条直接唤起的媒体消息构造触发上下文与记录载荷<br><code>ai-media-direct-trigger</code> | 3.1 ns | 322,967,381 次/s | 100.60 MiB | 24.17 KiB | ±11.0% |
| 解析无 username 的发送者身份<br><code>sender-no-username</code> | 1.1 ns | 887,397,337 次/s | 82.60 MiB | 29.47 KiB | ±1.0% |
| 解析 username 未变化的发送者身份<br><code>sender-stable-username</code> | 13.2 ns | 76,045,551 次/s | 82.86 MiB | 29.06 KiB | ±3.3% |
| 同群内用户与频道马甲混合发言时解析发送者身份<br><code>sender-mixed-identity</code> | 30.6 ns | 32,718,092 次/s | 83.87 MiB | 28.67 KiB | ±0.5% |
| 拒绝机器人自身的空消息<br><code>self-sent-empty</code> | 0.8 ns | 1,190,539,418 次/s | 80.39 MiB | 27.07 KiB | ±1.1% |
| 机器人刚发过消息时判定一条群消息是否为自发回环<br><code>self-sent-active</code> | 42.4 ns | 23,598,567 次/s | 82.11 MiB | 27.62 KiB | ±2.4% |
| 直接读取当前群状态<br><code>chat-state-read</code> | 4.0 ns | 248,581,904 次/s | 80.98 MiB | 27.64 KiB | ±1.8% |
| 从群状态 Map 查询一群<br><code>chat-state-map-read</code> | 9.3 ns | 107,753,057 次/s | 82.23 MiB | 28.18 KiB | ±3.3% |
| 更新 AI 活跃度滑动窗口<br><code>ai-activity-window</code> | 32.0 ns | 31,463,246 次/s | 84.94 MiB | 26.14 KiB | ±8.0% |
| AI 活跃度 LRU 未命中并新建记录<br><code>ai-activity-lru-miss</code> | 419.1 ns | 2,387,082 次/s | 104.69 MiB | 28.23 KiB | ±2.0% |
| 查询本地身份权限<br><code>identity-permission-read</code> | 39.6 ns | 25,244,260 次/s | 87.78 MiB | 28.17 KiB | ±0.6% |
| 推进临时广告免检日内已达标稳态与授权边沿<br><code>temporary-whitelist-activity</code> | 31.3 ns | 31,949,085 次/s | 92.70 MiB | 28.71 KiB | ±1.1% |
| 查询已有刷屏控制窗口<br><code>flood-window-hit</code> | 45.0 ns | 22,218,609 次/s | 85.10 MiB | 28.27 KiB | ±0.8% |
| 刷屏控制窗口增长与淘汰<br><code>flood-window-growth</code> | 181.2 ns | 5,518,970 次/s | 94.18 MiB | 20.44 KiB | ±0.7% |
| 刷屏控制窗口稳态更新<br><code>flood-window-steady</code> | 212.0 ns | 4,726,785 次/s | 133.79 MiB | 21.75 KiB | ±4.5% |
| 广告检测空元数据快速路径<br><code>ad-empty-metadata</code> | 4.4 ns | 228,827,824 次/s | 82.01 MiB | 28.64 KiB | ±2.0% |
| 复制广告候选的 Worker 消息载荷<br><code>ad-wire-clone</code> | 80.6 ns | 12,403,672 次/s | 89.14 MiB | 23.59 KiB | ±1.2% |
| 广告检测队列满载拒绝<br><code>ad-capacity-reject</code> | 20.1 ns | 49,822,849 次/s | 107.96 MiB | 26.09 KiB | ±0.5% |
| 构造一条 AI 上下文消息<br><code>buffered-message-build</code> | 131.0 ns | 7,631,606 次/s | 99.28 MiB | 28.28 KiB | ±0.9% |
| 把 AI 群聊上下文渲染成提示词<br><code>transcript-render</code> | 33.66 µs | 29,711 次/s | 107.56 MiB | 21.34 KiB | ±1.4% |
| 提取回复引用<br><code>reply-reference</code> | 28.0 ns | 36,465,623 次/s | 92.36 MiB | 24.30 KiB | ±15.3% |
| 从 Telegram entity 提取 @ 提及<br><code>mention-facts</code> | 31.8 ns | 31,433,176 次/s | 84.40 MiB | 28.41 KiB | ±0.9% |
| 无 entity 文本的提及快速路径<br><code>mention-facts-plain</code> | 4.1 ns | 245,412,152 次/s | 82.18 MiB | 29.24 KiB | ±2.1% |
| 更新 gag 发言计数<br><code>gag-speak-counter</code> | 36.5 ns | 27,426,485 次/s | 90.57 MiB | 23.27 KiB | ±3.3% |
| 认领运势发送回执<br><code>luck-receipt-fast-path</code> | 16.5 ns | 60,656,162 次/s | 81.49 MiB | 29.10 KiB | ±3.4% |
| 按百分比查询运势档位<br><code>luck-tier-table</code> | 13.2 ns | 75,766,486 次/s | 82.21 MiB | 28.54 KiB | ±1.3% |
| 检查无需脱敏的日志文本<br><code>redact-clean-log</code> | 69.6 ns | 14,376,527 次/s | 81.49 MiB | 27.25 KiB | ±1.5% |
| Mini App 后端：双层鉴权与受管群列表状态汇总查询<br><code>mini-app-status-route</code> | 5.778 µs | 173,147 次/s | 100.38 MiB | 28.11 KiB | ±2.1% |
| Mini App 前端：状态看板比对、格式化与折叠/滑块逐帧动画计算<br><code>mini-app-frontend-render</code> | 676.3 ns | 1,478,731 次/s | 102.18 MiB | 32.84 KiB | ±0.5% |

## 完整流程 · 命令与落盘动作

> 每行都从生产入口跑到动作名称所写的完成点；「完整处理能力」表示单进程每秒能完整跑完多少次。前七行驱动真实 Disk I/O Worker，并计时到 durable 回执。广告检测与 `ai_chat` 两行把模型和 Telegram 替换为进程内固定应答，因此包含提示词、状态机、处置、序列化和磁盘等全部本地工作，但不含网络。`ai_chat` 到消息发送完成为止，不把 30 秒定时批量执行的记忆快照强摊到每轮回复；该成本由 AI 记忆快照行单列。它还扣除了发送前 1.5–7.5 秒的拟人停顿：这段停顿逐次实测、按群限速且不占 CPU，保留它只会显示产品节奏而不是处理能力。cron 语音一行同样把语音合成模型与 Telegram 换成固定应答（约 11 秒的 WAV），包含 Base64 解码、WAV 解析、Opus 编码与发送边界；合成在生产中位于 AI Worker，这一行在同一进程内串起两侧，不含线程间传递。cron.json 一行只量中途变更的开销，不执行任务：任务表取生产上限（128 个任务、每个 16 个动作，本地来源相对数据根），每次改动其中 1 个任务后按生产顺序读取并严格解析六份可热重载文件（含逐项核对本地来源）、替换快照并按任务名对账调度器；改写与写盘属于部署方，不计时；文件监听的防抖等待、随后的广告检测与 AI 闲聊可用性重算和热重载日志也不计入。Mini App 五行分别覆盖同步鉴权与资源输出的关键路径：API 请求一行从 `Bun.serve` 路由处理器入口跑完同步鉴权流水线（请求头护栏、Telegram WebApp `initData` HMAC-SHA256 签名与超管身份核验、45 分钟二次认证会话核验）、受管群状态与 QA/热消息计数汇总、经真实 Disk I/O Worker 读取过去 24 小时入群日志并按 1–24 小时滑窗聚合、以及 AES-256-GCM 加密信封响应封装、解密与 JSON 解析；其余四行分别隔离测量未授权拒绝页预切分属性注入、单页门禁 Cookie 放行、TLS 模式预检 Ed25519 验签与临时 X25519 ECDH 协商加密登录签发 256-bit 会话临时密钥，以及带 `?e=` 加密查询的受保护图库资源读取本地开销。

| 生产动作 | 完整处理能力 | 平均单次耗时 | 典型单次耗时 (p50) | 慢请求耗时 (p95) | 最慢单次 | 业务记录吞吐 | 块设备写 | 波动 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 追加 1 条入群日志并收到落盘回执<br><code>join-log-append</code> | 961 次/s | 1.04 ms | 948.8 µs | 1.40 ms | 7.23 ms | 961 条记录/s | 3.91 MiB | ±2.6% |
| 批量写入 128 条身份策略并收到落盘回执<br><code>identity-policy-write</code> | 349 次/s | 2.87 ms | 2.58 ms | 5.33 ms | 17.10 ms | 44,625 条记录/s | 21.42 MiB | ±3.6% |
| 累计 1 条临时广告免检活动并收到 SQLite 精确回执<br><code>temporary-whitelist-write</code> | 735 次/s | 1.37 ms | 1.31 ms | 1.89 ms | 4.05 ms | 735 条记录/s | 3.15 MiB | ±9.6% |
| 写入 1 群状态并收到 SQLite 落盘回执<br><code>chat-state-write</code> | 714 次/s | 1.40 ms | 1.27 ms | 1.89 ms | 8.56 ms | 714 条记录/s | 3.13 MiB | ±1.6% |
| 写入 1 条群问答并收到 SQLite 落盘回执<br><code>chat-qa-write</code> | 705 次/s | 1.43 ms | 1.36 ms | 1.81 ms | 7.11 ms | 705 条记录/s | 3.13 MiB | ±8.2% |
| 重写 1 份 AI 记忆快照并收到落盘回执<br><code>ai-memory-snapshot</code> | 413 次/s | 2.43 ms | 2.21 ms | 3.37 ms | 15.26 ms | 413 条记录/s | 5.55 MiB | ±6.3% |
| 追加 1 条诊断日志并收到落盘回执<br><code>diagnostic-log</code> | 739 次/s | 1.36 ms | 1.26 ms | 1.82 ms | 7.47 ms | 739 条记录/s | 4.11 MiB | ±8.4% |
| 广告检测：完整判定并处置 1 条群消息（不含网络）<br><code>ad-detect-command</code> | 514 次/s | 1.94 ms | 1.87 ms | 2.49 ms | 4.47 ms | 514 条记录/s | 1.82 MiB | ±2.1% |
| ai_chat：生成并发送 1 轮回复（不含网络与拟人停顿）<br><code>ai-reply-command</code> | 4,327 次/s | 228.9 µs | 183.7 µs | 455.1 µs | 1.14 ms | 4,327 条记录/s | 0 B | ±5.2% |
| cron send_voice：合成、编码并发送 1 条语音（不含网络）<br><code>cron-send-voice</code> | 9 次/s | 114.5 ms | 114.7 ms | 118.0 ms | 119.5 ms | 9 条记录/s | 0 B | ±1.3% |
| cron.json 中途改动 1 个任务：热重载并重排调度（满规格任务表）<br><code>cron-config-reload</code> | 120 次/s | 8.30 ms | 7.83 ms | 10.32 ms | 13.19 ms | 120 条记录/s | 7.31 MiB | ±0.8% |
| Mini App API 请求：完整鉴权链、群详情状态聚合与入群日志 24h 查询（GET /api/chats/detail?e=...）<br><code>mini-app-api-request</code> | 3,140 次/s | 317.5 µs | 276.7 µs | 420.2 µs | 3.90 ms | 3,140 条记录/s | 0 B | ±2.3% |
| Mini App 未授权拒绝页：诊断参数计算与 reject.html 属性注入（serveMiniAppRejectHtml）<br><code>mini-app-reject-page</code> | 31,064 次/s | 32.00 µs | 18.53 µs | 63.51 µs | 793.6 µs | 31,064 条记录/s | 0 B | ±0.9% |
| Mini App 单页门禁放行：Cookie HMAC-SHA256 验签与锁定检查（evaluateMiniAppPageGateRequest）<br><code>mini-app-page-gate-allow</code> | 265,537 次/s | 3.592 µs | 2.918 µs | 5.688 µs | 56.78 µs | 265,537 条记录/s | 28.00 KiB | ±1.7% |
| Mini App ECDH 登录协商：预检 Ed25519 验签临时 X25519 公钥、HKDF 派生方向密钥与加密登录签发 45 分钟 AES PSK（GET /api/auth/precheck → POST /api/auth/login）<br><code>mini-app-auth-login</code> | 1,451 次/s | 688.1 µs | 648.3 µs | 867.6 µs | 3.64 ms | 1,451 条记录/s | 364.00 KiB | ±0.3% |
| Mini App 受保护图库资源：双层会话与加密查询 ?e= 鉴权及图片响应读取（GET /api/gallery/file?e=...）<br><code>mini-app-gallery-asset</code> | 5,591 次/s | 178.1 µs | 149.9 µs | 244.5 µs | 3.36 ms | 5,591 条记录/s | 0 B | ±0.9% |

## 存储 · SQLite 与主线程缓存

> 复用 `bun run perf:identity-database` 的实现；「冷」指连接页缓存与语句缓存为空，不声称绕过操作系统页缓存。

| 操作 | 每秒调用 | 平均批次耗时 | 块设备写 | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- | --- |
| 查询主线程身份 LRU 缓存<br><code>main-lru-read</code> | 41,002,494 次/s | 195.1 ns | 0 B | 15.17 KiB | ±0.8% |
| 主线程身份写透 SQLite 并等待回执<br><code>main-write-through-acked</code> | 44,479 次/s | 2.88 ms | 56.55 MiB | 19.12 KiB | ±3.1% |
| SQLite 查询（复用热连接）<br><code>storage-read-hot-connection</code> | 390,886 次/s | 20.47 µs | 5.31 MiB | 120.96 KiB | ±1.1% |
| SQLite 查询（每批新建连接）<br><code>storage-read-cold-connection</code> | 7,601 次/s | 1.05 ms | 34.02 MiB | 267.75 KiB | ±2.0% |
| SQLite 事务写入（复用热连接）<br><code>storage-write-hot-connection</code> | 57,673 次/s | 2.22 ms | 73.18 MiB | 166.73 KiB | ±2.2% |
| SQLite 事务写入（每批新建连接）<br><code>storage-write-cold-connection</code> | 18,591 次/s | 6.90 ms | 12.62 MiB | 440.35 KiB | ±5.1% |

## 容器与算法

> 生产选用的容器与算法：普通配额窗口与有界反刷群入群窗口均使用 `TimestampDeque`，AI 滚动记忆缓冲用 `BoundedDeque`；这里单独量容器本身的成本。

| 容器 | 典型单次耗时 | 每秒调用 | 峰值 RSS | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- | --- |
| 有配额上限的滑动时间窗口记账与过期淘汰<br><code>quota-timestamp-window</code> | 16.9 ns | 59,255,558 次/s | 84.67 MiB | 23.99 KiB | ±4.7% |
| 有界入群滑窗的饱和记账与过期淘汰<br><code>join-timestamp-window</code> | 27.4 ns | 36,523,258 次/s | 85.24 MiB | 28.46 KiB | ±3.4% |
| AI 有界滚动记忆追加与淘汰<br><code>bounded-rolling-buffer</code> | 16.5 ns | 61,669,683 次/s | 93.21 MiB | 28.86 KiB | ±12.0% |

## 入群日志 · 25 万容量线

> 25 万条满库入群日志上跑当前实现的快照与容量裁剪。

| 操作 | 耗时 | GC 前分配 | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- |
| 复制 25 万条入群日志快照<br><code>snapshot</code> | 83.48 ms | 1.05 MiB | 6.21 KiB | ±0.6% |
| 把 25 万条入群日志裁剪到容量上限<br><code>capacity</code> | 3.39 ms | 0 B | -7.95 KiB | ±0.5% |

> 复现：`bun run perf:full`。

<!-- performance-benchmark:end -->

---

<div align="center">

[← 上一页：10 Mini App 设置与推荐配置](10-mini-app.md) · [📚 开发者文档首页](content-table.md) · [⬆️ 回到顶部](#11-性能基准) · [下一页：12 常见问题 →](12-faq.md)

</div>
