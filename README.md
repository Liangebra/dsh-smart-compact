[**English**](README.md) · [**简体中文**](README.zh.md)

![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)
![DSH plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-1f6feb.svg)
[![CI](https://github.com/Liangebra/dsh-smart-compact/actions/workflows/ci.yml/badge.svg)](https://github.com/Liangebra/dsh-smart-compact/actions/workflows/ci.yml)

# dsh-smart-compact

A custom [`CompactionEngine`](https://github.com/deepseek-ai/deepseek-harness) backend for the
DeepSeek Harness: configurable **threshold prompting**, a **mandatory
auto-compaction** safety net at the limit, **DCP-style dedup / purge**
suggestions, a fully **configurable summary prompt**, and a `/compact` command
that keeps the original engine-driven behavior.

> **Why the name?** The strategy families — deduplication of repeated tool
> outputs, purging errored calls, a model-driven `compress` tool and nudges —
> are inspired by **DCP (Dynamic Context Pruning)**, the opencode-dcp
> approach to keeping long sessions cheap. The *mechanism* is different:
> opencode-dcp prunes only the outbound LLM payload without touching session
> history, while this engine lives on the DSH `CompactionEngine` seam and
> writes standard durable compaction brackets into the session log (zero
> external state, originals never deleted). "smart-compact" names the
> mechanism; the DCP lineage lives in the strategy module (`dcp.ts`) and the
> `dcp_status` tool.

**Zero external state.** No kernel, no ledger files, no database, no
in-memory state that must stay in sync with the log. Every compression is a
standard durable bracket in the append-only session log:

```
compaction/start  →  compaction/summary  →  user/message (surface replace)  →  compaction/end
```

Original events are **never deleted**; block information is rebuilt from the
log on demand (`rebuildBlockLedger`), so a crash, restart, or resumed session
always sees a consistent picture.


## 0.4.0-rc.1 · DeepSeek Harness

[GitHub downloads / 发行附件](https://github.com/Liangebra/dsh-smart-compact/releases/tag/v0.4.0-rc.1)

Do not install the unscoped npm name. It belongs to another repository. Use the matching GitHub archive and its .sha256 sidecar. Both 0.4 variants have the same internal package name. Install only one per profile. Remove previous manual overrides and duplicate backends before switching.

请使用 GitHub 附件，npm 同名包属于另一仓库。先备份 profile，停止对应宿主，移除旧插件和手工添加的重复后端，再选择一个匹配的包。保留原生 /compact 命令。升级后重启并新建会话，旧会话可能保留旧预设。

| DSH | Archive / 发行包 | Scope / 验证范围 |
|---|---|---|
| 0.4.0-rc.1 | dsh-smart-compact-0.4.0-rc.1.tgz | Headless and base profiles. CLI installation and config. TUI frontend not included. |
| 0.4.0-rc.1 | dsh-smart-compact-web-0.4.0-rc.1.tgz | Web profile, separate smart-compact preset derived from Standard. Select it explicitly. 原有五个预设不变。 |
| 0.3.0-rc.5 | dsh-smart-compact-0.3.0-rc.5.tgz | Base only. Dedicated request-error adapter, type checks and session tests. |
| 0.2.3-alpha.2 | 0.2.1 source at 9e7ecaa | Historical fallback only. |

Desktop requires its own bundled CLI and a matching Web preset loader. Third-party gateways require the plugin on the server profile. No GUI, third-party terminal or real provider certification. 桌面端和第三方终端未实机验证。不要用 npm 版 CLI 修改官方 desktop profile。

### Install / 安装

```sh
# From the download directory, with the corresponding checksum file
sha256sum -c dsh-smart-compact-0.4.0-rc.1.tgz.sha256
dsh plugin --profile headless add "$PWD/dsh-smart-compact-0.4.0-rc.1.tgz"
dsh --profile headless --dump-config

# Web only / 安装后新建会话，选择 smart-compact
sha256sum -c dsh-smart-compact-web-0.4.0-rc.1.tgz.sha256
dsh plugin --profile web add "$PWD/dsh-smart-compact-web-0.4.0-rc.1.tgz"
dsh web
```

For a base TUI substitute its actual profile for headless. The bundle disables compaction-basic and inserts compaction-smart. Use only on base-backed profiles with the native provider enabled. A preset-based TUI requires its own adapter. Keep the tarball accessible to pnpm.

### Rollback / 回退

Switch Web sessions back to Standard first. Remove the installed package and restart to restore the native provider. Web 先切回 Standard，然后卸载对应 profile 的插件。仅在旧宿主使用旧源码。

```sh
dsh plugin --profile web remove dsh-smart-compact
# or / 或
dsh plugin --profile headless remove dsh-smart-compact
# Old host only, build from the immutable source
git clone https://github.com/Liangebra/dsh-smart-compact.git
cd dsh-smart-compact
git checkout 9e7ecaaae1271cbbf0659db577b80c470ac35efa
npm ci && npm run build && npm pack
dsh plugin --profile tui add "$PWD/dsh-smart-compact-0.2.1.tgz"
```

### Changes / 更新

Model-switch checks run before step admission. Summary requests reserve output space and reject truncated completions. DCP suggestions respect protected spans and explicit error flags. Overflow recovery uses request-finish on 0.4 and request-error on 0.3. Replay tests use native session data. 模型切换前核算目标预算，按工具边界截取可容纳的前缀，拒绝截断摘要。压缩仅追加事件，可从原始记录重建。默认保护最近用户消息、系统消息、检查点及指定任务工具。需要逐字保留全部用户消息时设置 protectUserMessages 为 true。

## Configuration

| Option | Default | Meaning |
|---|---|---|
| `thresholdRatio` | `0.5` | Context-usage fraction where the advisory nudge appears (`agent/pre-step`); the model decides whether to use the `compress` tool. |
| `headroomTokens` | `4096` | Additional input headroom after reserving the routed model's output budget. |
| `mandatoryRatio` | `0.9` | At/above this the engine auto-compacts the oldest fitting compressible span once per turn. |
| `summarizationMaxTokens` | `8192` | Generation cap for the direct `ctx.llm.stream` summary call . |
| `preserveRecent` | `5` | Number of newest surface nodes protected from compression. |
| `dedupEnabled` | `true` | Offer DCP-style dedup suggestions in `dcp_status`. |
| `purgeErroredTurns` | `4` | Offer purge suggestions for errored calls at least N turns old; zero disables them. |
| `protectedTools` | `todo_write, task_update, update_plan` | Tool names whose call/result pairs are never compressed. |
| `protectUserMessages` | `false` | Keep every user message verbatim (never compress them). |
| `summaryPrompt` | built-in | Full prompt template; `{content}` is replaced with the span text. |
| `modelContextLimit` | auto-probed | Explicit context window (tokens) that wins over model probing. |
| `autoNudge` | `true` | Enable the threshold advisory nudge. |
| `autoTools` | `true` | Register `compress` and `dcp_status` model tools. |

## Behavior

- **Threshold prompting** — a short advisory nudge is injected once the
  estimated total input usage crosses `thresholdRatio`. The system prompt section explains
  the `compress` tool (`range`/`message` modes) and points at `dcp_status`.
- **Mandatory auto-compaction** — when usage reaches `mandatoryRatio` (or the
  provider confirms `context-overflow`), the engine auto-compacts the oldest fitting
  compressible span with an engine-written summary. This is a **hard safety
  net**, gated once per turn for normal pressure; overflow recovery retries only after durable surface progress, at most once until a successful response or idle state.
- **Model switching** — price the proposed routed request including its reserved output tokens, try up to three safe reductions, and reject a switch if the mandatory threshold cannot be met. Summaries use the last model that actually answered, when available.
- **`/compact`** — engine-driven LLM summary of the oldest fitting compressible span,
  serialized against driver turns via `runMaintenance`; failures surface as
  classified `ManualCompactionError`s (`busy`, `cancelled`, `changed`,
  `summary`, `commit`).
- **DCP-inspired suggestions** — `dcp_status` reports dedup (repeated tool
  outputs) and purge (errored turns) candidates plus the current pressure and
  compressible ranges.
- **Safety** — direct paths refuse to shadow compaction checkpoints or the
  latest user message; configured protected tools and (optionally) every user
  message are never compressed; tool-call/result pairs stay balanced; the
  durable `compaction/start` lock is opened *before* summarization and always
  released (success or recorded failure).

## Development

```bash
npm ci
npm run typecheck
npm test        # node --import tsx --test tests/*.test.ts
npm run build
```

## License

MIT
