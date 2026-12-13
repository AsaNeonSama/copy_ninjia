# 11 Performance Benchmark

<p align="center">
  <a href="../cn/11-performance.md">简体中文</a> · <b>English</b> · <a href="../ja/11-performance.md">日本語</a>
</p>

<p align="center">
  <a href="content-table.md">📚 Documentation home</a> · <a href="10-mini-app.md">← Prev: 10 Mini App Setup</a> · <a href="12-faq.md">Next: 12 FAQ →</a>
</p>

---

The benchmark results on this page are generated automatically by `bun run perf:full -- --write-doc` and replaced as a complete block on every release.
**Do not edit anything between the benchmark markers below**—the release script updates the Chinese, English, and Japanese pages together.

- **Structured JSON report**: Running `--write-doc` atomically writes both the Markdown block below and the full structured report (host hardware, benchmark sections, per-case means, and coefficients of variation) under `fullSuite.lastRun` in `performance-result.json` at the repository root.
- **Release vs. routine CI gates**: The full benchmark suite runs only for releases or on explicit request and is not part of `bun run check`. Production hot-path GC, RSS, and JIT hard limits are enforced independently by `bun run perf:hot-path-gate` (see [05 Development Workflow and Quality Gates](05-dev-workflow.md)).
- **Targeted scenario benchmarks**: Measurement boundaries and reproduction steps for targeted stress scripts such as `bun run perf:disk-transport` are documented in [05 Development Workflow](05-dev-workflow.md#targeted-scenarios-and-transport-stress-validation); their outputs are recorded separately and never overwrite the full-suite block below.

<!-- performance-benchmark:start -->

**Latest full benchmark** · Bun 1.4.5 · 3-run mean · 2026-12-13T06:01:19Z · Process start to local recovery ready 354.9 ms · Route one group message through base dispatch 106.1 ns · ai_chat: generate and send one reply turn (no network or human-like pause) 183.1 µs / 4,551 ops/s · Ad detection: fully classify and dispose of one group message (no network) 1.71 ms / 534 ops/s

## Environment

| Metric | Value |
| --- | --- |
| Runtime | Bun 1.4.5 (`a7733435cf40429e3b35c36072769df2052b80f1`) |
| Kernel | linux 6.8.0-155-generic · x64 |
| CPU cores | 4 |
| Memory | 7.76 GiB |
| Rounds | 3 |
| Mock data root | `performance/` |
| Generated at | 2026-12-13T06:01:19Z |

## Total throughput and I/O (per round)

> I/O comes from `/proc/self/io` and covers the whole lifetime of the cold-start, chain and storage children (including their fixture setup); hot-path and capacity children are pure in-process compute and touch no files. Block-device reads staying at zero is expected: fixtures are read right after being written, so everything hits the OS page cache, which this benchmark never drops.

| Metric | Value |
| --- | --- |
| Measured operations | 448,448,253 |
| Process reads | 184.32 MiB |
| Process writes | 185.48 MiB |
| Block-device reads | 44.00 KiB |
| Block-device writes | 235.67 MiB |
| Read syscalls | 50,047 |
| Write syscalls | 128,335 |
| Mock root on disk | 15.11 MiB |
| Mock root files | 144 |

## Cold path · startup recovery

> Real startup recovery over a fully seeded fixture, timed phase by phase in the order of `packages/app/lifecycle.ts`; it excludes networked handshakes (`bot.init()`, command menu, blocklist sweep) and the two business Workers.

| Phase | Duration | Variation |
| --- | --- | --- |
| Load production modules<br><code>module-graph</code> | 116.3 ms | ±0.9% |
| Acquire the single-instance data-root lock<br><code>instance-lock</code> | 11.93 ms | ±13.0% |
| Remove interrupted atomic-write temporary files and check the config layout<br><code>orphan-cleanup</code> | 1.69 ms | ±9.8% |
| Read and strictly parse runtime state<br><code>state-load</code> | 1.38 ms | ±3.3% |
| Validate deployment config and AI personas<br><code>deployment-inputs</code> | 5.55 ms | ±0.9% |
| Create the Disk I/O Worker<br><code>disk-io-init</code> | 767.5 µs | ±8.2% |
| Recover data from SQLite and snapshots<br><code>persisted-load</code> | 199.0 ms | ±2.6% |
| Populate main-thread hot caches<br><code>hydrate</code> | 4.92 ms | ±0.9% |
| Process start to local recovery ready<br><code>ready-total</code> | 354.9 ms | ±1.4% |

> Recovered this round: 8,192 whitelist · 8,192 blocklist · 25 chat states · 375 chat Q&A entries · 25 AI memory snapshots; process peak RSS 125.47 MiB.

## Hot path · production functions

> One isolated process per scenario; median of 7 samples after warmup, with throughput derived from it.

| Scenario | Typical time per call | Calls per second | Peak RSS | Retained after GC | Variation |
| --- | --- | --- | --- | --- | --- |
| Route one group message through base dispatch<br><code>incoming-message-spine</code> | 106.1 ns | 9,431,204 ops/s | 100.83 MiB | 15.60 KiB | ±2.2% |
| Build the trigger context and record payload for one directly addressed media message<br><code>ai-media-direct-trigger</code> | 3.1 ns | 328,441,917 ops/s | 108.09 MiB | 23.55 KiB | ±12.4% |
| Resolve a sender without a username<br><code>sender-no-username</code> | 1.1 ns | 904,568,003 ops/s | 92.46 MiB | 27.82 KiB | ±0.8% |
| Resolve a sender whose username is unchanged<br><code>sender-stable-username</code> | 12.6 ns | 79,661,330 ops/s | 93.33 MiB | 28.68 KiB | ±0.5% |
| Resolve senders when users and channel identities interleave in one chat<br><code>sender-mixed-identity</code> | 31.3 ns | 31,914,045 ops/s | 94.71 MiB | 29.07 KiB | ±0.6% |
| Reject an empty self-sent message<br><code>self-sent-empty</code> | 0.8 ns | 1,197,797,020 ops/s | 91.16 MiB | 28.38 KiB | ±1.0% |
| Decide whether a group message is a self-sent echo while the bot has recently sent one<br><code>self-sent-active</code> | 43.2 ns | 23,240,565 ops/s | 92.98 MiB | 28.64 KiB | ±7.1% |
| Read the current chat state directly<br><code>chat-state-read</code> | 4.0 ns | 250,445,564 ops/s | 91.84 MiB | 27.68 KiB | ±1.1% |
| Look up one chat in the state Map<br><code>chat-state-map-read</code> | 9.5 ns | 105,388,323 ops/s | 92.26 MiB | 27.89 KiB | ±1.7% |
| Update the AI activity sliding window<br><code>ai-activity-window</code> | 31.4 ns | 31,880,592 ops/s | 95.71 MiB | 28.97 KiB | ±1.5% |
| Create a missing AI activity LRU entry<br><code>ai-activity-lru-miss</code> | 1.102 µs | 908,119 ops/s | 118.21 MiB | 24.45 KiB | ±2.2% |
| Look up local identity permissions<br><code>identity-permission-read</code> | 40.1 ns | 24,957,693 ops/s | 98.17 MiB | 28.41 KiB | ±1.7% |
| Advance temporary-allowlist activity across its qualified steady state and grant edge<br><code>temporary-whitelist-activity</code> | 36.3 ns | 27,634,589 ops/s | 103.09 MiB | 25.50 KiB | ±4.6% |
| Look up an existing flood-control window<br><code>flood-window-hit</code> | 45.3 ns | 22,192,535 ops/s | 95.07 MiB | 28.68 KiB | ±6.6% |
| Grow and trim a flood-control window<br><code>flood-window-growth</code> | 186.8 ns | 5,369,708 ops/s | 103.80 MiB | 22.08 KiB | ±5.6% |
| Update a steady-state flood-control window<br><code>flood-window-steady</code> | 207.7 ns | 4,814,939 ops/s | 144.02 MiB | 23.41 KiB | ±1.2% |
| Ad detection empty-metadata fast path<br><code>ad-empty-metadata</code> | 4.3 ns | 233,711,921 ops/s | 93.26 MiB | 27.31 KiB | ±2.0% |
| Clone an ad candidate Worker payload<br><code>ad-wire-clone</code> | 2.852 µs | 350,771 ops/s | 102.08 MiB | 23.78 KiB | ±2.1% |
| Reject a full ad-detection queue<br><code>ad-capacity-reject</code> | 20.3 ns | 49,379,745 ops/s | 102.86 MiB | 24.12 KiB | ±2.3% |
| Build one AI context message<br><code>buffered-message-build</code> | 172.2 ns | 5,807,955 ops/s | 102.30 MiB | 29.26 KiB | ±1.0% |
| Render AI chat context into a prompt<br><code>transcript-render</code> | 33.48 µs | 29,872 ops/s | 114.91 MiB | 23.48 KiB | ±0.7% |
| Extract a reply reference<br><code>reply-reference</code> | 28.2 ns | 36,343,431 ops/s | 102.98 MiB | 24.14 KiB | ±16.0% |
| Extract an @mention from Telegram entities<br><code>mention-facts</code> | 34.2 ns | 29,262,757 ops/s | 94.89 MiB | 28.20 KiB | ±4.1% |
| No-entity mention fast path<br><code>mention-facts-plain</code> | 4.1 ns | 241,980,536 ops/s | 92.84 MiB | 27.53 KiB | ±0.6% |
| Update a gag speech counter<br><code>gag-speak-counter</code> | 37.0 ns | 26,999,067 ops/s | 100.27 MiB | 22.93 KiB | ±0.5% |
| Claim a fortune-send receipt<br><code>luck-receipt-fast-path</code> | 15.7 ns | 63,887,454 ops/s | 91.87 MiB | 27.13 KiB | ±1.0% |
| Look up a fortune tier by percentage<br><code>luck-tier-table</code> | 14.5 ns | 69,130,955 ops/s | 91.51 MiB | 26.47 KiB | ±0.6% |
| Check log text that needs no redaction<br><code>redact-clean-log</code> | 75.6 ns | 13,223,047 ops/s | 92.00 MiB | 27.15 KiB | ±1.6% |
| Mini App backend: verify dual-layer auth and query managed chat status summaries<br><code>mini-app-status-route</code> | 7.131 µs | 140,269 ops/s | 105.06 MiB | 25.99 KiB | ±1.5% |
| Mini App frontend: diff status cards, format metrics and compute FLIP/spring animation frames<br><code>mini-app-frontend-render</code> | 545.3 ns | 1,834,081 ops/s | 112.48 MiB | 35.15 KiB | ±1.2% |

## Complete flows · commands and durable actions

> Each row runs from a production entry to the completion point stated in its name; "Complete runs/s" is how many such runs one process finishes per second. The first seven rows drive a real Disk I/O Worker and end at its durable acknowledgement. The ad-detection and `ai_chat` rows replace model and Telegram traffic with in-process canned replies, so they include all local prompt, state-machine, disposal, serialization and disk work but no network time. `ai_chat` ends when the reply is sent and does not force the 30-second batched memory snapshot into every reply; the AI memory snapshot row prices that separately. It also subtracts the measured 1.5–7.5 second human-like pre-send pause, which is per-chat pacing that uses no CPU and does not block other chats. The cron voice row likewise replaces the speech model and Telegram with canned replies (an 11-second WAV) and includes Base64 decoding, WAV parsing, Opus encoding and the send boundary; synthesis runs on the AI Worker in production, and this row chains both sides in one process without the cross-thread hop. The cron.json row measures only the cost of a mid-run change and runs no task: the task table is at the production limit (128 tasks with 16 actions each, local sources relative to the data root); after one task is changed, the six hot-reloadable files are read and strictly parsed in production order (including a check of every local source), the snapshots are replaced and the scheduler is reconciled by task name. Rewriting and saving the file belong to the deployer and are not timed, nor are the file watcher's debounce wait, the following ad-detection and AI chat availability checks, or the reload log lines. The five Mini App rows isolate key request paths from `Bun.serve` route entry onward: the API request row runs the synchronous auth pipeline (header guard, Telegram WebApp `initData` HMAC-SHA256 signature and super-admin check, and 45-minute session verification), managed chat state and QA/hot-message aggregation, a 24-hour join-log query via the real Disk I/O Worker aggregated across 1–24h rolling windows, and AES-256-GCM response envelope encryption, decryption, and JSON parsing; the other four rows measure pre-split attribute injection on unauthorized reject pages, page-gate cookie allowance, TLS-mode precheck Ed25519-signed ephemeral X25519 ECDH + HKDF encrypted `POST /api/auth/login` 45-minute AES-256 PSK issuance, and encrypted `?e=` protected gallery asset delivery.

| Production action | Complete runs/s | Mean time per run | Typical time (p50) | Slow-run time (p95) | Slowest run | Business records/s | Block-device writes | Variation |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Append one join log and receive its durable ACK<br><code>join-log-append</code> | 852 ops/s | 1.18 ms | 1.05 ms | 1.65 ms | 8.45 ms | 852 records/s | 3.91 MiB | ±7.5% |
| Write 128 identity policies and receive the durable ACK<br><code>identity-policy-write</code> | 327 ops/s | 3.06 ms | 2.87 ms | 5.41 ms | 12.07 ms | 41,842 records/s | 21.42 MiB | ±0.9% |
| Record one temporary-allowlist activity and receive its exact SQLite ACK<br><code>temporary-whitelist-write</code> | 702 ops/s | 1.43 ms | 1.28 ms | 2.02 ms | 9.20 ms | 702 records/s | 3.15 MiB | ±7.3% |
| Write one chat state and receive its SQLite durable ACK<br><code>chat-state-write</code> | 665 ops/s | 1.51 ms | 1.41 ms | 2.13 ms | 5.52 ms | 665 records/s | 3.13 MiB | ±6.1% |
| Write one chat Q&A entry and receive its SQLite durable ACK<br><code>chat-qa-write</code> | 652 ops/s | 1.55 ms | 1.35 ms | 2.43 ms | 8.26 ms | 652 records/s | 3.13 MiB | ±10.1% |
| Rewrite one AI memory snapshot and receive its durable ACK<br><code>ai-memory-snapshot</code> | 418 ops/s | 2.40 ms | 2.20 ms | 3.45 ms | 10.24 ms | 418 records/s | 5.55 MiB | ±5.3% |
| Append one diagnostic log and receive its durable ACK<br><code>diagnostic-log</code> | 744 ops/s | 1.34 ms | 1.25 ms | 1.88 ms | 8.50 ms | 744 records/s | 4.11 MiB | ±3.0% |
| Ad detection: fully classify and dispose of one group message (no network)<br><code>ad-detect-command</code> | 534 ops/s | 1.87 ms | 1.71 ms | 2.63 ms | 7.38 ms | 534 records/s | 1.82 MiB | ±2.9% |
| ai_chat: generate and send one reply turn (no network or human-like pause)<br><code>ai-reply-command</code> | 4,551 ops/s | 217.7 µs | 183.1 µs | 396.2 µs | 659.2 µs | 4,551 records/s | 0 B | ±4.3% |
| cron send_voice: synthesize, encode and send one voice message (no network)<br><code>cron-send-voice</code> | 9 ops/s | 114.0 ms | 113.7 ms | 118.6 ms | 119.4 ms | 9 records/s | 0 B | ±0.5% |
| cron.json change to one task: hot reload and reschedule (full-size task table)<br><code>cron-config-reload</code> | 113 ops/s | 8.83 ms | 8.50 ms | 10.54 ms | 12.14 ms | 113 records/s | 7.31 MiB | ±2.7% |
| Mini App API request: full sync auth pipeline, chat detail aggregation and 24h join-log query (GET /api/chats/detail?e=...)<br><code>mini-app-api-request</code> | 3,078 ops/s | 323.9 µs | 285.3 µs | 411.8 µs | 3.72 ms | 3,078 records/s | 0 B | ±0.7% |
| Mini App unauthorized reject page: access diagnostics and reject.html attribute injection (serveMiniAppRejectHtml)<br><code>mini-app-reject-page</code> | 23,809 ops/s | 41.75 µs | 27.42 µs | 74.13 µs | 810.4 µs | 23,809 records/s | 0 B | ±1.1% |
| Mini App SPA page gate allow: Cookie HMAC-SHA256 verification and lockout check (evaluateMiniAppPageGateRequest)<br><code>mini-app-page-gate-allow</code> | 250,545 ops/s | 3.834 µs | 3.168 µs | 7.575 µs | 45.22 µs | 250,545 records/s | 25.33 KiB | ±0.6% |
| Mini App ECDH login handshake: precheck Ed25519-signed ephemeral X25519 key exchange, HKDF derivation and encrypted login issuing 45m AES PSK (GET /api/auth/precheck → POST /api/auth/login)<br><code>mini-app-auth-login</code> | 1,464 ops/s | 682.1 µs | 647.5 µs | 827.5 µs | 4.01 ms | 1,464 records/s | 364.00 KiB | ±0.9% |
| Mini App protected gallery asset: dual-layer session & ?e= query verification and cached file response (GET /api/gallery/file?e=...)<br><code>mini-app-gallery-asset</code> | 5,250 ops/s | 189.7 µs | 159.7 µs | 266.1 µs | 3.27 ms | 5,250 records/s | 0 B | ±1.0% |

## Storage · SQLite and main-thread caches

> Reuses `bun run perf:identity-database`; "cold" means an empty connection page cache and statement cache, not a dropped OS page cache.

| Operation | Calls per second | Mean batch time | Block-device writes | Retained after GC | Variation |
| --- | --- | --- | --- | --- | --- |
| Query the main-thread identity LRU cache<br><code>main-lru-read</code> | 41,466,106 ops/s | 193.0 ns | 0 B | 10.71 KiB | ±1.3% |
| Write an identity through to SQLite and await its ACK<br><code>main-write-through-acked</code> | 44,459 ops/s | 2.88 ms | 56.55 MiB | 22.36 KiB | ±2.8% |
| SQLite query (reused warm connection)<br><code>storage-read-hot-connection</code> | 395,109 ops/s | 20.25 µs | 5.31 MiB | 45.95 KiB | ±0.7% |
| SQLite query (new connection per batch)<br><code>storage-read-cold-connection</code> | 10,167 ops/s | 787.1 µs | 34.02 MiB | 232.42 KiB | ±1.7% |
| SQLite transactional write (reused warm connection)<br><code>storage-write-hot-connection</code> | 60,888 ops/s | 2.10 ms | 73.18 MiB | 163.48 KiB | ±2.6% |
| SQLite transactional write (new connection per batch)<br><code>storage-write-cold-connection</code> | 17,856 ops/s | 7.19 ms | 12.62 MiB | 416.48 KiB | ±5.4% |

## Containers and algorithms

> The containers and algorithms production actually runs on: quota and bounded anti-raid join windows use `TimestampDeque`, the AI rolling memory buffer uses `BoundedDeque`; this section prices the container itself.

| Container | Typical time per call | Calls per second | Peak RSS | Retained after GC | Variation |
| --- | --- | --- | --- | --- | --- |
| Record into and expire a quota-capped sliding timestamp window<br><code>quota-timestamp-window</code> | 16.7 ns | 60,325,310 ops/s | 102.30 MiB | 23.11 KiB | ±8.9% |
| Record saturation and expiry in the bounded join window<br><code>join-timestamp-window</code> | 28.3 ns | 35,404,096 ops/s | 94.94 MiB | 28.57 KiB | ±2.1% |
| Append to and evict from bounded AI rolling memory<br><code>bounded-rolling-buffer</code> | 17.7 ns | 57,102,469 ops/s | 103.02 MiB | 29.76 KiB | ±10.2% |

## Join log · 250k capacity line

> Today's implementation, taking a snapshot and trimming to capacity over a full 250k-record join log.

| Operation | Elapsed | Allocated before GC | Retained after GC | Variation |
| --- | --- | --- | --- | --- |
| Copy a snapshot of 250k join-log records<br><code>snapshot</code> | 79.26 ms | 1.01 MiB | 4.91 KiB | ±0.4% |
| Trim 250k join-log records to the capacity limit<br><code>capacity</code> | 3.51 ms | 0 B | -5.27 KiB | ±1.1% |

> Reproduce with `bun run perf:full`.

<!-- performance-benchmark:end -->

---

<div align="center">

[← Prev: 10 Mini App Setup](10-mini-app.md) · [📚 Documentation home](content-table.md) · [⬆️ Back to Top](#11-performance-benchmark) · [Next: 12 FAQ →](12-faq.md)

</div>
