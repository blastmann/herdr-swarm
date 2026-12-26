import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const sourcePath = fileURLToPath(new URL("../mods/swarm/main.js", import.meta.url));
const source = readFileSync(sourcePath, "utf8");
const transformed =
  source
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\r?\n/gm, "")
    .replace("export default class SwarmPanel", "class SwarmPanel") + "\nSwarmPanel;";

let elements = [];
let paintedPaths = [];

function element(tag = "div") {
  const state = { tag, children: [], id: null };
  const proxy = new Proxy(state, {
    get(target, prop) {
      if (prop === "when") return (cond, fn) => (cond ? fn(proxy) || proxy : proxy);
      if (prop === "child") return child => { if (child != null) target.children.push(child); return proxy; };
      if (prop === "children") return list => { if (Array.isArray(list)) target.children.push(...list.filter(x => x != null)); return proxy; };
      if (prop === "id") return id => { target.id = id; return proxy; };
      if (prop === "on_click") return fn => { target.click = fn; return proxy; };
      if (prop === "range_style") return fn => { fn(element("range")); return proxy; };
      return () => proxy;
    },
  });
  elements.push(state);
  return proxy;
}

function makePathBuilder(kind, strokeWidth = 0) {
  const ops = [];
  const builder = {
    move_to(x, y) { ops.push(["move_to", x, y]); return builder; },
    line_to(x, y) { ops.push(["line_to", x, y]); return builder; },
    curve_to(tx, ty, cx, cy) { ops.push(["curve_to", tx, ty, cx, cy]); return builder; },
    cubic_bezier_to(...args) { ops.push(["cubic", ...args]); return builder; },
    arc_to(...args) { ops.push(["arc", ...args]); return builder; },
    add_polygon(pts, closed = true) { ops.push(["polygon", pts.length, closed]); return builder; },
    close() { ops.push(["close"]); return builder; },
    dash_array(vals) { ops.push(["dash", vals]); return builder; },
    build() { return { kind, strokeWidth, ops }; },
  };
  return builder;
}

function makeInputState(opts = {}) {
  let val = opts.value ?? "";
  const handlers = {};
  return {
    value: () => val,
    set_value: next => { val = String(next ?? ""); },
    on: (ev, cb) => { handlers[ev] = cb; return true; },
    focus() {},
    blur() {},
    release: () => true,
  };
}

function makeSliderState(opts = {}) {
  let val = opts.value ?? opts.min ?? 0;
  const handlers = {};
  return {
    value: () => val,
    set_value: next => { val = next; },
    min_value: () => opts.min ?? 0,
    max_value: () => opts.max ?? 100,
    step_value: () => opts.step ?? 1,
    on: (ev, cb) => { handlers[ev] = cb; return true; },
    release: () => true,
  };
}

let inCheck = true;
const executions = [];
const actions = [];
const labels = () => elements.flatMap(e => e.children.filter(x => typeof x === "string")).join("\n");
const find = id => elements.find(e => e.id === id);
let mockTerminals = [];
let mockPanes = [];
let mockResponse = {
  code: 0,
  stdout: JSON.stringify({ ok: true, data: { swarms: [], active: null, installed_agents: [] } }),
  stderr: "",
};

const rootLayout = {
  id: "root",
  children: [{ id: "panel", hidden: true, children: [{ id: "panel-body", active: "files", children: [{ id: "swarm" }] }] }],
};

const fakeWindow = {
  paint_path(path, color) {
    paintedPaths.push({ path, color });
    return element("path");
  },
};

const sandbox = {
  View: class {},
  div: () => element("div"),
  svg: () => element("svg"),
  image: () => element("image"),
  PathBuilder: {
    fill: () => makePathBuilder("fill"),
    stroke: w => makePathBuilder("stroke", w),
  },
  h_flex: () => element("h_flex"),
  v_flex: () => element("v_flex"),
  InputState: { new: makeInputState },
  Input: { new: () => element("Input") },
  TextareaState: { new: makeInputState },
  Textarea: { new: () => element("Textarea") },
  TextView: { markdown: (_id, body) => element("TextView").child(body) },
  ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
  SliderState: { new: makeSliderState },
  Slider: { new: () => element("Slider") },
  SliderTrack: { new: () => element("SliderTrack") },
  SliderIndicator: { new: () => element("SliderIndicator") },
  SliderThumb: { new: () => element("SliderThumb") },
  checking: () => inCheck,
  spaces: () => [{ id: "sp-1", active: true, folder: "/repo", tabs: [{ id: "tb-1", active: true }] }],
  liveAgents: () => [{ address: "t10", space: "sp-1", app: "claude-code", status: "idle", focused: true, program: { name: "Claude Code", icon: "icons/claude.svg" } }],
  panes: () => mockPanes,
  terminals: () => mockTerminals,
  theme: () => new Proxy({}, { get: (_t, prop) => (prop === "background" || prop === "surface" ? "#0e1013" : "#223344") }),
  settings: () => ({ zoom: 1 }),
  exec: async (command, args, options) => {
    executions.push({ command, args, options });
    return mockResponse;
  },
  home: () => "/Users/test",
  appHome: () => "/Users/test/.config/herdr-app",
  readTextFile: async () => null,
  run(command, args) { actions.push([command, args]); },
  layout: () => rootLayout,
  herdrWindow: () => ({ visible: true, platform: "windows" }),
  props: () => ({}),
  closeOverlay() {},
  nextCommand: () => new Promise(() => {}),
  watchFolder: () => Object.assign(new Promise(() => {}), { cancel() {} }),
  window: fakeWindow,
};
sandbox.globalThis = sandbox;

const SwarmPanel = vm.runInNewContext(transformed, sandbox, { filename: sourcePath });

// 1. Check mode MUST produce zero exec calls, zero timers, zero background spawns
const checkCx = {
  focus_handle: () => ({ focus() {} }),
  notify() {},
  spawn() { throw new Error("check mode must not spawn background tasks"); },
  timer: {
    every() { throw new Error("check mode must not start polling timers"); },
    after() {},
  },
};

const view = new SwarmPanel();
view.init({}, checkCx);
assert.equal(executions.length, 0, "herdr-app check must have zero side effects");
elements = [];
assert.doesNotThrow(() => view.render());
assert(find("empty-swarm") && !find("empty-create-swarm"));
assert.match(labels(), /homeManager 主控 Skill/);

// 2. Render active heterogeneous swarm across Overview, Board, Members, Graph (Hive + Mentions + Replay) & Drawers
mockTerminals = [
  { address: "t10", state: "live", status: "idle", program: { name: "Claude Code", icon: "icons/claude.svg", tint: false } },
  { address: "t11", state: "live", status: "working", program: { name: "Pi", icon: "icons/pi.svg", tint: true } },
  { address: "t12", state: "live", status: "blocked", program: { name: "Antigravity", icon: "icons/antigravity.svg", tint: false } },
];
const nowSec = Math.floor(Date.now() / 1000);
view.detail = {
  swarm: {
    swarm_id: "sw-demo1234",
    workspace_id: "demo-project",
    candidate_sha: "abc123456789def",
    review_status: "review",
    reason: "需要确认",
    space_id: "sp-1",
    title: "ChemGrid Enterprise Refactor",
    goal: "Implement heterogeneous architecture.\nRun E2E scenarios, package deliverables, and pass verification gate.",
    root_cwd: "/repo",
    status: "active",
    post_count: 2,
  },
  members: [
    { name: "coordinator", role: "coordinator", agent_key: "claude", agent_label: "Claude Code", terminal_address: "t10", workspace_mode: "inherit", lifecycle: "active", state: "waiting", last_post_seq: 1, last_summary: "Assigned slices", unread_mentions: 0 },
    { name: "api-worker", role: "worker", agent_key: "pi", agent_label: "Pi", terminal_address: "t11", workspace_mode: "worktree", branch: "swarm/demo/api-worker", thread_id: "e2e-slice", lifecycle: "active", state: "working", last_post_seq: 2, last_summary: "Updating routes", unread_mentions: 0 },
    { name: "verifier", role: "verifier", agent_key: "antigravity", agent_label: "Antigravity", terminal_address: "t12", workspace_mode: "inherit", thread_id: "verify-gate", lifecycle: "active", state: "waiting", last_post_seq: 0, last_summary: "Reviewing", unread_mentions: 1 },
  ],
  posts: [
    { seq: 1, sender: "coordinator", kind: "brief", recipients: ["api-worker"], expanded_recipients: ["api-worker"], body: "@api-worker Build routes with `make test`", created_at: nowSec - 90 },
    { seq: 2, sender: "api-worker", kind: "post", recipients: ["verifier"], expanded_recipients: ["verifier"], body: "@verifier Ready for #1 test run", created_at: nowSec - 15 },
  ],
  edges: [{ from: "coordinator", to: "api-worker", count: 1, last_seq: 1 }, { from: "api-worker", to: "verifier", count: 1, last_seq: 2 }],
  threads: [
    { id: "e2e-slice", title: "E2E scenarios & API", description: "Build routes and E2E verification", members: ["api-worker"], tasks: [{ id: "t1", thread_id: "e2e-slice", title: "Routes", member: "api-worker", status: "done", completed_seq: 2 }], done_count: 1, total_count: 1, status: "done" },
    { id: "verify-gate", title: "Final release verification gate", description: "Run make test and verify", members: ["verifier"], tasks: [{ id: "t2", thread_id: "verify-gate", title: "Gate", member: "verifier", status: "in_progress", completed_seq: 0 }], done_count: 0, total_count: 1, status: "active" },
  ],
  tasks: [
    { id: "t1", thread_id: "e2e-slice", title: "Routes", member: "api-worker", status: "done", completed_seq: 2 },
    { id: "t2", thread_id: "verify-gate", title: "Gate", member: "verifier", status: "in_progress", completed_seq: 0 },
  ],
  task_summary: { done: 1, total: 2 },
  docs: {
    dir: "/repo/.herdr-swarm",
    context_md: "# Shared Context\nAPI contracts here.",
    decisions_md: "# Decisions\n- Use JWT",
    index_md: "# Index",
    handoffs: [{ member: "api-worker", filename: "handoffs/api-worker.md", content: "# Handoff @api-worker\nRoutes done." }],
  },
};

// Overview tab (default)
elements = [];
assert.doesNotThrow(() => view.render());
assert(elements.some(e => e.id === "overview-goal-card"), "Overview GOAL card rendered");
assert(elements.some(e => e.id === "overview-tasks-toggle"), "Overview tasks accordion rendered");
assert(elements.some(e => e.id === "overview-thread-e2e-slice"), "Overview thread card rendered");
assert(elements.some(e => e.id === "team-card-coordinator"), "Overview Coordinator Queen Bee card rendered");
assert(elements.some(e => e.id === "jump-blocked-verifier"), "live blocked status triggers approval banner");
assert.match(labels(), /demo-project[\s\S]*abc123456789[\s\S]*验证中[\s\S]*需要确认/);

// Board tab + search filtering
view.tab = "board";
elements = [];
assert.doesNotThrow(() => view.render());
assert(elements.some(e => e.id === "post-1") && elements.some(e => e.id === "post-2"), "Board posts rendered");
view.searchQuery = "make test";
elements = [];
assert.doesNotThrow(() => view.render());
assert(elements.some(e => e.id === "post-1") && !elements.some(e => e.id === "post-2"), "Board live search filters posts");
view.searchQuery = "";

// Members tab
view.tab = "members";
elements = [];
assert.doesNotThrow(() => view.render());
assert(elements.some(e => e.id === "mem-card-api-worker"), "Members card rendered");

// Graph tab: Hive honeycomb mode (renders hex polygons + arrows via window.paint_path)
view.tab = "graph";
view.graphMode = "hive";
view.width = 760;
elements = [];
paintedPaths = [];
assert.doesNotThrow(() => view.render());
assert(elements.some(e => e.id === "hive-canvas"), "Hive canvas rendered");
assert(elements.some(e => e.id === "hive-hex-coordinator"), "Coordinator Queen Bee hex rendered");
assert(elements.some(e => e.id === "hive-hex-e2e-slice"), "Thread hex rendered");
assert(paintedPaths.length >= 6, `Hive vector hexagons painted via PathBuilder (got ${paintedPaths.length})`);

// Graph tab: Mentions mode + Replay scrubbing (#1 hides future edge #2)
view.graphMode = "mentions";
view.replaySeq = 1;
elements = [];
paintedPaths = [];
assert.doesNotThrow(() => view.render());
assert(elements.some(e => e.id === "mentions-canvas"), "Mentions canvas rendered");
assert(elements.some(e => e.id === "edge-coordinator-api-worker"), "Replay #1 shows edge 1");
assert(!elements.some(e => e.id === "edge-api-worker-verifier"), "Replay #1 hides future edge 2");
assert(paintedPaths.length >= 2, "Mentions vector edge + arrowhead painted");

// Only read-only drawers remain.
for (const dr of ["diff", "docs"]) {
  view.drawer = dr;
  view.diffSnapshot = { name: "api-worker", cwd: "/wt", branch: "swarm/demo/api-worker", status: "M src/a.ts", diff: "+ok" };
  elements = [];
  assert.doesNotThrow(() => view.render(), `drawer ${dr} must render cleanly`);
  assert(elements.some(e => e.id === `drawer-${dr}`), `drawer-${dr} rendered`);
  assert(!find("btn-append-doc"));
}
view.drawer = null;
view.replaySeq = null;
view.tab = "overview";

// 3. Hidden embedded side-panel skips timer polling while visible overlay polls
inCheck = false;
const spawned = [];
const timers = [];
const liveCx = {
  focus_handle: () => ({ focus() {} }),
  notify() {},
  spawn(fn) { spawned.push(fn); },
  timer: { every(_ms, fn) { timers.push(fn); }, after() {} },
};
const hiddenEmbedded = new SwarmPanel();
hiddenEmbedded.init({}, liveCx);
hiddenEmbedded.busy = false;
const beforeHidden = spawned.length;
timers[0](liveCx);
assert.equal(spawned.length, beforeHidden, "hidden side panel must not poll on timer");

const visibleOverlay = new SwarmPanel();
visibleOverlay.init({ overlay: "ov-1" }, liveCx);
visibleOverlay.busy = false;
const beforeOverlay = spawned.length;
timers[1](liveCx);
assert.equal(spawned.length, beforeOverlay + 1, "visible overlay refreshes on timer");

sandbox.herdrWindow = () => ({ visible: false, platform: "windows" });
visibleOverlay.busy = false;
timers[1](liveCx);
assert.equal(spawned.length, beforeOverlay + 1);
sandbox.herdrWindow = () => ({ visible: true, platform: "windows" });

// Run only explicitly queued requests. Watch and command loops never touch a real host.
const response = data => ({ code: 0, stdout: JSON.stringify({ ok: true, data }) });
const summaries = ["A", "B"].map(id => ({ swarm_id: id, workspace_id: "project-" + id, title: "测试群" }));
function snapshot(id) {
  const active = structuredClone(view.detail);
  Object.assign(active.swarm, summaries.find(s => s.swarm_id === id));
  Object.assign(active.members[0], { state: "blocked", delivery_error: "待授权或启动未就绪" });
  return response({ active, swarms: summaries, workspaces: [{ id: "project-A", access: "read" }] });
}
const start = (options = {}) => {
  const panel = new SwarmPanel();
  const index = spawned.length;
  panel.init({ overlay: "test", ...options }, liveCx);
  return [panel, spawned[index]];
};
const lastArgs = () => Array.from(executions.at(-1).args).slice(4);
const draw = panel => { elements = []; panel.render(); };
sandbox.props = () => ({ swarm: "B" });
const [bound, loadBound] = start({ swarm: "A", python: "ignored" });
mockResponse = snapshot("B");
await loadBound(liveCx);
assert.equal(executions.at(-1).command, "python3.exe");
assert.deepEqual(Array.from(executions.at(-1).args), [
  "-X", "utf8", "-B", sandbox.appHome() + "/mods/swarm/swarm.py", "snapshot", "--swarm", "B",
]);
bound.selectSwarm("A", liveCx);
assert.equal(bound.selectedSwarmId, "B");
draw(bound);
assert(!find("swarm-switcher"));
assert.match(labels(), /启动待授权/);
assert.equal(actions.length, 0);
find("jump-blocked-coordinator").click({}, liveCx);
assert.equal(actions.length, 1);
assert.equal(actions[0][0], "terminal.peek");
assert.equal(actions[0][1].terminal, "t10");
bound.detail.members[0].delivery_error = "运行中待确认，请人工核对命令与范围";
bound.detail.swarm.launch_permissions = "full";
bound.detail.members[1].argv = ["--dangerously-skip-permissions"];
draw(bound);
assert.match(labels(), /运行中待确认/);
assert.match(labels(), /新成员 · 完全访问，免工具审批/);
assert.doesNotMatch(labels(), /启动待授权/);
assert.equal(actions.length, 1);
mockTerminals[1].status = "unrecognized";
bound.tab = "members";
bound.hoveredMember = "api-worker";
draw(bound);
assert.match(labels(), /状态未知/);
assert.match(labels(), /完全访问/);
assert.doesNotMatch(labels(), /t10|t11|t12|\/repo/);
assert(find("act-diff-api-worker") && find("act-keep-api-worker") && find("act-at-api-worker"));
assert(!elements.some(e => /^(act-(steer|kill|revive|switch)|quick-add|quick-complete|hdr-new|hdr-add)/.test(e.id)));
mockResponse = snapshot("A");
bound.refresh(liveCx);
await spawned.at(-1)(liveCx);
assert.equal(bound.detail, null, "a mismatched response must not replace a bound swarm");

sandbox.props = () => ({});
sandbox.herdrWindow = () => ({ visible: true, platform: "linux" });
const [manual, loadManual] = start();
await loadManual(liveCx);
assert.equal(executions.at(-1).command, "python3");
assert.deepEqual(lastArgs(), ["snapshot"]);
draw(manual);
assert(find("sw-pill-B"));
manual.refresh(liveCx);
let resolveOld;
mockResponse = new Promise(resolve => { resolveOld = resolve; });
const oldRequest = spawned.at(-1)(liveCx);
manual.postInput.set_value("仅限 A");
find("sw-pill-B").click({}, liveCx);
assert.equal(manual.detail, null);
assert.equal(manual.postInput.value(), "");
mockResponse = snapshot("B");
await spawned.at(-1)(liveCx);
resolveOld(snapshot("A"));
await oldRequest;
assert.equal(manual.detail.swarm.swarm_id, "B");
assert.deepEqual(lastArgs(), ["snapshot", "--swarm", "B"]);

const count = spawned.length;
manual.setSwarmStatus("completed", liveCx);
assert.equal(spawned.length, count);
for (const status of ["paused", "active"]) {
  manual.setSwarmStatus(status, liveCx);
  await spawned.at(-1)(liveCx);
  assert.deepEqual(lastArgs(), ["set", "--swarm", "B", "--status", status]);
  await spawned.at(-1)(liveCx);
}
manual.postInput.set_value("@all 公开干预");
manual.submitBoardPost(liveCx);
await spawned.at(-1)(liveCx);
assert.deepEqual(lastArgs(), ["post", "--swarm", "B", "--from", "user", "--body", "@all 公开干预"]);
await spawned.at(-1)(liveCx);
manual.memberAction("diff", manual.enrichedMembers()[1], liveCx);
mockResponse = new Promise(resolve => { resolveOld = resolve; });
const oldDiff = spawned.at(-1)(liveCx);
assert.deepEqual(lastArgs(), ["diff", "--swarm", "B", "--member", "api-worker"]);
manual.selectSwarm("A", liveCx);
resolveOld(response({ diff: "+old" }));
await oldDiff;
assert.equal(manual.drawer, null);
assert.equal(manual.busy, true);
mockResponse = snapshot("A");
await spawned.at(-1)(liveCx);
assert.equal(manual.detail.swarm.swarm_id, "A");
manual.memberAction("diff", manual.enrichedMembers()[1], liveCx);
mockResponse = response({ cwd: "/repo/private", status: "M file", diff: "+visible\n+C:\\Users\\private\\file" });
await spawned.at(-1)(liveCx);
draw(manual);
assert(find("drawer-diff"));
assert.match(labels(), /visible/);
assert.doesNotMatch(labels(), /private/);
mockResponse = { code: 1, stdout: "", stderr: "private" };
manual.refresh(liveCx);
await spawned.at(-1)(liveCx);
draw(manual);
assert(!find("drawer-diff"));
assert.doesNotMatch(labels(), /private/);
// 0.4 journal pages run entirely against the fake host.
const [journal, loadJournal] = start();
mockResponse = snapshot("A");
await loadJournal(liveCx);
journal.width = 300;
const click = id => {
  assert(find(id)?.click, "missing control " + id);
  find(id).click({}, liveCx);
  draw(journal);
};
const key = key => {
  journal.handleKey({ key }, { ...liveCx, stop_propagation() {} });
  draw(journal);
};
draw(journal);
for (const tab of ["trace", "memory", "reflection"]) {
  click("tab-btn-" + tab);
  assert.match(labels(), /暂无.*记录/);
  assert(!find("reflection-reflect"));
}

const updated = JSON.parse(snapshot("A").stdout).data;
Object.assign(updated.active.members[1], {
  specialty: "接口工程师", stage: "集成", task_id: "api-17", budget_paused: true,
});
Object.assign(updated.active.swarm, {
  attempt: 2, budget: { used: 3, limit: 4 },
  events: [
    { id: 11, attempt: 1, kind: "task", actor: "worker", summary: "首次构建", created_at: nowSec },
    { id: 14, attempt: 2, kind: "task", actor: "worker", summary: "再次构建", task_id: "api-17", parent_id: 11 },
    { id: 19, attempt: 2, kind: "test", actor: "verifier", summary: "验证成功" },
  ],
  checkpoints: [
    { id: 7, attempt: 1, event_id: 11, summary: "编译前", sha: "abcde" },
    { id: 8, attempt: 1, event_id: 10, summary: "旧快照" },
  ],
  memories: [
    { id: 3, kind: "fact", scope: "team", status: "verified", title: "规范", body: "原文" },
    { id: 9, kind: "permission", scope: "project", status: "human", title: "授权",
      body: "核对范围", evidence: [{ event: 14 }, "/repo/private"], author: "worker", verifier: "reviewer" },
  ],
  reflections: [{ id: 1, kind: "night", status: "done", summary: "复盘结论", evidence: "构建日志" }],
  review: { enabled: true, hour: 0, used: 0, limit: 2 },
});
async function reloadJournal() {
  mockResponse = response(updated);
  journal.refresh(liveCx);
  await spawned.at(-1)(liveCx);
  draw(journal);
}
await reloadJournal();
for (const page of ["1", "3"]) {
  key(page);
  assert.match(labels(), /Pi 配额 · 已用 3 \/ 4/);
  assert.match(labels(), /接口工程师 · 集成 · 任务 api-17 · Pi 配额暂停/);
}
updated.active.swarm.budget = { used: 25, limit: null };
updated.active.members[1].budget_paused = false;
await reloadJournal();
assert.match(labels(), /Pi 请求 · 25 次 · 不限次数/);
assert.doesNotMatch(labels(), /Pi 配额暂停/);
const beforeJournal = executions.length;
key("5");
click("trace-attempt-2");
click("trace-kind-1");
assert(find("trace-row-14") && !find("trace-row-11") && !find("trace-row-19"));
assert.match(labels(), /父事件 #11/);
click("trace-checkpoint-7");
assert.match(labels(), /abcde[\s\S]*仅主控[\s\S]*fork[\s\S]*resume/);
assert.equal(journal.journalRows().current.id, 11);
click("trace-checkpoint-8");
assert.match(labels(), /当前快照未包含/);
click("trace-attempt-0");
click("trace-first");
assert(find("trace-row-11") && !find("trace-row-14"), "replay hides later events");
key("down");
assert.equal(journal.journalRows().current.id, 14);
assert(find("trace-row-14") && !find("trace-row-19"));
key("k");
assert.equal(journal.journalRows().current.id, 11);
click("trace-latest");
assert.equal(journal.journalRows().current.id, 19);
await assert.rejects(journal.command(["fork"]), /操作不可用/);
await assert.rejects(journal.command(["resume"]), /操作不可用/);
await assert.rejects(journal.command(["memory", "other"]), /操作不可用/);
key("6");
assert.match(labels(), /来源 worker · 核验 reviewer[\s\S]*event.*14/);
assert.doesNotMatch(labels(), /private/);
click("memory-approve");
click("journal-cancel");
click("memory-row-3");
assert(!find("memory-approve"));
click("memory-forget");
key("escape");
assert(!find("journal-submit"));
assert.equal(executions.length, beforeJournal);
click("memory-row-9");
click("memory-approve");
const staleConfirm = find("journal-submit").click;
updated.active.swarm.memories[1].status = "verified";
await reloadJournal();
assert(!find("journal-submit"));
const beforeStale = spawned.length;
staleConfirm({}, liveCx);
assert.equal(spawned.length, beforeStale);
updated.active.swarm.memories[1].status = "human";
await reloadJournal();
async function confirmJournal(id, expected, text = "") {
  const before = spawned.length;
  click(id);
  assert.equal(spawned.length, before);
  if (text) {
    click("journal-submit");
    assert.equal(spawned.length, before, "empty edits cannot be sent");
    journal.journalInput.set_value(text);
  }
  click("journal-submit");
  assert.equal(spawned.length, before + 1);
  await spawned.at(-1)(liveCx);
  assert.deepEqual(lastArgs(), expected);
  await spawned.at(-1)(liveCx);
  assert.deepEqual(lastArgs(), ["snapshot", "--swarm", "A"]);
  draw(journal);
  assert(!find("journal-submit"));
}
await confirmJournal("memory-approve", ["memory", "approve", "--swarm", "A", "--id", "9"]);
const literal = '修订 "正文" ; $(echo test) & |';
await confirmJournal("memory-correct", ["memory", "correct", "--swarm", "A", "--id", "9", "--body", literal], literal);
await confirmJournal("memory-forget", ["memory", "forget", "--swarm", "A", "--id", "9"]);
assert.equal(journal.journal.memory.id, null);
click("memory-row-3");
updated.active.swarm.memories = Array.from({ length: 20 }, (_, i) => ({
  id: i + 100, kind: "fact", title: "记录 " + i, status: "verified",
}));
await reloadJournal();
assert.match(labels(), /当前快照未包含/);
click("memory-latest");
assert(find("memory-row-119") && !find("memory-row-100"));
click("memory-first");
assert(find("memory-row-100") && !find("memory-row-119"));
click("memory-correct");
journal.journalInput.set_value("待验");
await reloadJournal();
assert.equal(journal.journalInput.value(), "待验");
click("journal-cancel");
key("7");
assert.match(labels(), /夜间复盘 · 已启用 · 00:00[\s\S]*已用 0 \/ 2[\s\S]*复盘结论[\s\S]*构建日志/);
await confirmJournal("reflection-reflect", ["reflect", "--swarm", "A", "--summary", literal], literal);
await confirmJournal("reflection-reflect", ["reflect", "--swarm", "A", "--summary=--help"], "--help");
click("reflection-reflect");
journal.journalInput.set_value("仅限 A");
journal.selectSwarm("B", liveCx);
assert.equal(journal.journalInput.value(), "");
assert.equal(journal.pendingEdit, null);
mockResponse = snapshot("B");
await spawned.at(-1)(liveCx);

// Reap requests only run against the fake host, including delayed responses.
const [recycler, loadRecycler] = start();
const recycleSnapshot = JSON.parse(snapshot("A").stdout).data;
recycleSnapshot.active.swarm.recycle = { enabled: true, completed_minutes: 5, paused_minutes: 30 };
mockResponse = response(recycleSnapshot);
await loadRecycler(liveCx);
recycler.switchTab("members", liveCx);
recycler.hoveredMember = "api-worker";
draw(recycler);
assert.match(labels(), /自动回收.*5 分钟.*30 分钟/);
assert.match(labels(), /revive/);
assert(!find("act-reap-coordinator"));
const hostActions = actions.length;
const reapCx = { ...liveCx, stop_propagation() {} };
const press = id => {
  assert(find(id)?.click, "missing control " + id);
  find(id).click({}, reapCx);
  draw(recycler);
};
const finishReap = async (reply, args) => {
  mockResponse = reply;
  await spawned.at(-1)(liveCx);
  assert.deepEqual(lastArgs(), args);
  draw(recycler);
};
const groupArgs = ["reap", "--swarm", "A"];
const oneArgs = [...groupArgs, "--name", "api-worker"];
const preview = { ticket: "test-ticket", eligible: ["api-worker"], reclaimed: [],
  skipped: [{ name: "verifier", reason: "仍在工作" }] };
const applyArgs = ["--apply", "--ticket", preview.ticket];
press("reap-all");
await finishReap(response(preview), groupArgs);
assert.match(labels(), /待回收.*@api-worker/);
assert.match(labels(), /@verifier.*仍在工作/);
assert(!labels().includes(preview.ticket));
const canceled = find("reap-confirm").click;
const beforeCancel = spawned.length;
press("reap-cancel");
canceled({}, reapCx);
assert.equal(spawned.length, beforeCancel);

for (const invalid of [{ eligible: [] }, { ticket: " " }, { eligible: ["coordinator"] }]) {
  press("reap-all");
  await finishReap(response({ ...preview, ...invalid }), groupArgs);
  assert(!find("reap-confirm"));
  if (find("reap-cancel")) press("reap-cancel");
}
press("act-reap-api-worker");
await finishReap(response({ ...preview, eligible: ["verifier"] }), oneArgs);
assert(!find("reap-confirm"));
press("act-reap-api-worker");
await finishReap(response(preview), oneArgs);
const staleReap = find("reap-confirm").click;
recycler.refresh(liveCx);
const whileRefreshing = spawned.length;
staleReap({}, reapCx);
assert.equal(spawned.length, whileRefreshing);
recycleSnapshot.active.members[1].terminal_address = "t13";
await finishReap(response(recycleSnapshot), ["snapshot", "--swarm", "A"]);
staleReap({}, reapCx);
assert.equal(spawned.length, whileRefreshing);
assert(!find("reap-confirm"));

press("act-reap-api-worker");
await finishReap(response(preview), oneArgs);
const confirmOnce = find("reap-confirm").click;
const beforeApply = spawned.length;
press("reap-confirm");
confirmOnce({}, reapCx);
assert.equal(spawned.length, beforeApply + 1);
await finishReap({ code: 1, stdout: '{"ok":false}' }, [...oneArgs, ...applyArgs]);
assert.match(labels(), /过期/);
confirmOnce({}, reapCx);
assert.equal(spawned.length, beforeApply + 1);

press("reap-all");
await finishReap(response(preview), groupArgs);
press("reap-confirm");
await finishReap(response({ ...preview, reclaimed: ["api-worker"] }), [...groupArgs, ...applyArgs]);
Object.assign(recycleSnapshot.active.members[1], { lifecycle: "stopped", delivery_error: "终端已回收，继续工作请用 revive" });
await finishReap(response(recycleSnapshot), ["snapshot", "--swarm", "A"]);
assert.match(labels(), /已回收.*@api-worker/);
recycler.foldedRetired = false;
press("reap-cancel");
assert.equal(recycler.enrichedMembers()[1].state, "stopped");
assert.match(labels(), /终端已回收，继续工作请用 revive/);
assert(!find("act-reap-api-worker"));
assert.equal(actions.length, hostActions);

press("reap-all");
mockResponse = new Promise(resolve => { resolveOld = resolve; });
const latePreview = spawned.at(-1)(liveCx);
recycler.selectSwarm("B", liveCx);
recycler.selectSwarm("A", liveCx);
resolveOld(response(preview));
await latePreview;
assert.equal(recycler.busy, true);
await finishReap(snapshot("A"), ["snapshot", "--swarm", "A"]);
assert(!find("reap-confirm"));
assert(find("reap-all"));
assert(!labels().includes("自动回收"));
press("reap-all");
await finishReap(response(preview), groupArgs);
const otherTab = find("reap-confirm").click;
recycler.switchTab("overview", liveCx);
recycler.switchTab("members", liveCx);
const afterSwitch = spawned.length;
otherTab({}, reapCx);
assert.equal(spawned.length, afterSwitch);
draw(recycler);
press("reap-all");
await finishReap(response(preview), groupArgs);
press("reap-confirm");
const beforeDispatch = executions.length;
recycler.detail.swarm.status = "paused";
await spawned.at(-1)(liveCx);
assert.equal(executions.length, beforeDispatch);
assert.equal(recycler.busy, false);
Object.assign(recycler.detail.members[1], { lifecycle: "stopped", delivery_error: "启动未确认" });
assert.equal(recycler.enrichedMembers()[1].state, "blocked");

const watches = [];
sandbox.watchFolder = path => {
  watches.push(path);
  return Promise.resolve(watches.length === 1 ? ["pulse.json"] : []);
};
const beforeWatch = spawned.length;
await spawned[0](liveCx);
assert.equal(watches[0], sandbox.home() + "/.config/herdr-swarm/events");
assert.equal(spawned.length, beforeWatch, "hidden event watch cannot refresh");
assert(!executions.some(e => e.args.some(a => ["--dispatch", "--cwd", "--space"].includes(a))));
for (const [platform, python, state_dir] of [
  ["macos", "/opt/test path/bin/python3.12", "/private/tmp/测试 state"],
  ["linux", "/opt/测试/bin/python", "/tmp/team state"],
  ["windows", "D:\\Python test\\python.exe", "D:\\测试 data"],
]) {
  sandbox.herdrWindow = () => ({visible:true,platform});
  sandbox.readTextFile = async path => {
    assert.equal(path, sandbox.appHome() + "/mods/swarm/hub.json");
    return JSON.stringify({python, state_dir});
  };
  const panel = new SwarmPanel();
  mockResponse = snapshot("A");
  await panel.command(["snapshot"]);
  assert.equal(executions.at(-1).command, python);
  assert.equal((await panel.installation()).events, state_dir + "/events");
}
sandbox.readTextFile = async () => JSON.stringify({python:"relative.exe"});
await assert.rejects(new SwarmPanel().command(["snapshot"]), /Python/);
// 4. Unified dispatch & team UI: workflow distinction, awaiting_controller consistency, no code/verify prompts for dispatch
elements = [];
const emptyView = new SwarmPanel();
inCheck = true;
emptyView.init({}, checkCx);
emptyView.render();
assert(find("empty-swarm") && !find("empty-create-swarm"));
assert.match(labels(), /找个人检查/);
inCheck = false;

const dispatchSwarms = [
  { swarm_id: "D1", workspace_id: "proj-doc", title: "检查发布说明", workflow: "dispatch", review_status: "awaiting_controller", status: "active", post_count: 2 },
  { swarm_id: "D2", workspace_id: "proj-doc", title: "核对权限清单", workflow: "dispatch", review_status: "accepted", status: "completed", post_count: 3 },
  { swarm_id: "D3", workspace_id: "proj-doc", title: "复查配置项", workflow: "dispatch", review_status: "rework", status: "active", post_count: 4 },
  { swarm_id: "D4", workspace_id: "proj-doc", title: "暂停中的检查", workflow: "dispatch", review_status: "pending", status: "paused", post_count: 1 },
  { swarm_id: "T1", workspace_id: "proj-app", title: "标准团队任务", workflow: "team", review_status: "review", candidate_sha: "deadbeef1234", status: "active", post_count: 5 },
  { swarm_id: "L1", workspace_id: "proj-legacy", title: "历史旧群", status: "active", post_count: 1 },
];

function dispatchSnapshot(id, overrides = {}) {
  const item = dispatchSwarms.find(s => s.swarm_id === id);
  const isDisp = item.workflow === "dispatch";
  const taskStatus = overrides.taskStatus ?? (item.review_status === "awaiting_controller" ? "awaiting_controller" : item.review_status === "accepted" ? "done" : "in_progress");
  const active = {
    swarm: {
      swarm_id: item.swarm_id,
      workspace_id: item.workspace_id,
      title: item.title,
      goal: isDisp ? "只读检查目标文件并提交结论。" : "多成员开发并验证。",
      status: item.status,
      post_count: item.post_count,
      candidate_sha: overrides.candidate_sha ?? (isDisp ? "should-not-show-sha" : item.candidate_sha || ""),
      ...(overrides.omitSwarmWorkflow ? {} : { workflow: item.workflow, review_status: item.review_status }),
    },
    members: [
      { name: "coordinator", role: "coordinator", agent_key: "claude", agent_label: "Claude Code", terminal_address: "t10", workspace_mode: "inherit", lifecycle: "active", state: "waiting", last_post_seq: 1, last_summary: "已派发", unread_mentions: 0 },
      { name: "checker", role: "worker", agent_key: "pi", agent_label: "Pi", terminal_address: "t11", workspace_mode: isDisp ? "inherit" : "worktree", branch: "swarm/demo/checker", thread_id: "check-slice", lifecycle: "active", state: "waiting", last_post_seq: 2, last_summary: "已交付检查结论", unread_mentions: 0 },
    ],
    posts: [
      { seq: 1, sender: "coordinator", kind: "brief", recipients: ["checker"], expanded_recipients: ["checker"], body: "@checker 检查文档", created_at: nowSec - 60 },
      { seq: 2, sender: "checker", kind: "handoff", recipients: ["coordinator"], expanded_recipients: ["coordinator"], body: "@coordinator 检查完成，请主控复核", created_at: nowSec - 10 },
    ],
    edges: [{ from: "coordinator", to: "checker", count: 1, last_seq: 1 }, { from: "checker", to: "coordinator", count: 1, last_seq: 2 }],
    threads: [
      {
        id: "check-slice",
        title: "文档检查",
        description: "检查变更与说明一致性",
        members: ["checker"],
        tasks: [{ id: "tk-1", thread_id: "check-slice", title: "核对发布说明", member: "checker", status: taskStatus, completed_seq: 2 }],
        done_count: taskStatus === "done" ? 1 : 0,
        total_count: 1,
        status: taskStatus === "done" ? "done" : "active",
      },
    ],
    tasks: [{ id: "tk-1", thread_id: "check-slice", title: "核对发布说明", member: "checker", status: taskStatus, completed_seq: 2 }],
    // Intentionally pass stale done: 1 when awaiting_controller to verify UI never treats awaiting_controller as done
    task_summary: { done: 1, total: 1 },
    docs: { context_md: "# Context", decisions_md: "", index_md: "", handoffs: [] },
  };
  return response({
    active,
    activeSwarm: {
      swarm_id: item.swarm_id,
      workflow: item.workflow,
      review_status: item.review_status,
      candidate_sha: overrides.candidate_sha ?? (isDisp ? "should-not-show-sha" : item.candidate_sha || ""),
    },
    swarms: dispatchSwarms,
    workspaces: [{ id: "proj-doc", access: "read" }],
  });
}

sandbox.readTextFile = async () => null;
sandbox.herdrWindow = () => ({ visible: true, platform: "windows" });
sandbox.props = () => ({});
const [unified, loadUnified] = start();
// Load D1 via activeSwarm fallback fields to verify activeSwarm merge
mockResponse = dispatchSnapshot("D1", { omitSwarmWorkflow: true });
await loadUnified(liveCx);
draw(unified);

// Switcher distinguishes dispatch vs team and shows statuses
assert(find("sw-pill-D1") && find("sw-pill-D2") && find("sw-pill-D3") && find("sw-pill-D4") && find("sw-pill-T1") && find("sw-pill-L1"));
const d1OverviewLabels = labels();
assert.match(d1OverviewLabels, /单人派发/);
assert.match(d1OverviewLabels, /单人只读派发/);
assert.match(d1OverviewLabels, /待主控复核/);
assert.match(d1OverviewLabels, /0 \/ 1[\s\S]*项任务已完成[\s\S]*1 项待主控复核/);
assert.match(d1OverviewLabels, /0\/1/);
assert(!find("candidate-status"), "dispatch must not show candidate commit / independent verification status");
assert.doesNotMatch(d1OverviewLabels, /候选提交|交付版本|should-not-show|验证 ·/);
assert(!elements.some(e => /^(btn-accept|btn-verify|btn-approve-review|hdr-start|hdr-create)/.test(e.id || "")));

// Expand tasks & thread card in Overview: awaiting_controller must show 待主控复核, no branch tag in dispatch
find("overview-tasks-toggle").click({}, liveCx);
find("overview-thread-check-slice").children[0].click({}, liveCx);
draw(unified);
assert(find("overview-task-tk-1"));
assert.match(labels(), /核对发布说明[\s\S]*待主控复核/);
assert.doesNotMatch(labels(), /swarm\/demo\/checker/);

// Hive graph consistency: awaiting_controller is NOT green/done and count matches 0 / 1
unified.switchTab("graph", liveCx);
unified.graphMode = "hive";
unified.width = 760;
elements = [];
paintedPaths = [];
unified.render();
assert.match(labels(), /0 \/ 1 已完成[\s\S]*待主控复核 1/);
assert.match(labels(), /0\/1 · 待复核/);
assert(!paintedPaths.some(p => p.color === "#77be6b" || p.color === "#161b17"), "awaiting_controller hex must not paint green done state");
find("hive-hex-check-slice").click({}, liveCx);
draw(unified);
assert.match(labels(), /文档检查 \(0\/1 · 待主控复核\)/);

// Replaying a completed task must use the review state at the chosen message.
const savedDetail = unified.detail;
unified.detail = {
  ...savedDetail,
  swarm: { ...savedDetail.swarm, review_status: "accepted",
    review_steps: [
      { seq: 2, status: "awaiting_controller" }, { seq: 4, status: "in_progress" },
      { seq: 5, status: "awaiting_controller" }, { seq: 6, status: "done" },
    ] },
  posts: Array.from({length: 6}, (_, i) => ({seq: i+1, sender: "checker", kind: "post", body: "context"})),
};
for (const [seq, awaiting, done] of [[1,0,0],[2,1,0],[3,1,0],[4,0,0],[5,1,0],[6,0,1]]) {
  unified.replaySeq = seq;
  const snapshot = unified.computeGraphSnapshot(unified.enrichedMembers());
  assert.equal(snapshot.awaitingTotal, awaiting);
  assert.equal(snapshot.doneTotal, done);
}
unified.replaySeq = null;
unified.detail = savedDetail;

// Members tab in dispatch: no Diff button, no branch badge, no 工作树 prompt, reap & post still work
unified.switchTab("members", liveCx);
unified.hoveredMember = "checker";
draw(unified);
assert(!find("act-diff-checker"), "dispatch member must not show Diff action");
assert(find("act-reap-checker") && find("act-at-checker") && find("act-handoff-checker") && find("reap-all"));
assert.doesNotMatch(labels(), /分支 ·|工作树|集成提交/);
assert.match(labels(), /revive/);

// Board tab in dispatch: filter chip uses 交付 / 完成 and posting works
unified.switchTab("board", liveCx);
unified.showFilterBar = true;
draw(unified);
assert.match(labels(), /交付 \/ 完成/);
assert.doesNotMatch(labels(), /验证 \/ 完成/);
unified.postInput.set_value("@checker 补充结论");
unified.submitBoardPost(liveCx);
await spawned.at(-1)(liveCx);
assert.deepEqual(lastArgs(), ["post", "--swarm", "D1", "--from", "user", "--body", "@checker 补充结论"]);
mockResponse = dispatchSnapshot("D1");
await spawned.at(-1)(liveCx);

// Switch to D2 (accepted): overview and graph both show 1 / 1 done and 已复核
find("sw-pill-D2").click({}, liveCx);
mockResponse = dispatchSnapshot("D2");
await spawned.at(-1)(liveCx);
unified.switchTab("overview", liveCx);
draw(unified);
assert.match(labels(), /已复核/);
assert.match(labels(), /主控复核已通过/);
assert.match(labels(), /1 \/ 1[\s\S]*项任务已完成/);
assert(!find("overview-tasks-awaiting"));

// Switch to D3 (rework) and D4 (paused)
find("sw-pill-D3").click({}, liveCx);
mockResponse = dispatchSnapshot("D3");
await spawned.at(-1)(liveCx);
draw(unified);
assert.match(labels(), /已退回/);

find("sw-pill-D4").click({}, liveCx);
mockResponse = dispatchSnapshot("D4");
await spawned.at(-1)(liveCx);
draw(unified);
assert(find("hdr-paused-pill"));
assert.match(labels(), /已暂停/);

// Switch to L1 (legacy without workflow): defaults to team and shows candidate-status
find("sw-pill-L1").click({}, liveCx);
mockResponse = dispatchSnapshot("L1");
await spawned.at(-1)(liveCx);
draw(unified);
assert(find("candidate-status"));
assert.match(labels(), /团队/);
assert.match(labels(), /候选提交/);

console.log("GPUI Swarm VM tests passed");
