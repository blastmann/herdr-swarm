# 0.4 使用指南

在 Herdr 根终端使用 Codex 或 agy，先向当前会话说明项目、目标和授权范围。例如注册了只读项目 `demo` 时可以这样说。

> 发起 Swarm，在 demo 做只读调研。Pi 担任研究员，检查重试策略和测试缺口，agy 独立验证。把结论、证据和待复查项留在看板。

操作前按 [README](README.md) 安装。命令中的 `ID` 指 init 返回的 Swarm ID，数字指本地记录编号。下文省略统一的 Python 前缀。

## 只读检查

Windows PowerShell 7，Python 3.11+。Pi 可选，建议 Node.js 24 和已配置的 Pi 1.10.0。Pi 接口可能随版本变化。

```powershell
$ha = if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME '.config/herdr-app' }
$sw = Join-Path $ha 'mods/swarm/swarm.py'
$pin = Join-Path $ha 'mods/swarm/hub.json'
$py = if (Test-Path -LiteralPath $pin) {
    (Get-Content -LiteralPath $pin -Raw | ConvertFrom-Json).python
} else {
    (Get-Command python.exe, python3.exe, py.exe -CommandType Application -ErrorAction Ignore | Select-Object -First 1).Source
}
& $py -X utf8 -B $sw doctor
& $py -X utf8 -B $sw roles
& $py -X utf8 -B $sw review status
& $py -X utf8 -B $sw review preview
```

macOS 和 Linux，bash 或 zsh，Python 3.11+

```sh
sw="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/swarm/swarm.py"
python3 -X utf8 -B "$sw" doctor
python3 -X utf8 -B "$sw" roles
python3 -X utf8 -B "$sw" review status
python3 -X utf8 -B "$sw" review preview
```

`doctor` 只加载 SDK 并检查所需接口，不会发起推理或验证订阅。支持托管安装及 npm 安装，通过 PATH 查找可用 Pi。若 SDK 缺失、配置的模型不可用或工具集不匹配，主机停止。使用 `npm run test:pi` 在仓库中运行模拟模型测试。`npm test` 覆盖 Python、Git 和界面，无需 Pi。

## 启用和分工

本节适用于启用集中管理的安装。先备份私有 `config.toml`。参照[示例](config.example.toml)修改已有节，避免重复定义。把 `pi` 加到 `swarm.allowed_agents`，同时修改 `swarm.pi.enabled = true`。默认沿用本机 Pi 模型。需要覆盖时同时指定 `provider` 与 `model`。Codex 和 agy 的 `cli_permissions` 与 Pi 额度独立。

| 专业角色 | 主要工作 | Pi 的工具上限 |
| --- | --- | --- |
| coordinator | 规划、调度、集成、交付 | 禁止使用 Pi |
| planner、architect、researcher、reviewer | 计划、边界、来源和审阅 | 读文件、搜索、看板 |
| developer、tester | 实现或补测试 | 代码模式可编辑、写入和执行命令，调研模式只读 |
| verifier | 独立核对候选及证据 | 读、搜索、执行已注册检查和看板 |
| reflector、curator | 复盘和整理建议 | 仅专用看板工具，读取结构化摘要 |

自定义角色用 `[roles.backend]` 等节继承内置角色。`description` 和 `deliverables` 说明职责与产物，`agents`、`tools`、`stages` 只能收窄。Pi 通过 SDK 加载专用扩展，使用内存会话与精简终端界面。禁用自动发现、MCP、项目提示文件和扩展重载。Shell 仍有当前系统用户的权限。Codex 和 agy 由自身权限机制与任务简报约束。整个编排器不提供操作系统沙箱。

1. `init --bind-self --workspace-id demo --mode research --goal 检查重试` 后，用 `assign --swarm ID --name api --agent pi --task retries --specialty researcher --stage research --brief 核对重试与失败条件` 派发。`add` 仍兼容旧工作流。最多两名执行者和一名独立验证者。
2. 读取 `board --swarm ID`，按消息序号 `ack`，交付使用 `submit`。需要换人时成员先 `park` 并结束本轮。主控用 `handoff --swarm ID --name api --summary 已核对现状` 释放席位，替补使用相同 task 和新名字。原终端继续保留，旧席位不能再操作消息板。
3. `integrate --swarm ID` 后分配 `assign --swarm ID --agent pi --role verifier --name verifier --brief 独立复核`。代码候选和各实现者分支隔离。注册的 `[workspaces.demo.checks]` 中每个键都要通过 `check --swarm ID --key tests`。检查直接执行配置的参数数组，只保留结果。只登记可信命令，避免脚本含凭据或部署行为。
4. 前台 Pi 默认不限请求次数。省略 `[swarm.pi]` 下的 `max_requests_per_swarm` 即可。升级自 0.4.4 时，已有数字上限继续生效，删除该项可取消上限。显式设为 0 会阻止请求。`doctor` 的 `pi_request_limit` 和 `budget --swarm ID` 的 `limit` 在不限次数时为 `null`。逻辑请求仍在发送前计数，工具续轮、压缩、重试、换人和分叉共用统计。供应商费用和限流仍适用。已因旧额度暂停的成员需由主控核实后执行 `unblock --swarm ID --name api`。此设置不影响夜间复盘。

## 终端回收

每群现有的 Core 调度器负责本群回收，不另装系统任务。仅处理由本群启动、仍绑定原主控的执行者或验证者。不会回收主控、独立复盘服务或其他会话。主控程序退出时由 Core 通过父子终端关系清理子进程。查询暂时失败时不会据此认定某个进程是孤儿。

| 事件 | 默认行为 |
| --- | --- |
| 完成交付 | 从群完成与成员最后一次状态变更中较晚的时间算起，空闲 5 分钟后检查 |
| 取消或归档 | 立即检查本群空闲成员 |
| 成员交接、分叉 | 立即检查退役席位 |
| 暂停 | 保留 30 分钟，恢复时取消等待中的回收 |
| 工作中、待授权、投递不明 | 保留终端。待状态确认后复查 |

在 `config.toml` 的 `[swarm.recycle]` 中可按分钟调整 `completed_minutes` 和 `paused_minutes`，允许 0 到 10080。设 `enabled = false` 可关闭调度器的自动回收，手动入口仍可用。Core 的父子退出规则独立生效。调度器会响应状态事件，并为已暂停或结束的群每 15 秒复查。升级前启动的旧调度器不会自行加载新代码，旧归档群可由原主控手动清理。

在「成员」页使用「回收成员」或「清理空闲终端」，核对名字和跳过原因后确认。活跃群中的在岗成员须先 `park` 并确认未读。CLI 由原主控执行 `reap --swarm ID` 只读预览，回收单个成员加 `--name api`。确认后在相同参数后追加 `--apply --ticket 预览返回值`，有效期 60 秒。状态、轮次、父级、标签或绑定变化均会阻止关停。按原有规则，终端程序退出后保留 Core 历史、SQLite 记录、分支和工作树。未结束的群恢复到 active 后可用 `revive --swarm ID --name api` 启动新成员，读交接和未读消息。原进程里的草稿和未保存上下文无法恢复。

Core 的关停接口不支持原子条件检查。调度器会锁定群操作、阻断投递，并在调用前再次校验状态。直接在终端输入的草稿和最后一次检查后的接管仍可能无法检测，人工长期接管前应先关闭自动回收。若回收中断，先核实实际终端状态。预览中有 pending 操作号时使用 `reconcile` 核实，已归档或已完成的群也可核实回收。结果不明的终端不会自动重试，必要时通过原主控指定成员重新预览。

## 轨迹和接手

- `trace --swarm ID --attempt 1 --after 0` 读取事件，按返回的末尾编号翻页。看板保留最近 500 条供交互回放，完整记录留在本机。工具轨迹只存分类和结果。原生钩子默认关闭，启用 `swarm.native_hooks` 后，可在 Codex 或 agy 的工具执行后钩子中将事件 JSON 从 stdin 交给 `hook --swarm ID`，只读取 tool_name、toolName 和 success。不自动修改全局钩子。不记录隐藏推理。
- `checkpoint --swarm ID --summary 完成边界检查` 固定任务、已读游标、记忆版本和 Git 引用。先 park 并核实未确认消息。`resume --swarm ID --id 1` 核对租约与基线并返回接手摘要，保留当前进度，不会撤销已发生操作。当前主控已退出时先 `takeover`。
- `fork --swarm ID --id 1` 在同一群开启新尝试并封存旧席位。代码分支带 `-a2` 等后缀，沿用检查点的代码，排除未经最终确认的知识。旧消息可通过回放查看，原尝试不会继续投递。主控按检查点重组成员。未提交文件、进程内对话和外部副作用不属于快照。
- 外部操作中断后先核对实际分支、终端与投递状态，再由主控 `reconcile --swarm ID --id 1 --summary 核对结论` 标记已查。此命令不会重放操作。合并冲突、权限变更或不确定结果交人工。

## 记忆与反思

`reflect --swarm ID --summary 复盘结论` 记录反思，停滞、返工及收尾也会生成记录。用 `memory propose --swarm ID --title 边界用例 --body 空输入必须覆盖 --evidence 12` 提议知识。证据编号指同项目有效事件。默认类型 lesson，另支持 architecture、convention、decision、playbook。相同标题修订和权限关键词命中时先由用户在看板裁决。冲突检测依赖稳定编号、同名标题及关键词，不能识别所有语义冲突。

仅独立验证者可在验收前 `memory confirm --swarm ID --id 1`。项目知识先暂存，代码模式同时写入候选的 `.swarm/MEMORY.md` 和分类 Markdown。以返回的新 SHA 复跑检查、验收和交付。返工需重新确认。最终验收和收尾通过后才进入检索。调研本身不写项目。后续代码候选会携带已确认知识。Git 导入的条目只作为待复核资料。遗忘删除本机检索正文并保留审计记录，不能改写已有 Git、备份或模型服务记录。

`memory search --swarm ID --query 回归` 使用词项与中文单字、双字索引，按匹配、项目及时间排序，最多 8 条，按 4000 UTF-8 字节做保守预算。可临时关闭 `swarm.memory_enabled` 对照运行，比较同一任务的检查结果、返工数、引用事件与请求次数。两个独立通过的任务出现相同协作模式后，才会生成本机通用提示。只共享固定模板，禁止将项目文本或路径复制到通用库。敏感判断以人工复核为准。

## 夜间服务与回滚

启用 Pi 后将 `swarm.review.enabled` 设为 true。`review preview` 按当前时刻计算，22 点前返回零。使用上述平台的 Python 前缀执行 `review start`，由 Core 运行独立的 `swarm-review` 终端。无需系统计划任务。服务按本地时间每晚 22 点检查，错过时间只在当日补跑。近 7 天有新增收尾轨迹的授权项目才有资格，跳过进行中或暂停的项目。优先安排最久未复盘的项目。每项目每日最多一次，同一系统用户下的所有入口合计最多三次，预留后失败也计次。看板显示当前状态库的已预留数。不同系统用户不共享账本。

夜间仅发送固定事件序列、计数、热点频次和测试文件统计，不发路径、原始消息、提交内容或差异。无工具、无会话保存。模型建议留在本机等待独立复核。调用可能产生费用。改回 `enabled = false` 后服务在下次检查时退出，已开始的请求可能已计费。

升级前备份配置并核对暂停群。安装器备份被覆盖文件，旧数据库首次写入前生成带 `pre-04-` 前缀的 SQLite 备份。旧暂停群只在明确恢复时更换调度器。回滚前停用复盘，等待工作结束，备份现有数据库和工作树，再从安装备份还原旧文件与配置。若需要退到旧数据库，先保留新版状态及 WAL，确认所有相关进程已退出，只还原同一次备份。不要重启 Core 或直接覆盖活动数据库。

## 设计依据

分工与进度检查参考 [Anthropic 工程实践](https://www.anthropic.com/engineering/multi-agent-research-system) 和 [Magentic-One](https://www.microsoft.com/en-us/research/blog/magentic-one-a-generalist-multi-agent-system-for-solving-complex-tasks/)。本地检查点和跨任务记忆借鉴 [LangGraph 持久化](https://docs.langchain.com/oss/python/langgraph/persistence)。复盘与独立整理参考 [Reflexion](https://arxiv.org/abs/2303.11366) 和 [ACE](https://arxiv.org/abs/2510.04618)。工具采集基于 [Pi 扩展接口](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)。这些方案提供设计思路，效果仍需用实际项目验证。
