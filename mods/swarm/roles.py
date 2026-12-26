"""Professional roles narrow capabilities. Seats and privileges remain independent."""
import re

from registry import require

READ = ["read", "search"]
WRITE = READ + ["edit", "write", "shell"]
AGENTS = ["codex", "agy", "pi"]
BUILTIN = {
    "coordinator": ("编排和交付", ["planning"], [], ["plan"]),
    "planner": ("拆解目标、风险、验收标准", ["planning"], READ, ["plan"]),
    "architect": ("审查边界和方案取舍", ["planning", "design"], READ, ["decision"]),
    "researcher": ("调查并标明来源与不确定性", ["research", "planning"], READ, ["evidence"]),
    "ops_observer": ("核对已授权的运维对象，仅通过 Herdr 只读检查，先脱敏再展示，禁止改动、重试或触发业务",
                     ["research"], READ + ["hc_read"], ["status", "evidence", "gaps"]),
    "developer": ("实现和修复，提交可复现变更", ["implementation", "rework"], WRITE, ["commit", "tests"]),
    "tester": ("补充测试、核对回归", ["testing", "rework"], WRITE, ["test-report"]),
    "reviewer": ("检查缺陷、安全边界和回归", ["review", "testing", "design"], READ, ["findings"]),
    "verifier": ("独立复核候选与证据", ["acceptance"], READ + ["check"], ["verdict"]),
    "reflector": ("从结构化数据复盘失败和协作", ["reflection", "rework"], [], ["reflection"]),
    "curator": ("提炼证据支持的知识，标记冲突", ["curation", "reflection"], [], ["proposal"]),
}


def options(reg, cfg, opts):
    pi = opts.get("pi", {})
    night = opts.get("review", {})
    require(isinstance(pi, dict) and isinstance(night, dict), "Pi 或夜间复盘配置无效")
    reg.pi_enabled = pi.get("enabled", False)
    reg.nightly = night.get("enabled", False)
    reg.memory = opts.get("memory_enabled", True)
    reg.hooks = opts.get("native_hooks", False)
    require(all(type(x) is bool for x in (reg.pi_enabled, reg.nightly, reg.memory, reg.hooks)), "开关必须是布尔值")
    # An omitted cap leaves metering on. Explicit zero still blocks all requests.
    reg.pi_limit = pi.get("max_requests_per_swarm")
    require(reg.pi_limit is None or (type(reg.pi_limit) is int and 0 <= reg.pi_limit <= 10000),
            "Pi 请求额度无效")
    reg.pi_model = {k:pi.get(k, "") for k in ("provider", "model")}
    require(all(isinstance(x, str) and re.fullmatch(r"[\w./:@+-]{0,160}", x) for x in reg.pi_model.values()),
            "Pi 模型或提供方无效")
    require(bool(reg.pi_model["model"]) == bool(reg.pi_model["provider"]), "请同时指定 Pi 模型和提供方")
    reg.hour = night.get("hour", 22)
    reg.daily = night.get("max_per_day", 3)
    require(type(reg.hour) is int and 0 <= reg.hour <= 23 and type(reg.daily) is int and 1 <= reg.daily <= 3,
            "夜间复盘时间或额度无效")
    if not reg.pi_enabled:
        reg.agents = [a for a in reg.agents if a != "pi"]
    require(not reg.nightly or "pi" in reg.agents, "复盘需启用 Pi 并允许 pi 成员")
    require(set(reg.agents) & {"codex", "agy"}, "至少允许一个主控引擎")
    reg.roles = {}
    for name, (description, stages, tools, deliverables) in BUILTIN.items():
        reg.roles[name] = dict(extends=name, description=description, stages=stages, tools=tools,
                               deliverables=deliverables, agents=AGENTS[:2] if name in ("coordinator","ops_observer") else AGENTS)
    custom = cfg.get("roles", {})
    require(isinstance(custom, dict), "角色配置无效")
    for key, spec in custom.items():
        require(re.fullmatch("[a-z][a-z0-9_-]{0,31}", key) and key not in BUILTIN and isinstance(spec, dict)
                and isinstance(spec.get("extends"), str) and spec["extends"] in BUILTIN
                and spec["extends"] != "coordinator", "自定义角色须派生自内置成员")
        base = reg.roles[spec["extends"]]
        require(spec.keys() <= base.keys(), "未知角色参数")
        role = {**base, **spec}
        require(isinstance(role["description"], str) and 0 < len(role["description"]) <= 300, "职责无效")
        for k in ("tools", "agents", "stages", "deliverables"):
            v = role[k]
            require(isinstance(v,list) and (v or k == "tools") and all(isinstance(x,str) and
                    0 < len(x) <= 80 for x in v) and (k == "deliverables" or set(v) <= set(base[k])),
                    "自定义角色不能提升权限或超出适用阶段")
        reg.roles[key] = role


def select(reg, sw, args):
    role = args.role
    default = "verifier" if role == "verifier" else ("developer" if sw["mode"] == "code" else "researcher")
    key = args.specialty or default
    spec = reg.roles.get(key)
    require(spec and (spec["extends"] == "verifier") == (role == "verifier")
            and key != "coordinator" and args.agent in spec["agents"], "专业角色、席位和引擎不匹配")
    stage = args.stage or spec["stages"][0]
    require(stage in spec["stages"], "角色不适用于该阶段")
    return key, stage, spec


def tools(reg, specialty, mode):
    spec = reg.roles[specialty]
    return [t for t in spec["tools"] if mode == "code" or t in READ]
