# Herdr Swarm

[![Cross-platform tests](https://github.com/blastmann/herdr-swarm/actions/workflows/compatibility.yml/badge.svg)](https://github.com/blastmann/herdr-swarm/actions/workflows/compatibility.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

在 Windows、macOS 和 Linux 上，用当前 Herdr 终端中的 Codex 或 Antigravity CLI（agy）组队。主控把任务交给最多两名执行者和一名独立验证者。Pi 可在任何成员席位执行、复盘或验收。大家共用一个消息板，在自己的 Herdr 终端里工作。

本项目是 [shentry/herdr-swarm](https://github.com/shentry/herdr-swarm/tree/743b4d004275737c536389d9c80d315cb6d23206) 的独立 fork。保留原生 GPUI 看板、图标、Python 与 SQLite，增加本地工作区注册、会话绑定、独立工作树、候选集成和按版本验收。保留上游 MIT 许可证。

## 0.5.0

- “找个人查一下”和“发起团队协作”共用看板、投递、轨迹、反思和终端回收。单人只读任务交付后等待主控复核，团队和代码任务继续独立验收。[派发与验收](RECIPE.md#单人只读派发)

- 自动回收空闲成员，支持在成员页预览并确认单人或整群清理。[策略与恢复](LEARNING.md#终端回收)

- 七页原生看板提供事件回放、检查点、记忆纠错和反思。动态专业角色按阶段轮换，仍由当前 Codex 或 agy 会话主控。
- 交互式 Pi 使用本机 Pi SDK。前台默认只统计请求次数，不设上限。升级时保留显式设置的数字上限，删除 `swarm.pi.max_requests_per_swarm` 即可取消。独立夜间复盘由 Core 托管。公开示例默认关闭 Pi 和夜间服务。
- 每个项目有独立证据和知识索引。验收前写入代码候选，验收后才能检索。调研任务只写本机。
- [角色、模型额度、命令、数据流与回退指南](LEARNING.md) · [配置示例](config.example.toml)

## 在三种系统上安装

需要 [Herdr App 与 Core](https://herdr.dev/download/)、Python 3.11+、Git 2.31+，以及至少一个已登录且可从 Herdr 终端启动的交互式 CLI。Codex 需支持 `--no-daemon`。Python 后端只用标准库。Node.js 20+ 用于看板测试，使用 npm 安装的 Codex 还需要相应的 Node 运行环境。

创建一个本地目录，用来保存 Swarm 的 `config.toml` 并启动主控。示例使用与源码仓库同级的 `swarm-controller`，可换成任意本地目录。安装时用 `--hub` 指定它。

### Windows · PowerShell 7

先检查环境和目录，再创建本地配置。已有的配置会保留。系统只有 `py` 时，以下 `python` 可换成 `py -3`。

```powershell
python --version
git --version
hc --version
Test-Path -LiteralPath ./swarm-controller/config.toml
```

```powershell
git clone https://github.com/blastmann/herdr-swarm.git
Set-Location -LiteralPath ./herdr-swarm
if (!(Test-Path -LiteralPath ../swarm-controller)) { New-Item -ItemType Directory -Path ../swarm-controller }
if (!(Test-Path -LiteralPath ../swarm-controller/config.toml)) {
    Copy-Item -LiteralPath config.example.toml -Destination ../swarm-controller/config.toml
}
python -X utf8 -B scripts/install.py --hub ../swarm-controller --dry-run
```

核对预览后安装并验证。

```powershell
python -X utf8 -B scripts/install.py --hub ../swarm-controller --apply
$ha = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config/herdr-app' }
herdr-app check (Join-Path $ha 'mods/swarm')
python -X utf8 -B (Join-Path $ha 'mods/swarm/swarm.py') workspaces
```

### macOS / Linux · zsh 或 bash

```sh
python3 --version
git --version
hc --version
test ! -f ./swarm-controller/config.toml || echo 'Existing registry will be kept'
```

```sh
git clone https://github.com/blastmann/herdr-swarm.git
cd herdr-swarm
mkdir -p ../swarm-controller
test -e ../swarm-controller/config.toml || cp config.example.toml ../swarm-controller/config.toml
python3 -X utf8 -B scripts/install.py --hub ../swarm-controller --dry-run
```

核对预览后安装并验证。如果系统内置 Python 较旧，将所有 `python3` 替换为已安装的 Python 3.11+ 命令。

```sh
python3 -X utf8 -B scripts/install.py --hub ../swarm-controller --apply
ha="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
herdr-app check "$ha/mods/swarm"
python3 -X utf8 -B "$ha/mods/swarm/swarm.py" workspaces
```

如果 Core 的命令名是 `herdr-core`，用它替代上面的 `hc`。安装器会在本地绑定入口、解释器和数据目录。升级现有安装时，继续将 `--hub` 指向原入口目录，以便沿用已有配置和看板记录。移动虚拟环境或更换 Python 后请重新预览和安装。

## 注册第一个项目

在入口目录 `config.toml` 末尾加入实际存在的本地项目。初次体验可以选择刚克隆的源码。

```toml
[workspaces.swarm]
path = '../herdr-swarm'
access = "read"
```

相对路径以入口目录为基准。三种系统都可以使用正斜杠。`read` 只允许调研，`worktree` 还允许在干净的 Git 主仓库上启动代码任务。每群绑定一个别名。多个项目并行时分别打开主控终端。入口若在 Git 仓库内，请忽略入口中的 `config.toml` 和派发过程中生成的本地文件，避免把私有配置与任务数据提交到 Git。

在 Herdr 里进入入口目录，启动 `codex --no-daemon` 或 `agy`，向当前对话发出明确指令。

> 找个人在 swarm 里只读检查派发和回收机制，给出证据，我想在看板上跟踪进度。

如需独立验证，直接说明组队和验收要求。

> 使用 herdr-swarm，在 swarm 发起只读调研。检查消息重复投递的处理，交给另一名成员独立验证，最后汇报依据。

主控按[共享技能](skills/herdr-swarm/SKILL.md)分工、集成和验收。如果 CLI 未自动发现技能，直接让它读取 `~/.agents/skills/herdr-swarm/SKILL.md`。可从命令面板搜索 `Swarm` 打开看板。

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

## 测试、升级与回退

在源码目录运行 `npm test`。测试使用临时项目和真实 Git，不调用模型。CI 在 Windows、macOS（Intel）与 Linux 执行后端测试和看板 VM 测试。在 [Actions](https://github.com/blastmann/herdr-swarm/actions/workflows/compatibility.yml) 选择 Run workflow 可切换到 Apple Silicon（arm64）。真实桌面渲染、已登录 CLI 和交互审批需在本机验证。

升级前结束活动群，备份本地配置、数据及工作树。涉及调度器（`dispatcher.py`）与启动提示识别模块的升级时，必须先结束或停掉旧活动群的调度器进程，避免旧进程驻留导致新策略不生效。先执行同样的 `--dry-run`。只有确认要替换列出的文件时才执行 `--apply --replace`，升级完成后再按需在私有 `config.toml` 中开启 `auto_trust_worktrees = true`。旧文件按相对路径保存在 `~/.config/herdr-swarm/backups`。回退时从对应备份恢复 Mod 和共享技能，或将新装的两个目录移出加载路径。无需停止 Core。详见[运行与验证说明](RECIPE.md)。
