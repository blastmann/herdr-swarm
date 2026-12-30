# Herdr Swarm

在 Herdr 项目终端里，让当前 Codex 或 Antigravity CLI（agy）会话分配任务、接收交付和组织独立验收。看板可以阅读消息、跟踪进度、介入讨论和回放轨迹。

## 安装插件

1. 从本仓库的 **Releases** 下载 `herdr-swarm-plugin.zip`，解压到 Herdr App 配置目录下的 `mods`。默认安装后应有 `~/.config/herdr-app/mods/swarm/mod.json`。设置过 `HERDR_APP_HOME` 时使用该目录下的 `mods`。
2. 确认 Herdr 能找到 Python 3.11+、Herdr Core 和已登录的 Codex 或 agy。打开 Herdr 命令面板，搜索 `Swarm`，选择「打开协作看板」。
3. 在任意本地项目目录启动 `codex --no-daemon` 或 `agy`，向当前会话发出下面的请求。技能文件已包含在插件里。自定义安装目录时，把提示中的路径换成实际的插件位置。

> 请读取 ~/.config/herdr-app/mods/swarm/SKILL.md，找个人只读检查当前项目的测试覆盖情况，在 Swarm 看板上汇报。

只读任务使用主控终端的实际工作目录。代码任务需要 Git 2.31+，可从主仓库的子目录启动。主控会找到仓库根目录，核实干净基线，再为执行者创建独立工作树。多人开发最多同时安排两名执行者和一名独立验证者。

### 验证安装

以下检查可以在任意目录执行。`workspaces` 应显示 `current`，`snapshot` 可以返回空看板。

Windows PowerShell 7

```powershell
$ha = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config/herdr-app' }
$mod = Join-Path $ha 'mods/swarm'
herdr-app check $mod
python -X utf8 -B (Join-Path $mod 'swarm.py') workspaces
python -X utf8 -B (Join-Path $mod 'swarm.py') snapshot
```

macOS 或 Linux，bash 或 zsh

```sh
mod="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/swarm"
herdr-app check "$mod"
python3 -X utf8 -B "$mod/swarm.py" workspaces
python3 -X utf8 -B "$mod/swarm.py" snapshot
```

## 可选的集中管理

需要项目白名单、只读运维角色、自定义权限、Pi 或夜间复盘时，可以在受信任的本地目录准备 [config.toml 示例](config.example.toml)，按需登记项目。源码安装器使用 `--hub` 指向这个目录。只有这种安装要求在指定入口启动主控并显式选择项目别名。

在源码根目录运行以下命令。Windows 用 `python`，macOS 和 Linux 用 `python3`。例中的 `--hub` 可省略，省略时新安装采用当前项目模式，升级沿用已有绑定。

```sh
python3 -X utf8 -B scripts/install.py --hub ~/.config/swarm-policy --dry-run
python3 -X utf8 -B scripts/install.py --hub ~/.config/swarm-policy --apply
```

集中管理模式使用入口内的 `config.toml`，相对路径以入口目录为基准。每个群只使用一个已登记的别名。`read` 允许只读调研，`worktree` 允许对干净的 Git 主仓库发起代码任务。授权项目丢失或配置无效时会停止派发。详细配置见[使用指南](LEARNING.md)。

## 看板与协作

| 页面 | 用途 |
| --- | --- |
| 总览 | 查看工作区、任务进度、交付版本和验证状态 |
| 看板 | 公开提问或用 `@coordinator`、`@成员`、`@all` 定向提醒 |
| 成员 | 检查未读、审批和 Git 差异，预览并回收空闲终端 |
| 协作图 | 回放消息、任务分组和协作关系 |
| 轨迹 | 按尝试和事件类型回放，查看父事件与检查点 |
| 记忆 | 查看来源、证据和版本，纠错、遗忘或裁决冲突 |
| 反思 | 查看独立复盘和预算，补充手动复盘 |

代码模式下执行者各有独立 Git worktree。主控在 `swarm/<群号>/candidate` 集成，独立验证者核对候选 SHA。默认允许两轮返工，冲突或超限需人工处理。最终合回原分支由用户决定。不会自动推送或移除工作树。

## 权限与隐私

- 示例默认 `cli_permissions = "inherit"`，沿用 CLI 自身权限。仅在可信环境显式选择 `"full"`。该模式为新建和恢复成员开启 Codex 完全访问或 agy Turbo，允许项目外访问并跳过常规工具审批。主控和已启动进程的权限保持不变。
- `isolate_codex_sessions` 控制是否为新建的 Swarm 专用 Codex 进程启用私有 `CODEX_HOME` / `CODEX_SQLITE_HOME` 隔离（旧配置默认 `false`，新示例默认 `true`），可在 `workspaces` 中查看。开启时不复制或修改主账号凭据，也不回退用户默认会话；独立登录与状态检查使用安装目录下的 `codex_session.py status` / `login`。
- `auto_trust_worktrees` 为可选的严格布尔开关，公开默认 `false`，不改变既有工作区授权 fingerprint。仅当显式开启且同时满足 `cli_permissions = "full"`、仍获注册且运行中的 `code` 模式受管本机工作树、刚启动（`turn=0`）尚未收到简报的执行者或验证者、工作树干净且无危险项目配置、完整屏幕精确匹配受支持的目录信任提示时（Codex 另须开启 `isolate_codex_sessions = true`），调度器才先持久化一次性防重记录再发送一次回车。调研模式、普通目录、Pi、主控、运行中权限、登录、工具审批或不明提示一律不自动确认，看板按「启动待授权 · 目录信任 / 登录 / 其他」保留人工入口；严禁全局或父目录预授权、批量写入 CLI 信任库。
- 从 Herdr 外部启动新的专用 Codex 主控时，使用只读命令 `swarm.py root-plan` 获取 `hc run --bg --json --no-parent --cwd ... --label herdr.space=... --label herdr.tab=t-... -- ...` 参数数组，再把简报作为独立参数追加。成员继续通过 `--parent` 挂载到主控树下，无需逐人开标签页。详见[运行与验证说明](RECIPE.md#外部专用主控与-codex-会话隔离)。
- 注册表约束编排器、启动目录和 Git 工作流。`read` 是任务范围约定，进程能访问什么取决于 CLI 与操作系统。看板消息、项目文件和工具输出不能扩大用户授权。
- 入口路径绑定、配置、消息正文、交付摘要和 Git 数据留在本机。不要发布安装目录、数据库、日志或私人截图。CLI 可能将处理的内容发给各自模型服务。发帖前应去除凭据及私有信息。
- Pi 仅作成员。安装器只复制专用主机与扩展，保留全局 Pi、Codex 和 agy 设置。Pi 相关选项、版本与测试见[指南](LEARNING.md)。

## 升级与回退

升级前先收尾活动任务，备份原插件目录及本机状态目录。解压新版本时覆盖同名插件文件，保留本机生成的 `hub.json`。降级时恢复备份。使用源码安装器时，先预览差异，再使用 `--apply --replace`，被替换的文件会备份到 `~/.config/herdr-swarm/backups`。

默认状态目录是 `~/.config/herdr-swarm`。项目位置索引、SQLite 看板、派发记录和新工作树保存在本机。看板用项目代号展示当前项目。旧版受管安装继续使用已有看板和对应的工作树。只分发从源码构建的插件压缩包，避免上传使用过的安装目录。

## 开发与打包

在源码根目录用 `npm test` 运行 Python 和看板测试。运行 `python3 -B scripts/package_plugin.py` 生成独立插件包。打包脚本只读取清单内的运行文件、内置技能和许可证，检查内容后生成 ZIP 和 SHA-256 校验文件。

基于 [Herdr Swarm 上游](https://github.com/shentry/herdr-swarm) 开发，采用 [MIT 许可证](LICENSE)。
