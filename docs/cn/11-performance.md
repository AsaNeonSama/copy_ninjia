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

最近一次热路径门禁于 2026-12-23 08:52 UTC 在 Bun 1.5.0（`9749a871a`）上通过，延迟与 GC 软告警均为 0。校准覆盖 16 个场景，每个场景分别在 10 个独立子进程中测量稳态剖析和留存内存。校准与门禁实测结果见 [`performance-result.json`](../../performance-result.json) 的 `hotPathProfileGate`。

专项测试场景以及 `bun run perf:disk-transport` 的测量边界与复现步骤，请参阅 [05 开发流程与质量门禁](05-dev-workflow.md#专项场景与传输压力验证)。专项测试输出与热路径门禁数据独立记录，不会覆盖下方的全量基准区块。

<!-- performance-benchmark:start -->

**最近一次全量基准** · Bun 1.5.0 · 3 轮取平均 · 2026-12-23T08:55:34Z · 进程启动到本地恢复就绪 335.2 ms · 单条群消息进入主干并完成基础分发 106.9 ns · ai_chat：生成并发送 1 轮回复（不含网络与拟人停顿） 184.6 µs / 4,617 次/s · 广告检测：完整判定并处置 1 条群消息（不含网络） 1.67 ms / 518 次/s

## 运行环境

| 指标 | 读数 |
| --- | --- |
| 运行时 | Bun 1.5.0 (`9749a871ac9f4fec0bc51eea60116890314e5e37`) |
| 内核 | linux 6.8.0-155-generic · x64 |
| CPU 核心数 | 4 |
| 内存 | 7.76 GiB |
| 轮数 | 3 |
| mock 数据根 | `performance/` |
| 出数时间 | 2026-12-23T08:55:34Z |

## 总吞吐与总读写（每轮）

> 读写取自 `/proc/self/io`，覆盖冷启动、链路与存储三类子进程的整个生命周期（含各自建 fixture 的那一段）；热路径与容量线子进程是纯进程内计算，不产生文件读写。「块设备读」常年为 0 是正常的：fixture 刚写完就读，全部命中操作系统页缓存，本基准不清页缓存。

| 指标 | 读数 |
| --- | --- |
| 被测操作数 | 448,448,253 |
| 进程读入 | 184.50 MiB |
| 进程写出 | 185.48 MiB |
| 块设备读 | 121.33 KiB |
| 块设备写 | 235.67 MiB |
| 读系统调用 | 49,989 |
| 写系统调用 | 128,340 |
| mock 根落盘 | 15.11 MiB |
| mock 根文件数 | 144 |

## 冷路径 · 启动恢复

> 满库 fixture 上跑真实启动恢复，按 `packages/app/lifecycle.ts` 的 init 顺序逐段计时；不含 `bot.init()`、命令菜单注册与黑名单补扫等联网握手，也不含两个业务 Worker 的创建。

| 启动阶段 | 耗时 | 波动 |
| --- | --- | --- |
| 加载生产模块<br><code>module-graph</code> | 101.0 ms | ±3.2% |
| 取得数据根单实例锁<br><code>instance-lock</code> | 13.14 ms | ±23.2% |
| 清理中断残留的原子写临时文件并校验配置目录布局<br><code>orphan-cleanup</code> | 1.46 ms | ±0.5% |
| 读取并严格解析运行状态<br><code>state-load</code> | 1.45 ms | ±2.5% |
| 校验部署配置与 AI 人设<br><code>deployment-inputs</code> | 5.93 ms | ±3.1% |
| 创建 Disk I/O Worker<br><code>disk-io-init</code> | 967.6 µs | ±3.6% |
| 从 SQLite 与快照恢复数据<br><code>persisted-load</code> | 192.5 ms | ±3.3% |
| 填充主线程热缓存<br><code>hydrate</code> | 6.09 ms | ±15.2% |
| 进程启动到本地恢复就绪<br><code>ready-total</code> | 335.2 ms | ±2.8% |

> 本轮恢复：8,192 条白名单 · 8,192 条黑名单 · 25 群状态 · 375 条群问答 · 25 份 AI 记忆快照；进程峰值 RSS 101.29 MiB。

## 热路径 · 生产函数

> 每个场景一个独立进程，预热后取 7 个样本的中位数；吞吐由中位延迟折算。

| 场景 | 典型单次耗时 | 每秒调用 | 峰值 RSS | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- | --- |
| 单条群消息进入主干并完成基础分发<br><code>incoming-message-spine</code> | 106.9 ns | 9,358,160 次/s | 89.34 MiB | 24.54 KiB | ±1.2% |
| AI 开启后一条直接唤起的媒体消息构造触发上下文与记录载荷<br><code>ai-media-direct-trigger</code> | 3.0 ns | 334,689,361 次/s | 99.44 MiB | 23.44 KiB | ±5.4% |
| 解析无 username 的发送者身份<br><code>sender-no-username</code> | 1.1 ns | 904,343,173 次/s | 82.16 MiB | 29.31 KiB | ±0.7% |
| 解析 username 未变化的发送者身份<br><code>sender-stable-username</code> | 13.6 ns | 73,730,189 次/s | 82.53 MiB | 27.31 KiB | ±0.8% |
| 同群内用户与频道马甲混合发言时解析发送者身份<br><code>sender-mixed-identity</code> | 31.5 ns | 31,785,590 次/s | 83.40 MiB | 26.51 KiB | ±0.8% |
| 拒绝机器人自身的空消息<br><code>self-sent-empty</code> | 0.8 ns | 1,194,320,196 次/s | 80.26 MiB | 27.49 KiB | ±1.2% |
| 机器人刚发过消息时判定一条群消息是否为自发回环<br><code>self-sent-active</code> | 42.7 ns | 23,444,584 次/s | 82.23 MiB | 27.43 KiB | ±2.6% |
| 直接读取当前群状态<br><code>chat-state-read</code> | 4.1 ns | 242,259,156 次/s | 80.61 MiB | 28.72 KiB | ±2.4% |
| 从群状态 Map 查询一群<br><code>chat-state-map-read</code> | 9.8 ns | 102,065,183 次/s | 81.83 MiB | 28.39 KiB | ±4.0% |
| 更新 AI 活跃度滑动窗口<br><code>ai-activity-window</code> | 33.1 ns | 30,482,909 次/s | 85.16 MiB | 28.48 KiB | ±9.7% |
| AI 活跃度 LRU 未命中并新建记录<br><code>ai-activity-lru-miss</code> | 436.3 ns | 2,292,395 次/s | 103.82 MiB | 28.24 KiB | ±1.5% |
| 查询本地身份权限<br><code>identity-permission-read</code> | 41.8 ns | 23,896,751 次/s | 87.23 MiB | 27.42 KiB | ±0.5% |
| 推进临时广告免检日内已达标稳态与授权边沿<br><code>temporary-whitelist-activity</code> | 31.5 ns | 31,784,485 次/s | 92.10 MiB | 28.63 KiB | ±2.6% |
| 查询已有刷屏控制窗口<br><code>flood-window-hit</code> | 46.5 ns | 21,514,614 次/s | 84.60 MiB | 29.06 KiB | ±1.2% |
| 刷屏控制窗口增长与淘汰<br><code>flood-window-growth</code> | 194.9 ns | 5,139,461 次/s | 94.53 MiB | 19.91 KiB | ±4.4% |
| 刷屏控制窗口稳态更新<br><code>flood-window-steady</code> | 223.8 ns | 4,478,429 次/s | 133.64 MiB | 22.72 KiB | ±4.6% |
| 广告检测空元数据快速路径<br><code>ad-empty-metadata</code> | 4.9 ns | 205,488,581 次/s | 81.80 MiB | 27.26 KiB | ±6.3% |
| 复制广告候选的 Worker 消息载荷<br><code>ad-wire-clone</code> | 81.5 ns | 12,272,921 次/s | 88.71 MiB | 24.38 KiB | ±1.6% |
| 广告检测队列满载拒绝<br><code>ad-capacity-reject</code> | 21.4 ns | 46,831,327 次/s | 93.92 MiB | 25.12 KiB | ±1.8% |
| 构造一条 AI 上下文消息<br><code>buffered-message-build</code> | 145.2 ns | 6,891,094 次/s | 101.34 MiB | 31.07 KiB | ±2.4% |
| 把 AI 群聊上下文渲染成提示词<br><code>transcript-render</code> | 35.57 µs | 28,123 次/s | 107.10 MiB | 21.88 KiB | ±1.6% |
| 提取回复引用<br><code>reply-reference</code> | 28.4 ns | 35,919,392 次/s | 92.13 MiB | 23.21 KiB | ±14.1% |
| 从 Telegram entity 提取 @ 提及<br><code>mention-facts</code> | 32.2 ns | 31,091,838 次/s | 83.56 MiB | 27.25 KiB | ±1.5% |
| 无 entity 文本的提及快速路径<br><code>mention-facts-plain</code> | 4.1 ns | 243,218,857 次/s | 82.15 MiB | 27.79 KiB | ±2.6% |
| 更新 gag 发言计数<br><code>gag-speak-counter</code> | 35.6 ns | 28,222,171 次/s | 90.37 MiB | 24.35 KiB | ±5.8% |
| 认领运势发送回执<br><code>luck-receipt-fast-path</code> | 17.1 ns | 58,350,375 次/s | 82.05 MiB | 28.35 KiB | ±1.6% |
| 按百分比查询运势档位<br><code>luck-tier-table</code> | 13.8 ns | 72,777,022 次/s | 81.49 MiB | 27.49 KiB | ±6.5% |
| 检查无需脱敏的日志文本<br><code>redact-clean-log</code> | 72.2 ns | 13,848,105 次/s | 81.34 MiB | 27.12 KiB | ±1.6% |
| Mini App 后端：双层鉴权与受管群列表状态汇总查询<br><code>mini-app-status-route</code> | 6.066 µs | 164,884 次/s | 101.03 MiB | 29.71 KiB | ±1.4% |
| Mini App 前端：状态看板比对、格式化与折叠/滑块逐帧动画计算<br><code>mini-app-frontend-render</code> | 693.7 ns | 1,441,551 次/s | 101.74 MiB | 33.75 KiB | ±0.5% |

## 完整流程 · 命令与落盘动作

> 每行都从生产入口跑到动作名称所写的完成点；「完整处理能力」表示单进程每秒能完整跑完多少次。前七行驱动真实 Disk I/O Worker，并计时到 durable 回执。广告检测与 `ai_chat` 两行把模型和 Telegram 替换为进程内固定应答，因此包含提示词、状态机、处置、序列化和磁盘等全部本地工作，但不含网络。`ai_chat` 到消息发送完成为止，不把 30 秒定时批量执行的记忆快照强摊到每轮回复；该成本由 AI 记忆快照行单列。它还扣除了发送前 1.5–7.5 秒的拟人停顿：这段停顿逐次实测、按群限速且不占 CPU，保留它只会显示产品节奏而不是处理能力。cron 语音一行同样把语音合成模型与 Telegram 换成固定应答（约 11 秒的 WAV），包含 Base64 解码、WAV 解析、Opus 编码与发送边界；合成在生产中位于 AI Worker，这一行在同一进程内串起两侧，不含线程间传递。cron.json 一行只量中途变更的开销，不执行任务：任务表取生产上限（128 个任务、每个 16 个动作，本地来源相对数据根），每次改动其中 1 个任务后按生产顺序读取并严格解析六份可热重载文件（含逐项核对本地来源）、替换快照并按任务名对账调度器；改写与写盘属于部署方，不计时；文件监听的防抖等待、随后的广告检测与 AI 闲聊可用性重算和热重载日志也不计入。Mini App 五行分别覆盖同步鉴权与资源输出的关键路径：API 请求一行从 `Bun.serve` 路由处理器入口跑完同步鉴权流水线（请求头护栏、Telegram WebApp `initData` HMAC-SHA256 签名与超管身份核验、45 分钟二次认证会话核验）、受管群状态与 QA/热消息计数汇总、经真实 Disk I/O Worker 读取过去 24 小时入群日志并按 1–24 小时滑窗聚合、以及 AES-256-GCM 加密信封响应封装、解密与 JSON 解析；其余四行分别隔离测量未授权拒绝页预切分属性注入、单页门禁 Cookie 放行、TLS 模式预检 Ed25519 验签与临时 X25519 ECDH 协商加密登录签发 256-bit 会话临时密钥，以及带 `?e=` 加密查询的受保护图库资源读取本地开销。

| 生产动作 | 完整处理能力 | 平均单次耗时 | 典型单次耗时 (p50) | 慢请求耗时 (p95) | 最慢单次 | 业务记录吞吐 | 块设备写 | 波动 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 追加 1 条入群日志并收到落盘回执<br><code>join-log-append</code> | 750 次/s | 1.33 ms | 1.19 ms | 1.81 ms | 11.98 ms | 750 条记录/s | 3.91 MiB | ±2.5% |
| 批量写入 128 条身份策略并收到落盘回执<br><code>identity-policy-write</code> | 343 次/s | 2.92 ms | 2.65 ms | 5.42 ms | 16.75 ms | 43,947 条记录/s | 21.42 MiB | ±3.9% |
| 累计 1 条临时广告免检活动并收到 SQLite 精确回执<br><code>temporary-whitelist-write</code> | 717 次/s | 1.40 ms | 1.30 ms | 1.82 ms | 6.80 ms | 717 条记录/s | 3.15 MiB | ±7.2% |
| 写入 1 群状态并收到 SQLite 落盘回执<br><code>chat-state-write</code> | 679 次/s | 1.48 ms | 1.31 ms | 1.98 ms | 9.55 ms | 679 条记录/s | 3.13 MiB | ±6.5% |
| 写入 1 条群问答并收到 SQLite 落盘回执<br><code>chat-qa-write</code> | 699 次/s | 1.43 ms | 1.30 ms | 1.78 ms | 7.70 ms | 699 条记录/s | 3.13 MiB | ±2.6% |
| 重写 1 份 AI 记忆快照并收到落盘回执<br><code>ai-memory-snapshot</code> | 454 次/s | 2.20 ms | 2.04 ms | 3.03 ms | 9.58 ms | 454 条记录/s | 5.55 MiB | ±2.8% |
| 追加 1 条诊断日志并收到落盘回执<br><code>diagnostic-log</code> | 790 次/s | 1.27 ms | 1.19 ms | 1.78 ms | 5.26 ms | 790 条记录/s | 4.11 MiB | ±3.3% |
| 广告检测：完整判定并处置 1 条群消息（不含网络）<br><code>ad-detect-command</code> | 518 次/s | 1.94 ms | 1.67 ms | 3.50 ms | 9.66 ms | 518 条记录/s | 1.82 MiB | ±6.7% |
| ai_chat：生成并发送 1 轮回复（不含网络与拟人停顿）<br><code>ai-reply-command</code> | 4,617 次/s | 213.3 µs | 184.6 µs | 412.4 µs | 549.8 µs | 4,617 条记录/s | 0 B | ±2.9% |
| cron send_voice：合成、编码并发送 1 条语音（不含网络）<br><code>cron-send-voice</code> | 9 次/s | 116.4 ms | 116.1 ms | 120.8 ms | 122.0 ms | 9 条记录/s | 0 B | ±1.6% |
| cron.json 中途改动 1 个任务：热重载并重排调度（满规格任务表）<br><code>cron-config-reload</code> | 105 次/s | 9.53 ms | 8.84 ms | 12.67 ms | 15.19 ms | 105 条记录/s | 7.31 MiB | ±4.2% |
| Mini App API 请求：完整鉴权链、群详情状态聚合与入群日志 24h 查询（GET /api/chats/detail?e=...）<br><code>mini-app-api-request</code> | 2,925 次/s | 340.8 µs | 297.7 µs | 470.4 µs | 4.03 ms | 2,925 条记录/s | 0 B | ±0.9% |
| Mini App 未授权拒绝页：诊断参数计算与 reject.html 属性注入（serveMiniAppRejectHtml）<br><code>mini-app-reject-page</code> | 29,876 次/s | 33.25 µs | 18.76 µs | 63.61 µs | 888.9 µs | 29,876 条记录/s | 0 B | ±1.8% |
| Mini App 单页门禁放行：Cookie HMAC-SHA256 验签与锁定检查（evaluateMiniAppPageGateRequest）<br><code>mini-app-page-gate-allow</code> | 260,825 次/s | 3.664 µs | 2.959 µs | 5.937 µs | 45.06 µs | 260,825 条记录/s | 28.00 KiB | ±2.3% |
| Mini App ECDH 登录协商：预检 Ed25519 验签临时 X25519 公钥、HKDF 派生方向密钥与加密登录签发 45 分钟 AES PSK（GET /api/auth/precheck → POST /api/auth/login）<br><code>mini-app-auth-login</code> | 1,402 次/s | 712.1 µs | 670.4 µs | 913.2 µs | 3.80 ms | 1,402 条记录/s | 364.00 KiB | ±1.2% |
| Mini App 受保护图库资源：双层会话与加密查询 ?e= 鉴权及图片响应读取（GET /api/gallery/file?e=...）<br><code>mini-app-gallery-asset</code> | 5,219 次/s | 190.9 µs | 158.6 µs | 268.8 µs | 3.47 ms | 5,219 条记录/s | 0 B | ±1.9% |

## 存储 · SQLite 与主线程缓存

> 复用 `bun run perf:identity-database` 的实现；「冷」指连接页缓存与语句缓存为空，不声称绕过操作系统页缓存。

| 操作 | 每秒调用 | 平均批次耗时 | 块设备写 | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- | --- |
| 查询主线程身份 LRU 缓存<br><code>main-lru-read</code> | 39,398,633 次/s | 203.1 ns | 0 B | 13.20 KiB | ±1.8% |
| 主线程身份写透 SQLite 并等待回执<br><code>main-write-through-acked</code> | 50,321 次/s | 2.54 ms | 56.55 MiB | 17.10 KiB | ±2.2% |
| SQLite 查询（复用热连接）<br><code>storage-read-hot-connection</code> | 355,333 次/s | 22.54 µs | 5.31 MiB | 23.05 KiB | ±3.2% |
| SQLite 查询（每批新建连接）<br><code>storage-read-cold-connection</code> | 8,905 次/s | 898.9 µs | 34.02 MiB | 218.49 KiB | ±2.4% |
| SQLite 事务写入（复用热连接）<br><code>storage-write-hot-connection</code> | 57,255 次/s | 2.24 ms | 73.18 MiB | 156.63 KiB | ±4.2% |
| SQLite 事务写入（每批新建连接）<br><code>storage-write-cold-connection</code> | 17,995 次/s | 7.13 ms | 12.62 MiB | 440.46 KiB | ±4.9% |

## 容器与算法

> 生产选用的容器与算法：普通配额窗口与有界反刷群入群窗口均使用 `TimestampDeque`，AI 滚动记忆缓冲用 `BoundedDeque`；这里单独量容器本身的成本。

| 容器 | 典型单次耗时 | 每秒调用 | 峰值 RSS | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- | --- |
| 有配额上限的滑动时间窗口记账与过期淘汰<br><code>quota-timestamp-window</code> | 16.8 ns | 59,860,688 次/s | 84.57 MiB | 24.13 KiB | ±6.6% |
| 有界入群滑窗的饱和记账与过期淘汰<br><code>join-timestamp-window</code> | 27.7 ns | 36,117,451 次/s | 84.66 MiB | 28.59 KiB | ±3.6% |
| AI 有界滚动记忆追加与淘汰<br><code>bounded-rolling-buffer</code> | 17.6 ns | 57,239,855 次/s | 92.34 MiB | 30.51 KiB | ±6.7% |

## 入群日志 · 25 万容量线

> 25 万条满库入群日志上跑当前实现的快照与容量裁剪。

| 操作 | 耗时 | GC 前分配 | GC 后留存 | 波动 |
| --- | --- | --- | --- | --- |
| 复制 25 万条入群日志快照<br><code>snapshot</code> | 84.34 ms | 1.05 MiB | 6.20 KiB | ±0.8% |
| 把 25 万条入群日志裁剪到容量上限<br><code>capacity</code> | 3.49 ms | 0 B | -7.38 KiB | ±2.2% |

> 复现：`bun run perf:full`。

<!-- performance-benchmark:end -->

---

<div align="center">

[← 上一页：10 Mini App 设置与推荐配置](10-mini-app.md) · [📚 开发者文档首页](content-table.md) · [⬆️ 回到顶部](#11-性能基准) · [下一页：12 常见问题 →](12-faq.md)

</div>
