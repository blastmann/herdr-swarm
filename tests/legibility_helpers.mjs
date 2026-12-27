// Black-box GPUI render-tree inspection & WCAG legibility helpers for tests/test_mod.mjs.

export const RAW_NODE = Symbol("gpui_raw_node");

export const TEXT_SCALE_PRESETS = {
  text_xs: 12,
  text_sm: 14,
  text_base: 16,
  text_lg: 18,
  text_xl: 20,
  text_2xl: 24,
  text_3xl: 30,
};

export const FONT_WEIGHT_PRESETS = {
  font_thin: 100,
  font_extralight: 200,
  font_light: 300,
  font_normal: 400,
  font_medium: 500,
  font_semibold: 600,
  font_bold: 700,
  font_extrabold: 800,
  font_black: 900,
};

export function unwrapNode(node) {
  if (!node || typeof node !== "object") return null;
  return node[RAW_NODE] || node;
}

export function parseLengthPx(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.endsWith("px")) {
    const n = Number.parseFloat(trimmed.slice(0, -2));
    return Number.isFinite(n) ? n : null;
  }
  if (trimmed.endsWith("rem")) {
    const n = Number.parseFloat(trimmed.slice(0, -3));
    return Number.isFinite(n) ? n * 16 : null;
  }
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? n : null;
}

export function parseColor(input) {
  if (input && typeof input === "object" && typeof input.r === "number") {
    return { r: input.r, g: input.g, b: input.b, a: input.a ?? 1 };
  }
  if (typeof input !== "string") return null;
  const raw = input.trim();
  if (!raw.startsWith("#")) return null;
  const hex = raw.slice(1);
  if (hex.length === 3 || hex.length === 4) {
    const r = Number.parseInt(hex[0] + hex[0], 16);
    const g = Number.parseInt(hex[1] + hex[1], 16);
    const b = Number.parseInt(hex[2] + hex[2], 16);
    const a = hex.length === 4 ? Number.parseInt(hex[3] + hex[3], 16) / 255 : 1;
    if ([r, g, b, a].some(Number.isNaN)) return null;
    return { r, g, b, a };
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    if ([r, g, b, a].some(Number.isNaN)) return null;
    return { r, g, b, a };
  }
  return null;
}

export function formatHex(c) {
  if (!c) return "none";
  const hex = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${hex(c.r)}${hex(c.g)}${hex(c.b)}`;
}

export function blendOver(fg, bg) {
  const a = Math.max(0, Math.min(1, fg.a ?? 1));
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

export function relativeLuminance(rgb) {
  const toLinear = ch => {
    const s = Math.max(0, Math.min(255, ch)) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

export function contrastRatio(fgInput, bgInput) {
  const fgRaw = parseColor(fgInput);
  const bgRaw = parseColor(bgInput);
  if (!fgRaw || !bgRaw) return null;
  const bg = bgRaw.a < 1 ? blendOver(bgRaw, { r: 0, g: 0, b: 0, a: 1 }) : bgRaw;
  const fg = fgRaw.a < 1 ? blendOver(fgRaw, bg) : fgRaw;
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function collectTextRuns(rootInput, opts = {}) {
  const root = unwrapNode(rootInput);
  if (!root) return [];
  const canvasBg = parseColor(opts.canvasBg || "#0e1013");
  const defaultFg = parseColor(opts.defaultFg || "#f3f4f6");
  const defaultFontSize = opts.defaultFontSize ?? 16;
  const runs = [];

  function walk(raw, ctx) {
    const node = unwrapNode(raw);
    if (!node) return;
    const st = node.style || {};
    const opacity = ctx.opacity * (typeof st.opacity === "number" ? st.opacity : 1);

    let bg = ctx.bg;
    if (st.bg) {
      const parsedBg = parseColor(st.bg);
      if (parsedBg) {
        bg = blendOver({ ...parsedBg, a: parsedBg.a * opacity }, ctx.bg);
      }
    }

    let fg = ctx.fg;
    if (st.textColor) {
      const parsedFg = parseColor(st.textColor);
      if (parsedFg) fg = parsedFg;
    }

    const fontSize = typeof st.fontSize === "number" ? st.fontSize : ctx.fontSize;
    const fontWeight = typeof st.fontWeight === "number" ? st.fontWeight : ctx.fontWeight;
    const nowrap = st.nowrap !== undefined ? st.nowrap : ctx.nowrap;
    const inScrollX = ctx.inScrollX || Boolean(st.scrollX);
    const inFlexWrap = st.flexWrap !== undefined ? st.flexWrap : ctx.inFlexWrap;
    const clickable = ctx.clickable || Boolean(node.click);
    const clickId = node.click ? (node.id || ctx.clickId) : ctx.clickId;
    const ids = node.id ? [...ctx.ids, node.id] : ctx.ids;
    const tooltip = node.tooltip || ctx.tooltip;
    const truncated = Boolean(st.truncate);

    const nextCtx = {
      bg,
      fg,
      fontSize,
      fontWeight,
      opacity,
      nowrap,
      inScrollX,
      inFlexWrap,
      clickable,
      clickId,
      ids,
      tooltip,
      parentTruncated: truncated,
    };

    for (const child of node.children || []) {
      if (typeof child === "string") {
        const text = child.trim();
        if (!text) continue;
        const effectiveFg = blendOver({ ...fg, a: (fg.a ?? 1) * opacity }, bg);
        const contrast = contrastRatio(effectiveFg, bg);
        runs.push({
          text,
          rawText: child,
          fontSize,
          fontWeight,
          fg: effectiveFg,
          fgHex: formatHex(effectiveFg),
          bg,
          bgHex: formatHex(bg),
          contrast,
          truncated: truncated || Boolean(ctx.parentTruncated && node.children.length === 1),
          nowrap: Boolean(nowrap),
          inScrollX,
          inFlexWrap,
          clickable,
          clickId,
          ids,
          tag: node.tag,
          tooltip,
        });
      } else if (child && typeof child === "object") {
        walk(child, nextCtx);
      }
    }
  }

  walk(root, {
    bg: canvasBg,
    fg: defaultFg,
    fontSize: defaultFontSize,
    fontWeight: 400,
    opacity: 1,
    nowrap: false,
    inScrollX: false,
    inFlexWrap: false,
    clickable: false,
    clickId: null,
    ids: [],
    tooltip: null,
    parentTruncated: false,
  });

  return runs;
}

export function collectControls(rootInput, opts = {}) {
  const root = unwrapNode(rootInput);
  if (!root) return [];
  const controls = [];

  function walk(raw, inherited) {
    const node = unwrapNode(raw);
    if (!node) return;
    const st = node.style || {};
    const nextInherited = {
      inScrollX: inherited.inScrollX || Boolean(st.scrollX),
      inFlexWrap: st.flexWrap !== undefined ? st.flexWrap : inherited.inFlexWrap,
      bg: st.bg ? (parseColor(st.bg) ? blendOver(parseColor(st.bg), inherited.bg) : inherited.bg) : inherited.bg,
      fg: st.textColor ? (parseColor(st.textColor) || inherited.fg) : inherited.fg,
      fontSize: typeof st.fontSize === "number" ? st.fontSize : inherited.fontSize,
    };

    if (typeof node.click === "function") {
      const runs = collectTextRuns(node, {
        canvasBg: nextInherited.bg,
        defaultFg: nextInherited.fg,
        defaultFontSize: nextInherited.fontSize,
      });
      const text = runs.map(r => r.text).join(" ").trim();
      const fontSizes = runs.map(r => r.fontSize);
      controls.push({
        id: node.id || null,
        tooltip: node.tooltip || "",
        text,
        runs,
        minFontSize: fontSizes.length ? Math.min(...fontSizes) : null,
        maxFontSize: fontSizes.length ? Math.max(...fontSizes) : null,
        truncated: runs.some(r => r.truncated),
        inScrollX: nextInherited.inScrollX,
        inFlexWrap: nextInherited.inFlexWrap,
        click: node.click,
        node,
      });
    }

    for (const child of node.children || []) {
      if (child && typeof child === "object") walk(child, nextInherited);
    }
  }

  walk(root, {
    inScrollX: false,
    inFlexWrap: false,
    bg: parseColor(opts.canvasBg || "#0e1013"),
    fg: parseColor(opts.defaultFg || "#f3f4f6"),
    fontSize: opts.defaultFontSize ?? 16,
  });

  return controls;
}

const SCALE_ID_RE = /(?:font|text[-_]?size|text[-_]?scale|reading[-_]?size|typography|scale[-_]?toggle|zoom[-_]?toggle)/i;
const SCALE_TEXT_RE = /(字号|字体|放大|大号|标准字号|舒适|紧凑|A\+|A-|Aa)/i;

export function findTextScaleControls(rootInput, opts = {}) {
  const controls = collectControls(rootInput, opts);
  return controls.filter(ctrl => {
    if (ctrl.id && SCALE_ID_RE.test(ctrl.id)) return true;
    if (ctrl.tooltip && SCALE_TEXT_RE.test(ctrl.tooltip)) return true;
    if (ctrl.text && SCALE_TEXT_RE.test(ctrl.text)) return true;
    return false;
  });
}

export function isSubstantiveText(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  // Ignore pure icon/glyph punctuation such as "✕", "·", "›", "▾", "—"
  return /[\p{L}\p{N}]/u.test(s);
}

export function formatRunSample(run) {
  const snippet = run.text.length > 26 ? run.text.slice(0, 26) + "…" : run.text;
  const ratio = run.contrast == null ? "n/a" : run.contrast.toFixed(2);
  return `"${snippet}" (size=${run.fontSize}px, fg=${run.fgHex}, bg=${run.bgHex}, contrast=${ratio}:1${run.truncated ? ", truncated" : ""})`;
}

const CANVAS_ID_RE = /(?:graph-scroll|canvas|hive-hex|mentions)/i;

export function findUnboundedHorizontalScrollBars(rootInput) {
  const root = unwrapNode(rootInput);
  if (!root) return [];
  const violations = [];

  function walk(raw, ancestors) {
    const node = unwrapNode(raw);
    if (!node) return;
    const st = node.style || {};
    const nearAncestors = ancestors.slice(-2);

    if (st.scrollX) {
      const isExpandableOrCanvas =
        Boolean(st.scrollY || st.flex1) ||
        (node.id && CANVAS_ID_RE.test(node.id)) ||
        nearAncestors.some(a => a.id && CANVAS_ID_RE.test(a.id));

      if (!isExpandableOrCanvas) {
        const hasBoundedHeight =
          (typeof st.h === "number" && st.h > 0) ||
          (typeof st.maxH === "number" && st.maxH > 0) ||
          nearAncestors.some(
            a => (typeof a.style?.h === "number" && a.style.h > 0) || (typeof a.style?.maxH === "number" && a.style.maxH > 0)
          );
        if (!hasBoundedHeight) {
          const sample = collectTextRuns(node)
            .map(r => r.text)
            .join(" ")
            .slice(0, 32);
          violations.push({
            id: node.id || nearAncestors.find(a => a.id)?.id || node.tag,
            sample,
          });
        }
      }
    }

    const nextAncestors = [...ancestors, node];
    for (const child of node.children || []) {
      if (child && typeof child === "object") walk(child, nextAncestors);
    }
  }

  walk(root, []);
  return violations;
}
