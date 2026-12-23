[中文](zh.md) / [English](en.md) / [日本語](ja.md)

# Deployment Configuration Reference

This directory contains configuration structure examples that are safe to commit to Git. The bot reads the Git-ignored `config/` directory at the project root. Replace every example token, API key, user ID, model name, and endpoint with values verified for your actual deployment environment; **placeholders cannot be used in production**.

On a fresh deployment, copy only JSON files that do not already exist; `g-auth.json` only demonstrates the credentials structure, and `cron.json` only illustrates how scheduled tasks are written—neither should be copied blindly:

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
> Never use a copy command that overwrites existing files, and never treat `config_example/` as a deployment backup. Files under `config/` contain credentials and should be readable only by the service account by default; grant write and atomic-rename access on `config/dynamic/` and/or `config/static/` to the service account only when Mini App online config editing is enabled (newly created optional files default to `0600`).

`config/` enforces a strict three-level directory whitelist (`config/` itself permits only `static/` and `dynamic/`):
- `config/static/`: permits only `bot.json`, `g-auth.json`; changes **require a service restart**.
- `config/dynamic/`: permits only `assets.json`, `ad_detect.json`, `agent.json`, `mood.json`, `stickers.json`, `cron.json`; changes are automatically hot-reloaded at runtime.
- `config/dynamic/` must be an existing directory (it may be empty). Any non-directory occupying a config directory path, or any undeclared entry at any of the three levels (including misplaced or legacy files such as `telegram.json` or `ad_samples.json`, hidden/swap/backup files, extra subdirectories, and dangling symlinks), refuses startup.
- During hot reload, any undeclared entry in `config/dynamic/` rejects the entire reload round and retains active snapshots.
- Allowlist, blocklist, ad sticker/custom-emoji pack blacklists, and per-group state live in `database/storage.sqlite` under the runtime data root and are not deployment configuration files.

Every JSON file is parsed under a strict schema: unknown keys, typos, type mismatches, invalid enums, or out-of-range values abort startup immediately or are rejected during hot reload—**the bot never repairs or silently ignores invalid configurations**.

---

## Configuration Files Overview

<table width="100%">
<thead>
  <tr>
    <th width="22%" align="left">Configuration File</th>
    <th width="18%" align="left">Lifecycle</th>
    <th width="34%" align="left">Core Contents</th>
    <th width="26%" align="left">Behavior When Missing</th>
  </tr>
</thead>
<tbody>
  <tr>
    <td><code>static/bot.json</code></td>
    <td><nobr>Static (Restart required)</nobr></td>
    <td>Telegram Bot Token, sole super administrator, log level, default atmosphere, time zone, and optional Mini App console</td>
    <td><b>Startup refused (Fatal error)</b></td>
  </tr>
  <tr>
    <td><code>dynamic/agent.json</code></td>
    <td><nobr>Dynamic (Hot reloaded)</nobr></td>
    <td>Protocol, credentials, endpoints, and models for each AI capability</td>
    <td>Missing <code>AGENT_AI_CHAT_REQUIRED_CAPABILITIES</code> disables AI chat; missing optional capability disables tool</td>
  </tr>
  <tr>
    <td><code>dynamic/stickers.json</code></td>
    <td><nobr>Dynamic (Hot reloaded)</nobr></td>
    <td>Telegram sticker pack short names available for AI chat</td>
    <td>AI chat halts (startup succeeds)</td>
  </tr>
  <tr>
    <td><code>dynamic/mood.json</code></td>
    <td><nobr>Dynamic (Hot reloaded)</nobr></td>
    <td>AI moods list, base extraction weights, and environmental multipliers</td>
    <td>AI chat halts (startup succeeds)</td>
  </tr>
  <tr>
    <td><code>dynamic/ad_detect.json</code></td>
    <td><nobr>Dynamic (Hot reloaded)</nobr></td>
    <td>Ad punishment and positive reference samples for ad detection</td>
    <td>Ad detection halts (startup succeeds)</td>
  </tr>
  <tr>
    <td><code>dynamic/cron.json</code></td>
    <td><nobr>Dynamic (Hot reloaded)</nobr></td>
    <td>Scheduled send tasks (text, images, files, voice, news digest)</td>
    <td>No scheduled tasks scheduled</td>
  </tr>
  <tr>
    <td><code>dynamic/assets.json</code></td>
    <td><nobr>Dynamic (Hot reloaded)</nobr></td>
    <td><code>/h_image</code> library path, default avatar, inline thumbnails</td>
    <td>Uses built-in defaults (<code>DEFAULT_ASSET_CONFIG</code>)</td>
  </tr>
  <tr>
    <td><code>static/g-auth.json</code></td>
    <td><nobr>Static (Restart required)</nobr></td>
    <td>Google Cloud service account key for translation (RSA PEM)</td>
    <td>Translation halts (startup succeeds)</td>
  </tr>
</tbody>
</table>

> [!NOTE]
> AI persona defaults to the built-in teasing persona. An optional, untracked `prompt/persona.md` placed in the project root overrides it, and an optional `prompt/voice_tool.md` replaces the whole AI `send_voice` tool instruction; both take effect after a restart. See the examples [`prompt_example/persona.md`](../../prompt_example/persona.md) and [`prompt_example/voice_tool.md`](../../prompt_example/voice_tool.md). Explicit `atmosphere` takes priority for notices and menus; when omitted, a custom persona uses plain copy and the built-in persona uses teasing copy.

---

## Editing While Running (Hot Reload)

The bot watches `config/dynamic/` continuously. Strict schema validation and hot reload are triggered once the `CONFIG_RELOAD_DEBOUNCE_MS` debounce window has elapsed after the last file event in the directory:

1. **Hot Replacement**: Valid changes update the in-memory snapshot and are immediately dispatched to relevant Workers.
2. **Rejection & Fail-Safe**: Invalid configurations are rejected as a whole. Detailed error locations (file path, field path, expected shape) are logged, and the bot continues running using the previous valid snapshot.
3. **Availability Linkage**:
   - Adding or removing `ad_detect.json` or `ad_detect` in `agent.json` directly enables or disables ad detection.
   - Adding or removing the chat core capabilities (`AGENT_AI_CHAT_REQUIRED_CAPABILITIES`: `text`, `summary`, `media`) or `mood.json` / `stickers.json` automatically enables or disables AI chat.
   - Adding or removing optional tools (`image`, `tts`, `web_search`) takes effect on the fly.
4. **Cross-File Dependency Validation**:
   - `send_voice` in `cron.json` strictly requires `agent.tts`: task tables with voice actions are rejected if `tts` is absent; while the task table still contains `send_voice`, an `agent.json` change that removes `agent.tts` is rejected as a whole.
   - `send_web_digest` requires the core dialogue capabilities, following the same rejection rules. At startup the same check validates `agent.json` before `cron.json`, and a missing dependency refuses startup.
5. **Stickers & Media**:
   - Newly added packs in `stickers.json` immediately begin building their description catalogs asynchronously; packs removed from the allowlist are no longer used, and their set cache and generated catalogs are cleaned up.
   - If `onlyPath.random_h_image_dir` in `assets.json` is changed to an invalid directory, the whole modification is rejected.
6. **Incremental Task Reconciliation**: `cron.json` diffs by task name: unchanged tasks keep their schedules, modified or deleted tasks stop being scheduled, an in-flight round stops before its next action, retry, or chat, and new tasks start scheduling.

---

## `bot.json`

Static configuration file located at `config/static/bot.json`. Requires a process restart to take effect.

### Configuration Example

```json
{
  "bot_token": "replace-with-telegram-bot-token",
  "super_admin_user_id": 123456789,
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

### Key Reference

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `bot_token` | `string` | **Required** | Non-empty string, not equal to `TELEGRAM_BOT_TOKEN_PLACEHOLDER` | Telegram Bot API token issued by BotFather. Core secret credential |
| `super_admin_user_id` | `number` | **Required** | Positive safe integer (`> 0`) | Telegram numeric user ID of the sole super administrator (not @username). Inherent holder of all permissions |
| `atmosphere` | `string` | Optional | `"mesugaki"` or `"normal"`; trimmed and strictly validated; omission selects by custom-persona presence | Global notification tone; explicit configuration takes priority (`mesugaki` teasing, `normal` plain). When omitted, use plain if `prompt/persona.md` exists, otherwise teasing; does not change the AI persona |
| `time_zone` | `string` | Optional | IANA name, default `DEFAULT_BOT_TIME_ZONE`; trimmed and strictly validated | Default calendar zone for fortune, logs, ad activity, AI clocks, daily maintenance, and cron tasks without an explicit zone; the Tokyo weather tool is registered only for `TOKYO_TIME_ZONE`, including the omitted default; invalid values refuse startup. The data root is bound to this zone when it is created, and a later change refuses startup; see [07 Operations](../../docs/en/07-operations.md#calendar-time-zone) |
| `log_level` | `string` | Optional | One of `LOG_LEVELS` (`"info"`, `"operation"`, `"warn"`, `"error"`), defaulting to `DEFAULT_LOG_LEVEL` (`"operation"`) when omitted; trimmed and strictly validated when present, refusing startup on invalid values | Minimum severity threshold for both console output and `logs/<YYYY-MM-DD>.json` disk persistence (`info` < `operation` < `warn` < `error`): `info` includes lower-priority runtime diagnostics plus all higher levels; `operation` records Telegram `/` commands, `/wed` callbacks, `/qa set` form submissions, Mini App login/logout and state mutations (plus `warn`/`error`); `warn` includes warnings and errors; `error` records errors only. `info`/`operation`/`warn` logs batch-buffer on the main thread (up to 32 entries or 30 seconds), while `error` logs flush immediately |
| `mini_app` | `object` | Optional | Strict object allowing only `url`, `port`, `host`, and `password` (`url`, `port`, and `password` required; `host` optional, defaulting to `MINI_APP_DEFAULT_HOST`) with no unknown or legacy signing-key fields; when omitted, no local HTTP server or routes are started and private `MenuButtonWebApp` is not registered; when copying from `config_example/` manually without using the Mini App, remove this section or replace `password` with a real password (the placeholder password refuses startup) | SuperAdmin-only Telegram Mini App management console (Dashboard) configuration; see [10 Mini App Setup and Recommended Configuration](../../docs/en/10-mini-app.md) for full setup and Cloudflare Tunnel configuration |
| `mini_app.url` | `string` | **Required** when `mini_app` is present | Valid absolute `https://` URL (`MINI_APP_URL_POLICY` rejects userinfo, query strings `?`, and fragments `#`); supports subpath prefixes (e.g. `https://example.com/sub`) and reverse proxies that either preserve or strip the path prefix | Public HTTPS URL loaded by the Telegram WebApp client |
| `mini_app.port` | `number` | **Required** when `mini_app` is present | Safe integer in `MINI_APP_PORT_MIN`–`MINI_APP_PORT_MAX` (`1`–`65535`), set to `3000` in the example configuration | Local `Bun.serve` HTTP listening port |
| `mini_app.host` | `string` | Optional | Non-empty string, default `MINI_APP_DEFAULT_HOST` (`"127.0.0.1"`) | Local `Bun.serve` HTTP listening address |
| `mini_app.password` | `string` | **Required** when `mini_app` is present | Non-empty string containing at least 6 digits (`0-9`) and not equal to `MINI_APP_PASSWORD_PLACEHOLDER`; missing or invalid values refuse startup | First-screen access password for the Mini App (45-minute `initData` and sliding session TTL renewing after a randomized 5s–5min per-epoch cooldown up to `MINI_APP_SESSION_MAX_LIFETIME_MS` = 2 hours, max `MINI_APP_SESSION_MAX` = 5 unexpired active sessions and 256-bit temporary keys; 3 consecutive failures lock out the SuperAdmin ID for 30 minutes; binding Google Authenticator TOTP in the console switches login to 6-digit TOTP verification until unbound) |

---

## `agent.json`

Dynamic configuration file located at `config/dynamic/agent.json`. The root contains a single `agent` object partitioned by capability rather than by vendor.

### Capabilities & Requirements

| Capability | Role | Function | Dependency Requirement |
| --- | --- | --- | --- |
| `text` | **Core Essential** | Group chat replies generation, tool call dispatch | Must coexist with `summary` and `media` |
| `summary` | **Core Essential** | Compressing long-term memory, generating sticker pack summaries | Must exist |
| `media` | **Core Essential** | Image understanding, sticker description, speech-to-text | Must exist (multimodal model) |
| `ad_detect` | Optional | Multimodal and text advertisement classification (inspects text, photos, stickers, and custom emojis; `provider: "google"` and `provider: "openai"` support optional `use_decision` for their Decisions APIs); flood-control muting uses separate message-count rules | Halts ad detection when missing; flood control is unaffected |
| `image` | Optional | AI image generation tool registration (e.g., Grok Imagine, Imagen) | Omits image tool when missing |
| `tts` | Optional | AI voice replies, `/send` voice forwarding, cron voice messages | Omits voice tool when missing; required if `cron` uses `send_voice` |
| `web_search` | Optional | Dedicated web search tool (executed by specialized model) | Falls back to `text` model's built-in search when missing |

### Complete Configuration Example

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

### General Key Reference

Applies to all capabilities (`text`, `summary`, `media`, `ad_detect`, `image`, `tts`, `web_search`):

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `provider` | `string` | **Required** | `AGENT_PROVIDERS`: `"google"`, `"openai"`, or `"anthropic"` | Underlying protocol and SDK (**Note**: `image` and `tts` only support `"google"` or `"openai"`). Compatible services (DeepSeek, xAI) use `"openai"` |
| `api_key` | `string` | **Required** | Non-empty string, not in `AGENT_API_KEY_PLACEHOLDERS` | Dedicated API key for this capability |
| `base_url` | `string` | Optional | Absolute HTTPS URL (`http` only allowed for loopback hosts in `LOOPBACK_HOSTS`) | Custom endpoint URL. Must not contain userinfo credentials or `#` fragments |
| `model` | `string` | **Required** (forbidden for xAI TTS) | Non-empty string | Actual model name accepted by the endpoint |
| `fallback_model` | `string` | Optional | Non-empty string different from `model` (**Only allowed when `provider` is `"anthropic"`**) | When `model` refuses (`stop_reason: "refusal"`), the same request is resent with this model and the same `api_key` and `base_url`. The fallback credit is redeemed best-effort; a fallback model outside `model`'s `allowed_fallback_models` is billed at the normal rate. If the fallback model also refuses, or none is configured, the request fails without retrying |

### Image Generation Keys (`agent.image`)

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `image_protocol` | `string` | **OpenAI Required** | `"openai"`, `"openai-standard"`, or `"xai"` | Request payload protocol format. **Strictly forbidden** when `provider: "google"` |
| `max_reference_images` | `number` | Optional | Integer `1` to `IMAGE_GENERATION_MAX_REFERENCE_IMAGES`, default `IMAGE_GENERATION_DEFAULT_REFERENCE_IMAGES` | Maximum reference images passed to the model per generation. The triggering message's image (or the image it replies to) comes first; when that image belongs to an album, the album's other images follow in album order. Set it to the number of input images the chosen model actually accepts |

### Speech Synthesis Keys (`agent.tts`)

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `speech_protocol` | `string` | **OpenAI Required** | `"openai"` (audio/speech) or `"xai"` (POST /tts) | Voice wire protocol format. **Strictly forbidden** when `provider: "google"` |
| `voice` | `string` | **Required** | Non-empty string | Voice timbre identifier. Google built-in name (e.g. `en-us-nika`) or Voice Design ID; OpenAI/xAI voice name (e.g. `coral`, `ara`) |
| `style` | `string` | Optional | Non-empty string, **forbidden for xAI protocol** | Base reading style prompt. Defaults to `TTS_DEFAULT_STYLE` |
| `language` | `string` | Optional | Non-empty string (BCP-47 code or `XAI_SPEECH_DEFAULT_LANGUAGE`), **only allowed for xAI** | Synthesis language sent with the synthesis request, default `XAI_SPEECH_DEFAULT_LANGUAGE` |
| `bot_language` | `string` | Optional | One of `TTS_BOT_LANGUAGES` (`"en"`, `"zh"`, or `"ja"`); trimmed and strictly validated; default `TTS_DEFAULT_BOT_LANGUAGE` | Language of AI voice lines: switches the model-facing voice tool instruction and de-duplication rules, and appends that language's speaking-language requirement to the base style in AI reply synthesis requests (not sent under the xAI protocol; `/send` and cron do not get it). Neither `style` nor `prompt/voice_tool.md` follows it; switch them to the same language when changing it |
| `daily_limit` | `number` | Optional | Positive safe integer, default `TTS_DEFAULT_DAILY_LIMIT` | Total voice synthesis budget per counting window; the window starts at the first request within it and lasts `TTS_USAGE_WINDOW_MS` |
| `daily_reserve_quota` | `number` | Optional | Integer, range `0` to `daily_limit - 1`, default `TTS_DEFAULT_DAILY_RESERVE_QUOTA` | Dedicated quota reserved for `/send` and cron tasks. AI chat independently consumes the remaining `daily_limit - daily_reserve_quota`, and the two sides are counted separately |

### Web Search Keys (`agent.web_search`)

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `max_calls_per_use` | `number` | Optional | Positive safe integer (`≥ 1`), default `WEB_SEARCH_DEFAULT_MAX_CALLS_PER_USE` | Maximum local `web_search` function invocations per reply; does not limit provider searches within one invocation or cron digests |

### Ad Detection Keys (`agent.ad_detect`)

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `use_decision` | `boolean` | Optional | `true` or `false`, default `false` (**only allowed when `provider` is `"google"` or `"openai"`**; forbidden on `"anthropic"` and all other capabilities) | When `true`, calls the provider's Decisions API in a single multi-question request (using `AD_DETECT_DECISION_AD_THRESHOLD` for the ad verdict and `AD_DETECT_DECISION_PACK_THRESHOLD` for pack attribution): `google` calls `@google/genai` `client.decisions.create` (e.g., `gemini-decision-1`) where `base_url` accepts the gateway root, a `/<apiVersion>` prefix, or the full `/<apiVersion>/decisions` URL (defaulting to `GEMINI_API_BASE_URL` and `GEMINI_API_VERSION`); `openai` calls `openai` SDK `client.decisions.create` (e.g., `gpt-6-luna`) where `base_url` accepts a base/version prefix (e.g., `https://api.openai.com/v1`) or a full `/decisions` URL (defaulting to `OPENAI_API_BASE_URL`) and places static rules/samples in the leading `developer` message with explicit prompt caching |

---

## `assets.json`

Dynamic configuration file located at `config/dynamic/assets.json`. Optional file; omitted groups and fields use built-in defaults (`DEFAULT_ASSET_CONFIG`).

### Configuration Example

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

### Key Reference

| Group | Key | Type | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `onlyPath` | `random_h_image_dir` | `string` | Absolute path or explicit relative path (`./`, `../`), default `RANDOM_H_IMAGE_DIR` | Image directory for `/h_image` commands and cron random draws, resolved against runtime data root (`RUNTIME_DATA_ROOT`) |
| `pathOrUrl` | `bot_default_avatar` | `string` | Local image or MP4 file path, or absolute HTTP/HTTPS URL, default `BOT_DEFAULT_AVATAR_URL` | Media used to reset the avatar in `/icon reset` and `/copy stop`: JPEG/PNG (`≤ BOT_PROFILE_PHOTO_MAX_BYTES`) becomes a static avatar, MP4 (`≤ BOT_PROFILE_ANIMATION_MAX_BYTES`, square video up to `BOT_PROFILE_ANIMATION_MAX_SIDE` per side) an animated one. Local files are validated at load time, URLs when restoring with a `DEFAULT_AVATAR_FETCH_TIMEOUT_MS` download timeout |
| `onlyUrl` | `fortune_thumbnail_url` | `string` | Absolute HTTPS URL, default `FORTUNE_THUMBNAIL_URL` | Thumbnail URL displayed on "Fortune" inline result card |
| `onlyUrl` | `probability_thumbnail_url` | `string` | Absolute HTTPS URL, default `PROBABILITY_THUMBNAIL_URL` | Thumbnail URL displayed on "Probability" inline result card |
| `onlyUrl` | `gag_thumbnail_url` | `string` | Absolute HTTPS URL, default `GAG_THUMBNAIL_URL` | Thumbnail URL displayed on "Gag" inline speech result card |

---

## `stickers.json`

Dynamic configuration file located at `config/dynamic/stickers.json`. Specifies Telegram sticker packs accessible to AI chat.

### Configuration Example

```json
{
  "packs": [
    "MikuCat4",
    "kawaiikipfel_by_moe_sticker_bot",
    "mmjojuniori_by_favorite_stickers_bot"
  ]
}
```

### Key Reference

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `packs` | `string[]` | **Required** | Array with `0` to `MAX_CONFIGURED_STICKER_PACKS` entries; each entry, trimmed, must match `STICKER_PACK_NAME_PATTERN` and be unique | List of Telegram sticker pack short names (the name segment in `t.me/addstickers/<name>`, **not the full URL**). An empty array `[]` disables sticker usage in AI chat |

---

## `mood.json`

Dynamic configuration file located at `config/dynamic/mood.json`. Defines AI mood state transitions, base extraction weights, and environmental multipliers.

### Configuration Example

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

### Key Reference

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `moods` | `object[]` | **Required** | Non-empty array of objects | Mood definitions list |
| `moods[].name` | `string` | **Required** | Non-empty string, unique across list | Mood identifier name (e.g. `"开心"`, `"色气"`, `"困"`) |
| `moods[].weight` | `number` | **Required** | Positive integer, **sum of all items must equal `MOOD_WEIGHT_TOTAL`** | Base selection weight |
| `moods[].instruction` | `string` | **Required** | Non-empty string | Persona behavioral prompt injected into AI context |
| `moods[].weatherMultipliers` | `object` | Optional | Keys restricted to `WEATHER_BUCKETS` (`clear`, `cloudy`, `rain`, `snow`, `storm`, `fog`); values `0 < x ≤ MOOD_MULTIPLIER_MAX` | Weather adjustment multipliers (omitted buckets use `1`) |
| `moods[].timeMultipliers` | `object` | Optional | Keys restricted to `TIME_BUCKETS` (`lateNight`, `morning`, `daytime`, `evening`, `night`); values `0 < x ≤ MOOD_MULTIPLIER_MAX` | Default configured time-of-day multipliers (omitted buckets use `1`) |

---

## `ad_detect.json`

Dynamic configuration file located at `config/dynamic/ad_detect.json`. The root is a JSON object that must contain exactly the `punishment` object and the `samples` array:
- **Contents**: Defines the punishment applied after a positive verdict and positive advertisement text examples. Ad sticker and custom emoji pack blacklists are persisted in `database/storage.sqlite` (`ad_pack_blacklists` table, with no per-kind entry cap and a shared 768-entry main-thread LRU read cache), managed via `/ad_detect sticker|emoji` commands or the Mini App, and automatically persisted to SQLite when AI classification attributes a direct ad verdict to a sticker or custom emoji pack (excluding packs configured in `stickers.json`); `ad_detect.json` is never modified at runtime.
- **Detection order**: Runs in the order "sticker pack blacklist fast-path -> custom emoji pack blacklist -> AI multimodal and text classification"; matching either blacklist skips AI classification. The AI stage inspects sender-authored text, photos, image documents (`AD_DETECT_IMAGE_DOCUMENT_MIME_TYPES`), static/animated/video stickers, and custom emojis (up to `AD_DETECT_MAX_IMAGES_PER_BUNDLE` images per bundle within the cumulative `MEDIA_MAX_DOWNLOAD_BYTES` budget; generative models that explicitly reject vision fall back to text-only classification).
- **Disposal**: Whichever path flags the sender, the offending messages are deleted first, then `punishment` is applied and a notice that self-deletes after `COMMAND_MESSAGE_AUTO_DELETE_MS` is posted in the triggering chat.

### Configuration Example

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

### Punishment Settings

`mute` and `kick` in `punishment` are mutually exclusive: write exactly one of them. Writing both or neither is rejected.

| Setting | Ordinary users | Channel identities (`sender_chat`) |
| --- | --- | --- |
| `mute` | Muted in the triggering chat: permanently when `permanent` is `true`, otherwise for `duration`, after which Telegram lifts the mute | Messages deleted only |
| `kick`, `block: false` | Kicked from the triggering chat without a ban; may rejoin | Messages deleted only |
| `kick`, `block_scope: "chat"` | Banned in the triggering chat only, with their messages revoked; not added to the permanent blocklist | Messages deleted only |
| `kick`, `block_scope: "global"` | Added to the permanent blocklist (the same list as `/block`) and banned in every managed chat | Same |

- Mutes, kicks without a ban, and in-chat bans only affect the triggering chat and are not written to the persistent outbox: requests still pending when the shutdown drain times out or the process restarts are abandoned; when a request fails, the notice asks admins to check the bot's permissions.
- In-chat bans are not on the bot's permanent blocklist, so `/block <target> disable` cannot lift them; lift them from Telegram's group management screen. Lift permanent mutes with `/unmute`.
- Before a kick without a ban, the bot confirms the target is still in the chat; no removal is sent while the chat kind or the membership is unknown.
- Punishment settings follow hot reload and are read on every disposal; if the file is deleted, hits still being processed only have their messages deleted.

### Key Reference

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `punishment` | `object` | **Required** | Only the `mute` and `kick` keys, exactly one of them present | Punishment applied after a positive verdict (including blacklist matches); see the table above |
| `punishment.mute` | `object` | Exactly one of `mute` and `kick` | Only the `permanent` and `duration` keys | Mute settings |
| `punishment.mute.permanent` | `boolean` | **Required** | — | `true` mutes permanently |
| `punishment.mute.duration` | `string` | Required when `permanent` is `false`; must be absent when `true` | `<number>m/h/d` (for example `"30m"`, `"12h"`, `"7d"`), trimmed, within `MUTE_MIN_DURATION_MS` to `MUTE_MAX_DURATION_MS`; out-of-range values are rejected | Mute duration |
| `punishment.kick` | `object` | Exactly one of `mute` and `kick` | Only the `block` and `block_scope` keys | Kick settings |
| `punishment.kick.block` | `boolean` | **Required** | — | `false` kicks without a ban; `true` bans according to `block_scope` |
| `punishment.kick.block_scope` | `string` | Required when `block` is `true`; must be absent when `false` | `"chat"` or `"global"` after trimming (`AD_BLOCK_SCOPES`) | `"chat"` bans in the triggering chat only; `"global"` adds the sender to the permanent blocklist and bans in every managed chat |
| `samples` | `string[]` | **Required** | Array with `0` to `MAX_CONFIGURED_AD_SAMPLES` unique entries | Positive ad message examples. Each entry, after runs of whitespace are collapsed into a single space and leading/trailing whitespace is trimmed, must be non-empty and `≤ AD_SAMPLE_MAX_CHARS` characters; uniqueness is judged on that normalized form |

---

## `g-auth.json`

Static configuration file located at `config/static/g-auth.json`. Used for Google Cloud Translation service account authentication. Requires a service restart to take effect.

### Service Account File

Place the service account JSON downloaded from Google Cloud at `config/static/g-auth.json`. Keep credentials out of version control.

### Key Reference

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `client_email` | `string` | **Required** | Non-empty string | GCP service account email |
| `private_key` | `string` | **Required** | Valid RSA PEM private key (RS256) | Service account private key string (with headers) |
| `type` | `string` | Optional | Fixed to `"service_account"` | Service account credential type |
| `project_id` | `string` | Optional | Non-empty string | GCP project ID |
| `private_key_id` | `string` | Optional | Non-empty string | Private key identifier |
| `quota_project_id`, `universe_domain` | `string` | Optional | Non-empty string | Quota project and universe domain |
| Other fields | any | Optional | Startup and Mini App `/api/configs/save` share `parseGoogleServiceAccountKey`: optional `private_key_id`, `project_id`, `quota_project_id`, and `universe_domain` must be non-empty strings after trimming when present, and all other fields are preserved unchanged without extra validation | `client_id`, `auth_uri`, `token_uri` consumed by Google Cloud SDK |

---

## `cron.json`

Dynamic configuration file located at `config/dynamic/cron.json`. Root is an array of scheduled task objects.

### Configuration Example

```json
[
  {
    "name": "weekday-morning-greeting",
    "chat_id": [-1001234567890],
    "cron": "0 9 * * 1-5",
    "time_zone": "Asia/Tokyo",
    "actions": [
      { "type": "send_message", "payload": { "content": "Good morning! Let's do our best today~" } }
    ]
  },
  {
    "name": "evening-digest",
    "chat_id": [-1001234567890, -1009876543210],
    "cron": "30 18 * * *",
    "actions": [
      { "type": "send_message", "payload": { "content": "Here is today's summary:" } },
      { "type": "send_image", "payload": { "content": "Daily visual", "url": ["https://example.com/daily/cover.png"] } },
      { "type": "send_file", "payload": { "content": "Daily report", "url": "https://example.com/daily/report.pdf" } }
    ]
  },
  {
    "name": "random-gallery-image",
    "chat_id": ["all"],
    "cron": "@daily",
    "rand_cron": "6h-12h",
    "actions": [
      { "type": "send_image", "payload": { "rand_image": true, "content": "Daily random gallery image", "is_blurred": true } }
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
      { "type": "send_web_digest", "payload": { "topic": "Tech industry news", "language": "en", "max_items": 5 } }
    ]
  }
]
```

### Task-Level Key Reference

The root array holds at most `CRON_MAX_TASKS` tasks, and task names must be unique within the file; a missing file means no tasks.

| Key | Type | Required | Constraints & Values | Description |
| --- | --- | --- | --- | --- |
| `name` | `string` | **Required** | Non-empty, `≤ CRON_TASK_NAME_MAX_CHARS` characters, unique across file | Unique task name. Renaming a task is equivalent to deleting the old task and registering a new one |
| `chat_id` | `array` | **Required** | See "Chat Target Delivery Modes" below | Target destination chat IDs |
| `cron` | `string` | **Required** | Standard 5-field cron expression, or one of the `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight`, `@hourly` macros; must still have a future trigger time | Schedule trigger expression |
| `time_zone` | `string` | Optional | IANA name; inherits `bot.json.time_zone` when omitted | Time zone used to evaluate trigger times (e.g. `"America/New_York"`) |
| `rand_cron` | `string` | Optional | Format `"<min>-<max>"` or `"<max>"` in `m`/`h`/`d` within `[CRON_RANDOM_INTERVAL_MIN_MS, CRON_RANDOM_INTERVAL_MAX_MS]` | Random floating interval: the first run fires on `cron`; after each run, the next trigger time is drawn uniformly at random within the interval (rounded up to a whole minute) |
| `just_once` | `boolean` | Optional | `true` or `false`, default `false` (**cannot be used with `rand_cron`**) | Whether to run only once. **Note: execution flag is memory-only and resets on restart** |
| `actions` | `object[]` | **Required** | Array of `1` to `CRON_MAX_ACTIONS_PER_TASK` action objects | Sequence of actions executed in declaration order, with `CRON_ACTION_GAP_MS` between adjacent actions |

#### Chat Target Delivery Modes (`chat_id`)

- **Explicit list** (e.g. `[-1001234567890, -1009876543210]`): Sent to the listed chats one by one in written order; at most `CRON_MAX_CHAT_IDS_PER_TASK` non-zero, unique chat IDs; send permissions are not checked.
- **All managed chats** (`["all"]`, `CRON_ALL_CHATS`): Sent to all chats enabled with `/init enable`, one by one in ascending chat ID order. At the start of each round the bot's current sending permissions are checked per chat for the action types the task actually uses (text, image, file, voice); a chat is skipped as a whole when a permission is missing or the lookup fails.
- **Exclusion list** (e.g. `["except", -1001234567890]`, `CRON_EXCEPT_CHATS`): Subtracts specified chat IDs from the `all` candidate list; excluded IDs share the same `CRON_MAX_CHAT_IDS_PER_TASK` limit as the explicit list.

### Action Types & Payload Reference (`actions`)

| Action Type (`type`) | Action Purpose | Payload Structure & Keys |
| --- | --- | --- |
| `send_message` | Send plain text | • `content` (`string`, Required): Message body, up to `TELEGRAM_MESSAGE_MAX_CHARS` characters |
| `send_image` | Send image(s), album, or random draw | • `content` (`string`, Optional): Caption text, up to `TELEGRAM_CAPTION_MAX_CHARS` characters<br>• `is_blurred` (`boolean`, Optional): Add spoiler blur to image(s), default `false`<br>• **Fixed image mode**: `url` (array of `1`–`CRON_MAX_IMAGES` URLs) or `path` (array of `1`–`CRON_MAX_IMAGES` local file paths), single items must still be an array<br>• **Random draw mode**: `rand_image: true`, forbids `url` and multi-file array; `path` optionally specifies custom directory, defaults to `assets.json`'s `random_h_image_dir` |
| `send_file` | Send document / file | • `content` (`string`, Optional): Caption text, up to `TELEGRAM_CAPTION_MAX_CHARS` characters<br>• `url` (`string`, Mutually exclusive Required): Direct http(s) link to the remote file, fetched by Telegram<br>• `path` (`string`, Mutually exclusive Required): Local file path; must be a regular file no larger than `TELEGRAM_DOCUMENT_UPLOAD_MAX_BYTES` |
| `send_voice` | Send synthesized voice message | • `content` (`string`, Required): Lines to speak, up to `VOICE_OPERATOR_TEXT_MAX_CHARS` characters<br>• `tone` (`string`, Optional): Timbre tone modifier, up to `VOICE_TONE_MAX_CHARS` characters (appended to base style)<br>*Note: Strictly requires `agent.tts`; synthesized once per turn and reused across chats* |
| `send_web_digest` | Research and summarize a topic | • `topic` (`string`, Required): Short research description, up to `WEB_DIGEST_TOPIC_MAX_CHARS` characters<br>• `language` (`string`, Optional): Digest language in `WEB_DIGEST_LANGUAGES` (default `WEB_DIGEST_DEFAULT_LANGUAGE`)<br>• `max_items` (`number`, Optional): Maximum items (`WEB_DIGEST_MIN_ITEMS`–`WEB_DIGEST_MAX_ITEMS`, default `WEB_DIGEST_DEFAULT_MAX_ITEMS`)<br>• `instructions` (`string`, Optional): Task rules shared by research and composition, up to `WEB_DIGEST_INSTRUCTIONS_MAX_CHARS` characters; put formatting rules here, including separate lines per platform using JSON `\n` in item bodies<br>*Note: Requires core dialogue capabilities; prefers `agent.web_search`, otherwise uses built-in `agent.text` search; a model response without search is sent with `WEB_DIGEST_UNSEARCHED_WARNING`* |

---

## Dedicated Gallery and Path Baselines

| Path Key | Relative Path Resolution Baseline | Value Specification |
| --- | --- | --- |
| `assets.json` `onlyPath.random_h_image_dir` | Runtime Data Root (`RUNTIME_DATA_ROOT`) | Absolute path or relative path starting with `./` or `../` |
| `assets.json` `pathOrUrl.bot_default_avatar` | Runtime Data Root (`RUNTIME_DATA_ROOT`) | Absolute path or relative path starting with `./` or `../` |
| cron fixed image `payload.path` | Runtime Data Root (`RUNTIME_DATA_ROOT`) | Array of `1`–`CRON_MAX_IMAGES` file paths (absolute or relative) |
| cron random draw `payload.path` | Runtime Data Root (`RUNTIME_DATA_ROOT`) | Directory path string (absolute or relative); omitted defaults to dedicated library |
| cron file send `payload.path` | Runtime Data Root (`RUNTIME_DATA_ROOT`) | Single file path string (absolute or relative) |

- **Dedicated Library Directory**: `random_h_image_dir` configured in `assets.json` (defaults to `RANDOM_H_IMAGE_DIR`).
- **File Naming Conventions**:
  - Images in the dedicated library must be named with the lowercase hexadecimal SHA-256 hash of their content (`RANDOM_IMAGE_CONTENT_NAME_PATTERN`), with extensions restricted to `RANDOM_IMAGE_EXTENSIONS`.
  - Files uploaded via `/h_image add` are automatically named and hashed upon storage. Directory entries are strictly verified at startup and on directory changes.
  - Custom directories specified via `path` in `cron.json` random image actions are not subject to the `RANDOM_IMAGE_CONTENT_NAME_PATTERN` naming requirement.
- **Permissions and Security**: Any local file readable by the service account can be transmitted. **Never point paths to files containing sensitive credentials, such as `config/` or `.env`**.
