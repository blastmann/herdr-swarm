# Windows、macOS 和 Linux 运行与验证说明

## 从消息到交付

1. `registry.py` 从安装器写入的本机 `hub.json` 定位唯一 homeManager。项目按别名解析，指纹包含规范路径、目录身份、访问级别和全局策略。工作区登记只出现在入口的 `config.toml`。仅在已登记的同一工作区内派发。
2. `swarm.py init --bind-self` 绑定当前 Herdr 根终端。`terminals.py` 核对进程父级、创建时间、成员标签和工作目录。主控和成员在 SQL 中按终端身份摘要绑定，完整地址只在与 Core、原生视图交互时临时使用。
3. `board.py` 将群状态、成员、帖子和每位收件人的投递记录保存到 `~/.config/herdr-swarm/homeManager.sqlite3`。收件人列表在发布时确定，按群和序号查询。发帖不清除未读。`ack` 幂等，只有显式确认才算读过。文档由群内简报、交接和决策生成。
4. `dispatcher.py` 在主控下为每群运行一个不调用模型的进程。Core 事件和 SQLite 提交信号触发调度，定时兜底处理事件丢失。Windows 使用 `msvcrt` 字节锁，macOS 和 Linux 使用 `fcntl.flock`。仅向空闲或已登记等待且轮次吻合的会话发送固定唤醒指令。原帖不拼入终端指令。未知状态、CLI 审批、登录和未确认投递均停止发送。只通过原终端处理确认。
5. `gitflow.py` 从干净的注册仓库创建执行者分支。主控在 `integrate` 时检查每个交付的 HEAD、基线及工作树，再按名字排序合入候选分支。验收绑定候选 SHA。失败时指定返工成员，重新交付和集成后再验收。`complete` 不推送、不合回，也不删除工作树。
6. `main.js` 还支持记录反思、纠错、人工裁决和遗忘。看板可公开发帖、暂停或继续、预览成员、查看差异并回放。创建成员、重新投递、恢复、验收和 Git 操作由绑定的角色执行。SQLite 和派发记录只应保留脱敏内容。

新增工作流及迁移边界见 [0.4 指南](LEARNING.md)。

## 验证与排障

- 在 Windows PowerShell 7 或 macOS / Linux 的 bash、zsh 执行 `npm test`。可用 `PYTHON` 环境变量指定解释器。Python 测试模拟 Core 接口，真实使用临时 Git 仓库和数据库。Node 测试在 VM 中加载 GPUI 视图。安装后还需对安装目录执行 `herdr-app check`。
- 默认目录为 `~/.config/herdr-app` 和 `~/.config/herdr-swarm`。安装时可通过 `HERDR_APP_HOME`、`HERDR_SWARM_HOME` 指定位置。Mod 和后端从安装生成的私有 `hub.json` 读取解释器、入口和数据目录。重绑前检查备份与未完成的群。GUI 启动后须能找到 `hc` 或 `herdr-core`。如果终端能用而看板不能用，请先核对桌面进程的 PATH。
- 拒绝 UNC、目录联接和自行创建的路径重定向。macOS 仅对指向对应 `/private` 目录的系统别名做规范化。项目路径支持中文、空格和当前用户的 `~/` 前缀。
- 真实验收使用单独登记的只读项目，按共享技能执行 `init → add → board → ack → submit → integrate → add verifier → verify → complete`。仅任务明确授权时才启动 CLI，可能消耗额度。
- 主控离线或订阅中断后先检查旧进程，再由新的 homeManager 根终端执行 `takeover`，确认原成员结束且不会重复工作后可用 `revive`。若要彻底放弃，由当前主控显式 `cancel`。未注册项目不可恢复或继续派发。
- 不在活动群运行时更换代码、项目路径或权限。暂停不会撤销现有命令。临时目录、数据库与工作树需在本机保留至人工验收和清理。移除或还原安装文件前先核对分支、备份状态并结束活动群。
