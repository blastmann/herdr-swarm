// Herdr Swarm · 原生协作看板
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
const CONTROL_HINT = "请让主控使用 herdr-swarm 技能建群、管理成员、更新文档或集成提交。可在看板公开发帖。";
const DISPATCH_CONTROL_HINT = "请让主控使用 herdr-swarm 技能发起派发、复核结果或退回重做。可在看板公开发帖。";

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
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[密钥已隐藏]")
    .replace(/(?:bearer\s+|(?:api[_-]?key|password|token|secret)["']?\s*[:=]\s*)[^\r\n]*/gi, "[凭据已隐藏]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{10,}/gi, "[凭据已隐藏]")
    .replace(/[\w.+-]{1,128}@[\w.-]{1,255}\.[a-z]{2,}\b/gi, "[邮箱已隐藏]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[地址已隐藏]")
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

function blockedBannerReason(member) {
  const raw = String(member?.delivery_error || "").trim();
  if (!raw) return "需人工确认";
  const safe = displayText(raw);
  if (/^启动待授权\s*·/.test(safe)) return safe;
  if (needsStartupApproval(member)) return "启动待授权";
  return safe;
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
  const dark = isDarkHex(t?.background || t?.surface);
  if (dark) {
    return {
      dark: true,
      bg: "#0b0d10",
      card: "#12151a",
      cardRaised: "#1a1e26",
      cardHover: "#222732",
      surfaceMuted: "#101319",
      inputBg: "#14171d",
      border: "#2a2f3a",
      borderSubtle: "#1f242d",
      fg: "#f3f5f8",
      body: "#e2e6ee",
      muted: "#b5bcc9",
      dim: "#9ca4b3",
      green: "#7cd470",
      greenSoft: "#162a1d",
      greenBorder: "#2b5e3b",
      greenHexFill: "#142119",
      blue: "#7eb0ff",
      blueSoft: "#16243d",
      blueBorder: "#325891",
      blueHexFill: "#141d2e",
      amber: "#f5c542",
      amberSoft: "#2e230d",
      amberBorder: "#75581b",
      amberHexFill: "#241d0f",
      amberSolidFg: "#0b0d10",
      danger: "#ff8585",
      dangerSoft: "#33171b",
      dangerBorder: "#7c2e38",
      hexFillIdle: "#15181e",
      hexBorderIdle: "#3d4454",
      pillBg: "#1f242e",
      pillText: "#eef1f6",
      trackBg: "#2d3340",
      trackFill: "#e5e7eb",
      solid: "#f3f5f8",
      solidFg: "#0b0d10",
      accent: "#7eb0ff",
      working: "#7eb0ff",
    };
  }
  return {
    dark: false,
    bg: "#f7f9fc",
    card: "#ffffff",
    cardRaised: "#eef2f6",
    cardHover: "#e2e8f0",
    surfaceMuted: "#f1f5f9",
    inputBg: "#ffffff",
    border: "#cbd5e1",
    borderSubtle: "#dde4ee",
    fg: "#0f172a",
    body: "#1e293b",
    muted: "#475569",
    dim: "#526075",
    green: "#156f36",
    greenSoft: "#dcfce7",
    greenBorder: "#86efac",
    greenHexFill: "#effdf4",
    blue: "#1d4ed8",
    blueSoft: "#dbeafe",
    blueBorder: "#93c5fd",
    blueHexFill: "#eff6ff",
    amber: "#92400e",
    amberSoft: "#fef3c7",
    amberBorder: "#f59e0b",
    amberHexFill: "#fffbeb",
    amberSolidFg: "#ffffff",
    danger: "#b91c1c",
    dangerSoft: "#fee2e2",
    dangerBorder: "#fca5a5",
    hexFillIdle: "#f1f5f9",
    hexBorderIdle: "#94a3b8",
    pillBg: "#e7edf5",
    pillText: "#0f172a",
    trackBg: "#cbd5e1",
    trackFill: "#0f172a",
    solid: "#0f172a",
    solidFg: "#ffffff",
    accent: "#1d4ed8",
    working: "#1d4ed8",
  };
}

function buildTypeScale(scaleMode, logicalW) {
  const large = scaleMode === "large";
  const narrow = logicalW < 440;
  const compact = logicalW < 560;
  const d = large ? 2 : 0;
  return {
    large,
    narrow,
    compact,
    title: (narrow ? 18 : 19) + d,
    heading: 17 + d,
    cardTitle: 16 + d,
    body: 15.5 + d,
    bodyCompact: 15 + d,
    control: 14 + d,
    tab: 14.5 + d,
    meta: 13.5 + d,
    badge: 13 + d,
    legend: 12.5 + d,
    hexTitle: 13 + (large ? 1.5 : 0),
    hexMeta: 12 + (large ? 1.5 : 0),
    lhTight: 1.35,
    lhBody: 1.58,
    lhProse: 1.65,
    px: narrow ? 12 : 16,
    py: narrow ? 12 : 16,
    cardPad: narrow ? 12 : 16,
    gap: narrow ? 10 : 14,
    btnH: large ? 34 : 30,
    badgeH: large ? 28 : 24,
    tabBarH: large ? 54 : 48,
    inputH: large ? 40 : 36,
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
  const norm = s => s.replace(/\s+/g, " ").trim().toLowerCase();
  if (!g) return { headline: t || "协作目标", subline: "" };
  const lines = g.split(/\n+/).map(l => l.trim()).filter(Boolean);
  if (lines.length >= 2) {
    if (t && norm(lines[0]) === norm(t)) {
      return { headline: "", subline: lines.slice(1).join(" ") };
    }
    return { headline: lines[0], subline: lines.slice(1).join(" ") };
  }
  // Split only on true sentence endings (Chinese period or English period+space), never arbitrary mid-sentence spaces
  const m = g.match(/^([^。.!?\n]{8,100}[。!?]|[^.\n]{8,100}\.(?=\s))\s+(.+)$/);
  if (m) {
    const first = m[1].trim();
    const rest = m[2].trim();
    if (t && norm(first.replace(/[。!?.]+$/, "")) === norm(t.replace(/[。!?.]+$/, ""))) {
      return { headline: "", subline: rest };
    }
    return { headline: first, subline: rest };
  }
  if (t && norm(t) !== norm(g)) {
    return { headline: t, subline: g };
  }
  return { headline: g, subline: "" };
}

// Pure message parsing, semantic Markdown formatting, and native UTF-16 highlight helpers for Board
const BOARD_SECTION_LABEL_WORDS =
  "结论|总结|摘要|背景|现状|变更|改动|修改|进展|进度|问题|风险|阻塞|原因|根因|影响|方案|决策|验证|测试|证据|验证依据|测试证据|复核|结果|交付|下一步|后续|待办|待处理|返工|注意|说明";

const BOARD_SECTION_HEADING_RE = new RegExp(
  `^(\\s*(?:[-*+]\\s+|\\d+\\.\\s+)?)((?:【|\\[)?)(${BOARD_SECTION_LABEL_WORDS})((?:】|\\])?)(\\s*[：:])(.*)$`
);

const BOARD_SECTION_KEY_RE =
  /(?:^|\n)\s*(?:[-*+]\s+|\d+\.\s+)?(?:\*\*)?(?:【|\[)?(?:\*\*)?(结论|风险|阻塞|下一步|验证|证据|测试|返工|交付)(?:\*\*)?(?:】|\])?(?:\*\*)?\s*[：:]/g;

function parseVerificationPost(rawBody) {
  const text = String(rawBody || "").trim();
  if (!text) return null;
  const m = text.match(/^(pass|fail)\s+([0-9a-f]{7,64})(?:\s*[·•]\s*|\s+)([\s\S]*)$/i);
  if (m) {
    const sha = m[2];
    return {
      verdict: m[1].toLowerCase() === "pass" ? "pass" : "fail",
      sha,
      shortSha: sha.slice(0, 8),
      evidence: m[3].trim(),
      raw: text,
    };
  }
  const bare = text.match(/^(pass|fail)\s+([0-9a-f]{7,64})$/i);
  if (bare) {
    const sha = bare[2];
    return {
      verdict: bare[1].toLowerCase() === "pass" ? "pass" : "fail",
      sha,
      shortSha: sha.slice(0, 8),
      evidence: "",
      raw: text,
    };
  }
  return null;
}

function classifyBoardPost(c, post, sanitizedBody) {
  const kind = String(post?.kind || "post").toLowerCase();
  if (kind === "verification") {
    const parsed = parseVerificationPost(sanitizedBody);
    if (parsed?.verdict === "pass") {
      return {
        kind,
        label: "验收通过",
        color: c.green,
        bg: c.greenSoft,
        stripe: c.green,
        verification: parsed,
      };
    }
    if (parsed?.verdict === "fail") {
      return {
        kind,
        label: "验收返工",
        color: c.amber,
        bg: c.amberSoft,
        stripe: c.amber,
        verification: parsed,
      };
    }
    return { kind, label: "验收", color: c.blue, bg: c.blueSoft, stripe: c.blue, verification: null };
  }
  if (kind === "brief") {
    return { kind, label: "简报", color: c.blue, bg: c.blueSoft, stripe: c.blue, verification: null };
  }
  if (kind === "handoff" || kind === "delivery") {
    return { kind: "handoff", label: "交付", color: c.amber, bg: c.amberSoft, stripe: c.amber, verification: null };
  }
  if (kind === "done") {
    return { kind, label: "已完成", color: c.green, bg: c.greenSoft, stripe: c.green, verification: null };
  }
  if (kind === "blocked" || kind === "blocker") {
    return { kind: "blocked", label: "阻塞", color: c.danger, bg: c.dangerSoft, stripe: c.danger, verification: null };
  }
  if (kind === "decision") {
    return { kind, label: "决策", color: c.blue, bg: c.blueSoft, stripe: c.blue, verification: null };
  }
  if (kind === "progress") {
    return { kind, label: "进度", color: c.muted, bg: c.cardRaised, stripe: c.border, verification: null };
  }
  if (kind === "question") {
    return { kind, label: "提问", color: c.amber, bg: c.amberSoft, stripe: c.amber, verification: null };
  }
  if (kind === "context") {
    return { kind, label: "上下文", color: c.blue, bg: c.blueSoft, stripe: c.blue, verification: null };
  }
  return { kind: "post", label: "", color: c.muted, bg: "", stripe: "", verification: null };
}

// Structure common Chinese plain-text semantic labels & lists without altering original wording or code blocks
function enhanceBoardMarkdown(raw) {
  const text = String(raw || "").replace(/\r\n?/g, "\n");
  if (!text) return "";
  const lines = text.split("\n");
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(line.slice(fenceMatch[0].length))) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    const trimmed = line.trim();
    const isListLike = /^(\s*)(?:[-*+]\s+|\d+[.)]\s+)/.test(line);
    const isQuoteOrHeading = /^\s*(?:#{1,6}\s|>)/.test(line);

    let nextLine = line;
    if (!isQuoteOrHeading && trimmed) {
      const m = line.match(BOARD_SECTION_HEADING_RE);
      if (m) {
        const prefix = m[1] || "";
        const openWrap = m[2] || "";
        const label = m[3];
        const closeWrap = m[4] || "";
        const colon = m[5] || "";
        const rest = m[6] || "";
        const validWrap =
          (!openWrap && !closeWrap) ||
          (openWrap === "【" && closeWrap === "】") ||
          (openWrap === "[" && closeWrap === "]");
        if (validWrap) {
          // Keep CJK/ASCII colon and brackets outside ** so CommonMark/GPUI parses emphasis reliably
          nextLine = `${prefix}${openWrap}**${label}**${closeWrap}${colon}${rest}`;
          const prev = out.length ? out[out.length - 1] : "";
          const prevIsBlank = !prev.trim();
          const prevIsList = /^(\s*)(?:[-*+]\s+|\d+[.)]\s+)/.test(prev);
          if (!prefix && out.length > 0 && !prevIsBlank && !prevIsList) {
            out.push("");
          }
        }
      } else if (/^\s*[•▪]\s+/.test(line)) {
        nextLine = line.replace(/^(\s*)[•▪]\s+/, "$1- ");
        const prev = out.length ? out[out.length - 1] : "";
        if (out.length > 0 && prev.trim() && !/^(\s*)(?:[-*+]\s+|\d+[.)]\s+)/.test(prev)) {
          out.push("");
        }
      } else if (isListLike) {
        const prev = out.length ? out[out.length - 1] : "";
        if (out.length > 0 && prev.trim() && !/^(\s*)(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s|>)/.test(prev)) {
          out.push("");
        }
      }
    }
    out.push(nextLine);
  }
  return out.join("\n");
}

function escapeRegExpLiteral(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Locate UTF-16 ranges in Markdown source that must NOT receive @mention / #post highlights
// (fenced code blocks, inline code spans, Markdown links/images, autolinks, bare URLs, email addresses).
function findProtectedMarkdownSpans(md) {
  const text = String(md || "");
  const spans = [];
  const len = text.length;
  let i = 0;

  // 1. Fenced code blocks & inline code spans in a single pass
  let atLineStart = true;
  while (i < len) {
    if (atLineStart) {
      let ws = i;
      while (ws < len && (text[ws] === " " || text[ws] === "\t") && ws - i < 3) ws++;
      if (ws < len && (text[ws] === "`" || text[ws] === "~")) {
        const ch = text[ws];
        let fEnd = ws;
        while (fEnd < len && text[fEnd] === ch) fEnd++;
        const fLen = fEnd - ws;
        if (fLen >= 3) {
          let cursor = text.indexOf("\n", fEnd);
          if (cursor === -1) {
            spans.push([i, len]);
            break;
          }
          cursor += 1;
          let closedAt = len;
          while (cursor < len) {
            const nl = text.indexOf("\n", cursor);
            const lineEnd = nl === -1 ? len : nl;
            const line = text.slice(cursor, lineEnd);
            const cm = line.match(new RegExp(`^\\s{0,3}${ch}{${fLen},}\\s*$`));
            if (cm) {
              closedAt = nl === -1 ? len : nl + 1;
              break;
            }
            if (nl === -1) break;
            cursor = nl + 1;
          }
          spans.push([i, closedAt]);
          i = closedAt;
          atLineStart = true;
          continue;
        }
      }
    }

    if (text[i] === "`") {
      let tickEnd = i;
      while (tickEnd < len && text[tickEnd] === "`") tickEnd++;
      const tickCount = tickEnd - i;
      const needle = "`".repeat(tickCount);
      let searchFrom = tickEnd;
      let found = -1;
      while (searchFrom < len) {
        const idx = text.indexOf(needle, searchFrom);
        if (idx === -1) break;
        const beforeOk = idx === tickEnd || text[idx - 1] !== "`";
        const afterOk = idx + tickCount >= len || text[idx + tickCount] !== "`";
        if (beforeOk && afterOk) {
          found = idx + tickCount;
          break;
        }
        searchFrom = idx + 1;
      }
      if (found !== -1) {
        spans.push([i, found]);
        atLineStart = text[found - 1] === "\n";
        i = found;
        continue;
      }
      i = tickEnd;
      atLineStart = false;
      continue;
    }

    atLineStart = text[i] === "\n";
    i += 1;
  }

  const isInsideSpan = pos => spans.some(([s, e]) => pos >= s && pos < e);

  // 2. Markdown links/images, autolinks, bare URLs, and email addresses
  const protectPatterns = [
    /!?\[[^\]\n]*\]\([^)\n]+\)/g,
    /<(?:https?:\/\/[^>\s]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>/g,
    /https?:\/\/[^\s<>()[\]'"`，。！？；：、）\]}]+/g,
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  ];
  for (const re of protectPatterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!isInsideSpan(m.index)) {
        spans.push([m.index, m.index + m[0].length]);
      }
    }
  }

  spans.sort((a, b) => a[0] - b[0]);
  return spans;
}

function overlapsProtectedSpan(start, end, spans) {
  for (let i = 0; i < spans.length; i++) {
    const [s, e] = spans[i];
    if (s >= end) break;
    if (e > start && s < end) return true;
  }
  return false;
}

// Locate search query UTF-16 ranges in Markdown source, transparently bridging inserted ** bold markers
// outside protected code/link/URL/email spans so plain-text queries like "风险：需注意" match "**风险**：需注意".
function findBoardSearchRanges(md, searchQuery, protectedSpans = null, maxHits = 32) {
  const text = String(md || "");
  const q = String(searchQuery || "").trim();
  if (!text || !q) return [];

  const qRe = new RegExp(escapeRegExpLiteral(q), "gi");
  const hits = [];
  if (q.includes("**")) {
    let m;
    while ((m = qRe.exec(text)) !== null && hits.length < maxHits) {
      if (!m[0].length) break;
      hits.push({ start: m.index, end: m.index + m[0].length });
    }
    return hits;
  }

  const spans = protectedSpans || findProtectedMarkdownSpans(text);
  const chars = [];
  const posMap = [];
  for (let i = 0; i < text.length; i++) {
    if (
      text[i] === "*" &&
      i + 1 < text.length &&
      text[i + 1] === "*" &&
      !overlapsProtectedSpan(i, i + 2, spans)
    ) {
      i += 1;
      continue;
    }
    chars.push(text[i]);
    posMap.push(i);
  }
  const plain = chars.join("");
  let m;
  while ((m = qRe.exec(plain)) !== null && hits.length < maxHits) {
    if (!m[0].length) break;
    const start = posMap[m.index];
    const end = posMap[m.index + m[0].length - 1] + 1;
    hits.push({ start, end });
  }
  return hits;
}

function hasBoardSearchMatch(md, searchQuery) {
  return findBoardSearchRanges(md, searchQuery, null, 1).length > 0;
}

// Compute distinct native TextView.highlight_range entries (UTF-16 offsets into sanitized Markdown source).
// Order: @mention and #post first, search hits last so search remains visible on top.
function collectBoardHighlightRanges(md, c, searchQuery) {
  const text = String(md || "");
  if (!text) return [];
  const protectedSpans = findProtectedMarkdownSpans(text);
  const ranges = [];
  const maxRanges = 64;

  const mentionColor = c.dark ? "#7eb0ff38" : "#2563eb26";
  const postRefColor = c.dark ? "#94a3b83a" : "#47556924";
  const searchColor = c.dark ? "#f5c54252" : "#f59e0b48";

  // @mentions: valid after start, whitespace, CJK, emoji, or punctuation; never inside words/emails/code/links/URLs
  const mentionRe = /@[A-Za-z0-9][A-Za-z0-9_-]{0,30}(?![A-Za-z0-9_-])/g;
  let m;
  while ((m = mentionRe.exec(text)) !== null && ranges.length < maxRanges) {
    const start = m.index;
    const end = start + m[0].length;
    const prevCh = start > 0 ? text[start - 1] : "";
    if (prevCh && /[A-Za-z0-9._%+-]/.test(prevCh)) continue;
    if (overlapsProtectedSpan(start, end, protectedSpans)) continue;
    ranges.push({ start, end, color: mentionColor, kind: "mention" });
  }

  // #post refs: #[0-9]{1,5}, never inside words/hex colors/HTML entities/code/links/URLs
  const refRe = /#[0-9]{1,5}(?![0-9A-Za-z_])/g;
  while ((m = refRe.exec(text)) !== null && ranges.length < maxRanges) {
    const start = m.index;
    const end = start + m[0].length;
    const prevCh = start > 0 ? text[start - 1] : "";
    if (prevCh && /[A-Za-z0-9_&#/]/.test(prevCh)) continue;
    if (overlapsProtectedSpan(start, end, protectedSpans)) continue;
    ranges.push({ start, end, color: postRefColor, kind: "post_ref" });
  }

  // Search query hits: exact UTF-16 matches (including across inserted ** markers) without mutating Markdown; painted last
  const searchHits = findBoardSearchRanges(text, searchQuery, protectedSpans, 32);
  for (let i = 0; i < searchHits.length; i++) {
    ranges.push({ start: searchHits[i].start, end: searchHits[i].end, color: searchColor, kind: "search" });
  }

  return ranges;
}

function sliceSafeUtf16(str, maxUnits) {
  const text = String(str || "");
  if (maxUnits <= 0) return "";
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  // Never split a UTF-16 surrogate pair (high surrogate 0xD800..0xDBFF)
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
      continue;
    }
    break;
  }
  return text.slice(0, end);
}

function summarizeLongBoardPost(md) {
  const text = String(md || "");
  const lines = text.split("\n");
  const isLong = text.length > 420 || lines.length > 8;
  if (!isLong) {
    return { isLong: false, preview: text, totalLines: lines.length, hiddenSections: [] };
  }

  const maxLines = 5;
  const maxChars = 300;
  const kept = [];
  let charCount = 0;
  let inFence = false;

  for (let i = 0; i < lines.length && kept.length < maxLines; i++) {
    const line = lines[i];
    if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) {
      if (!inFence && kept.length > 0) break;
      inFence = !inFence;
    }
    if (charCount > 0 && charCount + line.length + 1 > maxChars) {
      break;
    }
    if (line.length > maxChars && kept.length === 0) {
      let cut = sliceSafeUtf16(line, maxChars);
      const punct = Math.max(cut.lastIndexOf("。"), cut.lastIndexOf("；"), cut.lastIndexOf(". "), cut.lastIndexOf("，"));
      if (punct > 120) cut = cut.slice(0, punct + 1);
      kept.push(cut.trimEnd() + "…");
      charCount = maxChars;
      break;
    }
    kept.push(line);
    charCount += line.length + 1;
  }

  if (inFence) kept.push("```");
  const preview = kept.join("\n").trimEnd();
  let restStart = Math.min(text.length, preview.length);
  if (restStart > 0 && restStart < text.length) {
    const code = text.charCodeAt(restStart);
    if (code >= 0xdc00 && code <= 0xdfff) restStart += 1;
  }
  const restText = text.slice(restStart);
  const hiddenSections = [];
  BOARD_SECTION_KEY_RE.lastIndex = 0;
  let sm;
  while ((sm = BOARD_SECTION_KEY_RE.exec(restText)) !== null) {
    if (!hiddenSections.includes(sm[1])) hiddenSections.push(sm[1]);
    if (hiddenSections.length >= 3) break;
  }

  return {
    isLong: preview.length < text.length,
    preview,
    totalLines: lines.length,
    hiddenSections,
  };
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
    this.textScale = "default";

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
    let python = pin.python;
    if (!python) {
      // Probe before executing a command. Retrying a write could post it twice.
      const candidates = windows ? ["python.exe", "python3.exe", "py.exe"] : ["python3", "python"];
      for (const candidate of candidates) {
        try {
          const check = await exec(candidate, ["-I", "-B", "-c", "import sys; sys.exit(sys.version_info < (3, 11))"]);
          if (check.code === 0) { python = candidate; break; }
        } catch { /* Not available on this host. */ }
      }
      if (!python) throw new Error("需要 Python 3.11 或更高版本");
    }
    this.binding = {
      python,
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
        this.error = "无法读取当前群，请刷新或联系 主控检查授权。";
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
        this.error = "操作失败，请检查群状态或联系 主控。";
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

  stateBadge(c, ty, state, compact = false) {
    if (state === "working") {
      return h_flex()
        .gap(5)
        .items_center()
        .flex_none()
        .whitespace_nowrap()
        .child(svg("mods/workspace-chrome/spinner.svg").size(13).flex_none().text_color(c.blue).spin(900))
        .when(!compact, el => el.child(div().text_size(ty.badge).font_medium().text_color(c.blue).child("进行中")));
    }
    if (state === "blocked") {
      return div()
        .flex_none()
        .whitespace_nowrap()
        .px(8)
        .py(2)
        .min_h(ty.badgeH)
        .rounded(6)
        .bg(c.amberSoft)
        .text_size(ty.badge)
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
        .whitespace_nowrap()
        .child(div().size(8).rounded(4).border(1.5).border_color(c.muted))
        .when(!compact, el => el.child(div().text_size(ty.badge).text_color(c.muted).child("待命")));
    }
    if (state === "stopped") {
      return div()
        .flex_none()
        .whitespace_nowrap()
        .px(8)
        .py(2)
        .min_h(ty.badgeH)
        .rounded(6)
        .bg(c.cardRaised)
        .text_size(ty.badge)
        .font_medium()
        .text_color(c.muted)
        .flex()
        .items_center()
        .child("已停止");
    }
    return div()
      .flex_none()
      .whitespace_nowrap()
      .px(8)
      .py(2)
      .min_h(ty.badgeH)
      .rounded(6)
      .bg(c.cardRaised)
      .text_size(ty.badge)
      .text_color(c.muted)
      .flex()
      .items_center()
      .child(state === "killed" ? "已退出" : "未知");
  }

  ghostBtn(c, ty, id, content, tip, onClick, active = false) {
    return div()
      .id(id)
      .min_h(ty.btnH)
      .px(10)
      .py(4)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .whitespace_nowrap()
      .rounded(7)
      .border(1)
      .border_color(active ? c.border : c.borderSubtle)
      .text_size(ty.control)
      .font_medium()
      .bg(active ? c.cardRaised : c.card)
      .text_color(active ? c.fg : c.body)
      .hover(s => s.bg(c.cardHover).text_color(c.fg))
      .cursor_pointer()
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(content);
  }

  renderSwarmSwitcher(c, ty, sw) {
    if (this.boundSwarmId || this.swarms.length <= (sw ? 1 : 0)) return null;
    const expanded = Boolean(this.switcherExpanded);
    const activeIdx = Math.max(0, this.swarms.findIndex(s => s.swarm_id === sw?.swarm_id));
    const canExpand = this.swarms.length > 2;

    const pill = s => {
      const on = s.swarm_id === sw?.swarm_id;
      const sDispatch = isDispatchSwarm(s);
      const sReview = reviewBadgeMeta(c, s);
      const statusTag = s.status === "paused"
        ? { text: "已暂停", color: c.amber, bg: c.amberSoft }
        : s.status === "completed" && !sReview.short
        ? { text: "已完成", color: c.green, bg: c.greenSoft }
        : sReview.short
        ? { text: sReview.short, color: sReview.color, bg: sReview.bg }
        : null;
      const fullLabel = displayText(`${s.workspace_id} · ${s.title}`);

      return h_flex()
        .id(`sw-pill-${s.swarm_id}`)
        .min_h(ty.btnH)
        .px(9)
        .py(expanded ? 5 : 0)
        .gap(6)
        .rounded(7)
        .flex_none()
        .when(!expanded, el => el.h(ty.btnH).whitespace_nowrap())
        .when(expanded, el => el.max_w_full().flex_wrap())
        .items_center()
        .cursor_pointer()
        .tooltip(fullLabel)
        .border(1)
        .border_color(on ? c.blueBorder : c.borderSubtle)
        .bg(on ? c.blueSoft : c.card)
        .text_size(ty.meta)
        .text_color(on ? c.fg : c.body)
        .hover(st => st.bg(on ? c.blueSoft : c.cardHover))
        .on_click((_e, cx) => {
          this.switcherExpanded = false;
          this.selectSwarm(s.swarm_id, cx);
        })
        .child(
          div()
            .size(7)
            .rounded(4)
            .flex_none()
            .bg(on ? c.blue : s.status === "paused" || ["awaiting_controller", "rework"].includes(s.review_status) ? c.amber : s.review_status === "exhausted" ? c.danger : ["passed", "accepted"].includes(s.review_status) || s.status === "completed" ? c.green : c.dim)
        )
        .when(sDispatch, el =>
          el.child(
            div()
              .flex_none()
              .whitespace_nowrap()
              .text_size(ty.badge)
              .font_semibold()
              .text_color(c.blue)
              .child("单人")
          )
        )
        .child(
          div()
            .when(!expanded, el => el.max_w(ty.narrow ? 140 : 210).truncate())
            .when(expanded, el => el.whitespace_normal())
            .font_medium()
            .text_color(on ? c.fg : c.body)
            .child(fullLabel)
        )
        .when(Boolean(statusTag), st =>
          st.child(
            div()
              .px(6)
              .h(ty.badgeH - 4)
              .rounded(4)
              .bg(statusTag.bg)
              .text_size(ty.badge)
              .font_semibold()
              .text_color(statusTag.color)
              .whitespace_nowrap()
              .flex_none()
              .flex()
              .items_center()
              .child(statusTag.text)
          )
        )
        .when(s.post_count != null, st =>
          st.child(div().flex_none().whitespace_nowrap().text_size(ty.badge).text_color(on ? c.fg : c.muted).child(String(s.post_count)))
        );
    };

    const toggleBtn = canExpand
      ? div()
          .id("swarm-switcher-toggle")
          .h(ty.btnH)
          .px(8)
          .rounded(7)
          .flex_none()
          .whitespace_nowrap()
          .flex()
          .items_center()
          .border(1)
          .border_color(expanded ? c.blueBorder : c.borderSubtle)
          .bg(expanded ? c.blueSoft : c.card)
          .text_size(ty.meta)
          .font_medium()
          .text_color(expanded ? c.blue : c.muted)
          .cursor_pointer()
          .tooltip(expanded ? "收起任务导航" : "展开查看全部任务")
          .hover(st => st.bg(c.cardHover).text_color(c.fg))
          .on_click((_e, cx) => {
            this.switcherExpanded = !this.switcherExpanded;
            cx.notify();
          })
          .child(expanded ? `收起 (${this.swarms.length})` : `${activeIdx + 1}/${this.swarms.length} ▾`)
      : null;

    if (expanded) {
      return v_flex()
        .id("swarm-switcher")
        .px(ty.px)
        .py(8)
        .gap(6)
        .flex_none()
        .bg(c.surfaceMuted)
        .border_t(1)
        .border_color(c.borderSubtle)
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .justify_between()
            .child(div().text_size(ty.badge).font_semibold().text_color(c.muted).child(`切换任务 · 共 ${this.swarms.length} 项`))
            .when(Boolean(toggleBtn), el => el.child(toggleBtn))
        )
        .child(h_flex().gap(6).flex_wrap().items_center().children(this.swarms.map(pill)));
    }

    return h_flex()
      .px(ty.px)
      .py(ty.narrow ? 3 : 5)
      .gap(6)
      .flex_none()
      .items_center()
      .bg(c.surfaceMuted)
      .border_t(1)
      .border_color(c.borderSubtle)
      .child(
        h_flex()
          .id("swarm-switcher")
          .h(ty.btnH + 2)
          .flex_1()
          .min_w(0)
          .gap(6)
          .items_center()
          .overflow_x_scrollbar()
          .children(this.swarms.map(pill))
      )
      .when(Boolean(toggleBtn), el => el.child(toggleBtn));
  }

  renderHeader(c, ty, members) {
    const sw = this.detail?.swarm;
    const dispatch = isDispatchSwarm(sw);
    const review = sw ? reviewBadgeMeta(c, sw) : null;
    const isReplaying = this.replaySeq !== null;
    const isBlocked = members.some(m => m.state === "blocked");
    const docsCount = (this.detail?.docs?.handoffs?.length || 0) + (this.detail?.docs?.context_md ? 2 : 0);

    const workflowBadge = sw
      ? div()
          .id("hdr-workflow-badge")
          .px(8)
          .h(ty.badgeH)
          .rounded(6)
          .flex_none()
          .whitespace_nowrap()
          .flex()
          .items_center()
          .border(1)
          .border_color(dispatch ? c.blueBorder : c.borderSubtle)
          .bg(dispatch ? c.blueSoft : c.cardRaised)
          .text_size(ty.badge)
          .font_semibold()
          .text_color(dispatch ? c.blue : c.fg)
          .child(dispatch ? "单人派发" : "团队")
      : null;

    const titleEl = div()
      .flex_1()
      .min_w(0)
      .whitespace_normal()
      .font_semibold()
      .text_size(ty.title)
      .line_height(ty.lhTight)
      .text_color(c.fg)
      .child(sw ? displayText(sw.title) : "协作看板");

    const textScaleBtn = this.ghostBtn(
      c,
      ty,
      "hdr-text-scale",
      this.textScale === "large" ? "字号 · 大" : "字号 · 标准",
      "切换看板字号（标准 / 大号）",
      (_e, cx) => {
        this.textScale = this.textScale === "large" ? "default" : "large";
        cx.notify();
      },
      this.textScale === "large"
    );

    const docsBtn = sw
      ? this.ghostBtn(
          c,
          ty,
          "hdr-docs",
          ty.narrow ? "文档" : docsCount > 0 ? `文档 ${docsCount}` : "文档",
          "查看交接文档",
          (_e, cx) => this.openDocsDrawer(this.activeDocTab, cx),
          this.drawer === "docs"
        )
      : null;

    const pauseBtn = ["active", "paused"].includes(sw?.status)
      ? this.ghostBtn(c, ty, "hdr-pause", sw.status === "paused" ? "继续" : "暂停",
          dispatch ? "暂停或继续当前派发" : "暂停或继续当前群",
          (_e, cx) => this.setSwarmStatus(sw.status === "paused" ? "active" : "paused", cx))
      : null;

    const refreshBtn = sw && !ty.compact
      ? this.ghostBtn(
          c,
          ty,
          "hdr-refresh",
          svg("mods/swarm/refresh.svg").size(14).text_color(c.body),
          "刷新状态与交接文档",
          (_e, cx) => this.refresh(cx)
        )
      : null;

    const liveDotColor = isReplaying
      ? c.blue
      : sw?.review_status === "exhausted"
      ? c.danger
      : isBlocked || sw?.status === "paused" || ["awaiting_controller", "rework"].includes(sw?.review_status)
      ? c.amber
      : c.green;

    const livePill = sw
      ? h_flex()
          .id("hdr-live-pill")
          .px(8)
          .h(ty.badgeH)
          .gap(6)
          .rounded(6)
          .border(1)
          .border_color(isReplaying ? c.blueBorder : c.borderSubtle)
          .bg(isReplaying ? c.blueSoft : c.cardRaised)
          .items_center()
          .flex_none()
          .whitespace_nowrap()
          .cursor_pointer()
          .hover(s => s.bg(c.cardHover))
          .tooltip(isReplaying ? "返回实时状态" : "实时状态")
          .on_click((_e, cx) => {
            if (this.replaySeq !== null) {
              this.stopPlayback();
              this.setReplaySeq(null, cx);
            } else {
              this.refresh(cx);
            }
          })
          .child(div().size(8).rounded(4).bg(liveDotColor))
          .child(
            div()
              .text_size(ty.badge)
              .font_medium()
              .text_color(isReplaying ? c.blue : c.fg)
              .child(isReplaying ? `回放 #${this.replaySeq}` : "实时")
          )
      : null;

    const closeBtn = this.overlayId
      ? this.ghostBtn(c, ty, "hdr-close-overlay", "✕", "关闭窗口 (Esc)", () => closeOverlay(this.overlayId))
      : null;

    const statusText = sw?.status === "paused" ? "" : (STATUS[sw?.status] || "未知");
    const switcher = this.renderSwarmSwitcher(c, ty, sw);

    return v_flex()
      .flex_none()
      .bg(c.bg)
      // Wide layout: compact single header row; Compact/Narrow layout: title row + wrapping action row
      .when(!ty.compact, el =>
        el.child(
          h_flex()
            .px(ty.px)
            .pt(9)
            .pb(5)
            .gap(8)
            .items_center()
            .when(Boolean(workflowBadge), row => row.child(workflowBadge))
            .child(titleEl)
            .when(Boolean(livePill), row => row.child(livePill))
            .when(Boolean(docsBtn), row => row.child(docsBtn))
            .when(Boolean(pauseBtn), row => row.child(pauseBtn))
            .child(textScaleBtn)
            .when(Boolean(refreshBtn), row => row.child(refreshBtn))
            .when(Boolean(closeBtn), row => row.child(closeBtn))
        )
      )
      .when(ty.compact, el =>
        el
          .child(
            h_flex()
              .px(ty.px)
              .pt(6)
              .pb(2)
              .gap(6)
              .items_start()
              .child(titleEl)
              .when(Boolean(closeBtn), row => row.child(closeBtn))
          )
          .child(
            h_flex()
              .px(ty.px)
              .pb(4)
              .gap(5)
              .items_center()
              .flex_wrap()
              .when(Boolean(workflowBadge), row => row.child(workflowBadge))
              .when(Boolean(livePill), row => row.child(livePill))
              .when(Boolean(docsBtn), row => row.child(docsBtn))
              .when(Boolean(pauseBtn), row => row.child(pauseBtn))
              .child(textScaleBtn)
          )
      )
      .when(Boolean(sw), el => el.child(
        h_flex().px(ty.px).pb(ty.compact ? 4 : 6).gap(ty.compact ? 6 : 10).items_center().flex_wrap().text_size(ty.meta).line_height(ty.lhTight).text_color(c.muted)
          .child(
            h_flex()
              .id("workspace-status")
              .gap(6)
              .items_center()
              .flex_wrap()
              .child(
                div()
                  .whitespace_normal()
                  .child(
                    [
                      `项目 · ${displayText(sw.workspace_id || "未知")}`,
                      dispatch ? "单人只读派发" : "",
                      statusText,
                    ].filter(Boolean).join(" · ")
                  )
              )
              .when(sw.status === "paused", row =>
                row.child(
                  div()
                    .id("hdr-paused-pill")
                    .px(7)
                    .h(ty.badgeH - 2)
                    .rounded(5)
                    .bg(c.amberSoft)
                    .text_size(ty.badge)
                    .font_semibold()
                    .text_color(c.amber)
                    .whitespace_nowrap()
                    .flex()
                    .items_center()
                    .child("已暂停")
                )
              )
          )
          .when(!dispatch, row =>
            row.child(
              h_flex()
                .id("candidate-status")
                .gap(6)
                .items_center()
                .flex_wrap()
                .tooltip(displayText(sw.candidate_sha || "暂无候选提交"))
                .child(div().whitespace_nowrap().child(`${sw.mode === "research" ? "交付版本" : "候选提交"} · ${sw.candidate_sha?.slice(0, 12) || "暂无"}`))
                .when(Boolean(review), rv =>
                  rv.child(
                    div()
                      .px(7)
                      .h(ty.badgeH - 2)
                      .rounded(5)
                      .bg(review.bg)
                      .text_size(ty.badge)
                      .font_semibold()
                      .text_color(review.color)
                      .whitespace_nowrap()
                      .flex()
                      .items_center()
                      .child(review.label)
                  )
                )
            )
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
                    .px(7)
                    .h(ty.badgeH - 2)
                    .rounded(5)
                    .bg(review.bg)
                    .text_size(ty.badge)
                    .font_semibold()
                    .text_color(review.color)
                    .whitespace_nowrap()
                    .flex()
                    .items_center()
                    .child(review.label)
                )
                .when(Boolean(review.detail) && sw.review_status !== "awaiting_controller", d =>
                  d.child(div().whitespace_normal().text_size(ty.meta).text_color(c.muted).child(review.detail))
                )
            )
          )
          .when(sw.launch_permissions === "full", row =>
            row.child(
              h_flex()
                .gap(5)
                .items_center()
                .tooltip("仅新启动和恢复的成员生效，现有进程保持原权限")
                .child(div().size(6).rounded(3).flex_none().bg(c.amber))
                .child(div().whitespace_normal().font_medium().text_color(c.amber).child("新成员 · 完全访问，免工具审批"))
            )
          )
          .when(Boolean(sw.reason), row =>
            row.child(div().whitespace_normal().font_medium().text_color(c.amber).child("待处理 · " + displayText(sw.reason)))
          )
      ))
      .when(Boolean(switcher), el => el.child(switcher));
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

  memberProfile(c, ty, m) {
    const parts = [m.specialty, m.stage, this.taskLabel(m.task_id), m.budget_paused && "Pi 配额暂停"];
    return div()
      .text_size(ty.meta)
      .line_height(ty.lhBody)
      .whitespace_normal()
      .text_color(m.budget_paused ? c.amber : c.muted)
      .child(displayText(parts.filter(Boolean).join(" · ")));
  }

  renderBudget(c, ty) {
    const { used, limit } = this.field("budget");
    return div()
      .text_size(ty.meta)
      .line_height(ty.lhBody)
      .whitespace_normal()
      .text_color(c.muted)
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

  journalStatusMeta(c, status) {
    const s = String(status || "").toLowerCase();
    if (!s) return null;
    if (["verified", "done", "passed", "accepted", "ok"].includes(s)) {
      return { label: s, fg: c.green, bg: c.greenSoft };
    }
    if (["human", "recheck", "pending", "staged", "rework", "blocked"].includes(s)) {
      return { label: s, fg: c.amber, bg: c.amberSoft };
    }
    if (["fail", "failed", "rejected", "error", "forgotten"].includes(s)) {
      return { label: s, fg: c.danger, bg: c.dangerSoft };
    }
    return { label: s, fg: c.muted, bg: c.cardRaised };
  }

  renderEdit(c, ty, current) {
    const edit = this.pendingEdit;
    const labels = { reflect: "记录反思", forget: "忘记这条记忆", correct: "纠错并提交待验", approve: "批准人工权限冲突项" };
    const input = ["correct", "reflect"].includes(edit.action);
    const danger = edit.action === "forget";
    const warn = edit.action === "approve";
    const changed = edit.action !== "reflect" && JSON.stringify(current) !== edit.record;
    return v_flex()
      .id("journal-confirm")
      .gap(12)
      .p(ty.cardPad)
      .rounded(12)
      .border(1)
      .border_color(danger ? c.dangerBorder : warn ? c.amberBorder : c.border)
      .bg(c.card)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .flex_wrap()
          .when(danger || warn, el =>
            el.child(
              div()
                .px(7)
                .h(ty.badgeH - 2)
                .rounded(5)
                .bg(danger ? c.dangerSoft : c.amberSoft)
                .text_size(ty.badge)
                .font_semibold()
                .text_color(danger ? c.danger : c.amber)
                .flex()
                .items_center()
                .child(danger ? "危险确认" : "人工核验")
            )
          )
          .child(div().text_size(ty.heading).font_semibold().text_color(danger ? c.danger : c.fg).child(labels[edit.action]))
      )
      .when(changed, el => el.child(div().text_size(ty.bodyCompact).line_height(ty.lhBody).whitespace_normal().text_color(c.amber).child("记忆已更新，请取消后重新核对。")))
      .when(!changed && edit.action !== "reflect", el =>
        el.child(
          v_flex()
            .p(10)
            .gap(4)
            .rounded(8)
            .border(1)
            .border_color(c.borderSubtle)
            .bg(c.surfaceMuted)
            .child(div().text_size(ty.body).line_height(ty.lhProse).whitespace_normal().text_color(c.body).child(displayText(`#${current.id} · ${current.title}\n${current.body}`)))
        )
      )
      .when(input && !changed, el => el.child(Input.new(this.journalInput).h(ty.inputH).px(12).rounded(8)
        .border(1).border_color(c.border).bg(c.inputBg).text_size(ty.control).text_color(c.fg)))
      .child(h_flex().gap(8).flex_wrap()
        .child(this.ghostBtn(c, ty, "journal-cancel", "取消", "Esc", (_e, cx) => { this.cancelEdit(); cx.notify(); }))
        .when(!changed, el => el.child(this.ghostBtn(c, ty, "journal-submit", this.busy ? "处理中…" : "确认" + labels[edit.action],
          labels[edit.action], (_e, cx) => this.confirmEdit(edit, cx), true))));
  }

  renderJournal(c, ty) {
    const tab = this.tab;
    const trace = tab === "trace";
    const { state, all, rows, index, current } = this.journalRows();
    const pane = v_flex().id(tab + "-scroll").flex_1().min_h(0).min_w(0).px(ty.px).py(ty.py).gap(ty.gap).overflow_y_scrollbar();
    if (this.pendingEdit?.tab === tab) return pane.child(this.renderEdit(c, ty, current));

    const line = (value, color = c.muted, size = ty.meta) =>
      div().text_size(size).line_height(ty.lhBody).whitespace_normal().text_color(color).child(displayText(value));
    const bar = () => h_flex().gap(6).items_center().flex_wrap();
    const button = (id, label, callback, active = false) =>
      this.ghostBtn(c, ty, tab + "-" + id, label, label, (_e, cx) => {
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
    const chipTag = (text, fg, bg) =>
      div()
        .px(7)
        .h(ty.badgeH - 2)
        .rounded(5)
        .bg(bg)
        .text_size(ty.badge)
        .font_semibold()
        .text_color(fg)
        .whitespace_nowrap()
        .flex_none()
        .flex()
        .items_center()
        .child(displayText(text));

    const controlsBox = v_flex()
      .p(10)
      .gap(8)
      .rounded(10)
      .border(1)
      .border_color(c.borderSubtle)
      .bg(c.surfaceMuted);
    let hasControls = false;

    const addFilter = (key, label) => {
      const values = new Set(all.map(row => row[key]).filter(value => value != null));
      if (!values.size && state[key] === null) return;
      hasControls = true;
      controlsBox.child(bar().child(line(label, c.muted, ty.meta)).children([null, ...values].map((value, i) =>
        button(key + "-" + i, value === null ? "全部" : truncateText(displayText(value), 18), () => {
          Object.assign(state, { [key]: value, id: null, checkpoint: null });
        }, state[key] === value))));
    };

    if (trace) {
      const attempt = this.field("attempt");
      if (attempt != null) {
        hasControls = true;
        controlsBox.child(
          h_flex()
            .gap(8)
            .items_center()
            .justify_between()
            .flex_wrap()
            .child(line(`当前尝试 · 第 ${attempt} 次`, c.fg, ty.cardTitle))
            .child(line(`共 ${all.length} 条事件`, c.muted, ty.meta))
        );
      }
      addFilter("attempt", "尝试");
    }
    if (tab === "reflection") {
      const review = this.field("review");
      hasControls = true;
      controlsBox.child(
        h_flex()
          .gap(8)
          .items_center()
          .justify_between()
          .flex_wrap()
          .child(
            review
              ? line(`夜间复盘 · ${review.enabled ? "已启用" : "已关闭"} · ${review.hour == null ? "未设置" : String(review.hour).padStart(2, "0") + ":00"}\n预算 · 已用 ${review.used ?? "—"} / ${review.limit ?? "—"}`, c.fg, ty.bodyCompact)
              : line("暂无夜间复盘配置", c.muted, ty.bodyCompact)
          )
          .when(Boolean(review || Array.isArray(this.field("reflections"))), el => el.child(editButton("reflect", "记录反思")))
      );
    }
    addFilter("kind", "类型");

    let activeCheckpoint = null;
    if (trace) {
      const checkpoints = this.records("checkpoints");
      if (checkpoints.length) {
        hasControls = true;
        controlsBox.child(bar().child(line("定位检查点", c.muted, ty.meta)).children(checkpoints.map(cp =>
          button("checkpoint-" + cp.id, displayText(`#${cp.id} · 第 ${cp.attempt} 次`), () => {
            Object.assign(state, { attempt: cp.attempt ?? null, kind: null, id: cp.event_id, checkpoint: cp.id });
          }, cp.id === state.checkpoint))));
        activeCheckpoint = checkpoints.find(item => item.id === state.checkpoint) || null;
      }
    }
    if (state.id !== null || rows.length) {
      hasControls = true;
      controlsBox.child(bar()
        .child(button("first", trace ? "从头回放" : "首条", () => { state.id = rows[0]?.id ?? null; state.checkpoint = null; }))
        .child(button("prev", "上一条", cx => this.stepJournal(-1, cx)))
        .child(chipTag(`${index + 1} / ${rows.length}`, c.fg, c.card))
        .child(button("next", "下一条", cx => this.stepJournal(1, cx)))
        .child(button("latest", "跟随最新", () => { state.id = state.checkpoint = null; }, state.id === null))
        .when(!ty.narrow, el => el.child(line("↑ ↓ 切换", c.muted, ty.meta))));
    }
    if (hasControls) pane.child(controlsBox);

    if (activeCheckpoint) {
      pane.child(
        v_flex()
          .gap(6)
          .p(ty.cardPad)
          .rounded(10)
          .border(1)
          .border_color(c.amberBorder)
          .bg(c.card)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .flex_wrap()
              .child(chipTag(`检查点 #${activeCheckpoint.id}`, c.blue, c.blueSoft))
              .child(line([formatBoardTimestamp(activeCheckpoint.created_at), activeCheckpoint.sha || "无提交"].filter(Boolean).join(" · "), c.muted, ty.meta))
          )
          .child(line(activeCheckpoint.summary, c.fg, ty.bodyCompact))
          .child(line(`仅主控可执行。请向主控提供群 ${this.detail.swarm.swarm_id} 和检查点 #${activeCheckpoint.id}，请求分叉（fork）或恢复（resume）。`, c.amber, ty.meta))
      );
    }

    if (!current) {
      return pane.child(line(state.id !== null ? "当前快照未包含该记录" :
        all.length ? "没有符合筛选条件的记录" : "暂无" + JOURNAL[tab] + "记录", c.muted, ty.bodyCompact));
    }

    const curStatus = this.journalStatusMeta(c, current.status);
    const curTime = formatBoardTimestamp(current.created_at);
    const card = v_flex().p(ty.cardPad).gap(10).rounded(12).border(1).border_color(c.border).bg(c.card);
    card.child(
      h_flex()
        .gap(6)
        .items_center()
        .justify_between()
        .flex_wrap()
        .child(
          h_flex()
            .gap(6)
            .items_center()
            .flex_wrap()
            .child(div().text_size(ty.meta).font_semibold().text_color(c.fg).child(`#${current.id}`))
            .when(Boolean(current.kind), el => el.child(chipTag(current.kind, c.blue, c.blueSoft)))
            .when(Boolean(curStatus), el => el.child(chipTag(curStatus.label, curStatus.fg, curStatus.bg)))
        )
        .when(Boolean(curTime), el => el.child(div().text_size(ty.meta).text_color(c.muted).child(curTime)))
    );
    if (trace) {
      const traceMeta = [`第 ${current.attempt} 次`, current.actor ? `@${current.actor}` : "", this.taskLabel(current.task_id),
        current.parent_id != null && "父事件 #" + current.parent_id].filter(Boolean).join(" · ");
      if (traceMeta) card.child(line(traceMeta, c.muted, ty.meta));
    }
    if (tab === "memory") {
      card.child(div().text_size(ty.cardTitle).font_semibold().line_height(ty.lhTight).whitespace_normal().text_color(c.fg).child(displayText(current.title)))
        .child(line(`范围 ${current.scope || "—"} · 来源 ${current.author || "—"} · 核验 ${current.verifier || "—"}`, c.muted, ty.meta));
    }
    card.child(div().text_size(ty.body).line_height(ty.lhProse).whitespace_normal().text_color(c.body).child(displayText(current.body ?? current.summary)));
    if (!trace) {
      const evidence = current.evidence;
      const evidenceText = typeof evidence === "object" && evidence ? JSON.stringify(evidence) : evidence || "暂无";
      card.child(
        v_flex()
          .px(10)
          .py(8)
          .gap(3)
          .rounded(8)
          .border(1)
          .border_color(c.borderSubtle)
          .bg(c.surfaceMuted)
          .child(div().text_size(ty.badge).font_semibold().text_color(c.muted).child("证据"))
          .child(line(evidenceText, c.body, ty.meta))
      );
    }
    if (tab === "memory" && /^[1-9]\d*$/.test(String(current.id))) {
      card.child(bar().child(editButton("correct", "纠错")).child(editButton("forget", "忘记"))
        .when(current.status === "human", el => el.child(editButton("approve", "人工批准"))));
    }
    pane.child(card);

    // Keep only a small window of rows mounted even on long runs.
    const end = trace ? index + 1 : Math.min(rows.length, Math.max(12, index + 7));
    return pane.children(rows.slice(Math.max(0, end - 12), end).map(row => {
      const selected = row === current;
      const rStatus = this.journalStatusMeta(c, row.status);
      const rTime = formatBoardTimestamp(row.created_at);
      return h_flex()
        .id(tab + "-row-" + row.id)
        .gap(8)
        .px(10)
        .py(8)
        .min_h(ty.btnH + 4)
        .rounded(8)
        .items_start()
        .cursor_pointer()
        .border(1)
        .border_color(selected ? c.blueBorder : c.borderSubtle)
        .bg(selected ? c.blueSoft : c.card)
        .hover(s => s.bg(selected ? c.blueSoft : c.cardHover))
        .on_click((_e, cx) => { state.id = row.id; state.checkpoint = null; cx.notify(); })
        .child(div().w(40).flex_none().whitespace_nowrap().text_size(ty.meta).font_medium().text_color(selected ? c.blue : c.muted).child(`#${row.id}`))
        .when(Boolean(row.kind), el =>
          el.child(
            div()
              .px(6)
              .h(ty.badgeH - 4)
              .rounded(4)
              .bg(selected ? c.card : c.cardRaised)
              .text_size(ty.badge)
              .font_medium()
              .text_color(selected ? c.fg : c.muted)
              .whitespace_nowrap()
              .flex_none()
              .flex()
              .items_center()
              .child(truncateText(displayText(row.kind), 12))
          )
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .whitespace_normal()
            .text_size(ty.bodyCompact)
            .line_height(ty.lhBody)
            .text_color(c.fg)
            .child(displayText(row.title || row.summary || row.kind || ""))
        )
        .when(Boolean(rStatus) && !ty.narrow, el =>
          el.child(chipTag(rStatus.label, rStatus.fg, rStatus.bg))
        )
        .when(Boolean(rTime) && !ty.narrow, el =>
          el.child(div().flex_none().whitespace_nowrap().text_size(ty.badge).text_color(c.muted).child(rTime))
        );
    }));
  }

  renderTabStrip(c, ty, members) {
    const sw = this.detail?.swarm;
    const postCount = sw?.post_count ?? (this.detail?.posts?.length ?? 0);
    const activeMembersCount = members.filter(m => m.lifecycle !== "killed").length;

    const barH = ty.narrow ? Math.max(38, ty.tabBarH - 8) : ty.tabBarH;

    const tabItem = (id, label, count = null) => {
      const active = this.tab === id && !this.drawer;
      return v_flex()
        .id(`tab-btn-${id}`)
        .flex_none()
        .whitespace_nowrap()
        .cursor_pointer()
        .on_click((_e, cx) => this.switchTab(id, cx))
        .child(
          h_flex()
            .h(barH - 6)
            .px(ty.narrow ? 4 : 6)
            .gap(ty.narrow ? 4 : 6)
            .items_center()
            .child(
              div()
                .text_size(ty.tab)
                .font_semibold()
                .text_color(active ? c.fg : c.muted)
                .hover(s => s.text_color(c.fg))
                .child(label)
            )
            .when(count !== null && !ty.narrow, el =>
              el.child(
                div()
                  .px(5)
                  .h(ty.badgeH - 5)
                  .rounded(4)
                  .bg(active ? c.blueSoft : c.cardRaised)
                  .text_size(ty.badge)
                  .font_medium()
                  .text_color(active ? c.blue : c.muted)
                  .flex()
                  .items_center()
                  .child(String(count))
              )
            )
        )
        .child(div().h(3).w_full().rounded(2).bg(active ? c.blue : c.bg));
    };

    return h_flex()
      .id("tab-strip")
      .h(barH)
      .px(ty.narrow ? 8 : ty.px)
      .pb(2)
      .gap(ty.narrow ? 4 : 14)
      .flex_none()
      .items_end()
      .overflow_x_scrollbar()
      .bg(c.bg)
      .border_t(1)
      .border_b(1)
      .border_color(c.borderSubtle)
      .child(tabItem("overview", "总览", null))
      .child(tabItem("board", "看板", postCount))
      .child(tabItem("members", "成员", activeMembersCount))
      .child(tabItem("graph", "协作图", null))
      .children(Object.entries(JOURNAL).map(([id, label]) => tabItem(id, label)));
  }

  renderBlockedBanner(c, ty, members) {
    const blocked = members.filter(m => m.state === "blocked");
    if (!blocked.length) return null;
    const first = blocked.find(m => needsStartupApproval(m) && m.terminal_address) || blocked.find(m => m.terminal_address) || blocked[0];
    const others = blocked.filter(m => m.name !== first.name).map(m => `@${m.name}`);
    return h_flex()
      .px(ty.px)
      .py(8)
      .gap(8)
      .flex_none()
      .flex_wrap()
      .items_center()
      .bg(c.amberSoft)
      .border_b(1)
      .border_color(c.amberBorder)
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .flex_none()
          .whitespace_nowrap()
          .child(div().size(8).rounded(4).bg(c.amber))
          .child(div().text_size(ty.control).font_semibold().text_color(c.amber).child(`${blocked.length} 人待处理`))
      )
      .child(
        div()
          .flex_1()
          .min_w(160)
          .whitespace_normal()
          .text_size(ty.bodyCompact)
          .line_height(ty.lhBody)
          .text_color(c.fg)
          .child(`@${first.name} · ${blockedBannerReason(first)}${others.length ? `（另有 ${others.join("、")}）` : ""}`)
      )
      .when(Boolean(first.terminal_address), el =>
        el.child(
          div()
            .id(`jump-blocked-${first.name}`)
            .px(12)
            .py(4)
            .min_h(ty.btnH)
            .rounded(7)
            .bg(c.amber)
            .text_color(c.amberSolidFg)
            .text_size(ty.control)
            .font_semibold()
            .whitespace_nowrap()
            .flex_none()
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

  plainReadableExcerpt(raw, maxLen = 130) {
    const safe = displayText(raw);
    const cleanedLines = safe
      .replace(/```[\s\S]*?```/g, " [代码片段] ")
      .split(/\r?\n/)
      .map(line =>
        line
          .replace(/^\s{0,3}#{1,6}\s+/, "")
          .replace(/^\s*>\s?/, "")
          .replace(/^\s*(?:[-*+]\s+|\d+\.\s+)/, "")
          .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
          .replace(/(`+)([^`]+)\1/g, "$2")
          .replace(/(\*\*|__)(.*?)\1/g, "$2")
          .replace(/(^|[\s(])(\*|_)([^*_]+)\2(?=[\s).,;:!?，。；：！？]|$)/g, "$1$3")
          .replace(/~~(.*?)~~/g, "$1")
          .replace(/\s+/g, " ")
          .trim()
      )
      .filter(Boolean);
    const deduped = [];
    for (const line of cleanedLines) {
      if (!deduped.length || deduped[deduped.length - 1] !== line) {
        deduped.push(line);
      }
    }
    let joined = "";
    for (const line of deduped) {
      if (!joined) {
        joined = line;
      } else if (/[。！？.!?；;：:]$/.test(joined)) {
        joined += " " + line;
      } else {
        joined += "；" + line;
      }
    }
    return {
      text: truncateText(joined, maxLen),
      truncated: joined.length > maxLen,
    };
  }

  parseVerificationPost(post) {
    if (!post || post.kind !== "verification") return null;
    const raw = String(post.body || "").trim();
    const m = raw.match(/^(pass|fail)\s+([0-9a-f]{7,64})(?:\s*[·•:\-]\s*([\s\S]*))?$/i);
    if (m) {
      return {
        result: m[1].toLowerCase(),
        sha: m[2].toLowerCase(),
        shaShort: m[2].slice(0, 12),
        evidence: (m[3] || "").trim(),
        seq: post.seq,
        sender: post.sender,
        created_at: post.created_at,
      };
    }
    return {
      result: /^pass\b/i.test(raw) ? "pass" : /^fail\b/i.test(raw) ? "fail" : "info",
      sha: "",
      shaShort: "",
      evidence: raw,
      seq: post.seq,
      sender: post.sender,
      created_at: post.created_at,
    };
  }

  overviewToneTokens(c, tone) {
    if (tone === "danger") return { fg: c.danger, bg: c.dangerSoft, border: c.dangerBorder };
    if (tone === "amber") return { fg: c.amber, bg: c.amberSoft, border: c.amberBorder };
    if (tone === "green") return { fg: c.green, bg: c.greenSoft, border: c.greenBorder };
    if (tone === "blue") return { fg: c.blue, bg: c.blueSoft, border: c.blueBorder };
    return { fg: c.muted, bg: c.cardRaised, border: c.border };
  }

  extractOverviewSignals(c, sw, members, posts, summary) {
    const dispatch = isDispatchSwarm(sw);
    const review = sw ? reviewBadgeMeta(c, sw) : null;
    const rs = sw?.review_status || "pending";
    const candidateSha = String(sw?.candidate_sha || "").trim().toLowerCase();
    const activeMembers = members.filter(m => m.lifecycle !== "killed");
    // Only real delivery workers count in delivery denominator and rework owners (never verifiers/coordinators/monitors).
    const deliverers = activeMembers.filter(m =>
      dispatch
        ? m.role !== "coordinator" && m.role !== "monitor"
        : m.role !== "coordinator" && m.role !== "monitor" && m.role !== "verifier"
    );
    const verifiers = dispatch ? [] : activeMembers.filter(m => m.role === "verifier");
    const blockedMembers = activeMembers.filter(m => m.state === "blocked");
    const workingMembers = activeMembers.filter(m => m.role !== "coordinator" && m.state === "working");

    const hasExplicitSubmitted = deliverers.some(m => Object.prototype.hasOwnProperty.call(m, "submitted"));
    const submittedNames = new Set();
    for (const m of deliverers) {
      if (m.submitted) submittedNames.add(m.name);
    }
    let latestHandoff = null;
    let latestVerification = null;
    for (let i = posts.length - 1; i >= 0; i--) {
      const p = posts[i];
      if (!latestHandoff && p.kind === "handoff") {
        latestHandoff = p;
      }
      if (!latestVerification && p.kind === "verification") {
        latestVerification = this.parseVerificationPost(p);
      }
      if (!hasExplicitSubmitted && p.kind === "handoff" && rs !== "rework" && rs !== "exhausted" && deliverers.some(w => w.name === p.sender)) {
        submittedNames.add(p.sender);
      }
    }

    const isAccepted = dispatch ? rs === "accepted" : (rs === "passed" || rs === "accepted");
    const isReviewing = !dispatch && rs === "review";
    const isAwaiting = rs === "awaiting_controller" || (summary.awaiting || 0) > 0;
    const isRework = rs === "rework";
    const isExhausted = rs === "exhausted";

    // Determine whether latestVerification belongs to the current candidate/round or is a previous round's record.
    const verMatchesCandidate = Boolean(
      latestVerification &&
      candidateSha &&
      latestVerification.sha &&
      (candidateSha.startsWith(latestVerification.sha) || latestVerification.sha.startsWith(candidateSha))
    );
    const verIsCurrentRound = Boolean(
      latestVerification &&
      !dispatch &&
      (
        (isAccepted && latestVerification.result === "pass" && (!candidateSha || !latestVerification.sha || verMatchesCandidate)) ||
        ((isRework || isExhausted) && latestVerification.result === "fail" && (!candidateSha || !latestVerification.sha || verMatchesCandidate))
      )
    );
    const isCurrentFailedVerify = verIsCurrentRound && latestVerification?.result === "fail";

    let deliveryState;
    if (isAccepted) {
      deliveryState = { label: dispatch ? "已复核通过" : "已验收通过", tone: "green" };
    } else if (isExhausted) {
      deliveryState = { label: dispatch ? "退回上限 · 已暂停" : "返工次数已用尽", tone: "danger" };
    } else if (isRework) {
      deliveryState = { label: dispatch ? "已退回 · 需重做" : "验证未通过 · 需返工", tone: isCurrentFailedVerify ? "danger" : "amber" };
    } else if (isAwaiting) {
      deliveryState = { label: "已交付 · 待主控复核", tone: "amber" };
    } else if (isReviewing) {
      deliveryState = { label: "已交付 · 独立验证中", tone: "blue" };
    } else if (submittedNames.size > 0) {
      deliveryState = {
        label: deliverers.length > 0 ? `已交付 ${submittedNames.size}/${deliverers.length} · 待验收` : "已交付 · 待验收",
        tone: "blue",
      };
    } else {
      deliveryState = { label: dispatch ? "检查中 · 待交付" : "进行中 · 待交付", tone: "muted" };
    }

    // Build real priority focus items without inventing facts
    const items = [];
    let focusTone = null;
    let focusTitle = "";

    if (isExhausted) {
      focusTone = "danger";
      focusTitle = dispatch ? "已达退回上限" : "已达返工上限";
      items.push({
        label: "当前阻塞",
        tone: "danger",
        text: review?.detail || "已达到上限，请由主控决定后续处理。",
      });
    } else if (blockedMembers.length > 0) {
      focusTone = "amber";
      focusTitle = `${blockedMembers.length} 名成员待处理`;
      const first = blockedMembers[0];
      items.push({
        label: "阻塞项",
        tone: "amber",
        text: `@${first.name} · ${blockedBannerReason(first)}`,
      });
    }

    if (sw?.reason) {
      if (!focusTone) {
        focusTone = "amber";
        focusTitle = "待处理事项";
      }
      items.push({
        label: "待确认",
        tone: "amber",
        text: this.plainReadableExcerpt(sw.reason, 120).text,
      });
    }

    if (isRework) {
      if (!focusTone) {
        focusTone = isCurrentFailedVerify ? "danger" : "amber";
        focusTitle = dispatch ? "已退回，等待继续检查" : "验证未通过，需返工";
      }
      // Put one-line failure reason first during rework so the user sees the cause immediately.
      if (latestVerification && verIsCurrentRound) {
        const failExcerpt = this.plainReadableExcerpt(latestVerification.evidence, 84);
        items.push({
          label: "验证失败",
          tone: "danger",
          text: `#${latestVerification.seq} @${latestVerification.sender}${failExcerpt.text ? ` · ${failExcerpt.text}` : ""}`,
          post: latestVerification,
          truncated: failExcerpt.truncated,
        });
      }
      const nextOwners = deliverers.filter(w => !submittedNames.has(w.name)).map(w => `@${w.name}`);
      items.push({
        label: "下一步",
        tone: "amber",
        text: nextOwners.length
          ? `负责人 ${nextOwners.join("、")} 修正后重新交付。`
          : (review?.detail || "等待执行成员修正后重新交付。"),
      });
    } else if (isAwaiting) {
      if (!focusTone) {
        focusTone = "amber";
        focusTitle = dispatch ? "已交付，等待主控确认" : "已交付，待主控复核";
      }
      // Only show fallback guidance if there is no handoff post; otherwise let the handoff conclusion follow the title directly.
      if (!latestHandoff) {
        items.push({
          label: "下一步",
          tone: "amber",
          text: review?.detail || "执行成员已提交结果，等待主控确认。",
        });
      }
    } else if (isReviewing) {
      if (!focusTone) {
        focusTone = "blue";
        focusTitle = "新候选已提交，正在独立验证";
      }
      const vNames = verifiers.map(v => `@${v.name}`);
      items.push({
        label: "验证进度",
        tone: "blue",
        text: `${candidateSha ? `候选 ${candidateSha.slice(0, 12)}` : "候选已就绪"}${vNames.length ? ` · 负责验证 ${vNames.join("、")}` : ""}`,
      });
    } else if (isAccepted) {
      if (!focusTone) {
        focusTone = "green";
        focusTitle = dispatch ? "主控复核已通过" : "验收已通过";
      }
      if (review?.detail) {
        items.push({ label: "验收结论", tone: "green", text: review.detail });
      }
    }

    if (latestVerification && !(isRework && verIsCurrentRound)) {
      const vPassed = latestVerification.result === "pass";
      const vFailed = latestVerification.result === "fail";
      const excerpt = this.plainReadableExcerpt(latestVerification.evidence, 88);
      if (verIsCurrentRound) {
        if (!focusTone) {
          focusTone = vFailed ? "danger" : vPassed ? "green" : "blue";
          focusTitle = vFailed ? "验证未通过，需返工" : vPassed ? "独立验证已通过" : "验证记录";
        }
        items.push({
          label: vPassed ? "验证通过" : vFailed ? "验证失败" : "验证依据",
          tone: vPassed ? "green" : vFailed ? "danger" : "blue",
          text: `#${latestVerification.seq} @${latestVerification.sender}${latestVerification.shaShort ? ` (${latestVerification.shaShort})` : ""}${excerpt.text ? ` · ${excerpt.text}` : ""}`,
          post: latestVerification,
          truncated: excerpt.truncated,
        });
      } else {
        // Historical verification from a prior round must never override current pending/review status.
        items.push({
          label: vFailed ? "上轮验证未通过" : vPassed ? "上轮验证通过" : "上轮验证",
          tone: "muted",
          text: `#${latestVerification.seq} @${latestVerification.sender}${excerpt.text ? ` · ${excerpt.text}` : ""}`,
          post: latestVerification,
          truncated: excerpt.truncated,
        });
      }
    }

    let returnedHandoffPost = null;
    if (latestHandoff) {
      const senderSubmitted = submittedNames.has(latestHandoff.sender);
      const isReturnedHandoff = (isRework || isExhausted) && !senderSubmitted;
      const isPriorRoundHandoff = Boolean(latestVerification && latestHandoff.seq < latestVerification.seq && !isAccepted && !senderSubmitted);
      if (isReturnedHandoff || isPriorRoundHandoff) {
        // Do not stack a third long excerpt for a returned handoff; keep a compact jump link instead.
        returnedHandoffPost = latestHandoff;
      } else {
        const handoffExcerpt = this.plainReadableExcerpt(latestHandoff.body, 88);
        const handoffLabel = isAccepted ? "交付摘要" : isAwaiting ? "交付结论" : "已交付（待验）";
        const handoffTone = isAccepted ? "green" : isAwaiting ? "amber" : "blue";
        if (!focusTone) {
          focusTone = handoffTone;
          focusTitle = "最新交付摘要（待验收）";
        }
        items.push({
          label: handoffLabel,
          tone: handoffTone,
          text: `#${latestHandoff.seq} @${latestHandoff.sender}${handoffExcerpt.text ? ` · ${handoffExcerpt.text}` : ""}`,
          post: latestHandoff,
          truncated: handoffExcerpt.truncated,
        });
      }
    }

    return {
      dispatch,
      review,
      deliverers,
      blockedMembers,
      workingMembers,
      submittedNames,
      latestHandoff,
      returnedHandoffPost,
      latestVerification,
      verIsCurrentRound,
      deliveryState,
      focus: items.length ? { tone: focusTone || "blue", title: focusTitle, items } : null,
    };
  }

  jumpToBoardPost(sender, seq, cx) {
    // Explicit jump clears conflicting filters/search so target post is always visible and scrolled into view.
    this.searchQuery = "";
    this.searchInput.set_value("");
    this.kindFilter = "all";
    if (seq) {
      this.memberFilter = "";
      if (this.replaySeq !== null && seq > this.replaySeq) {
        this.stopPlayback();
        this.replaySeq = null;
      }
    } else {
      this.memberFilter = sender || "";
    }
    this.tab = "board";
    this.drawer = null;
    const visible = this.filteredPosts();
    const idx = seq ? visible.findIndex(p => p.seq === seq) : visible.length - 1;
    if (idx >= 0) {
      this.selectedPostSeq = visible[idx].seq;
      this.follow = idx === visible.length - 1;
      this.boardScroll.scroll_to_item(idx);
    }
    this.handle.focus();
    cx?.notify();
  }

  renderOverviewPane(c, ty, members) {
    const sw = this.detail?.swarm;
    const posts = this.detail?.posts ?? [];
    const { threads, tasks, summary } = this.resolvedThreadsAndTasks(members);
    const signals = this.extractOverviewSignals(c, sw, members, posts, summary);
    const { dispatch, review, deliverers, blockedMembers, workingMembers, submittedNames, deliveryState, focus } = signals;
    const { headline, subline } = splitGoalHeadline(displayText(sw?.title), displayText(sw?.goal));
    const awaitingCount = summary.awaiting || 0;
    const allTasksDone = summary.total > 0 && summary.done === summary.total && awaitingCount === 0;
    const memberMap = new Map(members.map(m => [m.name, m]));

    const teamList = members.filter(m => m.role === "coordinator" || m.lifecycle !== "killed");
    const handoffCount = this.detail?.docs?.handoffs?.length || 0;

    const metricCell = (id, label, value, tone = "muted") => {
      const tk = this.overviewToneTokens(c, tone);
      return v_flex()
        .id(id)
        .flex_1()
        .min_w(ty.narrow ? 120 : 140)
        .px(10)
        .py(8)
        .gap(3)
        .rounded(8)
        .border(1)
        .border_color(c.borderSubtle)
        .bg(c.surfaceMuted)
        .child(div().text_size(ty.badge).font_medium().text_color(c.muted).child(label))
        .child(div().text_size(ty.bodyCompact).font_semibold().line_height(ty.lhTight).whitespace_normal().text_color(tone === "muted" ? c.fg : tk.fg).child(value));
    };

    const deliveryTokens = this.overviewToneTokens(c, deliveryState.tone);
    const focusTokens = focus ? this.overviewToneTokens(c, focus.tone) : null;
    const postCandidates = [signals.latestVerification, signals.latestHandoff].filter(Boolean);
    const jumpPost = postCandidates.length
      ? postCandidates.reduce((best, cur) => (cur.seq > best.seq ? cur : best))
      : null;
    const firstBlocked = blockedMembers.find(m => m.terminal_address) || blockedMembers[0];

    return v_flex()
      .id("overview-scroll")
      .flex_1()
      .min_h(0)
      .px(ty.px)
      .py(ty.py)
      .gap(ty.gap)
      .bg(c.bg)
      .overflow_y_scrollbar()
      // Replay notice (keeps live overview clearly separated from historical replay)
      .when(this.replaySeq !== null, el =>
        el.child(
          h_flex()
            .id("overview-replay-notice")
            .px(12)
            .py(8)
            .gap(8)
            .rounded(8)
            .border(1)
            .border_color(c.blueBorder)
            .bg(c.blueSoft)
            .items_center()
            .flex_wrap()
            .child(div().flex_1().min_w(160).text_size(ty.meta).font_medium().text_color(c.blue).whitespace_normal().child(`当前处于消息回放 #${this.replaySeq}，下方总览仅展示实时状态`))
            .child(
              this.ghostBtn(c, ty, "overview-exit-replay", "返回实时", "退出历史回放", (_e, cx) => {
                this.stopPlayback();
                this.setReplaySeq(null, cx);
              }, true)
            )
        )
      )
      // 1. Priority Focus Card (Current Blockers / Review / Rework / Delivery & Verification Evidence)
      .when(Boolean(focus), el =>
        el.child(
          v_flex()
            .id("overview-focus-card")
            .p(ty.cardPad)
            .gap(10)
            .rounded(12)
            .border(1)
            .border_color(focusTokens.border)
            .bg(c.card)
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .justify_between()
                .flex_wrap()
                .child(
                  h_flex()
                    .gap(8)
                    .items_center()
                    .flex_wrap()
                    .child(
                      div()
                        .px(8)
                        .py(2)
                        .min_h(ty.badgeH)
                        .rounded(6)
                        .bg(focusTokens.bg)
                        .text_size(ty.badge)
                        .font_semibold()
                        .text_color(focusTokens.fg)
                        .whitespace_nowrap()
                        .flex()
                        .items_center()
                        .child("当前焦点")
                    )
                    .child(div().text_size(ty.cardTitle).font_semibold().line_height(ty.lhTight).whitespace_normal().text_color(c.fg).child(focus.title))
                )
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .flex_wrap()
                    .when(Boolean(firstBlocked?.terminal_address), x =>
                      x.child(
                        this.ghostBtn(c, ty, `overview-focus-peek-${firstBlocked.name}`, `查看 @${firstBlocked.name}`, "查看待处理成员终端", (_e, cx) => this.memberAction("peek", firstBlocked, cx), true)
                      )
                    )
                    .when(Boolean(jumpPost), x =>
                      x.child(
                        this.ghostBtn(c, ty, `overview-focus-post-${jumpPost.seq}`, `查看 #${jumpPost.seq}`, "跳转到看板查看对应消息", (_e, cx) => {
                          this.jumpToBoardPost(jumpPost.sender, jumpPost.seq, cx);
                        })
                      )
                    )
                    .when(Boolean(signals.returnedHandoffPost && signals.returnedHandoffPost.seq !== jumpPost?.seq), x =>
                      x.child(
                        this.ghostBtn(c, ty, `overview-focus-returned-${signals.returnedHandoffPost.seq}`, `上轮交付 #${signals.returnedHandoffPost.seq}`, "查看已退回的上轮交付原帖", (_e, cx) => {
                          this.jumpToBoardPost(signals.returnedHandoffPost.sender, signals.returnedHandoffPost.seq, cx);
                        })
                      )
                    )
                    .child(
                      this.ghostBtn(c, ty, "overview-focus-members", "成员", "切换到成员视图", (_e, cx) => this.switchTab("members", cx))
                    )
                )
            )
            .child(
              v_flex()
                .gap(6)
                .children(
                  focus.items.map((item, idx) => {
                    const itk = this.overviewToneTokens(c, item.tone);
                    const showItemJump = Boolean(item.post && (item.post.seq !== jumpPost?.seq || item.truncated));
                    return h_flex()
                      .id(`overview-focus-item-${idx}`)
                      .gap(8)
                      .items_start()
                      .flex_wrap()
                      .child(
                        div()
                          .px(7)
                          .py(2)
                          .min_h(ty.badgeH - 2)
                          .rounded(5)
                          .bg(itk.bg)
                          .text_size(ty.badge)
                          .font_semibold()
                          .text_color(itk.fg)
                          .whitespace_nowrap()
                          .flex_none()
                          .flex()
                          .items_center()
                          .child(item.label)
                      )
                      .child(
                        div()
                          .flex_1()
                          .min_w(160)
                          .whitespace_normal()
                          .text_size(ty.bodyCompact)
                          .line_height(ty.lhBody)
                          .text_color(c.body)
                          .child(item.text)
                      )
                      .when(showItemJump, x =>
                        x.child(
                          this.ghostBtn(c, ty, `overview-focus-item-post-${item.post.seq}`, `原帖 #${item.post.seq}`, "跳转到看板查看完整原帖", (_e, cx) => {
                            this.jumpToBoardPost(item.post.sender, item.post.seq, cx);
                          })
                        )
                      );
                  })
                )
            )
        )
      )
      // 2. GOAL & Metrics Summary Card
      .child(
        v_flex()
          .id("overview-goal-card")
          .p(ty.cardPad)
          .gap(10)
          .rounded(12)
          .border(1)
          .border_color(c.border)
          .bg(c.card)
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .justify_between()
              .flex_wrap()
              .child(div().text_size(ty.badge).font_semibold().text_color(c.muted).child("目标"))
              .child(
                div()
                  .id("overview-open-docs")
                  .px(10)
                  .py(4)
                  .min_h(ty.btnH)
                  .rounded(7)
                  .bg(c.cardRaised)
                  .border(1)
                  .border_color(c.border)
                  .text_size(ty.control)
                  .font_medium()
                  .text_color(c.fg)
                  .whitespace_nowrap()
                  .flex_none()
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .hover(s => s.bg(c.cardHover))
                  .on_click((_e, cx) => this.openDocsDrawer("CONTEXT.md", cx))
                  .child(`交接文档 · ${handoffCount}`)
              )
          )
          .when(Boolean(headline), el =>
            el.child(div().text_size(ty.title).font_semibold().line_height(ty.lhTight).whitespace_normal().text_color(c.fg).child(headline))
          )
          .when(Boolean(subline), el =>
            el.child(div().text_size(ty.body).line_height(ty.lhProse).whitespace_normal().text_color(c.body).child(subline))
          )
          // Compact aligned metrics strip (neutral borders so Focus Card remains the sole high-emphasis callout)
          .child(
            h_flex()
              .id("overview-metrics-grid")
              .pt(4)
              .gap(8)
              .flex_wrap()
              .items_stretch()
              .child(
                metricCell(
                  "overview-metric-tasks",
                  "任务进度",
                  `${summary.done} / ${summary.total}`,
                  allTasksDone ? "green" : "muted"
                )
              )
              .child(
                metricCell(
                  "overview-metric-delivery",
                  dispatch ? "交付进度" : "交付与验收",
                  dispatch
                    ? (submittedNames.size > 0 ? `${submittedNames.size} / ${deliverers.length} 已交付` : "待交付")
                    : deliveryState.label,
                  dispatch ? (deliveryState.tone === "green" ? "green" : "muted") : deliveryState.tone
                )
              )
              .child(
                metricCell(
                  "overview-metric-team",
                  dispatch ? "负责人" : "成员概况",
                  blockedMembers.length > 0
                    ? `${blockedMembers.length} 待处理 · ${workingMembers.length} 进行中`
                    : dispatch
                    ? `${deliverers[0] ? `@${deliverers[0].name}` : "未分配"} · ${workingMembers.length > 0 ? "进行中" : submittedNames.size > 0 ? "已交付" : "待命"}`
                    : `${workingMembers.length} 进行中 · ${submittedNames.size}/${deliverers.length} 已交付`,
                  blockedMembers.length > 0 ? "amber" : workingMembers.length > 0 ? "blue" : "muted"
                )
              )
          )
          .when(Boolean(this.field("budget")), el =>
            el.child(div().pt(2).border_t(1).border_color(c.borderSubtle).child(this.renderBudget(c, ty)))
          )
      )
      // 3. Tasks Done Accordion Card
      .child(
        v_flex()
          .rounded(12)
          .border(1)
          .border_color(c.border)
          .bg(c.card)
          .overflow_hidden()
          .child(
            h_flex()
              .id("overview-tasks-toggle")
              .px(ty.cardPad)
              .py(11)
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
                  .size(22)
                  .rounded(11)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .bg(allTasksDone ? c.greenSoft : awaitingCount > 0 ? c.amberSoft : c.cardRaised)
                  .child(
                    allTasksDone
                      ? svg("mods/swarm/check.svg").size(13).text_color(c.green)
                      : div().size(8).rounded(4).bg(awaitingCount > 0 ? c.amber : summary.total > 0 ? c.blue : c.muted)
                  )
              )
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .flex_wrap()
                  .flex_1()
                  .min_w(0)
                  .child(div().text_size(ty.cardTitle).font_semibold().text_color(c.fg).child(`${summary.done} / ${summary.total}`))
                  .child(div().text_size(ty.bodyCompact).text_color(c.muted).child("项任务已完成"))
                  .when(awaitingCount > 0, x =>
                    x.child(
                      div()
                        .id("overview-tasks-awaiting")
                        .px(8)
                        .py(2)
                        .min_h(ty.badgeH)
                        .rounded(6)
                        .bg(c.amberSoft)
                        .text_size(ty.badge)
                        .font_semibold()
                        .text_color(c.amber)
                        .whitespace_nowrap()
                        .flex()
                        .items_center()
                        .child(`${awaitingCount} 项待主控复核`)
                    )
                  )
              )
              .when(!ty.narrow && summary.total > 0, x =>
                x.child(
                  div()
                    .w(48)
                    .h(5)
                    .rounded(3)
                    .bg(c.trackBg)
                    .overflow_hidden()
                    .flex_none()
                    .child(
                      div()
                        .w(Math.max(summary.done > 0 ? 6 : 0, Math.round((summary.done / summary.total) * 48)))
                        .h(5)
                        .rounded(3)
                        .bg(awaitingCount > 0 ? c.amber : c.green)
                    )
                )
              )
              .child(
                svg(this.tasksExpanded ? "mods/swarm/chev-down.svg" : "mods/swarm/chev-right.svg")
                  .size(15)
                  .text_color(c.muted)
              )
          )
          .when(this.tasksExpanded && tasks.length > 0, el =>
            el.child(
              v_flex()
                .px(ty.cardPad)
                .pb(12)
                .pt(8)
                .gap(8)
                .border_t(1)
                .border_color(c.borderSubtle)
                .children(
                  tasks.map(tk => {
                    const done = tk.status === "done";
                    const meta = taskStatusMeta(c, tk.status);
                    return h_flex()
                      .id(`overview-task-${tk.id}`)
                      .gap(8)
                      .py(3)
                      .flex_wrap()
                      .items_center()
                      .child(
                        div()
                          .size(8)
                          .rounded(4)
                          .flex_none()
                          .bg(meta.dot)
                      )
                      .child(div().flex_1().min_w(140).whitespace_normal().text_size(ty.bodyCompact).line_height(ty.lhBody).text_color(done ? c.muted : c.fg).child(displayText(tk.title)))
                      .child(
                        div()
                          .px(7)
                          .py(2)
                          .min_h(ty.badgeH - 2)
                          .rounded(5)
                          .bg(meta.bg)
                          .text_size(ty.badge)
                          .font_semibold()
                          .text_color(meta.color)
                          .whitespace_nowrap()
                          .flex_none()
                          .flex()
                          .items_center()
                          .child(meta.label)
                      )
                      .when(Boolean(tk.member), x =>
                        x.child(
                          div()
                            .px(7)
                            .py(2)
                            .min_h(ty.badgeH - 2)
                            .rounded(5)
                            .bg(c.pillBg)
                            .text_size(ty.badge)
                            .font_medium()
                            .text_color(c.pillText)
                            .whitespace_nowrap()
                            .flex_none()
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
      // 4. Threads Section
      .when(threads.length > 0, el =>
        el
          .child(
            h_flex()
              .pt(4)
              .items_center()
              .justify_between()
              .child(div().text_size(ty.heading).font_semibold().text_color(c.fg).child(dispatch ? "派发任务" : "任务组"))
              .child(div().text_size(ty.meta).text_color(c.muted).child(`${threads.length} 组`))
          )
          .child(
            v_flex()
              .gap(8)
              .children(
                threads.map(th => {
                  const isDone = th.status === "done";
                  const isBlocked = th.status === "blocked";
                  const isAwaiting = th.status === "awaiting_controller";
                  const isActive = th.status === "active";
                  const dotColor = isDone ? c.green : isBlocked || isAwaiting ? c.amber : isActive ? c.blue : c.muted;
                  const statusLabel = isDone ? "已完成" : isBlocked ? "待处理" : isAwaiting ? "待确认" : isActive ? "进行中" : "待开始";
                  const ratio = th.total_count > 0 ? Math.min(1, th.done_count / th.total_count) : 0;
                  const fillW = Math.max(ratio > 0 ? 4 : 0, Math.round(ratio * 36));
                  const expanded = this.expandedThreads.has(th.id);
                  const thMembers = (th.members || []).map(mn => memberMap.get(mn)).filter(Boolean);

                  return v_flex()
                    .id(`overview-thread-${th.id}`)
                    .rounded(12)
                    .border(1)
                    .border_color(c.border)
                    .bg(c.card)
                    .overflow_hidden()
                    .child(
                      v_flex()
                        .px(ty.cardPad)
                        .py(11)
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
                            .flex_wrap()
                            .child(div().size(8).rounded(4).flex_none().bg(dotColor))
                            .child(div().flex_1().min_w(140).whitespace_normal().text_size(ty.cardTitle).font_semibold().line_height(ty.lhTight).text_color(c.fg).child(displayText(th.title)))
                            .child(
                              div()
                                .flex_none()
                                .whitespace_nowrap()
                                .text_size(ty.badge)
                                .font_medium()
                                .text_color(isDone ? c.green : isBlocked || isAwaiting ? c.amber : isActive ? c.blue : c.muted)
                                .child(statusLabel)
                            )
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .flex_none()
                                .child(
                                  div()
                                    .w(36)
                                    .h(4)
                                    .rounded(2)
                                    .bg(c.trackBg)
                                    .overflow_hidden()
                                    .child(div().w(fillW).h(4).rounded(2).bg(isBlocked || isAwaiting ? c.amber : c.green))
                                )
                                .child(div().whitespace_nowrap().text_size(ty.meta).font_medium().text_color(c.muted).child(`${th.done_count}/${th.total_count}`))
                                .child(
                                  svg(expanded ? "mods/swarm/chev-down.svg" : "mods/swarm/chev-right.svg")
                                    .size(14)
                                    .text_color(c.muted)
                                )
                            )
                        )
                        .when(Boolean(th.description), x =>
                          x.child(div().pl(ty.narrow ? 0 : 16).text_size(ty.bodyCompact).line_height(ty.lhBody).whitespace_normal().text_color(c.muted).child(displayText(th.description)))
                        )
                    )
                    .when(expanded, x =>
                      x.child(
                        v_flex()
                          .px(ty.cardPad)
                          .py(10)
                          .gap(8)
                          .border_t(1)
                          .border_color(c.borderSubtle)
                          .bg(c.surfaceMuted)
                          .children(
                            thMembers.map(m =>
                              h_flex()
                                .gap(8)
                                .flex_wrap()
                                .items_center()
                                .child(image(memberAvatarPath(m, false)).w(24).h(24).rounded(6).flex_none())
                                .child(div().text_size(ty.bodyCompact).font_semibold().text_color(c.fg).child(`@${m.name}`))
                                .child(div().text_size(ty.meta).text_color(c.muted).child(displayText(m.agent_label)))
                                .when(!dispatch && Boolean(m.branch), b =>
                                  b.child(
                                    div()
                                      .px(7)
                                      .py(2)
                                      .min_h(ty.badgeH - 2)
                                      .rounded(5)
                                      .bg(c.pillBg)
                                      .text_size(ty.badge)
                                      .text_color(c.pillText)
                                      .whitespace_nowrap()
                                      .flex()
                                      .items_center()
                                      .child(displayText(m.branch.split("/").pop()))
                                  )
                                )
                                .when(!ty.narrow, sp => sp.child(div().flex_1()))
                                .child(
                                  h_flex()
                                    .gap(6)
                                    .flex_none()
                                    .child(
                                      div()
                                        .id(`th-ho-${m.name}`)
                                        .px(10)
                                        .py(4)
                                        .min_h(ty.btnH)
                                        .rounded(7)
                                        .bg(c.card)
                                        .border(1)
                                        .border_color(c.border)
                                        .text_size(ty.control)
                                        .font_medium()
                                        .text_color(c.fg)
                                        .whitespace_nowrap()
                                        .flex()
                                        .items_center()
                                        .cursor_pointer()
                                        .hover(s => s.bg(c.cardHover))
                                        .on_click((_e, cx) => this.memberAction("handoff", m, cx))
                                        .child("交接")
                                    )
                                    .child(
                                      div()
                                        .id(`th-board-${m.name}`)
                                        .px(10)
                                        .py(4)
                                        .min_h(ty.btnH)
                                        .rounded(7)
                                        .bg(c.card)
                                        .border(1)
                                        .border_color(c.border)
                                        .text_size(ty.control)
                                        .font_medium()
                                        .text_color(c.fg)
                                        .whitespace_nowrap()
                                        .flex()
                                        .items_center()
                                        .cursor_pointer()
                                        .hover(s => s.bg(c.cardHover))
                                        .on_click((_e, cx) => {
                                          this.jumpToBoardPost(m.name, 0, cx);
                                        })
                                        .child("帖子 →")
                                    )
                                )
                            )
                          )
                      )
                    );
                })
              )
          )
      )
      // 5. The team Section (Compact aligned cards)
      .child(
        h_flex()
          .pt(4)
          .items_center()
          .justify_between()
          .child(div().text_size(ty.heading).font_semibold().text_color(c.fg).child(dispatch ? "派发成员" : "团队"))
          .child(div().text_size(ty.meta).text_color(c.muted).child(`${teamList.length} 人`))
      )
      .child(
        v_flex()
          .gap(8)
          .children(
            teamList.map(m => {
              const isCoord = m.role === "coordinator";
              const titleText = isCoord ? "协调者" : `@${m.name}`;
              const coordFallback = subline || headline || sw?.title || "";
              const subtitle = m.last_summary || (isCoord ? coordFallback : m.brief) || "";
              const avatarSz = ty.narrow ? 34 : 38;
              const isSubmitted = !isCoord && submittedNames.has(m.name);
              return h_flex()
                .id(`team-card-${m.name}`)
                .px(ty.cardPad)
                .py(11)
                .gap(ty.narrow ? 10 : 12)
                .rounded(12)
                .border(1)
                .border_color(m.state === "blocked" ? c.amberBorder : c.border)
                .bg(c.card)
                .items_start()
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
                .child(image(memberAvatarPath(m, false)).w(avatarSz).h(avatarSz).rounded(8).flex_none())
                .child(
                  v_flex()
                    .flex_1()
                    .min_w(0)
                    .gap(4)
                    .child(
                      h_flex()
                        .gap(6)
                        .flex_wrap()
                        .items_center()
                        .child(div().text_size(ty.cardTitle).font_semibold().text_color(c.fg).child(titleText))
                        .when(m.agent_key && m.agent_key !== "human", x =>
                          x.child(
                            h_flex()
                              .px(7)
                              .py(2)
                              .min_h(ty.badgeH - 2)
                              .gap(4)
                              .rounded(5)
                              .bg(c.cardRaised)
                              .whitespace_nowrap()
                              .items_center()
                              .when(Boolean(m.icon), y => y.child(agentIcon(m, 13, c.muted)))
                              .child(div().text_size(ty.badge).font_medium().text_color(c.body).child(displayText(m.agent_label)))
                          )
                        )
                        .when(isSubmitted, x =>
                          x.child(
                            div()
                              .px(7)
                              .py(2)
                              .min_h(ty.badgeH - 2)
                              .rounded(5)
                              .bg(deliveryTokens.bg)
                              .text_size(ty.badge)
                              .font_semibold()
                              .text_color(deliveryTokens.fg)
                              .whitespace_nowrap()
                              .flex()
                              .items_center()
                              .child(deliveryState.tone === "green" ? "已验收" : "已交付")
                          )
                        )
                        .when(!ty.narrow, x => x.child(div().flex_1()))
                        .when(!isCoord || m.state === "working" || m.state === "blocked", x =>
                          x.child(this.stateBadge(c, ty, m.state, false))
                        )
                    )
                    .when(Boolean(m.specialty || m.budget_paused), el => el.child(this.memberProfile(c, ty, m)))
                    .when(Boolean(subtitle), el =>
                      el.child(div().whitespace_normal().text_size(ty.bodyCompact).line_height(ty.lhBody).text_color(c.body).child(displayText(subtitle)))
                    )
                );
            })
          )
      );
  }

  // ---------------------------------------------------------------------------
  // Tab 2: Board (Scannable Native GPUI Message Feed + Semantic Highlights + Composer)
  // ---------------------------------------------------------------------------

  renderBoardTextView(id, md, c, searchQuery) {
    let tv = TextView.markdown(id, md)
      .raw_html(false)
      .selectable(true)
      .scrollable(false);
    const ranges = collectBoardHighlightRanges(md, c, searchQuery);
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      if (typeof tv.highlight_range === "function") {
        tv = tv.highlight_range(r.start, r.end, r.color);
      }
    }
    return tv;
  }

  renderBoardPostRow(c, ty, memberByName, p, index) {
    if (!this.expandedPosts) this.expandedPosts = new Set();
    if (!this.rawExpandedPosts) this.rawExpandedPosts = new Set();
    if (!this.searchCollapsedPosts) this.searchCollapsedPosts = new Map();
    if (!this.searchCollapsedRawPosts) this.searchCollapsedRawPosts = new Map();

    const postKey = `${this.selectedSwarmId}:${p.seq}`;
    const selected = p.seq === this.selectedPostSeq;
    const senderMeta = memberByName.get(p.sender);
    const recips = (p.recipients ?? []).length ? p.recipients.map(r => `@${r}`).join(" ") : "";
    const ts = formatBoardTimestamp(p.created_at);
    const avatarSrc = memberAvatarPath(
      senderMeta || { name: p.sender, role: p.sender === "coordinator" ? "coordinator" : "worker" },
      false
    );
    const avatarTip = senderMeta ? `@${senderMeta.name} (${senderMeta.agent_label})` : `@${p.sender}`;

    const sanitizedBody = displayText(p.body);
    const meta = classifyBoardPost(c, p, sanitizedBody);
    const ver = meta.verification;
    const primarySource = ver ? (ver.evidence || ver.raw) : sanitizedBody;
    const fullMd = enhanceBoardMarkdown(primarySource);
    const summary = summarizeLongBoardPost(fullMd);

    const q = String(this.searchQuery || "").trim().toLowerCase();
    const searchMatchesHidden = Boolean(
      q &&
      summary.isLong &&
      (hasBoardSearchMatch(fullMd, q) || primarySource.toLowerCase().includes(q)) &&
      !hasBoardSearchMatch(summary.preview, q)
    );
    const searchMatchesVerPrefix = Boolean(
      q &&
      ver &&
      ver.evidence &&
      ver.raw.toLowerCase().includes(q) &&
      !ver.evidence.toLowerCase().includes(q)
    );

    const searchCollapsed = Boolean(q && this.searchCollapsedPosts.get(postKey) === q);
    const searchCollapsedRaw = Boolean(q && this.searchCollapsedRawPosts.get(postKey) === q);
    const isExpanded = this.expandedPosts.has(postKey) || (searchMatchesHidden && !searchCollapsed);
    const isCollapsed = summary.isLong && !isExpanded;
    const displayMd = isCollapsed ? summary.preview : fullMd;
    const showRawVer = Boolean(
      ver &&
      ver.evidence &&
      (this.rawExpandedPosts.has(postKey) || (searchMatchesVerPrefix && !searchCollapsedRaw))
    );

    const headerRow = h_flex()
      .gap(6)
      .flex_wrap()
      .items_center()
      .when(ty.narrow, el =>
        el.child(
          div()
            .flex_none()
            .tooltip(avatarTip)
            .child(image(avatarSrc).w(24).h(24).rounded(6).flex_none())
        )
      )
      .child(
        div()
          .text_size(ty.bodyCompact)
          .font_semibold()
          .text_color(c.fg)
          .child(`@${p.sender}`)
      )
      .when(Boolean(meta.label), el =>
        el.child(
          div()
            .px(7)
            .py(1)
            .min_h(ty.badgeH - 2)
            .rounded(5)
            .flex_none()
            .whitespace_nowrap()
            .flex()
            .items_center()
            .bg(meta.bg)
            .text_size(ty.badge)
            .font_medium()
            .text_color(meta.color)
            .child(meta.label)
        )
      )
      .when(Boolean(recips), el =>
        el
          .child(div().text_size(ty.meta).text_color(c.dim).child("→"))
          .child(div().min_w(0).whitespace_normal().text_size(ty.meta).text_color(c.blue).child(recips))
      )
      .when(!ty.narrow, el => el.child(div().flex_1()))
      .child(
        div()
          .flex_none()
          .whitespace_nowrap()
          .text_size(ty.meta)
          .text_color(c.dim)
          .child(ts ? `#${p.seq} · ${ts}` : `#${p.seq}`)
      );

    const verificationBar = ver
      ? h_flex()
          .gap(8)
          .flex_wrap()
          .items_center()
          .child(
            div()
              .px(7)
              .py(1)
              .min_h(ty.badgeH - 2)
              .rounded(5)
              .bg(c.cardRaised)
              .text_size(ty.badge)
              .text_color(c.muted)
              .whitespace_nowrap()
              .tooltip(`候选版本 ${ver.sha}`)
              .child(`候选 ${ver.shortSha}`)
          )
          .when(Boolean(ver.evidence), el =>
            el.child(
              div()
                .id(`toggle-post-raw-${p.seq}`)
                .px(6)
                .py(1)
                .rounded(5)
                .text_size(ty.meta)
                .font_medium()
                .text_color(c.blue)
                .cursor_pointer()
                .hover(s => s.bg(c.blueSoft))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  if (showRawVer) {
                    this.rawExpandedPosts.delete(postKey);
                    if (searchMatchesVerPrefix && q) this.searchCollapsedRawPosts.set(postKey, q);
                  } else if (searchMatchesVerPrefix && q) {
                    this.searchCollapsedRawPosts.delete(postKey);
                  } else {
                    this.rawExpandedPosts.add(postKey);
                  }
                  cx.notify();
                })
                .child(showRawVer ? "收起原文" : "查看原文")
            )
          )
      : null;

    const rawVerificationBlock = showRawVer
      ? div()
          .id(`post-raw-${p.seq}`)
          .w_full()
          .min_w(0)
          .px(10)
          .py(8)
          .rounded(7)
          .bg(c.cardRaised)
          .border(1)
          .border_color(c.borderSubtle)
          .whitespace_normal()
          .text_size(ty.meta)
          .line_height(ty.lhBody)
          .text_color(c.body)
          .child(this.renderBoardTextView(`md-raw-${this.selectedSwarmId}-${p.seq}-${index}`, ver.raw, c, this.searchQuery))
      : null;

    const bodyBlock = div()
      .w_full()
      .min_w(0)
      .whitespace_normal()
      .text_size(ty.body)
      .line_height(ty.lhProse)
      .text_color(c.body)
      .child(
        this.renderBoardTextView(
          `md-${this.selectedSwarmId}-${p.seq}-${index}-${isCollapsed ? "fold" : "full"}`,
          displayMd,
          c,
          this.searchQuery
        )
      );

    const expandLabel = isCollapsed
      ? summary.hiddenSections.length
        ? `展开全文（共 ${summary.totalLines} 行 · 含 ${summary.hiddenSections.join("、")}）`
        : `展开全文（共 ${summary.totalLines} 行）`
      : "收起正文";

    const expandFooter = summary.isLong
      ? h_flex()
          .pt(2)
          .items_center()
          .child(
            div()
              .id(`toggle-post-expand-${p.seq}`)
              .px(9)
              .py(3)
              .min_h(ty.badgeH + 2)
              .rounded(6)
              .bg(c.cardRaised)
              .border(1)
              .border_color(c.borderSubtle)
              .text_size(ty.control)
              .font_medium()
              .text_color(c.blue)
              .cursor_pointer()
              .hover(s => s.bg(c.blueSoft).border_color(c.blue))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                if (isExpanded) {
                  this.expandedPosts.delete(postKey);
                  if (searchMatchesHidden && q) this.searchCollapsedPosts.set(postKey, q);
                } else if (searchMatchesHidden && q) {
                  this.searchCollapsedPosts.delete(postKey);
                } else {
                  this.expandedPosts.add(postKey);
                }
                cx.notify();
              })
              .child(expandLabel)
          )
      : null;

    const contentCol = v_flex()
      .flex_1()
      .min_w(0)
      .gap(6)
      .child(headerRow)
      .when(Boolean(verificationBar), el => el.child(verificationBar))
      .child(bodyBlock)
      .when(Boolean(rawVerificationBlock), el => el.child(rawVerificationBlock))
      .when(Boolean(expandFooter), el => el.child(expandFooter));

    const rowBg = selected ? c.card : c.bg;
    const baseRow = h_flex()
      .id(`post-${p.seq}`)
      .pr(ty.px)
      .pl(meta.stripe ? Math.max(8, ty.px - 6) : ty.px)
      .py(ty.narrow ? 12 : 14)
      .gap(ty.narrow ? 8 : 11)
      .flex_none()
      .items_start()
      .bg(rowBg)
      .border_b(1)
      .border_color(c.borderSubtle)
      .hover(s => s.bg(selected ? c.card : c.cardHover))
      .cursor_pointer()
      .on_click((_e, cx) => {
        this.selectedPostSeq = p.seq;
        cx.notify();
      })
      .when(Boolean(meta.stripe), el =>
        el.child(div().w(3).self_stretch().rounded(2).bg(meta.stripe).flex_none())
      );

    if (ty.narrow) {
      return baseRow.child(contentCol);
    }

    return baseRow
      .child(
        div()
          .pt(2)
          .flex_none()
          .tooltip(avatarTip)
          .child(image(avatarSrc).w(30).h(30).rounded(7).flex_none())
      )
      .child(contentCol);
  }

  renderBoardPane(c, ty, members, posts) {
    const searchScopeKey = `${this.selectedSwarmId || ""}::${String(this.searchQuery || "").trim().toLowerCase()}`;
    if (this.lastBoardSearchScope !== searchScopeKey) {
      this.lastBoardSearchScope = searchScopeKey;
      if (this.searchCollapsedPosts) this.searchCollapsedPosts.clear();
      if (this.searchCollapsedRawPosts) this.searchCollapsedRawPosts.clear();
    }
    const memberByName = new Map(members.map(m => [m.name, m]));
    const activeHandles = ["all", ...members.filter(m => m.lifecycle !== "killed").map(m => m.name)];
    const hasFilters = Boolean(this.memberFilter || this.kindFilter !== "all");
    const isReplaying = this.replaySeq !== null;
    const totalPosts = (this.detail?.posts ?? []).length;
    const showFeedMeta = Boolean(this.searchQuery || hasFilters || isReplaying);

    return v_flex()
      .flex_1()
      .min_w(0)
      .min_h(0)
      .bg(c.bg)
      // Search + Filter Bar
      .child(
        h_flex()
          .px(ty.px)
          .pt(12)
          .pb(10)
          .gap(8)
          .flex_none()
          .items_center()
          .child(
            h_flex()
              .flex_1()
              .min_h(ty.inputH)
              .px(12)
              .gap(8)
              .rounded(8)
              .border(1)
              .border_color(c.border)
              .bg(c.inputBg)
              .items_center()
              .child(svg("mods/swarm/search.svg").size(15).flex_none().text_color(c.muted))
              .child(
                Input.new(this.searchInput)
                  .flex_1()
                  .h(ty.inputH - 4)
                  .items_center()
                  .bg(c.inputBg)
                  .text_size(ty.control)
                  .text_color(c.fg)
              )
              .when(Boolean(this.searchQuery), el =>
                el.child(
                  div()
                    .id("clear-search")
                    .px(4)
                    .text_size(ty.control)
                    .text_color(c.muted)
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
              .size(ty.inputH)
              .rounded(8)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .cursor_pointer()
              .bg(this.showFilterBar || hasFilters ? c.cardRaised : c.card)
              .border(1)
              .border_color(hasFilters ? c.blue : c.border)
              .hover(s => s.bg(c.cardHover))
              .tooltip("按成员或消息类型筛选")
              .on_click((_e, cx) => {
                this.showFilterBar = !this.showFilterBar;
                cx.notify();
              })
              .child(svg("mods/swarm/filter.svg").size(16).text_color(hasFilters ? c.blue : c.body))
          )
      )
      // Collapsible Filter Chip Strip
      .when(this.showFilterBar || hasFilters, el =>
        el.child(
          h_flex()
            .id("board-filter-scroll")
            .h(ty.btnH + 16)
            .px(ty.px)
            .pb(8)
            .gap(6)
            .flex_none()
            .items_center()
            .overflow_x_scrollbar()
            .border_b(1)
            .border_color(c.borderSubtle)
            .child(
              div()
                .id("flt-all")
                .px(10)
                .py(4)
                .min_h(ty.btnH)
                .rounded(7)
                .flex_none()
                .whitespace_nowrap()
                .flex()
                .items_center()
                .cursor_pointer()
                .bg(!this.memberFilter && this.kindFilter === "all" ? c.cardRaised : c.card)
                .border(1)
                .border_color(!this.memberFilter && this.kindFilter === "all" ? c.border : c.borderSubtle)
                .text_size(ty.control)
                .font_medium()
                .text_color(!this.memberFilter && this.kindFilter === "all" ? c.fg : c.body)
                .on_click((_e, cx) => {
                  this.memberFilter = "";
                  this.kindFilter = "all";
                  cx.notify();
                })
                .child("全部")
            )
            .child(
              div()
                .id("flt-brief")
                .px(10)
                .py(4)
                .min_h(ty.btnH)
                .rounded(7)
                .flex_none()
                .whitespace_nowrap()
                .flex()
                .items_center()
                .cursor_pointer()
                .bg(this.kindFilter === "brief" ? c.blueSoft : c.card)
                .border(1)
                .border_color(this.kindFilter === "brief" ? c.blue : c.borderSubtle)
                .text_size(ty.control)
                .font_medium()
                .text_color(this.kindFilter === "brief" ? c.blue : c.body)
                .on_click((_e, cx) => {
                  this.kindFilter = this.kindFilter === "brief" ? "all" : "brief";
                  cx.notify();
                })
                .child("简报")
            )
            .child(
              div()
                .id("flt-done")
                .px(10)
                .py(4)
                .min_h(ty.btnH)
                .rounded(7)
                .flex_none()
                .whitespace_nowrap()
                .flex()
                .items_center()
                .cursor_pointer()
                .bg(this.kindFilter === "done" ? c.greenSoft : c.card)
                .border(1)
                .border_color(this.kindFilter === "done" ? c.green : c.borderSubtle)
                .text_size(ty.control)
                .font_medium()
                .text_color(this.kindFilter === "done" ? c.green : c.body)
                .on_click((_e, cx) => {
                  this.kindFilter = this.kindFilter === "done" ? "all" : "done";
                  cx.notify();
                })
                .child(isDispatchSwarm(this.detail?.swarm) ? "交付 / 完成" : "交付 / 验收")
            )
            .children(
              members.map(m => {
                const on = this.memberFilter === m.name;
                return div()
                  .id(`flt-${m.name}`)
                  .px(10)
                  .py(4)
                  .min_h(ty.btnH)
                  .rounded(7)
                  .flex_none()
                  .whitespace_nowrap()
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .bg(on ? c.cardRaised : c.card)
                  .border(1)
                  .border_color(on ? c.blue : c.borderSubtle)
                  .text_size(ty.control)
                  .font_medium()
                  .text_color(on ? c.fg : c.body)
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
                .px(10)
                .py(4)
                .min_h(ty.btnH)
                .rounded(7)
                .flex_none()
                .whitespace_nowrap()
                .flex()
                .items_center()
                .cursor_pointer()
                .bg(this.follow ? c.blueSoft : c.card)
                .border(1)
                .border_color(this.follow ? c.blue : c.borderSubtle)
                .text_size(ty.control)
                .font_medium()
                .text_color(this.follow ? c.blue : c.muted)
                .on_click((_e, cx) => { this.follow = !this.follow; cx.notify(); })
                .child(this.follow ? "跟随 ●" : "跟随 ○")
            )
        )
      )
      // Slim active context strip (only shown when filtering, searching, or replaying)
      .when(showFeedMeta, el =>
        el.child(
          h_flex()
            .id("board-feed-meta")
            .px(ty.px)
            .py(6)
            .gap(8)
            .flex_wrap()
            .flex_none()
            .items_center()
            .bg(c.card)
            .border_b(1)
            .border_color(c.borderSubtle)
            .child(
              div()
                .text_size(ty.meta)
                .text_color(c.muted)
                .child(`显示 ${posts.length} / ${totalPosts} 条`)
            )
            .when(isReplaying, el2 =>
              el2.child(
                div()
                  .px(7)
                  .py(1)
                  .rounded(5)
                  .bg(c.amberSoft)
                  .text_size(ty.badge)
                  .font_medium()
                  .text_color(c.amber)
                  .child(`回放至 #${this.replaySeq}`)
              )
            )
            .when(Boolean(this.searchQuery), el2 =>
              el2.child(
                div()
                  .text_size(ty.meta)
                  .text_color(c.body)
                  .child(`搜索“${displayText(this.searchQuery)}”`)
              )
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
          .children(posts.map((p, index) => this.renderBoardPostRow(c, ty, memberByName, p, index)))
          .when(posts.length === 0, el =>
            el.child(
              div()
                .p(24)
                .text_center()
                .whitespace_normal()
                .text_size(ty.bodyCompact)
                .line_height(ty.lhBody)
                .text_color(c.muted)
                .child(
                  this.searchQuery || hasFilters
                    ? "没有匹配的帖子。"
                    : "暂无帖子，可在下方公开发帖并 @coordinator。"
                )
            )
          )
      )
      // Docked @mention Composer
      .child(
        v_flex()
          .px(ty.px)
          .py(10)
          .gap(8)
          .flex_none()
          .bg(c.card)
          .border_t(1)
          .border_color(c.borderSubtle)
          .child(
            h_flex()
              .id("mention-quick-bar")
              .h(ty.badgeH + 16)
              .pb(6)
              .gap(6)
              .flex_none()
              .items_center()
              .overflow_x_scrollbar()
              .children(
                activeHandles.slice(0, 8).map(h =>
                  div()
                    .id(`quick-at-${h}`)
                    .px(9)
                    .py(3)
                    .min_h(ty.badgeH + 2)
                    .rounded(6)
                    .bg(c.pillBg)
                    .text_size(ty.meta)
                    .font_medium()
                    .text_color(c.pillText)
                    .flex_none()
                    .whitespace_nowrap()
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
                  .h(ty.inputH)
                  .px(12)
                  .items_center()
                  .rounded(8)
                  .border(1)
                  .border_color(c.border)
                  .bg(c.inputBg)
                  .text_size(ty.control)
                  .text_color(c.fg)
              )
              .child(
                div()
                  .id("btn-post-board")
                  .w(ty.inputH + 4)
                  .h(ty.inputH)
                  .rounded(8)
                  .bg(c.solid)
                  .text_color(c.solidFg)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .tooltip("公开发帖并提醒提及的成员")
                  .on_click((_e, cx) => this.submitBoardPost(cx))
                  .child(svg("mods/swarm/send.svg").size(16))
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

  renderReap(c, ty, plan) {
    const sw = this.detail.swarm;
    const dispatch = isDispatchSwarm(sw);
    const policy = sw.recycle;
    const box = v_flex()
      .flex_none()
      .gap(8)
      .p(ty.cardPad)
      .rounded(10)
      .border(1)
      .border_color(c.borderSubtle)
      .bg(c.card)
      .text_size(ty.bodyCompact)
      .line_height(ty.lhBody)
      .text_color(c.muted);
    if (policy?.enabled && Number.isFinite(policy.completed_minutes) && Number.isFinite(policy.paused_minutes)) {
      box.child(div().whitespace_normal().text_color(c.body).child(`自动回收 · ${dispatch ? "派发" : "群"}完成 ${policy.completed_minutes} 分钟后，暂停 ${policy.paused_minutes} 分钟后`));
    } else if (policy?.enabled === false) box.child(div().whitespace_normal().child("自动回收已关闭"));
    box.child(div().whitespace_normal().child(dispatch
      ? "仅关闭本次派发空闲成员，保留历史记录。未结束的派发可在恢复后用 revive 重建成员。"
      : "仅关闭本群空闲成员，保留历史和工作树。未结束的群可在恢复后用 revive 重建成员。"));
    const pending = this.reap;
    if (!pending) return box.child(h_flex().child(this.ghostBtn(c, ty, "reap-all", "清理空闲终端", "预览本群可回收成员",
      (_e, cx) => this.runReap(plan, cx))));
    const data = pending.result || pending.preview;
    if (!data) return box.child(div().text_color(c.fg).child(pending.applying ? "正在回收…" : "正在预览…"));
    const names = pending.result ? data.reclaimed : data.eligible;
    box.child(div().whitespace_normal().font_semibold().text_color(c.fg).child((pending.result ? "已回收" : "本群待回收") + " · "
      + (names.map(n => "@" + displayText(n)).join("、") || "无")));
    for (const skip of data.skipped) box.child(div().whitespace_normal().text_size(ty.meta).child(`跳过 @${displayText(skip.name)} · ${displayText(skip.reason)}`));
    const buttons = h_flex().gap(8).flex_wrap().child(this.ghostBtn(c, ty, "reap-cancel", pending.result ? "关闭" : "取消", "Esc",
      (_e, cx) => { if (this.reap === pending) { this.reap = null; cx.notify(); } }));
    if (pending.preview && names.length) {
      if (!this.reapMatches(pending)) box.child(div().whitespace_normal().text_color(c.amber).child("状态已变化，请取消后重新预览。"));
      else if (!this.busy) buttons.child(this.ghostBtn(c, ty, "reap-confirm", "确认回收", "仅回收预览中的成员",
        (_e, cx) => this.runReap(pending, cx), true));
    }
    return box.child(buttons);
  }

  renderMemberCard(c, ty, m, plan) {
    const sw = this.detail?.swarm;
    const dispatch = isDispatchSwarm(sw);
    const hovered = this.hoveredMember === m.name;
    const isKilled = m.lifecycle === "killed";
    const isCoord = m.role === "coordinator";
    const isAccepted = dispatch ? sw?.review_status === "accepted" : ["passed", "accepted"].includes(sw?.review_status);
    const hasSubmitted = !isCoord && Boolean(m.submitted);
    const indent = ty.narrow ? 0 : 44;
    const lastPostTime = formatBoardTimestamp(m.last_post_at);

    const actionChip = (id, label, tip, fn, danger = false) =>
      div()
        .id(id)
        .px(10)
        .py(4)
        .min_h(ty.btnH)
        .rounded(7)
        .bg(c.cardRaised)
        .border(1)
        .border_color(danger ? c.dangerBorder : c.border)
        .text_size(ty.control)
        .font_medium()
        .text_color(danger ? c.danger : c.fg)
        .whitespace_nowrap()
        .flex_none()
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
      .px(ty.cardPad)
      .py(12)
      .gap(8)
      .rounded(12)
      .flex_none()
      .border(1)
      .border_color(m.state === "blocked" ? c.amberBorder : isKilled ? c.borderSubtle : c.border)
      .bg(isKilled ? c.bg : c.card)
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
      // Row 1: Pixel Bee Avatar + @name + Role + Delivery + Unread + State
      .child(
        h_flex()
          .gap(10)
          .items_start()
          .child(image(memberAvatarPath(m, isKilled)).w(34).h(34).rounded(8).flex_none())
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(4)
              .child(
                h_flex()
                  .gap(6)
                  .flex_wrap()
                  .items_center()
                  .child(div().font_semibold().text_size(ty.cardTitle).text_color(c.fg).child(`@${m.name}`))
                  .child(
                    div()
                      .px(7)
                      .py(2)
                      .min_h(ty.badgeH - 2)
                      .rounded(5)
                      .bg(c.cardRaised)
                      .text_size(ty.badge)
                      .font_medium()
                      .text_color(c.body)
                      .whitespace_nowrap()
                      .flex()
                      .items_center()
                      .child(ROLE_LABELS[m.role] || m.role)
                  )
                  .when(hasSubmitted, el =>
                    el.child(
                      div()
                        .px(7)
                        .py(2)
                        .min_h(ty.badgeH - 2)
                        .rounded(5)
                        .bg(isAccepted ? c.greenSoft : c.blueSoft)
                        .text_size(ty.badge)
                        .font_semibold()
                        .text_color(isAccepted ? c.green : c.blue)
                        .whitespace_nowrap()
                        .flex()
                        .items_center()
                        .child(isAccepted ? "已验收" : "已交付")
                    )
                  )
                  .when(!ty.narrow, el => el.child(div().flex_1()))
                  .when(m.unread_mentions > 0, el =>
                    el.child(
                      div()
                        .px(7)
                        .py(2)
                        .min_h(ty.badgeH - 2)
                        .rounded(6)
                        .bg(c.blueSoft)
                        .text_size(ty.badge)
                        .font_semibold()
                        .text_color(c.blue)
                        .whitespace_nowrap()
                        .flex()
                        .items_center()
                        .child(`未读 ${m.unread_mentions}`)
                    )
                  )
                  .child(this.stateBadge(c, ty, m.state, false))
              )
              .child(
                h_flex()
                  .gap(6)
                  .flex_wrap()
                  .items_center()
                  .text_size(ty.meta)
                  .text_color(c.muted)
                  .when(Boolean(m.icon), el => el.child(agentIcon(m, 14, c.muted)))
                  .child(div().whitespace_normal().child(displayText(`${m.agent_label}${m.model ? ` · ${m.model}` : ""}`)))
                  .when(m.argv?.some(flag => flag.startsWith("--dangerously-")), el =>
                    el.child(
                      div()
                        .px(6)
                        .h(ty.badgeH - 4)
                        .rounded(4)
                        .bg(c.amberSoft)
                        .font_semibold()
                        .text_size(ty.badge)
                        .text_color(c.amber)
                        .whitespace_nowrap()
                        .flex()
                        .items_center()
                        .child("完全访问")
                    )
                  )
                  .when(!dispatch && m.workspace_mode === "worktree" && Boolean(m.branch), el =>
                    el.child(
                      div()
                        .px(7)
                        .py(2)
                        .min_h(ty.badgeH - 2)
                        .rounded(5)
                        .bg(c.pillBg)
                        .text_size(ty.badge)
                        .text_color(c.pillText)
                        .whitespace_nowrap()
                        .flex()
                        .items_center()
                        .child(`分支 · ${displayText(m.branch.split("/").pop())}`)
                    )
                  )
                  .when(!ty.narrow, el => el.child(div().flex_1()))
                  .when(m.last_post_seq > 0 || Boolean(lastPostTime), el =>
                    el.child(
                      div()
                        .whitespace_nowrap()
                        .text_color(c.dim)
                        .child([m.last_post_seq > 0 ? `#${m.last_post_seq}` : "", lastPostTime].filter(Boolean).join(" · "))
                    )
                  )
              )
          )
      )
      .when(Boolean(m.delivery_error), el =>
        el.child(
          div()
            .pl(indent)
            .child(
              div()
                .px(10)
                .py(6)
                .rounded(7)
                .border(1)
                .border_color(c.amberBorder)
                .bg(c.amberSoft)
                .text_size(ty.bodyCompact)
                .line_height(ty.lhBody)
                .whitespace_normal()
                .font_medium()
                .text_color(c.amber)
                .child((m.state === "stopped" ? "" : "待处理 · ") + displayText(m.delivery_error))
            )
        )
      )
      .when(Boolean(m.specialty || m.stage || m.task_id || m.budget_paused), el => el.child(div().pl(indent).child(this.memberProfile(c, ty, m))))
      .when(Boolean(m.last_summary), el =>
        el.child(div().pl(indent).whitespace_normal().text_size(ty.bodyCompact).line_height(ty.lhBody).text_color(c.body).child(displayText(m.last_summary)))
      )
      // Row 3: Action Chips
      .when(!isKilled && (hovered || m.state === "blocked" || m.state === "stopped"), el =>
        el.child(
          h_flex()
            .pl(indent)
            .pt(2)
            .gap(6)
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

  renderMembersPane(c, ty, members) {
    const plan = { id: this.detail.swarm.swarm_id, generation: this.generation, state: this.reapState(members) };
    if (this.reap) return v_flex().id("reap-scroll").flex_1().min_h(0).px(ty.px).py(ty.py).overflow_y_scrollbar()
      .child(this.renderReap(c, ty, plan));
    const coord = members.filter(m => m.role === "coordinator" && m.lifecycle !== "killed");
    const active = members.filter(m => m.role !== "coordinator" && m.lifecycle !== "killed" && (m.state === "working" || m.state === "blocked"));
    const standing = members.filter(m => m.role !== "coordinator" && m.lifecycle !== "killed" && m.state === "waiting");
    const retired = members.filter(m => m.lifecycle === "killed" || (m.role !== "coordinator" && m.state === "stopped"));
    const unknown = members.filter(m => !coord.includes(m) && !active.includes(m) && !standing.includes(m) && !retired.includes(m));

    const groupTitle = (label, count) =>
      h_flex()
        .pt(8)
        .pb(2)
        .items_center()
        .justify_between()
        .text_size(ty.meta)
        .font_semibold()
        .text_color(c.muted)
        .child(label)
        .child(String(count));

    return v_flex()
      .id("members-scroll")
      .flex_1()
      .min_w(0)
      .min_h(0)
      .px(ty.px)
      .py(ty.py)
      .gap(10)
      .bg(c.bg)
      .overflow_y_scrollbar()
      .when(Boolean(this.field("budget")), el => el.child(this.renderBudget(c, ty)))
      .child(div().text_size(ty.bodyCompact).line_height(ty.lhBody).whitespace_normal().text_color(c.muted).child(isDispatchSwarm(this.detail?.swarm) ? DISPATCH_CONTROL_HINT : CONTROL_HINT))
      .child(this.renderReap(c, ty, plan))
      .when(!members.length, el => el.child(div().text_size(ty.bodyCompact).text_color(c.muted).child("暂无成员")))
      .when(unknown.length > 0, el => el.child(groupTitle("状态未知", unknown.length)).children(unknown.map(m => this.renderMemberCard(c, ty, m, plan))))
      .when(coord.length > 0, el => el.child(groupTitle("协调者", coord.length)).children(coord.map(m => this.renderMemberCard(c, ty, m, plan))))
      .when(active.length > 0, el => el.child(groupTitle("进行中", active.length)).children(active.map(m => this.renderMemberCard(c, ty, m, plan))))
      .when(standing.length > 0, el => el.child(groupTitle("待命", standing.length)).children(standing.map(m => this.renderMemberCard(c, ty, m, plan))))
      .when(retired.length > 0, el =>
        el
          .child(
            h_flex()
              .id("toggle-retired")
              .pt(8)
              .pb(2)
              .items_center()
              .justify_between()
              .text_size(ty.meta)
              .font_semibold()
              .text_color(c.muted)
              .cursor_pointer()
              .on_click((_e, cx) => { this.foldedRetired = !this.foldedRetired; cx.notify(); })
              .child(`已停止 / 已退出 ${this.foldedRetired ? "▸" : "▾"}`)
              .child(String(retired.length))
          )
          .when(!this.foldedRetired, x => x.children(retired.map(m => this.renderMemberCard(c, ty, m, plan))))
      );
  }

  // ---------------------------------------------------------------------------
  // Tab 4: Graph (1:1 Antigravity Swarm Graph — Timeline Slider + Hive Honeycomb + Mentions + Legend)
  // ---------------------------------------------------------------------------

  renderGraphPane(c, ty, members, logicalW) {
    const allPosts = this.detail?.posts ?? [];
    const snap = this.computeGraphSnapshot(members);
    const { maxSeq, curSeq, isLive } = snap;

    const ctrlIconBtn = (id, iconPath, tip, onClick, highlighted = false) =>
      div()
        .id(id)
        .size(ty.btnH + 2)
        .rounded(7)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .bg(highlighted ? c.cardRaised : c.card)
        .border(1)
        .border_color(highlighted ? c.border : c.borderSubtle)
        .hover(s => s.bg(c.cardHover))
        .tooltip(tip)
        .on_click(onClick)
        .child(svg(iconPath).size(14).text_color(highlighted ? c.fg : c.body));

    return v_flex()
      .id("graph-root")
      .flex_1()
      .min_h(0)
      .bg(c.bg)
      // Row 1: Timeline Playback Bar with real draggable GPUI Slider
      .child(
        h_flex()
          .px(ty.px)
          .pt(12)
          .pb(8)
          .gap(6)
          .flex_none()
          .flex_wrap()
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
              .min_w(110)
              .px(8)
              .child(
                Slider.new(this.replaySlider).child(
                  SliderTrack.new(this.replaySlider)
                    .flex()
                    .items_center()
                    .h(26)
                    .w_full()
                    .cursor_pointer()
                    .child(
                      SliderIndicator.new(this.replaySlider)
                        .relative()
                        .w_full()
                        .h(4)
                        .rounded(2)
                        .bg(c.trackBg)
                        .range_style(fill => fill.rounded(2).bg(c.trackFill))
                        .child(
                          SliderThumb.new(this.replaySlider)
                            .id("replay-thumb")
                            .size(12)
                            .rounded(6)
                            .bg(c.fg)
                            .ml(-6)
                            .mt(-4)
                        )
                    )
                )
              )
          )
          .child(
            h_flex()
              .id("rp-live")
              .px(9)
              .py(3)
              .min_h(ty.btnH)
              .gap(6)
              .rounded(7)
              .bg(c.cardRaised)
              .flex_none()
              .whitespace_nowrap()
              .items_center()
              .cursor_pointer()
              .hover(s => s.bg(c.cardHover))
              .on_click((_e, cx) => {
                this.stopPlayback();
                this.setReplaySeq(null, cx);
              })
              .child(div().size(8).rounded(4).bg(isLive ? c.green : c.muted))
              .child(div().text_size(ty.control).font_medium().text_color(isLive ? c.fg : c.body).child(isLive ? "实时" : `#${curSeq}`))
          )
      )
      // Row 2: Stats + Segmented Hive/Mentions Toggle + Pacing + Speed
      .child(
        h_flex()
          .px(ty.px)
          .pb(10)
          .gap(8)
          .flex_none()
          .flex_wrap()
          .items_center()
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .flex_1()
              .min_w(120)
              .child(
                div()
                  .text_size(ty.control)
                  .font_semibold()
                  .text_color(c.fg)
                  .whitespace_nowrap()
                  .child(isLive ? `${maxSeq} 帖` : `${curSeq} / ${maxSeq} 帖`)
              )
              .child(div().truncate().text_size(ty.meta).text_color(c.muted).child(formatDurationSpan(allPosts)))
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
                  .px(12)
                  .py(3)
                  .min_h(ty.btnH - 2)
                  .rounded(6)
                  .whitespace_nowrap()
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .bg(this.graphMode === "hive" ? c.cardRaised : c.card)
                  .text_size(ty.control)
                  .font_semibold()
                  .text_color(this.graphMode === "hive" ? c.fg : c.muted)
                  .on_click((_e, cx) => { this.graphMode = "hive"; cx.notify(); })
                  .child("蜂巢")
              )
              .child(
                div()
                  .id("graph-mode-mentions")
                  .px(12)
                  .py(3)
                  .min_h(ty.btnH - 2)
                  .rounded(6)
                  .whitespace_nowrap()
                  .flex()
                  .items_center()
                  .cursor_pointer()
                  .bg(this.graphMode === "mentions" ? c.cardRaised : c.card)
                  .text_size(ty.control)
                  .font_semibold()
                  .text_color(this.graphMode === "mentions" ? c.fg : c.muted)
                  .on_click((_e, cx) => { this.graphMode = "mentions"; cx.notify(); })
                  .child("提及")
              )
          )
          // Pacing selector
          .when(!ty.narrow, el =>
            el.child(
              h_flex()
                .id("rp-pacing")
                .px(9)
                .py(3)
                .min_h(ty.btnH)
                .gap(5)
                .rounded(7)
                .border(1)
                .border_color(c.borderSubtle)
                .bg(c.card)
                .flex_none()
                .whitespace_nowrap()
                .items_center()
                .cursor_pointer()
                .hover(s => s.bg(c.cardHover))
                .on_click((_e, cx) => {
                  this.replayPacing = this.replayPacing === "even" ? "realtime" : "even";
                  cx.notify();
                })
                .child(div().text_size(ty.control).font_medium().text_color(c.body).child(this.replayPacing === "even" ? "匀速" : "原速"))
                .child(svg("mods/swarm/chev-down.svg").size(12).text_color(c.muted))
            )
          )
          // Speed cycler
          .child(
            div()
              .id("rp-speed")
              .px(9)
              .py(3)
              .min_h(ty.btnH)
              .rounded(7)
              .border(1)
              .border_color(c.borderSubtle)
              .bg(c.card)
              .flex_none()
              .whitespace_nowrap()
              .flex()
              .items_center()
              .cursor_pointer()
              .text_size(ty.control)
              .font_medium()
              .text_color(c.body)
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
      // Main Graph Canvas (Scrollable on both axes inside flex_1)
      .child(
        v_flex()
          .id("graph-scroll")
          .flex_1()
          .min_h(0)
          .items_center()
          .overflow_y_scrollbar()
          .overflow_x_scrollbar()
          .when(this.graphMode === "hive", el => el.child(this.renderHiveCanvas(c, ty, members, snap, logicalW)))
          .when(this.graphMode === "mentions", el => el.child(this.renderMentionsCanvas(c, ty, members, snap, logicalW)))
      )
      // Current Replay Post Callout (shown when scrubbing or when a hex is selected)
      .when((!isLive && Boolean(snap.latestPost)) || Boolean(this.selectedHexId), el =>
        el.child(this.renderGraphSelectionBar(c, ty, members, snap))
      )
      // Bottom Legend Bar
      .child(
        h_flex()
          .px(ty.px)
          .py(11)
          .gap(16)
          .flex_none()
          .flex_wrap()
          .items_center()
          .border_t(1)
          .border_color(c.borderSubtle)
          .child(
            h_flex()
              .gap(7)
              .items_center()
              .whitespace_nowrap()
              .child(div().w(16).h(2.5).rounded(1).bg(c.green))
              .child(div().text_size(ty.legend).text_color(c.muted).child("已完成任务"))
          )
          .child(
            h_flex()
              .gap(7)
              .items_center()
              .whitespace_nowrap()
              .child(div().w(16).h(2.5).rounded(1).bg(c.blue))
              .child(div().text_size(ty.legend).text_color(c.muted).child("刚发出消息"))
          )
          .child(
            h_flex()
              .gap(7)
              .items_center()
              .whitespace_nowrap()
              .child(
                h_flex()
                  .gap(2)
                  .items_center()
                  .child(div().w(4).h(2.5).bg(c.amber))
                  .child(div().w(4).h(2.5).bg(c.amber))
                  .child(div().text_size(ty.legend).text_color(c.amber).child("▶"))
              )
              .child(div().text_size(ty.legend).text_color(c.muted).child("等待回复"))
          )
      );
  }

  renderHiveCanvas(c, ty, members, snap, logicalW) {
    const { threads, doneTotal, awaitingTotal, taskTotal, justSentHexEdges, waitingHexEdges } = snap;
    const sw = this.detail?.swarm;
    const dispatch = isDispatchSwarm(sw);
    const memberMap = new Map(members.map(m => [m.name, m]));
    const visibleThreads = threads.slice(0, 6);

    const widthDivisor = visibleThreads.length <= 2 ? 3.85 : 5.12;
    const minR = ty.large ? 82 : 72;
    const R = Math.max(minR, Math.min(120, Math.floor((Math.max(340, Math.min(740, logicalW - 24)) - 16) / widthDivisor)));
    const canvasW = Math.max(Math.round(R * widthDivisor + 24), Math.min(740, logicalW - 24));
    const hexH = Math.sqrt(3) * R;
    const gap = Math.max(12, Math.round(R * 0.14));
    const D = hexH + gap;

    // Honeycomb neighbor angles (flat-top hex grid)
    const slotAnglesDeg = [-90, 30, 150, -30, -150, 90];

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

    // Interactive Hex Overlay Content (Queen Bee & Worker Clusters, all text >= 12px)
    const compactHex = R < 90;
    const overlayChildren = hexNodes.map(node => {
      const boxW = Math.round(R * 1.52);
      const boxH = Math.round(hexH * 0.88);
      const left = Math.round(node.cx - boxW / 2);
      const top = Math.round(node.cy - boxH / 2);

      if (node.isCoordinator) {
        const queenSize = compactHex ? 34 : 46;
        return v_flex()
          .id("hive-hex-coordinator")
          .absolute()
          .left(left)
          .top(top)
          .w(boxW)
          .h(boxH)
          .items_center()
          .justify_center()
          .gap(compactHex ? 3 : 5)
          .cursor_pointer()
          .on_click((_e, cx) => {
            this.selectedHexId = this.selectedHexId === "coordinator" ? "" : "coordinator";
            cx.notify();
          })
          .child(image("mods/swarm/bee-queen.svg").w(queenSize).h(queenSize).flex_none())
          .child(
            div()
              .text_size(ty.hexTitle)
              .font_semibold()
              .text_color(c.fg)
              .child("协调者")
          )
          .child(
            div()
              .text_size(ty.hexMeta)
              .text_color(c.muted)
              .child(`${doneTotal} / ${taskTotal} 已完成`)
          )
          .when(awaitingTotal > 0, el =>
            el.child(
              div()
                .text_size(ty.hexMeta)
                .font_semibold()
                .text_color(c.amber)
                .child(`待主控复核 ${awaitingTotal}`)
            )
          );
      }

      const th = node.thread;
      const thMembers = (th.members || []).map(mn => memberMap.get(mn) || { name: mn, role: "worker" });
      const maxShown = compactHex ? 2 : 4;
      const shown = thMembers.slice(0, maxShown);
      const overflow = Math.max(0, thMembers.length - maxShown);
      const row1 = shown.slice(0, 2);
      const row2 = shown.slice(2, 4);
      const beeSz = shown.length === 1 ? (compactHex ? 22 : 30) : compactHex ? 18 : 22;

      const miniBee = m => {
        const isMutedBee = m.lifecycle === "killed" || (th.status === "done" && m.state !== "working");
        return v_flex()
          .items_center()
          .gap(2)
          .w(shown.length === 1 ? boxW - 14 : Math.floor((boxW - 14) / Math.min(2, Math.max(1, row1.length))))
          .child(image(memberBeePath(m, isMutedBee)).w(beeSz).h(beeSz).flex_none())
          .child(
            div()
              .w_full()
              .truncate()
              .text_center()
              .text_size(ty.hexMeta)
              .text_color(c.muted)
              .child(truncateText(m.name, shown.length === 1 ? 12 : 8))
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
        .py(compactHex ? 4 : 7)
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
            .gap(2)
            .child(
              div()
                .w_full()
                .text_center()
                .text_size(ty.hexTitle)
                .font_semibold()
                .line_height(1.25)
                .text_color(c.fg)
                .child(truncateText(displayText(th.title), compactHex ? 12 : 20))
            )
            .child(
              div()
                .text_size(ty.hexMeta)
                .font_medium()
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
            .gap(compactHex ? 2 : 4)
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
                        .text_size(ty.hexMeta)
                        .font_semibold()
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

  renderMentionsCanvas(c, ty, members, snap, logicalW) {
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
      const boxW = 104;
      const boxH = 58;
      return v_flex()
        .id(`node-${name}`)
        .absolute()
        .left(Math.round(info.x - boxW / 2))
        .top(Math.round(info.y - boxH / 2))
        .w(boxW)
        .h(boxH)
        .items_center()
        .justify_center()
        .gap(4)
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
            .px(6)
            .py(1)
            .rounded(5)
            .bg(c.bg + "ee")
            .text_size(ty.legend)
            .font_medium()
            .text_color(c.fg)
            .truncate()
            .max_w(boxW)
            .child(`@${name}`)
        );
    });

    return v_flex()
      .w_full()
      .px(ty.px)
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
          .gap(8)
          .children(
            edges.map(edge => {
              const fromMeta = memberMap.get(edge.from);
              const toMeta = memberMap.get(edge.to);
              const fresh = edge.lastSeq === curSeq && curSeq > 0;
              return h_flex()
                .id(`edge-${edge.from}-${edge.to}`)
                .px(12)
                .py(9)
                .gap(8)
                .flex_wrap()
                .rounded(9)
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
                .child(image(memberAvatarPath(fromMeta, false)).w(20).h(20).rounded(5).flex_none())
                .child(div().text_size(ty.control).font_semibold().text_color(c.fg).child(`@${edge.from}`))
                .child(div().text_size(ty.meta).text_color(fresh ? c.blue : c.muted).child("→"))
                .child(image(memberAvatarPath(toMeta, false)).w(20).h(20).rounded(5).flex_none())
                .child(div().text_size(ty.control).font_semibold().text_color(c.fg).child(`@${edge.to}`))
                .when(!ty.narrow, el => el.child(div().flex_1()))
                .child(div().whitespace_nowrap().text_size(ty.meta).font_medium().text_color(fresh ? c.blue : c.muted).child(`${edge.count}× · #${edge.lastSeq}`));
            })
          )
      );
  }

  renderGraphSelectionBar(c, ty, members, snap) {
    const { latestPost, threads } = snap;
    const selectedThread = threads.find(t => t.id === this.selectedHexId);
    const memberMap = new Map(members.map(m => [m.name, m]));

    if (selectedThread) {
      const firstMember = (selectedThread.members || []).map(n => memberMap.get(n)).find(Boolean);
      return h_flex()
        .px(ty.px)
        .py(10)
        .gap(10)
        .flex_none()
        .flex_wrap()
        .items_center()
        .bg(c.card)
        .border_t(1)
        .border_color(c.borderSubtle)
        .child(div().size(8).rounded(4).flex_none().bg(selectedThread.status === "done" ? c.green : selectedThread.status === "awaiting_controller" || selectedThread.status === "blocked" ? c.amber : c.blue))
        .child(
          v_flex()
            .flex_1()
            .min_w(160)
            .gap(2)
            .child(div().whitespace_normal().text_size(ty.bodyCompact).font_semibold().text_color(c.fg).child(`${displayText(selectedThread.title)} (${selectedThread.done_count}/${selectedThread.total_count}${selectedThread.status === "awaiting_controller" ? " · 待主控复核" : ""})`))
            .child(div().whitespace_normal().text_size(ty.meta).text_color(c.muted).child((selectedThread.members || []).map(n => `@${n}`).join(", ") || displayText(selectedThread.description)))
        )
        .when(Boolean(firstMember), el =>
          el.child(
            div()
              .id("hex-bar-board")
              .px(10)
              .py(4)
              .min_h(ty.btnH)
              .rounded(7)
              .bg(c.cardRaised)
              .border(1)
              .border_color(c.border)
              .text_size(ty.control)
              .font_medium()
              .text_color(c.fg)
              .whitespace_nowrap()
              .flex_none()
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
            .px(6)
            .py(4)
            .text_size(ty.control)
            .text_color(c.muted)
            .cursor_pointer()
            .hover(s => s.text_color(c.fg))
            .on_click((_e, cx) => { this.selectedHexId = ""; cx.notify(); })
            .child("✕")
        );
    }

    if (this.selectedHexId === "coordinator") {
      const coord = members.find(m => m.role === "coordinator");
      return h_flex()
        .px(ty.px)
        .py(10)
        .gap(10)
        .flex_none()
        .flex_wrap()
        .items_center()
        .bg(c.card)
        .border_t(1)
        .border_color(c.borderSubtle)
        .child(image("mods/swarm/avatar-queen.svg").w(26).h(26).rounded(6).flex_none())
        .child(
          v_flex()
            .flex_1()
            .min_w(160)
            .gap(2)
            .child(div().text_size(ty.bodyCompact).font_semibold().text_color(c.fg).child(`协调者 (${coord?.agent_label || "人工"})`))
            .child(div().whitespace_normal().text_size(ty.meta).text_color(c.muted).child(displayText(coord?.last_summary || this.detail?.swarm?.goal)))
        )
        .when(Boolean(coord?.terminal_address), el =>
          el.child(
            div()
              .id("hex-coord-peek")
              .px(10)
              .py(4)
              .min_h(ty.btnH)
              .rounded(7)
              .bg(c.cardRaised)
              .border(1)
              .border_color(c.border)
              .text_size(ty.control)
              .font_medium()
              .text_color(c.fg)
              .whitespace_nowrap()
              .flex_none()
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
            .px(6)
            .py(4)
            .text_size(ty.control)
            .text_color(c.muted)
            .cursor_pointer()
            .hover(s => s.text_color(c.fg))
            .on_click((_e, cx) => { this.selectedHexId = ""; cx.notify(); })
            .child("✕")
        );
    }

    if (latestPost) {
      return h_flex()
        .px(ty.px)
        .py(10)
        .gap(8)
        .flex_none()
        .flex_wrap()
        .items_center()
        .bg(c.card)
        .border_t(1)
        .border_color(c.borderSubtle)
        .child(div().whitespace_nowrap().text_size(ty.meta).font_semibold().text_color(c.blue).child(`#${latestPost.seq}`))
        .child(div().whitespace_nowrap().text_size(ty.bodyCompact).font_semibold().text_color(c.fg).child(`@${latestPost.sender}`))
        .child(div().flex_1().min_w(140).whitespace_normal().text_size(ty.meta).line_height(ty.lhBody).text_color(c.body).child(displayText(latestPost.body).replace(/\s+/g, " ")));
    }
    return div();
  }

  // ---------------------------------------------------------------------------
  // Read-only documentation and Diff
  // ---------------------------------------------------------------------------

  renderDocsDrawer(c, ty) {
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
          .px(ty.px)
          .py(12)
          .gap(10)
          .flex_wrap()
          .items_center()
          .border_b(1)
          .border_color(c.borderSubtle)
          .child(
            v_flex()
              .flex_1()
              .min_w(160)
              .gap(3)
              .child(div().font_semibold().text_size(ty.heading).line_height(ty.lhTight).text_color(c.fg).child("工作区文档与交接"))
              .child(div().whitespace_normal().text_size(ty.meta).text_color(c.muted).child("只读 · 更新请使用当前主控的 herdr-swarm 技能"))
          )
          .child(
            div()
              .id("close-docs-drawer")
              .px(12)
              .py(4)
              .min_h(ty.btnH)
              .rounded(7)
              .bg(c.cardRaised)
              .border(1)
              .border_color(c.border)
              .text_size(ty.control)
              .font_medium()
              .text_color(c.fg)
              .whitespace_nowrap()
              .flex_none()
              .flex()
              .items_center()
              .cursor_pointer()
              .hover(s => s.bg(c.cardHover))
              .on_click((_e, cx) => { this.drawer = null; cx.notify(); })
              .child("返回")
          )
      )
      .child(
        h_flex()
          .id("docs-tab-strip")
          .h(ty.btnH + 18)
          .px(ty.px)
          .pb(8)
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
                .px(10)
                .py(4)
                .min_h(ty.btnH)
                .rounded(7)
                .flex_none()
                .whitespace_nowrap()
                .flex()
                .items_center()
                .cursor_pointer()
                .border(1)
                .border_color(on ? c.blue : c.border)
                .bg(on ? c.blueSoft : c.card)
                .text_size(ty.control)
                .font_medium()
                .text_color(on ? c.blue : c.body)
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
          .p(ty.px)
          .overflow_y_scrollbar()
          .child(
            div()
              .whitespace_normal()
              .text_size(ty.body)
              .line_height(ty.lhProse)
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

  renderDiffDrawer(c, ty) {
    const d = this.diffSnapshot;
    const md = d
      ? displayText(`\`\`\`text\n${d.status || "工作区干净"}\n\`\`\`\n\n\`\`\`diff\n${d.diff || "暂无差异"}\n\`\`\``)
      : "暂无差异";
    return v_flex()
      .id("drawer-diff")
      .flex_1()
      .min_h(0)
      .p(ty.px)
      .gap(12)
      .bg(c.bg)
      .overflow_y_scrollbar()
      .child(
        h_flex()
          .gap(8)
          .flex_wrap()
          .items_center()
          .justify_between()
          .child(div().font_semibold().text_size(ty.heading).line_height(ty.lhTight).text_color(c.fg).child(d ? `Git Diff · @${d.name}` : "Git Diff"))
          .child(
            div()
              .id("close-diff-drawer")
              .px(12)
              .py(4)
              .min_h(ty.btnH)
              .rounded(7)
              .bg(c.cardRaised)
              .border(1)
              .border_color(c.border)
              .text_size(ty.control)
              .font_medium()
              .text_color(c.fg)
              .whitespace_nowrap()
              .flex_none()
              .flex()
              .items_center()
              .cursor_pointer()
              .hover(s => s.bg(c.cardHover))
              .on_click((_e, cx) => { this.drawer = null; cx.notify(); })
              .child("返回")
          )
      )
      .child(
        div()
          .whitespace_normal()
          .text_size(ty.bodyCompact)
          .line_height(ty.lhBody)
          .text_color(c.body)
          .child(TextView.markdown(`swarm-diff-${this.selectedSwarmId}-${d?.name}`, md).raw_html(false).selectable(true).scrollable(false))
      );
  }

  renderEmptyState(c, ty) {
    return v_flex().id("empty-swarm").flex_1().p(ty.narrow ? 18 : 28).gap(12).justify_center().items_center()
      .child(image("mods/swarm/bee-queen.svg").size(58))
      .child(div().font_semibold().text_size(ty.title).line_height(ty.lhTight).text_center().whitespace_normal().text_color(c.fg).child(this.busy ? "正在读取协作看板…" : this.selectedSwarmId ? "当前协作项不可用" : "暂无派发或协作群"))
      .child(div().text_size(ty.body).line_height(ty.lhProse).text_center().whitespace_normal().text_color(c.body).child(CONTROL_HINT))
      .child(div().text_size(ty.meta).line_height(ty.lhBody).text_center().whitespace_normal().text_color(c.muted).child("单人只读派发：通过主控说“找个人检查”即可创建，完成后由主控复核。"))
      .when(this.workspaces.length > 0, el => el.child(div().text_size(ty.meta).line_height(ty.lhBody).text_center().whitespace_normal().text_color(c.muted)
        .child(this.workspaces.some(w => w.access === "current")
          ? "当前项目模式 · 在项目终端中让主控读取插件内的 mods/swarm/SKILL.md"
          : "可用项目 · " + this.workspaces.map(w => displayText(w.id)).join("、"))))
      .child(this.ghostBtn(c, ty, "empty-refresh", "刷新", "重新读取已有派发与协作群", (_e, cx) => this.refresh(cx)));
  }

  render() {
    const t = theme();
    const c = buildPalette(t);
    const zoom = Number(settings()?.zoom) || 1;
    const logicalW = Math.max(320, Math.floor(this.width / zoom));
    const ty = buildTypeScale(this.textScale, logicalW);
    const members = this.enrichedMembers();
    const posts = this.filteredPosts();
    const hasSwarm = Boolean(this.detail?.swarm);
    const blockedBanner = hasSwarm ? this.renderBlockedBanner(c, ty, members) : null;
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
      .text_size(ty.bodyCompact)
      .text_color(c.body)
      .child(this.renderHeader(c, ty, members))
      .when(hasSwarm, el => el.child(this.renderTabStrip(c, ty, members)))
      .when(Boolean(this.error), el =>
        el.child(
          h_flex()
            .px(ty.px)
            .py(9)
            .gap(8)
            .items_center()
            .bg(c.dangerSoft)
            .border_b(1)
            .border_color(c.danger + "55")
            .text_size(ty.bodyCompact)
            .line_height(ty.lhBody)
            .text_color(c.danger)
            .child(div().flex_1().min_w(0).whitespace_normal().child(this.error))
            .child(
              div()
                .id("dismiss-err")
                .px(6)
                .py(2)
                .text_size(ty.control)
                .cursor_pointer()
                .on_click((_e, cx) => { this.error = ""; cx.notify(); })
                .child("✕")
            )
        )
      )
      .when(Boolean(blockedBanner), el => el.child(blockedBanner))
      .when(this.drawer === "diff", el => el.child(this.renderDiffDrawer(c, ty)))
      .when(this.drawer === "docs" && hasSwarm, el => el.child(this.renderDocsDrawer(c, ty)))
      .when(!fullDrawer && !hasSwarm, el => el.child(this.renderEmptyState(c, ty)))
      .when(!fullDrawer && hasSwarm && this.tab === "overview", el => el.child(this.renderOverviewPane(c, ty, members)))
      .when(!fullDrawer && hasSwarm && this.tab === "board", el => el.child(this.renderBoardPane(c, ty, members, posts)))
      .when(!fullDrawer && hasSwarm && this.tab === "members", el => el.child(this.renderMembersPane(c, ty, members)))
      .when(!fullDrawer && hasSwarm && this.tab === "graph", el => el.child(this.renderGraphPane(c, ty, members, logicalW)))
      .when(!fullDrawer && hasSwarm && Boolean(JOURNAL[this.tab]), el => el.child(this.renderJournal(c, ty)));
  }
}
