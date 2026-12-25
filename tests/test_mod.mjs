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
console.log("GPUI Swarm VM tests passed");
