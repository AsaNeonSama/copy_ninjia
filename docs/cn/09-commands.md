# 09 命令与行为参考

<p align="center">
  <b>简体中文</b> · <a href="../en/09-commands.md">English</a> · <a href="../ja/09-commands.md">日本語</a>
</p>

<p align="center">
  <a href="content-table.md">📚 开发者文档首页</a> · <a href="08-images-and-cron.md">← 上一页：08 图库与定时任务</a> · <a href="10-mini-app.md">下一页：10 Mini App 设置与推荐配置 →</a>
</p>

---

本页提供面向最终使用者的完整命令列表、权限要求以及核心执行逻辑说明。项目根目录的 README 仅保留精简概览，具体技术规范与行为定义统一以本页为准。
命令业务实现位于 `packages/commands/`，权限键定义见 [`packages/types/identityPolicy.ts`](../../packages/types/identityPolicy.ts)。

## 🎭 复读模式

复读目标在整个机器人实例中是**全局唯一**的：同一个实例在同一时刻只能“变身”为一个指定目标，且复读行为仅发生在发起该命令的群聊中。
使用 `/copy stop` 可以在任何群组立即终止当前的全局复读状态。当发起复读的群被 `/init disable` 禁用、机器人被移出群聊或被撤销管理员权限时，复读状态会自动停止并立即落盘，机器人头像在后台静默重置为默认头像，不会在群内发送提示。

| 命令 | 行为说明 |
| :---: | :--- |
| `/copy` | 原样复读目标的后续发言 |
| `/copy reverse` | 按 Unicode 字素簇倒序反转文字与图注后发出 |
| `/copy nya` | 在文字与图注末尾自动追加「喵~」后发出 |
| `/icon steal` | 仅复制目标的头像为机器人头像，不开启文字复读 |
| `/icon reset` | 将机器人头像恢复为默认配置的初始头像 |
| `/copy stop` | 停止当前的全局复读，并同步将机器人头像重置为默认头像 |

### 发送与变换机制

`/copy` 命令族与系统的随机复读功能共享相同的消息处理规则：
- **文本与图注**：统一作为普通字符串处理，包含链接或 `@username` 的内容同样执行变换。纯文字消息会重新发出，链接与 `@username` 依然由 Telegram 客户端重新识别，并继承原消息的链接预览开关设置。
- **样式实体丢弃**：粗体、下划线、隐藏链接、剧透遮罩、自定义表情等富文本样式不会保留；原消息中带有剧透遮罩的文字会以明文形式直接发出。
- **富媒体处理**：图片、视频、文件、贴纸等媒体由 Telegram 服务端直接复制转发；若带有图注（Caption），则将图注替换为变换后的文本，机器人本地不下载任何文件。付费媒体（Paid Media）无法直接复制，有图注时仅转发文字图注，无图注时忽略不发。
- **纯非文本消息**：投票、骰子、地理位置、名片联系人等既没有文字也没有媒体文件的特殊消息，将原样转发。
- **命令防循环拦截**：变换前或变换后的文本若命中 Telegram 可渲染的斜杠命令，整条消息不予发送。
- **超长保护**：文本变换后若超出 Telegram 消息正文或图注的字数上限，整条消息不予发送。

### 目标与参数指定

可以通过“回复某人的消息”或显式输入 `@username` 来指定复读目标：
- **参数语法**：模式参数位于目标之前，例如 `/copy reverse @username`、`/copy nya @username`；仅偷取头像使用 `/icon steal @username`。`/copy stop` 与 `/icon reset` 不接受额外参数。
- **用户名缓存依赖**：通过 `@username` 查找目标的前提是机器人此前已经在群内观察到该用户的发言并建立了本地缓存。如果目标用户修改了用户名、移除了用户名或换绑了新号，旧用户名缓存会立即失效。对于 `/block … enable` 等不可逆管理操作，建议优先回复目标消息或直接指定数字 ID。`/block`、`/mute`、`/white` 与 `/permission` 修改权限时按 `@username` 指定目标，执行前会现查对方当前的用户名；用户名已变更或现查失败时拒绝执行。
- **匿名管理员支持**：群管理开启匿名管理员身份发言时，其消息来源即代表当前群组本身。复读该消息会以群组为目标，取得群头像并复读该“马甲”；但 `/block` 命令会直接拒绝封禁当前群身份。
- **全局冷却限制**：`/copy`、`/copy reverse`、`/copy nya` 与 `/icon steal`、`/icon reset` 共享全局冷却时间（`COPY_COOLDOWN_MS`）。仅配置的超级管理员（`SUPER_ADMIN_USER_ID`）本人享有冷却豁免，普通白名单用户仍需遵守冷却间隔。`/copy stop` 不受冷却时间限制。

---

## 🌐 按群翻译

按群翻译功能独立于全局复读状态、头像与复读冷却。使用前需先由具备 `isCanControllTranslatePermission` 权限的管理人员执行 `/translate enable` 开启（默认关闭），且部署方已配置有效的 `g-auth.json`。
若翻译目标是另一个机器人，需在 @BotFather 开启本机器人的 Bot-to-Bot Communication Mode 才能接收其发言，且依然受[其他 Bot 消息入口限流](04-invariants.md)保护（参考 [01 环境搭建](01-getting-started.md)）。
翻译任务由后台按群串行排队发出，不会阻塞常规消息的吞吐；当单群积压待翻译消息达到 `TRANSLATE_CHAT_BACKLOG_MAX` 上限时，新消息将被丢弃不再翻译，直至队列排空。

| 命令 | 行为说明 |
| :--- | :--- |
| `/translate ja` | 回复目标消息，将其后续发言实时翻译为日语 |
| `/translate cn @username` | 指定已观察到的用户名，将其后续发言翻译为简体中文 |
| `/translate en` | 回复目标消息，将其后续发言翻译为美式英语 |
| `/translate uk` | 回复目标消息，将其后续发言翻译为乌克兰语 |
| `/translate ru` | 回复目标消息，将其后续发言翻译为俄语 |
| `/translate list` | 以 JSON 代码块展示当前支持正则快速识别的语言列表 |
| `/translate stop` | 若未带参数或回复，停止本群内的所有翻译会话（保留功能开启状态） |
| `/translate stop @username` 或 `/translate stop 123456789` | 停止指定目标的翻译会话；也可回复目标消息执行，频道身份支持负数 ID |
| `/translate disable` | 清空本群所有翻译会话并关闭翻译功能（需管理权限） |

### 会话容量与互斥规则

- **会话配额管理**：普通群成员均可为目标开启或停止翻译会话。单个群内同时处于翻译状态的不同用户身份上限为 `TRANSLATE_CHAT_USER_LIMIT`，每个身份可独立选择翻译目标语言；全实例托管群总数受 `STATE_MANAGED_CHAT_LIMIT` 约束。超出容量上限时新增会话将被拒绝，不会自动挤占或逐出已有会话；修改翻译语言前需先停止当前会话。
- **参数冲突校验**：若同时回复了一条消息又在命令中附带了不一致的目标参数，命令将被直接拒绝，不会误触发停止全群。
- **与复读互斥**：`/copy stop` 不会影响正在运行的翻译会话；当同一个用户同时被设定为复读目标和翻译目标时，系统**优先执行翻译**（不复读原文、不复制媒体、不追加表情）；其他用户的复读不受影响。

执行 `/translate list` 返回的支持语言字典如下（以 Telegram `pre` 实体附带 `json` 语法高亮发送，作为命令回执将在 `COMMAND_MESSAGE_AUTO_DELETE_MS` 后自动删除）：

```json
{
  "ja": "日语",
  "cn": "简体中文",
  "en": "美式英语",
  "uk": "乌克兰语",
  "ru": "俄语"
}
```

### 语种正则与发送规则

- **前置正则过滤**：文本与图注均按纯字符串处理。如果消息经正则判断已经属于目标语种，或者消息仅由纯数字、标点符号、Emoji 表情构成，系统不会调用外部翻译 API，整条消息直接忽略不发：
  - **日语**：必须包含日文假名（平假名/片假名）。
  - **简体中文**：排除在 Unicode Unihan 中具备简化字对照的繁体汉字。
  - **英语**：接受 ASCII 字母。美式英语接口调用支持 `en-US` 的 [Google Translation LLM](https://docs.cloud.google.com/translate/docs/languages#translation-llm)。
  - **乌克兰语**：接受乌克兰语特有字母与撇号，排除俄语的 `ёъыэ`。
  - **俄语**：接受 `Ё/ё`，排除乌克兰语特有的 `єіїґ`。
  - *说明*：中日共用汉字、无重音拉丁字母或短句西里尔字母可能存在语种歧义，前置正则不做复杂的深度语义识别。
- **译文发出形式**：翻译仅发送翻译后的译文，不重复发送原文，也不转发媒体；若翻译 API 调用失败，或返回的译文与原文完全逐字一致，整条消息不发。
  - 译文以纯文本发出，富文本格式不保留；若原消息包含链接，会保留原消息的链接预览设置。
  - 带有图注的图片、视频、音频、文件或付费媒体，仅提取图注翻译后作为文本发出，媒体文件本身不复制。
  - 纯无文字的图片、贴纸、文件、投票、定位等消息不予翻译，也不会回落为复读。
  - 译文长度超出 Telegram 消息上限时不发；保留原始触发话题（Thread），拦截可渲染的斜杠命令；各类命令提示消息均在 `COMMAND_MESSAGE_AUTO_DELETE_MS` 后自动删除。
- **持久化与恢复**：翻译会话持久化在 SQLite 的 `chat_states` 表对应群的 `translate` JSONB 字段中。停止某个用户的翻译仅撤销该用户，不会打断其他人的在途翻译任务。执行 `/translate disable` 或机器人离群会彻底清空本群会话。使用 `/bot_status` 可以实时查看本群当前的翻译人数与上限。

---

## 🎮 命令与权限

| 命令 | 所需权限 | 功能说明 |
| :--- | :---: | :--- |
| `/copy`<br>`/copy reverse`<br>`/copy nya` | 群成员 | 开启对应的文本与图注复读模式 |
| `/copy stop` | 群成员 | 停止全局复读状态，并同步重置机器人头像 |
| `/icon steal` | 群成员 | 仅复制目标的头像 |
| `/icon reset` | 群成员 | 将头像恢复为系统默认头像 |
| `/translate ja\|cn\|en\|uk\|ru [@username]`<br>`/translate list`<br>`/translate stop [@username/id]` | 群成员 | 选择目标语言开启翻译、查看语言列表，或停止本群/指定目标的翻译 |
| `/translate enable\|disable` | `isCanControllTranslatePermission` | 开启或关闭本群的翻译功能（默认关闭） |
| `/wed` | 群成员 | 随机抽取一名群友作为“老婆”并展示头像；支持确认、更换与移除，需先执行 `/init enable` |
| `/h_image` | 群成员 | 从专用图库中均匀随机抽选一张发送（带剧透遮罩，长期保留；失败提示按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自删） |
| `/h_image add` | `isCanAddHImage` | 回复一条带图消息，将该图片（相册则连同已接收的其余图片）收录进专用图库；结果汇总按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自删 |
| `/info [@username\|id]` | 群成员 | 查询指定目标的昵称、用户名、数字 ID 与头像（支持用户、频道、Bot 及机器人自身；回执按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自删） |
| `/<中文动作词>` | 群成员 | 匹配 `CJK_ACTION_COMMAND_PATTERN` 的中文动作命令（如 `/咬`、`/揪住`），回复「发起人 动作词了 目标！」；成功结果长期保留 |
| `/quiet [<分钟数>]` | 群成员 | 临时暂停机器人的随机插话、随机复读等主动骚扰行为（取值范围 `QUIET_MIN_MINUTES`～`QUIET_MAX_MINUTES`，缺省 `QUIET_DEFAULT_MINUTES`） |
| `/unquiet` | 群成员 | 提前解除群静音模式 |
| `/mute … <时长>`<br>`/unmute` | `isCanMute`<br>`isCanUnMute` | 在超级群中临时禁言指定用户或提前解除禁言；支持回复、`@username` 或数字 ID，时长支持 `m/h/d` 单位 |
| `/gag … [<分钟数>] [用具]`<br>`/ungag …` | `isCanGag` | 限制指定用户或频道身份只能通过机器人提供的专属 Inline 入口发言（分钟数取值于 `GAG_DURATION_MINUTES`，缺省 `GAG_DEFAULT_DURATION_MINUTES`，默认用具 `GAG_DEFAULT_TOOL`），或提前解除限制 |
| `/delete_message …`<br>`/delete_message stop …` | `SUPER_ADMIN_USER_ID` | 删除目标此后在本群发送的每条消息（命令之前的消息不受影响），或停止删除；支持回复、`@username`、用户 ID 或频道负数 ID |
| `/block … enable` | `isCanBlock` | 拉黑目标：写入 SQLite 永久黑名单，并在所有已纳管的超级群中执行封禁踢出（支持回复、`@username` 或正整数用户 ID） |
| `/block … disable` | `isCanUnBlock` | 解除黑名单：从权威数据库中移出，并在所有纳管群中解除封禁（除上述指定方式外，还支持直接传入频道负数 ID；拒绝群自身） |
| `/ai_chat enable\|disable` | `isCanControllAIPermission` | 开启或关闭本群的 AI 对话闲聊能力 |
| `/clear_context` | `isCanClearContext` | 清空本群的 AI 上下文记忆（重置滚动逐字缓存与摘要，并将持久化字段置空）；使在途回复立即失效 |
| `/mood query` | 群成员 | 查看当前 AI 的全局心情状态（不触发重抽；需已开启 AI 且模型配置正常） |
| `/mood switch` | `isCanSwitchMood` | 立即重新随机抽取 AI 的全局心情（对所有群生效）并播报新心情名称 |
| `/ad_detect enable\|disable` | `isCanControllAdDetectPermission` | 开启或关闭本群的智能广告检测（开启需 `agent.ad_detect` 与 `ad_detect.json` 就绪）；非受保护身份命中后按 `ad_detect.json` 的处罚设置禁言、踢出或封禁并播报 |
| `/ad_detect sticker\|emoji list [页码]`<br>`/ad_detect sticker\|emoji add [包名...]`<br>`/ad_detect sticker\|emoji remove [包名...]` | `isCanControllAdDetectPermission` | 管理持久化在 SQLite `ad_pack_blacklists` 的全局广告贴纸包／自定义表情包黑名单（不依赖 `ad_detect.json` 就绪）；支持分页查询（每页 20 条）、传参或回复消息增删，回执按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自删 |
| `/flood_control enable\|disable` | `isCanControllFloodControlPermission` | 开启或关闭本群的防连续刷屏禁言（默认关闭） |
| `/antiraid enable\|disable` | `isCanControllAntiRaidPermission` | 开启或关闭本群的入群验证挑战与防冲群私密模式（默认关闭） |
| `/qa set` | `isCanControllQaPermission` | 发起问答录入表单，随后由发起者通过「问题:」「回答:」两条消息录入问答对并存盘 |
| `/qa query`<br>`/qa query <问题文本>` | 群成员 | 列出本群所有的自定义问答或精确查询某一条；带交互翻页按钮（看板长期保留，未查到的提示按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自删） |
| `/qa remove <问题文本>` | `isCanControllQaPermission` | 删除本群中指定的自定义问答条目 |
| `/permission query`<br>`/permission help` | 用户/频道身份 | 查询自身、回复对象或指定目标的完整权限列表，或以 JSON 列出权限说明（看板长期保留） |
| `/permission …` | `SUPER_ADMIN_USER_ID` | 修改用户/频道单项权限或传入 `all` 一键开启全部权限；目标尚不在永久白名单且未拉黑时，单项设 `true` 自动创建「仅该项 `true`、其余全 `false`」的永久白名单条目，`all` 自动创建全开条目，单项设 `false` 幂等返回不写库 |
| `/white … enable\|disable` | 新增：`isCanWhiteOther`<br>删除：`SUPER_ADMIN_USER_ID` | 添加或移出白名单身份；授权人委托添加时仅赋予基础默认权限，自定义权限分配需超级管理员操作 |
| `/bot_status` | `isCanViewBotStatus` | 查看服务器运行指标、模型就绪状态、Telegram 429 队列深度、AI 上下文容量、生效 gag 数量、当前翻译人数及本群各项开关 |
| `/init enable\|disable` | `SUPER_ADMIN_USER_ID` | 开启或关闭当前群组的机器人业务接管总开关 |
| `/batch_kick <Nm\|Nh\|Nd>` | `SUPER_ADMIN_USER_ID` | 在超级群中批量剔除指定时间窗口内（不超过 `BATCH_KICK_MAX_DURATION_MS`）加入的新成员（只踢出，不拉黑） |
| `/send <群组 ID>`<br>`/send finish` | `SUPER_ADMIN_USER_ID`（仅私聊） | 在私聊中开启或结束向目标群组的消息中转；支持以特定 JSON 代码块直接代发语音气泡 |

> [!IMPORTANT]
> **权限表格阅读说明**：
> - 标记为 `isCanXxx` 的命令表示通过权限字典分配；超级管理员（`SUPER_ADMIN_USER_ID`）恒定拥有**全量**权限，无需显式录入白名单即可直接使用所有此类命令。
> - 标记为 `SUPER_ADMIN_USER_ID` 的命令属于**最高系统级安全边界，只认配置的超级管理员用户 ID，无法通过任何白名单授权借出**。

### 参数与目标匹配准则

- **论坛话题消息**：Telegram 论坛话题（Topics）创建时系统自动生成的服务消息，在被命令回复时按“未显式回复具体消息”处理，命令仍可通过 `@username` 或 ID 指定目标。关联频道的讨论组自动转发消息被评论时则正常作为回复目标。
- **权限预热保障**：所有涉及查询或修改黑白名单的命令，在执行前必须完成内存中的权限策略预热；若预热失败，系统仅回复一条短时提示并终止执行，防止在无保护状态下放行操作。
- **命令菜单交互**：带有子命令的复杂命令（如 `/copy`、`/qa`、`/mood`、`/icon`）在客户端命令菜单中作为独立条目登记，并在描述中列出常用语法。若输入缺失或传入未定义的子命令，机器人仅回复该命令的用法说明。
  - `/qa set`、`/mood query`、`/mood switch` 不接受额外参数。
  - `/qa query` 省略问题时展示全部列表，`/qa remove` 必须提供具体的问题文本；查询与删除均严格保留问题文本内部的空格与换行符。
- **提示消息自动删除**：在群组内执行命令时，因校验失败、权限不足、用法提示或操作成功产生的所有非功能性回执，统一在发送成功 `COMMAND_MESSAGE_AUTO_DELETE_MS` 后自动删除。
  - **允许长期保留的例外**：`/permission help`、`/permission query` 的权限看板、`/qa query` 的问答看板、问答直答匹配出的答案文本、中文动作命令的成功执行结果、`/h_image` 抽出的图片、`cron.json` 发送的定时消息，以及复读、翻译、AI 回复等会话产物。
  - **状态机拥有的消息**：入群验证按钮、`/qa set` 录入表单、`/wed` 抽取结果及操作按钮、gag 限制发言公告等，不挂固定延迟自删，统一由用户点击按钮、业务状态机流转或群组被注销时销毁。
- **子命令大小写不敏感**：`/copy stop|reverse|nya`、`/icon steal|reset`、`/qa set|remove|query`、`/translate <语言>|stop`、`/mood query|switch`、`/h_image add`、`/delete_message stop`、`/ad_detect sticker|emoji list|add|remove` 等子命令关键词均不区分大小写，与 `/block`、`/white`、`/init` 保持一致。但紧跟在子命令后的目标用户名、ID、广告包 short name 或问答正文保持原始大小写不变。
- **按钮回调安全性**：入群验证、`/wed` 交互以及 `/qa query` 翻页按钮的 `callback_data` 中的数字统一使用严格的规范十进制整数解析（从 0 开始的页码匹配 `QA_QUERY_PAGE_ARG_PATTERN`，入群验证的作答选项匹配 `VERIFY_ANSWER_ARG_PATTERN`，各类 ID 使用正整数；拒绝正号、前导零、空格、小数点或指数形式）。非规范格式的回调将直接作为“按钮已失效”响应并忽略。

---

### 行为细节

#### 1. 人设与通知语气
- 人设提示词属于全实例级的部署配置，不支持在群内通过命令按群独立切换。
- AI 的人设内容默认读取项目根目录下的 `prompt/persona.md`；若文件不存在，则回落至内置的调侃雌小鬼人设。命令提示、权限说明、按钮文本、定时播报及 Inline 运势文案风格优先读取 `config/static/bot.json` 中的 `atmosphere` 配置（`mesugaki` 为调侃风，`normal` 为克制风）；若未显式配置，自定义人设默认采用 `normal`（克制风），内置人设采用 `DEFAULT_BOT_ATMOSPHERE`（调侃风）。Mini App 控制台界面（含权限说明）不随此配置，固定使用雌小鬼语气。
- 风格在服务启动时固定初始化，修改后需重启进程生效。
- 启动时仅向 Telegram 注册群聊作用域的命令菜单，私聊窗口不显示命令菜单；私聊中仅响应超级管理员的 `/send` 中转命令，若配置了 `mini_app` 则在超级管理员私聊左下角挂载 `MenuButtonWebApp`（`App` 按钮）作为 Mini App 控制台入口。

#### 2. `/bot_status` 指标采集
- **各行文案随通知语气**：CPU、运行时长、内存占用、各模型能力名称与 Telegram 出站等行的标签取自当前通知语气的文案表（`packages/consts/atmosphere/{plain,teasing}/notices.ts`），克制风与调侃风各一套，数值与取舍规则相同。
- **模型能力列表**：仅列出当前配置已就绪的能力，以“能力名: 模型名”格式输出；模型名会自动去除前缀命名空间，xAI 语音合成会标注具体音色。未配置的图片生成、语音合成或独立联网检索不予展示；AI 对话或广告识别模块不可用时亦不展示该项。若无任何模型能力就绪，则省略该区块。
- **真实内存占用**：执行命令时调用 `Bun.unsafe.memoryFootprint()` 采样整个机器人进程（含所有 Worker 线程）的物理驻留内存；Linux 下采用 PSS 指标，共享只读库按比例分摊。百分比以 Docker/cgroup 内存限制为分母；若无容器限制，以宿主机物理内存为分母；若无法读取则展示“不可用”。计算同机/同容器其他进程占用时，Linux 下先沿 `/proc/self/cgroup` 向上解析最紧的有限 cgroup v2 `memory.max` 并读取对应 `memory.current`，无容器限额时优先读取 `/proc/meminfo` 的 `MemAvailable`（排除可回收 page cache），其余环境回退 `os.totalmem() - os.freemem()`。
- **群上下文记忆饱和度**：根据近期的热记忆条数（以 `VERBATIM_CONTEXT_MAX` 为上限）与冷记忆摘要轮数（以 `MAX_SUMMARY_ROUNDS` 为上限）分别计算占比，并按照 `BOT_STATUS_HOT_MEMORY_WEIGHT` 与 `BOT_STATUS_COLD_MEMORY_WEIGHT` 权重加权计算出一个综合百分比展示。该统计数据由 AI Worker 随记忆快照（周期 `AI_SNAPSHOT_INTERVAL_MS`）定期上报，主线程仅读取快照缓存。
- **权限与功能状态**：以 JSON 代码块形式列出机器人在当前群组所持有的各项管理权限，并以中文能力名称（`BOT_STATUS_FEATURE_LABELS`）为键逐项输出本群内所有功能模块的布尔开启状态（`true` / `false`）。

#### 3. 动作命令与 `/x`
- 成功触发动作命令时，回复文案采用 `发起人姓名 动作 目标姓名` 格式，拥有公开 Telegram 用户名的用户会自动附带主页超链接；目标可通过回复消息或 `@username` 指定。
- 动作成功执行的消息将长期保留；若目标缺失、参数错误或用户点击了菜单中的 `/x` 占位说明项，提示消息将在 `COMMAND_MESSAGE_AUTO_DELETE_MS` 后自动清理。

> [!TIP]
> **中文动作命令无需预先注册**，系统支持任意匹配 `CJK_ACTION_COMMAND_PATTERN` 的动作组合（如 `/咬`、`/抱`、`/摸摸`、`/摸摸头`）。由于 Telegram 原生菜单仅支持 ASCII 字符：
> - 中文动作命令不会出现在官方输入候选菜单中；菜单中使用 `/x` 作为语法占位说明项，点击会收到使用示例。
> - 超出 `CJK_ACTION_COMMAND_PATTERN` 长度上限（`CJK_ACTION_WORD_MAX_LENGTH` 字）的输入（如 `/咬咬咬咬`）不会被识别为动作命令，将作为常规群聊消息处理。
> - 系统配备了全局滑动窗口限流：在 `CJK_ACTION_RATE_LIMIT_WINDOW_MS` 窗口内，全实例最多处理 `CJK_ACTION_RATE_LIMIT_MAX_CALLS_PER_WINDOW` 次动作命令，超出配额的请求将静默丢弃。

#### 4. 群问答：`/qa` 全生命周期
- **表单录入交互**：
  - 发送 `/qa set` 后，系统会为当前群开启问答录入表单会话（需具备 `isCanControllQaPermission` 权限），并在开启论坛话题的超级群中绑定触发命令所在的话题（`message_thread_id`）。表单开启后，仅在同一群、同一论坛话题下接受该发起者本人发送的后续录入内容（支持频道身份与匿名管理员），其他话题中的消息不会被认领或删除。
  - 录入内容必须以行首的 `QA_QUESTION_LABELS`（`问题:` / `问题：`）或 `QA_ANSWER_LABELS`（`回答:` / `回答：` / `答案:` / `答案：`）为标识，可分两条消息发送，也可合并在一条消息中发送。
  - 回答内容中的 ```` ```json ```` 代码块会被原样字面存盘，后续触发直答时会原样发出；围栏本身计入字数限制 `CHAT_QA_ANSWER_MAX_CHARS`。
  - 问题整条、回答在代码块之外不能含有会显示成可点击命令的斜杠写法（如 `/start`、`/etc/hosts`）：与超长一样，该项不会被记录，表单保留并回执提示改写；代码块内的命令示例照常收下。
  - 成功被认领的录入消息会被立即删除，不会进入常规消息流水线；表单消息会就地编辑更新录入进度（渲染超 `TELEGRAM_MESSAGE_MAX_CHARS` 时用 `QA_TRUNCATION_MARK` 截断答案预览，存盘仍写完整答案）。两项内容齐备后即完成登记并存盘。
- **并发与有效期**：
  - 单个群同一时间只允许存在一个活跃的录入表单（全局同时至多 `QA_FORM_SESSION_MAX` 个），闲置满 `QA_FORM_SESSION_TTL_MS` 后自动超时收回。重复发送同一个字段会直接覆盖之前的内容；发起者再次发送 `/qa set` 会废弃旧表单重开；其他人在表单开启期间发送 `/qa set` 会被直接拒绝。
  - 当群组被 `/init disable` 禁用或机器人被移出群聊时，该群名下的所有问答数据会被从数据库中彻底抹除；仅被撤销管理员权限时数据予以保留。
- **看板翻页与自动直答**：
  - 使用 `/qa query` 可以查看已录入的问答列表，按每页 `QA_QUERY_PAGE_MAX_ENTRIES` 条进行分页，提供翻页按钮就地改写消息；答案文本在看板中会按 `QA_QUERY_ANSWER_PREVIEW_MAX_CHARS` 截断预览，**问题文本则完整展示绝不截断**。
  - **精准直答**：当群成员发言与已录入的问题完全逐字一致时（会自动剥离消息开头的 `@机器人用户名`），机器人将直接回复预设的答案，不经过 AI 处理，不消耗模型配额，也不受静音模式限制。语义相似但文字不同的提问，则由 AI 在对话闲聊轮次中通过 `group_qa_query` 与 `group_qa_answer` 工具检索后回答。

#### 5. 限制发言：`/gag`
- **配额与入口机制**：
  - 全局同时受到发言限制的目标总数上限为 `GAG_SESSION_MAX`（包括正在建立与正在结束的过渡状态），单个群支持多个目标，但同一身份不能重复添加。
  - 普通用户被限制时，群内会发送一条公开状态消息，同时系统会利用 Telegram 的 `ephemeral_message_parameters` 向该用户发送一条仅其本人可见、带有专属“发言”按钮的临时入口；频道马甲身份则发送带按钮的公开状态。
  - 用户点击按钮后会弹出 Inline 模式输入框（预填 `GAG_INLINE_QUERY_PREFIX<目标 ID>`，即 `gag:<目标 ID>`）。用户输入完成后发送的消息会附带隐藏验证参数。消息进入群聊后，机器人会严格校验目标 ID、群组 ID 与真实发送者，一旦发现身份伪造或跨群串扰，立即将违规消息直接删除。
- **动态字形混淆算法**：
  - 对文本逐字采样：以 `GAG_FILL_OPERATION_PROBABILITY` 概率进入字符填充逻辑（追加 `GAG_FILLER_MIN_DOTS` 至 `GAG_FILLER_MAX_DOTS` 个圆点，点之间以 `GAG_FILLER_GAP_SPACE_PROBABILITY` 概率插入空格），其余情况等概率替换为 `GAG_REPLACEMENT_CHARACTERS` 中的语气词字符。
  - 相同的混淆操作最多连续应用于 `GAG_MAX_CONSECUTIVE_SAME_OPERATIONS` 个相邻字形；对于极短文本，通过 `GAG_MIN_OPERATION_TIERS` 保底最少扰动字符数。
- **定时心跳与入口保活**：
  - 群内每产生 `GAG_SPEAK_NOTICE_MESSAGE_INTERVAL` 条常规消息，触发一次入口刷新通知，各会话独立计数。
  - 个人专属发言入口按 `GAG_SPEAK_NOTICE_REFRESH_INTERVAL_MS` 定期刷新；若目标用户连续 `GAG_SPEAK_NOTICE_IDLE_INTERVAL_MS` 未曾发言，其在下一次尝试发言时，系统会立即补发一条专属发言入口。
- **群注销处理**：当群组被 `/init disable` 或机器人被撤除管理员时，系统会平滑终止该群内的所有 gag 会话并撤回提示；若机器人已被踢出群聊，则直接释放会话占用的全局名额。

#### 6. 删除目标消息：`/delete_message`
- **命令语法**：`/delete_message <目标>` 开始删除，`/delete_message stop <目标>` 停止；目标支持回复消息、`@username`、纯数字用户 ID 与频道负数 ID，`stop` 不区分大小写。仅超级管理员本人可用，机器人须在本群持有删除消息权限；不接受机器人自身、当前群身份（匿名管理员）与超级管理员本人。
- **删除范围**：只删除目标在命令之后于本群发出的新消息；Bot API 无法列出历史消息，命令之前的消息不受影响。发言带 `sender_chat` 时按该频道身份判定，否则按 `from` 判定。目标的消息先照常经过入群验证、广告检测与防刷屏计数，随后被认领，不再进入 gag、命令、AI 与复读，目标发出的命令也不执行。
- **目标为其他 Bot**：需在 @BotFather 开启本机器人的 Bot-to-Bot Communication Mode 才能收到其发言。删除目标的发言先于其他 Bot 的入口限流判定：直接放行、不计入 `BOT_MESSAGE_ACTIVITY_LIMIT`，因此持续发言的目标 Bot 每条都会被删除；同一个 Bot 在未设为目标的群里照常计数。
- **排队与删除**：
  - 目标每发一条消息即入队一条，进入主线程内存待删队列（全实例上限 `DELETE_MESSAGE_QUEUE_MAX`），由单一消费循环经统一 Telegram 出站调用 `deleteMessages` 删除。
  - 请求在途期间同群连续到达的条目自动合并为一批（单批不超过 `TELEGRAM_DELETE_MESSAGES_BATCH_MAX`）；删除失败仅记统一 Telegram 错误日志，不重试。
  - 队列满载时新消息照常被认领但不再入队，满队瞬间记一行 warn，待队列排空时汇总输出丢弃条数。
- **容量与持久化**：
  - **持久化范围**：每群最多登记 `DELETE_MESSAGE_CHAT_TARGET_MAX` 个目标，以用户/频道 ID 列表保存在 SQLite `chat_states` 表的 `deleteMessageTargets` JSONB 字段中（重启后继续生效；待删队列本身仅驻留内存）。启动时若持久化目标含本群自身 ID 或超级管理员 ID，直接拒绝启动。
  - **变更与清理**：登记与 `stop` 均在落盘确认后发送回执（按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自删）；`stop` 仅撤销目标，已入队条目照常删除。群被 `/init disable`、机器人离群或被撤管理员时，撤销本群全部目标并落盘，同时丢弃本群尚未发出的待删条目。
  - **停机排空**：正常停机时待删队列在 Telegram 出站总闸关闭前排空；超出预算则丢弃剩余条目并记错误日志。

#### 7. 黑名单：`/block`
- **命令语法**：使用 `/block <目标> enable` 执行拉黑，使用 `/block <目标> disable` 解除拉黑。目标参数支持回复消息（含频道马甲消息）、`@username`、纯数字用户 ID，以及直接传入频道的负数 ID（裸传负数 ID 仅支持 `disable` 解封）。
- **影响范围**：执行拉黑后，目标会被写入本地 SQLite 权威黑名单表，并在机器人所管理的所有活跃群组中同步执行踢出与封禁。当机器人新加入群组或获得管理员权限时，会自动扫描并清理群内的黑名单成员。
- **异步批量处置**：执行拉黑确认持久化后，跨群封禁任务由后台异步并发推进，稍后在群内汇总播报成功与失败的群数统计；若已确证机器人在某些群内缺乏封禁权限，则不会向这些群发送无意义的 API 请求，直接计入失败群数。执行解除拉黑时同样先移出名单并确认持久化，跨群解封在后台推进，完成后发送最终回执；已确证缺乏封禁权限的群同样不发请求、计入失败。同一目标的先后拉黑、解除与广告处置按到达顺序依次执行。
- **销号清理机制**：在后台巡检封禁过程中，若对某一目标的封禁探测连续 `BLOCKLIST_PARTICIPANT_INVALID_LIMIT` 次均被 Telegram 官方返回 `PARTICIPANT_ID_INVALID`（账号已注销），系统会自动将其判定为“已销号账号”，并从黑名单数据库中彻底注销该 ID。

#### 8. 广告检测与防冲群
- **`/ad_detect`（智能广告拦截）**：
  - **三级串行判定**：同一发送者短时间内的连发消息先聚合为消息串，检测队列每隔 `AD_DETECT_QUEUE_TICK_MS` 抽取一批，依次按「贴纸包黑名单快路径（Worker 持有计数镜像，非零时经双工桥向主线程 768 条共享 LRU 缓存 / SQLite `ad_pack_blacklists` 核对）→ 自定义表情包黑名单（Worker 持有计数镜像，非零时经主线程统一 Telegram 出站查询并通过同一主线程 768 LRU / SQLite 核对）→ AI 多模态与文本广告识别模型（`agent.ad_detect` 与 `samples`）」判定。AI 阶段同步审查发送者自身发出的正文、图片、图片文档、贴纸与自定义表情（单串最多附带 `AD_DETECT_MAX_IMAGES_PER_BUNDLE` 张图像，支持在 `provider: "google"` 与 `provider: "openai"` 下通过 `use_decision: true` 使用 Google / OpenAI Decisions API；不支持视觉输入的生成式模型会自动退化为纯文本判定）。纯网络代理节点链接（如 `vless://`、`vmess://`、`trojan://`、`ss://`）不附带招募或营销导流文案时，不判为广告。
  - **违规处置、自动拉黑与播报**：任一环节命中后立即撤回涉事消息，并按 `ad_detect.json` 的 `punishment` 执行处罚（`mute` 在本群限时或永久禁言；`kick` 移出本群，按配置只踢不封、仅本群封禁，或写入永久黑名单并在全部受管群封禁；频道身份在全局封禁以外的设置下只撤回消息），同时在群内播发含命中理由与处罚结果的公告（按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自删）。新成员加群时还会与 `/antiraid` 并发独立检测其入群显示名称（仅 `first_name` 与 `last_name`，不加锁阻塞入群验证）：名称判定为广告时，若配置为 `mute` 则自动降级为本群只踢不封，其余 `kick` 配置照常生效；凡广告处置确认将移出或封禁非频道成员时，均同步向入群守卫发出关闭该成员验证会话的请求。当直接广告命中由 AI 归因到贴纸包或自定义表情包时（排除 `stickers.json` 自用贴纸包，且不包含仅引用/转发他人的 `referencedOnly` 警告），系统会自动写入主线程 768 条共享 LRU 缓存与计数（不设条数硬上限）、同步最新计数至 Anti-Raid Worker，并经 `"adPackBlacklist"` 落盘领域刷新至 SQLite `ad_pack_blacklists`（刷盘未确认时记警告日志并在内存中保留待 Disk I/O 重放；运行期不会改写 `config/dynamic/ad_detect.json`）。
  - **全局广告包黑名单子命令**：`/ad_detect <sticker|emoji> <list [页码]|add [包名...]|remove [包名...]>` 与按群开关 `/ad_detect enable|disable` 解耦，统一校验 `isCanControllAdDetectPermission`（超级管理员恒持有），且直接读写 SQLite `ad_pack_blacklists`、不检查 `ad_detect.json` 或 `agent.ad_detect` 就绪度。所有回执经 `replyCommandNotice` 发送（群内按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自动删除，并落在触发消息所在的论坛话题）；所有增删均记录 `operation` 审计日志（`[TelegramCommand] /ad_detect blacklist`）：
    - `list [页码]`：经 SQLite 游标冷读（不污染主线程 768 LRU 热缓存）按 ASCII 升序每页展示 20 条并显示当前总条数；页码须为无前导零的安全正整数。
    - `add [包名...]` / `remove [包名...]`：可传一个或多个以空格分隔的包名 short name，也可省略参数并显式回复贴纸消息（`sticker` 读取 `replied.sticker.set_name`）或含 `custom_emoji` 实体的消息（`emoji` 按 `TELEGRAM_CUSTOM_EMOJI_STICKERS_MAX_IDS` 分批调用 `getCustomEmojiStickers` 解析所属 `set_name`）。
    - **校验与护栏**：所有目标包名须全部满足 `STICKER_PACK_NAME_PATTERN`（`1–64` 位 `[A-Za-z0-9_]`），任一非法整批拒绝并保序去重；`sticker add` 拒绝将机器人自身 `config/dynamic/stickers.json` 已配置的贴纸包加入黑名单；不设单类条数硬上限；每次变更同步更新主线程 768 LRU 与计数、推送最新条数至 Anti-Raid Worker 并等待 SQLite `"adPackBlacklist"` 领域落盘确认。
- **`/flood_control`（防连续刷屏）**：单个用户在超级群的 `FLOOD_WINDOW_MS` 滑动时间窗口内发送的消息条数达到 `FLOOD_MESSAGE_LIMIT` 时，系统将立即对其执行 `FLOOD_MUTE_DURATION_MS` 时长的临时禁言，并在群内播报警告（按 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自删）。群管理员（机器人除外）、频道身份不计入刷屏；拥有 `isCanBypassFloodControl` 权限的身份直接豁免。
- **`/antiraid`（入群验证与私密模式）**：开启后，新成员入群需在 `VERIFICATION_TIMEOUT_MS` 限时内答对提醒里的三选一算术题（答错立即踢出、不封禁，机器人成员由管理员点「通过」作保）；在 `JOIN_WINDOW_MS` 内入群人数超过 `ANTI_RAID_PER_MINUTE_LIMIT` 时联动进入 `LOCKDOWN_MS` 私密防护。关闭该开关时，所有未完成的验证流程立即取消，发送的提醒消息同步撤回。广告拦截、防刷屏与全局黑名单不受此开关影响。
- **`/batch_kick`（批量清理新入群成员）**：
  - **窗口与跳过规则**：仅超级管理员可用。基于入群事件日志，批量踢出指定时间区间（如 `30m`、`2h`、`1d`，须落在 `BATCH_KICK_MIN_DURATION_MS`～`BATCH_KICK_MAX_DURATION_MS` 内）新加入的超级群成员；只踢出、不拉黑，白名单身份与已在黑名单的身份自动跳过。
  - **异步执行与生命周期取消**：命令受理后先行回复受理确认，后台分块异步执行并在完成后发送最终战报；预检或执行期间若本群发生 `/init disable`（含关闭后重开）、退群或失去管理员权限，在途批次立即静默停止且不再补发战报。

#### 9. 私聊中转与语音代发：`/send`
- 超级管理员在机器人私聊窗口中发送 `/send <群组 ID>` 开启中转；目标群须已执行 `/init enable`，系统会先验证目标群的可达性，开启后管理员在私聊发送的所有普通消息均会被原样转发至目标群组。
- **语音代发模式**：在私聊中将整条消息以特定格式的 JSON 代码块发送，机器人会自动将其合成为语音气泡发送至目标群：
  ```json
  { "type": "tts", "tone": "需要的语气", "text": "需要转换的文本" }
  ```
  - 台词正文字数上限为 `VOICE_OPERATOR_TEXT_MAX_CHARS`，语气修饰词上限为 `VOICE_TONE_MAX_CHARS`（按 UTF-16 码元计算）。
  - 语音合成由后台异步执行，依赖在 `config/dynamic/agent.json` 中配置有效的 `agent.tts`。
  - 所消耗的配额走 `agent.tts.daily_reserve_quota` 独立预留配额（与定时任务共用，与常规 AI 闲聊的每日额度相互隔离）。

> [!TIP]
> **`/luck_challenge` 不是斜杠命令**：在任意聊天窗口输入 `@机器人用户名 [所求事项]` 即可调出 Telegram Inline 模式抽取今日运势。此功能需提前在 @BotFather 中开启机器人的 Inline Mode。该接口具备全局滑动窗口防刷保护：每个 `RATE_LIMIT_WINDOW_MS` 窗口内最多响应 `RATE_LIMIT_MAX_CALLS_PER_WINDOW` 次（常量定义见 `packages/consts/luckChallenge.ts`），超出时应答一条限流占位结果；当天运势密钥刷新失败时记错误日志并应答空结果。这两种应答都只让客户端缓存 `LUCK_INLINE_NO_DRAW_CACHE_SECONDS` 秒。

---

## 💍 群友老婆：`/wed`

在已执行 `/init enable` 的群组中，群成员发送 `/wed`（无需参数）即可抽取一名群友作为今日“老婆”。机器人会回复该命令并展示被抽取群友的当前头像，附带图注「发起人，你的群友老婆是 群友!」，消息下方带有交互操作按钮。按钮文案随通知语气配置动态变化：调侃风格下分别为「移除」「娶老婆!」「换一只」，确认后状态展示为「已确认♡」；克制风格下分别为「移除」「确认」「更换」，确认后状态展示为「已确认」。

| 按钮 | 功能行为 |
| :--- | :--- |
| **移除** | 撤回并删除当前抽取结果，释放本次会话 |
| **娶老婆! / 确认** | 锁定并确认当前结果，中间按钮更新为「已确认♡」/「已确认」；确认后仍可点击更换 |
| **换一只 / 更换** | 在同一条消息中重新抽取并更新头像和图注，自动排除发起人与当前目标，恢复确认按钮 |

### 核心运作机制

- **发起人独占**：抽取结果的消息按钮仅允许发起人本人点击交互。在重新抽取完成前点击旧按钮不会影响新目标。如果再次发送 `/wed` 命令，系统会开启新一轮抽取，待新结果发送成功后才会删除旧消息；若新消息发送失败则保留原结果；若旧消息删除失败，原消息仍会保留在群内但其按钮会失效。单个群内每位用户同一时间只保留一张可交互的结果卡片。
- **候选池构建与维护**：
  - 系统为每个群在内存中维护一个独立的、复用的 **`Map<number, number>`**（成员 ID → 进入时间）候选滑窗，容量为 `WED_MEMBER_LIMIT`。
  - 仅收录在当前已初始化的群组中**以个人账号身份公开发言**的用户（自动忽略频道马甲、匿名管理员以及系统服务通知）。
  - 不在窗口内的成员发言时按进入时间追加到末尾，窗口内成员再次发言不刷新进入时间；满额时挤出进入最早的成员。当检测到成员退群事件时，立即从窗口中移除其 ID。
  - 每天按配置时区的 `DISK_IO_MAINTENANCE_CRON`（00:00），后台定时维护任务会通知主线程，主线程会以 `WED_MEMBER_REVIEW_INTERVAL_MS` 的防抖间隔逐一调用 Telegram `getChatMember` 接口复核候选池成员是否仍在群内（需管理员权限）；非管理员群组则依赖接收退群服务通知完成清理。
- **头像抓取与高效复用**：
  - 抽中候选人后，系统并发调用 `getChat`（获取当前公开资料）与 `getUserProfilePhotos`（获取前 `USER_PROFILE_PHOTOS_LIMIT` 张历史头像），通过 `big_file_unique_id` 精准比对确认当前正在使用的头像文件。
  - 比对成功后，直接复用 Telegram 已有的 `PhotoSize.file_id` 进行快速转发，机器人本地无需下载或重新上传任何图片；若未能匹配到已有文件，则回落为从 Telegram 下载头像并重新发送。
- **并发控制与容量**：
  - 所有的抽取与按钮点击统一排入主线程专用调度器：全局并发处理上限为 `WED_MAX_CONCURRENT`，排队队列上限为 `WED_MAX_PENDING`（遵循先进先出 FIFO 规则），单阶段超时为 `WED_OPERATION_TIMEOUT_MS`，队列已满时提示稍后再试。
  - 候选滑窗以按进入顺序排列的 `{ id, enteredAt }` JSON 数组持久化在 `memory/wed/<chatId>.json` 中，由 Disk I/O Worker 批量写入（落盘条件见 [07 运维与排障](07-operations.md#数据根)）。
  - 每群保留最近送达的 `WED_SESSION_LIMIT` 份结果：新结果送达时最早的空闲结果滑出，图留在群里、按钮回执过期；抽取或送达失败不挤出任何结果；系统管理群数上限为 `STATE_MANAGED_CHAT_LIMIT`，超出群数限制将拒绝新群请求。抽取结果消息不挂固定 `COMMAND_MESSAGE_AUTO_DELETE_MS` 自动删除，仅由用户点击按钮或群组被注销时销毁（滑出的结果不再由机器人删除）。

---

## 🔎 查资料：`/info`

在已执行 `/init enable` 的群组中，任何成员均可通过 `/info` 查询某个指定身份的公开信息：回复其消息发送 `/info`，或输入 `/info @username`、`/info <用户 ID>`、`/info <频道/群组负数 ID>`。查询目标支持普通用户、广播频道、其他第三方 Bot 以及机器人自身。

- **展示信息**：显示公开昵称（普通用户为 `名 姓`，频道与群组为标题）、Telegram 用户名（未设置则标明）、数字 ID（支持点击直接复制）。若目标设置了公开头像，消息将附带其当前头像一同发出；无头像时会特别注明。
- **实时数据源**：每次查询均向 Telegram 实时发起请求。查询群内普通用户时读取其群成员资料，查询频道/群组时读取其会话信息，查询自身时直接读取本地配置。若实时请求失败，系统会回落使用解析出的缓存身份信息；若连昵称和用户名都无法解析，则回复“查不到”。头像获取逻辑复用 `/wed` 的机制（用户头像直接复用 file_id，频道头像下载后上传转发，必要时以公开 t.me 链接兜底），群组对象默认不展示头像。
- **生命周期与队列**：查询结果与错误提示消息均在 `COMMAND_MESSAGE_AUTO_DELETE_MS` 后自动清理。所有的查询请求交由全局共享的延迟执行器处理，单次查询超时上限为 `INFO_TASK_BUDGET_MS`；排队已满时回复“稍后再试”。在机器人私聊窗口中发送 `/info` 不做响应。

---

<a id="random-images"></a>

## 🖼️ 随机图片：`/h_image`

**图库配置**：图库本地目录由 `config/dynamic/assets.json` 中的 `onlyPath.random_h_image_dir` 指定（缺省指向数据根目录下的 `RANDOM_H_IMAGE_DIR`）。

在已执行 `/init enable` 的群组中，发送 `/h_image`（不带参数）即可从该专用图库中均匀随机抽选一张发送至本群。

- **文件格式过滤**：仅纳入图库根目录下扩展名属于 `RANDOM_IMAGE_EXTENSIONS` 的普通文件（忽略隐藏文件、子目录及软链接）。若单张图片体积超出 `RANDOM_IMAGE_MAX_BYTES`，系统会自动跳过并重新抽取一张合规图片。通过 `/h_image add` 或 Mini App 图库增删图片无需重启服务，即时同步内存缓存生效。
- **剧透遮罩保护**：抽取的图片默认全部开启 Telegram 剧透遮罩（`has_spoiler`），在群聊中以磨砂模糊图片呈现，用户需手动点击方可查看原图。
- **消息保留规则**：抽出的图片结果属于功能性内容，**长期保留**在群聊中不自动删除；参数错误提示、图库为空或未找到等错误提示消息则在 `COMMAND_MESSAGE_AUTO_DELETE_MS` 后自动删除。
- **并发与防刷保护**：
  - 共享延迟命令执行器的全局并发处理上限为 `DEFERRED_COMMAND_MAX_CONCURRENT`，排队等待槽位为 `DEFERRED_COMMAND_MAX_PENDING`。
  - 滑动窗口限流：与 `/h_image add` 及用法提示合并计算，在每个 `H_IMAGE_RATE_LIMIT_WINDOW_MS` 窗口内全实例最多处理 `H_IMAGE_RATE_LIMIT_MAX_CALLS_PER_WINDOW` 次，超额请求将直接静默丢弃。

### 收图：`/h_image add`

拥有 `isCanAddHImage` 权限的用户在群内回复一张包含图片的消息并发送 `/h_image add`，即可将该图片快捷收录进专用图库。

- **收录范围支持**：支持被回复消息中的原生大图（优先选取最高分辨率规格），以及以文件（Document）形式发送且 MIME 类型属于 `RANDOM_IMAGE_DOCUMENT_MIME_TYPES`（`image/jpeg`、`image/png` 或 `image/webp`）的图片。若被回复的消息属于某个相册（Media Group），机器人接收到的同一相册内的其余图片也会一并批量收录（单相册收录上限为 `MEDIA_GROUP_ITEMS_MAX`，内存相册组缓存上限为 `MEDIA_GROUP_CACHE_MAX`）。
- **内容寻址与天然去重**：
  - 写入图库的文件名严格以**图片二进制数据的小写 SHA-256 哈希值**命名（匹配 `RANDOM_IMAGE_CONTENT_NAME_PATTERN`），并按魔数嗅探出的真实图片格式附加 `RANDOM_IMAGE_SAVE_EXTENSIONS` 映射的标准扩展名（如 `<hash>.jpg`）。
  - 去重发生在下载后计算哈希阶段：如果图库中已经存在相同哈希的文件，系统会跳过重复写盘，并在回执中标记为“已存在”。
- **图片尺寸安全预检**：收图时会预先检查图片分辨率是否符合 Telegram `sendPhoto` 的限制：宽高之和不能超过 `TELEGRAM_PHOTO_MAX_DIMENSION_SUM`，宽高比不能超过 `TELEGRAM_PHOTO_MAX_ASPECT_RATIO`，超出规格的图片将被拒绝收录；超过体积上限 `RANDOM_IMAGE_MAX_BYTES`、格式不受支持或下载超时的图片均计入失败项。
- **写入原子性保证**：收录时先在图库同目录下写入以 `RANDOM_IMAGE_TEMP_PREFIX` 开头的临时文件，完全落盘校验后通过原子 `rename` 变更为最终文件名；抽图逻辑会自动忽略点号开头的临时文件。
- **批量并发与汇总回执**：批量收图按每组 `H_IMAGE_ADD_DOWNLOAD_BATCH_SIZE` 张分页并发下载，整页下载完毕后逐张校验写盘；整个收图任务的总时间预算为 `H_IMAGE_ADD_TASK_BUDGET_MS`，超时后未下载完的图片计为失败。收图完成后发送汇总战报（包括新收录张数、收图前的图库张数、重复跳过数、尺寸不合规数以及下载失败数），该回执在 `COMMAND_MESSAGE_AUTO_DELETE_MS` 后自动删除。

---

## ⏰ 定时发送：`cron.json`

定时任务由管理员在 `config/dynamic/cron.json` 中配置，支持运行时热重载，无需在群内通过命令操作。字段规范请参阅 [部署配置说明](../../config_example/README/zh.md#cronjson)，更多配置示例请参考 [08 图库与定时任务](08-images-and-cron.md)。

- **灵活的目标投放**：支持向指定的群组列表、所有已启用的活跃群组，或在全量广播中排除某些指定群组后，定时推送普通文本、图片相册、文件、语音气泡或联网搜索摘要。
- **图片与剧透设置**：固定图片可指定公网 `url` 或本地 `path` 数组（上限为 `CRON_MAX_IMAGES`），多张图片自动组装为 Telegram 相册发送，首图可附带说明文本；随机模式下每次抽选一张发送。`is_blurred` 属性可精确控制是否为图片添加剧透遮罩。
- **定时语音广播（`send_voice`）**：将配置的 `content` 文本按照可选的 `tone` 语气修饰词合成为语音气泡发出。此项依赖在 `agent.json` 中配置有效的 `agent.tts`，否则在配置校验阶段将被直接拦截报错。
- **AI 网页搜索摘要（`send_web_digest`）**：系统根据配置的简短 `topic` 检索相关主题，按照 `instructions` 的指导规则整理为符合 MarkdownV2 格式的精简摘要，返回条目数不超过 `max_items`。优先调用 `agent.web_search` 独立检索模型；若未配置，则回落至主文本模型内置的搜索能力；若模型未触发外部搜索，则会在发送正文前附带 `WEB_DIGEST_UNSEARCHED_WARNING`（“注意，以下可能为模型侧缓存内容，请仔细甄别”）的警示前缀。
- **生命周期与论坛路由**：定时消息发出后属于正式功能消息，长期保留；在开启了话题的超级群中，定时消息默认投递至 General 主话题中。一次性定时任务与随机浮动时间仅在内存中计时调度，若进程在预定触发时处于停机状态，重启后错过的任务不会补偿补发。

---

<a id="mini-app-console"></a>

## 🖥️ Mini App 管理控制台：API 与权限边界

当 `config/static/bot.json` 配置了可选的 `mini_app` 对象时，系统会启动本地 `Bun.serve` HTTP 服务（实现在 `packages/mini-app-api-server/`，前端在 `packages/mini-app-frontend/`），并在超级管理员私聊窗口左下角挂载 `MenuButtonWebApp`（`App` 按钮）。字段规范请参阅 [部署配置说明](../../config_example/README/zh.md#botjson)，完整设置方法与 Cloudflare Tunnel 推荐配置请参考 [10 Mini App 设置与推荐配置](10-mini-app.md)。

### 1. 认证与安全边界
- **单页入口与前端包门禁（`MINI_APP_REJECT_HTML_PATH` / `MINI_APP_PAGE_GATE_COOKIE_NAME`）**：
  - 单页路由（`/`、`/index.html` 及其子路径别名）与前端打包静态资源（`/chunk-*` 等，匹配 `MINI_APP_BUNDLE_ASSET_ROUTE_PATTERN`）统一由 [`packages/mini-app-api-server/auth/pageGate.ts`](../../packages/mini-app-api-server/auth/pageGate.ts) 把守。
  - **未授权单页隔离**：未携带合法超级管理员 `initData` 请求头或有效 `MINI_APP_PAGE_GATE_COOKIE_NAME` 门禁 Cookie（`HttpOnly; SameSite=Lax`，有效期 45 分钟 `MINI_APP_PAGE_GATE_COOKIE_MAX_AGE_SECONDS`），或处于 30 分钟密码锁定期时，单页请求一律返回独立的 [`packages/mini-app-api-server/resource/reject.html`](../../packages/mini-app-api-server/resource/reject.html)（零外部请求；在 Telegram WebView 冷启动时从本地提取 `initData` 预检 `./api/auth/precheck?probe=1`〔`MINI_APP_PRECHECK_PROBE_QUERY_PARAM`，仅校验 `initData` 并换取/刷新门禁 Cookie，不生成或入表一次性 X25519 握手〕后单次重载，并拒绝清理含旧版明文 `sessionKey` 的 `sessionStorage` 对象）。
  - **前端打包块保护**：未通过门禁或处于锁定期的打包块请求返回 `401`/`403` JSON，不下发完整前端包；已通过门禁的打包块返回 `MINI_APP_BUNDLE_CACHE_CONTROL`、`CDN-Cache-Control: no-store` 与 `MINI_APP_BUNDLE_VARY_HEADER_VALUE`。
- **超级管理员独占、5 会话上限、临时 ECDH 登录协商与 256-bit 临时密钥轮换（`SUPER_ADMIN_USER_ID`）**：
  - 全部业务 API 仅向配置的唯一超级管理员开放。每个请求按路由静态鉴权策略（`MiniAppAuthPolicy`）由同步鉴权管道（`authorizeMiniAppRequest`）依次执行 `headerGuard` 同源与凭据头形态快路径校验，以及 Telegram WebApp `initData` 的 HMAC-SHA256 签名核验、45 分钟新鲜度检查（活跃会话期间放行至 `2 小时 + 45 分钟`）与 `user.id === SUPER_ADMIN_USER_ID` 比对；除首屏预检（`GET /api/auth/precheck`）、ECDH 加密登录（`POST /api/auth/login`）与登出（`POST /api/auth/logout`）外，其余业务 API 均额外要求有效的 45 分钟会话令牌（`X-Mini-App-Session`，单个登录会话滑动续期绝对总寿命封顶为 `MINI_APP_SESSION_MAX_LIFETIME_MS` 即 2 小时）。
  - 主线程最多同时保留 `MINI_APP_SESSION_MAX`（`5`）个未过期活跃会话与 256-bit 临时密钥（`MINI_APP_SESSION_KEY_BITS`）；满 5 个未过期会话时，凭据校验通过的新登录照常签发并淘汰签发或最近一次轮换距今最久的会话，被淘汰的客户端下一次请求需重新登录。
  - `startMiniAppServer` 每次启动在内存中生成私钥不可导出的 `Ed25519` 签名密钥对，并在 `handlers/page.ts` 物化前端打包 JS 时注入其 32 字节原始公钥 Base64。`GET /api/auth/precheck`（`handlers/authPrecheck.ts`）对 `reject.html` 的 `?probe=1` 探测（`MINI_APP_PRECHECK_PROBE_QUERY_PARAM`）仅校验 `initData` 并刷新门禁 Cookie 而不签发临时握手；对普通未解锁请求下发由该私钥签名的临时 `X25519` 公钥握手凭据（`handshakeId` + `serverPublicKey` + `expiresAt`，TTL `MINI_APP_HANDSHAKE_TTL_MS`）；已解锁请求仅只读核验而不轮换令牌或签发密钥。前端验签后生成临时 `X25519` 密钥对，经 ECDH + HKDF-SHA256 派生方向隔离的 `c2sKey` / `s2cKey` 加密提交 `POST /api/auth/login`，服务端用完即焚并直接以 `s2cKey` 封装返回 `{ sessionToken, sessionKey, expiresAt, ttlMs }`（客户端拒绝明文降级响应）。`sessionKey` 仅在 `POST /api/auth/login` 与加密业务路由滑动续期（`X-Mini-App-Session-Key`，`additionalData = UTF8(newToken)`）时下发，客户端将不可导出 `CryptoKey` 存于 IndexedDB、`sessionStorage` 仅存令牌元数据（含旧版明文 `sessionKey` 的 `sessionStorage` 对象一律拒绝并立即清除），绝不在请求中传输 `sessionKey`。每代会话在 `[MINI_APP_SESSION_REFRESH_MIN_MS, MINI_APP_SESSION_REFRESH_MAX_MS]`（5 秒～5 分钟）闭区间内随机抽取下一次允许触发轮换的冷却时间点；携带有效会话令牌在 45 分钟有效期内且未超 2 小时总寿命时访问启用加密响应的业务路由，只要已过该随机轮换点或当前密钥纪元 `seenRequestIvs.size` 达到 `MINI_APP_SESSION_ROTATE_AT_SEEN_IVS`（3,072）水位，服务端即原地轮换新令牌与新 256-bit 密钥、重置新纪元 `seenRequestIvs` 与随机轮换冷却时间，并顺延 45 分钟有效期；`previousToken` / `previousCryptoKey` 享有独立的 5 分钟并发宽限期（`MINI_APP_SESSION_PREVIOUS_GRACE_MS`）供在途请求过渡，并在客户端首次携带新令牌成功提交请求时立即作废。
- **AES-256-GCM 传输加密（`MiniAppEncryptedEnvelope`、二进制上传帧、`?e=`）与免加密例外**：受会话保护的业务 JSON 路由均以 256-bit `sessionKey`（12 字节 IV、128-bit 标签）封装请求体与 JSON 响应体为 `{ encrypted: true, iv, payload }`（默认外层上限 `MINI_APP_MAX_ENCRYPTED_JSON_BODY_BYTES` 即 64 KiB，`POST /api/configs/save` 为 4 MiB），`POST /api/gallery/upload` 采用 `[12B IV || 密文+16B 标签]` 原始二进制加密帧（上限 `MINI_APP_MAX_UPLOAD_BODY_BYTES`），AEAD `additionalData` 严格绑定 `"${method} ${routePath}:req"` / `":res"`；非 `GET`/`HEAD` 加密路由拒绝 `0` 字节空正文。全部启用请求加密的路由（`encryptRequest: true`）均通过 `?e=<ivBase64>.<cipherBase64>`（`MINI_APP_ENCRYPTED_QUERY_PARAM`，密文上限 `MINI_APP_MAX_ENCRYPTED_QUERY_LENGTH`）传递加密查询参数，仅允许单一 `e` 参数且绑定 `"${method} ${routePath}"` AAD（裸 `?`、明文或多余参数、空串或 `?` 开头解密结果以及信封/`?e=` 畸形/验签失败/IV 重放统一返回 `400 INVALID_ENCRYPTED_PAYLOAD`；同一密钥纪元 `seenRequestIvs` 达 `MINI_APP_SESSION_ROTATE_AT_SEEN_IVS`（`3_072`）水位时由加密响应路由主动轮换并重置 IV 集合与冷却时间，超 `MINI_APP_SESSION_MAX_SEEN_REQUEST_IVS`（`4_096`）硬上限时返回 `401 SESSION_EXPIRED` 并吊销会话）。`runMiniAppAuthorized` 经两阶段提交在异步解密后原子复核活跃会话与提交 IV 防重放（失败解密 `400` 绝不抹除 `previousToken` 或触发轮换，窗口期内会话被吊销返回 `401 SESSION_EXPIRED`）。在受会话保护的 `/api/*` 路由中，仅 `GET|HEAD /api/gallery/file` 与 `GET|HEAD /api/gallery/download` 免响应体加密（`encryptResponse: false`，均不轮换会话密钥）；全链免加密限于 `/api/auth/precheck`、`/api/auth/logout`、单页/打包资源与 `/favicon.ico`/`/healthz`，`POST /api/auth/login` 使用临时 ECDH（`c2sKey`/`s2cKey`），`POST /api/gallery/upload` 请求与响应双端均加密。
- **首屏凭据与锁定保护**：未绑定验证器时校验 `mini_app.password`；绑定 Google Authenticator (TOTP) 后（持久化于 `memory/mini-app-totp/totp.json`），登录优先校验当前 30 秒时间步的 6 位动态码且单步校验成功后防同时间步重放。连续输错 3 次锁定超级管理员 ID 30 分钟、清空全部会话与密钥（含待消费的临时 X25519 握手记录与一次性下载票据）并清除门禁 Cookie，转入锁定时向超级管理员私聊发送一次含解锁时间与来源 IP 的告警。
- **受保护图库预览、下载双轨与静态图标缓存边界**：
  - `GET|HEAD /api/gallery/file`（`MINI_APP_GALLERY_FILE_AUTH_POLICY`）：强制校验超级管理员 `initData` 请求头、有效 45 分钟 `X-Mini-App-Session` 请求头及加密查询参数 `?e=`（`{ fileName }`），**禁止**查询参数凭据；由 `serveGalleryFileResponse` 返回 7 天 `MINI_APP_GALLERY_FILE_CACHE_CONTROL`（`private, no-cache, max-age=604800, must-revalidate`）、`CDN-Cache-Control: no-store`、`Cloudflare-CDN-Cache-Control: no-store`、`Vary: MINI_APP_GALLERY_FILE_VARY_HEADER_VALUE`（`X-Telegram-Init-Data, Authorization, X-Mini-App-Session`）、`ETag`（支持弱比较/多值 `If-None-Match` 的 `304` 与 `HEAD`）及安全响应头；前端由 `galleryImageCache.ts`（7 天 `CacheStorage` + 有界内存 `ETag` 协商缓存，删图或 `404` 即时驱逐）配合 `fetchMiniAppGalleryImageObjectUrl` / `useGalleryImageUrls` 发起 `cache: "no-store"` 带 `If-None-Match` 的校验请求，命中 `304` 时直接复用本地缓存生成同源内存 `blob:` URL。
  - `GET|HEAD /api/gallery/download`（`MINI_APP_GALLERY_DOWNLOAD_AUTH_POLICY`）走双轨鉴权：浏览器/非原生降级路径走请求头凭据 + 加密 `?e=`（`{ fileName }`）+ 前端 `blob:` 保存；Telegram 原生 `WebApp.downloadFile` 路径先由前端经加密 `POST /api/gallery/download-ticket`（`{ fileName }`）换取 60 秒单次一次性 64-hex `?ticket=` 票据（上限 `MINI_APP_DOWNLOAD_TICKET_MAX` = 64，`HEAD` 探针放行不消费，`GET` 消费即焚，按会话谱系 `sessionLineageId` 绑定——会话轮换期间自然保持有效，登出/锁定/过期/淘汰/IV 超限/验证器变更/删图按谱系即时吊销），URL 绝不携带会话令牌或 `initData`，响应均附 `no-store` 与 `Content-Disposition: attachment`。公开静态 `/favicon.ico` 沿用 `serveCachedAssetResponse` 与 7 天 `MINI_APP_ASSET_CACHE_CONTROL`。

### 2. HTTP API 路由与能力对照

| 路由 | 方法 | 权限与边界说明 |
| :--- | :---: | :--- |
| `/`<br>`/index.html`<br>`/favicon.ico`<br>`/healthz` | `GET`/`HEAD` | `/` 与 `/index.html` 核验超级管理员门禁（通过返回按需物化并注入本次启动 Ed25519 公钥的控制台 HTML，未授权或锁定时返回独立 `reject.html`）；打包块 `/chunk-*` 经门禁核验后以私有协商缓存返回（JS 块内注入本次启动 Ed25519 公钥并重算 `ETag`）；`/favicon.ico` 由 `serveCachedAssetResponse` 返回 7 天缓存静态图标（`MINI_APP_ASSET_CACHE_CONTROL`）；`/healthz` 返回公开存活探针 `{ ok: true }` |
| `/api/auth/precheck`<br>`/api/auth/login`<br>`/api/auth/logout` | `GET`<br>`POST`<br>`POST` | 核验 `initData` 与超级管理员身份的认证握手路由：`precheck`（`handlers/authPrecheck.ts`）返回登录模式（`password` / `totp`），对已解锁请求只读核验会话有效性（不轮换令牌或签发密钥），对 `reject.html` 的 `?probe=1` 探测（`MINI_APP_PRECHECK_PROBE_QUERY_PARAM`）仅校验 `initData` 并签发/刷新门禁 Cookie 而不生成一次性 X25519 握手，对普通未解锁请求下发由本次启动内存 `Ed25519` 私钥签名的临时 `X25519` 握手凭据；`login` 经 `ECDH + HKDF-SHA256`（`c2sKey` / `s2cKey`）解密凭据并核验后直接下发加密封装的 45 分钟 `sessionToken`（Sliding 上限 2 小时）与 256-bit `sessionKey`（用完即焚；满 5 个活跃会话时淘汰最久会话；成功时签发/刷新门禁 Cookie，拒绝或锁定时清除）；`logout` 吊销 `X-Mini-App-Session` 对应的会话、会话密钥与关联下载票据（已失效同样返回成功） |
| `/api/totp`<br>`/api/totp/setup`<br>`/api/totp/enable`<br>`/api/totp/delete` | `GET`/`DELETE`<br>`POST` | 查询、生成待绑定密钥二维码、校验 6 位动态码启用或删除 Google Authenticator 验证器；启用、替换或删除验证器时自动吊销除当前请求会话以外的其余活跃会话及其密钥 |
| `/api/status`<br>`/api/mood`<br>`/api/mood/switch` | `GET`<br>`GET`<br>`POST` | 查询实时系统指标（运行时长、CPU 平均负载、内存 PSS、托管群数、活跃会话、AI 模型就绪状态、Telegram 出站门控 `inFlight`/`retryWaiting`/`retryQueueMax` 即 `TELEGRAM_429_RETRY_QUEUE_MAX`），查询或手动重抽全局 AI 心情 |
| `/api/chats`<br>`/api/chats/detail` | `GET` | 列出已开启 `/init` 的受管群摘要，或通过加密查询参数 `?e=`（`chatId`）查询单群详情（功能开关、热消息计数、静音/锁定剩余时长、Bot 管理员权限 `botPermissions`、1–24 小时去重入群人数 `joinedCountsByHour` 及 `/batch_kick` 执行状态；`chatId` 非法回 `400 INVALID_CHAT_ID`） |
| `/api/chats/messages` | `GET` | 通过加密查询参数 `?e=`（`chatId` 及可选 `page`、`pageSize`）分页查看该群内存热 256 缓冲区内的近期聊天记录（前端在当前页条目上做本地筛选） |
| `/api/chats/feature` | `POST` | 通过加密 JSON 请求体（`{ chatId, feature, enabled }`）切换单群开关（`init`、`aiChat`、`translation`、`adDetect`、`floodControl`、`antiRaid`、`proxySend`）；关闭 `init` 与 `/init disable` 同序拆除并清理状态，关闭 `antiRaid` 拆除失败回 `ANTI_RAID_DISABLED_TEARDOWN_FAILED`（开关已落盘），开启 `proxySend` 与私聊 `/send` 共享单群唯一性约束 |
| `/api/chats/batch-kick` | `POST` | 通过加密 JSON 请求体（`{ chatId, hours }`）按 `1..24` 小时回溯窗口在已确证超级群触发 `/batch_kick`（读 `chatIsSupergroupById`，未命中经 `getChat` 探测回填；普通群回 `notSupergroup`，探测失败回 `unavailable`）；与群内命令共享 `batchKickChats` 单飞锁、`batchKickInFlightSeqByChat` 生命周期序号与后台执行器（跨 `/init disable` 即中止），结果存入 `miniAppBatchKickCompletedByChat`（删数据类群 teardown 清除，`lostAuthority` 保留） |
| `/api/chats/targets` | `GET`<br>`POST` | `GET` 通过加密查询参数 `?e=`（`chatId`）查询、`POST` 通过加密 JSON 请求体（`{ chatId, action, ... }`）增删改本群的自定义问答对（`setQa`/`removeQa`）、追着删目标（`addDeleteTarget`/`removeDeleteTarget`）与追着翻目标（`addTranslateTarget`/`removeTranslateTarget`）；其中 `addDeleteTarget`/`addTranslateTarget` 的手动输入 `target` 仅接受规范正安全整数用户 ID 或 `-100...` 频道负整数 ID |
| `/api/identities/whitelist`<br>`/api/identities/permission`<br>`/api/identities/blocklist` | `GET`/`POST`<br>`POST`<br>`GET`/`POST` | 按页码或游标分页查询、按名称/用户名/ID 模糊搜索黑白名单（经 `readIdentityPolicyEntries` 冷读并叠加未 ACK 内存写入，不污染主线程热策略 LRU，与 `senderIdentity` 缓存双向对齐展示资料）；添加/移出黑白名单，修改白名单单项权限或一键全开（`enableAll`） |
| `/api/picker/prepare`<br>`/api/picker/result` | `POST`<br>`GET` | 调用 Telegram `savePreparedKeyboardButton` 准备原生联系人/频道选择器会话，并轮询 `users_shared`/`chat_shared` 导入回执（支持 `whitelist`、`blocklist`、`deleteMessage`、`translate`；群内目标预先核验 `/init`，未初始化返回 `CHAT_NOT_INITIALIZED`） |
| `/api/configs`<br>`/api/configs/file`<br>`/api/configs/save`<br>`/api/configs/restart` | `GET`<br>`GET`<br>`POST`<br>`POST` | 列出或按 `(scope, fileName)` 读取白名单内 `config/{dynamic,static}/*.json` 原始文本（缺失可选文件返回 `exists: false`）；在当前会话临时密钥加密下直接提交 `{ scope, fileName, content }` 经 `runSerialChain` 串行校验并原子落盘（外层密文上限 4 MiB、UTF-8 明文上限 2 MiB，动态配置自动触发 `fs.watch` 热重载，静态配置返回 `requiresRestart: true`）；触发宿主 `systemctl restart --no-block copy-ninjia` |
| `/api/ad-blacklists`<br>`/api/ad-blacklists/preview` | `GET`<br>`POST`<br>`GET` | `GET /api/ad-blacklists` 通过加密查询参数 `?e=`（可选 `kind` 缺省 `"sticker"`、`page` 缺省 `1`、`pageSize` 范围 `1..20` 缺省 `10`、`query` 最长 `128` 字符大小写不敏感子串过滤）经 SQLite 游标冷读（叠加未 ACK 写入、不污染主线程 768 LRU 热缓存）分页查询 `ad_pack_blacklists` 并返回两类总条数（非法参数回 `400 INVALID_AD_BLACKLIST_PARAMS`）；`POST /api/ad-blacklists` 通过加密 JSON 请求体 `{ kind, pack, enabled }` 新增或移除单条内容黑名单（贴纸包／自定义表情包）并记录 `operation` 审计日志（`[MiniApp] adBlacklists.mutate`）；`GET /api/ad-blacklists/preview` 通过加密查询参数 `?e=`（必填 `kind`、`pack`，可选非负整数 `offset` 缺省 `0` 与 `metaOnly` `"0"\|"1"` 缺省 `"0"`）调用 `getStickerSet` 并按 `MINI_APP_AD_BLACKLIST_PREVIEW_PAGE_SIZE`（16）分页切片，`metaOnly=1` 仅返回元数据与 `hasImage`，`metaOnly=0` 以 4 路有界并发经 `downloadTelegramFileBytes` 与魔数嗅探内联返回 `data:image/...;base64,...`（不记 `operation` 审计日志） |
| `/api/gallery`<br>`/api/gallery/upload`<br>`/api/gallery/delete`<br>`/api/gallery/download-ticket`<br>`/api/gallery/file`<br>`/api/gallery/download` | `GET`<br>`POST`<br>`POST`<br>`POST`<br>`GET`/`HEAD`<br>`GET`/`HEAD` | 分页浏览专用图库（`GET /api/gallery` 加密 `?e=`）；`upload` 接收 `[12B IV \|\| 密文+16B 标签]` 会话加密原始二进制图片帧并返回加密 JSON 入库结果（前端先行拦截空文件与超 `RANDOM_IMAGE_MAX_BYTES` 文件，服务端校验 `sessionKey`、IV 防重放并执行与 `/h_image add` 相同的魔数嗅探、SHA-256 命名去重与尺寸预检）；`POST /api/gallery/delete` 经加密 JSON 请求体 `{ fileName }` 删除图片并同步吊销关联下载票据；`POST /api/gallery/download-ticket` 为原生 `WebApp.downloadFile` 签发 60 秒单次一次性 `?ticket=`；`GET\|HEAD /api/gallery/file` 经请求头鉴权与加密 `?e=` `{ fileName }` 由 `serveGalleryFileResponse` 输出非加密图片二进制流（7 天 `MINI_APP_GALLERY_FILE_CACHE_CONTROL` + `CDN-Cache-Control: no-store` + `Vary: MINI_APP_GALLERY_FILE_VARY_HEADER_VALUE` + `ETag` `304`）；`GET\|HEAD /api/gallery/download` 支持浏览器请求头 + 加密 `?e=` `{ fileName }` 或原生单次 `?ticket=` 双轨输出 `no-store` 附件原图 |

### 3. 名单、群目标与配置编辑的边界守卫
- **黑白名单添加守卫（按 ID 与原生选择器共用）**：
  - 白名单与黑名单严格互斥：已在黑名单中的身份加入白名单返回 `IDENTITY_IN_BLOCKLIST`，已在白名单中的身份加入黑名单返回 `IDENTITY_IN_WHITELIST`。
  - 超级管理员恒定豁免：尝试将 `SUPER_ADMIN_USER_ID` 加入白名单返回 `SUPER_ADMIN_EXEMPT`，尝试加入黑名单返回 `BLOCKLIST_SUPER_ADMIN_FORBIDDEN`。
  - 自指与受管群拦截：禁止将机器人自身（`TARGET_SELF_FORBIDDEN`）或任何已开启 `/init` 的受管群身份（`TARGET_CURRENT_CHAT_FORBIDDEN`）加入白名单或黑名单。
  - 重复添加确认与跨群扇出：重复加入白名单经 `confirmIdentityPolicyPersisted(..., retryUnacknowledged=true)` 确认落盘并返回 `{ ok: true, changed: false, duplicate: true }`（`WHITELIST_DUPLICATE`）；重复加入黑名单经 `confirmBlocklistPersisted(..., retryUnacknowledged=true)` 确认落盘并在全部受管管理员群重新派发跨群封禁（与 `/block enable` 同口径），返回 `{ ok: true, changed: false, duplicate: true, persisted, affectedChats, totalChats }`（`BLOCKLIST_DUPLICATE`）。
  - 原生选择器导入（`handleMiniAppSharedMessage`）当 `addedIds` 为空且存在非重复拒绝项时，优先透传首个具体边界状态码及被拒身份 ID，前端据此展示针对性警告提示。
- **群内问答对、追着删与追着翻目标守卫**：
  - **问答对（`qa`）**：问题与答案非空且受 `CHAT_QA_QUESTION_MAX_CHARS`、`CHAT_QA_ANSWER_MAX_CHARS` 与每群 `CHAT_QA_MAX_PER_CHAT` 限制；问题全文及答案在 `pre` 代码围栏之外禁止包含可触发的 `/command`。
  - **追着删目标（`deleteMessage`）**：要求机器人在本群持有删除消息权限（`canDeleteMessages`，缺失时返回 `DELETE_TARGET_MISSING_BOT_PERMISSION`）；`target` 经 `resolveTargetInput` 与前端 `isValidChatTargetNumericInput` 仅放行规范正安全整数用户 ID 或 `-100...` 频道负整数 ID（用户名及非法数字返回 `TARGET_INVALID`），拒绝超级管理员（`DELETE_TARGET_SUPER_ADMIN_FORBIDDEN`）、机器人自身（`TARGET_SELF_FORBIDDEN`）与当前群自身（`TARGET_CURRENT_CHAT_FORBIDDEN`）；目标为正整数用户且在线时实时核验在群状态（不在群返回 `TARGET_NOT_IN_CHAT`）；每群上限 `DELETE_MESSAGE_CHAT_TARGET_MAX`。
  - **追着翻目标（`translate`）**：要求 `g-auth.json` 就绪且本群已开启翻译功能（`TRANSLATE_FEATURE_DISABLED`）；`target` 同样仅放行规范正安全整数用户 ID 或 `-100...` 频道负整数 ID（非法格式返回 `TARGET_INVALID`）；目标语言限于 `ja`/`cn`/`en`/`uk`/`ru`；拒绝机器人自身与当前群自身，在线时核验用户在群状态；每群不同目标上限 `TRANSLATE_CHAT_USER_LIMIT`，对已有目标提交新语言时直接更新目标语言。
- **广告包黑名单与页内包预览守卫（`/api/ad-blacklists`、`/api/ad-blacklists/preview`）**：
  - `POST /api/ad-blacklists` 请求体精确限定 `{ kind, pack, enabled }`（`kind` 为 `"sticker"` 或 `"emoji"`，缺键/多余键或类型不符回 `400 INVALID_AD_BLACKLIST_PARAMS`）；`pack` 裁剪后必须满足 `STICKER_PACK_NAME_PATTERN`（`1–64` 位 `[A-Za-z0-9_]`，否则回 `400 INVALID_AD_BLACKLIST_PACK`）。
  - 添加贴纸包（`kind: "sticker"`, `enabled: true`）拒绝机器人自身 `config/dynamic/stickers.json` 已配置贴纸包（`409 AD_BLACKLIST_BOT_OWN_PACK`）；不设单类条数硬上限；SQLite 持久化未确认或不可用时返回 `503 AD_BLACKLIST_STORAGE_UNAVAILABLE`；成功或幂等返回 `200`（`AD_BLACKLIST_ADDED`、`AD_BLACKLIST_DUPLICATE`、`AD_BLACKLIST_REMOVED`、`AD_BLACKLIST_NOT_FOUND`）。
  - `GET /api/ad-blacklists/preview` 严格校验查询键集（必填 `kind`、`pack`，可选非负安全整数 `offset` 与 `metaOnly` `"0"|"1"`，非法键/重复键/越界回 `400 INVALID_AD_BLACKLIST_PARAMS`，非法包名回 `400 INVALID_AD_BLACKLIST_PACK`）；Telegram 返回 `400 STICKERSET_INVALID` 时归一为 `404 AD_BLACKLIST_PREVIEW_NOT_FOUND`，其余拉取异常返回 `503 AD_BLACKLIST_PREVIEW_UNAVAILABLE`；优先下载贴纸 128px 静态缩略图（静态贴纸无缩略图时回退下载原图，TGS/WEBM 无缩略图、超 `MINI_APP_AD_BLACKLIST_PREVIEW_ITEM_MAX_BYTES` 或非图片魔数单枚降级为 `null`）并透传 `request.signal` 取消在途下载。
- **部署配置在线编辑守卫（`/api/configs/*`）**：
  - **严格目录与文件白名单**：仅放行 `MINI_APP_DYNAMIC_CONFIG_FILES`（`ad_detect.json`、`agent.json`、`assets.json`、`cron.json`、`mood.json`、`stickers.json`）与 `MINI_APP_STATIC_CONFIG_FILES`（`bot.json`、`g-auth.json`），请求体严格限定 `{ scope, fileName, content }` 三字段，其余作用域、文件名或多余字段一律返回 `400 INVALID_CONFIG_TARGET`。
  - **语法、Schema 与跨文件校验**：在会话 256-bit 临时密钥加密交互下经 `runSerialChain` 串行校验并落盘，依次拦截超长文本（`> MINI_APP_MAX_CONFIG_CONTENT_BYTES`）、非法 JSON 语法（`400 INVALID_JSON_SYNTAX`）、各领域严格解析器失败（其中 `g-auth.json` 与启动阶段共用 `parseGoogleServiceAccountKey` 校验）、`database/storage.sqlite` 已存在时修改 `bot.json` `time_zone`、`agent.json` ↔ `cron.json` 跨文件能力缺失以及符号链接/非普通文件目标（`400 CONFIG_VALIDATION_FAILED`）；通过后经 `atomicWriteText` 原子写入（新建可选文件默认 `0o600`，既有文件保留原权限位），静态配置重启命令固定为 `systemctl restart --no-block copy-ninjia`（失败或超时返回 `500 SERVICE_RESTART_FAILED`）。

---

<div align="center">

[← 上一页：08 图库与定时任务](08-images-and-cron.md) · [📚 开发者文档首页](content-table.md) · [⬆️ 回到顶部](#09-命令与行为参考) · [下一页：10 Mini App 设置与推荐配置 →](10-mini-app.md)

</div>
