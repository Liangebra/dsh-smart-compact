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
