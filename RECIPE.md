# Windows、macOS 和 Linux 运行与验证说明

## 单人只读派发

`dispatch` 和团队的 `init` 进入同一个任务库，使用相同的成员、消息、检查点、留痕和调度器。一个主控只同时承担一个活动或暂停任务。旧版任务按团队显示。历史 Markdown 保留在本机，不扫描或导入私有内容。

| 用户意图 | 命令 | 完成条件 |
| --- | --- | --- |
| 委托一人只读检查、调研或审阅 | `dispatch` | 执行者提交，主控依据最新交付版本复核 |
| 明确组队、独立验收或授权改代码 | `init` 与 `assign` | 集成候选、独立验证、主控收尾 |
| 直接提问、主控自行检查、无人巡检 | 无需派发 | 不新建任务 |

先按[共享技能](skills/herdr-swarm/SKILL.md)定位 Python 入口并查询 `workspaces` 和 `snapshot`。每次意图生成一次请求号。同一主控以同号和相同参数再次调用会返回原任务，修改参数会拒绝。遇到异常先读看板和操作记录。启动未确认时核对父级、投递和现场，按需使用 `takeover`、`reconcile`、`revive`，不另启一个执行者。

Windows PowerShell 7，在当前项目的 Herdr 根终端运行。以下示例针对当前项目模式，会启动交互成员并使用模型。集中管理模式须在绑定入口运行并追加 `--workspace-id` 和已授权别名。

```powershell
$ha = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config/herdr-app' }
$sw = Join-Path $ha 'mods/swarm/swarm.py'
$pin = Join-Path $ha 'mods/swarm/hub.json'
$py = if (Test-Path -LiteralPath $pin) {
    (Get-Content -LiteralPath $pin -Raw | ConvertFrom-Json).python
} else {
    (Get-Command python.exe, python3.exe, py.exe -CommandType Application -ErrorAction Ignore | Select-Object -First 1).Source
}
& $py -B -X utf8 $sw workspaces
& $py -B -X utf8 $sw snapshot
```

```powershell
$request = [guid]::NewGuid().ToString('N')
$result = & $py -B -X utf8 $sw dispatch --bind-self --request-id $request --agent agy --goal '只读核对终端回收条件，列出依据和未验证项' | ConvertFrom-Json
if (!$result.ok) { throw $result.error.message }
$sid = $result.data.swarm_id
& $py -B -X utf8 $sw board --swarm $sid
```

执行者读取简报并确认消息后使用 `submit`，看板进入「待主控复核」。主控读完未读、核验结果并 `ack` 后执行 `decide`，明确选择通过或退回，附脱敏依据。每次交付都会生成新版本，旧版本不能审批。通过时才计入已完成。退回同一执行者，超过上限暂停。单人派发不自动确认知识、提升通用记忆或操作 Git。终端回收不删除任务。要撤销未完成任务，由原主控显式取消。

可选运维角色 `ops_observer` 仅可选 agy 或 Codex，工作区必须在入口配置中明确授权为 `path = "."`、`access = "read"`。仅允许受托的只读 Herdr 检查，必须按当地运维规则核对目标并就地脱敏。它不授予额外机器权限，也不改变 CLI 的实际进程权限。

## 外部专用主控与 Codex 会话隔离

已有成员终端通过 `--parent` 和 Swarm 标签直接挂在主控下，Herdr 原生助手视图默认可见，无需逐人开标签页。若要从 Herdr 外部启动新的专用 Codex 主控并让它出现在 Herdr 代理树中，使用只读命令 `root-plan`：

1. **派工前核查**：在目标项目目录（集中管理时使用已绑定入口）从 Herdr 外部（未设置 `HC_TERMINAL_ID`）执行 `workspaces`，核对工作区别名、`codex` 授权与 `isolate_codex_sessions` 开关。若已开启隔离，先运行 `codex_session.py status --json` 核查隔离登录状态；未登录时运行 `codex_session.py login` 完成独立交互登录，不回退普通会话，也不动主账号凭据与全局配置。
2. **只读生成计划**：运行 `swarm.py root-plan`。后端会校验外部调用（拒绝成员、活跃根或伪造 `HC_TERMINAL_ID`）、Codex 授权与启动目录，并按以下规则决定挂载空间与确定性：
   - 仅依据 `herdr-app ls` 本机空间与 `hc get` 可验证入口根目录的唯一匹配选择现有空间，不使用显示名称或焦点。
   - 若无可见窗口或无可见空间，保持 Core 可用：存在唯一已核实的本地根 `herdr.space` 标签时沿用该空间，否则使用由启动目录脱敏计算的稳定专用 Swarm 空间（`s-swarm-...`），存在歧义时同样回退到该专用空间以避免误挂载。
   - 始终生成新的随机 `herdr.tab=t-<32位hex>`，不复用用户标签页。
   - 输出 `data.argv` 末尾不含简报，调用方按独立参数追加，支持含空格与中文路径。
3. **派工后核查**：执行后用 `hc get <address> --json` 核对无父级、`state == "live"`、挂载标签与入口目录，再通过 `snapshot` 跟踪群状态和成员父子树。汇报时去除机器清单与本机路径。

Windows PowerShell 7（外部调用示例）：

```powershell
$ha = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config/herdr-app' }
$sw = Join-Path $ha 'mods/swarm/swarm.py'
$cs = Join-Path $ha 'mods/swarm/codex_session.py'
$pin = Join-Path $ha 'mods/swarm/hub.json'
$py = if (Test-Path -LiteralPath $pin) {
    (Get-Content -LiteralPath $pin -Raw | ConvertFrom-Json).python
} else {
    (Get-Command python.exe, python3.exe, py.exe -CommandType Application -ErrorAction Ignore | Select-Object -First 1).Source
}
$ws = & $py -B -X utf8 $sw workspaces | ConvertFrom-Json
if (!$ws.ok) { throw $ws.error.message }
if ($ws.data.isolate_codex_sessions) {
    $st = & $py -B -X utf8 $cs status --json | ConvertFrom-Json
    if (!$st.ok -or !$st.data.logged_in) {
        throw 'Swarm 专用 Codex 尚未登录，请先运行 codex_session.py login 完成独立交互登录'
    }
}
$plan = & $py -B -X utf8 $sw root-plan | ConvertFrom-Json
if (!$plan.ok) { throw $plan.error.message }
$argv = @($plan.data.argv) + @('只读核查指定项目并汇报证据')
$res = & $argv[0] $argv[1..($argv.Length - 1)] | ConvertFrom-Json
hc get $res.address --json
```

macOS / Linux（外部调用示例）：

```sh
ha="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
sw="$ha/mods/swarm/swarm.py"
cs="$ha/mods/swarm/codex_session.py"
py=python3
if [ -f "$ha/mods/swarm/hub.json" ]; then
    py="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1],encoding="utf-8"))["python"])' "$ha/mods/swarm/hub.json")"
fi
"$py" -B -X utf8 "$sw" workspaces | "$py" -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("ok") else 1)' || exit 1
if "$py" -B -X utf8 "$sw" workspaces | "$py" -c 'import json,sys; sys.exit(0 if json.load(sys.stdin)["data"].get("isolate_codex_sessions") else 1)'; then
    "$py" -B -X utf8 "$cs" status --json | "$py" -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("ok") and d.get("data",{}).get("logged_in") else 1)' || { echo "Swarm 专用 Codex 尚未登录，请先运行 codex_session.py login 完成独立交互登录" >&2; exit 1; }
fi
"$py" -B -X utf8 "$sw" root-plan
```

## 从消息到交付

1. 默认由 `registry.py` 记录已核实的当前项目，后续从本机私有索引读取。集中管理模式通过 `hub.json` 定位入口。项目按别名解析，指纹包含规范路径、目录身份、访问级别和全局策略。工作区登记只出现在入口的 `config.toml`。仅在同一获准工作区内派发。
2. `swarm.py init --bind-self` 绑定当前 Herdr 根终端。`terminals.py` 核对进程父级、创建时间、成员标签和工作目录。主控和成员在 SQL 中按终端身份摘要绑定，完整地址只在与 Core、原生视图交互时临时使用。
3. `board.py` 将群状态、成员、帖子和每位收件人的投递记录保存到本机的 SQLite 看板数据库。收件人列表在发布时确定，按群和序号查询。发帖不清除未读。`ack` 幂等，只有显式确认才算读过。文档由群内简报、交接和决策生成。
4. `dispatcher.py` 在主控下为每群运行一个不调用模型的进程。Core 事件和 SQLite 提交信号触发调度，定时兜底处理事件丢失。Windows 使用 `msvcrt` 字节锁，macOS 和 Linux 使用 `fcntl.flock`。仅向空闲或已登记等待且轮次吻合的会话发送固定唤醒指令。原帖不拼入终端指令。当且仅当显式开启 `auto_trust_worktrees = true`、具备 `cli_permissions = "full"`（Codex 还须 `isolate_codex_sessions = true`）、仍获注册的 `code` 模式干净受管工作树且无危险项目配置、成员刚启动（`turn=0`）未投递且当前完整屏幕经纯函数 `startup_prompt.classify` 严格匹配受支持的目录信任提示时，调度器才先记录一次性持久化防重再发送一次回车；不自动处理调研、普通目录、Pi、主控、登录、工具审批或运行中确认，也不修改全局信任配置。未知状态、CLI 审批、登录和未确认投递均停止发送，并在看板显示「启动待授权 · 目录信任 / 登录 / 其他」或「运行中待确认」，只通过原终端人工处理。
5. `gitflow.py` 从干净的注册仓库创建执行者分支。主控在 `integrate` 时检查每个交付的 HEAD、基线及工作树，再按名字排序合入候选分支。验收绑定候选 SHA。失败时指定返工成员，重新交付和集成后再验收。`complete` 不推送、不合回，也不删除工作树。
6. `main.js` 还支持记录反思、纠错、人工裁决和遗忘。看板可公开发帖、暂停或继续、预览成员、查看差异并回放。创建成员、重新投递、恢复、验收和 Git 操作由绑定的角色执行。SQLite 和派发记录只应保留脱敏内容。

新增工作流及迁移边界见 [0.4 指南](LEARNING.md)。

## 验证与排障

- 在 Windows PowerShell 7 或 macOS / Linux 的 bash、zsh 执行 `npm test`。可用 `PYTHON` 环境变量指定解释器。Python 测试模拟 Core 接口，真实使用临时 Git 仓库和数据库。Node 测试在 VM 中加载 GPUI 视图。安装后还需对安装目录执行 `herdr-app check`。
- 默认目录为 `~/.config/herdr-app` 和 `~/.config/herdr-swarm`。安装时可通过 `HERDR_APP_HOME`、`HERDR_SWARM_HOME` 指定位置。直接解压的插件使用系统 Python 和默认数据目录。源码安装器另外保存本机解释器、数据目录和可选的入口绑定。重绑前检查备份与未完成的群。GUI 启动后须能找到 `hc` 或 `herdr-core`。如果终端能用而看板不能用，请先核对桌面进程的 PATH。
- 拒绝 UNC、目录联接和自行创建的路径重定向。macOS 仅对指向对应 `/private` 目录的系统别名做规范化。项目路径支持中文、空格和当前用户的 `~/` 前缀。
- 真实验收使用单独登记的只读项目，按共享技能执行 `init → add → board → ack → submit → integrate → add verifier → verify → complete`。仅任务明确授权时才启动 CLI，可能消耗额度。
- 主控离线或订阅中断后先检查旧进程，再由在同一项目或受管入口启动的新 Herdr 根终端执行 `takeover`，确认原成员结束且不会重复工作后可用 `revive`。若要彻底放弃，由当前主控显式 `cancel`。集中管理模式下撤销登记的项目不可恢复或继续派发。
- 不在活动群运行时更换代码、项目路径或权限。涉及调度器与 `startup_prompt.py` 升级时，必须先结束活动群让旧调度器退出，再执行 `--dry-run` 与 `--apply --replace`；活动中的旧调度器不会自动热重载新代码。需要启用 `auto_trust_worktrees = true` 时，应在完成升级与验证后于私有 `config.toml` 中显式开启，任何未满足严格条件的提示仍由人工在原终端处理。暂停不会撤销现有命令。临时目录、数据库与工作树需在本机保留至人工验收和清理。移除或还原安装文件前先核对分支、备份状态并结束活动群。
