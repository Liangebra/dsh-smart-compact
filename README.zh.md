[**English**](README.md) · [**简体中文**](README.zh.md)

# dsh-smart-compact

DeepSeek Harness 的自定义 [`CompactionEngine`](https://github.com/deepseek-ai/deepseek-harness) 后端：
可配置的**阈值提示**、达到上限时的**强制自动压缩**安全网、**DCP 风格的去重 / 清理建议**、
完全**可配置的摘要提示词**，以及保持原版行为的 `/compact` 命令。

> **为什么叫这个名字？** 三大策略族——重复工具输出去重、报错调用清理、模型驱动的
> `compress` 工具与 nudge 提示——源自 **DCP（Dynamic Context Pruning，动态上下文修剪）**，
> 即 opencode-dcp 保持长会话低成本的做法。但**机制不同**：opencode-dcp 只修剪
> 发给模型的载荷、不改动会话历史；本引擎挂在 DSH 的 `CompactionEngine` 槽位上，
> 在会话日志中写入标准的持久化压缩 bracket（零外部状态、原文永不删除）。
> "smart-compact" 命名的是机制；DCP 的血统在策略模块（`dcp.ts`）和 `dcp_status`
> 工具里。

**零外部状态。** 没有内核、没有账本文件、没有数据库、没有需要与日志保持同步的内存
状态机。每次压缩都是 append-only 会话日志里的标准持久化 bracket：

```
compaction/start  →  compaction/summary  →  user/message（surface 替换）  →  compaction/end
```

原始事件**永不删除**；块信息按需从日志重建（`rebuildBlockLedger`），所以崩溃、重启或
恢复会话后看到的状态始终一致。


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

## 配置

| 选项 | 默认 | 含义 |
|---|---|---|
| `thresholdRatio` | `0.5` | 上下文占用达到该比例时注入建议提示（`agent/pre-step`），由模型决定是否使用 `compress` 工具。 |
| `headroomTokens` | `4096` | 除已路由模型的输出预留外，额外保留的输入空间。 |
| `mandatoryRatio` | `0.9` | 达到/超过该比例时引擎自动压缩能容纳的最早可压缩范围（每轮一次）。 |
| `summarizationMaxTokens` | `8192` | 引擎直接调用 `ctx.llm.stream` 摘要的生成上限。 |
| `preserveRecent` | `5` | 最近 N 个 surface 节点受压缩保护。 |
| `dedupEnabled` | `true` | 在 `dcp_status` 中提供 DCP 风格去重建议。 |
| `purgeErroredTurns` | `4` | 为至少 N 轮之前的报错调用提供清理建议；0 禁用。 |
| `protectedTools` | `todo_write, task_update, update_plan` | 这些工具名的调用/结果对永不压缩。 |
| `protectUserMessages` | `false` | 保留全部用户消息原文（永不压缩）。 |
| `summaryPrompt` | 内置 | 完整提示词模板；`{content}` 替换为范围原文。 |
| `modelContextLimit` | 自动探测 | 显式上下文窗口（token 数），优先于模型探测。 |
| `autoNudge` | `true` | 开启阈值建议提示。 |
| `autoTools` | `true` | 在 `ctx.tools` 注册 `compress` 与 `dcp_status` 模型工具。 |

## 行为

- **阈值提示**——估算总输入占用超过 `thresholdRatio` 后注入简短建议；系统提示段说明
  `compress` 工具（`range` / `message` 两种模式）并指向 `dcp_status`。
- **强制自动压缩**——占用达到 `mandatoryRatio`（或供应商确认 `context-overflow`）时，
  引擎用自写摘要自动压缩能容纳的最早可压缩范围。这是**硬性安全网**，普通压力每轮触发一次；溢出恢复仅在产生持久化替换后重试，在下一次成功响应或空闲前最多一次。
- **模型切换**——按候选路由和输出预留估算压力，最多尝试三次安全压缩；不能降至强制阈值以下则拒绝切换。摘要优先使用最后实际成功响应的模型。
- **`/compact`**——引擎驱动的 LLM 摘要，压缩能容纳的最早可压缩范围；通过 `runMaintenance`
  与驱动轮次串行化；失败按 `ManualCompactionError` 分类抛出
  （`busy` / `cancelled` / `changed` / `summary` / `commit`）。
- **DCP 风格建议**——`dcp_status` 报告去重（重复工具输出）与清理（报错轮次）候选，
  以及当前压力与可压缩范围。
- **安全**——直接路径绝不遮蔽压缩检查点或最新用户消息；配置的受保护工具与（可选）
  全部用户消息永不压缩；工具调用/结果配对保持完整；持久化 `compaction/start` 锁在
  摘要**之前**打开，并且总会释放（成功或记录失败）。

## 开发

```bash
npm ci
npm run typecheck
npm test        # node --import tsx --test tests/*.test.ts
npm run build
```

## License

MIT
