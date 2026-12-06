# 11 性能基准

<p align="center">
  <b>简体中文</b> · <a href="../en/11-performance.md">English</a> · <a href="../ja/11-performance.md">日本語</a>
</p>

<p align="center">
  <a href="content-table.md">📚 开发者文档首页</a> · <a href="10-mini-app.md">← 上一页：10 Mini App 设置与推荐配置</a> · <a href="12-faq.md">下一页：12 常见问题 →</a>
</p>

---

本页记录的性能基准数据由 `bun run perf:full -- --write-doc` 自动测算并生成，每次发版时会重新执行并整体替换数据区块。
**请勿手动编辑下方标记之间的内容**，发布时中、英、日三份文档由脚本统一同步覆盖。

执行该命令时，**结构化报告全文**会被同步写入项目根目录下的 `performance-result.json` 的 `fullSuite.lastRun` 节点（包含硬件环境、测试分区、逐项平均耗时与变异系数）。文档内的基准数据区块与该 JSON 数据由 `--write-doc` 参数原子写入。

全量基准测试仅在发版前或接到明确指令时按需执行，不包含在常规的 `bun run check` 持续集成门禁中；针对生产热路径的 GC 垃圾回收、物理驻留内存（RSS）与 JIT 编译硬门禁，由 `bun run perf:hot-path-gate` 命令独立保障，详见 [05 开发流程与质量门禁](05-dev-workflow.md)。

专项测试场景以及 `bun run perf:disk-transport` 的测量边界与复现步骤，请参阅 [05 开发流程与质量门禁](05-dev-workflow.md#专项场景与传输压力验证)。专项测试输出与热路径门禁数据独立记录，不会覆盖下方的全量基准区块。

<!-- performance-benchmark:start -->

**最近一次全量基准** · Bun 1.4.5 · 3 轮取平均 · 2026-12-06T08:54:43Z · 进程启动到本地恢复就绪 354.9 ms · 单条群消息进入主干并完成基础分发 108.3 ns · ai_chat：生成并发送 1 轮回复（不含网络与拟人停顿） 184.1 µs / 4,195 次/s · 广告检测：完整判定并处置 1 条群消息（不含网络） 1.75 ms / 538 次/s

## 运行环境

| 指标 | 读数 |
| --- | --- |
| 运行时 | Bun 1.4.5 (`a7733435cf40429e3b35c36072769df2052b80f1`) |
| 内核 | linux 6.8.0-151-generic · x64 |
| CPU 核心数 | 4 |
| 内存 | 7.76 GiB |
| 轮数 | 3 |
| mock 数据根 | `performance/` |
| 出数时间 | 2026-12-06T08:54:43Z |

## 总吞吐与总读写（每轮）

> 读写取自 `/proc/self/io`，覆盖冷启动、链路与存储三类子进程的整个生命周期（含各自建 fixture 的那一段）；热路径与容量线子进程是纯进程内计算，不产生文件读写。「块设备读」常年为 0 是正常的：fixture 刚写完就读，全部命中操作系统页缓存，本基准不清页缓存。

| 指标 | 读数 |
| --- | --- |
| 被测操作数 | 394,548,253 |
| 进程读入 | 184.28 MiB |
| 进程写出 | 185.48 MiB |
| 块设备读 | 2.67 KiB |
| 块设备写 | 235.67 MiB |
| 读系统调用 | 50,049 |
| 写系统调用 | 128,326 |
| mock 根落盘 | 15.11 MiB |
| mock 根文件数 | 144 |

## 冷路径 · 启动恢复

> 满库 fixture 上跑真实启动恢复，按 `packages/app/lifecycle.ts` 的 init 顺序逐段计时；不含 `bot.init()`、命令菜单注册与黑名单补扫等联网握手，也不含两个业务 Worker 的创建。

| 启动阶段 | 耗时 | 波动 |
| --- | --- | --- |
| 加载生产模块<br><code>module-graph</code> | 120.2 ms | ±2.5% |
| 取得数据根单实例锁<br><code>instance-lock</code> | 12.46 ms | ±9.9% |
| 清理中断残留的原子写临时文件并校验配置目录布局<br><code>orphan-cleanup</code> | 1.50 ms | ±3.1% |
| 读取并严格解析运行状态<br><code>state-load</code> | 1.32 ms | ±3.3% |
| 校验部署配置与 AI 人设<br><code>deployment-inputs</code> | 5.57 ms | ±4.4% |
| 创建 Disk I/O Worker<br><code>disk-io-init</code> | 651.5 µs | ±5.4% |
| 从 SQLite 与快照恢复数据<br><code>persisted-load</code> | 195.2 ms | ±1.8% |
| 填充主线程热缓存<br><code>hydrate</code> | 4.81 ms | ±2.7% |
| 进程启动到本地恢复就绪<br><code>ready-total</code> | 354.9 ms | ±1.7% |

> 本轮恢复：8,192 条白名单 · 8,192 条黑名单 · 25 群状态 · 375 条群问答 · 25 份 AI 记忆快照；进程峰值 RSS 124.19 MiB。

## 热路径 · 生产函数

> 每个场景一个独立进程，预热后取 7 个样本的中位数；吞吐由中位延迟折算。

| 场景 | 典型单次耗时 | 每秒调用 | 峰值 RSS | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- | --- |
| 单条群消息进入主干并完成基础分发<br><code>incoming-message-spine</code> | 108.3 ns | 9,269,297 次/s | 99.48 MiB | 13.10 KiB | ±5.8% |
| AI 开启后一条直接唤起的媒体消息构造触发上下文与记录载荷<br><code>ai-media-direct-trigger</code> | 81.5 ns | 12,369,562 次/s | 102.67 MiB | 22.48 KiB | ±8.8% |
| 解析无 username 的发送者身份<br><code>sender-no-username</code> | 1.1 ns | 869,724,253 次/s | 91.87 MiB | 27.61 KiB | ±1.0% |
| 解析 username 未变化的发送者身份<br><code>sender-stable-username</code> | 13.1 ns | 76,645,889 次/s | 91.61 MiB | 28.87 KiB | ±3.5% |
| 同群内用户与频道马甲混合发言时解析发送者身份<br><code>sender-mixed-identity</code> | 31.0 ns | 32,288,621 次/s | 92.35 MiB | 29.22 KiB | ±2.4% |
| 拒绝机器人自身的空消息<br><code>self-sent-empty</code> | 0.9 ns | 1,089,759,080 次/s | 89.37 MiB | 28.46 KiB | ±16.0% |
| 机器人刚发过消息时判定一条群消息是否为自发回环<br><code>self-sent-active</code> | 44.0 ns | 22,925,397 次/s | 91.24 MiB | 28.50 KiB | ±8.8% |
| 直接读取当前群状态<br><code>chat-state-read</code> | 4.0 ns | 247,303,340 次/s | 90.68 MiB | 27.87 KiB | ±2.7% |
| 从群状态 Map 查询一群<br><code>chat-state-map-read</code> | 9.5 ns | 105,847,248 次/s | 90.79 MiB | 28.58 KiB | ±1.9% |
| 更新 AI 活跃度滑动窗口<br><code>ai-activity-window</code> | 33.7 ns | 29,709,843 次/s | 94.54 MiB | 28.56 KiB | ±5.0% |
| AI 活跃度 LRU 未命中并新建记录<br><code>ai-activity-lru-miss</code> | 1.094 µs | 914,816 次/s | 116.71 MiB | 24.23 KiB | ±2.7% |
| 查询本地身份权限<br><code>identity-permission-read</code> | 38.3 ns | 26,102,667 次/s | 96.72 MiB | 27.91 KiB | ±0.8% |
| 推进临时广告免检日内已达标稳态与授权边沿<br><code>temporary-whitelist-activity</code> | 39.8 ns | 25,175,001 次/s | 100.62 MiB | 28.97 KiB | ±4.8% |
| 查询已有刷屏控制窗口<br><code>flood-window-hit</code> | 45.9 ns | 21,778,971 次/s | 93.17 MiB | 28.21 KiB | ±1.7% |
| 刷屏控制窗口增长与淘汰<br><code>flood-window-growth</code> | 185.4 ns | 5,398,345 次/s | 102.67 MiB | 22.07 KiB | ±3.0% |
| 刷屏控制窗口稳态更新<br><code>flood-window-steady</code> | 208.7 ns | 4,793,322 次/s | 141.19 MiB | 22.54 KiB | ±1.3% |
| 广告检测空元数据快速路径<br><code>ad-empty-metadata</code> | 4.3 ns | 230,586,113 次/s | 91.14 MiB | 26.98 KiB | ±2.1% |
| 复制广告候选的 Worker 消息载荷<br><code>ad-wire-clone</code> | 2.820 µs | 354,677 次/s | 100.51 MiB | 23.85 KiB | ±0.6% |
| 广告检测队列满载拒绝<br><code>ad-capacity-reject</code> | 20.1 ns | 49,703,570 次/s | 102.26 MiB | 24.77 KiB | ±1.4% |
| 构造一条 AI 上下文消息<br><code>buffered-message-build</code> | 221.8 ns | 4,509,264 次/s | 100.57 MiB | 23.25 KiB | ±1.1% |
| 把 AI 群聊上下文渲染成提示词<br><code>transcript-render</code> | 33.69 µs | 29,688 次/s | 112.61 MiB | 23.86 KiB | ±0.9% |
| 提取回复引用<br><code>reply-reference</code> | 24.4 ns | 41,030,653 次/s | 102.07 MiB | 24.37 KiB | ±4.2% |
| 从 Telegram entity 提取 @ 提及<br><code>mention-facts</code> | 38.6 ns | 25,941,876 次/s | 112.62 MiB | 29.59 KiB | ±1.2% |
| 无 entity 文本的提及快速路径<br><code>mention-facts-plain</code> | 4.0 ns | 253,354,833 次/s | 90.93 MiB | 26.94 KiB | ±3.3% |
| 更新 gag 发言计数<br><code>gag-speak-counter</code> | 35.8 ns | 27,967,226 次/s | 98.83 MiB | 23.66 KiB | ±3.3% |
| 认领运势发送回执<br><code>luck-receipt-fast-path</code> | 16.0 ns | 62,622,039 次/s | 91.12 MiB | 28.51 KiB | ±0.9% |
| 按百分比查询运势档位<br><code>luck-tier-table</code> | 14.5 ns | 69,046,258 次/s | 90.60 MiB | 27.43 KiB | ±1.6% |
| 检查无需脱敏的日志文本<br><code>redact-clean-log</code> | 75.9 ns | 13,181,213 次/s | 90.19 MiB | 27.48 KiB | ±2.7% |
| Mini App 后端：双层鉴权与受管群列表状态汇总查询<br><code>mini-app-status-route</code> | 6.982 µs | 143,222 次/s | 103.63 MiB | 26.01 KiB | ±0.4% |
| Mini App 前端：状态看板比对、格式化与折叠/滑块逐帧动画计算<br><code>mini-app-frontend-render</code> | 539.7 ns | 1,853,212 次/s | 110.53 MiB | 35.27 KiB | ±1.2% |

## 完整流程 · 命令与落盘动作

> 每行都从生产入口跑到动作名称所写的完成点；「完整处理能力」表示单进程每秒能完整跑完多少次。前七行驱动真实 Disk I/O Worker，并计时到 durable 回执。广告检测与 `ai_chat` 两行把模型和 Telegram 替换为进程内固定应答，因此包含提示词、状态机、处置、序列化和磁盘等全部本地工作，但不含网络。`ai_chat` 到消息发送完成为止，不把 30 秒定时批量执行的记忆快照强摊到每轮回复；该成本由 AI 记忆快照行单列。它还扣除了发送前 1.5–7.5 秒的拟人停顿：这段停顿逐次实测、按群限速且不占 CPU，保留它只会显示产品节奏而不是处理能力。cron 语音一行同样把语音合成模型与 Telegram 换成固定应答（约 11 秒的 WAV），包含 Base64 解码、WAV 解析、Opus 编码与发送边界；合成在生产中位于 AI Worker，这一行在同一进程内串起两侧，不含线程间传递。cron.json 一行只量中途变更的开销，不执行任务：任务表取生产上限（128 个任务、每个 16 个动作，本地来源相对数据根），每次改动其中 1 个任务后按生产顺序读取并严格解析六份可热重载文件（含逐项核对本地来源）、替换快照并按任务名对账调度器；改写与写盘属于部署方，不计时；文件监听的防抖等待、随后的广告检测与 AI 闲聊可用性重算和热重载日志也不计入。Mini App 五行分别覆盖同步鉴权与资源输出的关键路径：API 请求一行从 `Bun.serve` 路由处理器入口跑完同步鉴权流水线（请求头护栏、Telegram WebApp `initData` HMAC-SHA256 签名与超管身份核验、45 分钟二次认证会话核验）、受管群状态与 QA/热消息计数汇总、经真实 Disk I/O Worker 读取过去 24 小时入群日志并按 1–24 小时滑窗聚合、以及 AES-256-GCM 加密信封响应封装、解密与 JSON 解析；其余四行分别隔离测量未授权拒绝页预切分属性注入、单页门禁 Cookie 放行、TLS 模式预检 Ed25519 验签与临时 X25519 ECDH 协商加密登录签发 256-bit 会话临时密钥，以及带 `?e=` 加密查询的受保护图库资源读取本地开销。

| 生产动作 | 完整处理能力 | 平均单次耗时 | 典型单次耗时 (p50) | 慢请求耗时 (p95) | 最慢单次 | 业务记录吞吐 | 块设备写 | 波动 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 追加 1 条入群日志并收到落盘回执<br><code>join-log-append</code> | 943 次/s | 1.06 ms | 952.0 µs | 1.52 ms | 10.11 ms | 943 条记录/s | 3.91 MiB | ±5.9% |
| 批量写入 128 条身份策略并收到落盘回执<br><code>identity-policy-write</code> | 330 次/s | 3.04 ms | 2.81 ms | 5.07 ms | 17.32 ms | 42,183 条记录/s | 21.42 MiB | ±4.7% |
| 累计 1 条临时广告免检活动并收到 SQLite 精确回执<br><code>temporary-whitelist-write</code> | 680 次/s | 1.47 ms | 1.38 ms | 2.00 ms | 7.00 ms | 680 条记录/s | 3.15 MiB | ±1.6% |
| 写入 1 群状态并收到 SQLite 落盘回执<br><code>chat-state-write</code> | 646 次/s | 1.56 ms | 1.38 ms | 2.18 ms | 12.44 ms | 646 条记录/s | 3.13 MiB | ±7.7% |
| 写入 1 条群问答并收到 SQLite 落盘回执<br><code>chat-qa-write</code> | 614 次/s | 1.63 ms | 1.50 ms | 2.24 ms | 7.10 ms | 614 条记录/s | 3.13 MiB | ±1.9% |
| 重写 1 份 AI 记忆快照并收到落盘回执<br><code>ai-memory-snapshot</code> | 413 次/s | 2.42 ms | 2.24 ms | 3.48 ms | 14.09 ms | 413 条记录/s | 5.55 MiB | ±2.7% |
| 追加 1 条诊断日志并收到落盘回执<br><code>diagnostic-log</code> | 794 次/s | 1.26 ms | 1.18 ms | 1.74 ms | 7.14 ms | 794 条记录/s | 4.11 MiB | ±4.0% |
| 广告检测：完整判定并处置 1 条群消息（不含网络）<br><code>ad-detect-command</code> | 538 次/s | 1.86 ms | 1.75 ms | 2.48 ms | 5.03 ms | 538 条记录/s | 1.82 MiB | ±3.4% |
| ai_chat：生成并发送 1 轮回复（不含网络与拟人停顿）<br><code>ai-reply-command</code> | 4,195 次/s | 237.8 µs | 184.1 µs | 421.2 µs | 1.31 ms | 4,195 条记录/s | 0 B | ±8.5% |
| cron send_voice：合成、编码并发送 1 条语音（不含网络）<br><code>cron-send-voice</code> | 9 次/s | 116.8 ms | 116.3 ms | 121.8 ms | 123.0 ms | 9 条记录/s | 0 B | ±1.7% |
| cron.json 中途改动 1 个任务：热重载并重排调度（满规格任务表）<br><code>cron-config-reload</code> | 114 次/s | 8.77 ms | 8.29 ms | 10.18 ms | 13.70 ms | 114 条记录/s | 7.31 MiB | ±2.6% |
| Mini App API 请求：完整鉴权链、群详情状态聚合与入群日志 24h 查询（GET /api/chats/detail?e=...）<br><code>mini-app-api-request</code> | 2,855 次/s | 349.7 µs | 300.9 µs | 482.7 µs | 4.10 ms | 2,855 条记录/s | 0 B | ±3.9% |
| Mini App 未授权拒绝页：诊断参数计算与 reject.html 属性注入（serveMiniAppRejectHtml）<br><code>mini-app-reject-page</code> | 24,049 次/s | 41.32 µs | 27.37 µs | 71.01 µs | 798.8 µs | 24,049 条记录/s | 0 B | ±1.2% |
| Mini App 单页门禁放行：Cookie HMAC-SHA256 验签与锁定检查（evaluateMiniAppPageGateRequest）<br><code>mini-app-page-gate-allow</code> | 249,053 次/s | 3.852 µs | 3.184 µs | 7.668 µs | 32.97 µs | 249,053 条记录/s | 28.00 KiB | ±1.3% |
| Mini App ECDH 登录协商：预检 Ed25519 验签临时 X25519 公钥、HKDF 派生方向密钥与加密登录签发 45 分钟 AES PSK（GET /api/auth/precheck → POST /api/auth/login）<br><code>mini-app-auth-login</code> | 1,440 次/s | 693.3 µs | 662.0 µs | 839.4 µs | 4.22 ms | 1,440 条记录/s | 364.00 KiB | ±1.2% |
| Mini App 受保护图库资源：双层会话与加密查询 ?e= 鉴权及图片响应读取（GET /api/gallery/file?e=...）<br><code>mini-app-gallery-asset</code> | 5,229 次/s | 190.6 µs | 164.6 µs | 244.3 µs | 4.03 ms | 5,229 条记录/s | 0 B | ±2.0% |

## 存储 · SQLite 与主线程缓存

> 复用 `bun run perf:identity-database` 的实现；「冷」指连接页缓存与语句缓存为空，不声称绕过操作系统页缓存。

| 操作 | 每秒调用 | 平均批次耗时 | 块设备写 | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- | --- |
| 查询主线程身份 LRU 缓存<br><code>main-lru-read</code> | 41,476,244 次/s | 193.1 ns | 0 B | 10.48 KiB | ±3.0% |
| 主线程身份写透 SQLite 并等待回执<br><code>main-write-through-acked</code> | 44,045 次/s | 2.91 ms | 56.55 MiB | 21.06 KiB | ±2.2% |
| SQLite 查询（复用热连接）<br><code>storage-read-hot-connection</code> | 396,744 次/s | 20.17 µs | 5.31 MiB | 29.58 KiB | ±1.6% |
| SQLite 查询（每批新建连接）<br><code>storage-read-cold-connection</code> | 9,892 次/s | 808.9 µs | 34.02 MiB | 234.48 KiB | ±1.5% |
| SQLite 事务写入（复用热连接）<br><code>storage-write-hot-connection</code> | 58,979 次/s | 2.17 ms | 73.18 MiB | 165.06 KiB | ±2.5% |
| SQLite 事务写入（每批新建连接）<br><code>storage-write-cold-connection</code> | 18,560 次/s | 6.93 ms | 12.62 MiB | 415.75 KiB | ±6.8% |

## 容器与算法

> 生产选用的容器与算法：普通配额窗口与有界反刷群入群窗口均使用 `TimestampDeque`，AI 滚动记忆缓冲用 `BoundedDeque`；这里单独量容器本身的成本。

| 容器 | 典型单次耗时 | 每秒调用 | 峰值 RSS | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- | --- |
| 有配额上限的滑动时间窗口记账与过期淘汰<br><code>quota-timestamp-window</code> | 16.7 ns | 59,916,478 次/s | 101.47 MiB | 23.26 KiB | ±1.8% |
| 有界入群滑窗的饱和记账与过期淘汰<br><code>join-timestamp-window</code> | 27.5 ns | 36,381,159 次/s | 93.22 MiB | 28.73 KiB | ±4.3% |
| AI 有界滚动记忆追加与淘汰<br><code>bounded-rolling-buffer</code> | 15.4 ns | 65,672,383 次/s | 101.91 MiB | 28.93 KiB | ±11.0% |

## 入群日志 · 25 万容量线

> 25 万条满库入群日志上跑当前实现的快照与容量裁剪。

| 操作 | 耗时 | GC 前分配 | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- |
| 复制 25 万条入群日志快照<br><code>snapshot</code> | 79.82 ms | 1.01 MiB | 5.05 KiB | ±0.5% |
| 把 25 万条入群日志裁剪到容量上限<br><code>capacity</code> | 3.67 ms | 0 B | -4.76 KiB | ±6.2% |

> 复现：`bun run perf:full`。

<!-- performance-benchmark:end -->

---

<div align="center">

[← 上一页：10 Mini App 设置与推荐配置](10-mini-app.md) · [📚 开发者文档首页](content-table.md) · [⬆️ 回到顶部](#11-性能基准) · [下一页：12 常见问题 →](12-faq.md)

</div>
