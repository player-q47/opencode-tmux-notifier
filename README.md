# opencode-tmux-notifier

[中文](#中文文档) | [English](#english-documentation)

Dual-ecosystem plugin (**OpenCode v2 npm plugin** + **Tmux TPM plugin**) that pushes real-time OpenCode session status (`run` / `wait` / `done` / `err`) to the Tmux status bar, shows pending counts across sessions, clears badges on focus, and provides one-key cross-session priority jump.

Zero external npm dependencies (`node:*` built-ins only) and portable POSIX `sh` + BSD/GNU `awk` scripts (macOS & Linux).

---

## Architecture / 工作原理

```mermaid
flowchart LR
  OC["OpenCode v2 Event Stream<br/>(started / permission / form / succeeded / failed)"] -->|"src/index.js<br/>(serial queue + pane/dir matching)"| OPT["Tmux Window Option<br/>@oc_state = run | wait | done | err"]
  OC -->|"bell: true &amp; window inactive"| TTY["Pane TTY Bell (\\x07)<br/>monitor-bell / visual-bell off"]
  OPT -->|"refresh-client -S"| WIN["Tmux Window Status Badge<br/>#{oc_badge} / #{oc_current_badge}"]
  OPT -->|"scripts/oc-status.sh"| RIGHT["Tmux Other-Session Summary<br/>#{oc_other_sessions}"]
  OPT -->|"Prefix + Tab<br/>scripts/oc-jump.sh"| JUMP["Cross-Session Priority Jump<br/>(wait/err &gt; done, wrap-around)"]
  FOCUS["after-select-window[90]<br/>client-session-changed[90]"] -->|"clear done / err"| OPT
```

1. **OpenCode Plugin (`src/index.js`)**: Subscribes to OpenCode v2 events, filters owned/non-child sessions, matches the target Tmux window (via `TMUX_PANE` or `--service` directory fallback), updates `@oc_state`, optionally writes `\x07` to inactive pane TTYs, and triggers `tmux refresh-client -S`.
2. **Tmux TPM Plugin (`opencode-tmux.tmux` + `scripts/*.sh`)**:
   - Dynamically locates its own directory (works under any `TMUX_PLUGIN_MANAGER_PATH`).
   - Mounts non-destructive indexed hooks (`[90]`) to auto-clear `done` / `err` when switching into a window/session.
   - Renders per-window status badges (`#{oc_badge}`, `#{oc_current_badge}`) and other-session pending counters (`#{oc_other_sessions}`), or configures a complete default status bar when `@oc_auto_format 'on'`.
   - Binds `Prefix + Tab` (configurable) to `scripts/oc-jump.sh` for cross-session priority jumping (`wait`/`err` first, then `done`, wrapping around from the current window).

---

## 中文文档

### 1. 安装

#### A. OpenCode 侧（npm 插件）

在 `~/.config/opencode/opencode.json` 的 `plugins` 中添加（使用默认配置可直接写字符串，需要自定义选项时写对象）：

```json
{
  "plugins": [
    "opencode-tmux-notifier@latest"
  ]
}
```

带自定义选项：

```json
{
  "plugins": [
    {
      "package": "opencode-tmux-notifier@latest",
      "options": {
        "stateOption": "@oc_state",
        "bell": true,
        "clearDoneIfViewed": true
      }
    }
  ]
}
```

#### B. Tmux 侧（TPM 插件）

在 `~/.tmux.conf` 或 `~/.config/tmux/tmux.conf` 中添加：

```tmux
set -g @plugin 'player-q47/opencode-tmux-notifier'
```

提供 **两种状态栏接入模式**：

##### 模式 1：占位符插值模式（推荐，兼容 Catppuccin 等第三方主题）

默认 `@oc_auto_format` 为 `'off'`，插件不会覆盖你现有的状态栏和主题格式，仅替换以下占位符：
- `#{oc_badge}`：非当前窗口状态角标（`wait` / `err` / `done` / `run`）
- `#{oc_current_badge}`：当前激活窗口状态角标（`wait` / `err`）
- `#{oc_other_sessions}`：其他 Session 的汇总状态计数（调用 `scripts/oc-status.sh`）

示例（自定义格式或搭配 Catppuccin）：

```tmux
# 1. 先加载你的主题插件（如 Catppuccin）
set -g @plugin 'catppuccin/tmux'
set -g @catppuccin_window_text " #W#{oc_badge}"
set -g @catppuccin_window_current_text " #W#{oc_current_badge}"

# 在你的 status-right / window-status-format 中放入占位符
set -g status-right "#{oc_other_sessions}%H:%M"

# 2. 将本插件放在主题插件之后，保证 TPM 执行时主题已完成格式化
set -g @plugin 'player-q47/opencode-tmux-notifier'
```

> **提示**：如果使用第三方主题插件，请将 `set -g @plugin 'player-q47/opencode-tmux-notifier'` 放在主题插件**之后**，确保 TPM 按顺序先展开主题配置，再将 `#{oc_*}` 占位符插值展开。

##### 模式 2：开箱即用模式（`@oc_auto_format 'on'`）

如果你没有使用第三方状态栏主题，希望一键获得完整默认样式（与传统 `.tmux.conf` 配置效果一致），开启 `@oc_auto_format 'on'`：

```tmux
set -g @plugin 'player-q47/opencode-tmux-notifier'
set -g @oc_auto_format 'on'
```

Auto-format 会保留 `status-right` 中已有的 `#(...)` 后台钩子（例如 tmux-continuum 的 `continuum_save.sh`），重复 reload 时保持幂等、不会重复拼接；该保留行为仅适用于 `status-right`，不适用于 `window-status-format` 或 `window-status-current-format`。

> **关于 `tmux-sensible` 的 `status-interval`**：`tmux-sensible` 会将 `status-interval` 改为 `5`。由于 OpenCode 插件会在状态变化时主动执行 `refresh-client -S`，如果你希望保持较低轮询开销（如 `15` 秒），可在 TPM 初始化之后设置：
> ```tmux
> run '~/.config/tmux/plugins/tpm/tpm && tmux set -g status-interval 15'
> ```

加载插件：在 tmux 中按 `<Prefix> + I` 安装 TPM 插件，或执行 `tmux source-file ~/.config/tmux/tmux.conf`。

---

### 2. 配置项

#### OpenCode 插件 `options`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `stateOption` | `string` | `"@oc_state"` | 写入的 tmux window option 名称（不带 `@` 会自动补全） |
| `bell` | `boolean` | `true` | 非活跃窗口进入 `wait` / `done` / `err` 时是否向 Pane TTY 发送响铃 (`\x07`) |
| `clearDoneIfViewed` | `boolean` | `true` | 当前窗口正在被查看（`window_active` 且 `session_attached > 0`）时是否抑制 `done` 角标 |

#### Tmux `@oc_*` 选项

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `@oc_auto_format` | `'off'` | 设为 `'on'` 时自动配置默认的 `window-status-format`、`window-status-current-format` 与 `status-right`（若对应位置未使用占位符），并保留 `status-right` 中已有的 `#(...)` 后台钩子 |
| `@oc_jump_key` | `'Tab'` | `<Prefix> + <key>` 跨 Session 跳转快捷键；设为空字符串 `""` 可禁用快捷键绑定 |
| `@oc_manage_bell` | `'on'` | 是否自动设置 `monitor-bell on`、`bell-action other`、`visual-bell off` |
| `@oc_hook_index` | `'90'` | `after-select-window[N]` 与 `client-session-changed[N]` 的 hook 编号，避免覆盖用户自己的 hook |
| `@oc_state_option` | `'@oc_state'` | Tmux 侧读取的 window option 名（需与 OpenCode 插件 `stateOption` 保持一致） |
| `@oc_label_wait` | `'!待输入'` | `wait` 状态角标文字（设为空字符串 `""` 可隐藏该状态角标） |
| `@oc_label_err` | `'✗报错'` | `err` 状态角标文字 |
| `@oc_label_done` | `'✓完成'` | `done` 状态角标文字 |
| `@oc_label_run` | `'…'` | `run` 状态角标文字 |
| `@oc_style_wait` | `'fg=black bg=yellow bold'` | `wait` 状态角标样式（支持逗号分隔如 `fg=#000000,bg=#fab387,bold`） |
| `@oc_style_err` | `'fg=white bg=red bold'` | `err` 状态角标样式 |
| `@oc_style_done` | `'fg=black bg=green bold'` | `done` 状态角标样式 |
| `@oc_style_run` | `'fg=cyan'` | `run` 状态角标样式 |
| `@oc_status_other_wait_prefix` | `'其他Session:!'` | 状态栏右侧其他 Session `wait`/`err` 汇总前缀 |
| `@oc_status_other_done_prefix` | `'其他Session:✓'` | 状态栏右侧其他 Session `done` 汇总前缀 |
| `@oc_status_other_wait_style` | `'fg=black bg=yellow bold'` | 其他 Session `wait`/`err` 汇总样式 |
| `@oc_status_other_done_style` | `'fg=black bg=green bold'` | 其他 Session `done` 汇总样式 |
| `@oc_jump_empty_message` | `'所有 Session 均无待处理的 OpenCode 窗口'` | 没有待处理窗口时 `oc-jump.sh` 的提示文案 |

#### 英文 / Nerd Font 图标自定义示例

```tmux
set -g @oc_auto_format 'on'
set -g @oc_label_wait ' WAIT'
set -g @oc_label_err  ' ERR'
set -g @oc_label_done ' DONE'
set -g @oc_label_run  ''
set -g @oc_style_wait 'fg=#1e1e2e,bg=#f9e2af,bold'
set -g @oc_status_other_wait_prefix 'Other:!'
set -g @oc_status_other_done_prefix 'Other:✓'
set -g @oc_jump_empty_message 'No pending OpenCode windows'
```

---

### 3. 从本地脚本迁移

如果你此前在本地手动配置过 `tmux-status.js`、`oc-status.sh` 与 `oc-jump.sh`：

1. **务必删除旧的 OpenCode 本地插件**，避免同一个事件被两个插件重复处理：
   ```sh
   rm -f ~/.config/opencode/plugins/tmux-status.js
   ```
2. 在 `~/.config/opencode/opencode.json` 中添加 `"opencode-tmux-notifier@latest"`（或本地联调时使用 `"file:///path/to/opencode-tmux-notifier"`）。
3. 删除 `~/.tmux.conf`（或 `~/.config/tmux/tmux.conf`）中手动编写的以下片段，并移除旧脚本 `~/.config/tmux/oc-status.sh`、`~/.config/tmux/oc-jump.sh`：
   - `monitor-bell` / `bell-action` / `visual-bell`
   - 手动写的 `status-right "#(.../oc-status.sh ...)"`
   - 手动写的 `window-status-format` / `window-status-current-format` 中 `#{?#{==:#{@oc_state},...}}` 表达式
   - 手动写的 `set-hook -g after-select-window` / `client-session-changed`
   - 手动写的 `bind Tab run-shell ".../oc-jump.sh ..."`
4. 在 TPM 插件列表中加入：
   ```tmux
   set -g @plugin 'player-q47/opencode-tmux-notifier'
   set -g @oc_auto_format 'on'
   ```
5. 重新加载 Tmux 配置并安装插件（`<Prefix> + I`）。

---

### 4. 本地联调、测试与发版

#### 运行测试与语法检查

```sh
npm run test:sh
npm test
```

#### 本地路径联调（无需先发布到 npm / GitHub）

1. 在 `~/.config/opencode/opencode.json` 的 `plugins` 中引用本地目录：
   ```json
   {
     "plugins": [
       "file:///path/to/opencode-tmux-notifier"
     ]
   }
   ```
2. 在 `~/.config/tmux/tmux.conf` 末尾暂时直接加载本地脚本（无需 TPM 下载）：
   ```tmux
   set -g @oc_auto_format 'on'
   run-shell '/path/to/opencode-tmux-notifier/opencode-tmux.tmux'
   ```
3. 重载 tmux (`tmux source-file ~/.config/tmux/tmux.conf`) 并重启 OpenCode 会话验证。

#### 发布 npm 与 GitHub Tag

```sh
npm test && npm run test:sh
npm pack --dry-run
npm publish --access public
git tag v0.1.0
git push origin main --tags
```

---

## English Documentation

### 1. Installation

#### A. OpenCode Side (npm plugin)

Add `"opencode-tmux-notifier@latest"` to `plugins` in `~/.config/opencode/opencode.json`:

```json
{
  "plugins": [
    {
      "package": "opencode-tmux-notifier@latest",
      "options": {
        "stateOption": "@oc_state",
        "bell": true,
        "clearDoneIfViewed": true
      }
    }
  ]
}
```

#### B. Tmux Side (TPM plugin)

Add the plugin to `~/.tmux.conf` (or `~/.config/tmux/tmux.conf`):

```tmux
set -g @plugin 'player-q47/opencode-tmux-notifier'
```

Two integration modes are supported:

1. **Placeholder Interpolation Mode (Recommended, theme-friendly)**:
   With `@oc_auto_format 'off'` (the default), existing theme formats are preserved and only the placeholders `#{oc_badge}`, `#{oc_current_badge}`, and `#{oc_other_sessions}` are expanded. Place `set -g @plugin 'player-q47/opencode-tmux-notifier'` **after** theme plugins (e.g., `catppuccin/tmux`) in your TPM plugin list.
2. **Auto-Format Mode (`@oc_auto_format 'on'`)**:
   Automatically sets default `window-status-format`, `window-status-current-format`, and `status-right` (and bumps `status-right-length` to at least `80`) whenever placeholders are not already used. Existing `#(...)` background hooks in `status-right` (such as tmux-continuum's `continuum_save.sh`) are preserved across repeated reloads without duplication; this preservation applies only to `status-right`, not to `window-status-format` or `window-status-current-format`.

### 2. Configuration Reference

#### OpenCode `options`

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `stateOption` | `string` | `"@oc_state"` | Tmux window option name written by the plugin (leading `@` added if omitted) |
| `bell` | `boolean` | `true` | Send `\x07` bell to inactive pane TTYs on `wait` / `done` / `err` |
| `clearDoneIfViewed` | `boolean` | `true` | Suppress `done` badge when the target window is actively viewed (`window_active && session_attached > 0`) |

#### Tmux `@oc_*` Options

| Option | Default | Description |
| --- | --- | --- |
| `@oc_auto_format` | `'off'` | Set `'on'` to install default window and `status-right` formats when placeholders are absent, preserving existing `#(...)` background hooks in `status-right` |
| `@oc_jump_key` | `'Tab'` | Key bound in `prefix` table to `scripts/oc-jump.sh`; set `""` to disable |
| `@oc_manage_bell` | `'on'` | Manage `monitor-bell on`, `bell-action other`, `visual-bell off` |
| `@oc_hook_index` | `'90'` | Hook slot index for `after-select-window[N]` and `client-session-changed[N]` |
| `@oc_state_option` | `'@oc_state'` | Tmux window option inspected by badges, hooks, and scripts |
| `@oc_label_wait` | `'!待输入'` | Badge text for `wait` (`""` disables this badge) |
| `@oc_label_err` | `'✗报错'` | Badge text for `err` |
| `@oc_label_done` | `'✓完成'` | Badge text for `done` |
| `@oc_label_run` | `'…'` | Badge text for `run` |
| `@oc_style_wait` | `'fg=black bg=yellow bold'` | Tmux style for `wait` badge (commas supported) |
| `@oc_style_err` | `'fg=white bg=red bold'` | Tmux style for `err` badge |
| `@oc_style_done` | `'fg=black bg=green bold'` | Tmux style for `done` badge |
| `@oc_style_run` | `'fg=cyan'` | Tmux style for `run` badge |
| `@oc_status_other_wait_prefix` | `'其他Session:!'` | Prefix for other-session `wait`/`err` count |
| `@oc_status_other_done_prefix` | `'其他Session:✓'` | Prefix for other-session `done` count |
| `@oc_status_other_wait_style` | `'fg=black bg=yellow bold'` | Tmux style for other-session `wait`/`err` summary |
| `@oc_status_other_done_style` | `'fg=black bg=green bold'` | Tmux style for other-session `done` summary |
| `@oc_jump_empty_message` | `'所有 Session 均无待处理的 OpenCode 窗口'` | Message shown when `oc-jump.sh` finds no actionable windows |

### 3. Migrating from Local Scripts

1. Remove `~/.config/opencode/plugins/tmux-status.js` to avoid duplicate plugin loading.
2. Add `"opencode-tmux-notifier@latest"` to `~/.config/opencode/opencode.json`.
3. Remove legacy inline hooks, `status-right`, `window-status-*format`, `bind Tab`, and `~/.config/tmux/oc-{status,jump}.sh`, then add `set -g @plugin 'player-q47/opencode-tmux-notifier'` (with `set -g @oc_auto_format 'on'` if you want the default bar) and install via `<Prefix> + I`.

### 4. Development & Publishing

```sh
npm run test:sh
npm test
npm pack --dry-run
npm publish --access public
git tag v0.1.0 && git push origin main --tags
```

## License

[MIT](./LICENSE)
