import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  RAW_NODE,
  TEXT_SCALE_PRESETS,
  FONT_WEIGHT_PRESETS,
  parseLengthPx,
  parseColor,
  relativeLuminance,
  collectTextRuns,
  collectControls,
  findTextScaleControls,
  findUnboundedHorizontalScrollBars,
  isSubstantiveText,
  formatRunSample,
} from "./legibility_helpers.mjs";

const sourcePath = fileURLToPath(new URL("../mods/swarm/main.js", import.meta.url));
const source = readFileSync(sourcePath, "utf8");
const transformed =
  source
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\r?\n/gm, "")
    .replace("export default class SwarmPanel", "class SwarmPanel") + "\nSwarmPanel;";

let elements = [];
let paintedPaths = [];

function element(tag = "div") {
  const state = { tag, children: [], id: null, style: {}, tooltip: null };
  const proxy = new Proxy(state, {
    get(target, prop) {
      if (prop === RAW_NODE) return target;
      if (prop === "when") return (cond, fn) => (cond ? fn(proxy) || proxy : proxy);
      if (prop === "child") return child => { if (child != null) target.children.push(child); return proxy; };
      if (prop === "children") return list => { if (Array.isArray(list)) target.children.push(...list.filter(x => x != null)); return proxy; };
      if (prop === "id") return id => { target.id = id; return proxy; };
      if (prop === "on_click") return fn => { target.click = fn; return proxy; };
      if (prop === "range_style") return fn => { fn(element("range")); return proxy; };
      if (prop === "tooltip") return text => { target.tooltip = String(text ?? ""); return proxy; };
      if (prop === "text_size") return val => { const px = parseLengthPx(val); if (px != null) target.style.fontSize = px; return proxy; };
      if (prop in TEXT_SCALE_PRESETS) return () => { target.style.fontSize = TEXT_SCALE_PRESETS[prop]; return proxy; };
      if (prop in FONT_WEIGHT_PRESETS) return () => { target.style.fontWeight = FONT_WEIGHT_PRESETS[prop]; return proxy; };
      if (prop === "font_weight") return val => { const w = Number(val); if (Number.isFinite(w)) target.style.fontWeight = w; return proxy; };
      if (prop === "line_height") return val => { const px = parseLengthPx(val); if (px != null) target.style.lineHeight = px; return proxy; };
      if (prop === "text_color") return val => { if (typeof val === "string") target.style.textColor = val; return proxy; };
      if (prop === "bg") return val => { if (typeof val === "string") target.style.bg = val; return proxy; };
      if (prop === "opacity") return val => { const op = Number(val); if (Number.isFinite(op)) target.style.opacity = op; return proxy; };
      if (prop === "truncate") return () => { target.style.truncate = true; return proxy; };
      if (prop === "whitespace_nowrap") return () => { target.style.nowrap = true; return proxy; };
      if (prop === "whitespace_normal") return () => { target.style.nowrap = false; return proxy; };
      if (prop === "flex_wrap" || prop === "flex_wrap_reverse") return () => { target.style.flexWrap = true; return proxy; };
      if (prop === "flex_nowrap") return () => { target.style.flexWrap = false; return proxy; };
      if (prop === "overflow_x_scroll" || prop === "overflow_x_scrollbar") return () => { target.style.scrollX = true; return proxy; };
      if (prop === "overflow_y_scroll" || prop === "overflow_y_scrollbar") return () => { target.style.scrollY = true; return proxy; };
      if (prop === "overflow_hidden" || prop === "overflow_x_hidden") return () => { target.style.overflowHidden = true; return proxy; };
      if (prop === "h") return val => { const px = parseLengthPx(val); if (px != null) target.style.h = px; return proxy; };
      if (prop === "max_h") return val => { const px = parseLengthPx(val); if (px != null) target.style.maxH = px; return proxy; };
      if (prop === "flex_1") return () => { target.style.flex1 = true; return proxy; };
      if (prop === "flex_none") return () => { target.style.flexNone = true; return proxy; };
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
let currentTheme = null;
const defaultTheme = new Proxy({}, { get: (_t, prop) => (prop === "background" || prop === "surface" ? "#0e1013" : "#223344") });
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
  theme: () => currentTheme || defaultTheme,
  settings: () => ({ zoom: 1 }),
  exec: async (command, args, options) => {
    if (args[0] === "-I") return {code: command === "python.exe" ? 1 : 0};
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
const pii = ["sample@" + "sample.invalid", "token=" + "private", [10, 1, 2, 3].join(".")];
for (const example of pii) {
  assert(!sandbox.displayText(example).includes(example), "do not display private values");
}
elements = [];
assert.doesNotThrow(() => view.render());
assert(find("empty-swarm") && !find("empty-create-swarm"));
assert.match(labels(), /主控使用 herdr-swarm 技能/);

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
for (const reason of [
  "启动待授权 · 目录信任，请人工核对工作区",
  "启动待授权 · 登录，请人工完成登录",
  "启动待授权 · 其他，请人工核对终端提示",
]) {
  bound.detail.members[0].delivery_error = reason;
  bound.tab = "overview";
  draw(bound);
  assert(labels().includes(reason), `banner should display specific startup approval reason: ${reason}`);
  assert(find("jump-blocked-coordinator"), "banner should keep jump-blocked button");
  bound.tab = "members";
  draw(bound);
  assert(labels().includes(`待处理 · ${reason}`), `member card should display specific startup approval reason: ${reason}`);
}
bound.detail.members[0].delivery_error = "启动待授权 · 目录信任 /Users/private/wt t10";
bound.tab = "overview";
draw(bound);
assert.match(labels(), /启动待授权 · 目录信任 \[路径已隐藏\]/);
assert.doesNotMatch(labels(), /private|t10/);
assert(find("jump-blocked-coordinator"));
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

// 4.5 Overview information hierarchy, switcher expansion, delivered vs verified distinction & replay/reflection isolation
{
  // Task switcher expand/collapse when > 2 swarms
  assert(find("swarm-switcher-toggle"), "switcher toggle appears when multiple swarms exist");
  find("swarm-switcher-toggle").click({}, liveCx);
  draw(unified);
  assert.equal(unified.switcherExpanded, true);
  assert.match(labels(), /切换任务 · 共 6 项/);
  find("swarm-switcher-toggle").click({}, liveCx);
  draw(unified);
  assert.equal(unified.switcherExpanded, false);

  const [ovPanel, loadOv] = start();
  const baseOv = {
    swarm: {
      swarm_id: "sw-ov-1",
      workspace_id: "proj-ov",
      title: "总览优先级与交付验收测试",
      goal: "验证总览焦点区能明确区分已交付与已验收，且不混入历史复盘。",
      workflow: "team",
      mode: "code",
      status: "active",
      review_status: "review",
      candidate_sha: "11223344556677889900aabbccddeeff11223344",
      reason: "",
      post_count: 2,
      reflections: [
        { id: 99, kind: "close", status: "done", summary: "历史复盘不应混入当前总览焦点", evidence: "旧证据" },
      ],
    },
    members: [
      { name: "coordinator", role: "coordinator", agent_key: "codex", agent_label: "Codex", terminal_address: "t20", workspace_mode: "inherit", lifecycle: "active", state: "waiting", submitted: "", last_post_seq: 1, last_summary: "已派发任务", unread_mentions: 0 },
      { name: "dev-a", role: "worker", agent_key: "agy", agent_label: "AGY", terminal_address: "t21", workspace_mode: "worktree", branch: "swarm/ov/dev-a", lifecycle: "active", state: "waiting", submitted: "112233445566", last_post_seq: 2, last_post_at: nowSec - 30, last_summary: "已提交候选分支", unread_mentions: 0 },
      { name: "verifier", role: "verifier", agent_key: "claude", agent_label: "Claude Code", terminal_address: "t22", workspace_mode: "inherit", lifecycle: "active", state: "working", submitted: "", last_post_seq: 0, last_summary: "验证中", unread_mentions: 1 },
    ],
    posts: [
      { seq: 1, sender: "coordinator", kind: "brief", recipients: ["dev-a"], expanded_recipients: ["dev-a"], body: "@dev-a 请实现总览分区", created_at: nowSec - 120 },
      { seq: 2, sender: "dev-a", kind: "handoff", recipients: ["coordinator"], expanded_recipients: ["coordinator"], body: "已完成总览分区，全部测试通过 /Users/private/secret", created_at: nowSec - 30 },
    ],
    edges: [],
    threads: [
      { id: "ov-slice", title: "总览重构", description: "重设计总览层级", members: ["dev-a"], tasks: [{ id: "tk-ov", thread_id: "ov-slice", title: "总览分区", member: "dev-a", status: "in_progress", completed_seq: 0 }], done_count: 0, total_count: 1, status: "active" },
    ],
    tasks: [{ id: "tk-ov", thread_id: "ov-slice", title: "总览分区", member: "dev-a", status: "in_progress", completed_seq: 0 }],
    task_summary: { done: 0, total: 1 },
    docs: { context_md: "# ctx", decisions_md: "", index_md: "", handoffs: [] },
  };
  mockResponse = response({ active: structuredClone(baseOv), swarms: [{ swarm_id: "sw-ov-1", workspace_id: "proj-ov", title: baseOv.swarm.title, workflow: "team", review_status: "review", status: "active", post_count: 2 }], workspaces: [] });
  await loadOv(liveCx);
  draw(ovPanel);
  const reviewText = labels();
  assert(find("overview-focus-card"), "Overview focus card rendered for active review");
  assert(find("overview-metrics-grid"), "Overview aligned metrics grid rendered");
  assert.match(reviewText, /已交付 · 独立验证中/);
  assert.match(reviewText, /已交付（待验）/);
  assert.doesNotMatch(reviewText, /已验收通过/, "delivered-only state must not be labeled as accepted");
  assert.doesNotMatch(reviewText, /历史复盘不应混入当前总览焦点/, "overview must not mix historical reflections");
  assert.doesNotMatch(reviewText, /private/, "overview focus excerpt must remain redacted");

  // Jump from overview focus card to board post clears conflicting filters and scrolls to target index
  ovPanel.tab = "board";
  ovPanel.searchQuery = "匹配不到的搜索词";
  ovPanel.searchInput.set_value("匹配不到的搜索词");
  ovPanel.kindFilter = "brief";
  ovPanel.memberFilter = "verifier";
  // Ordinary tab switch preserves filters
  ovPanel.switchTab("overview", liveCx);
  ovPanel.switchTab("board", liveCx);
  assert.equal(ovPanel.searchQuery, "匹配不到的搜索词");
  assert.equal(ovPanel.kindFilter, "brief");
  assert.equal(ovPanel.filteredPosts().length, 0);
  // Explicit jump from overview clears conflicting filters, keeps #2 visible, scrolls to exact index, notifies cx
  ovPanel.switchTab("overview", liveCx);
  draw(ovPanel);
  const scrolled = [];
  ovPanel.boardScroll = { scroll_to_item: idx => scrolled.push(idx) };
  let notified = 0;
  const notifyCx = { ...liveCx, notify() { notified += 1; } };
  assert(find("overview-focus-post-2"), "focus card provides jump button to latest handoff post");
  find("overview-focus-post-2").click({}, notifyCx);
  assert.equal(ovPanel.tab, "board");
  assert.equal(ovPanel.searchQuery, "");
  assert.equal(ovPanel.searchInput.value(), "");
  assert.equal(ovPanel.kindFilter, "all");
  assert.equal(ovPanel.memberFilter, "");
  assert.equal(ovPanel.selectedPostSeq, 2);
  const visibleAfterJump = ovPanel.filteredPosts();
  assert(visibleAfterJump.some(p => p.seq === 2), "#2 must be in visible filteredPosts after explicit jump");
  assert.deepEqual(scrolled, [visibleAfterJump.findIndex(p => p.seq === 2)]);
  assert(notified > 0, "explicit jump must notify cx");
  ovPanel.switchTab("overview", liveCx);

  // Replay notice isolates historical replay from live overview
  ovPanel.replaySeq = 1;
  draw(ovPanel);
  assert(find("overview-replay-notice"), "replay notice shown on overview when replaySeq is active");
  find("overview-exit-replay").click({}, liveCx);
  assert.equal(ovPanel.replaySeq, null);

  // Full cycle regression: fail old candidate -> rework -> pending re-submission -> new 64-hex candidate review
  const oldSha = "11223344556677889900aabbccddeeff11223344";
  const newSha64 = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

  // Step A: Verification fail & rework (verifier must NOT be listed as rework owner or counted in delivery denominator; old handoff not marked 待验)
  const reworkOv = structuredClone(baseOv);
  reworkOv.swarm.review_status = "rework";
  reworkOv.swarm.candidate_sha = oldSha;
  reworkOv.members[1].submitted = "";
  reworkOv.members[2].submitted = "";
  reworkOv.posts[1].body = "## 交付结论\n**全部通过**\n已完成总览分区";
  reworkOv.posts.push({
    seq: 3,
    sender: "verifier",
    kind: "verification",
    recipients: ["coordinator", "dev-a"],
    expanded_recipients: ["coordinator", "dev-a"],
    body: `fail ${oldSha} · ## 失败原因\n**窄宽 360px 断言未覆盖**，请补充回归`,
    created_at: nowSec - 10,
  });
  ovPanel.detail = reworkOv;
  ovPanel.detail.swarm.launch_permissions = "full";
  ovPanel.width = 360;
  ovPanel.textScale = "large";
  draw(ovPanel);
  const reworkText = labels();
  assert.match(reworkText, /验证失败/);
  assert.match(reworkText, /窄宽 360px 断言未覆盖/);
  assert.match(reworkText, /负责人 @dev-a/);
  assert.doesNotMatch(reworkText, /负责人[^\n]*@verifier/, "verifier must never be listed as rework owner");
  assert.match(reworkText, /0\/1 已交付/, "delivery denominator must count only real workers, not verifier");
  assert(find("overview-focus-item-0") && find("overview-focus-item-1") && !find("overview-focus-item-2"), "rework focus must not stack three long excerpts");
  assert(find("overview-focus-returned-2"), "returned handoff stays accessible via compact jump button");
  assert.doesNotMatch(reworkText, /已交付（待验）/);
  assert.doesNotMatch(reworkText, /##|\*\*/, "focus summary must not show raw markdown syntax");
  assert.doesNotMatch(reworkText, /已验收通过/);
  // Narrow 360 large header: no dangling standalone dot separators, no repeated 团队 in meta, full permissions & controls preserved
  assert(!elements.some(e => e.children.length === 1 && e.children[0] === "·"), "header must not render standalone dangling dot separators");
  assert.doesNotMatch(labels(), /项目 · proj-ov · 团队/, "team meta line must not duplicate workflow badge");
  assert.match(reworkText, /新成员 · 完全访问，免工具审批/);
  assert(find("hdr-text-scale") && find("hdr-docs") && find("hdr-pause"));
  ovPanel.textScale = "default";
  ovPanel.width = 780;

  // Explicit jump to #3 with stale search + brief filter
  ovPanel.tab = "board";
  ovPanel.searchQuery = "no-such-match";
  ovPanel.searchInput.set_value("no-such-match");
  ovPanel.kindFilter = "brief";
  ovPanel.switchTab("overview", liveCx);
  draw(ovPanel);
  scrolled.length = 0;
  notified = 0;
  assert(find("overview-focus-post-3"), "focus card links to #3 verification post");
  find("overview-focus-post-3").click({}, notifyCx);
  assert.equal(ovPanel.tab, "board");
  assert.equal(ovPanel.searchQuery, "");
  assert.equal(ovPanel.searchInput.value(), "");
  assert.equal(ovPanel.kindFilter, "all");
  const visibleFor3 = ovPanel.filteredPosts();
  assert(visibleFor3.some(p => p.seq === 3));
  assert.deepEqual(scrolled, [visibleFor3.findIndex(p => p.seq === 3)]);
  assert(notified > 0);
  ovPanel.switchTab("overview", liveCx);

  // Step B: Worker re-submits (pending, before new candidate review); old fail must only show as 上轮验证未通过
  const pendingResubmit = structuredClone(reworkOv);
  pendingResubmit.swarm.review_status = "pending";
  pendingResubmit.swarm.candidate_sha = "";
  pendingResubmit.members[1].submitted = newSha64;
  pendingResubmit.posts.push({
    seq: 4,
    sender: "dev-a",
    kind: "handoff",
    recipients: ["coordinator"],
    expanded_recipients: ["coordinator"],
    body: "## 补交结论\n已补齐 360px 断言，本地验证通过，待独立验收。",
    created_at: nowSec - 8,
  });
  ovPanel.detail = pendingResubmit;
  draw(ovPanel);
  const pendingText = labels();
  assert.match(pendingText, /已交付 1\/1 · 待验收/);
  assert.match(pendingText, /上轮验证未通过/);
  assert.doesNotMatch(pendingText, /验证未通过 · 需返工/, "old fail must not override pending resubmission status");
  assert.doesNotMatch(pendingText, /已验收通过/, "handoff saying 通过 must still be delivery only");

  // Step C: New 64-hex research candidate enters review; old fail remains 上轮验证未通过
  const reviewNew64 = structuredClone(pendingResubmit);
  reviewNew64.swarm.mode = "research";
  reviewNew64.swarm.review_status = "review";
  reviewNew64.swarm.candidate_sha = newSha64;
  ovPanel.detail = reviewNew64;
  draw(ovPanel);
  const review64Text = labels();
  assert.match(review64Text, /已交付 · 独立验证中/);
  assert.match(review64Text, /上轮验证未通过/);
  assert.match(review64Text, /abcdef012345/);
  assert.doesNotMatch(review64Text, /验证未通过 · 需返工/, "old fail must not override new candidate review status");

  // Step D: Verification pass with 64-hex digest + member card delivered/accepted distinction
  const passedOv = structuredClone(reviewNew64);
  passedOv.swarm.review_status = "passed";
  passedOv.posts.push({
    seq: 5,
    sender: "verifier",
    kind: "verification",
    recipients: ["coordinator"],
    expanded_recipients: ["coordinator"],
    body: `pass ${newSha64} · 全部 22 项易读性与 64 位摘要验收通过`,
    created_at: nowSec - 5,
  });
  ovPanel.detail = passedOv;
  draw(ovPanel);
  const passedText = labels();
  assert.match(passedText, /已验收通过/);
  assert.match(passedText, /验证通过/);
  assert.match(passedText, /全部 22 项易读性与 64 位摘要验收通过/);

  ovPanel.switchTab("members", liveCx);
  draw(ovPanel);
  assert.match(labels(), /已验收/);
  // Revert to review to verify member card distinguishes 已交付 from 已验收
  ovPanel.detail.swarm.review_status = "review";
  draw(ovPanel);
  assert.match(labels(), /已交付/);
  assert.doesNotMatch(labels(), /已验收/);

  // Single-worker dispatch awaiting_controller overview: concise review mentions, single focus callout, no doubled punctuation
  const dispCompact = structuredClone(baseOv);
  dispCompact.swarm.workflow = "dispatch";
  dispCompact.swarm.mode = "research";
  dispCompact.swarm.review_status = "awaiting_controller";
  dispCompact.swarm.candidate_sha = "";
  dispCompact.members = [
    { name: "coordinator", role: "coordinator", agent_key: "codex", agent_label: "Codex", terminal_address: "t20", workspace_mode: "inherit", lifecycle: "active", state: "waiting", submitted: "", last_post_seq: 1, last_summary: "已派发", unread_mentions: 0 },
    { name: "checker", role: "worker", agent_key: "pi", agent_label: "Pi", terminal_address: "t21", workspace_mode: "inherit", lifecycle: "active", state: "waiting", submitted: "digest64", last_post_seq: 2, last_summary: "检查完成", unread_mentions: 0 },
  ];
  dispCompact.posts = [
    { seq: 1, sender: "coordinator", kind: "brief", recipients: ["checker"], expanded_recipients: ["checker"], body: "@checker 检查发布清单", created_at: nowSec - 60 },
    { seq: 2, sender: "checker", kind: "handoff", recipients: ["coordinator"], expanded_recipients: ["coordinator"], body: "已完成权限核对。\n未发现越权项。", created_at: nowSec - 10 },
  ];
  dispCompact.threads = [
    { id: "chk", title: "权限检查", description: "核对清单", members: ["checker"], tasks: [{ id: "tk-chk", thread_id: "chk", title: "权限核对", member: "checker", status: "awaiting_controller", completed_seq: 2 }], done_count: 0, total_count: 1, status: "awaiting_controller" },
  ];
  dispCompact.tasks = dispCompact.threads[0].tasks;
  ovPanel.detail = dispCompact;
  ovPanel.switchTab("overview", liveCx);
  ovPanel.width = 780;
  draw(ovPanel);
  const dispText = labels();
  const reviewMentions = (dispText.match(/复核/g) || []).length;
  assert(reviewMentions >= 2 && reviewMentions <= 3, `dispatch awaiting overview should keep 复核 concise (got ${reviewMentions})`);
  assert(find("overview-focus-item-0") && !find("overview-focus-item-1"), "dispatch awaiting focus should show delivery conclusion directly without redundant next-step");
  assert.match(dispText, /交付结论[\s\S]*已完成权限核对。 未发现越权项。/);
  assert.doesNotMatch(dispText, /[。！？.!?；;]；/, "sentence-ending punctuation must not be doubled with semicolon");
}

console.log("Baseline functional GPUI Swarm VM tests passed");

// 5. Black-box legibility, contrast, narrow-width (360/480/780), long CJK/mixed text,
//    dark/light theme, local text-scale toggle & interaction regressions (synthetic data only)
const DARK_THEME = {
  background: "#0e1013",
  surface: "#14171c",
  raised: "#1b1f27",
  hover: "#232833",
  border: "#2b313e",
  foreground: "#f3f4f6",
  muted: "#9aa3b2",
  dim: "#7c8596",
  accent: "#60a5fa",
  working: "#60a5fa",
  blocked: "#f87171",
  solid: "#f3f4f6",
  solid_foreground: "#0e1013",
};

const LIGHT_THEME = {
  background: "#f8fafc",
  surface: "#ffffff",
  raised: "#f1f5f9",
  hover: "#e2e8f0",
  border: "#cbd5e1",
  foreground: "#0f172a",
  muted: "#475569",
  dim: "#64748b",
  accent: "#2563eb",
  working: "#2563eb",
  blocked: "#dc2626",
  solid: "#0f172a",
  solid_foreground: "#ffffff",
};

const SYNTHETIC_TITLE = "合成协作任务：原生看板阅读体验与多终端同步重构";
const SYNTHETIC_GOAL_HEAD = "改善中文长文与混合英文参数在窄宽面板下的阅读层级、对比度与可操作性。";
const SYNTHETIC_GOAL_BODY = "验证 review_status=awaiting_controller 与 HTTP/2 timeout_ms=3000 在 360px 窄面板下完整可读且不遮挡主行动。";
const SYNTHETIC_POST_BODY = "@api-worker 已完成中文长文排版校验与 hybrid_token_parser_v2 回归测试，请核对 release-2026-Q4 交付清单中的全部边界条件与错误提示文案。";
const SYNTHETIC_TASK_TITLE = "校验中文长文与 mixed_identifier_check 在窄宽下的完整展示";
const SYNTHETIC_MEMBER_SUMMARY = "正在整理中文长摘要与 module_layout_refactor 变更说明，确保所有关键状态无需悬停即可读全";
const SYNTHETIC_MEMORY_BODY = "合成记忆正文：确认 synthetic_policy_v3 与中文长段落说明在深浅主题和窄宽下保持清晰对比度。";
const SYNTHETIC_REFLECTION_BODY = "合成夜间复盘：所有中文长结论与 nightly_audit_2026 指标均应完整展示且无截字。";
const SYNTHETIC_TRACE_SUMMARY = "合成轨迹事件：执行 layout_contrast_probe 并核对中文长摘要完整性";

function makeLegibilitySnapshot(workflow = "team") {
  const isDisp = workflow === "dispatch";
  const swarmId = isDisp ? "sw-leg-disp" : "sw-leg-team";
  const swarmSummary = {
    swarm_id: swarmId,
    workspace_id: "synth-workspace",
    title: SYNTHETIC_TITLE,
    workflow,
    review_status: isDisp ? "awaiting_controller" : "review",
    status: "active",
    post_count: 2,
  };
  const otherSummary = {
    swarm_id: isDisp ? "sw-leg-team" : "sw-leg-disp",
    workspace_id: "synth-other",
    title: "另一个合成协作面板用于验证切换条",
    workflow: isDisp ? "team" : "dispatch",
    review_status: "paused",
    status: "paused",
    post_count: 1,
  };
  const active = {
    swarm: {
      ...swarmSummary,
      goal: `${SYNTHETIC_GOAL_HEAD}\n${SYNTHETIC_GOAL_BODY}`,
      candidate_sha: isDisp ? "" : "faceb00c12345678",
      reason: "等待核对合成交付项与边界提示",
      root_cwd: "/repo/synthetic_private_root",
      attempt: 2,
      budget: { used: 4, limit: 10 },
      recycle: { enabled: true, completed_minutes: 10, paused_minutes: 30 },
      events: [
        { id: 101, attempt: 1, kind: "task", actor: "api-worker", summary: "首次构建合成工作区与环境检查", created_at: nowSec - 120 },
        { id: 102, attempt: 2, kind: "test", actor: "verifier", summary: SYNTHETIC_TRACE_SUMMARY, parent_id: 101, created_at: nowSec - 30 },
      ],
      checkpoints: [
        { id: 11, attempt: 1, event_id: 101, summary: "合成检查点", sha: "deadc0de" },
      ],
      memories: [
        {
          id: 21,
          kind: "fact",
          scope: "team",
          status: "human",
          title: "合成记忆标题：深浅主题阅读规范",
          body: SYNTHETIC_MEMORY_BODY,
          evidence: [{ event: 102 }, "/repo/synthetic_private_root/secret.log"],
          author: "api-worker",
          verifier: "verifier",
        },
      ],
      reflections: [
        { id: 31, kind: "night", status: "done", summary: SYNTHETIC_REFLECTION_BODY, evidence: "合成复盘证据日志" },
      ],
      review: { enabled: true, hour: 0, used: 1, limit: 3 },
    },
    members: [
      {
        name: "coordinator",
        role: "coordinator",
        agent_key: "claude",
        agent_label: "Claude Code",
        terminal_address: "t10",
        workspace_mode: "inherit",
        lifecycle: "active",
        state: "blocked",
        delivery_error: "运行中待确认，请人工核对合成命令与范围",
        last_post_seq: 1,
        last_summary: "已派发合成任务切片",
        unread_mentions: 0,
      },
      {
        name: "api-worker",
        role: "worker",
        agent_key: "pi",
        agent_label: "Pi",
        terminal_address: "t11",
        workspace_mode: isDisp ? "inherit" : "worktree",
        branch: "swarm/synth/api-worker",
        thread_id: "legibility-slice",
        specialty: "排版工程师",
        stage: "实现",
        task_id: "tk-leg-1",
        lifecycle: "active",
        state: "working",
        last_post_seq: 2,
        last_summary: SYNTHETIC_MEMBER_SUMMARY,
        unread_mentions: 0,
      },
      ...(isDisp
        ? []
        : [{
            name: "verifier",
            role: "verifier",
            agent_key: "antigravity",
            agent_label: "Antigravity",
            terminal_address: "t12",
            workspace_mode: "inherit",
            thread_id: "verify-slice",
            lifecycle: "active",
            state: "waiting",
            last_post_seq: 0,
            last_summary: "等待复验合成输出",
            unread_mentions: 1,
          }]),
    ],
    posts: [
      {
        seq: 1,
        sender: "coordinator",
        kind: "brief",
        recipients: ["api-worker"],
        expanded_recipients: ["api-worker"],
        body: "@api-worker 请对照中文阅读基准检查标题、正文与操作控件的清晰度。",
        created_at: nowSec - 180,
      },
      {
        seq: 2,
        sender: "api-worker",
        kind: isDisp ? "handoff" : "post",
        recipients: ["coordinator"],
        expanded_recipients: ["coordinator"],
        body: SYNTHETIC_POST_BODY,
        created_at: nowSec - 20,
      },
    ],
    edges: [
      { from: "coordinator", to: "api-worker", count: 1, last_seq: 1 },
      { from: "api-worker", to: "coordinator", count: 1, last_seq: 2 },
    ],
    threads: [
      {
        id: "legibility-slice",
        title: "中文长文与窄宽布局切片",
        description: SYNTHETIC_GOAL_BODY,
        members: ["api-worker"],
        tasks: [{
          id: "tk-leg-1",
          thread_id: "legibility-slice",
          title: SYNTHETIC_TASK_TITLE,
          member: "api-worker",
          status: isDisp ? "awaiting_controller" : "in_progress",
          completed_seq: 0,
        }],
        done_count: 0,
        total_count: 1,
        status: "active",
      },
    ],
    tasks: [{
      id: "tk-leg-1",
      thread_id: "legibility-slice",
      title: SYNTHETIC_TASK_TITLE,
      member: "api-worker",
      status: isDisp ? "awaiting_controller" : "in_progress",
      completed_seq: 0,
    }],
    task_summary: { done: 0, total: 1 },
    docs: {
      dir: "/repo/synthetic_private_root/.herdr-swarm",
      context_md: `# 合成共享上下文\n${SYNTHETIC_POST_BODY}`,
      decisions_md: "# 合成决策\n- 优先保障中文正文 15-16px 与 4.5:1 对比度",
      index_md: "# 索引",
      handoffs: [{ member: "api-worker", filename: "handoffs/api-worker.md", content: `# 交接摘要\n${SYNTHETIC_MEMBER_SUMMARY}` }],
    },
  };
  return response({
    active,
    activeSwarm: { swarm_id: swarmId, workflow, review_status: swarmSummary.review_status, candidate_sha: active.swarm.candidate_sha },
    swarms: [swarmSummary, otherSummary],
    workspaces: [{ id: "synth-workspace", access: "read" }],
  });
}

const legibilityResults = [];
function runLegibilityCheck(name, fn) {
  try {
    fn();
    legibilityResults.push({ name, ok: true });
  } catch (err) {
    legibilityResults.push({ name, ok: false, message: err?.message || String(err) });
  }
}

function renderWithTheme(panel, themeObj, width = 780) {
  currentTheme = themeObj;
  panel.width = width;
  elements = [];
  paintedPaths = [];
  const root = panel.render();
  const runs = collectTextRuns(root, {
    canvasBg: themeObj.background,
    defaultFg: themeObj.foreground,
    defaultFontSize: 16,
  });
  const controls = collectControls(root, {
    canvasBg: themeObj.background,
    defaultFg: themeObj.foreground,
    defaultFontSize: 16,
  });
  return { root, runs, controls };
}

mockTerminals = [
  { address: "t10", state: "live", status: "blocked", program: { name: "Claude Code", icon: "icons/claude.svg", tint: false } },
  { address: "t11", state: "live", status: "working", program: { name: "Pi", icon: "icons/pi.svg", tint: true } },
  { address: "t12", state: "live", status: "idle", program: { name: "Antigravity", icon: "icons/antigravity.svg", tint: false } },
];
sandbox.readTextFile = async () => null;
sandbox.herdrWindow = () => ({ visible: true, platform: "windows" });
sandbox.props = () => ({});

const [legPanel, loadLegPanel] = start();
mockResponse = makeLegibilitySnapshot("team");
await loadLegPanel(liveCx);
legPanel.diffSnapshot = {
  name: "api-worker",
  cwd: "/repo/synthetic_private_root/wt",
  branch: "swarm/synth/api-worker",
  status: "M mods/swarm/main.js",
  diff: "+合成差异行 hybrid_token_parser_v2\n+C:\\Users\\synthetic_private\\secret.txt",
};

const ALL_SURFACES = [
  { name: "overview", setup: p => { p.drawer = null; p.tab = "overview"; p.tasksExpanded = true; } },
  { name: "board", setup: p => { p.drawer = null; p.tab = "board"; p.showFilterBar = true; } },
  { name: "members", setup: p => { p.drawer = null; p.tab = "members"; p.hoveredMember = "api-worker"; } },
  { name: "graph-hive", setup: p => { p.drawer = null; p.tab = "graph"; p.graphMode = "hive"; } },
  { name: "graph-mentions", setup: p => { p.drawer = null; p.tab = "graph"; p.graphMode = "mentions"; } },
  { name: "trace", setup: p => { p.drawer = null; p.tab = "trace"; } },
  { name: "memory", setup: p => { p.drawer = null; p.tab = "memory"; } },
  { name: "reflection", setup: p => { p.drawer = null; p.tab = "reflection"; } },
  { name: "drawer-docs", setup: p => { p.tab = "overview"; p.drawer = "docs"; } },
  { name: "drawer-diff", setup: p => { p.tab = "overview"; p.drawer = "diff"; } },
];

// A. Theme polarity & WCAG 4.5:1 contrast across dark and light themes
for (const [themeName, themeObj, expectDark] of [
  ["dark", DARK_THEME, true],
  ["light", LIGHT_THEME, false],
]) {
  runLegibilityCheck(`theme-polarity-${themeName}`, () => {
    legPanel.drawer = null;
    legPanel.tab = "overview";
    const { root } = renderWithTheme(legPanel, themeObj, 780);
    const rootBg = parseColor(root[RAW_NODE]?.style?.bg || themeObj.background);
    assert(rootBg, `${themeName} 主题根节点应有可解析的背景色`);
    const lum = relativeLuminance(rootBg);
    if (expectDark) {
      assert(lum < 0.2, `深色主题画布背景亮度应 < 0.2，实际 ${lum.toFixed(3)}`);
    } else {
      assert(lum > 0.7, `浅色主题画布背景亮度应 > 0.7，实际 ${lum.toFixed(3)}`);
    }
  });

  runLegibilityCheck(`contrast-4.5-${themeName}`, () => {
    const violations = [];
    for (const surface of ALL_SURFACES) {
      surface.setup(legPanel);
      const { runs } = renderWithTheme(legPanel, themeObj, 780);
      for (const run of runs) {
        if (!isSubstantiveText(run.text)) continue;
        if (run.contrast == null || run.contrast < 4.5) {
          violations.push(`[${surface.name}] ${formatRunSample(run)}`);
        }
      }
    }
    assert.equal(
      violations.length,
      0,
      `${themeName} 主题存在 ${violations.length} 处文字与实际背景对比度低于 4.5:1，示例: ${violations.slice(0, 6).join(" ; ")}`
    );
  });
}

// B. Typography hierarchy baseline (title 17-20+, body 15-16+, actions 14+, auxiliary/badges 13+, absolute floor 12+)
runLegibilityCheck("typography-title-17-20", () => {
  legPanel.drawer = null;
  legPanel.tab = "overview";
  const { runs } = renderWithTheme(legPanel, DARK_THEME, 780);
  const titleRuns = runs.filter(
    r => !r.ids.includes("swarm-switcher") && (r.text.includes(SYNTHETIC_TITLE) || r.text.includes(SYNTHETIC_GOAL_HEAD))
  );
  assert(titleRuns.length >= 1, "应渲染任务主标题或目标主标题");
  const bad = titleRuns.filter(r => r.fontSize < 17 || r.fontSize > 24);
  assert.equal(bad.length, 0, `默认标题字号应在 17-20px（容许上限 24px），实际违例: ${bad.map(formatRunSample).join(" ; ")}`);
});

runLegibilityCheck("typography-body-15-16", () => {
  const checks = [
    { surface: "overview", setup: p => { p.drawer = null; p.tab = "overview"; }, needle: SYNTHETIC_GOAL_BODY.slice(0, 12), filter: r => r.ids.includes("overview-goal-card") },
    { surface: "board", setup: p => { p.drawer = null; p.tab = "board"; }, needle: "hybrid_token_parser_v2" },
    { surface: "memory", setup: p => { p.drawer = null; p.tab = "memory"; }, needle: "synthetic_policy_v3", filter: r => !r.ids.some(id => id.startsWith("memory-row-")) },
    { surface: "reflection", setup: p => { p.drawer = null; p.tab = "reflection"; }, needle: "nightly_audit_2026", filter: r => !r.ids.some(id => id.startsWith("reflection-row-")) },
    { surface: "drawer-docs", setup: p => { p.tab = "overview"; p.drawer = "docs"; }, needle: "hybrid_token_parser_v2" },
    { surface: "drawer-diff", setup: p => { p.tab = "overview"; p.drawer = "diff"; }, needle: "hybrid_token_parser_v2" },
  ];
  const bad = [];
  for (const item of checks) {
    item.setup(legPanel);
    const { runs } = renderWithTheme(legPanel, DARK_THEME, 780);
    const matched = runs.filter(r => r.text.includes(item.needle) && (!item.filter || item.filter(r)));
    assert(matched.length > 0, `${item.surface} 应渲染合成正文关键字 ${item.needle}`);
    for (const run of matched) {
      if (run.fontSize < 15) bad.push(`[${item.surface}] ${formatRunSample(run)}`);
    }
  }
  assert.equal(bad.length, 0, `默认中文正文渲染字号应 >= 15px，实际违例: ${bad.join(" ; ")}`);
});

runLegibilityCheck("typography-actions-14-plus", () => {
  const bad = [];
  legPanel.drawer = null;
  legPanel.tab = "overview";
  const ov = renderWithTheme(legPanel, DARK_THEME, 780);
  const mustCheckIds = [
    "tab-btn-overview", "tab-btn-board", "tab-btn-members", "tab-btn-graph",
    "tab-btn-trace", "tab-btn-memory", "tab-btn-reflection",
    "hdr-docs", "hdr-pause", "jump-blocked-coordinator",
  ];
  for (const id of mustCheckIds) {
    const ctrl = ov.controls.find(c => c.id === id);
    assert(ctrl, `缺少核心可点击控件 ${id}`);
    const labelRuns = ctrl.runs.filter(r => isSubstantiveText(r.text) && !/^\d+$/.test(r.text));
    assert(labelRuns.length > 0, `核心控件 ${id} 应包含可见文字标签`);
    for (const run of labelRuns) {
      if (run.fontSize < 14) bad.push(`[${id}] ${formatRunSample(run)}`);
    }
  }
  legPanel.tab = "members";
  const mem = renderWithTheme(legPanel, DARK_THEME, 780);
  const reapCtrl = mem.controls.find(c => c.id === "reap-all");
  assert(reapCtrl, "成员页应包含可点击的清理空闲终端按钮");
  for (const run of reapCtrl.runs.filter(r => isSubstantiveText(r.text))) {
    if (run.fontSize < 14) bad.push(`[reap-all] ${formatRunSample(run)}`);
  }
  assert.equal(bad.length, 0, `操作控件与页签字号应 >= 14px，实际违例: ${bad.join(" ; ")}`);
});

runLegibilityCheck("typography-auxiliary-badges-13-plus", () => {
  legPanel.drawer = null;
  legPanel.tab = "overview";
  const { runs } = renderWithTheme(legPanel, DARK_THEME, 780);
  const auxNeedles = ["团队", "项目 ·", "候选提交", "验证中", "synth-workspace"];
  const bad = [];
  for (const needle of auxNeedles) {
    const matched = runs.filter(r => r.text.includes(needle) && !r.ids.includes("swarm-switcher"));
    assert(matched.length > 0, `总览头部应包含辅助/徽章信息 "${needle}"`);
    for (const run of matched) {
      if (run.fontSize < 13) bad.push(`[${needle}] ${formatRunSample(run)}`);
    }
  }
  assert.equal(bad.length, 0, `辅助信息与状态徽章字号应 >= 13px，实际违例: ${bad.join(" ; ")}`);
});

runLegibilityCheck("typography-absolute-floor-12-plus", () => {
  const bad = [];
  for (const surface of ALL_SURFACES) {
    surface.setup(legPanel);
    const { runs } = renderWithTheme(legPanel, DARK_THEME, 780);
    for (const run of runs) {
      if (!isSubstantiveText(run.text)) continue;
      if (run.fontSize < 12) bad.push(`[${surface.name}] ${formatRunSample(run)}`);
    }
  }
  assert.equal(bad.length, 0, `全界面（含小图例/切换药丸）不得存在小于 12px 的文字，发现 ${bad.length} 处，示例: ${bad.slice(0, 6).join(" ; ")}`);
});

// C. Narrow widths (360 / 420 / 480 / 780), full CJK/mixed text readability, no clipped tabs/buttons & interactions
for (const width of [360, 420, 480, 780]) {
  runLegibilityCheck(`responsive-render-and-priority-${width}px`, () => {
    for (const surface of ALL_SURFACES) {
      surface.setup(legPanel);
      assert.doesNotThrow(() => renderWithTheme(legPanel, DARK_THEME, width), `${width}px 下渲染 ${surface.name} 不应崩溃`);
    }
    legPanel.drawer = null;
    legPanel.tab = "overview";
    const { runs, controls } = renderWithTheme(legPanel, DARK_THEME, width);
    const joined = runs.map(r => r.text).join("\n");
    // Priority info & core actions must remain present at all widths including 360px
    assert(joined.includes("合成协作任务"), `${width}px 下应保留任务标题`);
    assert(joined.includes("进行中") || joined.includes("验证中"), `${width}px 下应保留当前状态`);
    assert(joined.includes("timeout_ms=3000"), `${width}px 下应完整保留目标正文中的混合英文参数`);
    for (const id of ["hdr-docs", "hdr-pause", "jump-blocked-coordinator", "tab-btn-overview", "tab-btn-board", "tab-btn-members", "tab-btn-graph", "tab-btn-trace", "tab-btn-memory", "tab-btn-reflection"]) {
      const ctrl = controls.find(c => c.id === id);
      assert(ctrl, `${width}px 下应保留核心可点击控件 ${id}`);
      assert(!ctrl.truncated, `${width}px 下按钮/页签 ${id} 不应截字`);
    }
    if (width <= 480) {
      const tabCtrl = controls.find(c => c.id === "tab-btn-reflection");
      assert(
        tabCtrl && (tabCtrl.inScrollX || tabCtrl.inFlexWrap),
        `${width}px 窄宽下页签条应支持横向滚动或自动换行，避免裁切`
      );
    }
  });

  runLegibilityCheck(`long-cjk-mixed-full-readability-${width}px`, () => {
    const contentChecks = [
      {
        surface: "overview",
        setup: p => { p.drawer = null; p.tab = "overview"; p.tasksExpanded = true; },
        tokens: ["review_status=awaiting_controller", "timeout_ms=3000", "mixed_identifier_check"],
      },
      {
        surface: "board",
        setup: p => { p.drawer = null; p.tab = "board"; },
        tokens: ["hybrid_token_parser_v2", "release-2026-Q4", "边界条件与错误提示文案"],
      },
      {
        surface: "members",
        setup: p => { p.drawer = null; p.tab = "members"; p.hoveredMember = "api-worker"; },
        tokens: ["module_layout_refactor", "无需悬停即可读全"],
      },
      {
        surface: "trace",
        setup: p => { p.drawer = null; p.tab = "trace"; },
        tokens: ["layout_contrast_probe"],
      },
      {
        surface: "memory",
        setup: p => { p.drawer = null; p.tab = "memory"; },
        tokens: ["synthetic_policy_v3"],
      },
      {
        surface: "reflection",
        setup: p => { p.drawer = null; p.tab = "reflection"; },
        tokens: ["nightly_audit_2026"],
      },
    ];
    const problems = [];
    for (const check of contentChecks) {
      check.setup(legPanel);
      const { runs } = renderWithTheme(legPanel, DARK_THEME, width);
      for (const token of check.tokens) {
        const matched = runs.filter(r => r.text.includes(token));
        if (!matched.length) {
          problems.push(`[${check.surface}] 缺失完整文本片段 "${token}"`);
        } else if (matched.every(r => r.truncated)) {
          problems.push(`[${check.surface}] 关键长文片段 "${token}" 被 truncate 截断`);
        }
      }
    }
    assert.equal(problems.length, 0, `${width}px 下长中文与混合英文可读性问题: ${problems.join(" ; ")}`);
  });
}

// Narrow 360px interactive, privacy & dispatch/team parity regression (must stay green on both old and new UI)
runLegibilityCheck("narrow-360-interactions-and-privacy", () => {
  legPanel.drawer = null;
  legPanel.tab = "overview";
  const beforeActions = actions.length;
  const ov = renderWithTheme(legPanel, LIGHT_THEME, 360);
  const joined = ov.runs.map(r => r.text).join("\n");
  assert(!/synthetic_private|t10|t11|t12/.test(joined), "360px 窄宽下仍须保持路径与终端地址隐私脱敏");
  const jumpBtn = ov.controls.find(c => c.id === "jump-blocked-coordinator");
  assert(jumpBtn, "360px 下应可点击查看阻塞终端");
  jumpBtn.click({}, liveCx);
  assert.equal(actions.length, beforeActions + 1, "360px 点击查看终端应触发 terminal.peek");
  assert.equal(actions.at(-1)[0], "terminal.peek");

  const boardTab = ov.controls.find(c => c.id === "tab-btn-board");
  boardTab.click({}, liveCx);
  assert.equal(legPanel.tab, "board", "360px 点击看板页签应切换视图");

  const docsBtn = ov.controls.find(c => c.id === "hdr-docs");
  docsBtn.click({}, liveCx);
  assert.equal(legPanel.drawer, "docs", "360px 点击文档按钮应打开只读文档抽屉");
  legPanel.drawer = null;
  legPanel.tab = "overview";
});

// Dispatch workflow legibility & boundary parity at 360px
const [dispLegPanel, loadDispLegPanel] = start();
mockResponse = makeLegibilitySnapshot("dispatch");
await loadDispLegPanel(liveCx);
runLegibilityCheck("dispatch-narrow-360-parity", () => {
  const { runs, controls } = renderWithTheme(dispLegPanel, LIGHT_THEME, 360);
  const joined = runs.map(r => r.text).join("\n");
  assert(joined.includes("单人派发") && joined.includes("待主控复核"), "单人派发在 360px 浅色主题下应清晰展示派发徽章与复核状态");
  assert(!find("candidate-status"), "单人派发不得显示候选提交状态");
  assert(controls.some(c => c.id === "hdr-docs") && controls.some(c => c.id === "hdr-pause"), "单人派发在 360px 下应保留核心操作");
});

// D. Local in-panel text-size toggle (black-box discovery at 780px and 360px, no exec/disk side effects)
for (const width of [780, 360]) {
  runLegibilityCheck(`local-text-scale-toggle-${width}px`, () => {
    legPanel.drawer = null;
    legPanel.tab = "board";
    const beforeExecs = executions.length;
    const before = renderWithTheme(legPanel, DARK_THEME, width);
    const scaleControls = findTextScaleControls(before.root, {
      canvasBg: DARK_THEME.background,
      defaultFg: DARK_THEME.foreground,
    });
    assert(
      scaleControls.length > 0,
      `${width}px 下未发现可点击的看板内本地字号切换控件（需通过按钮文本/tooltip/通用 ID 可黑盒发现）`
    );
    const bodyBefore = before.runs.find(r => r.text.includes("hybrid_token_parser_v2"));
    assert(bodyBefore, "切换前应存在可测量的讨论正文");

    // Try clicking discovered scale controls to observe an actual rendered font-size increase, then restore
    const increaseBtn = scaleControls.find(c => /放大|大号|A\+|plus|inc|up/i.test(`${c.id || ""} ${c.text} ${c.tooltip}`)) || scaleControls[0];
    let increased = false;
    let maxObserved = bodyBefore.fontSize;
    for (let step = 0; step < 4; step++) {
      increaseBtn.click({}, liveCx);
      const next = renderWithTheme(legPanel, DARK_THEME, width);
      const bodyNext = next.runs.find(r => r.text.includes("hybrid_token_parser_v2"));
      if (bodyNext && bodyNext.fontSize > bodyBefore.fontSize) {
        increased = true;
        maxObserved = Math.max(maxObserved, bodyNext.fontSize);
        break;
      }
    }
    assert(
      increased,
      `${width}px 点击本地字号切换控件后，实际渲染正文字号应增大（切换前 ${bodyBefore.fontSize}px，最大观测 ${maxObserved}px）`
    );
    assert.equal(executions.length, beforeExecs, "本地字号切换不应触发任何后台 exec 或磁盘命令");

    // Verify it can return to baseline size (via decrease/reset button or cycling the toggle)
    let restored = false;
    for (let step = 0; step < 5; step++) {
      const cur = renderWithTheme(legPanel, DARK_THEME, width);
      const curBody = cur.runs.find(r => r.text.includes("hybrid_token_parser_v2"));
      if (curBody && Math.abs(curBody.fontSize - bodyBefore.fontSize) < 0.01) {
        restored = true;
        break;
      }
      const curControls = findTextScaleControls(cur.root, {
        canvasBg: DARK_THEME.background,
        defaultFg: DARK_THEME.foreground,
      });
      const resetBtn = curControls.find(c => /标准|默认|重置|缩小|A-|minus|dec|reset/i.test(`${c.id || ""} ${c.text} ${c.tooltip}`)) || curControls[0];
      assert(resetBtn, "字号放大后仍应可找到字号切换控件以恢复默认");
      resetBtn.click({}, liveCx);
    }
    assert(restored, `${width}px 本地字号切换应能恢复至默认字号 ${bodyBefore.fontSize}px`);
    assert.equal(executions.length, beforeExecs, "恢复默认字号同样不应触发任何后台 exec");
  });
}

// E. Horizontal scrollbar toolbars must bound height (h/max_h on self or near parent) so GPUI doesn't starve body panes
runLegibilityCheck("horizontal-scroll-toolbar-bounded-height", () => {
  // Self-check detector semantics: unbounded bar fails (even inside a flex_1 pane), bounded / wrapped / flex_1 / graph-scroll pass
  assert.equal(findUnboundedHorizontalScrollBars(sandbox.h_flex().id("bad-bar").overflow_x_scrollbar().child("标签")).length, 1);
  assert.equal(
    findUnboundedHorizontalScrollBars(
      sandbox.v_flex().flex_1().child(sandbox.v_flex().child(sandbox.h_flex().id("mention-quick-bar").overflow_x_scrollbar()))
    ).length,
    1
  );
  assert.equal(findUnboundedHorizontalScrollBars(sandbox.h_flex().id("ok-h").h(44).overflow_x_scrollbar().child("标签")).length, 0);
  assert.equal(findUnboundedHorizontalScrollBars(sandbox.div().max_h(52).child(sandbox.h_flex().id("ok-parent").overflow_x_scrollbar())).length, 0);
  assert.equal(findUnboundedHorizontalScrollBars(sandbox.h_flex().id("ok-wrap").flex_wrap().child("标签")).length, 0);
  assert.equal(findUnboundedHorizontalScrollBars(sandbox.div().id("graph-scroll").flex_1().overflow_x_scrollbar().overflow_y_scrollbar()).length, 0);

  const violations = [];
  for (const width of [360, 780]) {
    for (const surface of ALL_SURFACES) {
      surface.setup(legPanel);
      const { root } = renderWithTheme(legPanel, DARK_THEME, width);
      for (const v of findUnboundedHorizontalScrollBars(root)) {
        violations.push(`[${width}px/${surface.name}] ${v.id}${v.sample ? ` ("${v.sample}")` : ""}`);
      }
    }
  }
  assert.equal(
    violations.length,
    0,
    `固定横向滚动工具条缺少高度限制 (h/max_h)，在 GPUI 中会撑满纵向空间导致正文空白: ${violations.join(" ; ")}`
  );
});

currentTheme = null;

const passedLegibility = legibilityResults.filter(r => r.ok);
const failedLegibility = legibilityResults.filter(r => !r.ok);
console.log(`Legibility & responsive checks: ${passedLegibility.length}/${legibilityResults.length} passed`);
for (const item of legibilityResults) {
  console.log(`  [${item.ok ? "PASS" : "FAIL"}] ${item.name}${item.ok ? "" : " -> " + item.message}`);
}
if (failedLegibility.length > 0) {
  assert.fail(
    `Legibility audit failed (${failedLegibility.length}/${legibilityResults.length}):\n` +
      failedLegibility.map(f => `- ${f.name}: ${f.message}`).join("\n")
  );
}

console.log("GPUI Swarm VM tests passed");

// ---------------------------------------------------------------------------
// Message Reading, Semantic Formatting, Verification Parsing & UTF-16 Highlight Tests
// ---------------------------------------------------------------------------
{
  const recordedTextViews = [];
  const origMarkdown = sandbox.TextView.markdown;
  sandbox.TextView.markdown = (id, body) => {
    const rec = { id, md: String(body ?? ""), rawHtml: null, selectable: null, scrollable: null, highlights: [] };
    recordedTextViews.push(rec);
    const base = origMarkdown(id, body);
    const wrapped = new Proxy(base, {
      get(target, prop) {
        if (prop === "raw_html") return v => { rec.rawHtml = v; target.raw_html(v); return wrapped; };
        if (prop === "selectable") return v => { rec.selectable = v; target.selectable(v); return wrapped; };
        if (prop === "scrollable") return v => { rec.scrollable = v; target.scrollable(v); return wrapped; };
        if (prop === "highlight_range") {
          return (start, end, color) => {
            rec.highlights.push({ start, end, color });
            return wrapped;
          };
        }
        const val = target[prop];
        return typeof val === "function" ? (...a) => { const r = val.apply(target, a); return r === target ? wrapped : r; } : val;
      },
    });
    return wrapped;
  };

  try {
    const nowSec = Math.floor(Date.now() / 1000);
    const shaPass = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    const shaFail = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
    const sha64Pass = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const emojiBoundaryBody = "字".repeat(299) + "🔎" + "字".repeat(480);
    const longDeliveryBody = [
      "结论：已完成消息阅读区结构化排版与原生范围高亮，覆盖深浅主题与窄宽布局。",
      "改动清单：",
      "• 区分简报、进度、决策、交付、验收通过/返工、阻塞与普通讨论。",
      "• 支持中文小标题与列表识别，保留 Markdown 代码块与选择复制。",
      "• 使用 TextView.highlight_range 精确标注 UTF-16 范围。",
      "背景说明：此前消息列表将所有类型混排，40 位候选哈希前缀会淹没验证证据，且 @提及 被包成行内代码导致破坏原文。",
      "补充细节：第 7 行记录合成对照数据，用于验证长贴默认折叠并在展开后完整可读。",
      "补充细节：第 8 行确认不会把已交付误标为验证通过，且隐私路径 C:\\Users\\synthetic_private\\secret.txt 与 t11 会被脱敏。",
      "风险：需注意极端长单行中文在 360px 窄屏下的换行表现。",
      "验证：已执行 node tests/test_mod.mjs 全部回归，并核对深浅主题 4.5:1 对比度。",
      "下一步：等待 @verifier 复核 #4 的全部边界用例，关键词 tail_hidden_token_99。",
    ].join("\n");

    const msgSnapshot = response({
      active: {
        swarm: {
          swarm_id: "sw-msg-test",
          workspace_id: "synth-ws",
          title: "合成消息阅读与高亮验证",
          workflow: "team",
          review_status: "review",
          status: "active",
          goal: "验证消息分类、语义排版、UTF-16 高亮与长贴折叠。",
          candidate_sha: shaPass,
          post_count: 11,
        },
        members: [
          { name: "coordinator", role: "coordinator", agent_key: "codex", agent_label: "Codex", lifecycle: "active", state: "waiting" },
          { name: "api-worker", role: "worker", agent_key: "agy", agent_label: "Antigravity", lifecycle: "active", state: "working" },
          { name: "verifier", role: "verifier", agent_key: "pi", agent_label: "Pi", lifecycle: "active", state: "waiting" },
        ],
        posts: [
          {
            seq: 1,
            sender: "coordinator",
            kind: "brief",
            recipients: ["api-worker"],
            expanded_recipients: ["api-worker"],
            body: "目标：实现可扫读的消息流。\n下一步：请 @api-worker 处理 #1 并保留原文。",
            created_at: nowSec - 600,
          },
          {
            seq: 2,
            sender: "api-worker",
            kind: "progress",
            recipients: ["coordinator"],
            expanded_recipients: ["coordinator"],
            body: "进展：已完成基础解析器，准备自测。",
            created_at: nowSec - 500,
          },
          {
            seq: 3,
            sender: "coordinator",
            kind: "decision",
            recipients: ["verifier"],
            expanded_recipients: ["verifier"],
            body: "候选已生成 " + shaPass,
            created_at: nowSec - 400,
          },
          {
            seq: 4,
            sender: "api-worker",
            kind: "handoff",
            recipients: ["coordinator"],
            expanded_recipients: ["coordinator"],
            body: longDeliveryBody,
            created_at: nowSec - 300,
          },
          {
            seq: 5,
            sender: "verifier",
            kind: "verification",
            recipients: ["coordinator", "api-worker"],
            expanded_recipients: ["coordinator", "api-worker"],
            body: `fail ${shaFail} · 结论：窄屏下仍有遮挡。\n进展:123项待复核\n【验证】：需要重跑\n**结论**：既有粗体不重复加粗\n下一步：请 @api-worker 修复 #4 后重新提交。`,
            created_at: nowSec - 200,
          },
          {
            seq: 6,
            sender: "verifier",
            kind: "verification",
            recipients: ["coordinator"],
            expanded_recipients: ["coordinator"],
            body: `pass ${shaPass} · 证据：深浅主题、360/420/780 宽与 22 项可读性检查全部通过。`,
            created_at: nowSec - 100,
          },
          {
            seq: 7,
            sender: "system",
            kind: "blocked",
            recipients: [],
            expanded_recipients: [],
            body: "阻塞：等待人工确认审批后继续。",
            created_at: nowSec - 50,
          },
          {
            seq: 8,
            sender: "api-worker",
            kind: "post",
            recipients: ["verifier"],
            expanded_recipients: ["verifier"],
            body: [
              "🚀✅ 请 @verifier，复核 #6！",
              "邮箱 dev@example.com 与链接 https://example.com/@urluser/post#77 和 [文档 #66](https://example.com/@linkuser) 不应误高亮。",
              "行内代码 `@code-bot #9` 与代码块：",
              "```js",
              "// @fence-bot #8",
              "const ok = true;",
              "```",
            ].join("\n"),
            created_at: nowSec - 10,
          },
          {
            seq: 9,
            sender: "verifier",
            kind: "verification",
            recipients: ["coordinator"],
            expanded_recipients: ["coordinator"],
            body: `pass ${sha64Pass} · 证据：团队调研 64 位摘要候选复核通过，依据齐全。`,
            created_at: nowSec - 8,
          },
          {
            seq: 10,
            sender: "api-worker",
            kind: "handoff",
            recipients: ["coordinator"],
            expanded_recipients: ["coordinator"],
            body: "结论：本地自测已通过，请复核本次交付。",
            created_at: nowSec - 5,
          },
          {
            seq: 11,
            sender: "api-worker",
            kind: "post",
            recipients: ["coordinator"],
            expanded_recipients: ["coordinator"],
            body: emojiBoundaryBody,
            created_at: nowSec - 2,
          },
        ],
        edges: [],
        threads: [],
        tasks: [],
        task_summary: { done: 0, total: 1 },
      },
      activeSwarm: { swarm_id: "sw-msg-test", workflow: "team", review_status: "review", candidate_sha: shaPass },
      swarms: [{ swarm_id: "sw-msg-test", workspace_id: "synth-ws", title: "合成消息阅读与高亮验证", workflow: "team", review_status: "review", status: "active", post_count: 11 }],
      workspaces: [{ id: "synth-ws", access: "read" }],
    });

    const [msgPanel, loadMsgPanel] = start();
    mockResponse = msgSnapshot;
    await loadMsgPanel(liveCx);
    msgPanel.drawer = null;
    msgPanel.tab = "board";
    msgPanel.showFilterBar = true;

    const renderMsg = (themeObj = DARK_THEME, width = 780) => {
      recordedTextViews.length = 0;
      const res = renderWithTheme(msgPanel, themeObj, width);
      return { ...res, textViews: [...recordedTextViews] };
    };

    // 1. Real kind tags, verification pass/fail split, and handoff NOT mislabeled as pass
    const first = renderMsg(DARK_THEME, 780);
    const postChromeRuns = seq => first.runs.filter(r => r.ids.includes(`post-${seq}`) && r.tag !== "TextView").map(r => r.text).join("\n");
    assert(postChromeRuns(1).includes("简报"), "brief 消息应标为 简报");
    assert(postChromeRuns(2).includes("进度"), "progress 消息应标为 进度");
    assert(postChromeRuns(3).includes("决策"), "decision 消息应标为 决策");
    assert(postChromeRuns(4).includes("交付"), "handoff 消息应标为 交付");
    assert(!postChromeRuns(4).includes("验收通过") && !postChromeRuns(4).includes("验证通过"), "已交付不得误标为验证通过");
    assert(postChromeRuns(5).includes("验收返工"), "fail verification 应标为 验收返工");
    assert(postChromeRuns(5).includes(`候选 ${shaFail.slice(0, 8)}`), "fail verification 应展示简短候选标识");
    assert(postChromeRuns(6).includes("验收通过"), "pass verification 应标为 验收通过");
    assert(postChromeRuns(6).includes(`候选 ${shaPass.slice(0, 8)}`), "pass verification 应展示简短候选标识");
    assert(postChromeRuns(7).includes("阻塞"), "blocked 消息应标为 阻塞");

    // Verification evidence is foregrounded without 40-char prefix drowning it; raw text toggle reveals full original
    const tv6 = first.textViews.find(tv => tv.id.includes("-6-"));
    assert(tv6, "应渲染 #6 验收通过的正文 TextView");
    assert(!tv6.md.includes(shaPass), "验收正文默认不应被 40 位候选标识前缀淹没");
    assert(tv6.md.includes("**证据**：") && !tv6.md.includes("**证据：**"), "验收正文中的中英文冒号应置于粗体标记外以确保 GPUI/CommonMark 渲染");
    const tv5 = first.textViews.find(tv => tv.id.includes("-5-"));
    assert(tv5, "应渲染 #5 验收返工的正文 TextView");
    assert(tv5.md.includes("**结论**：窄屏下仍有遮挡。") && !tv5.md.includes("**结论：**"), "无空格中文冒号应渲染为 **结论**：窄屏");
    assert(tv5.md.includes("**进展**:123项待复核"), "无空格英文冒号与数字应渲染为 **进展**:123");
    assert(tv5.md.includes("【**验证**】：需要重跑"), "方括号/书名号标签应将括号与冒号置于粗体标记外");
    assert(tv5.md.includes("**结论**：既有粗体不重复加粗") && !tv5.md.includes("****"), "既有 Markdown 粗体不得重复加粗");
    const rawToggle6 = first.controls.find(c => c.id === "toggle-post-raw-6");
    assert(rawToggle6, "验收消息应提供查看原文切换控件");
    rawToggle6.click({}, { notify() {}, stop_propagation() {} });
    const withRaw6 = renderMsg(DARK_THEME, 780);
    const rawTv6 = withRaw6.textViews.find(tv => tv.id.startsWith("md-raw-sw-msg-test-6-"));
    assert(rawTv6 && rawTv6.md.includes(`pass ${shaPass} ·`), "展开查看原文后应可查完整 pass + 40 位候选标识原文");
    // Collapse raw back
    withRaw6.controls.find(c => c.id === "toggle-post-raw-6").click({}, { notify() {}, stop_propagation() {} });

    // 2. Native UTF-16 highlight ranges on post #8 (emoji, CJK punct, protected code/email/URL/link)
    const tv8 = first.textViews.find(tv => tv.id.includes("-8-"));
    assert(tv8, "应渲染 #8 讨论消息 TextView");
    assert.equal(tv8.rawHtml, false, "所有消息 TextView 必须保持 raw_html(false)");
    assert.equal(tv8.selectable, true, "所有消息 TextView 必须保留选择复制 selectable(true)");
    const highlightedTokens8 = tv8.highlights.map(h => tv8.md.slice(h.start, h.end));
    assert.deepEqual(highlightedTokens8, ["@verifier", "#6"], `UTF-16 范围应精确命中 @verifier 与 #6 且跳过代码/邮箱/URL/链接，实际: ${JSON.stringify(highlightedTokens8)}`);
    assert.notEqual(tv8.highlights[0].color, tv8.highlights[1].color, "@人 与 #帖子 应使用区分的高亮色");
    assert(tv8.md.includes("`@code-bot #9`") && tv8.md.includes("// @fence-bot #8"), "不得改写行内代码或代码块内容");

    // 3. Long post collapse / expand + privacy sanitization + search auto-expand & search highlight
    const tv4Fold = first.textViews.find(tv => tv.id.includes("-4-"));
    assert(tv4Fold && tv4Fold.id.endsWith("-fold"), "长交付贴默认应折叠展示关键前文");
    assert(tv4Fold.md.includes("**结论**：") && tv4Fold.md.includes("- 区分简报"), "长贴前文应结构化呈现结论与列表");
    assert(!tv4Fold.md.includes("tail_hidden_token_99"), "折叠态应隐藏尾部行");
    const expandBtn4 = first.controls.find(c => c.id === "toggle-post-expand-4");
    assert(expandBtn4 && expandBtn4.text.includes("展开全文") && expandBtn4.text.includes("风险"), "长贴展开按钮应保留隐藏章节提示");
    expandBtn4.click({}, { notify() {}, stop_propagation() {} });
    const afterExpand = renderMsg(DARK_THEME, 780);
    const tv4Full = afterExpand.textViews.find(tv => tv.id.includes("-4-"));
    assert(tv4Full && tv4Full.id.endsWith("-full") && tv4Full.md.includes("tail_hidden_token_99"), "点击展开后应显示完整正文");
    assert(!tv4Full.md.includes("synthetic_private") && !tv4Full.md.includes("t11"), "展开后仍须保持路径与终端脱敏");
    // Collapse back
    afterExpand.controls.find(c => c.id === "toggle-post-expand-4").click({}, { notify() {}, stop_propagation() {} });

    // Search in collapsed tail auto-expands & highlights without mutating source
    msgPanel.searchQuery = "tail_hidden_token_99";
    const afterSearch = renderMsg(DARK_THEME, 780);
    const tv4Search = afterSearch.textViews.find(tv => tv.id.includes("-4-"));
    assert(tv4Search && tv4Search.id.endsWith("-full"), "搜索命中折叠尾部时应自动展开该贴");
    const searchHits = tv4Search.highlights.filter(h => tv4Search.md.slice(h.start, h.end) === "tail_hidden_token_99");
    assert.equal(searchHits.length, 1, "搜索命中应通过 highlight_range 精确标注 UTF-16 范围");
    assert(tv4Search.highlights.at(-1).start === searchHits[0].start, "搜索高亮应在提及/引用之后绘制以保持可见");
    msgPanel.searchQuery = "";

    // Repro & regression: searching plain-text Chinese section labels formatted as **标签**： in long delivery post
    for (const [labelQuery, expectExpand] of [
      ["风险：需注意", true],
      ["下一步：等待", true],
      ["结论：已完成", false],
    ]) {
      msgPanel.searchQuery = labelQuery;
      const resLabel = renderMsg(DARK_THEME, 780);
      const tv4Label = resLabel.textViews.find(tv => tv.id.includes("-4-"));
      assert(tv4Label, `搜索 "${labelQuery}" 应渲染 #4 交付贴`);
      if (expectExpand) {
        assert(tv4Label.id.endsWith("-full"), `搜索折叠尾部语义标签 "${labelQuery}" 时应自动展开长贴`);
      }
      const labelHits = tv4Label.highlights.filter(h => tv4Label.md.slice(h.start, h.end).replace(/\*\*/g, "") === labelQuery);
      assert(
        labelHits.length >= 1,
        `搜索 "${labelQuery}" 应在格式化后的 Markdown 中产生有效 UTF-16 搜索高亮，实际高亮: ${JSON.stringify(tv4Label.highlights.map(h => tv4Label.md.slice(h.start, h.end)))}`
      );
      assert(
        tv4Label.highlights.at(-1).start === labelHits.at(-1).start,
        `搜索 "${labelQuery}" 的高亮应绘制在最上层`
      );
    }

    // Repro & regression (#24): collapsing & re-expanding an auto-expanded long post under search
    msgPanel.searchQuery = "风险：需注意";
    const autoOpen4 = renderMsg(DARK_THEME, 780);
    assert(autoOpen4.textViews.find(tv => tv.id.includes("-4-"))?.id.endsWith("-full"), "搜索尾部命中应自动展开 #4");
    autoOpen4.controls.find(c => c.id === "toggle-post-expand-4").click({}, { notify() {}, stop_propagation() {} });
    const collapsedDuringSearch4 = renderMsg(DARK_THEME, 780);
    assert(collapsedDuringSearch4.textViews.find(tv => tv.id.includes("-4-"))?.id.endsWith("-fold"), "自动展开后点击收起正文应实际收起 #4");
    // Re-expand under the same search query
    collapsedDuringSearch4.controls.find(c => c.id === "toggle-post-expand-4").click({}, { notify() {}, stop_propagation() {} });
    const reExpandedDuringSearch4 = renderMsg(DARK_THEME, 780);
    assert(reExpandedDuringSearch4.textViews.find(tv => tv.id.includes("-4-"))?.id.endsWith("-full"), "收起后再次点击展开全文应可重新展开 #4");
    // Collapse again, then switch query: new tail query should auto-expand cleanly
    reExpandedDuringSearch4.controls.find(c => c.id === "toggle-post-expand-4").click({}, { notify() {}, stop_propagation() {} });
    msgPanel.searchQuery = "下一步：等待";
    const switchedQuery4 = renderMsg(DARK_THEME, 780);
    assert(switchedQuery4.textViews.find(tv => tv.id.includes("-4-"))?.id.endsWith("-full"), "切换新搜索词命中尾部时应重新自动展开 #4");
    // Clearing search must NOT leave auto-expanded post stuck open in regular state
    msgPanel.searchQuery = "";
    const clearedSearch4 = renderMsg(DARK_THEME, 780);
    assert(clearedSearch4.textViews.find(tv => tv.id.includes("-4-"))?.id.endsWith("-fold"), "清除搜索后自动展开不得污染常规展开状态，#4 应恢复折叠");
    // Re-searching the original query A after A(collapse) -> B -> clear -> A must auto-expand again (#26)
    msgPanel.searchQuery = "风险：需注意";
    const reSearchA4 = renderMsg(DARK_THEME, 780);
    assert(reSearchA4.textViews.find(tv => tv.id.includes("-4-"))?.id.endsWith("-full"), "A收起→B→清空→再搜A 时应重新自动展开 #4");
    // Also verify empty-result intermediate query resets collapse state
    reSearchA4.controls.find(c => c.id === "toggle-post-expand-4").click({}, { notify() {}, stop_propagation() {} });
    assert(renderMsg(DARK_THEME, 780).textViews.find(tv => tv.id.includes("-4-"))?.id.endsWith("-fold"), "再次手动收起 #4 应生效");
    msgPanel.searchQuery = "no_such_match_xyz_999";
    renderMsg(DARK_THEME, 780);
    msgPanel.searchQuery = "风险：需注意";
    assert(renderMsg(DARK_THEME, 780).textViews.find(tv => tv.id.includes("-4-"))?.id.endsWith("-full"), "经过空结果检索后再搜A 应重新自动展开 #4");

    // Search matching 40-char SHA auto-reveals verification raw text, and 收起原文/查看原文 must work cleanly
    msgPanel.searchQuery = shaPass.slice(0, 16);
    const shaSearch = renderMsg(DARK_THEME, 780);
    const rawShaTv = shaSearch.textViews.find(tv => tv.id.startsWith("md-raw-sw-msg-test-6-"));
    assert(rawShaTv && rawShaTv.highlights.some(h => rawShaTv.md.slice(h.start, h.end) === shaPass.slice(0, 16)), "搜索命中候选哈希时应自动展开并高亮原文");
    shaSearch.controls.find(c => c.id === "toggle-post-raw-6").click({}, { notify() {}, stop_propagation() {} });
    const shaCollapsed = renderMsg(DARK_THEME, 780);
    assert(!shaCollapsed.textViews.some(tv => tv.id.startsWith("md-raw-sw-msg-test-6-")), "搜索自动打开原文后点击收起原文应实际收起");
    shaCollapsed.controls.find(c => c.id === "toggle-post-raw-6").click({}, { notify() {}, stop_propagation() {} });
    const shaReopened = renderMsg(DARK_THEME, 780);
    assert(shaReopened.textViews.some(tv => tv.id.startsWith("md-raw-sw-msg-test-6-")), "收起原文后再次点击查看原文应可重新打开");
    // Exact A(collapse) -> B -> clear -> A sequence for candidate raw text (#26)
    shaReopened.controls.find(c => c.id === "toggle-post-raw-6").click({}, { notify() {}, stop_propagation() {} });
    assert(!renderMsg(DARK_THEME, 780).textViews.some(tv => tv.id.startsWith("md-raw-sw-msg-test-6-")), "候选原文再次收起应生效");
    msgPanel.searchQuery = sha64Pass.slice(0, 16);
    assert(renderMsg(DARK_THEME, 780).textViews.some(tv => tv.id.startsWith("md-raw-sw-msg-test-9-")), "切换搜索 64 位候选哈希 B 应自动打开 #9 原文");
    msgPanel.searchQuery = "";
    const shaCleared = renderMsg(DARK_THEME, 780);
    assert(!shaCleared.textViews.some(tv => tv.id.startsWith("md-raw-sw-msg-test-6-")), "清除搜索后自动打开原文不得污染常规状态");
    msgPanel.searchQuery = shaPass.slice(0, 16);
    assert(renderMsg(DARK_THEME, 780).textViews.some(tv => tv.id.startsWith("md-raw-sw-msg-test-6-")), "候选原文 A收起→B→清空→再搜A 时应重新自动打开原文");
    msgPanel.searchQuery = "";

    // 4. Filter chips (brief / done / all) & replay work cleanly
    first.controls.find(c => c.id === "flt-brief").click({}, liveCx);
    const briefOnly = renderMsg(DARK_THEME, 780);
    assert(briefOnly.runs.some(r => r.ids.includes("post-1")) && !briefOnly.runs.some(r => r.ids.includes("post-8")), "简报筛选应仅保留 brief 帖子");
    msgPanel.kindFilter = "all";
    msgPanel.replaySeq = 2;
    const replayed = renderMsg(DARK_THEME, 780);
    assert(replayed.runs.some(r => r.text.includes("回放至 #2")) && !replayed.runs.some(r => r.ids.includes("post-3")), "回放模式应保留状态提示并按 seq 过滤");
    msgPanel.replaySeq = null;

    // 5. 64-char hex verification digest (research team) + handoff saying "通过" stays 交付
    assert(postChromeRuns(9).includes("验收通过"), "64 位摘要 pass verification 应标为 验收通过");
    assert(postChromeRuns(9).includes(`候选 ${sha64Pass.slice(0, 8)}`), "64 位摘要 verification 应展示简短候选标识");
    const tv9 = first.textViews.find(tv => tv.id.includes("-9-"));
    assert(tv9 && !tv9.md.includes(sha64Pass) && tv9.md.includes("团队调研 64 位摘要候选复核通过"), "64 位验收正文应突出证据而非被前缀淹没");
    first.controls.find(c => c.id === "toggle-post-raw-9").click({}, { notify() {}, stop_propagation() {} });
    const withRaw9 = renderMsg(DARK_THEME, 780);
    const rawTv9 = withRaw9.textViews.find(tv => tv.id.startsWith("md-raw-sw-msg-test-9-"));
    assert(rawTv9 && rawTv9.md.includes(`pass ${sha64Pass} ·`), "64 位验收点击查看原文应可查完整 64 位摘要原文");
    withRaw9.controls.find(c => c.id === "toggle-post-raw-9").click({}, { notify() {}, stop_propagation() {} });

    assert(postChromeRuns(10).includes("交付"), "正文含“通过”的普通 handoff 仍须标为 交付");
    assert(!postChromeRuns(10).includes("验收通过") && !postChromeRuns(10).includes("验证通过"), "正文含“通过”的普通 handoff 不得误标为验证通过");

    // 6. Surrogate-pair safe folding at 300-unit boundary (299 CJK + 🔎 + 480 CJK) across dark/light & 360/420/780
    const hasLoneSurrogate = s => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
          if (next < 0xdc00 || next > 0xdfff) return true;
          i += 1;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return true;
        }
      }
      return false;
    };
    for (const [tName, tObj] of [["dark", DARK_THEME], ["light", LIGHT_THEME]]) {
      for (const w of [360, 420, 780]) {
        const res = renderMsg(tObj, w);
        const tv11 = res.textViews.find(tv => tv.id.includes("-11-"));
        assert(tv11 && tv11.id.endsWith("-fold"), `${tName}/${w}px 边界长贴应默认折叠`);
        assert(!hasLoneSurrogate(tv11.md), `${tName}/${w}px 折叠边界不得切断 UTF-16 代理对产生孤立代理`);
        assert(typeof tv11.md.isWellFormed !== "function" || tv11.md.isWellFormed(), `${tName}/${w}px 折叠文本应为合法 UTF-16`);
        const lowContrast = res.runs.filter(r => isSubstantiveText(r.text) && (r.contrast == null || r.contrast < 4.5));
        assert.equal(lowContrast.length, 0, `消息流 ${tName}/${w}px 存在对比度不足: ${lowContrast.slice(0, 3).map(formatRunSample).join(" ; ")}`);
        assert(res.textViews.every(tv => tv.rawHtml === false && tv.selectable === true), `消息流 ${tName}/${w}px 所有 TextView 均须禁用 raw_html 并保留 selectable`);
      }
    }
    first.controls.find(c => c.id === "toggle-post-expand-11").click({}, { notify() {}, stop_propagation() {} });
    const afterExpand11 = renderMsg(DARK_THEME, 780);
    const tv11Full = afterExpand11.textViews.find(tv => tv.id.includes("-11-"));
    assert(tv11Full && tv11Full.id.endsWith("-full") && tv11Full.md.includes("🔎") && !hasLoneSurrogate(tv11Full.md), "展开边界长贴后应完整保留 🔎 代理对");
    afterExpand11.controls.find(c => c.id === "toggle-post-expand-11").click({}, { notify() {}, stop_propagation() {} });

    console.log("Message reading, formatting & UTF-16 highlight tests passed");
  } finally {
    sandbox.TextView.markdown = origMarkdown;
    currentTheme = null;
  }
}
