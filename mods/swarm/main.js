// homeManager Swarm · 原生协作看板
import { View, div, svg, image, PathBuilder } from "gpui-kit";
import {
  h_flex,
  v_flex,
  InputState,
  Input,
  TextView,
  ScrollHandle,
  SliderState,
  Slider,
  SliderTrack,
  SliderIndicator,
  SliderThumb,
} from "gpui-base";
import {
  spaces,
  panes,
  terminals,
  theme,
  exec,
  home,
  appHome,
  readTextFile,
  checking,
  run,
  layout,
  window as herdrWindow,
  props,
  closeOverlay,
  nextCommand,
  watchFolder,
  settings,
} from "herdr";

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

const REVIEW = {
  pending: "待提交",
  review: "验证中",
  awaiting_controller: "待主控复核",
  passed: "已通过",
  accepted: "已复核",
  rework: "需返工",
  exhausted: "返工次数已用尽",
};
const DISPATCH_REVIEW = {
  pending: "待交付",
  awaiting_controller: "待主控复核",
  rework: "已退回",
  exhausted: "已暂停 · 退回上限",
  accepted: "已复核",
};
const STATUS = { active: "进行中", paused: "已暂停", completed: "已完成", archived: "已归档" };
const CONTROL_HINT = "请通过当前 homeManager 主控 Skill 建群、启动或管理成员、写入文档及集成提交。干预请在看板公开发帖。";
const DISPATCH_CONTROL_HINT = "请通过当前 homeManager 主控 Skill 发起派发、复核结果或退回重做。干预请在看板公开发帖。";

function workflowKind(swarm) {
  return swarm?.workflow === "dispatch" ? "dispatch" : "team";
}

function isDispatchSwarm(swarm) {
  return workflowKind(swarm) === "dispatch";
}

function reviewBadgeMeta(c, swarm) {
  const dispatch = isDispatchSwarm(swarm);
  const rs = swarm?.review_status;
  if (dispatch) {
    if (rs === "awaiting_controller") return { label: "待主控复核", short: "待复核", color: c.amber, bg: c.amberSoft, detail: "已交付，请由主控复核" };
    if (rs === "accepted") return { label: "已复核", short: "已复核", color: c.green, bg: c.greenSoft, detail: "主控复核已通过" };
    if (rs === "rework") return { label: "已退回", short: "已退回", color: c.amber, bg: c.amberSoft, detail: "主控已退回，等待继续检查" };
    if (rs === "exhausted") return { label: "已暂停 · 退回上限", short: "已停", color: c.danger, bg: c.amberSoft, detail: "退回次数已用尽，请由主控决定" };
    return { label: DISPATCH_REVIEW[rs] || "待交付", short: "", color: c.muted, bg: c.cardRaised, detail: "单人只读检查中" };
  }
  if (rs === "passed" || rs === "accepted") return { label: REVIEW[rs], short: "已通过", color: c.green, bg: c.greenSoft, detail: "" };
  if (rs === "awaiting_controller") return { label: REVIEW[rs], short: "待复核", color: c.amber, bg: c.amberSoft, detail: "" };
  if (rs === "review") return { label: REVIEW[rs], short: "验证中", color: c.blue, bg: c.blueSoft, detail: "" };
  if (rs === "rework") return { label: REVIEW[rs], short: "需返工", color: c.amber, bg: c.amberSoft, detail: "" };
  if (rs === "exhausted") return { label: REVIEW[rs], short: "返工上限", color: c.danger, bg: c.amberSoft, detail: "" };
  return { label: REVIEW[rs] || "未知", short: "", color: c.muted, bg: c.cardRaised, detail: "" };
}

function taskStatusMeta(c, status) {
  if (status === "done") return { label: "已完成", dot: c.green, color: c.green, bg: c.greenSoft };
  if (status === "awaiting_controller") return { label: "待主控复核", dot: c.amber, color: c.amber, bg: c.amberSoft };
  if (status === "blocked") return { label: "待处理", dot: c.amber, color: c.amber, bg: c.amberSoft };
  if (status === "in_progress") return { label: "进行中", dot: c.blue, color: c.blue, bg: c.blueSoft };
  return { label: "待开始", dot: c.dim, color: c.dim, bg: c.cardRaised };
}

function displayText(value) {
  return String(value ?? "")
    .replace(/(?:\b[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|root|private|tmp|var|mnt|repo|workspace)\/)[^\r\n]*/gi, "[路径已隐藏]")
    .replace(/\bt[0-9][a-z0-9]*\b/gi, "[终端]");
}

const JOURNAL = { trace: "轨迹", memory: "记忆", reflection: "反思" };
const TABS = ["overview", "board", "members", "graph", ...Object.keys(JOURNAL)];

function reapTarget(member) {
  return member?.name && member.name !== "coordinator" && member.role !== "coordinator"
    && !["killed", "stopped"].includes(member.lifecycle) && member.state !== "stopped";
}

function needsStartupApproval(member) {
  return /启动待授权|待授权或启动未就绪|startup approval/i.test(member.delivery_error || "");
}

const ROLE_LABELS = {
  coordinator: "协调者",
  worker: "执行者",
  verifier: "验证者",
  monitor: "观察者",
};

const WORKER_TONES = ["blue", "emerald", "violet", "amber"];

function hashString(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function workerTone(member) {
  if (!member) return "blue";
  if (member.role === "verifier") return "blue";
  if (member.role === "monitor") return "amber";
  return WORKER_TONES[hashString(member.name) % WORKER_TONES.length];
}

function memberAvatarPath(member, muted = false) {
  if (member?.role === "coordinator" || member?.name === "coordinator") {
    return "mods/swarm/avatar-queen.svg";
  }
  if (muted || member?.lifecycle === "killed") {
    return "mods/swarm/avatar-worker-muted.svg";
  }
  return `mods/swarm/avatar-worker-${workerTone(member)}.svg`;
}

function memberBeePath(member, muted = false) {
  if (member?.role === "coordinator" || member?.name === "coordinator") {
    return "mods/swarm/bee-queen.svg";
  }
  if (muted) {
    return "mods/swarm/bee-worker-muted.svg";
  }
  return `mods/swarm/bee-worker-${workerTone(member)}.svg`;
}

function agentIcon(meta, size, color) {
  if (!meta?.icon) return null;
  return meta.tint
    ? svg(meta.icon).size(size).flex_none().text_color(color)
    : image(meta.icon).w(size).h(size).flex_none();
}

function isDarkHex(hex) {
  if (typeof hex !== "string" || !hex.startsWith("#") || hex.length < 7) return true;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return true;
  return 0.299 * r + 0.587 * g + 0.114 * b < 132;
}

function buildPalette(t) {
  const dark = isDarkHex(t.background || t.surface);
  if (dark) {
    return {
      dark: true,
      bg: "#0b0c0e",
      card: "#121417",
      cardRaised: "#181b20",
      cardHover: "#1a1e24",
      inputBg: "#14161b",
      border: "#23262e",
      borderSubtle: "#1b1e25",
      fg: "#f3f4f6",
      body: "#d4d8e1",
      muted: "#8f96a3",
      dim: "#68707d",
      green: "#77be6b",
      greenSoft: "#1c2d1f",
      greenHexFill: "#161b17",
      blue: "#5b8ef0",
      blueSoft: "#182236",
      blueHexFill: "#161a23",
      amber: "#eab308",
      amberSoft: "#2b2312",
      amberHexFill: "#201c14",
      danger: t.blocked || "#f87171",
      hexFillIdle: "#15171a",
      hexBorderIdle: "#303540",
      pillBg: "#1e222b",
      pillText: "#e5e7eb",
      trackBg: "#2a2e38",
      trackFill: "#e5e7eb",
      solid: "#f3f4f6",
      solidFg: "#0b0c0e",
      accent: t.accent || "#5b8ef0",
      working: t.working || "#5b8ef0",
    };
  }
  return {
    dark: false,
    bg: t.background || "#f8fafc",
    card: t.surface || "#ffffff",
    cardRaised: t.raised || "#f1f5f9",
    cardHover: t.hover || "#e2e8f0",
    inputBg: t.background || "#ffffff",
    border: t.border || "#cbd5e1",
    borderSubtle: t.border || "#e2e8f0",
    fg: t.foreground || "#0f172a",
    body: t.foreground || "#1e293b",
    muted: t.muted || "#64748b",
    dim: t.dim || "#94a3b8",
    green: "#16a34a",
    greenSoft: "#dcfce7",
    greenHexFill: "#f0fdf4",
    blue: "#2563eb",
    blueSoft: "#dbeafe",
    blueHexFill: "#eff6ff",
    amber: "#d97706",
    amberSoft: "#fef3c7",
    amberHexFill: "#fffbeb",
    danger: t.blocked || "#dc2626",
    hexFillIdle: "#f1f5f9",
    hexBorderIdle: "#cbd5e1",
    pillBg: "#e2e8f0",
    pillText: "#0f172a",
    trackBg: "#cbd5e1",
    trackFill: "#0f172a",
    solid: t.solid || "#0f172a",
    solidFg: t.solid_foreground || "#ffffff",
    accent: t.accent || "#2563eb",
    working: t.working || "#2563eb",
  };
}

function formatBoardTimestamp(epochSeconds) {
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return "";
  const d = new Date(epochSeconds * 1000);
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${m}月${day}日 ${hh}:${mm}`;
}

function formatDurationSpan(posts) {
  if (!posts || posts.length < 2) return "刚刚";
  const first = Number(posts[0]?.created_at || 0);
  const last = Number(posts[posts.length - 1]?.created_at || 0);
  const secs = Math.max(0, Math.round(last - first));
  if (secs < 60) return `历时 ${Math.max(1, secs)}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `历时 ${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return remM > 0 ? `历时 ${hrs}h ${remM}m` : `over ${hrs}h`;
}

function truncateText(text, maxLen) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…";
}

function splitGoalHeadline(title, goal) {
  const g = String(goal || "").trim();
  const t = String(title || "").trim();
  if (!g) return { headline: t || "协作目标", subline: "" };
  const lines = g.split(/\n+/).map(l => l.trim()).filter(Boolean);
  if (lines.length >= 2) {
    return { headline: lines[0], subline: lines.slice(1).join(" ") };
  }
  // Split only on true sentence endings (Chinese period or English period+space), never arbitrary mid-sentence spaces
  const m = g.match(/^([^。.!?\n]{8,100}[。!?]|[^.\n]{8,100}\.(?=\s))\s+(.+)$/);
  if (m) {
    return { headline: m[1].trim(), subline: m[2].trim() };
  }
  if (t && t.toLowerCase() !== g.toLowerCase()) {
    return { headline: t, subline: g };
  }
  return { headline: g, subline: "" };
}

// Highlight @mentions and #seq tokens cleanly in Board Markdown without touching existing code blocks/spans
function enhanceBoardMarkdown(raw) {
  const text = String(raw || "");
  if (!text) return "";
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // preserve code blocks & inline code verbatim
      return part
        .replace(/(^|[\s(（\[])(@[a-zA-Z0-9][a-zA-Z0-9_-]{0,30})\b/g, "$1**`$2`**")
        .replace(/(^|[\s(（\[])(#[0-9]{1,5})\b/g, "$1`$2`");
    })
    .join("");
}

function paintPath(path, color) {
  const w = globalThis.window;
  if (w && typeof w.paint_path === "function" && path) {
    return w.paint_path(path, color);
  }
  return null;
}

function hexPolygonPoints(cx, cy, r) {
  const pts = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 3) * i; // Flat-top hexagon (0°, 60°, 120°, 180°, 240°, 300°)
    pts.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
  }
  return pts;
}

function buildPolygonFill(pts) {
  if (!PathBuilder || typeof PathBuilder.fill !== "function") return null;
  return PathBuilder.fill().add_polygon(pts, true).build();
}

function buildPolygonStroke(pts, width) {
  if (!PathBuilder || typeof PathBuilder.stroke !== "function") return null;
  return PathBuilder.stroke(width).add_polygon(pts, true).build();
}

function buildArrowPaths(x1, y1, x2, y2, width, dashed = false, headLen = 8, curveOffset = 0) {
  if (!PathBuilder || typeof PathBuilder.stroke !== "function") return { line: null, head: null };
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;
  const nx = -uy;
  const ny = ux;

  const lineBuilder = PathBuilder.stroke(width);
  if (dashed && typeof lineBuilder.dash_array === "function") {
    lineBuilder.dash_array([5, 4]);
  }
  const mx = (x1 + x2) / 2 + nx * curveOffset;
  const my = (y1 + y2) / 2 + ny * curveOffset;

  let tx = ux;
  let ty = uy;
  if (Math.abs(curveOffset) > 0.5) {
    lineBuilder.move_to(x1, y1).curve_to(x2, y2, mx, my);
    const tdx = x2 - mx;
    const tdy = y2 - my;
    const tdist = Math.hypot(tdx, tdy) || 1;
    tx = tdx / tdist;
    ty = tdy / tdist;
  } else {
    lineBuilder.move_to(x1, y1).line_to(x2, y2);
  }
  const line = lineBuilder.build();

  const px = -ty;
  const py = tx;
  const baseX = x2 - tx * headLen;
  const baseY = y2 - ty * headLen;
  const wing = headLen * 0.52;
  const head = buildPolygonFill([
    [x2, y2],
    [baseX + px * wing, baseY + py * wing],
    [baseX - px * wing, baseY - py * wing],
  ]);
  return { line, head };
}

function seqToSliderVal(seq, maxSeq) {
  if (!maxSeq || maxSeq <= 1 || seq === null) return 1000;
  const clamped = Math.max(1, Math.min(maxSeq, seq));
  return Math.round(((clamped - 1) / (maxSeq - 1)) * 1000);
}

function sliderValToSeq(val, maxSeq) {
  const num = Array.isArray(val) ? Number(val[0]) : Number(val);
  if (!maxSeq || maxSeq <= 1 || !Number.isFinite(num) || num >= 995) return null;
  const seq = Math.round(1 + (Math.max(0, Math.min(1000, num)) / 1000) * (maxSeq - 1));
  return seq >= maxSeq ? null : Math.max(1, seq);
}

export default class SwarmPanel extends View {
  init(initialProps, cx) {
    const p = { ...initialProps, ...props() };
    this.boundSwarmId = p.swarm || "";
    this.generation = 0;
    this.workspaces = [];
    this.overlayId = p.overlay || null;
    this.paneId = p.pane;
    this.width = this.overlayId ? 780 : 420;
    this.tab = TABS.includes(p.tab) ? p.tab : "overview";
    this.graphMode = "hive";
    this.drawer = null;

    this.swarms = [];
    this.selectedSwarmId = p.swarm || "";
    this.detail = null;
    this.busy = false;
    this.error = "";

    // Overview interactive state
    this.tasksExpanded = false;
    this.expandedThreads = new Set();

    // Board interactive state
    this.follow = true;
    this.memberFilter = "";
    this.searchQuery = "";
    this.showFilterBar = false;
    this.kindFilter = "all"; // "all" | "done" | "brief"
    this.selectedPostSeq = 0;
    this.expandedPosts = new Set();

    // Members interactive state
    this.foldedRetired = true;
    this.hoveredMember = null;
    this.reap = null;

    // Graph & Replay state
    this.replaySeq = null; // null = Live
    this.replayPlaying = false;
    this.replayPacing = "even"; // "even" | "realtime"
    this.replaySpeed = 1; // 0.5 | 1 | 2 | 4
    this.playbackTask = null;
    this.selectedHexId = "";

    // Docs drawer state (.herdr-swarm/ worktree handoffs)
    this.activeDocTab = "CONTEXT.md";


    this.inputFocused = false;
    this.boardScroll = ScrollHandle.new();
    this.handle = cx.focus_handle();

    // Retained slider state for Graph timeline scrubbing
    this.replaySlider = SliderState.new({ min: 0, max: 1000, step: 1, value: 1000 });
    this.replaySlider.on("change", (val, cx) => {
      const posts = this.detail?.posts ?? [];
      const maxSeq = posts.length ? posts[posts.length - 1].seq : 0;
      this.stopPlayback();
      this.replaySeq = sliderValToSeq(val, maxSeq);
      cx.notify();
    });

    // Retained inputs
    this.journalInput = InputState.new({ placeholder: "输入修订正文或复盘摘要" });
    this.journalInput.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.journalInput.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.resetJournal();
    this.searchInput = InputState.new({ placeholder: "搜索帖子" });
    this.searchInput.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.searchInput.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.searchInput.on("change", (_e, cx) => {
      this.searchQuery = this.searchInput.value();
      cx.notify();
    });

    this.postInput = InputState.new({ placeholder: "公开发帖，可 @成员 或 @all…" });
    this.postInput.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.postInput.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.postInput.on("submit", (_e, cx) => this.submitBoardPost(cx));

    this.watchHandle = null;
    this.watching = false;

    if (checking()) return;

    this.refresh(cx);
    this.startEventWatch(cx);

    cx.spawn(async cx => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.handle.focus();
          cx.notify();
        } else if (cmd === "toggle" || cmd === "collapse" || cmd === "expand") {
          this.toggleSidePanel(cmd, cx);
        } else if (cmd === "board") {
          run("mod.open", { name: "swarm" });
        } else if (cmd === "board-tab") {
          this.switchTab("board", cx);
        } else if (cmd === "mentions") {
          this.graphMode = "mentions";
          this.switchTab("graph", cx);
        } else if (cmd === "hive") {
          this.graphMode = "hive";
          this.switchTab("graph", cx);
        } else if (cmd === "docs") {
          this.drawer = "docs";
          cx.notify();
        } else if (TABS.includes(cmd)) {
          this.switchTab(cmd, cx);
        }
      }
    });

    cx.timer.every(5000, cx => {
      this.refresh(cx);
    });
  }

  async close() {
    this.closed = true;
    this.generation++;
    this.stopPlayback();
    if (this.watchHandle) {
      this.watchHandle.cancel();
      this.watchHandle = null;
    }
  }

  stopPlayback() {
    this.replayPlaying = false;
    if (this.playbackTask && typeof this.playbackTask.cancel === "function") {
      this.playbackTask.cancel();
    }
    this.playbackTask = null;
  }

  syncSliderToReplay() {
    const posts = this.detail?.posts ?? [];
    const maxSeq = posts.length ? posts[posts.length - 1].seq : 0;
    this.replaySlider.set_value(seqToSliderVal(this.replaySeq, maxSeq));
  }

  setReplaySeq(nextSeq, cx) {
    const posts = this.detail?.posts ?? [];
    const maxSeq = posts.length ? posts[posts.length - 1].seq : 0;
    if (!maxSeq || nextSeq === null || nextSeq >= maxSeq) {
      this.replaySeq = null;
    } else {
      this.replaySeq = Math.max(1, nextSeq);
    }
    this.syncSliderToReplay();
    cx.notify();
  }

  togglePlayback(cx) {
    const posts = this.detail?.posts ?? [];
    const maxSeq = posts.length ? posts[posts.length - 1].seq : 0;
    if (maxSeq <= 1) return;
    if (this.replayPlaying) {
      this.stopPlayback();
      cx.notify();
      return;
    }
    if (this.replaySeq === null || this.replaySeq >= maxSeq) {
      this.replaySeq = 1;
      this.syncSliderToReplay();
    }
    this.replayPlaying = true;
    cx.notify();
    this.schedulePlaybackStep(cx);
  }

  schedulePlaybackStep(cx) {
    if (!this.replayPlaying) return;
    const posts = this.detail?.posts ?? [];
    const maxSeq = posts.length ? posts[posts.length - 1].seq : 0;
    const curSeq = this.replaySeq === null ? maxSeq : this.replaySeq;
    let delayMs = Math.round(720 / this.replaySpeed);
    if (this.replayPacing === "realtime") {
      const idx = posts.findIndex(p => p.seq === curSeq);
      if (idx >= 0 && idx + 1 < posts.length) {
        const dtSec = Math.max(0.2, Number(posts[idx + 1].created_at || 0) - Number(posts[idx].created_at || 0));
        delayMs = Math.round(Math.max(180, Math.min(1800, dtSec * 120)) / this.replaySpeed);
      }
    }
    this.playbackTask = cx.timer.after(Math.max(90, delayMs), cx => {
      if (!this.replayPlaying) return;
      const all = this.detail?.posts ?? [];
      const top = all.length ? all[all.length - 1].seq : 0;
      const nowSeq = this.replaySeq === null ? top : this.replaySeq;
      if (nowSeq >= top) {
        this.replaySeq = null;
        this.syncSliderToReplay();
        this.stopPlayback();
        cx.notify();
        return;
      }
      const next = nowSeq + 1;
      if (next >= top) {
        this.replaySeq = null;
        this.syncSliderToReplay();
        this.stopPlayback();
        cx.notify();
        return;
      }
      this.replaySeq = next;
      this.syncSliderToReplay();
      cx.notify();
      this.schedulePlaybackStep(cx);
    });
  }

  isPanelShown() {
    if (this.closed || !herdrWindow()?.visible) return false;
    if (this.overlayId) return true;
    if (this.paneId) {
      const pane = panes().find(p => p.pane === this.paneId);
      return Boolean(pane && spaces().some(s => s.active && s.tabs?.some(t => t.active && t.id === pane.tab)));
    }
    const root = layout();
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    if (!panel || !body) return true;
    const hasSwarmSlot = (body.children ?? []).some(c => c.id === "swarm");
    if (!hasSwarmSlot) return true;
    return !panel.hidden && body.active === "swarm";
  }

  toggleSidePanel(mode, cx) {
    const root = layout();
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    if (!panel || !body) {
      run("mod.open", { name: "swarm" });
      return;
    }
    const active = !panel.hidden && body.active === "swarm";
    if (mode === "collapse" || (mode === "toggle" && active)) {
      run("layout.hide", { id: "panel" });
    } else {
      run("layout.select", { stack: "panel-body", child: "swarm" });
      run("layout.show", { id: "panel" });
      this.refresh(cx);
    }
    cx.notify();
  }

  async installation() {
    if (this.binding) return this.binding;
    const raw = await readTextFile(appHome() + "/mods/swarm/hub.json");
    const pin = raw ? JSON.parse(raw) : {};
    const windows = herdrWindow()?.platform === "windows";
    const absolute = path => typeof path === "string" &&
      (windows ? /^[A-Za-z]:[\\/]/.test(path) : path.startsWith("/"));
    if (pin.python && !absolute(pin.python)) throw new Error("无效的 Python 绑定");
    if (pin.state_dir && !absolute(pin.state_dir)) throw new Error("无效的状态目录");
    // Older installs only pinned the hub. Do not accept executables from panel props.
    this.binding = {
      python: pin.python || (windows ? "python3.exe" : "python3"),
      events: (pin.state_dir || home() + "/.config/herdr-swarm") + "/events",
    };
    return this.binding;
  }

  startEventWatch(cx) {
    if (this.watching) return;
    this.watching = true;
    cx.spawn(async cx => {
      for (;;) {
        try {
          const w = watchFolder((await this.installation()).events);
          this.watchHandle = w;
          const changed = await w;
          if (!changed || changed.length === 0) break;
          this.refresh(cx);
        } catch {
          break;
        }
      }
      this.watching = false;
    });
  }

  async command(args) {
    const memory = args[0] === "memory" && ["forget", "correct", "approve"].includes(args[1]);
    if (checking() || !(memory || ["snapshot", "post", "set", "diff", "reflect", "reap"].includes(args[0]))) throw new Error("操作不可用");
    const { python } = this.binding || await this.installation();
    const res = await exec(python, ["-X", "utf8", "-B", appHome() + "/mods/swarm/swarm.py", ...args]);
    const parsed = JSON.parse(res.stdout);
    if (res.code !== 0 || !parsed.ok) throw new Error("操作失败");
    return parsed.data;
  }

  selectSwarm(id, cx) {
    if (this.boundSwarmId || id === this.detail?.swarm?.swarm_id) return;
    // Invalidate even A → B → A replies, including pending writes and Diff.
    this.generation++;
    this.selectedSwarmId = id;
    this.reap = null;
    this.resetJournal();
    this.detail = this.diffSnapshot = this.drawer = null;
    this.busy = false;
    this.error = this.memberFilter = this.searchQuery = this.selectedHexId = "";
    this.hoveredMember = null;
    this.showFilterBar = this.tasksExpanded = false;
    this.postInput.set_value("");
    this.searchInput.set_value("");
    this.kindFilter = "all";
    this.follow = true;
    this.lastMaxSeq = this.selectedPostSeq = 0;
    this.expandedThreads.clear();
    this.expandedPosts.clear();
    this.activeDocTab = "CONTEXT.md";
    this.stopPlayback();
    this.replaySeq = null;
    this.replaySlider.set_value(1000);
    this.refresh(cx);
    cx.notify();
  }

  refresh(cx) {
    if (checking() || this.busy || !this.isPanelShown()) return;
    this.busy = true;
    const generation = this.generation;
    const id = this.boundSwarmId || this.selectedSwarmId;
    cx.spawn(async cx => {
      try {
        const snap = await this.command(id ? ["snapshot", "--swarm", id] : ["snapshot"]);
        if (generation !== this.generation) return;
        this.swarms = snap.swarms || [];
        this.workspaces = snap.workspaces || [];
        if (id && snap.active?.swarm?.swarm_id !== id) throw new Error("群不匹配");
        const active = snap.active ? { ...snap.active } : null;
        if (active?.swarm && snap.activeSwarm && snap.activeSwarm.swarm_id === active.swarm.swarm_id) {
          active.swarm = {
            ...active.swarm,
            workflow: active.swarm.workflow ?? snap.activeSwarm.workflow,
            review_status: active.swarm.review_status ?? snap.activeSwarm.review_status,
            candidate_sha: active.swarm.candidate_sha ?? snap.activeSwarm.candidate_sha,
          };
        }
        this.detail = active;
        if (this.reap?.preview && !this.reapMatches(this.reap)) this.reap = null;
        if (this.detail?.swarm?.swarm_id) {
          this.selectedSwarmId = this.detail.swarm.swarm_id;
          const posts = this.filteredPosts();
          if (posts.length > 0) {
            const prevMax = this.lastMaxSeq || 0;
            const curMax = this.detail.swarm.post_count || 0;
            this.lastMaxSeq = curMax;
            if (this.follow && curMax > prevMax) {
              this.selectedPostSeq = posts[posts.length - 1].seq;
              this.boardScroll.scroll_to_item(Math.max(0, posts.length - 1));
            } else if (!this.selectedPostSeq) {
              this.selectedPostSeq = posts[posts.length - 1].seq;
            }
          }
          if (this.replaySeq === null) {
            this.replaySlider.set_value(1000);
          }
        }
        this.error = "";
      } catch {
        if (generation !== this.generation) return;
        this.detail = this.drawer = this.diffSnapshot = null;
        this.reap = null;
        this.error = "无法读取当前群，请刷新或联系 homeManager 主控检查授权。";
      } finally {
        if (generation === this.generation) {
          this.busy = false;
          cx.notify();
        }
      }
    });
  }

  // Fuse persisted member snapshot with Herdr's instant live terminals() & panes() signals
  enrichedMembers() {
    const raw = this.detail?.members ?? [];
    if (!raw.length) return [];
    const liveTermMap = new Map(terminals().map(t => [t.address, t]));
    const paneByTerm = new Map(panes().filter(p => p.terminal).map(p => [p.terminal, p]));
    return raw.map(m => {
      const term = m.terminal_address ? liveTermMap.get(m.terminal_address) : null;
      const pane = m.terminal_address ? paneByTerm.get(m.terminal_address) : null;
      let state = m.state;
      if (m.lifecycle === "killed") {
        state = "killed";
      } else if (m.lifecycle === "stopped" && m.delivery_error?.startsWith("终端已回收")) {
        state = "stopped";
      } else if (m.delivery_error || state === "blocked") {
        state = "blocked";
      } else if (term) {
        if (term.state !== "live") state = "stopped";
        else if (term.status === "blocked" || term.status === "error") state = "blocked";
        else if (term.status === "working") state = "working";
        else if (["idle", "done"].includes(term.status)) state = "waiting";
        else state = "unknown";
      }
      const prog = pane?.program ?? term?.program ?? null;
      return {
        ...m,
        state,
        hasPane: Boolean(pane),
        paneId: pane?.pane ?? null,
        icon: prog?.icon || m.icon,
        tint: prog?.icon ? Boolean(prog.tint) : Boolean(m.tint),
        generation: this.generation,
      };
    });
  }

  filteredPosts() {
    const all = this.detail?.posts ?? [];
    const maxSeq = this.replaySeq !== null ? this.replaySeq : Infinity;
    const f = this.memberFilter.trim().toLowerCase();
    const q = (this.searchQuery || "").trim().toLowerCase();
    return all.filter(p => {
      if (p.seq > maxSeq) return false;
      if (this.kindFilter === "done") {
        const isDone = ["handoff", "verification", "done"].includes(p.kind);
        if (!isDone) return false;
      } else if (this.kindFilter === "brief" && p.kind !== "brief") {
        return false;
      }
      if (f) {
        const matchMember =
          p.sender === f ||
          (p.recipients ?? []).includes(f) ||
          (p.expanded_recipients ?? []).includes(f);
        if (!matchMember) return false;
      }
      if (q) {
        const hay = `#${p.seq} @${p.sender} ${(p.recipients ?? []).map(r => `@${r}`).join(" ")} ${p.body || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  // Synthesize threads/tasks fallback if detail came from an older snapshot or synthetic mock
  resolvedThreadsAndTasks(members) {
    const sw = this.detail?.swarm;
    const dispatch = isDispatchSwarm(sw);
    const normalizeThread = (th, allTasks) => {
      const thTasks = Array.isArray(th.tasks) && th.tasks.length > 0
        ? th.tasks
        : allTasks.filter(tk => tk.thread_id === th.id);
      const doneCount = thTasks.length ? thTasks.filter(tk => tk.status === "done").length : (th.done_count ?? 0);
      const awaitingCount = thTasks.filter(tk => tk.status === "awaiting_controller").length;
      const totalCount = thTasks.length || (th.total_count ?? 0);
      let status = th.status || "pending";
      if (thTasks.some(tk => tk.status === "blocked") || status === "blocked") {
        status = "blocked";
      } else if (awaitingCount > 0 || status === "awaiting_controller") {
        status = "awaiting_controller";
      } else if (totalCount > 0 && doneCount === totalCount) {
        status = "done";
      } else if (thTasks.some(tk => tk.status === "in_progress") || status === "active") {
        status = "active";
      } else {
        status = "pending";
      }
      return {
        ...th,
        tasks: thTasks,
        done_count: doneCount,
        awaiting_count: awaitingCount,
        total_count: totalCount,
        status,
      };
    };

    if (Array.isArray(this.detail?.threads) && this.detail.threads.length > 0) {
      const tasks = Array.isArray(this.detail?.tasks) ? this.detail.tasks : [];
      const threads = this.detail.threads.map(th => normalizeThread(th, tasks));
      const done = tasks.length
        ? tasks.filter(x => x.status === "done").length
        : (this.detail?.task_summary?.done ?? 0);
      const awaiting = tasks.filter(x => x.status === "awaiting_controller").length;
      const total = tasks.length || (this.detail?.task_summary?.total ?? 0);
      return { threads, tasks, summary: { done, awaiting, total } };
    }

    const nonCoord = members.filter(m => m.role !== "coordinator" && m.role !== "monitor");
    const existingTasks = Array.isArray(this.detail?.tasks) && this.detail.tasks.length > 0 ? this.detail.tasks : null;
    const tasks = existingTasks || nonCoord.map(m => {
      let status = m.state === "blocked" ? "blocked" : m.state === "working" ? "in_progress" : m.lifecycle === "killed" ? "done" : "pending";
      if (dispatch) {
        if (sw?.review_status === "awaiting_controller") status = "awaiting_controller";
        else if (sw?.review_status === "accepted") status = "done";
      }
      return {
        id: `auto-${m.name}`,
        thread_id: !dispatch && m.role === "verifier" ? "verification-gate" : "other",
        title: truncateText(m.brief || m.last_summary || `@${m.name}`, 72),
        member: m.name,
        status,
        completed_seq: m.last_post_seq || 0,
      };
    });
    const threads = [];
    const verifiers = dispatch ? [] : nonCoord.filter(m => m.role === "verifier");
    const workers = dispatch ? nonCoord : nonCoord.filter(m => m.role !== "verifier");
    if (workers.length) {
      const wt = tasks.filter(tk => !verifiers.length || tk.thread_id !== "verification-gate");
      const done = wt.filter(tk => tk.status === "done").length;
      const awaiting = wt.filter(tk => tk.status === "awaiting_controller").length;
      threads.push({
        id: "other",
        title: workers.length === 1 ? truncateText(workers[0].name, 36) : "其他任务",
        description: dispatch ? "单人只读检查任务。" : `${workers.length} 名成员正在公开协作。`,
        members: workers.map(w => w.name),
        tasks: wt,
        done_count: done,
        awaiting_count: awaiting,
        total_count: wt.length,
        status: workers.some(w => w.state === "blocked")
          ? "blocked"
          : awaiting > 0
          ? "awaiting_controller"
          : wt.length > 0 && done === wt.length
          ? "done"
          : "active",
      });
    }
    if (verifiers.length) {
      const vt = tasks.filter(tk => tk.thread_id === "verification-gate");
      const done = vt.filter(tk => tk.status === "done").length;
      const awaiting = vt.filter(tk => tk.status === "awaiting_controller").length;
      threads.push({
        id: "verification-gate",
        title: "最终验证",
        description: "检查分支并执行测试。",
        members: verifiers.map(v => v.name),
        tasks: vt,
        done_count: done,
        awaiting_count: awaiting,
        total_count: vt.length,
        status: verifiers.some(v => v.state === "blocked")
          ? "blocked"
          : awaiting > 0
          ? "awaiting_controller"
          : vt.length > 0 && done === vt.length
          ? "done"
          : "active",
      });
    }
    return {
      threads,
      tasks,
      summary: {
        done: tasks.filter(x => x.status === "done").length,
        awaiting: tasks.filter(x => x.status === "awaiting_controller").length,
        total: tasks.length,
      },
    };
  }

  // Recompute Hive & Mentions topology dynamically at curSeq for interactive timeline scrubbing!
  computeGraphSnapshot(members) {
    const allPosts = this.detail?.posts ?? [];
    const maxSeq = allPosts.length ? allPosts[allPosts.length - 1].seq : 0;
    const isLive = this.replaySeq === null;
    const curSeq = isLive ? maxSeq : Math.min(this.replaySeq, maxSeq);
    const visiblePosts = allPosts.filter(p => p.seq <= curSeq);
    const latestPost = visiblePosts.length ? visiblePosts[visiblePosts.length - 1] : null;
    const memberMap = new Map(members.map(m => [m.name, m]));
    const { threads: baseThreads, tasks: baseTasks } = this.resolvedThreadsAndTasks(members);
    const sw = this.detail?.swarm;
    const steps = sw?.review_steps;
    let replayState = null;
    if (!isLive && isDispatchSwarm(sw) && steps?.length) {
      replayState = "in_progress";
      for (const step of steps) {
        if (step.seq > curSeq) break;
        replayState = step.status;
      }
    }

    const taskDoneAtSeq = tk => {
      if (replayState) return replayState === "done";
      if (tk.status !== "done") return false;
      if (isLive) return true;
      const cseq = Number(tk.completed_seq || 0);
      return cseq > 0 ? cseq <= curSeq : curSeq >= maxSeq;
    };

    const taskAwaitingAtSeq = tk => {
      if (replayState) return replayState === "awaiting_controller";
      if (tk.status !== "awaiting_controller") return false;
      if (isLive) return true;
      const cseq = Number(tk.completed_seq || 0);
      return cseq > 0 ? cseq <= curSeq : curSeq >= maxSeq;
    };

    const doneTotal = baseTasks.filter(taskDoneAtSeq).length;
    const awaitingTotal = baseTasks.filter(taskAwaitingAtSeq).length;
    const taskTotal = baseTasks.length;

    // Map each member to its hex id ("coordinator" or thread.id)
    const memberHex = new Map();
    for (const m of members) {
      if (m.role === "coordinator") memberHex.set(m.name, "coordinator");
    }
    const threads = baseThreads.map(th => {
      const thTasks = th.tasks || baseTasks.filter(tk => tk.thread_id === th.id);
      const doneN = thTasks.filter(taskDoneAtSeq).length;
      const awaitingN = thTasks.filter(taskAwaitingAtSeq).length;
      const totalN = thTasks.length || (th.total_count ?? 0);
      for (const mn of th.members || []) {
        memberHex.set(mn, th.id);
      }
      const liveBlocked = isLive && (th.members || []).some(mn => memberMap.get(mn)?.state === "blocked");
      const liveWorking = isLive && (th.members || []).some(mn => memberMap.get(mn)?.state === "working");
      let status = "pending";
      if (liveBlocked || replayState === "blocked") status = "blocked";
      else if (awaitingN > 0) status = "awaiting_controller";
      else if (totalN > 0 && doneN === totalN) status = "done";
      else if (liveWorking || visiblePosts.some(p => (th.members || []).includes(p.sender))) status = "active";
      return {
        ...th,
        done_count: doneN,
        awaiting_count: awaitingN,
        total_count: totalN,
        status,
      };
    });

    // Edge aggregation + pending unanswered mentions up to curSeq
    const edgeMap = new Map();
    const sentCount = new Map();
    const recvCount = new Map();
    const pendingMentionFrom = new Map(); // target -> sender
    for (const p of visiblePosts) {
      sentCount.set(p.sender, (sentCount.get(p.sender) ?? 0) + 1);
      // Only an explicit read clears live mentions. Replays approximate this by replies.
      if (!isLive) pendingMentionFrom.delete(p.sender);
      for (const target of p.expanded_recipients ?? []) {
        recvCount.set(target, (recvCount.get(target) ?? 0) + 1);
        const key = `${p.sender}->${target}`;
        const prev = edgeMap.get(key) || { from: p.sender, to: target, count: 0, lastSeq: 0, lastKind: p.kind };
        prev.count += 1;
        prev.lastSeq = p.seq;
        prev.lastKind = p.kind;
        edgeMap.set(key, prev);
        const readThrough = memberMap.get(target)?.last_read_seq || 0;
        if (target !== p.sender && p.kind !== "done" && (!isLive || p.seq > readThrough)) {
          pendingMentionFrom.set(target, p.sender);
        }
      }
    }

    // Just-sent hex edges from the post at curSeq
    const justSentHexEdges = [];
    const justSentHexSet = new Set();
    if (latestPost && (!isLive || this.detail?.swarm?.status === "active")) {
      const fromHex = memberHex.get(latestPost.sender) || (latestPost.sender === "user" ? "coordinator" : null);
      for (const target of latestPost.expanded_recipients ?? []) {
        const toHex = memberHex.get(target);
        if (fromHex && toHex && fromHex !== toHex) {
          const k = `${fromHex}->${toHex}`;
          if (!justSentHexSet.has(k)) {
            justSentHexSet.add(k);
            justSentHexEdges.push({ from: fromHex, to: toHex, seq: latestPost.seq });
          }
        }
      }
    }

    // Waiting-on hex edges (unanswered @mentions or blocked members)
    const waitingHexEdges = [];
    const waitingHexSet = new Set();
    if (this.detail?.swarm?.status !== "completed" || !isLive) {
      for (const [target, sender] of pendingMentionFrom.entries()) {
        const fromHex = memberHex.get(sender);
        const toHex = memberHex.get(target);
        if (fromHex && toHex && fromHex !== toHex) {
          const k = `${fromHex}->${toHex}`;
          if (!waitingHexSet.has(k) && !justSentHexSet.has(k)) {
            waitingHexSet.add(k);
            waitingHexEdges.push({ from: fromHex, to: toHex });
          }
        }
      }
    }

    const edges = [...edgeMap.values()].sort((a, b) => b.count - a.count || b.lastSeq - a.lastSeq);
    return {
      maxSeq,
      curSeq,
      isLive,
      visiblePosts,
      latestPost,
      threads,
      doneTotal,
      awaitingTotal,
      taskTotal,
      edges,
      sentCount,
      recvCount,
      justSentHexEdges,
      waitingHexEdges,
      pendingMentionFrom,
      memberHex,
    };
  }

  // ---------------------------------------------------------------------------
  // User Actions & CLI Commands
  // ---------------------------------------------------------------------------

  prefillMention(handle, cx) {
    const cur = this.postInput.value();
    const token = `@${handle} `;
    if (!cur.includes(`@${handle}`)) {
      this.postInput.set_value((cur ? cur.trimEnd() + " " : "") + token);
    }
    this.tab = "board";
    this.drawer = null;
    this.postInput.focus();
    cx.notify();
  }

  openDocsDrawer(docTab = "CONTEXT.md", cx) {
    this.activeDocTab = docTab || "CONTEXT.md";
    this.drawer = this.drawer === "docs" && docTab === this.activeDocTab ? null : "docs";
    this.error = "";
    cx.notify();
  }

  perform(cx, args, onSuccess) {
    const id = this.detail?.swarm?.swarm_id;
    if (checking() || !id || this.busy || id !== this.selectedSwarmId) return;
    const generation = this.generation;
    const [action, ...options] = args;
    this.busy = true;
    this.error = "";
    cx.spawn(async cx => {
      try {
        const prefix = action === "memory" ? [action, options.shift()] : [action];
        const data = await this.command([...prefix, "--swarm", id, ...options]);
        if (generation !== this.generation) return;
        onSuccess?.(data, cx);
        this.busy = false;
        if (action !== "diff") this.refresh(cx);
      } catch {
        if (generation !== this.generation) return;
        this.busy = false;
        this.error = "操作失败，请检查群状态或联系 homeManager 主控。";
      }
      cx.notify();
    });
  }

  submitBoardPost(cx) {
    const body = this.postInput.value().trim();
    if (!body) return;
    this.perform(cx, ["post", "--from", "user", "--body", body], (_data, taskCx) => {
      if (this.postInput.value().trim() === body) this.postInput.set_value("");
      this.follow = true;
      this.setReplaySeq(null, taskCx);
    });
  }

  memberAction(action, member, cx) {
    if (checking() || !this.detail || member.generation !== this.generation) return;
    if (action === "peek" && member.terminal_address) {
      run("terminal.peek", { terminal: member.terminal_address });
      return;
    }
    if (action === "keep" && member.terminal_address) {
      if (member.hasPane && member.paneId) {
        run("pane.focus", { pane: member.paneId });
      } else {
        run("terminal.keep", { terminal: member.terminal_address, place: "tab" });
      }
      return;
    }
    if (action === "handoff") {
      this.activeDocTab = member.role === "coordinator" ? "CONTEXT.md" : `handoffs/${member.name}.md`;
      this.drawer = "docs";
      cx.notify();
      return;
    }
    if (action === "diff") {
      this.perform(cx, ["diff", "--member", member.name], data => {
        this.diffSnapshot = { ...data, name: member.name };
        this.drawer = "diff";
      });
    }
  }

  setSwarmStatus(status, cx) {
    if (status === "active" || status === "paused") this.perform(cx, ["set", "--status", status]);
  }

  handleKey(e, cx) {
    if (this.inputFocused) {
      if (e.key === "escape") {
        this.searchInput.blur();
        this.postInput.blur();
        this.journalInput.blur();
        this.handle.focus();
        cx.stop_propagation();
        cx.notify();
      }
      return;
    }
    if (e.key === "escape") {
      if (this.drawer) { this.drawer = null; cx.stop_propagation(); cx.notify(); return; }
      if (this.reap) { this.reap = null; cx.stop_propagation(); cx.notify(); return; }
      if (this.pendingEdit) { this.cancelEdit(); cx.stop_propagation(); cx.notify(); return; }
      if (this.memberFilter || this.searchQuery) {
        this.memberFilter = "";
        this.searchQuery = "";
        this.searchInput.set_value("");
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.replaySeq !== null) {
        this.stopPlayback();
        this.setReplaySeq(null, cx);
        cx.stop_propagation();
        return;
      }
      if (this.overlayId) { closeOverlay(this.overlayId); cx.stop_propagation(); return; }
      return;
    }
    if (e.modifiers?.control || e.modifiers?.platform || e.modifiers?.alt) return;
    if (/^[1-7]$/.test(e.key)) {
      this.switchTab(TABS[Number(e.key) - 1], cx);
      cx.stop_propagation();
      return;
    }
    if (!this.drawer && JOURNAL[this.tab] && e.key !== "q") {
      if (["j", "down", "k", "up"].includes(e.key)) {
        this.stepJournal(["j", "down"].includes(e.key) ? 1 : -1, cx);
        cx.stop_propagation();
      }
      return;
    }
    const posts = this.filteredPosts();
    if (e.key === " " && this.tab === "graph") {
      this.togglePlayback(cx);
      cx.stop_propagation();
    } else if ((e.key === "j" || e.key === "down") && posts.length) {
      const idx = posts.findIndex(p => p.seq === this.selectedPostSeq);
      const next = Math.min(posts.length - 1, idx < 0 ? 0 : idx + 1);
      this.selectedPostSeq = posts[next].seq;
      this.follow = next === posts.length - 1;
      this.boardScroll.scroll_to_item(next);
      cx.stop_propagation();
      cx.notify();
    } else if ((e.key === "k" || e.key === "up") && posts.length) {
      const idx = posts.findIndex(p => p.seq === this.selectedPostSeq);
      const prev = Math.max(0, idx <= 0 ? 0 : idx - 1);
      this.selectedPostSeq = posts[prev].seq;
      this.follow = false;
      this.boardScroll.scroll_to_item(prev);
      cx.stop_propagation();
      cx.notify();
    } else if (e.key === "f") {
      this.follow = !this.follow;
      cx.stop_propagation();
      cx.notify();
    } else if (e.key === "p" && posts.length) {
      const sel = posts.find(p => p.seq === this.selectedPostSeq);
      if (this.memberFilter) this.memberFilter = "";
      else if (sel) this.memberFilter = sel.sender;
      cx.stop_propagation();
      cx.notify();
    } else if (e.key === "o") {
      const sel = posts.find(p => p.seq === this.selectedPostSeq);
      const members = this.enrichedMembers();
      const target = members.find(m => m.name === sel?.sender) || members.find(m => m.role === "coordinator");
      if (target?.terminal_address) {
        run("terminal.peek", { terminal: target.terminal_address });
        cx.stop_propagation();
      }
    } else if (e.key === "q" && this.overlayId) {
      closeOverlay(this.overlayId);
      cx.stop_propagation();
    }
  }

  // ---------------------------------------------------------------------------
  // Shared Chrome
  // ---------------------------------------------------------------------------

  stateBadge(c, state, compact = false) {
    if (state === "working") {
      return h_flex()
        .gap(5)
        .items_center()
        .flex_none()
        .child(svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(c.blue).spin(900))
        .when(!compact, el => el.child(div().text_size(11).text_color(c.blue).child("进行中")));
    }
    if (state === "blocked") {
      return div()
        .flex_none()
        .px(7)
        .h(18)
        .rounded(5)
        .bg(c.amberSoft)
        .text_size(10.5)
        .font_semibold()
        .text_color(c.amber)
        .flex()
        .items_center()
        .child(compact ? "!" : "待处理");
    }
    if (state === "waiting") {
      return h_flex()
        .gap(5)
        .items_center()
        .flex_none()
        .child(div().size(7).rounded(4).border(1.5).border_color(c.dim))
        .when(!compact, el => el.child(div().text_size(11).text_color(c.dim).child("待命")));
    }
    if (state === "stopped") {
      return div()
        .flex_none()
        .px(6)
        .h(18)
        .rounded(4)
        .bg(c.cardRaised)
        .text_size(10.5)
        .text_color(c.muted)
        .flex()
        .items_center()
        .child("已停止");
    }
    return div()
      .flex_none()
      .px(6)
      .h(18)
      .rounded(4)
      .text_size(10.5)
      .text_color(c.dim)
      .flex()
      .items_center()
      .child(state === "killed" ? "已退出" : "未知");
  }

  ghostBtn(c, id, content, tip, onClick, active = false) {
    return div()
      .id(id)
      .h(24)
      .px(7)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_size(11.5)
      .bg(active ? c.cardRaised : c.bg)
      .text_color(active ? c.fg : c.muted)
      .hover(s => s.bg(c.cardHover).text_color(c.fg))
      .cursor_pointer()
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(content);
  }

  renderHeader(c, members) {
    const sw = this.detail?.swarm;
    const dispatch = isDispatchSwarm(sw);
    const review = sw ? reviewBadgeMeta(c, sw) : null;
    const isReplaying = this.replaySeq !== null;
    const isBlocked = members.some(m => m.state === "blocked");
    const docsCount = (this.detail?.docs?.handoffs?.length || 0) + (this.detail?.docs?.context_md ? 2 : 0);
    const zoom = Number(settings()?.zoom) || 1;
    const compactHdr = this.width / zoom < 470;

    return v_flex()
      .flex_none()
      .bg(c.bg)
      // Row 1: Title + Workflow Badge + Live Indicator + Compact Utility Actions
      .child(
        h_flex()
          .h(46)
          .px(16)
          .gap(compactHdr ? 5 : 8)
          .items_center()
          .when(Boolean(sw), el =>
            el.child(
              div()
                .id("hdr-workflow-badge")
                .px(6)
                .h(19)
                .rounded(5)
                .flex_none()
                .flex()
                .items_center()
                .bg(dispatch ? c.blueSoft : c.cardRaised)
                .text_size(10.5)
                .font_medium()
                .text_color(dispatch ? c.blue : c.muted)
                .child(dispatch ? "单人派发" : "团队")
            )
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .font_semibold()
              .text_size(compactHdr ? 14 : 15)
              .text_color(c.fg)
              .child(sw ? displayText(sw.title) : "协作看板")
          )
          .when(Boolean(sw), el =>
            el.child(
              this.ghostBtn(
                c,
                "hdr-docs",
                compactHdr ? "文档" : docsCount > 0 ? `文档 ${docsCount}` : "文档",
                "查看交接文档",
                (_e, cx) => this.openDocsDrawer(this.activeDocTab, cx),
                this.drawer === "docs"
              )
            )
          )
          .when(["active", "paused"].includes(sw?.status), el =>
            el.child(this.ghostBtn(c, "hdr-pause", sw.status === "paused" ? "继续" : "暂停",
              dispatch ? "暂停或继续当前派发" : "暂停或继续当前群",
              (_e, cx) => this.setSwarmStatus(sw.status === "paused" ? "active" : "paused", cx)))
          )
          .when(!compactHdr, el =>
            el.child(
              this.ghostBtn(
                c,
                "hdr-refresh",
                svg("mods/swarm/refresh.svg").size(12.5),
                "刷新状态与交接文档",
                (_e, cx) => this.refresh(cx)
              )
            )
          )
          // Antigravity top-right "• Live" indicator
          .when(Boolean(sw), el =>
            el.child(
              h_flex()
                .id("hdr-live-pill")
                .pl(6)
                .gap(6)
                .items_center()
                .flex_none()
                .cursor_pointer()
                .tooltip(isReplaying ? "返回实时状态" : "实时状态")
                .on_click((_e, cx) => {
                  if (this.replaySeq !== null) {
                    this.stopPlayback();
                    this.setReplaySeq(null, cx);
                  } else {
                    this.refresh(cx);
                  }
                })
                .child(
                  div()
                    .size(7)
                    .rounded(4)
                    .bg(isReplaying ? c.blue : isBlocked || sw.status === "paused" || (dispatch && ["awaiting_controller", "rework", "exhausted"].includes(sw.review_status)) ? c.amber : c.green)
                )
                .child(
                  div()
                    .text_size(12.5)
                    .text_color(isReplaying ? c.blue : c.muted)
                    .child(isReplaying ? `#${this.replaySeq}` : "实时")
                )
            )
          )
          .when(Boolean(this.overlayId), el =>
            el.child(
              this.ghostBtn(c, "hdr-close-overlay", "✕", "关闭窗口 (Esc)", () => closeOverlay(this.overlayId))
            )
          )
      )
      .when(Boolean(sw), el => el.child(
        v_flex().px(16).pb(8).gap(4).text_size(12).text_color(c.muted)
          .child(
            h_flex()
              .id("workspace-status")
              .gap(6)
              .items_center()
              .flex_wrap()
              .child(div().child(`项目 · ${displayText(sw.workspace_id || "未知")}   ·   ${dispatch ? "单人只读派发" : "团队"}   ·   ${STATUS[sw.status] || "未知"}`))
              .when(sw.status === "paused", row =>
                row.child(
                  div()
                    .id("hdr-paused-pill")
                    .px(6)
                    .h(17)
                    .rounded(4)
                    .bg(c.amberSoft)
                    .text_size(10.5)
                    .font_semibold()
                    .text_color(c.amber)
                    .flex()
                    .items_center()
                    .child("已暂停")
                )
              )
          )
          .when(sw.launch_permissions === "full", row => row.child(div().text_color(c.amber)
            .tooltip("仅新启动和恢复的成员生效，现有进程保持原权限")
            .child("新成员 · 完全访问，免工具审批")))
          .when(!dispatch, row =>
            row.child(div().id("candidate-status").tooltip(displayText(sw.candidate_sha || "暂无候选提交"))
              .child(`${sw.mode === "research" ? "交付版本" : "候选提交"} · ${sw.candidate_sha?.slice(0, 12) || "暂无"}   验证 · ${REVIEW[sw.review_status] || "未知"}`))
          )
          .when(dispatch && Boolean(review), row =>
            row.child(
              h_flex()
                .id("dispatch-review-status")
                .gap(6)
                .items_center()
                .flex_wrap()
                .child(
                  div()
                    .px(6)
                    .h(18)
                    .rounded(4)
                    .bg(review.bg)
                    .text_size(11)
                    .font_semibold()
                    .text_color(review.color)
                    .flex()
                    .items_center()
                    .child(review.label)
                )
                .when(Boolean(review.detail), d =>
                  d.child(div().text_size(11.5).text_color(c.muted).child(review.detail))
                )
            )
          )
          .when(Boolean(sw.reason), row => row.child(div().text_color(c.amber).child("待处理 · " + displayText(sw.reason))))
      ))
      .when(!this.boundSwarmId && this.swarms.length > (sw ? 1 : 0), el =>
        el.child(
          h_flex()
            .id("swarm-switcher")
            .h(28)
            .px(16)
            .pb(4)
            .gap(6)
            .items_center()
            .overflow_x_scrollbar()
            .children(
              this.swarms.map(s => {
                const on = s.swarm_id === sw?.swarm_id;
                const sDispatch = isDispatchSwarm(s);
                const sReview = reviewBadgeMeta(c, s);
                const statusTag = s.status === "paused"
                  ? { text: "已暂停", color: c.amber, bg: c.amberSoft }
                  : sReview.short
                  ? { text: sReview.short, color: sReview.color, bg: sReview.bg }
                  : null;
                return h_flex()
                  .id(`sw-pill-${s.swarm_id}`)
                  .h(22)
                  .px(7)
                  .gap(5)
                  .rounded(6)
                  .flex_none()
                  .items_center()
                  .cursor_pointer()
                  .border(1)
                  .border_color(on ? c.border : c.bg)
                  .bg(on ? c.cardRaised : c.bg)
                  .text_size(11.5)
                  .text_color(on ? c.fg : c.muted)
                  .hover(st => st.bg(c.cardHover))
                  .on_click((_e, cx) => this.selectSwarm(s.swarm_id, cx))
                  .child(
                    div()
                      .px(4)
                      .h(15)
                      .rounded(3)
                      .bg(sDispatch ? c.blueSoft : c.pillBg)
                      .text_size(9.5)
                      .font_medium()
                      .text_color(sDispatch ? c.blue : c.muted)
                      .flex()
                      .items_center()
                      .child(sDispatch ? "单人" : "团队")
                  )
                  .child(div().max_w(200).truncate().child(displayText(`${s.workspace_id} · ${s.title}`)))
                  .when(Boolean(statusTag), st =>
                    st.child(
                      div()
                        .px(4)
                        .h(15)
                        .rounded(3)
                        .bg(statusTag.bg)
                        .text_size(9.5)
                        .font_medium()
                        .text_color(statusTag.color)
                        .flex()
                        .items_center()
                        .child(statusTag.text)
                    )
                  )
                  .when(s.post_count != null, st =>
                    st.child(div().text_size(10.5).text_color(c.dim).child(String(s.post_count)))
                  );
              })
            )
        )
      );
  }

  // Accept both the swarm row and the surrounding active snapshot.
  field(name) {
    return this.detail?.swarm?.[name] ?? this.detail?.[name];
  }

  records(name) {
    const rows = this.field(name);
    return Array.isArray(rows) ? rows : [];
  }

  taskLabel(id) {
    if (id == null || id === "") return "";
    // Short task IDs can look like terminal addresses to displayText.
    const task = this.detail?.tasks?.find(item => item.id === id);
    return "任务 " + (task?.title || id);
  }

  memberProfile(c, m) {
    const parts = [m.specialty, m.stage, this.taskLabel(m.task_id), m.budget_paused && "Pi 配额暂停"];
    return div().text_size(12).text_color(m.budget_paused ? c.amber : c.muted)
      .child(displayText(parts.filter(Boolean).join(" · ")));
  }

  renderBudget(c) {
    const { used, limit } = this.field("budget");
    return div().text_size(12).text_color(c.muted)
      .child(displayText(limit === null ? `Pi 请求 · ${used ?? "—"} 次 · 不限次数`
        : `Pi 配额 · 已用 ${used ?? "—"} / ${limit ?? "—"}`));
  }

  switchTab(tab, cx) {
    if (tab !== this.tab) this.reap = null;
    if (tab !== this.tab) this.cancelEdit();
    this.tab = tab;
    this.drawer = null;
    this.handle.focus();
    cx.notify();
  }

  cancelEdit() {
    if (this.pendingEdit) {
      this.journalInput.blur();
      this.inputFocused = false;
    }
    this.pendingEdit = null;
    this.journalInput.set_value("");
  }

  resetJournal() {
    this.cancelEdit();
    this.journal = {};
    for (const tab of Object.keys(JOURNAL)) {
      this.journal[tab] = { kind: null, attempt: null, id: null, checkpoint: null };
    }
  }

  journalRows() {
    const state = this.journal[this.tab];
    const key = { trace: "events", memory: "memories", reflection: "reflections" }[this.tab];
    const all = this.records(key);
    const rows = all.filter(row => (state.kind === null || row.kind === state.kind)
      && (state.attempt === null || row.attempt === state.attempt));
    const index = state.id === null ? rows.length - 1 : rows.findIndex(row => row.id === state.id);
    return { state, all, rows, index, current: rows[index] };
  }

  stepJournal(delta, cx) {
    if (this.pendingEdit) return;
    const { state, rows, index } = this.journalRows();
    const next = rows[Math.max(0, Math.min(rows.length - 1, index + delta))];
    if (next) {
      state.id = next.id;
      state.checkpoint = null;
      cx.notify();
    }
  }

  confirmEdit(edit, cx) {
    if (this.pendingEdit !== edit || this.busy || this.drawer || this.tab !== edit.tab
        || edit.swarm !== this.detail?.swarm?.swarm_id) return;
    const { action, record } = edit;
    const text = this.journalInput.value().trim();
    let args = [action];
    if (action !== "reflect") {
      const current = this.journalRows().current;
      if (!current || JSON.stringify(current) !== record || (action === "approve" && current.status !== "human")) {
        this.cancelEdit();
        this.error = "记忆已更新，请重新核对。";
        cx.notify();
        return;
      }
      args = ["memory", action, "--id", String(current.id)];
    }
    if (action === "reflect" || action === "correct") {
      if (!text || text.includes("\0")) return;
      const flag = action === "reflect" ? "--summary" : "--body";
      // Keep leading dashes in user text out of argparse's option parser.
      if (text.startsWith("-")) args.push(flag + "=" + text);
      else args.push(flag, text);
    }
    this.perform(cx, args, () => {
      if (this.pendingEdit !== edit) return;
      if (action === "forget" || action === "reflect") this.journal[edit.tab].id = null;
      this.cancelEdit();
    });
  }

  renderEdit(c, current) {
    const edit = this.pendingEdit;
    const labels = { reflect: "记录反思", forget: "忘记这条记忆", correct: "纠错并提交待验", approve: "批准人工权限冲突项" };
    const input = ["correct", "reflect"].includes(edit.action);
    const changed = edit.action !== "reflect" && JSON.stringify(current) !== edit.record;
    return v_flex().id("journal-confirm").gap(10).p(12).rounded(10).bg(c.card)
      .child(div().font_medium().child(labels[edit.action]))
      .when(changed, el => el.child(div().text_color(c.amber).child("记忆已更新，请取消后重新核对。")))
      .when(!changed && edit.action !== "reflect", el =>
        el.child(div().child(displayText(`#${current.id} · ${current.title}\n${current.body}`))))
      .when(input && !changed, el => el.child(Input.new(this.journalInput).h(32).px(10).rounded(7)
        .border(1).border_color(c.border).bg(c.inputBg).text_size(12.5).text_color(c.fg)))
      .child(h_flex().gap(6).flex_wrap()
        .child(this.ghostBtn(c, "journal-cancel", "取消", "Esc", (_e, cx) => { this.cancelEdit(); cx.notify(); }))
        .when(!changed, el => el.child(this.ghostBtn(c, "journal-submit", this.busy ? "处理中…" : "确认" + labels[edit.action],
          labels[edit.action], (_e, cx) => this.confirmEdit(edit, cx), true))));
  }

  renderJournal(c) {
    const tab = this.tab;
    const trace = tab === "trace";
    const { state, all, rows, index, current } = this.journalRows();
    const pane = v_flex().id(tab + "-scroll").flex_1().min_h(0).min_w(0).p(14).gap(10).overflow_y_scrollbar();
    if (this.pendingEdit?.tab === tab) return pane.child(this.renderEdit(c, current));

    const line = (value, color = c.muted) => div().text_size(12).text_color(color).child(displayText(value));
    const bar = () => h_flex().gap(5).items_center().flex_wrap();
    const button = (id, label, callback, active = false) =>
      this.ghostBtn(c, tab + "-" + id, label, label, (_e, cx) => {
        if (this.journal[tab] !== state || this.tab !== tab || this.pendingEdit) return;
        callback(cx);
        cx.notify();
      }, active);
    const editButton = (action, label) => button(action, label, () => {
      if (tab === "memory") state.id = current.id;
      this.pendingEdit = { action, tab, swarm: this.detail.swarm.swarm_id, record: JSON.stringify(current) };
      this.journalInput.set_value("");
      if (action === "correct" || action === "reflect") this.journalInput.focus();
    });
    const filter = (key, label) => {
      const values = new Set(all.map(row => row[key]).filter(value => value != null));
      if (!values.size && state[key] === null) return;
      pane.child(bar().child(line(label)).children([null, ...values].map((value, i) =>
        button(key + "-" + i, value === null ? "全部" : truncateText(displayText(value), 16), () => {
          Object.assign(state, { [key]: value, id: null, checkpoint: null });
        }, state[key] === value))));
    };

    if (trace) {
      const attempt = this.field("attempt");
      if (attempt != null) pane.child(line(`当前尝试 · 第 ${attempt} 次`, c.fg));
      filter("attempt", "尝试");
    }
    if (tab === "reflection") {
      const review = this.field("review");
      if (review) {
        const hour = review.hour == null ? "未设置" : String(review.hour).padStart(2, "0") + ":00";
        pane.child(line(`夜间复盘 · ${review.enabled ? "已启用" : "已关闭"} · ${hour}\n预算 · 已用 ${review.used ?? "—"} / ${review.limit ?? "—"}`, c.fg));
      } else pane.child(line("暂无夜间复盘配置"));
      if (review || Array.isArray(this.field("reflections"))) pane.child(bar().child(editButton("reflect", "记录反思")));
    }
    filter("kind", "类型");
    if (trace) {
      const checkpoints = this.records("checkpoints");
      if (checkpoints.length) {
        pane.child(bar().child(line("定位检查点")).children(checkpoints.map(cp =>
          button("checkpoint-" + cp.id, displayText(`#${cp.id} · 第 ${cp.attempt} 次`), () => {
            Object.assign(state, { attempt: cp.attempt ?? null, kind: null, id: cp.event_id, checkpoint: cp.id });
          }, cp.id === state.checkpoint))));
        const cp = checkpoints.find(item => item.id === state.checkpoint);
        if (cp) pane.child(v_flex().gap(5).p(10).rounded(8).bg(c.card)
          .child(line(`检查点 #${cp.id} · ${formatBoardTimestamp(cp.created_at)} · ${cp.sha || "无提交"}`))
          .child(line(cp.summary, c.fg))
          .child(line(`仅主控可执行。请向主控提供群 ${this.detail.swarm.swarm_id} 和检查点 #${cp.id}，请求分叉（fork）或恢复（resume）。`, c.amber)));
      }
    }
    if (state.id !== null || rows.length) {
      pane.child(bar()
        .child(button("first", trace ? "从头回放" : "首条", () => { state.id = rows[0]?.id ?? null; state.checkpoint = null; }))
        .child(button("prev", "上一条", cx => this.stepJournal(-1, cx)))
        .child(line(`${index + 1} / ${rows.length}`))
        .child(button("next", "下一条", cx => this.stepJournal(1, cx)))
        .child(button("latest", "跟随最新", () => { state.id = state.checkpoint = null; }, state.id === null))
        .child(line("↑ ↓ 切换")));
    }
    if (!current) return pane.child(line(state.id !== null ? "当前快照未包含该记录" :
      all.length ? "没有符合筛选条件的记录" : "暂无" + JOURNAL[tab] + "记录"));

    const card = v_flex().p(12).gap(7).rounded(10).border(1).border_color(c.border).bg(c.card);
    card.child(line([`#${current.id}`, current.kind, current.status, formatBoardTimestamp(current.created_at)].filter(Boolean).join(" · ")));
    if (trace) {
      card.child(line([`第 ${current.attempt} 次`, current.actor, this.taskLabel(current.task_id),
        current.parent_id != null && "父事件 #" + current.parent_id].filter(Boolean).join(" · ")));
    }
    if (tab === "memory") {
      card.child(line(current.title, c.fg))
        .child(line(`范围 ${current.scope || "—"} · 来源 ${current.author || "—"} · 核验 ${current.verifier || "—"}`));
    }
    card.child(div().text_color(c.fg).child(displayText(current.body ?? current.summary)));
    if (!trace) {
      const evidence = current.evidence;
      card.child(line("证据 · " + (typeof evidence === "object" && evidence ? JSON.stringify(evidence) : evidence || "暂无")));
    }
    if (tab === "memory" && /^[1-9]\d*$/.test(String(current.id))) {
      card.child(bar().child(editButton("correct", "纠错")).child(editButton("forget", "忘记"))
        .when(current.status === "human", el => el.child(editButton("approve", "人工批准"))));
    }
    pane.child(card);
    // Keep only a small window of rows mounted even on long runs.
    const end = trace ? index + 1 : Math.min(rows.length, Math.max(12, index + 7));
    return pane.children(rows.slice(Math.max(0, end - 12), end).map(row =>
      h_flex().id(tab + "-row-" + row.id).gap(8).p(8).rounded(6).cursor_pointer()
        .bg(row === current ? c.cardRaised : c.card).hover(s => s.bg(c.cardHover))
        .on_click((_e, cx) => { state.id = row.id; state.checkpoint = null; cx.notify(); })
        .child(line(`#${row.id}`, c.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(c.fg)
          .child(displayText([row.kind, row.title || row.summary].filter(Boolean).join(" · "))))));
  }

  renderTabStrip(c, members) {
    const sw = this.detail?.swarm;
    const postCount = sw?.post_count ?? (this.detail?.posts?.length ?? 0);
    const activeMembersCount = members.filter(m => m.lifecycle !== "killed").length;

    const tabItem = (id, label, count = null) => {
      const active = this.tab === id && !this.drawer;
      return v_flex()
        .id(`tab-btn-${id}`)
        .flex_none()
        .cursor_pointer()
        .on_click((_e, cx) => this.switchTab(id, cx))
        .child(
          h_flex()
            .h(34)
            .px(2)
            .gap(6)
            .items_center()
            .child(
              div()
                .text_size(13.5)
                .font_medium()
                .text_color(active ? c.fg : c.muted)
                .hover(s => s.text_color(c.fg))
                .child(label)
            )
            .when(count !== null && this.width >= 480, el =>
              el.child(div().text_size(12.5).text_color(c.dim).child(String(count)))
            )
        )
        .child(div().h(2).w_full().rounded(1).bg(active ? c.fg : c.bg));
    };

    return h_flex()
      .px(this.width < 480 ? 8 : 16)
      .gap(this.width < 560 ? 7 : 20)
      .flex_wrap()
      .flex_none()
      .items_end()
      .bg(c.bg)
      .border_b(1)
      .border_color(c.borderSubtle)
      .child(tabItem("overview", "总览", null))
      .child(tabItem("board", "看板", postCount))
      .child(tabItem("members", "成员", activeMembersCount))
      .child(tabItem("graph", "协作图", null))
      .children(Object.entries(JOURNAL).map(([id, label]) => tabItem(id, label)));
  }

  renderBlockedBanner(c, members) {
    const blocked = members.filter(m => m.state === "blocked");
    if (!blocked.length) return null;
    const first = blocked.find(m => needsStartupApproval(m) && m.terminal_address) || blocked.find(m => m.terminal_address) || blocked[0];
    return h_flex()
      .px(16)
      .py(8)
      .gap(8)
      .flex_none()
      .items_center()
      .bg(c.amberSoft)
      .border_b(1)
      .border_color(c.amber + "55")
      .child(div().text_size(12).font_semibold().text_color(c.amber).child(`${blocked.length} 人待处理`))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(c.fg)
        .child(`@${first.name} · ${needsStartupApproval(first) ? "启动待授权" : displayText(first.delivery_error || "需人工确认")}`))
      .when(Boolean(first.terminal_address), el =>
        el.child(
          div()
            .id(`jump-blocked-${first.name}`)
            .px(9)
            .h(23)
            .rounded(6)
            .bg(c.amber)
            .text_color("#0b0c0e")
            .text_size(11.5)
            .font_semibold()
            .flex()
            .items_center()
            .cursor_pointer()
            .on_click((_e, cx) => this.memberAction("peek", first, cx))
            .child("查看终端")
        )
      );
  }

  // ---------------------------------------------------------------------------
  // Tab 1: Overview (1:1 Antigravity Swarm Overview — Goal / Tasks / Threads / The team)
  // ---------------------------------------------------------------------------

  renderOverviewPane(c, members) {
    const sw = this.detail?.swarm;
    const dispatch = isDispatchSwarm(sw);
    const review = sw ? reviewBadgeMeta(c, sw) : null;
    const { threads, tasks, summary } = this.resolvedThreadsAndTasks(members);
    const { headline, subline } = splitGoalHeadline(displayText(sw?.title), displayText(sw?.goal));
    const awaitingCount = summary.awaiting || 0;
    const allTasksDone = summary.total > 0 && summary.done === summary.total && awaitingCount === 0;
    const memberMap = new Map(members.map(m => [m.name, m]));

    const teamList = members.filter(m => m.role === "coordinator" || m.lifecycle !== "killed");
    const handoffCount = this.detail?.docs?.handoffs?.length || 0;

    return v_flex()
      .id("overview-scroll")
      .flex_1()
      .min_h(0)
      .px(16)
      .py(16)
      .gap(14)
      .bg(c.bg)
      .overflow_y_scrollbar()
      .when(Boolean(this.field("budget")), el => el.child(this.renderBudget(c)))
      // 1. GOAL Card
      .child(
        v_flex()
          .id("overview-goal-card")
          .p(16)
          .gap(7)
          .rounded(11)
          .border(1)
          .border_color(dispatch && (sw?.review_status === "awaiting_controller" || sw?.review_status === "rework" || sw?.status === "paused") ? c.amber + "66" : c.border)
          .bg(c.card)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .justify_between()
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(div().text_size(11).font_medium().text_color(c.dim).child("目标"))
                  .child(
                    div()
                      .px(6)
                      .h(17)
                      .rounded(4)
                      .bg(dispatch ? c.blueSoft : c.cardRaised)
                      .text_size(10)
                      .font_medium()
                      .text_color(dispatch ? c.blue : c.muted)
                      .flex()
                      .items_center()
                      .child(dispatch ? "单人派发 · 只读检查" : "团队协作")
                  )
                  .when(dispatch && Boolean(review), x =>
                    x.child(
                      div()
                        .id("overview-dispatch-status")
                        .px(6)
                        .h(17)
                        .rounded(4)
                        .bg(review.bg)
                        .text_size(10)
                        .font_semibold()
                        .text_color(review.color)
                        .flex()
                        .items_center()
                        .child(review.label)
                    )
                  )
                  .when(sw?.status === "paused", x =>
                    x.child(
                      div()
                        .px(6)
                        .h(17)
                        .rounded(4)
                        .bg(c.amberSoft)
                        .text_size(10)
                        .font_semibold()
                        .text_color(c.amber)
                        .flex()
                        .items_center()
                        .child("已暂停")
                    )
                  )
              )
              .child(
                div()
                  .id("overview-open-docs")
                  .px(8)
                  .h(20)
                  .rounded(5)
                  .bg(c.cardRaised)
                  .border(1)
                  .border_color(c.borderSubtle)
                  .text_size(10.5)
                  .text_color(c.muted)
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .hover(s => s.bg(c.cardHover).text_color(c.fg))
                  .on_click((_e, cx) => this.openDocsDrawer("CONTEXT.md", cx))
                  .child(`交接文档 · ${handoffCount}`)
              )
          )
          .child(div().text_size(15.5).font_semibold().text_color(c.fg).child(headline))
          .when(Boolean(subline), el =>
            el.child(div().text_size(13).line_height(1.45).text_color(c.muted).child(subline))
          )
          .when(dispatch && Boolean(review?.detail), el =>
            el.child(div().pt(2).text_size(11.5).text_color(review.color === c.muted ? c.dim : review.color).child(review.detail))
          )
      )
      // 2. Tasks Done Accordion Card
      .child(
        v_flex()
          .rounded(11)
          .border(1)
          .border_color(awaitingCount > 0 ? c.amber + "66" : c.border)
          .bg(c.card)
          .overflow_hidden()
          .child(
            h_flex()
              .id("overview-tasks-toggle")
              .px(15)
              .py(12)
              .gap(10)
              .items_center()
              .cursor_pointer()
              .hover(s => s.bg(c.cardHover))
              .on_click((_e, cx) => {
                this.tasksExpanded = !this.tasksExpanded;
                cx.notify();
              })
              .child(
                div()
                  .size(20)
                  .rounded(10)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .bg(allTasksDone ? c.greenSoft : awaitingCount > 0 ? c.amberSoft : c.cardRaised)
                  .child(
                    allTasksDone
                      ? svg("mods/swarm/check.svg").size(12).text_color(c.green)
                      : div().size(7).rounded(4).bg(awaitingCount > 0 ? c.amber : summary.total > 0 ? c.blue : c.dim)
                  )
              )
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .flex_wrap()
                  .flex_1()
                  .child(div().text_size(13.5).font_semibold().text_color(c.fg).child(`${summary.done} / ${summary.total}`))
                  .child(div().text_size(13.5).text_color(c.muted).child("项任务已完成"))
                  .when(awaitingCount > 0, x =>
                    x.child(
                      div()
                        .id("overview-tasks-awaiting")
                        .px(6)
                        .h(18)
                        .rounded(4)
                        .bg(c.amberSoft)
                        .text_size(11)
                        .font_semibold()
                        .text_color(c.amber)
                        .flex()
                        .items_center()
                        .child(`${awaitingCount} 项待主控复核`)
                    )
                  )
              )
              .child(
                svg(this.tasksExpanded ? "mods/swarm/chev-down.svg" : "mods/swarm/chev-down.svg")
                  .size(14)
                  .text_color(c.dim)
              )
          )
          .when(this.tasksExpanded && tasks.length > 0, el =>
            el.child(
              v_flex()
                .px(15)
                .pb(12)
                .pt(4)
                .gap(7)
                .border_t(1)
                .border_color(c.borderSubtle)
                .children(
                  tasks.map(tk => {
                    const done = tk.status === "done";
                    const meta = taskStatusMeta(c, tk.status);
                    return h_flex()
                      .id(`overview-task-${tk.id}`)
                      .gap(8)
                      .items_center()
                      .child(
                        div()
                          .size(7)
                          .rounded(4)
                          .flex_none()
                          .bg(meta.dot)
                      )
                      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(done ? c.muted : c.fg).child(displayText(tk.title)))
                      .when(tk.status === "awaiting_controller" || tk.status === "blocked", x =>
                        x.child(
                          div()
                            .px(6)
                            .h(18)
                            .rounded(4)
                            .bg(meta.bg)
                            .text_size(10.5)
                            .font_semibold()
                            .text_color(meta.color)
                            .flex()
                            .items_center()
                            .child(meta.label)
                        )
                      )
                      .when(Boolean(tk.member), x =>
                        x.child(
                          div()
                            .px(6)
                            .h(18)
                            .rounded(4)
                            .bg(c.pillBg)
                            .text_size(10.5)
                            .text_color(c.muted)
                            .flex()
                            .items_center()
                            .child(`@${tk.member}`)
                        )
                      );
                  })
                )
            )
          )
      )
      // 3. Threads Section
      .when(threads.length > 0, el =>
        el
          .child(div().pt(6).text_size(13.5).font_semibold().text_color(c.fg).child(dispatch ? "派发任务" : "任务组"))
          .child(
            v_flex()
              .gap(10)
              .children(
                threads.map(th => {
                  const isDone = th.status === "done";
                  const isBlocked = th.status === "blocked";
                  const isAwaiting = th.status === "awaiting_controller";
                  const isActive = th.status === "active";
                  const dotColor = isDone ? c.green : isBlocked || isAwaiting ? c.amber : isActive ? c.blue : c.dim;
                  const statusLabel = isDone ? "已完成" : isBlocked ? "待处理" : isAwaiting ? "待主控复核" : isActive ? "进行中" : "待处理";
                  const ratio = th.total_count > 0 ? Math.min(1, th.done_count / th.total_count) : 0;
                  const fillW = Math.max(ratio > 0 ? 4 : 0, Math.round(ratio * 28));
                  const expanded = this.expandedThreads.has(th.id);
                  const thMembers = (th.members || []).map(mn => memberMap.get(mn)).filter(Boolean);

                  return v_flex()
                    .id(`overview-thread-${th.id}`)
                    .rounded(11)
                    .border(1)
                    .border_color(isAwaiting ? c.amber + "66" : c.border)
                    .bg(c.card)
                    .overflow_hidden()
                    .child(
                      v_flex()
                        .px(15)
                        .py(13)
                        .gap(6)
                        .cursor_pointer()
                        .hover(s => s.bg(c.cardHover))
                        .on_click((_e, cx) => {
                          if (this.expandedThreads.has(th.id)) this.expandedThreads.delete(th.id);
                          else this.expandedThreads.add(th.id);
                          cx.notify();
                        })
                        .child(
                          h_flex()
                            .gap(8)
                            .items_center()
                            .child(div().size(7).rounded(4).flex_none().bg(dotColor))
                            .child(div().min_w(0).truncate().text_size(14).font_semibold().text_color(c.fg).child(displayText(th.title)))
                            .child(
                              isAwaiting
                                ? div()
                                    .flex_none()
                                    .px(6)
                                    .h(18)
                                    .rounded(4)
                                    .bg(c.amberSoft)
                                    .text_size(10.5)
                                    .font_semibold()
                                    .text_color(c.amber)
                                    .flex()
                                    .items_center()
                                    .child(statusLabel)
                                : div().flex_none().text_size(12.5).text_color(isBlocked ? c.amber : c.dim).child(statusLabel)
                            )
                            .child(div().flex_1())
                            .child(
                              h_flex()
                                .gap(8)
                                .items_center()
                                .flex_none()
                                .child(
                                  div()
                                    .w(28)
                                    .h(3.5)
                                    .rounded(2)
                                    .bg(c.trackBg)
                                    .overflow_hidden()
                                    .child(div().w(fillW).h(3.5).rounded(2).bg(isBlocked || isAwaiting ? c.amber : c.green))
                                )
                                .child(div().text_size(12.5).text_color(c.muted).child(`${th.done_count}/${th.total_count}`))
                                .child(
                                  svg(expanded ? "mods/swarm/chev-down.svg" : "mods/swarm/chev-right.svg")
                                    .size(13)
                                    .text_color(c.dim)
                                )
                            )
                        )
                        .when(Boolean(th.description), x =>
                          x.child(div().pl(15).text_size(12.8).line_height(1.4).text_color(c.muted).child(displayText(th.description)))
                        )
                    )
                    .when(expanded, x =>
                      x.child(
                        v_flex()
                          .px(15)
                          .py(10)
                          .gap(8)
                          .border_t(1)
                          .border_color(c.borderSubtle)
                          .bg(c.bg + "66")
                          .children(
                            thMembers.map(m =>
                              h_flex()
                                .gap(8)
                                .items_center()
                                .child(image(memberAvatarPath(m, false)).w(22).h(22).rounded(5).flex_none())
                                .child(div().text_size(12).font_medium().text_color(c.fg).child(`@${m.name}`))
                                .child(div().text_size(11).text_color(c.dim).child(displayText(m.agent_label)))
                                .when(!dispatch && Boolean(m.branch), b =>
                                  b.child(
                                    div()
                                      .px(5)
                                      .h(17)
                                      .rounded(4)
                                      .bg(c.pillBg)
                                      .text_size(10)
                                      .text_color(c.muted)
                                      .flex()
                                      .items_center()
                                      .child(displayText(m.branch.split("/").pop()))
                                  )
                                )
                                .child(div().flex_1())
                                .child(
                                  div()
                                    .id(`th-ho-${m.name}`)
                                    .px(7)
                                    .h(20)
                                    .rounded(5)
                                    .bg(c.cardRaised)
                                    .text_size(10.5)
                                    .text_color(c.muted)
                                    .flex()
                                    .items_center()
                                    .cursor_pointer()
                                    .hover(s => s.bg(c.cardHover).text_color(c.fg))
                                    .on_click((_e, cx) => this.memberAction("handoff", m, cx))
                                    .child("交接")
                                )
                                .child(
                                  div()
                                    .id(`th-board-${m.name}`)
                                    .px(7)
                                    .h(20)
                                    .rounded(5)
                                    .bg(c.cardRaised)
                                    .text_size(10.5)
                                    .text_color(c.muted)
                                    .flex()
                                    .items_center()
                                    .cursor_pointer()
                                    .hover(s => s.bg(c.cardHover).text_color(c.fg))
                                    .on_click((_e, cx) => {
                                      this.memberFilter = m.name;
                                      this.tab = "board";
                                      cx.notify();
                                    })
                                    .child("帖子 →")
                                )
                            )
                          )
                      )
                    );
                })
              )
          )
      )
      // 4. The team Section (Coordinator Queen Bee + Active heterogeneous members)
      .child(div().pt(8).text_size(13.5).font_semibold().text_color(c.fg).child(dispatch ? "派发成员" : "团队"))
      .child(
        v_flex()
          .gap(10)
          .children(
            teamList.map(m => {
              const isCoord = m.role === "coordinator";
              const titleText = isCoord ? "协调者" : `@${m.name}`;
              const subtitle = m.last_summary || (isCoord ? sw?.goal || sw?.title : m.brief) || "";
              return h_flex()
                .id(`team-card-${m.name}`)
                .p(12)
                .gap(14)
                .rounded(11)
                .border(1)
                .border_color(m.state === "blocked" ? c.amber + "88" : c.border)
                .bg(c.card)
                .items_center()
                .cursor_pointer()
                .hover(s => s.bg(c.cardHover))
                .on_click((_e, cx) => {
                  if (m.terminal_address && m.lifecycle !== "killed") {
                    this.memberAction("peek", m, cx);
                  } else {
                    this.tab = "members";
                    cx.notify();
                  }
                })
                .child(image(memberAvatarPath(m, false)).w(52).h(52).rounded(10).flex_none())
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(4)
                    .child(
                      h_flex()
                        .gap(8)
                        .items_center()
                        .child(div().text_size(14.5).font_semibold().text_color(c.fg).child(titleText))
                        .when(m.agent_key && m.agent_key !== "human", x =>
                          x.child(
                            h_flex()
                              .px(6)
                              .h(18)
                              .gap(4)
                              .rounded(4)
                              .bg(c.cardRaised)
                              .items_center()
                              .when(Boolean(m.icon), y => y.child(agentIcon(m, 11, c.muted)))
                              .child(div().text_size(10.5).text_color(c.muted).child(displayText(m.agent_label)))
                          )
                        )
                        .child(div().flex_1())
                        .when(!isCoord || m.state === "working" || m.state === "blocked", x =>
                          x.child(this.stateBadge(c, m.state, false))
                        )
                    )
                    .when(Boolean(m.specialty || m.budget_paused), el => el.child(this.memberProfile(c, m)))
                    .child(div().truncate().text_size(13).text_color(c.muted).child(displayText(subtitle)))
                );
            })
          )
      );
  }

  // ---------------------------------------------------------------------------
  // Tab 2: Board (1:1 Antigravity Swarm Board — Search Bar + Clean Bee Feed + Composer)
  // ---------------------------------------------------------------------------

  renderBoardPane(c, members, posts) {
    const memberByName = new Map(members.map(m => [m.name, m]));
    const activeHandles = ["all", ...members.filter(m => m.lifecycle !== "killed").map(m => m.name)];
    const hasFilters = Boolean(this.memberFilter || this.kindFilter !== "all");

    const postRow = (p, index) => {
      const selected = p.seq === this.selectedPostSeq;
      const senderMeta = memberByName.get(p.sender);
      const recips = (p.recipients ?? []).length ? p.recipients.map(r => `@${r}`).join(" ") : "";
      const ts = formatBoardTimestamp(p.created_at);
      const avatarSrc = memberAvatarPath(senderMeta || { name: p.sender, role: p.sender === "coordinator" ? "coordinator" : "worker" }, false);

      return h_flex()
        .id(`post-${p.seq}`)
        .px(16)
        .py(12)
        .gap(12)
        .flex_none()
        .items_start()
        .bg(selected ? c.card : c.bg)
        .border_b(1)
        .border_color(c.borderSubtle)
        .hover(s => s.bg(selected ? c.card : c.card + "88"))
        .cursor_pointer()
        .on_click((_e, cx) => {
          this.selectedPostSeq = p.seq;
          cx.notify();
        })
        // Left Pixel Bee Avatar (exact screenshot #2 proportion)
        .child(
          div()
            .pt(1)
            .flex_none()
            .tooltip(senderMeta ? `@${senderMeta.name} (${senderMeta.agent_label})` : `@${p.sender}`)
            .child(image(avatarSrc).w(28).h(28).rounded(7).flex_none())
        )
        // Right Message Header + Rich Markdown Content
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(6)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(
                  div()
                    .text_size(13.5)
                    .font_semibold()
                    .text_color(c.fg)
                    .child(`@${p.sender}`)
                )
                .when(Boolean(recips), el =>
                  el
                    .child(div().text_size(12.5).text_color(c.dim).child("→"))
                    .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(c.muted).child(recips))
                )
                .when(!recips, el => el.child(div().flex_1()))
                .child(
                  div()
                    .flex_none()
                    .text_size(11.5)
                    .text_color(c.dim)
                    .child(ts ? `#${p.seq} · ${ts}` : `#${p.seq}`)
                )
            )
            .child(
              div()
                .text_size(13.2)
                .line_height(1.55)
                .text_color(c.body)
                .child(
                  TextView.markdown(`md-${this.selectedSwarmId}-${p.seq}-${index}`, enhanceBoardMarkdown(displayText(p.body)))
                    .raw_html(false)
                    .selectable(true)
                    .scrollable(false)
                )
            )
        );
    };

    return v_flex()
      .flex_1()
      .min_w(0)
      .min_h(0)
      .bg(c.bg)
      // Antigravity Search + Filter Bar
      .child(
        h_flex()
          .px(16)
          .pt(12)
          .pb(10)
          .gap(8)
          .flex_none()
          .items_center()
          .child(
            h_flex()
              .flex_1()
              .h(34)
              .px(11)
              .gap(8)
              .rounded(8)
              .border(1)
              .border_color(c.border)
              .bg(c.inputBg)
              .items_center()
              .child(svg("mods/swarm/search.svg").size(14).flex_none().text_color(c.dim))
              .child(
                Input.new(this.searchInput)
                  .flex_1()
                  .h(30)
                  .items_center()
                  .bg(c.inputBg)
                  .text_size(13)
                  .text_color(c.fg)
              )
              .when(Boolean(this.searchQuery), el =>
                el.child(
                  div()
                    .id("clear-search")
                    .text_size(12)
                    .text_color(c.dim)
                    .cursor_pointer()
                    .hover(s => s.text_color(c.fg))
                    .on_click((_e, cx) => {
                      this.searchQuery = "";
                      this.searchInput.set_value("");
                      cx.notify();
                    })
                    .child("✕")
                )
              )
          )
          .child(
            div()
              .id("toggle-board-filters")
              .size(34)
              .rounded(8)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .cursor_pointer()
              .bg(this.showFilterBar || hasFilters ? c.cardRaised : c.bg)
              .border(1)
              .border_color(hasFilters ? c.blue : c.bg)
              .hover(s => s.bg(c.cardHover))
              .tooltip("按成员或消息类型筛选")
              .on_click((_e, cx) => {
                this.showFilterBar = !this.showFilterBar;
                cx.notify();
              })
              .child(svg("mods/swarm/filter.svg").size(15).text_color(hasFilters ? c.blue : c.muted))
          )
      )
      // Collapsible Filter Chip Strip
      .when(this.showFilterBar || hasFilters, el =>
        el.child(
          h_flex()
            .id("board-filter-scroll")
            .h(34)
            .px(16)
            .pb(6)
            .gap(6)
            .flex_none()
            .items_center()
            .overflow_x_scrollbar()
            .border_b(1)
            .border_color(c.borderSubtle)
            .child(
              div()
                .id("flt-all")
                .px(8)
                .h(22)
                .rounded(6)
                .flex_none()
                .flex()
                .items_center()
                .cursor_pointer()
                .bg(!this.memberFilter && this.kindFilter === "all" ? c.cardRaised : c.bg)
                .border(1)
                .border_color(!this.memberFilter && this.kindFilter === "all" ? c.border : c.borderSubtle)
                .text_size(11.5)
                .text_color(!this.memberFilter && this.kindFilter === "all" ? c.fg : c.muted)
                .on_click((_e, cx) => {
                  this.memberFilter = "";
                  this.kindFilter = "all";
                  cx.notify();
                })
                .child("全部")
            )
            .child(
              div()
                .id("flt-done")
                .px(8)
                .h(22)
                .rounded(6)
                .flex_none()
                .flex()
                .items_center()
                .cursor_pointer()
                .bg(this.kindFilter === "done" ? c.greenSoft : c.bg)
                .border(1)
                .border_color(this.kindFilter === "done" ? c.green : c.borderSubtle)
                .text_size(11.5)
                .text_color(this.kindFilter === "done" ? c.green : c.muted)
                .on_click((_e, cx) => {
                  this.kindFilter = this.kindFilter === "done" ? "all" : "done";
                  cx.notify();
                })
                .child(isDispatchSwarm(this.detail?.swarm) ? "交付 / 完成" : "验证 / 完成")
            )
            .children(
              members.map(m => {
                const on = this.memberFilter === m.name;
                return div()
                  .id(`flt-${m.name}`)
                  .px(8)
                  .h(22)
                  .rounded(6)
                  .flex_none()
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .bg(on ? c.cardRaised : c.bg)
                  .border(1)
                  .border_color(on ? c.blue : c.borderSubtle)
                  .text_size(11.5)
                  .text_color(on ? c.fg : c.muted)
                  .hover(s => s.bg(c.cardHover))
                  .on_click((_e, cx) => {
                    this.memberFilter = on ? "" : m.name;
                    cx.notify();
                  })
                  .child(`@${m.name}`);
              })
            )
            .child(div().flex_1())
            .child(
              div()
                .id("toggle-follow")
                .px(8)
                .h(22)
                .rounded(6)
                .flex_none()
                .flex()
                .items_center()
                .cursor_pointer()
                .bg(this.follow ? c.blueSoft : c.bg)
                .text_size(11)
                .text_color(this.follow ? c.blue : c.dim)
                .on_click((_e, cx) => { this.follow = !this.follow; cx.notify(); })
                .child(this.follow ? "跟随 ●" : "跟随 ○")
            )
        )
      )
      // Feed Stream
      .child(
        v_flex()
          .id("board-posts-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.boardScroll)
          .children(posts.map(postRow))
          .when(posts.length === 0, el =>
            el.child(
              div()
                .p(24)
                .text_center()
                .text_size(13)
                .text_color(c.dim)
                .child(
                  this.searchQuery || this.memberFilter
                    ? "没有匹配的帖子。"
                    : "暂无帖子，可在下方公开发帖并 @coordinator。"
                )
            )
          )
      )
      // Docked @mention Composer
      .child(
        v_flex()
          .px(14)
          .py(10)
          .gap(6)
          .flex_none()
          .bg(c.card)
          .border_t(1)
          .border_color(c.borderSubtle)
          .child(
            h_flex()
              .id("mention-quick-bar")
              .h(24)
              .gap(5)
              .flex_none()
              .items_center()
              .overflow_x_scrollbar()
              .children(
                activeHandles.slice(0, 8).map(h =>
                  div()
                    .id(`quick-at-${h}`)
                    .px(7)
                    .h(20)
                    .rounded(5)
                    .bg(c.pillBg)
                    .text_size(11)
                    .text_color(c.muted)
                    .flex_none()
                    .flex()
                    .items_center()
                    .cursor_pointer()
                    .hover(s => s.bg(c.cardHover).text_color(c.fg))
                    .on_click((_e, cx) => this.prefillMention(h, cx))
                    .child(`@${h}`)
                )
              )
          )
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(
                Input.new(this.postInput)
                  .flex_1()
                  .h(32)
                  .px(10)
                  .items_center()
                  .rounded(7)
                  .border(1)
                  .border_color(c.border)
                  .bg(c.inputBg)
                  .text_size(12.5)
                  .text_color(c.fg)
              )
              .child(
                div()
                  .id("btn-post-board")
                  .w(34)
                  .h(32)
                  .rounded(7)
                  .bg(c.solid)
                  .text_color(c.solidFg)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .tooltip("公开发帖并提醒提及的成员")
                  .on_click((_e, cx) => this.submitBoardPost(cx))
                  .child(svg("mods/swarm/send.svg").size(14))
              )
          )
      );
  }

  // ---------------------------------------------------------------------------
  // Tab 3: Members (Heterogeneous CLI Engines + Worktree Handoffs + Hot-Swap)
  // ---------------------------------------------------------------------------

  reapState(members) {
    const sw = this.detail?.swarm;
    return JSON.stringify([sw?.status, sw?.attempt, sw?.updated_at, sw?.recycle, sw?.post_count, this.detail?.members,
      members.map(m => [m.name, m.state, m.paneId])]);
  }

  reapMatches(plan) {
    return plan.generation === this.generation && plan.id && plan.id === this.selectedSwarmId
      && plan.id === this.detail?.swarm?.swarm_id && (!this.boundSwarmId || this.boundSwarmId === plan.id)
      && plan.state === this.reapState(this.enrichedMembers());
  }

  runReap(plan, cx) {
    const applying = Boolean(plan.preview);
    const current = () => !checking() && this.isPanelShown() && this.tab === "members"
      && !this.drawer && this.reapMatches(plan);
    if (this.busy || !current() || (applying ? this.reap !== plan : this.reap)) return;
    const targets = this.enrichedMembers().filter(reapTarget).map(m => m.name);
    const allowed = name => targets.includes(name) && (!plan.name || plan.name === name);
    if (plan.name && !allowed(plan.name)) return;
    const args = ["reap", "--swarm", plan.id];
    if (plan.name) args.push("--name", plan.name);
    if (applying) args.push("--apply", "--ticket", plan.preview.ticket);

    // Consume the confirmation before yielding to the host. Never retry a ticket.
    const request = { applying };
    this.reap = request;
    this.busy = true;
    this.error = "";
    cx.notify();
    cx.spawn(async cx => {
      let refresh = false;
      try {
        if (this.reap !== request || !current()) return;
        const data = await this.command(args);
        refresh = applying;
        if (this.reap !== request || !current()) return;
        if (!Array.isArray(data.eligible) || !Array.isArray(data.reclaimed)
            || !Array.isArray(data.skipped) || !data.skipped.every(s => typeof s?.name === "string" && typeof s.reason === "string")
            || (!applying && (data.reclaimed.length || !data.eligible.every(allowed)
              || (data.eligible.length && (typeof data.ticket !== "string" || !data.ticket.trim()))))) {
          throw new Error("回收结果无效");
        }
        this.reap = applying ? { result: data } : { ...plan, preview: data };
      } catch {
        if (this.reap === request) this.error = "回收失败或预览已过期，请刷新后重新预览。";
      } finally {
        if (this.reap === request) this.reap = null;
        if (plan.generation === this.generation) {
          this.busy = false;
          if (refresh) this.refresh(cx);
          cx.notify();
        }
      }
    });
  }

  renderReap(c, plan) {
    const sw = this.detail.swarm;
    const dispatch = isDispatchSwarm(sw);
    const policy = sw.recycle;
    const box = v_flex().flex_none().gap(6).p(10).rounded(8).bg(c.card).text_size(12).text_color(c.muted);
    if (policy?.enabled && Number.isFinite(policy.completed_minutes) && Number.isFinite(policy.paused_minutes)) {
      box.child(`自动回收 · ${dispatch ? "派发" : "群"}完成 ${policy.completed_minutes} 分钟后，暂停 ${policy.paused_minutes} 分钟后`);
    } else if (policy?.enabled === false) box.child("自动回收已关闭");
    box.child(dispatch
      ? "仅关闭本次派发空闲成员，保留历史记录。未结束的派发可在恢复后用 revive 重建成员。"
      : "仅关闭本群空闲成员，保留历史和工作树。未结束的群可在恢复后用 revive 重建成员。");
    const pending = this.reap;
    if (!pending) return box.child(this.ghostBtn(c, "reap-all", "清理空闲终端", "预览本群可回收成员",
      (_e, cx) => this.runReap(plan, cx)));
    const data = pending.result || pending.preview;
    if (!data) return box.child(pending.applying ? "正在回收…" : "正在预览…");
    const names = pending.result ? data.reclaimed : data.eligible;
    box.child(div().text_color(c.fg).child((pending.result ? "已回收" : "本群待回收") + " · "
      + (names.map(n => "@" + displayText(n)).join("、") || "无")));
    for (const skip of data.skipped) box.child(`跳过 @${displayText(skip.name)} · ${displayText(skip.reason)}`);
    const buttons = h_flex().gap(6).child(this.ghostBtn(c, "reap-cancel", pending.result ? "关闭" : "取消", "Esc",
      (_e, cx) => { if (this.reap === pending) { this.reap = null; cx.notify(); } }));
    if (pending.preview && names.length) {
      if (!this.reapMatches(pending)) box.child("状态已变化，请取消后重新预览。");
      else if (!this.busy) buttons.child(this.ghostBtn(c, "reap-confirm", "确认回收", "仅回收预览中的成员",
        (_e, cx) => this.runReap(pending, cx), true));
    }
    return box.child(buttons);
  }

  renderMemberCard(c, m, plan) {
    const dispatch = isDispatchSwarm(this.detail?.swarm);
    const hovered = this.hoveredMember === m.name;
    const isKilled = m.lifecycle === "killed";
    const actionChip = (id, label, tip, fn, danger = false) =>
      div()
        .id(id)
        .px(7)
        .h(21)
        .rounded(5)
        .bg(c.cardRaised)
        .border(1)
        .border_color(c.border)
        .text_size(11)
        .text_color(danger ? c.danger : c.muted)
        .flex()
        .items_center()
        .cursor_pointer()
        .tooltip(tip)
        .hover(s => s.bg(c.cardHover).text_color(danger ? c.danger : c.fg))
        .on_click((e, cx) => {
          cx.stop_propagation();
          fn(e, cx);
        })
        .child(label);

    return v_flex()
      .id(`mem-card-${m.name}`)
      .p(12)
      .gap(7)
      .rounded(11)
      .flex_none()
      .border(1)
      .border_color(m.state === "blocked" ? c.amber + "88" : c.border)
      .bg(c.card)
      .when(isKilled, el => el.opacity(0.62))
      .hover(s => s.bg(c.cardHover))
      .on_hover((on, cx) => {
        if (on) this.hoveredMember = m.name;
        else if (this.hoveredMember === m.name) this.hoveredMember = null;
        cx.notify();
      })
      .on_click((_e, cx) => {
        if (m.terminal_address && !isKilled && m.state !== "stopped") {
          this.memberAction("peek", m, cx);
        } else {
          this.memberFilter = m.name;
          this.tab = "board";
          cx.notify();
        }
      })
      // Row 1: Pixel Bee Avatar + @name + Role + Unread + State
      .child(
        h_flex()
          .gap(10)
          .items_center()
          .child(image(memberAvatarPath(m, isKilled)).w(34).h(34).rounded(8).flex_none())
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(3)
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(div().font_semibold().text_size(13.5).text_color(c.fg).child(`@${m.name}`))
                  .child(
                    div()
                      .px(6)
                      .h(17)
                      .rounded(4)
                      .bg(c.cardRaised)
                      .text_size(10.5)
                      .text_color(c.muted)
                      .flex()
                      .items_center()
                      .child(ROLE_LABELS[m.role] || m.role)
                  )
                  .child(div().flex_1())
                  .when(m.unread_mentions > 0, el =>
                    el.child(
                      div()
                        .px(6)
                        .h(17)
                        .rounded(8)
                        .bg(c.blueSoft)
                        .text_size(10.5)
                        .text_color(c.blue)
                        .flex()
                        .items_center()
                        .child(`未读 ${m.unread_mentions}`)
                    )
                  )
                  .child(this.stateBadge(c, m.state, false))
              )
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .text_size(11.5)
                  .text_color(c.dim)
                  .when(Boolean(m.icon), el => el.child(agentIcon(m, 12, c.muted)))
                  .child(div().child(displayText(`${m.agent_label}${m.model ? ` · ${m.model}` : ""}`)))
                  .when(m.argv?.some(flag => flag.startsWith("--dangerously-")), el =>
                    el.child(div().text_color(c.amber).child("完全访问")))
                  .when(!dispatch && m.workspace_mode === "worktree" && Boolean(m.branch), el =>
                    el.child(
                      div()
                        .px(6)
                        .h(17)
                        .rounded(4)
                        .bg(c.pillBg)
                        .text_size(10.5)
                        .text_color(c.muted)
                        .truncate()
                        .max_w(150)
                        .child(`分支 · ${displayText(m.branch.split("/").pop())}`)
                    )
                  )
                  .child(div().flex_1())
                  .when(m.last_post_seq > 0, el => el.child(div().child(`#${m.last_post_seq}`)))
              )
          )
      )
      .when(Boolean(m.delivery_error), el => el.child(div().pl(44).text_size(12).text_color(c.amber)
        .child((m.state === "stopped" ? "" : "待处理 · ") + displayText(m.delivery_error))))
      .when(Boolean(m.specialty || m.stage || m.task_id || m.budget_paused), el => el.child(this.memberProfile(c, m)))
      .when(Boolean(m.last_summary), el =>
        el.child(div().pl(44).truncate().text_size(12.2).text_color(c.muted).child(displayText(m.last_summary)))
      )
      // Row 3: Action Chips
      .when(!isKilled && (hovered || m.state === "blocked" || m.state === "stopped"), el =>
        el.child(
          h_flex()
            .pl(44)
            .pt(2)
            .gap(5)
            .flex_wrap()
            .when(Boolean(m.terminal_address) && m.state !== "stopped", x =>
              x
                .child(actionChip(`act-peek-${m.name}`, "预览", "预览成员终端", (_e, cx) => this.memberAction("peek", m, cx)))
                .child(actionChip(`act-keep-${m.name}`, m.hasPane ? "聚焦" : "接管", "聚焦已有窗格或接管为标签页", (_e, cx) => this.memberAction("keep", m, cx)))
            )
            .child(actionChip(`act-handoff-${m.name}`, "交接文档", "查看交接记录", (_e, cx) => this.memberAction("handoff", m, cx)))
            .child(actionChip(`act-at-${m.name}`, "公开提及", "在公开看板提及", (_e, cx) => this.prefillMention(m.name, cx)))
            .when(!dispatch, x => x.child(actionChip(`act-diff-${m.name}`, "Diff", "查看工作区差异", (_e, cx) => this.memberAction("diff", m, cx))))
            .when(reapTarget(m), x => x.child(actionChip(`act-reap-${m.name}`, "回收成员", "预览回收此成员的终端",
              (_e, cx) => this.runReap({ ...plan, name: m.name }, cx), true)))
        )
      );
  }

  renderMembersPane(c, members) {
    const plan = { id: this.detail.swarm.swarm_id, generation: this.generation, state: this.reapState(members) };
    if (this.reap) return v_flex().id("reap-scroll").flex_1().min_h(0).p(16).overflow_y_scrollbar()
      .child(this.renderReap(c, plan));
    const coord = members.filter(m => m.role === "coordinator" && m.lifecycle !== "killed");
    const active = members.filter(m => m.role !== "coordinator" && m.lifecycle !== "killed" && (m.state === "working" || m.state === "blocked"));
    const standing = members.filter(m => m.role !== "coordinator" && m.lifecycle !== "killed" && m.state === "waiting");
    const retired = members.filter(m => m.lifecycle === "killed" || (m.role !== "coordinator" && m.state === "stopped"));
    const unknown = members.filter(m => !coord.includes(m) && !active.includes(m) && !standing.includes(m) && !retired.includes(m));

    const groupTitle = (label, count) =>
      h_flex()
        .pt(6)
        .pb(2)
        .items_center()
        .justify_between()
        .text_size(12)
        .font_medium()
        .text_color(c.dim)
        .child(label)
        .child(String(count));

    return v_flex()
      .id("members-scroll")
      .flex_1()
      .min_w(0)
      .min_h(0)
      .px(16)
      .py(14)
      .gap(8)
      .bg(c.bg)
      .overflow_y_scrollbar()
      .when(Boolean(this.field("budget")), el => el.child(this.renderBudget(c)))
      .child(div().text_size(12).text_color(c.muted).child(isDispatchSwarm(this.detail?.swarm) ? DISPATCH_CONTROL_HINT : CONTROL_HINT))
      .child(this.renderReap(c, plan))
      .when(!members.length, el => el.child(div().child("暂无成员")))
      .when(unknown.length > 0, el => el.child(groupTitle("状态未知", unknown.length)).children(unknown.map(m => this.renderMemberCard(c, m, plan))))
      .when(coord.length > 0, el => el.child(groupTitle("协调者", coord.length)).children(coord.map(m => this.renderMemberCard(c, m, plan))))
      .when(active.length > 0, el => el.child(groupTitle("进行中", active.length)).children(active.map(m => this.renderMemberCard(c, m, plan))))
      .when(standing.length > 0, el => el.child(groupTitle("待命", standing.length)).children(standing.map(m => this.renderMemberCard(c, m, plan))))
      .when(retired.length > 0, el =>
        el
          .child(
            h_flex()
              .id("toggle-retired")
              .pt(8)
              .pb(2)
              .items_center()
              .justify_between()
              .text_size(12)
              .font_medium()
              .text_color(c.dim)
              .cursor_pointer()
              .on_click((_e, cx) => { this.foldedRetired = !this.foldedRetired; cx.notify(); })
              .child(`已停止 / 已退出 ${this.foldedRetired ? "▸" : "▾"}`)
              .child(String(retired.length))
          )
          .when(!this.foldedRetired, x => x.children(retired.map(m => this.renderMemberCard(c, m, plan))))
      );
  }

  // ---------------------------------------------------------------------------
  // Tab 4: Graph (1:1 Antigravity Swarm Graph — Timeline Slider + Hive Honeycomb + Mentions + Legend)
  // ---------------------------------------------------------------------------

  renderGraphPane(c, members) {
    const allPosts = this.detail?.posts ?? [];
    const snap = this.computeGraphSnapshot(members);
    const { maxSeq, curSeq, isLive } = snap;
    const zoom = Number(settings()?.zoom) || 1;
    const logicalW = Math.max(340, Math.floor(this.width / zoom));

    const ctrlIconBtn = (id, iconPath, tip, onClick, highlighted = false) =>
      div()
        .id(id)
        .size(28)
        .rounded(7)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .bg(highlighted ? c.cardRaised : c.bg)
        .border(1)
        .border_color(highlighted ? c.border : c.bg)
        .hover(s => s.bg(c.cardHover))
        .tooltip(tip)
        .on_click(onClick)
        .child(svg(iconPath).size(13).text_color(highlighted ? c.fg : c.muted));

    return v_flex()
      .id("graph-root")
      .flex_1()
      .min_h(0)
      .bg(c.bg)
      // Row 1: Timeline Playback Bar with real draggable GPUI Slider
      .child(
        h_flex()
          .px(16)
          .pt(12)
          .pb(8)
          .gap(6)
          .flex_none()
          .items_center()
          .child(
            ctrlIconBtn("rp-first", "mods/swarm/skip-start.svg", "跳到首帖", (_e, cx) => {
              this.stopPlayback();
              this.setReplaySeq(maxSeq ? 1 : null, cx);
            })
          )
          .child(
            ctrlIconBtn("rp-prev", "mods/swarm/chev-left.svg", "上一帖", (_e, cx) => {
              this.stopPlayback();
              this.setReplaySeq(Math.max(1, curSeq - 1), cx);
            })
          )
          .child(
            ctrlIconBtn(
              "rp-play",
              this.replayPlaying ? "mods/swarm/pause.svg" : "mods/swarm/play.svg",
              this.replayPlaying ? "暂停回放（空格）" : "开始回放（空格）",
              (_e, cx) => this.togglePlayback(cx),
              true
            )
          )
          .child(
            ctrlIconBtn("rp-next", "mods/swarm/chev-right.svg", "下一帖", (_e, cx) => {
              this.stopPlayback();
              const next = curSeq + 1;
              this.setReplaySeq(next >= maxSeq ? null : next, cx);
            })
          )
          .child(
            div()
              .flex_1()
              .px(8)
              .child(
                Slider.new(this.replaySlider).child(
                  SliderTrack.new(this.replaySlider)
                    .flex()
                    .items_center()
                    .h(24)
                    .w_full()
                    .cursor_pointer()
                    .child(
                      SliderIndicator.new(this.replaySlider)
                        .relative()
                        .w_full()
                        .h(3.5)
                        .rounded(2)
                        .bg(c.trackBg)
                        .range_style(fill => fill.rounded(2).bg(c.trackFill))
                        .child(
                          SliderThumb.new(this.replaySlider)
                            .id("replay-thumb")
                            .size(11)
                            .rounded(6)
                            .bg(c.fg)
                            .ml(-5.5)
                            .mt(-3.75)
                        )
                    )
                )
              )
          )
          .child(
            h_flex()
              .id("rp-live")
              .px(6)
              .h(24)
              .gap(5)
              .rounded(6)
              .flex_none()
              .items_center()
              .cursor_pointer()
              .hover(s => s.bg(c.cardHover))
              .on_click((_e, cx) => {
                this.stopPlayback();
                this.setReplaySeq(null, cx);
              })
              .child(div().size(7).rounded(4).bg(isLive ? c.green : c.dim))
              .child(div().text_size(12.5).text_color(isLive ? c.fg : c.muted).child(isLive ? "实时" : `#${curSeq}`))
          )
      )
      // Row 2: Stats ("122 posts over 24h 59m") + Segmented Hive/Mentions Toggle + Pacing + Speed
      .child(
        h_flex()
          .px(16)
          .pb(10)
          .gap(10)
          .flex_none()
          .items_center()
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .flex_1()
              .min_w(0)
              .child(
                div()
                  .text_size(13)
                  .font_semibold()
                  .text_color(c.fg)
                  .child(isLive ? `${maxSeq} 帖` : `${curSeq} / ${maxSeq} 帖`)
              )
              .child(div().truncate().text_size(12.5).text_color(c.dim).child(formatDurationSpan(allPosts)))
          )
          // Hive | Mentions segmented pill
          .child(
            h_flex()
              .p(2)
              .rounded(8)
              .border(1)
              .border_color(c.border)
              .bg(c.card)
              .flex_none()
              .child(
                div()
                  .id("graph-mode-hive")
                  .px(11)
                  .h(24)
                  .rounded(6)
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .bg(this.graphMode === "hive" ? c.cardRaised : c.card)
                  .text_size(12)
                  .font_medium()
                  .text_color(this.graphMode === "hive" ? c.fg : c.muted)
                  .on_click((_e, cx) => { this.graphMode = "hive"; cx.notify(); })
                  .child("蜂巢")
              )
              .child(
                div()
                  .id("graph-mode-mentions")
                  .px(11)
                  .h(24)
                  .rounded(6)
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .bg(this.graphMode === "mentions" ? c.cardRaised : c.card)
                  .text_size(12)
                  .font_medium()
                  .text_color(this.graphMode === "mentions" ? c.fg : c.muted)
                  .on_click((_e, cx) => { this.graphMode = "mentions"; cx.notify(); })
                  .child("提及")
              )
          )
          // Pacing selector
          .when(logicalW >= 460, el =>
            el.child(
              h_flex()
                .id("rp-pacing")
                .px(8)
                .h(26)
                .gap(5)
                .rounded(6)
                .flex_none()
                .items_center()
                .cursor_pointer()
                .hover(s => s.bg(c.cardHover))
                .on_click((_e, cx) => {
                  this.replayPacing = this.replayPacing === "even" ? "realtime" : "even";
                  cx.notify();
                })
                .child(div().text_size(12).text_color(c.muted).child(this.replayPacing === "even" ? "匀速" : "原速"))
                .child(svg("mods/swarm/chev-down.svg").size(11).text_color(c.dim))
            )
          )
          // Speed cycler
          .child(
            div()
              .id("rp-speed")
              .px(7)
              .h(26)
              .rounded(6)
              .flex_none()
              .flex()
              .items_center()
              .cursor_pointer()
              .text_size(12)
              .text_color(c.muted)
              .hover(s => s.bg(c.cardHover).text_color(c.fg))
              .on_click((_e, cx) => {
                const speeds = [1, 2, 4, 0.5];
                const next = speeds[(speeds.indexOf(this.replaySpeed) + 1) % speeds.length];
                this.replaySpeed = next;
                cx.notify();
              })
              .child(`${this.replaySpeed}×`)
          )
      )
      // Main Graph Canvas (Scrollable)
      .child(
        v_flex()
          .id("graph-scroll")
          .flex_1()
          .min_h(0)
          .items_center()
          .overflow_y_scrollbar()
          .when(this.graphMode === "hive", el => el.child(this.renderHiveCanvas(c, members, snap, logicalW)))
          .when(this.graphMode === "mentions", el => el.child(this.renderMentionsCanvas(c, members, snap, logicalW)))
      )
      // Current Replay Post Callout (shown when scrubbing or when a hex is selected)
      .when((!isLive && Boolean(snap.latestPost)) || Boolean(this.selectedHexId), el =>
        el.child(this.renderGraphSelectionBar(c, members, snap))
      )
      // Exact Antigravity Bottom Legend Bar
      .child(
        h_flex()
          .px(16)
          .py(11)
          .gap(18)
          .flex_none()
          .items_center()
          .border_t(1)
          .border_color(c.borderSubtle)
          .child(
            h_flex()
              .gap(7)
              .items_center()
              .child(div().w(16).h(2).rounded(1).bg(c.green))
              .child(div().text_size(12).text_color(c.muted).child("已完成任务"))
          )
          .child(
            h_flex()
              .gap(7)
              .items_center()
              .child(div().w(16).h(2).rounded(1).bg(c.blue))
              .child(div().text_size(12).text_color(c.muted).child("刚发出消息"))
          )
          .child(
            h_flex()
              .gap(7)
              .items_center()
              .child(
                h_flex()
                  .gap(2)
                  .items_center()
                  .child(div().w(4).h(2).bg(c.amber))
                  .child(div().w(4).h(2).bg(c.amber))
                  .child(div().text_size(9).text_color(c.amber).child("▶"))
              )
              .child(div().text_size(12).text_color(c.muted).child("等待回复"))
          )
      );
  }

  renderHiveCanvas(c, members, snap, logicalW) {
    const { threads, doneTotal, awaitingTotal, taskTotal, justSentHexEdges, waitingHexEdges } = snap;
    const sw = this.detail?.swarm;
    const dispatch = isDispatchSwarm(sw);
    const memberMap = new Map(members.map(m => [m.name, m]));
    const visibleThreads = threads.slice(0, 6);

    const canvasW = Math.max(320, Math.min(720, logicalW - 24));
    const widthDivisor = visibleThreads.length <= 2 ? 3.85 : 5.12;
    const R = Math.max(64, Math.min(116, Math.floor((canvasW - 24) / widthDivisor)));
    const hexH = Math.sqrt(3) * R;
    const gap = Math.max(12, Math.round(R * 0.14));
    const D = hexH + gap;

    // Exact Antigravity honeycomb neighbor angles (flat-top hex grid):
    // 0: Top (-90°), 1: Bottom-Right (+30°), 2: Bottom-Left (+150°), 3: Top-Right (-30°), 4: Top-Left (-150°), 5: Bottom (+90°)
    const slotAnglesDeg = [-90, 30, 150, -30, -150, 90];

    // Place nodes around (0, 0) first, then optically center the entire honeycomb bounding box!
    const rawCoords = [{ id: "coordinator", x: 0, y: 0 }];
    visibleThreads.forEach((th, idx) => {
      const rad = (slotAnglesDeg[idx] * Math.PI) / 180;
      rawCoords.push({ id: th.id, x: D * Math.cos(rad), y: D * Math.sin(rad) });
    });
    const minX = Math.min(...rawCoords.map(p => p.x - R));
    const maxX = Math.max(...rawCoords.map(p => p.x + R));
    const minY = Math.min(...rawCoords.map(p => p.y - hexH / 2));
    const maxY = Math.max(...rawCoords.map(p => p.y + hexH / 2));
    const spanY = maxY - minY;
    const padY = 22;
    const canvasH = Math.round(spanY + padY * 2);
    const shiftX = canvasW / 2 - (minX + maxX) / 2;
    const shiftY = padY - minY;

    const hexNodes = [];
    const coordAwaiting = awaitingTotal > 0 || (this.replaySeq === null && dispatch && sw?.review_status === "awaiting_controller");
    const coordDone = taskTotal > 0 && doneTotal === taskTotal && !coordAwaiting;
    const coordJustSent = justSentHexEdges.some(e => e.from === "coordinator" || e.to === "coordinator");
    const coordBlocked = members.some(m => m.role === "coordinator" && m.state === "blocked");
    const coordPos = {
      id: "coordinator",
      cx: shiftX,
      cy: shiftY,
      isCoordinator: true,
      fill: coordBlocked || coordAwaiting ? c.amberHexFill : coordDone ? c.greenHexFill : coordJustSent ? c.blueHexFill : c.hexFillIdle,
      stroke: coordBlocked || coordAwaiting ? c.amber : coordJustSent && !coordDone ? c.blue : coordDone ? c.green : c.hexBorderIdle,
    };
    hexNodes.push(coordPos);

    const posById = new Map([["coordinator", coordPos]]);
    visibleThreads.forEach((th, idx) => {
      const rad = (slotAnglesDeg[idx] * Math.PI) / 180;
      const cx = shiftX + D * Math.cos(rad);
      const cy = shiftY + D * Math.sin(rad);
      const thJustSent = justSentHexEdges.some(e => e.from === th.id || e.to === th.id);
      const thWaiting = waitingHexEdges.some(e => e.from === th.id || e.to === th.id);
      const thAwaiting = th.status === "awaiting_controller";
      const fill =
        th.status === "blocked" || thAwaiting || thWaiting
          ? c.amberHexFill
          : thJustSent && th.status !== "done"
          ? c.blueHexFill
          : th.status === "done"
          ? c.greenHexFill
          : c.hexFillIdle;
      const stroke =
        th.status === "blocked" || thAwaiting
          ? c.amber
          : thJustSent
          ? c.blue
          : th.status === "done"
          ? c.green
          : thWaiting
          ? c.amber
          : c.hexBorderIdle;
      const node = { id: th.id, cx, cy, isCoordinator: false, thread: th, fill, stroke };
      hexNodes.push(node);
      posById.set(th.id, node);
    });

    // Vector layer: painted hexagons + arrows
    const vectorChildren = [];
    for (const node of hexNodes) {
      const pts = hexPolygonPoints(node.cx, node.cy, R);
      const fillEl = paintPath(buildPolygonFill(pts), node.fill);
      if (fillEl) vectorChildren.push(fillEl.absolute().inset_0());
      const strokeW = this.selectedHexId === node.id ? 2.8 : 2.0;
      const strokeEl = paintPath(buildPolygonStroke(pts, strokeW), node.stroke);
      if (strokeEl) vectorChildren.push(strokeEl.absolute().inset_0());
    }

    // Waiting-on dashed amber arrows
    for (const edge of waitingHexEdges) {
      const a = posById.get(edge.from);
      const b = posById.get(edge.to);
      if (!a || !b) continue;
      const dx = b.cx - a.cx;
      const dy = b.cy - a.cy;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      const { line, head } = buildArrowPaths(
        a.cx + ux * (R * 0.76),
        a.cy + uy * (R * 0.76),
        b.cx - ux * (R * 0.82),
        b.cy - uy * (R * 0.82),
        1.9,
        true,
        7.5
      );
      const lineEl = paintPath(line, c.amber);
      const headEl = paintPath(head, c.amber);
      if (lineEl) vectorChildren.push(lineEl.absolute().inset_0());
      if (headEl) vectorChildren.push(headEl.absolute().inset_0());
    }

    // Message-just-sent solid blue arrows
    for (const edge of justSentHexEdges) {
      const a = posById.get(edge.from);
      const b = posById.get(edge.to);
      if (!a || !b) continue;
      const dx = b.cx - a.cx;
      const dy = b.cy - a.cy;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      const { line, head } = buildArrowPaths(
        a.cx + ux * (R * 0.76),
        a.cy + uy * (R * 0.76),
        b.cx - ux * (R * 0.82),
        b.cy - uy * (R * 0.82),
        2.3,
        false,
        8.5
      );
      const lineEl = paintPath(line, c.blue);
      const headEl = paintPath(head, c.blue);
      if (lineEl) vectorChildren.push(lineEl.absolute().inset_0());
      if (headEl) vectorChildren.push(headEl.absolute().inset_0());
    }

    // Interactive Hex Overlay Content (Queen Bee & Worker Clusters)
    const compactHex = R < 78;
    const overlayChildren = hexNodes.map(node => {
      const boxW = Math.round(R * 1.48);
      const boxH = Math.round(hexH * 0.86);
      const left = Math.round(node.cx - boxW / 2);
      const top = Math.round(node.cy - boxH / 2);

      if (node.isCoordinator) {
        const queenSize = compactHex ? 34 : 50;
        return v_flex()
          .id("hive-hex-coordinator")
          .absolute()
          .left(left)
          .top(top)
          .w(boxW)
          .h(boxH)
          .items_center()
          .justify_center()
          .gap(compactHex ? 3 : 6)
          .cursor_pointer()
          .on_click((_e, cx) => {
            this.selectedHexId = this.selectedHexId === "coordinator" ? "" : "coordinator";
            cx.notify();
          })
          .child(image("mods/swarm/bee-queen.svg").w(queenSize).h(queenSize).flex_none())
          .child(
            div()
              .text_size(compactHex ? 11.5 : 13.5)
              .font_semibold()
              .text_color(c.fg)
              .child("协调者")
          )
          .child(
            div()
              .text_size(compactHex ? 10 : 12)
              .text_color(c.muted)
              .child(`${doneTotal} / ${taskTotal} 已完成`)
          )
          .when(awaitingTotal > 0, el =>
            el.child(
              div()
                .text_size(compactHex ? 9.5 : 10.5)
                .font_semibold()
                .text_color(c.amber)
                .child(`待主控复核 ${awaitingTotal}`)
            )
          );
      }

      const th = node.thread;
      const thMembers = (th.members || []).map(mn => memberMap.get(mn) || { name: mn, role: "worker" });
      const maxShown = compactHex ? 3 : 5;
      const shown = thMembers.slice(0, maxShown);
      const overflow = Math.max(0, thMembers.length - maxShown);
      const row1 = shown.slice(0, 3);
      const row2 = shown.slice(3, 5);
      const beeSz = shown.length === 1 ? (compactHex ? 24 : 32) : compactHex ? 18 : 24;

      const miniBee = m => {
        const isMutedBee = m.lifecycle === "killed" || (th.status === "done" && m.state !== "working");
        return v_flex()
          .items_center()
          .gap(2)
          .w(shown.length === 1 ? boxW - 14 : Math.floor((boxW - 14) / Math.min(3, Math.max(1, row1.length))))
          .child(image(memberBeePath(m, isMutedBee)).w(beeSz).h(beeSz).flex_none())
          .child(
            div()
              .w_full()
              .truncate()
              .text_center()
              .text_size(compactHex ? 8.5 : 10)
              .text_color(c.dim)
              .child(truncateText(m.name, shown.length === 1 ? 14 : 9))
          );
      };

      return v_flex()
        .id(`hive-hex-${th.id}`)
        .absolute()
        .left(left)
        .top(top)
        .w(boxW)
        .h(boxH)
        .px(6)
        .py(compactHex ? 4 : 8)
        .items_center()
        .justify_between()
        .cursor_pointer()
        .on_click((_e, cx) => {
          this.selectedHexId = this.selectedHexId === th.id ? "" : th.id;
          cx.notify();
        })
        // Top: Thread Title + Fraction
        .child(
          v_flex()
            .w_full()
            .items_center()
            .gap(1)
            .child(
              div()
                .w_full()
                .text_center()
                .text_size(compactHex ? 10 : 12)
                .font_semibold()
                .line_height(1.2)
                .text_color(c.fg)
                .child(truncateText(displayText(th.title), compactHex ? 16 : 26))
            )
            .child(
              div()
                .text_size(compactHex ? 9.5 : 11.5)
                .text_color(th.status === "awaiting_controller" ? c.amber : c.muted)
                .child(th.status === "awaiting_controller" ? `${th.done_count}/${th.total_count} · 待复核` : `${th.done_count}/${th.total_count}`)
            )
        )
        // Center/Bottom: Pixel Worker Bees + Optional +N Overflow
        .child(
          v_flex()
            .w_full()
            .flex_1()
            .items_center()
            .justify_center()
            .gap(compactHex ? 2 : 5)
            .child(
              h_flex()
                .gap(compactHex ? 3 : 6)
                .items_center()
                .justify_center()
                .children(row1.map(miniBee))
            )
            .when(row2.length > 0 || overflow > 0, el =>
              el.child(
                h_flex()
                  .gap(compactHex ? 4 : 7)
                  .items_center()
                  .justify_center()
                  .children(row2.map(miniBee))
                  .when(overflow > 0, x =>
                    x.child(
                      div()
                        .pl(2)
                        .text_size(compactHex ? 10 : 12)
                        .font_medium()
                        .text_color(c.muted)
                        .child(`+${overflow}`)
                    )
                  )
              )
            )
        );
    });

    return div()
      .id("hive-canvas")
      .relative()
      .w(canvasW)
      .h(canvasH)
      .flex_none()
      .children(vectorChildren)
      .children(overlayChildren);
  }

  renderMentionsCanvas(c, members, snap, logicalW) {
    const { edges, curSeq, sentCount, recvCount, pendingMentionFrom } = snap;
    const memberMap = new Map(members.map(m => [m.name, m]));
    const canvasW = Math.max(320, Math.min(700, logicalW - 24));
    const canvasH = Math.max(300, Math.min(410, Math.round(canvasW * 0.62)));
    const cx0 = canvasW / 2;
    const cy0 = canvasH / 2;

    const coord = members.find(m => m.role === "coordinator");
    const others = members.filter(m => m.role !== "coordinator");
    const ringR = Math.max(85, Math.min(canvasW, canvasH) * 0.36);

    const pos = new Map();
    if (coord && others.length === 2) {
      // Clean equilateral triangle so no edge passes behind Coordinator!
      pos.set(coord.name, { x: cx0, y: cy0 - ringR * 0.72, member: coord });
      pos.set(others[0].name, { x: cx0 - ringR * 0.88, y: cy0 + ringR * 0.62, member: others[0] });
      pos.set(others[1].name, { x: cx0 + ringR * 0.88, y: cy0 + ringR * 0.62, member: others[1] });
    } else {
      if (coord) {
        pos.set(coord.name, { x: cx0, y: cy0, member: coord });
      }
      others.forEach((m, i) => {
        const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, others.length);
        pos.set(m.name, {
          x: cx0 + ringR * Math.cos(angle),
          y: cy0 + ringR * Math.sin(angle),
          member: m,
        });
      });
    }

    const maxEdgeCount = Math.max(1, ...edges.map(e => e.count));
    const vectorChildren = [];

    for (const edge of edges) {
      const a = pos.get(edge.from);
      const b = pos.get(edge.to);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ux = dx / dist;
      const uy = dy / dist;
      const fresh = edge.lastSeq === curSeq && curSeq > 0;
      const isWaiting = pendingMentionFrom.get(edge.to) === edge.from && !fresh;
      const strokeW = Math.min(3.5, 1.3 + (edge.count / maxEdgeCount) * 1.9);
      const color = fresh ? c.blue : isWaiting ? c.amber : edge.lastKind === "done" ? c.green : c.hexBorderIdle;
      const { line, head } = buildArrowPaths(
        a.x + ux * 24,
        a.y + uy * 24,
        b.x - ux * 26,
        b.y - uy * 26,
        strokeW,
        isWaiting,
        7.5,
        14
      );
      const lineEl = paintPath(line, color);
      const headEl = paintPath(head, color);
      if (lineEl) vectorChildren.push(lineEl.absolute().inset_0());
      if (headEl) vectorChildren.push(headEl.absolute().inset_0());
    }

    const nodeOverlays = [...pos.entries()].map(([name, info]) => {
      const m = info.member;
      const isCoord = m.role === "coordinator";
      const boxW = 92;
      const boxH = 52;
      return v_flex()
        .id(`node-${name}`)
        .absolute()
        .left(Math.round(info.x - boxW / 2))
        .top(Math.round(info.y - boxH / 2))
        .w(boxW)
        .h(boxH)
        .items_center()
        .justify_center()
        .gap(3)
        .cursor_pointer()
        .tooltip(`@${name} (${m.agent_label}) · 发送 ${sentCount.get(name) ?? 0} · 接收 ${recvCount.get(name) ?? 0}`)
        .on_click((_e, cx) => {
          this.memberFilter = name;
          this.tab = "board";
          cx.notify();
        })
        .child(image(memberAvatarPath(m, m.lifecycle === "killed")).w(isCoord ? 34 : 28).h(isCoord ? 34 : 28).rounded(8).flex_none())
        .child(
          div()
            .px(5)
            .rounded(4)
            .bg(c.bg + "dd")
            .text_size(10.5)
            .font_medium()
            .text_color(c.fg)
            .truncate()
            .max_w(boxW)
            .child(`@${name}`)
        );
    });

    return v_flex()
      .w_full()
      .px(16)
      .pb(12)
      .gap(10)
      .items_center()
      .child(
        div()
          .id("mentions-canvas")
          .relative()
          .w(canvasW)
          .h(canvasH)
          .flex_none()
          .children(vectorChildren)
          .children(nodeOverlays)
      )
      // Ranked Edge Breakdown Cards
      .child(
        v_flex()
          .w_full()
          .gap(6)
          .children(
            edges.map(edge => {
              const fromMeta = memberMap.get(edge.from);
              const toMeta = memberMap.get(edge.to);
              const fresh = edge.lastSeq === curSeq && curSeq > 0;
              return h_flex()
                .id(`edge-${edge.from}-${edge.to}`)
                .px(11)
                .py(7)
                .gap(8)
                .rounded(8)
                .border(1)
                .border_color(fresh ? c.blue : c.border)
                .bg(c.card)
                .items_center()
                .cursor_pointer()
                .hover(s => s.bg(c.cardHover))
                .on_click((_e, cx) => {
                  this.memberFilter = edge.to;
                  this.tab = "board";
                  cx.notify();
                })
                .child(image(memberAvatarPath(fromMeta, false)).w(18).h(18).rounded(4).flex_none())
                .child(div().text_size(12).font_medium().text_color(c.fg).child(`@${edge.from}`))
                .child(div().text_size(11).text_color(fresh ? c.blue : c.dim).child("→"))
                .child(image(memberAvatarPath(toMeta, false)).w(18).h(18).rounded(4).flex_none())
                .child(div().text_size(12).font_medium().text_color(c.fg).child(`@${edge.to}`))
                .child(div().flex_1())
                .child(div().text_size(11.5).text_color(fresh ? c.blue : c.muted).child(`${edge.count}× · #${edge.lastSeq}`));
            })
          )
      );
  }

  renderGraphSelectionBar(c, members, snap) {
    const { latestPost, threads } = snap;
    const selectedThread = threads.find(t => t.id === this.selectedHexId);
    const memberMap = new Map(members.map(m => [m.name, m]));

    if (selectedThread) {
      const firstMember = (selectedThread.members || []).map(n => memberMap.get(n)).find(Boolean);
      return h_flex()
        .px(16)
        .py(8)
        .gap(10)
        .flex_none()
        .items_center()
        .bg(c.card)
        .border_t(1)
        .border_color(c.borderSubtle)
        .child(div().size(7).rounded(4).bg(selectedThread.status === "done" ? c.green : selectedThread.status === "awaiting_controller" || selectedThread.status === "blocked" ? c.amber : c.blue))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(div().truncate().text_size(12.5).font_semibold().text_color(c.fg).child(`${displayText(selectedThread.title)} (${selectedThread.done_count}/${selectedThread.total_count}${selectedThread.status === "awaiting_controller" ? " · 待主控复核" : ""})`))
            .child(div().truncate().text_size(11.5).text_color(c.muted).child((selectedThread.members || []).map(n => `@${n}`).join(", ") || displayText(selectedThread.description)))
        )
        .when(Boolean(firstMember), el =>
          el.child(
            div()
              .id("hex-bar-board")
              .px(8)
              .h(23)
              .rounded(6)
              .bg(c.cardRaised)
              .border(1)
              .border_color(c.border)
              .text_size(11)
              .text_color(c.fg)
              .flex()
              .items_center()
              .cursor_pointer()
              .on_click((_e, cx) => {
                this.memberFilter = firstMember.name;
                this.tab = "board";
                cx.notify();
              })
              .child("筛选看板")
          )
        )
        .child(
          div()
            .id("hex-bar-close")
            .text_size(12)
            .text_color(c.dim)
            .cursor_pointer()
            .on_click((_e, cx) => { this.selectedHexId = ""; cx.notify(); })
            .child("✕")
        );
    }

    if (this.selectedHexId === "coordinator") {
      const coord = members.find(m => m.role === "coordinator");
      return h_flex()
        .px(16)
        .py(8)
        .gap(10)
        .flex_none()
        .items_center()
        .bg(c.card)
        .border_t(1)
        .border_color(c.borderSubtle)
        .child(image("mods/swarm/avatar-queen.svg").w(24).h(24).rounded(6).flex_none())
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(div().text_size(12.5).font_semibold().text_color(c.fg).child(`协调者 (${coord?.agent_label || "人工"})`))
            .child(div().truncate().text_size(11.5).text_color(c.muted).child(displayText(coord?.last_summary || this.detail?.swarm?.goal)))
        )
        .when(Boolean(coord?.terminal_address), el =>
          el.child(
            div()
              .id("hex-coord-peek")
              .px(8)
              .h(23)
              .rounded(6)
              .bg(c.cardRaised)
              .border(1)
              .border_color(c.border)
              .text_size(11)
              .text_color(c.fg)
              .flex()
              .items_center()
              .cursor_pointer()
              .on_click((_e, cx) => this.memberAction("peek", coord, cx))
              .child("预览")
          )
        )
        .child(
          div()
            .id("hex-bar-close")
            .text_size(12)
            .text_color(c.dim)
            .cursor_pointer()
            .on_click((_e, cx) => { this.selectedHexId = ""; cx.notify(); })
            .child("✕")
        );
    }

    if (latestPost) {
      return h_flex()
        .px(16)
        .py(8)
        .gap(8)
        .flex_none()
        .items_center()
        .bg(c.card)
        .border_t(1)
        .border_color(c.borderSubtle)
        .child(div().text_size(11.5).font_semibold().text_color(c.blue).child(`#${latestPost.seq}`))
        .child(div().text_size(12).font_semibold().text_color(c.fg).child(`@${latestPost.sender}`))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(c.muted).child(displayText(latestPost.body).replace(/\s+/g, " ")));
    }
    return div();
  }

  // ---------------------------------------------------------------------------
  // Read-only documentation and Diff
  // ---------------------------------------------------------------------------

  renderDocsDrawer(c) {
    const docs = this.detail?.docs || {};
    const handoffs = docs.handoffs || [];
    const tabs = [
      { id: "CONTEXT.md", label: "CONTEXT.md", body: docs.context_md || "暂无上下文" },
      { id: "DECISIONS.md", label: "DECISIONS.md", body: docs.decisions_md || "暂无决策" },
      { id: "INDEX.md", label: "INDEX.md", body: docs.index_md || "暂无索引" },
      ...handoffs.map(h => ({
        id: h.filename,
        label: `@${h.member}`,
        body: h.content || "",
      })),
    ];
    const current = tabs.find(t => t.id === this.activeDocTab) || tabs[0];

    return v_flex()
      .id("drawer-docs")
      .flex_1()
      .min_h(0)
      .bg(c.bg)
      .child(
        h_flex()
          .px(16)
          .py(11)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(c.borderSubtle)
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(div().font_semibold().text_size(13.5).text_color(c.fg).child("工作区文档与交接"))
              .child(div().truncate().text_size(11).text_color(c.dim).child("只读 · 更新请使用当前 homeManager 主控 Skill"))
          )
          .child(
            div()
              .id("close-docs-drawer")
              .px(9)
              .h(24)
              .rounded(6)
              .bg(c.cardRaised)
              .text_size(11.5)
              .text_color(c.fg)
              .flex()
              .items_center()
              .cursor_pointer()
              .on_click((_e, cx) => { this.drawer = null; cx.notify(); })
              .child("返回")
          )
      )
      .child(
        h_flex()
          .id("docs-tab-strip")
          .h(42)
          .px(16)
          .gap(6)
          .flex_none()
          .items_center()
          .overflow_x_scrollbar()
          .border_b(1)
          .border_color(c.borderSubtle)
          .children(
            tabs.map(tb => {
              const on = tb.id === current.id;
              return div()
                .id(`doc-tab-${tb.id.replace(/[^a-z0-9]/gi, "-")}`)
                .px(9)
                .h(24)
                .rounded(6)
                .flex_none()
                .flex()
                .items_center()
                .cursor_pointer()
                .border(1)
                .border_color(on ? c.blue : c.border)
                .bg(on ? c.blueSoft : c.card)
                .text_size(11.5)
                .text_color(on ? c.fg : c.muted)
                .on_click((_e, cx) => { this.activeDocTab = tb.id; cx.notify(); })
                .child(tb.label);
            })
          )
      )
      .child(
        v_flex()
          .id("docs-body-scroll")
          .flex_1()
          .min_h(0)
          .p(16)
          .overflow_y_scrollbar()
          .child(
            div()
              .text_size(13)
              .line_height(1.55)
              .text_color(c.body)
              .child(
                TextView.markdown(`doc-md-${this.selectedSwarmId}-${current.id}`, displayText(current.body))
                  .raw_html(false)
                  .selectable(true)
                  .scrollable(false)
              )
          )
      );
  }

  renderDiffDrawer(c) {
    const d = this.diffSnapshot;
    const md = d
      ? displayText(`\`\`\`text\n${d.status || "工作区干净"}\n\`\`\`\n\n\`\`\`diff\n${d.diff || "暂无差异"}\n\`\`\``)
      : "暂无差异";
    return v_flex()
      .id("drawer-diff")
      .flex_1()
      .min_h(0)
      .p(16)
      .gap(10)
      .bg(c.bg)
      .overflow_y_scrollbar()
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().font_semibold().text_size(14).text_color(c.fg).child(d ? `Git Diff · @${d.name}` : "Git Diff"))
          .child(
            div()
              .id("close-diff-drawer")
              .text_size(12)
              .text_color(c.muted)
              .cursor_pointer()
              .hover(s => s.text_color(c.fg))
              .on_click((_e, cx) => { this.drawer = null; cx.notify(); })
              .child("返回")
          )
      )
      .child(
        div()
          .text_size(12.8)
          .text_color(c.body)
          .child(TextView.markdown(`swarm-diff-${this.selectedSwarmId}-${d?.name}`, md).raw_html(false).selectable(true).scrollable(false))
      );
  }

  renderEmptyState(c) {
    return v_flex().id("empty-swarm").flex_1().p(24).gap(12).justify_center().items_center()
      .child(image("mods/swarm/bee-queen.svg").size(58))
      .child(div().font_semibold().text_color(c.fg).child(this.busy ? "正在读取协作看板…" : this.selectedSwarmId ? "当前协作项不可用" : "暂无派发或协作群"))
      .child(div().text_color(c.muted).child(CONTROL_HINT))
      .child(div().text_size(12).text_color(c.dim).child("单人只读派发：通过主控说“找个人检查”即可创建，完成后由主控复核。"))
      .when(this.workspaces.length > 0, el => el.child(div().text_color(c.muted)
        .child("可用项目 · " + this.workspaces.map(w => displayText(w.id)).join("、"))))
      .child(this.ghostBtn(c, "empty-refresh", "刷新", "重新读取已有派发与协作群", (_e, cx) => this.refresh(cx)));
  }

  render() {
    const t = theme();
    const c = buildPalette(t);
    const members = this.enrichedMembers();
    const posts = this.filteredPosts();
    const hasSwarm = Boolean(this.detail?.swarm);
    const blockedBanner = hasSwarm ? this.renderBlockedBanner(c, members) : null;
    const fullDrawer = hasSwarm && ["diff", "docs"].includes(this.drawer);

    return v_flex()
      .id("swarm-root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.handleKey(e, cx))
      .on_size_change((sz, cx) => {
        if (sz && Math.abs((sz.width || 0) - this.width) > 10) {
          this.width = sz.width;
          cx.notify();
        }
      })
      .size_full()
      .min_h(0)
      .rounded(10)
      .overflow_hidden()
      .border(1)
      .border_color(c.borderSubtle)
      .bg(c.bg)
      .text_size(13)
      .child(this.renderHeader(c, members))
      .when(hasSwarm, el => el.child(this.renderTabStrip(c, members)))
      .when(Boolean(this.error), el =>
        el.child(
          h_flex()
            .px(16)
            .py(7)
            .bg(c.amberSoft)
            .border_b(1)
            .border_color(c.danger + "55")
            .text_size(12)
            .text_color(c.danger)
            .child(div().flex_1().child(this.error))
            .child(
              div()
                .id("dismiss-err")
                .cursor_pointer()
                .on_click((_e, cx) => { this.error = ""; cx.notify(); })
                .child("✕")
            )
        )
      )
      .when(Boolean(blockedBanner), el => el.child(blockedBanner))
      .when(this.drawer === "diff", el => el.child(this.renderDiffDrawer(c)))
      .when(this.drawer === "docs" && hasSwarm, el => el.child(this.renderDocsDrawer(c)))
      .when(!fullDrawer && !hasSwarm, el => el.child(this.renderEmptyState(c)))
      .when(!fullDrawer && hasSwarm && this.tab === "overview", el => el.child(this.renderOverviewPane(c, members)))
      .when(!fullDrawer && hasSwarm && this.tab === "board", el => el.child(this.renderBoardPane(c, members, posts)))
      .when(!fullDrawer && hasSwarm && this.tab === "members", el => el.child(this.renderMembersPane(c, members)))
      .when(!fullDrawer && hasSwarm && this.tab === "graph", el => el.child(this.renderGraphPane(c, members)))
      .when(!fullDrawer && hasSwarm && Boolean(JOURNAL[this.tab]), el => el.child(this.renderJournal(c)));
  }
}
