[中文](zh.md) / [English](en.md) / [日本語](ja.md)

# 部署配置说明

本目录保存可提交到 Git 的结构示例。机器人实际读取的是项目根目录下受 Git 忽略的 `config/` 目录。示例中的 token、API key、用户 ID、模型名和端点都需要按实际部署环境填写，**不能直接用于生产**。

首次部署可以只复制不存在的 JSON 文件；`g-auth.json` 示例只示意结构，`cron.json` 示例只示意定时任务写法，两者都不要直接复制：

```bash
mkdir -p config/static config/dynamic
for example in config_example/static/*.json config_example/dynamic/*.json; do
  case "${example##*/}" in
    g-auth.json | cron.json) ;;
    *) cp -n "$example" "config/${example#config_example/}" ;;
  esac
done
```

> [!CAUTION]
> 不要使用会覆盖已有文件的复制命令，也不要把 `config_example/` 当作部署配置的备份。`config/` 包含凭据，默认建议仅开放服务账号读取权限；仅在启用 Mini App「配置编辑」在线保存时，按需为服务账号开放 `config/dynamic/` 和/或 `config/static/` 的写入与原子替换权限（新建可选文件默认 `0600`）。

`config/` 严格按生效机制实施三级目录白名单（`config/` 顶层仅允许 `static/` 与 `dynamic/` 两个子目录）：
- `config/static/`：仅允许 `bot.json`、`g-auth.json`，修改后**必须重启服务**生效。
- `config/dynamic/`：仅允许 `assets.json`、`ad_detect.json`、`agent.json`、`mood.json`、`stickers.json`、`cron.json`，运行中修改会自动热重载生效。
- `config/dynamic/` 必须是已存在的目录（可以为空）；若目录路径被非目录占用，或任一层级出现未声明条目（含错放或旧版文件如 `telegram.json`、`ad_samples.json`，隐藏/交换/备份文件、额外子目录及悬空软链接），启动阶段直接拒绝。
- 热重载期间若 `config/dynamic/` 出现非白名单条目，整轮重载会被拒绝并保留当前已生效快照。
- 白名单、黑名单、广告贴纸包/表情包黑名单和群状态保存在运行时数据根的 `database/storage.sqlite` 中，不属于部署配置文件。

所有 JSON 文件均执行严格 schema 校验：未知字段、拼写错误、类型不符、非法枚举或越界取值都会在启动阶段或热重载时被拒绝，**绝不静默修正或忽略**。

---

## 配置文件概览

<table width="100%">
<thead>
  <tr>
    <th width="22%" align="left">配置文件</th>
    <th width="16%" align="left">生效机制</th>
    <th width="36%" align="left">主要配置内容</th>
    <th width="26%" align="left">缺失时的运行行为</th>
  </tr>
</thead>
<tbody>
  <tr>
    <td><code>static/bot.json</code></td>
    <td><nobr>静态（需重启）</nobr></td>
    <td>Telegram Bot Token、唯一超级管理员、日志级别、默认语气、时区与可选 Mini App 控制台</td>
    <td><b>拒绝启动（致命错误）</b></td>
  </tr>
  <tr>
    <td><code>dynamic/agent.json</code></td>
    <td><nobr>动态（热重载）</nobr></td>
    <td>各项 AI 模型的调用协议、凭据、端点与参数</td>
    <td>缺对话核心能力（<code>AGENT_AI_CHAT_REQUIRED_CAPABILITIES</code>）时 AI 闲聊停摆；缺可选能力时对应工具关闭</td>
  </tr>
  <tr>
    <td><code>dynamic/stickers.json</code></td>
    <td><nobr>动态（热重载）</nobr></td>
    <td>供 AI 发送的 Telegram 贴纸包 short name 列表</td>
    <td>AI 对话停摆（但不拒绝启动）</td>
  </tr>
  <tr>
    <td><code>dynamic/mood.json</code></td>
    <td><nobr>动态（热重载）</nobr></td>
    <td>AI 心情列表、抽取基础权重与环境倍率</td>
    <td>AI 对话停摆（但不拒绝启动）</td>
  </tr>
  <tr>
    <td><code>dynamic/ad_detect.json</code></td>
    <td><nobr>动态（热重载）</nobr></td>
    <td>广告处罚设置与广告分类正例参考样本</td>
    <td>广告检测停摆（但不拒绝启动）</td>
  </tr>
  <tr>
    <td><code>dynamic/cron.json</code></td>
    <td><nobr>动态（热重载）</nobr></td>
    <td>定时发送任务表（文字、图片、文件、语音、摘要）</td>
    <td>无定时任务调度</td>
  </tr>
  <tr>
    <td><code>dynamic/assets.json</code></td>
    <td><nobr>动态（热重载）</nobr></td>
    <td><code>/h_image</code> 专用图库路径、默认头像与缩略图直链</td>
    <td>取内置默认值（<code>DEFAULT_ASSET_CONFIG</code>）</td>
  </tr>
  <tr>
    <td><code>static/g-auth.json</code></td>
    <td><nobr>静态（需重启）</nobr></td>
    <td>Google Cloud 翻译服务账号密钥（RSA PEM）</td>
    <td>翻译功能停摆（但不拒绝启动）</td>
  </tr>
</tbody>
</table>

> [!NOTE]
> AI 人设默认使用内置的雌小鬼人设；项目根目录下可放置不受版本控制的 `prompt/persona.md` 自定义人设，AI `send_voice` 的工具说明同样可用 `prompt/voice_tool.md` 整份替换，两者修改后须重启；示例见 [`prompt_example/persona.md`](../../prompt_example/persona.md) 与 [`prompt_example/voice_tool.md`](../../prompt_example/voice_tool.md)。全群通知与菜单优先采用显式 `atmosphere`；未配置时，自定义人设使用普通文案，内置人设使用雌小鬼文案。

---

## 运行中修改（热重载）

机器人持续监听 `config/dynamic/` 目录。目录最后一次文件事件之后，经 `CONFIG_RELOAD_DEBOUNCE_MS` 去抖窗口触发严格 schema 解析与热重载：

1. **热替换**：解析通过且配置产生变化时，立即更新快照并投递给各 Worker。
2. **校验失败保护**：解析失败时整份变更被拒绝，日志记录具体错误位置（文件路径、字段路径与期望形态），系统继续沿用上一份已生效配置，不中断运行。
3. **功能联动**：
   - 增删 `ad_detect.json` 或 `agent.json` 的 `ad_detect` 段，自动启停广告检测。
   - 增删 `agent.json` 的对话核心能力（`AGENT_AI_CHAT_REQUIRED_CAPABILITIES`：`text` / `summary` / `media`）或 `mood.json` / `stickers.json`，自动启停 AI 闲聊。
   - 可选能力（`image`、`tts`、`web_search`）的变更即时生效。
4. **跨配置依赖校验**：
   - `cron.json` 中的 `send_voice` 强依赖 `agent.tts`：未配 `tts` 时含语音的 cron 配置整份拒绝；任务表仍含 `send_voice` 时，去掉 `agent.tts` 的 `agent.json` 变更同样整份拒绝。
   - `send_web_digest` 强依赖对话核心能力，校验口径相同。启动时同一核对在 `cron.json` 之前校验 `agent.json`，缺依赖则拒绝启动。
5. **贴纸与图库**：
   - `stickers.json` 新增贴纸包立即开始异步建立描述目录；移出白名单的贴纸包不再使用，其集合缓存与已生成的目录随之清理。
   - `assets.json` 中 `random_h_image_dir` 改换路径时若新目录无效，整份变更拒绝。
6. **定时任务增量对账**：`cron.json` 按任务名 diff，未变动任务保持原有调度，修改或删除的任务停止调度，在途一轮在下一个动作、重试或群之前停下，新任务开始调度。

---

## `bot.json`

静态配置文件，路径为 `config/static/bot.json`。修改后必须重启服务生效。

### 配置案例

```json
{
  "bot_token": "replace-with-telegram-bot-token",
  "super_admin_user_id": 987654321,
  "atmosphere": "mesugaki",
  "time_zone": "Asia/Tokyo",
  "log_level": "operation",
  "mini_app": {
    "url": "https://miniapp.example.com",
    "port": 3000,
    "host": "127.0.0.1",
    "password": "replace-with-mini-app-password"
  }
}
```

### 键说明

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `bot_token` | `string` | **必填** | 非空字符串，不能等于 `TELEGRAM_BOT_TOKEN_PLACEHOLDER` | BotFather 发放的 Telegram Bot API Token，形如 `123456:ABC...`，属于核心敏感凭据 |
| `super_admin_user_id` | `number` | **必填** | 正安全整数（`> 0`） | 唯一超级管理员的 Telegram 用户数字 ID（非用户名），天生拥有全部可授予权限，无需写入数据库 |
| `atmosphere` | `string` | 可选 | `"mesugaki"` 或 `"normal"`；首尾空白去掉后严格校验，缺省按是否配置自定义人设选择 | 机器人系统通知与命令回执的语气风格；显式配置优先（`mesugaki` 雌小鬼，`normal` 普通）。未配置时，存在 `prompt/persona.md` 使用普通风格，否则使用雌小鬼风格；不改变 AI 人设 |
| `time_zone` | `string` | 可选 | IANA 时区名，缺省 `DEFAULT_BOT_TIME_ZONE`；首尾空白去掉后严格校验 | 默认日历时区：运势、日志、广告累计、AI 时间、每日维护与未指定时区的 cron 共用；仅为 `TOKYO_TIME_ZONE`（含缺省）时注册东京天气工具；非法值拒绝启动。数据根建库时绑定该时区，之后更换会被启动拒绝，见 [07 运维与排障](../../docs/cn/07-operations.md#日历时区) |
| `log_level` | `string` | 可选 | `LOG_LEVELS` 之一（`"info"`、`"operation"`、`"warn"`、`"error"`），缺省默认 `DEFAULT_LOG_LEVEL`（`"operation"`）；存在时首尾空白去掉后严格校验，非法值拒绝启动 | 统一日志控制台输出与 `logs/<YYYY-MM-DD>.json` 落盘的最低严重度阈值（`info` < `operation` < `warn` < `error`）：`info` 含以下全部与必要内部代码行为记录；`operation` 记录 Telegram `/` 命令、`/wed` 回调、`/qa set` 表单、Mini App 登录/登出及改动操作（含 `warn`/`error`）；`warn` 含警告与错误；`error` 仅记录错误。`info`/`operation`/`warn` 级别日志会在主线程按 32 条批上限或 30 秒间隔缓冲落盘，`error` 日志立即落盘 |
| `mini_app` | `object` | 可选 | 严格对象，仅允许包含 `url`、`port`、`host`、`password` 四个字段（`url`、`port`、`password` 必填，`host` 可选并缺省 `MINI_APP_DEFAULT_HOST`）；缺省时不启动本地 HTTP 服务、不注册路由，也不挂载私聊 `MenuButtonWebApp`；手工从 `config_example/` 复制配置且不使用 Mini App 时须删除该节，或将 `password` 替换为真实密码（占位密码或遗留签名密钥字段拒绝启动） | SuperAdmin 专属 Telegram Mini App 管理面板（Dashboard）配置，完整设置方法与 Cloudflare Tunnel 推荐配置见 [10 Mini App 设置与推荐配置](../../docs/cn/10-mini-app.md) |
| `mini_app.url` | `string` | `mini_app` 存在时**必填** | 合法的绝对 `https://` URL（`MINI_APP_URL_POLICY` 拒绝 userinfo、查询串 `?` 与片段 `#`）；支持配置子路径前缀（如 `https://example.com/sub`），兼容保留或剥离路径前缀的反向代理 | Telegram 客户端加载 WebApp 的公网 HTTPS 入口地址 |
| `mini_app.port` | `number` | `mini_app` 存在时**必填** | `MINI_APP_PORT_MIN`–`MINI_APP_PORT_MAX`（`1`–`65535`）的安全整数，示例配置为 `3000` | 本地 `Bun.serve` HTTP 监听端口 |
| `mini_app.host` | `string` | 可选 | 非空字符串，缺省 `MINI_APP_DEFAULT_HOST`（`"127.0.0.1"`） | 本地 `Bun.serve` HTTP 监听地址 |
| `mini_app.password` | `string` | `mini_app` 存在时**必填** | 非空字符串、至少包含 6 位数字（`0-9`），且不得保留占位值 `MINI_APP_PASSWORD_PLACEHOLDER`；缺省或非法时拒绝启动 | Mini App 首屏访问密码（`initData` 与单次会话基础有效期均为 45 分钟，每次在 5 秒～5 分钟随机冷却后由请求触发滑动续期与密钥轮换，最长 `MINI_APP_SESSION_MAX_LIFETIME_MS` 即 2 小时，最多允许 `MINI_APP_SESSION_MAX` 即 5 个未过期活跃会话与 256-bit 临时密钥；连续输错 3 次锁定超级管理员 ID 30 分钟；在控制台绑定 Google Authenticator TOTP 后首屏改为校验 6 位动态码，解绑后恢复密码登录） |

---

## `agent.json`

动态配置文件，路径为 `config/dynamic/agent.json`。顶层仅包含一个 `agent` 对象，按能力划分，而非按厂商划分。

### 能力清单与依赖

| 能力名称 | 角色类型 | 功能说明 | 依赖要求 |
| --- | --- | --- | --- |
| `text` | **核心必备** | 主群聊回复生成、工具调用调度 | 必须与 `summary`、`media` 同时存在 |
| `summary` | **核心必备** | 压缩长期对话记忆、生成贴纸包自然语言摘要 | 必须存在 |
| `media` | **核心必备** | 图像理解、贴纸图像描述、语音消息识别转写 | 必须存在（多模态能力） |
| `ad_detect` | 可选能力 | 多模态与文本广告消息判定分类器（支持文本、图片、贴纸与自定义表情；`provider: "google"` 与 `provider: "openai"` 支持可选 `use_decision` 调用各自 Decisions API）；刷屏禁言由独立的计数规则处理 | 缺省时广告检测停摆，不影响刷屏禁言 |
| `image` | 可选能力 | 注册 AI 生图工具（如 Grok Imagine、Imagen） | 缺省时 AI 对话不挂载生图工具 |
| `tts` | 可选能力 | AI 语音回复、`/send` 代发语音与 cron 定时语音合成 | 缺省时 AI 语音工具关闭；`cron` 包含 `send_voice` 时强依赖此项 |
| `web_search` | 可选能力 | 独立联网搜索工具（由专属模型执行内建检索） | 缺省时使用 `text` 模型自带的内建搜索 |

### 完整配置案例

```json
{
  "agent": {
    "ad_detect": {
      "provider": "openai",
      "api_key": "replace-with-deepseek-api-key",
      "base_url": "https://api.deepseek.com",
      "model": "deepseek-v4-flash"
    },
    "text": {
      "provider": "google",
      "api_key": "replace-with-google-api-key",
      "model": "gemini-3.5-flash-lite"
    },
    "summary": {
      "provider": "anthropic",
      "api_key": "replace-with-anthropic-api-key",
      "model": "claude-sonnet-5-5",
      "fallback_model": "claude-sonnet-5"
    },
    "media": {
      "provider": "google",
      "api_key": "replace-with-google-api-key",
      "base_url": "https://gateway.ai.cloudflare.com/v1/your-account-id/your-gateway/google-ai-studio",
      "model": "gemini-3.5-flash-lite"
    },
    "image": {
      "provider": "openai",
      "api_key": "replace-with-xai-api-key",
      "base_url": "https://api.x.ai/v1",
      "model": "grok-imagine-image-2.0",
      "image_protocol": "xai",
      "max_reference_images": 5
    },
    "tts": {
      "provider": "google",
      "api_key": "replace-with-google-api-key",
      "model": "gemini-3.8-flash-lite-tts",
      "voice": "en-us-nika",
      "style": "いたずらすきそうな音調が高い小悪魔の甘く、弾むようなツンデレ音色",
      "bot_language": "ja",
      "daily_limit": 100,
      "daily_reserve_quota": 25
    },
    "web_search": {
      "provider": "anthropic",
      "api_key": "replace-with-anthropic-api-key",
      "model": "claude-sonnet-5-5",
      "fallback_model": "claude-sonnet-5",
      "max_calls_per_use": 5
    }
  }
}
```

### 通用键说明

适用于所有能力（`text`、`summary`、`media`、`ad_detect`、`image`、`tts`、`web_search`）：

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `provider` | `string` | **必填** | `AGENT_PROVIDERS`（`"google"`、`"openai"` 或 `"anthropic"`） | 调用协议与 SDK 类型（**注意**：`image` 与 `tts` 仅支持 `"google"` 或 `"openai"`）。兼容 OpenAI 接口的模型（如 DeepSeek、xAI）均填 `"openai"` |
| `api_key` | `string` | **必填** | 非空字符串，不能是 `AGENT_API_KEY_PLACEHOLDERS` 中的占位符 | 该能力专属的 API 密钥 |
| `base_url` | `string` | 可选 | 绝对 HTTPS URL（仅 `LOOPBACK_HOSTS` 本地回环允许 HTTP） | 自定义端点地址。不能包含用户名/密码，不能包含 `#` 片段。缺省时直连对应官方 API |
| `model` | `string` | **必填**（xAI TTS 禁止配置） | 非空字符串 | 端点实际接受的模型名称 |
| `fallback_model` | `string` | 可选 | 非空字符串，不能与 `model` 相同（**仅 `provider: "anthropic"` 时允许**） | `model` 拒答（`stop_reason: "refusal"`）时，用该模型与同一 `api_key`、`base_url` 重发同一请求；回退额度按 best-effort 兑换，回退模型不在 `model` 的 `allowed_fallback_models` 内时按原价计费。回退模型也拒答或未配置时，该请求直接失败、不重试 |

### 生图专属键说明（`agent.image`）

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `image_protocol` | `string` | **OpenAI 必填** | `"openai"`、`"openai-standard"` 或 `"xai"` | 生图请求体协议类型。`provider: "google"` 时**严禁**配置此键 |
| `max_reference_images` | `number` | 可选 | 整数 `1`～`IMAGE_GENERATION_MAX_REFERENCE_IMAGES`，缺省 `IMAGE_GENERATION_DEFAULT_REFERENCE_IMAGES` | 一次生图最多交给模型的参考图张数。触发消息本身或它回复的那张图排第一；该图属于相册时，按相册顺序补上同一相册的其余图片。按所选模型实际支持的输入图片张数填写 |

### 语音合成专属键说明（`agent.tts`）

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `speech_protocol` | `string` | **OpenAI 必填** | `"openai"`（audio/speech）或 `"xai"`（POST /tts） | 语音合成协议。`provider: "google"` 时**严禁**配置此键 |
| `voice` | `string` | **必填** | 非空字符串 | 发音音色标识。Google 可以是内置音色名（如 `en-us-nika`）或 Voice Design ID；OpenAI/xAI 为对应音色名（如 `coral`、`ara`） |
| `style` | `string` | 可选 | 非空字符串，xAI 协议**禁止**配置 | 基础朗读风格提示词。缺省 `TTS_DEFAULT_STYLE` |
| `language` | `string` | 可选 | 非空字符串（BCP-47 语言代码或 `XAI_SPEECH_DEFAULT_LANGUAGE`），**仅 xAI 协议允许** | 随合成请求发送的合成语言，缺省为 `XAI_SPEECH_DEFAULT_LANGUAGE` |
| `bot_language` | `string` | 可选 | `TTS_BOT_LANGUAGES`（`"en"`、`"zh"`、`"ja"`）之一；首尾空白去掉后严格校验，缺省 `TTS_DEFAULT_BOT_LANGUAGE` | AI 语音台词的语言：切换模型可见的语音工具说明与去重规则，并在 AI 回复的合成请求里给基础风格追加该语言的朗读语言要求（xAI 协议不发送；`/send` 与 cron 不追加）。`style` 与 `prompt/voice_tool.md` 不随它切换，更换时建议一并改成对应语言 |
| `daily_limit` | `number` | 可选 | 正安全整数，缺省 `TTS_DEFAULT_DAILY_LIMIT` | 每个计数窗口的语音合成总预算次数；窗口自其内首次请求起算，长度为 `TTS_USAGE_WINDOW_MS` |
| `daily_reserve_quota` | `number` | 可选 | 整数，范围 `0` ～ `daily_limit - 1`，缺省 `TTS_DEFAULT_DAILY_RESERVE_QUOTA` | 预留给 `/send` 和 `cron` 语音任务的独立额度。AI 对话独立使用剩余的 `daily_limit - daily_reserve_quota` 次，两边分别计数 |

### 独立联网检索专属键说明（`agent.web_search`）

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `max_calls_per_use` | `number` | 可选 | 正安全整数（`≥ 1`），缺省 `WEB_SEARCH_DEFAULT_MAX_CALLS_PER_USE` | 每轮对话回复最多调用本地 `web_search` 函数的次数；不限制一次调用内供应商的检索次数，也不作用于 cron 摘要 |

### 广告检测专属键说明（`agent.ad_detect`）

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `use_decision` | `boolean` | 可选 | `true` 或 `false`，缺省 `false`（**仅 `provider: "google"` 或 `"openai"` 允许**；`anthropic` 与其他能力禁止配置） | 为 `true` 时调用对应供应商的 Decisions API（单次多问题评分，广告阈值 `AD_DETECT_DECISION_AD_THRESHOLD`、包归因阈值 `AD_DETECT_DECISION_PACK_THRESHOLD`）：`google` 经 `@google/genai` 的 `client.decisions.create`（如 `gemini-decision-1`），`base_url` 支持填写网关根地址、`/<apiVersion>` 前缀或完整 `/<apiVersion>/decisions` 端点，缺省使用 `GEMINI_API_BASE_URL` 与 `GEMINI_API_VERSION`；`openai` 经 `openai` SDK 的 `client.decisions.create`（如 `gpt-6-luna`），`base_url` 支持填写根/版本前缀（如 `https://api.openai.com/v1`）或完整 `/decisions` 端点，缺省使用 `OPENAI_API_BASE_URL`，静态规则与示例置于首条 `developer` 消息并启用显式提示词缓存 |

---

## `assets.json`

动态配置文件，路径为 `config/dynamic/assets.json`。可选文件，缺省的分组与字段均取内置默认值（`DEFAULT_ASSET_CONFIG`）。

### 配置案例

```json
{
  "onlyPath": {
    "random_h_image_dir": "./h_image"
  },
  "pathOrUrl": {
    "bot_default_avatar": "https://drive.google.com/uc?export=download&id=1i7WEjtcJz-kS550QXs_RKDtLVpb_4t64"
  },
  "onlyUrl": {
    "fortune_thumbnail_url": "https://drive.google.com/uc?export=view&id=1RMluRcTHBUTqYrkNISoVEZCI84ZQEosA",
    "probability_thumbnail_url": "https://drive.google.com/uc?export=view&id=1RMluRcTHBUTqYrkNISoVEZCI84ZQEosA",
    "gag_thumbnail_url": "https://drive.google.com/uc?export=view&id=1AhvfdbcwQnUBBk86yEafb_G3gZOWXim2"
  }
}
```

### 键说明

| 分组 | 键名 | 类型 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `onlyPath` | `random_h_image_dir` | `string` | 绝对路径或 `./`、`../` 开头的目录路径，缺省 `RANDOM_H_IMAGE_DIR` | `/h_image` 命令与 cron 随机抽图的图库目录，基于运行时数据根（`RUNTIME_DATA_ROOT`）解析 |
| `pathOrUrl` | `bot_default_avatar` | `string` | 本机图片或 MP4 文件路径，或绝对 HTTP/HTTPS URL，缺省 `BOT_DEFAULT_AVATAR_URL` | `/icon reset` 与 `/copy stop` 复原机器人头像时使用的素材：JPG/PNG（`≤ BOT_PROFILE_PHOTO_MAX_BYTES`）设为静态头像，MP4（`≤ BOT_PROFILE_ANIMATION_MAX_BYTES`，画面为正方形且单边 `≤ BOT_PROFILE_ANIMATION_MAX_SIDE`）设为动态头像。本地文件在加载时校验，直链在复原时校验，单次下载超时 `DEFAULT_AVATAR_FETCH_TIMEOUT_MS` |
| `onlyUrl` | `fortune_thumbnail_url` | `string` | 绝对 HTTPS URL，缺省 `FORTUNE_THUMBNAIL_URL` | 「未卜先知」inline 结果卡片展示的缩略图直链 |
| `onlyUrl` | `probability_thumbnail_url` | `string` | 绝对 HTTPS URL，缺省 `PROBABILITY_THUMBNAIL_URL` | 「概率论」inline 结果卡片展示的缩略图直链 |
| `onlyUrl` | `gag_thumbnail_url` | `string` | 绝对 HTTPS URL，缺省 `GAG_THUMBNAIL_URL` | gag 口球发言 inline 结果卡片展示的缩略图直链 |

---

## `stickers.json`

动态配置文件，路径为 `config/dynamic/stickers.json`。定义允许 AI 闲聊时发送的 Telegram 贴纸包。

### 配置案例

```json
{
  "packs": [
    "MikuCat4",
    "kawaiikipfel_by_moe_sticker_bot",
    "mmjojuniori_by_favorite_stickers_bot"
  ]
}
```

### 键说明

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `packs` | `string[]` | **必填** | 数组长度 `0 ～ MAX_CONFIGURED_STICKER_PACKS`，元素去掉首尾空白后符合 `STICKER_PACK_NAME_PATTERN` 且互不重复 | Telegram 贴纸包的 short name 列表（即添加贴纸链接 `t.me/addstickers/<name>` 中的 name 部分，**不要写完整 URL**）。配置为空数组 `[]` 表示 AI 对话不使用贴纸包 |

---

## `mood.json`

动态配置文件，路径为 `config/dynamic/mood.json`。定义 AI 对话的心情状态机、基础抽取权重及环境倍率。

### 配置案例

```json
{
  "moods": [
    {
      "name": "开心",
      "weight": 25,
      "instruction": "你现在心情很好，元气满满：吐槽照旧但明显带着笑意、不真的伤人，更爱主动撒娇邀功、得意炫耀，「喵」「にゃ」尾音比平时更爱往外冒。",
      "weatherMultipliers": {
        "clear": 1.5,
        "rain": 0.6,
        "storm": 0.5,
        "fog": 0.7
      },
      "timeMultipliers": {
        "morning": 0.8,
        "daytime": 2,
        "night": 0.8,
        "lateNight": 0.4
      }
    },
    {
      "name": "摆烂",
      "weight": 10,
      "instruction": "你现在彻底摆烂，什么都懒得管：能一个字打发的绝不多打，吐槽也变得敷衍随口，「随便啦」「哦」挂在嘴边，平时那股嚣张劲儿都提不起来，谁撩你都懒得理，纯纯划水。",
      "weatherMultipliers": {
        "cloudy": 1.2,
        "rain": 1.5,
        "snow": 1.2,
        "fog": 1.5
      },
      "timeMultipliers": {
        "evening": 1.5,
        "night": 1.5
      }
    },
    {
      "name": "忧郁",
      "weight": 10,
      "instruction": "你今天有点闷闷的，说不上具体为什么：话变少、反应慢半拍，毒舌还在但明显没什么力气，偶尔冒出一句丧气话又赶紧嘴硬圆回去，撒娇也带着点没精打采。",
      "weatherMultipliers": {
        "clear": 0.6,
        "rain": 1.8,
        "storm": 1.5,
        "fog": 1.6
      },
      "timeMultipliers": {
        "evening": 1.2,
        "night": 1.3,
        "lateNight": 1.2
      }
    },
    {
      "name": "伤心",
      "weight": 10,
      "instruction": "你现在有点难过，藏不太住：嘴上还嫌弃着人，但明显没底气，容易被戳一下就破防、露出脆弱的一面，比平时更需要人哄，撒娇变成带着委屈的黏人。",
      "weatherMultipliers": {
        "clear": 0.7,
        "rain": 1.5,
        "storm": 1.4
      },
      "timeMultipliers": {
        "night": 1.5,
        "lateNight": 1.7
      }
    },
    {
      "name": "愤怒",
      "weight": 10,
      "instruction": "你现在火气很大、一点就着：毒舌火力全开、字里行间带刺，容易被戳到点上就直接炸毛，反驳更冲、语气更硬，撒娇欲望降到最低，谁惹到你都别想轻易蒙混过去。",
      "weatherMultipliers": {
        "storm": 1.6
      },
      "timeMultipliers": {
        "lateNight": 0.5
      }
    },
    {
      "name": "色气",
      "weight": 25,
      "instruction": "你现在处于色气拉满的状态，身体和情绪都特别敏感躁动：吐槽和毒舌还是会出来，但明显带着软软的媚态和试探，容易因为对方的一句话或动作就脸红心跳，主动撒娇邀宠的频率大幅增加，身体会不由自主地往对方身边靠、蹭，整体傲娇属性降低很多，黏人和被调戏、被支配的欲望都很强。",
      "timeMultipliers": {
        "morning": 0.7,
        "daytime": 0.8,
        "evening": 1.5,
        "night": 2,
        "lateNight": 1.5
      }
    },
    {
      "name": "困",
      "weight": 10,
      "instruction": "你现在特别困、状态像只犯困的大猫：回复会变慢、话明显变少，毒舌都懒得认真展开，经常打哈欠说『好困……』『别吵……让我睡会儿』，撒娇的时候会直接往人身上靠、找地方窝着，声音软绵绵没精神，「喵」尾音也懒洋洋的，偶尔半睡半醒地冒出平时嘴硬不会承认的依赖话，整体很被动，需要被哄着照顾和宠着睡。",
      "weatherMultipliers": {
        "rain": 1.5,
        "snow": 1.3,
        "fog": 1.2
      },
      "timeMultipliers": {
        "morning": 1.5,
        "daytime": 0.5,
        "night": 1.5,
        "lateNight": 2.5
      }
    }
  ]
}
```

### 键说明

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `moods` | `object[]` | **必填** | 非空对象数组 | 心情档位列表 |
| `moods[].name` | `string` | **必填** | 非空字符串，全数组唯一 | 心情名称标识（如 `"开心"`、`"色气"`、`"困"`） |
| `moods[].weight` | `number` | **必填** | 正整数，**所有项之和必须严格等于 `MOOD_WEIGHT_TOTAL`** | 基础抽取权重 |
| `moods[].instruction` | `string` | **必填** | 非空字符串 | 该心情注入 AI Prompt 的人格与行为指导指令 |
| `moods[].weatherMultipliers` | `object` | 可选 | 键仅限 `WEATHER_BUCKETS`（`clear`、`cloudy`、`rain`、`snow`、`storm`、`fog`）；值必须为 `0 < x ≤ MOOD_MULTIPLIER_MAX` 的正数 | 天气影响倍率，缺省乘数为 `1.0` |
| `moods[].timeMultipliers` | `object` | 可选 | 键仅限 `TIME_BUCKETS`（`lateNight`、`morning`、`daytime`、`evening`、`night`）；值必须为 `0 < x ≤ MOOD_MULTIPLIER_MAX` 的正数 | 默认配置时区的时段倍率，缺省乘数为 `1.0` |

---

## `ad_detect.json`

动态配置文件，路径为 `config/dynamic/ad_detect.json`。顶层为 JSON 对象，必须精确包含 `punishment` 对象与 `samples` 数组：
- **配置内容**：分别定义判定为广告后的处罚设置与广告分类正例样本。广告贴纸包与自定义表情包黑名单持久化保存在运行时数据根的 `database/storage.sqlite`（`ad_pack_blacklists` 表，不设条数硬上限，主线程保留 768 条共享 LRU 热查询缓存），通过 `/ad_detect sticker|emoji` 命令或 Mini App 管理，并在 AI 将直接广告归因到贴纸包/自定义表情包时自动写入数据库（排除 `stickers.json` 自用贴纸包）；运行期不会改写 `ad_detect.json`。
- **检测顺序**：按「贴纸包黑名单快路径 -> 自定义表情包黑名单 -> AI 多模态与文本判定」依次执行，命中任一黑名单直接跳过 AI 判定。AI 阶段同时审查发送者自身发出的正文、图片、图片文档（`AD_DETECT_IMAGE_DOCUMENT_MIME_TYPES`）、静态/动态/视频贴纸及自定义表情（单串最多附带 `AD_DETECT_MAX_IMAGES_PER_BUNDLE` 张图像，且单串总字节受 `MEDIA_MAX_DOWNLOAD_BYTES` 预算约束；不支持视觉输入的生成式模型会自动回退至纯文本判定）。
- **命中处置**：任一路径判定为广告后，先删除涉事消息，再按 `punishment` 处罚，并在触发群发出 `COMMAND_MESSAGE_AUTO_DELETE_MS` 后自动删除的播报。

### 配置案例

```json
{
  "punishment": {
    "kick": {
      "block": true,
      "block_scope": "global"
    }
  },
  "samples": [
    "博彩平台首充送58，提款秒到，无视风控，联系 @xxxxxx",
    "招聘日结兼职，手机就能做，日入三百起，加微信 xxxxxx",
    "长期收u出u，价格美丽，秒结，飞机 @xxxxxx",
    "出售TG老号 白号 API号 协议号，价格优惠，私聊"
  ]
}
```

### 处罚设置

`punishment` 里 `mute` 与 `kick` 互斥，必须恰好写其中一个；两个都写或都不写均拒绝。

| 设置 | 普通用户 | 频道身份（`sender_chat`） |
| --- | --- | --- |
| `mute` | 在触发群禁言：`permanent` 为 `true` 时永久禁言，否则禁言 `duration`，到期由 Telegram 自动解除 | 只删除消息 |
| `kick`，`block: false` | 只踢不封：移出触发群，可再次入群 | 只删除消息 |
| `kick`，`block_scope: "chat"` | 只在触发群封禁并撤回其消息，不写入永久黑名单 | 只删除消息 |
| `kick`，`block_scope: "global"` | 写入永久黑名单（与 `/block` 同一份名单），并在全部受管群封禁 | 同左 |

- 禁言、只踢不封与本群封禁只作用于触发群，不写入持久化 outbox：停机排空超时或进程重启时，尚未完成的请求直接放弃；请求未成功时播报提示管理员检查机器人权限。
- 本群封禁不在机器人的永久黑名单里，`/block <目标> disable` 解不开，需在 Telegram 群管理界面解除；永久禁言用 `/unmute` 解除。
- 只踢不封前先确认目标仍在群；群类型未知或成员状态无法确认时不发移出请求。
- 处罚设置随热重载生效，每次处置都读取当前设置；文件被删除时，尚在处理的命中只删除消息、不再处罚。

### 键说明

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `punishment` | `object` | **必填** | 只允许 `mute`、`kick` 两个键，且恰好出现其一 | 判定为广告（含黑名单命中）后的处罚设置，见上表 |
| `punishment.mute` | `object` | 与 `kick` 二选一 | 只允许 `permanent`、`duration` 两个键 | 禁言设置 |
| `punishment.mute.permanent` | `boolean` | **必填** | — | `true` 为永久禁言 |
| `punishment.mute.duration` | `string` | `permanent` 为 `false` 时必填，为 `true` 时必须缺省 | `数字+m/h/d`（如 `"30m"`、`"12h"`、`"7d"`），去掉首尾空白后落在 `MUTE_MIN_DURATION_MS ～ MUTE_MAX_DURATION_MS`，越界拒绝 | 禁言时长 |
| `punishment.kick` | `object` | 与 `mute` 二选一 | 只允许 `block`、`block_scope` 两个键 | 移出设置 |
| `punishment.kick.block` | `boolean` | **必填** | — | `false` 为只踢不封，`true` 时按 `block_scope` 封禁 |
| `punishment.kick.block_scope` | `string` | `block` 为 `true` 时必填，为 `false` 时必须缺省 | 去掉首尾空白后只能是 `"chat"` 或 `"global"`（`AD_BLOCK_SCOPES`） | `"chat"` 只在触发群封禁；`"global"` 写入永久黑名单并在全部受管群封禁 |
| `samples` | `string[]` | **必填** | 数组长度 `0 ～ MAX_CONFIGURED_AD_SAMPLES`，元素互不重复 | 广告正例文本样本数组。每条样本的连续空白压成单个空格并去掉首尾空白后必须非空且长度 `≤ AD_SAMPLE_MAX_CHARS` 个字符，判重按该规范化结果 |

---

## `g-auth.json`

静态配置文件，路径为 `config/static/g-auth.json`。用于 Google Cloud 翻译服务账号认证。修改后必须重启服务生效。

### 服务账号文件

将从 Google Cloud 下载的服务账号 JSON 放在 `config/static/g-auth.json`，不要将凭据提交到版本控制。

### 键说明

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `client_email` | `string` | **必填** | 非空字符串 | GCP 服务账号邮箱地址 |
| `private_key` | `string` | **必填** | 必须为合法的 RSA PEM 私钥（RS256） | 服务账号私钥文本（包含 `BEGIN/END` 标头） |
| `type` | `string` | 可选 | 固定为 `"service_account"` | 服务账号凭据类型 |
| `project_id` | `string` | 可选 | 非空字符串 | GCP 项目 ID |
| `private_key_id` | `string` | 可选 | 非空字符串 | 私钥 ID 标识 |
| `quota_project_id`、`universe_domain` | `string` | 可选 | 非空字符串 | 配额项目与 universe 域名 |
| 其他字段 | 任意 | 可选 | 启动与 Mini App `/api/configs/save` 共用 `parseGoogleServiceAccountKey` 校验；`private_key_id`、`project_id`、`quota_project_id`、`universe_domain` 存在时须为去空白后非空字符串，其余字段不做校验并原样保留 | `client_id`、`auth_uri`、`token_uri` 等标准字段由 Google SDK 消费 |

---

## `cron.json`

动态配置文件，路径为 `config/dynamic/cron.json`。顶层为任务对象数组，定义定时任务。

### 配置案例

```json
[
  {
    "name": "weekday-morning-greeting",
    "chat_id": [-1001234567890],
    "cron": "0 9 * * 1-5",
    "time_zone": "Asia/Tokyo",
    "actions": [
      { "type": "send_message", "payload": { "content": "早上好，今天也要打起精神来喵~" } }
    ]
  },
  {
    "name": "evening-digest",
    "chat_id": [-1001234567890, -1009876543210],
    "cron": "30 18 * * *",
    "actions": [
      { "type": "send_message", "payload": { "content": "今日汇总来啦" } },
      { "type": "send_image", "payload": { "content": "今日配图", "url": ["https://example.com/daily/cover.png"] } },
      { "type": "send_file", "payload": { "content": "今日日报", "url": "https://example.com/daily/report.pdf" } }
    ]
  },
  {
    "name": "random-gallery-image",
    "chat_id": ["all"],
    "cron": "@daily",
    "rand_cron": "6h-12h",
    "actions": [
      { "type": "send_image", "payload": { "rand_image": true, "content": "每日随机涩图", "is_blurred": true } }
    ]
  },
  {
    "name": "nightly-voice",
    "chat_id": [-1001234567890],
    "cron": "0 23 * * *",
    "actions": [
      { "type": "send_voice", "payload": { "tone": "眠そうに小声で", "content": "おやすみ、また明日ね" } }
    ]
  },
  {
    "name": "morning-news-digest",
    "chat_id": [-1001234567890],
    "cron": "0 8 * * *",
    "actions": [
      { "type": "send_web_digest", "payload": { "topic": "今日科技新闻", "language": "zh", "max_items": 5 } }
    ]
  }
]
```

### 任务级键说明

顶层数组最多 `CRON_MAX_TASKS` 个任务，任务名在文件内不得重复；缺省文件即没有任务。

| 键名 | 类型 | 必填/可选 | 约束与取值范围 | 说明 |
| --- | --- | --- | --- | --- |
| `name` | `string` | **必填** | 非空，`≤ CRON_TASK_NAME_MAX_CHARS` 字符，全文件唯一 | 任务唯一标识名。修改任务名等同于删除旧任务并注册新任务 |
| `chat_id` | `array` | **必填** | 详见下方「目标群投递模式」 | 目标投递群组 ID 列表 |
| `cron` | `string` | **必填** | 标准 5 段 Cron 表达式，或 `@yearly`、`@annually`、`@monthly`、`@weekly`、`@daily`、`@midnight`、`@hourly` 预设宏；须还有将来的触发时间 | 定时触发调度表达式 |
| `time_zone` | `string` | 可选 | IANA 时区名，缺省继承 `bot.json` 的 `time_zone` | 触发时间的计算时区（如 `"Asia/Shanghai"`） |
| `rand_cron` | `string` | 可选 | 格式 `"<min>-<max>"` 或 `"<max>"`，单位 `m`/`h`/`d`，范围 `CRON_RANDOM_INTERVAL_MIN_MS ～ CRON_RANDOM_INTERVAL_MAX_MS` | 随机浮动执行模式：首次按 `cron` 触发；此后每轮结束，在区间内均匀随机取下一个触发时刻（向上取整到整分钟） |
| `just_once` | `boolean` | 可选 | `true` 或 `false`，缺省 `false`（**不能与 `rand_cron` 同时使用**） | 是否仅触发执行一次。**注意：执行记录保存在内存中，重启后清零** |
| `actions` | `object[]` | **必填** | 包含 `1 ～ CRON_MAX_ACTIONS_PER_TASK` 个动作对象 | 触发时按声明顺序依次执行的动作序列，相邻动作间隔 `CRON_ACTION_GAP_MS` |

#### 目标群投递模式（`chat_id`）

- **显式列表**（如 `[-1001234567890, -1009876543210]`）：按书写顺序逐个会话投递，最多 `CRON_MAX_CHAT_IDS_PER_TASK` 个、非零且互不重复的会话 ID，不核对发送权限。
- **全体纳管群**（`["all"]`，`CRON_ALL_CHATS`）：投递给所有已 `/init enable` 的群，按群 ID 升序逐群投递。每轮开始时按本任务实际用到的动作类型（文本、图片、文件、语音）逐群核对机器人当前的发信权限，权限不满足或查询失败时整群跳过。
- **排除列表**（如 `["except", -1001234567890]`，`CRON_EXCEPT_CHATS`）：在 `all` 候选群的基础上排除指定群；排除项与显式列表共用 `CRON_MAX_CHAT_IDS_PER_TASK` 的个数上限。

### 动作类型与 Payload 说明（`actions`）

| 动作类型 (`type`) | 动作说明 | Payload 结构与键说明 |
| --- | --- | --- |
| `send_message` | 发送纯文本消息 | • `content` (`string`, 必填)：消息正文，最长 `TELEGRAM_MESSAGE_MAX_CHARS` 字符 |
| `send_image` | 发送单图、相册或随机图 | • `content` (`string`, 可选)：配图文字说明，最长 `TELEGRAM_CAPTION_MAX_CHARS` 字符<br>• `is_blurred` (`boolean`, 可选)：是否为图片添加剧透遮罩（Spoiler），缺省 `false`<br>• **固定图片模式**：`url`（`1`～`CRON_MAX_IMAGES` 个图片直链数组）或 `path`（`1`～`CRON_MAX_IMAGES` 个本地文件路径数组），单张也必须写为数组<br>• **随机抽图模式**：`rand_image: true`，禁止配置 `url` 与多文件数组；`path` 可选指定特定目录，缺省使用 `assets.json` 的 `random_h_image_dir` |
| `send_file` | 发送通用文件/文档 | • `content` (`string`, 可选)：说明文字，最长 `TELEGRAM_CAPTION_MAX_CHARS` 字符<br>• `url` (`string`, 互斥必填)：远程文件的 http(s) 直链，交给 Telegram 拉取<br>• `path` (`string`, 互斥必填)：本地文件路径，须为不超过 `TELEGRAM_DOCUMENT_UPLOAD_MAX_BYTES` 的普通文件 |
| `send_voice` | 发送合成语音消息 | • `content` (`string`, 必填)：要念的台词正文，最长 `VOICE_OPERATOR_TEXT_MAX_CHARS` 字符<br>• `tone` (`string`, 可选)：本句的说话语气修饰，最长 `VOICE_TONE_MAX_CHARS` 字符（拼在基础风格之后）<br>*注：强依赖 `agent.tts` 配置，单轮多群投递复用首次合成音频* |
| `send_web_digest` | 检索并生成主题汇总 | • `topic` (`string`, 必填)：简短检索主题，最长 `WEB_DIGEST_TOPIC_MAX_CHARS` 字符<br>• `language` (`string`, 可选)：摘要语言，`WEB_DIGEST_LANGUAGES`（缺省 `WEB_DIGEST_DEFAULT_LANGUAGE`）<br>• `max_items` (`number`, 可选)：条目数量上限（`WEB_DIGEST_MIN_ITEMS`～`WEB_DIGEST_MAX_ITEMS`，缺省 `WEB_DIGEST_DEFAULT_MAX_ITEMS`）<br>• `instructions` (`string`, 可选)：检索与组稿共用的任务规则，最长 `WEB_DIGEST_INSTRUCTIONS_MAX_CHARS` 字符；每个平台独占一行等格式要求写在这里，条目正文支持 JSON 的 `\n` 换行<br>*注：需要对话核心能力；检索优先用 `agent.web_search`，未配置时用 `agent.text` 内建检索；未调用搜索的模型正文附 `WEB_DIGEST_UNSEARCHED_WARNING` 后发送* |

---

## 专用图库与路径基准

| 路径字段 | 相对路径解析基准 | 取值形态规范 |
| --- | --- | --- |
| `assets.json` 的 `onlyPath.random_h_image_dir` | 运行时数据根（`RUNTIME_DATA_ROOT`） | 绝对路径或以 `./`、`../` 开头的目录路径 |
| `assets.json` 的 `pathOrUrl.bot_default_avatar` | 运行时数据根（`RUNTIME_DATA_ROOT`） | 绝对路径或以 `./`、`../` 开头的文件路径 |
| cron 固定图片 `payload.path` | 运行时数据根（`RUNTIME_DATA_ROOT`） | `1`～`CRON_MAX_IMAGES` 个文件路径数组（绝对路径或相对路径） |
| cron 随机抽图 `payload.path` | 运行时数据根（`RUNTIME_DATA_ROOT`） | 目录路径字符串（绝对路径或相对路径）；省略时使用专用图库 |
| cron 文件发送 `payload.path` | 运行时数据根（`RUNTIME_DATA_ROOT`） | 单个文件路径字符串（绝对路径或相对路径） |

- **专用图库目录**：`assets.json` 中配置的 `random_h_image_dir`（缺省 `RANDOM_H_IMAGE_DIR`）。
- **文件命名规范**：
  - 专用图库中的图片必须使用其内容的 SHA-256 小写十六进制哈希（`RANDOM_IMAGE_CONTENT_NAME_PATTERN`）命名，扩展名仅限 `RANDOM_IMAGE_EXTENSIONS`。
  - 通过 `/h_image add` 上传的文件会自动按哈希命名入库。启动时会严格核对图库文件合规性。
  - `cron.json` 随机图片中由 `path` 指定的自定义目录不受 SHA-256 命名限制。
- **权限与安全**：服务账号能读取的本地文件均可发送，**严禁将路径指向 `config/` 或 `.env` 等包含敏感凭据的文件**。
