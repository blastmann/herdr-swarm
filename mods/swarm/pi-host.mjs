import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path, { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import swarmExtension, { createRpc, toolNames } from "./pi-adapter.mjs";

const pkg = "@earendil-works/pi-coding-agent";
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

export function* installationRoots(dir, paths = path, readVersion = file =>
  existsSync(file) ? readFileSync(file, "utf8").trim() : "") {
  const install = paths.resolve(dir, "..", "install");
  const version = readVersion(paths.join(install, "current-version"));
  if (/^[\w-][\w.+-]*$/.test(version)) {
    yield paths.join(install, "releases", version, "node_modules", pkg);
  }
  yield paths.join(dir, "node_modules", pkg);
  yield paths.resolve(dir, "../lib/node_modules", pkg);
  if (dir.endsWith(paths.join("dist", "bundle"))) yield paths.resolve(dir, "../..");
  if (paths.basename(dir) === "dist") yield paths.dirname(dir);
}

function* candidates() {
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    const bin = entry.replace(/^"|"$/g, "");
    if (!isAbsolute(bin)) continue;
    for (const exe of process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"]) {
      if (!existsSync(join(bin, exe))) continue;
      const target = dirname(realpathSync(join(bin, exe)));
      for (const dir of new Set([target, bin])) yield* installationRoots(dir);
    }
  }
  try { yield dirname(dirname(fileURLToPath(import.meta.resolve(pkg)))); }
  catch { /* No local npm dependency. */ }
}

export async function loadPi() {
  for (const root of candidates()) {
    const manifest = join(root, "package.json");
    if (!existsSync(manifest) || readJson(manifest).name !== pkg) continue;
    const load = path => import(pathToFileURL(join(root, "dist", path)).href);
    const sdk = await load("index.js");
    const { loadExtensionFromFactory } = await load("core/extensions/loader.js");
    const { markRuntimeStreamFunction } = await load("core/agent-session.js");
    const dependency = name => {
      const id = "@earendil-works/" + name;
      for (const dir of createRequire(manifest).resolve.paths(id)) {
        const path = join(dir, id, "dist/index.js");
        if (existsSync(path)) return import(pathToFileURL(path).href);
      }
      throw new Error("Missing Pi dependency");
    };
    if (![sdk.createAgentSession, loadExtensionFromFactory, markRuntimeStreamFunction]
      .every(fn => typeof fn === "function")) throw new Error("Unsupported Pi SDK");
    return { sdk, dependency, loadExtensionFromFactory, markRuntimeStreamFunction };
  }
  throw new Error("Pi SDK not found");
}

// No discovery, package resolution, project files, MCP, prompt templates or reload.
async function resources(pi, cwd, rpc, names, role) {
  const runtime = pi.sdk.createExtensionRuntime();
  const extension = await pi.loadExtensionFromFactory(
    api => swarmExtension(api, rpc, names, role), cwd, pi.sdk.createEventBus(), runtime);
  return {
    getExtensions: () => ({ extensions: [extension], runtime, errors: [], warnings: [] }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => undefined,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources() {}, async reload() {},
  };
}

export async function openSession(pi, config, rpc, modelRuntime, defaults = {}) {
  const { sdk } = pi;
  const cwd = process.cwd();
  const tools = toolNames(config);
  const provider = config.provider || defaults.defaultProvider;
  const id = config.model || (provider === defaults.defaultProvider ? defaults.defaultModel : undefined);
  let model;
  if (provider && id) model = modelRuntime.getModel(provider, id);
  else if (provider || id) {
    const matches = (await modelRuntime.getAvailable(provider || undefined))
      .filter(m => !id || m.id === id);
    if (matches.length === 1) model = matches[0];
  }
  if ((provider || id) && !model) throw new Error("Configured model unavailable");
  const { session } = await sdk.createAgentSession({
    cwd, model, modelRuntime, tools,
    resourceLoader: await resources(pi, cwd, rpc, tools, config.role),
    sessionManager: sdk.SessionManager.inMemory(cwd),
    settingsManager: sdk.SettingsManager.inMemory({
      defaultThinkingLevel: defaults.defaultThinkingLevel,
      cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } },
    }),
  });
  // Agent loops, branch summaries and compaction all use this function. Keep
  // Pi's runtime-auth marker so summaries do not pre-resolve credentials.
  const stream = session.agent.streamFunction;
  if (typeof stream !== "function") throw new Error("Missing Pi stream");
  const guarded = (...args) => {
    if (rpc("charge")?.allowed !== true) throw new Error("Swarm budget denied");
    return stream(...args);
  };
  pi.markRuntimeStreamFunction(guarded, modelRuntime);
  session.agent.streamFunction = guarded;
  await session.bindExtensions({});
  const active = session.getActiveToolNames();
  if (active.length !== tools.length || tools.some(name => !active.includes(name))) {
    session.dispose();
    throw new Error("Unexpected tool selection");
  }
  return session;
}

const status = (state, output = process.stdout) =>
  output.write("\x1b]7501;state=" + state + ":app=pi\x1b\\");

export async function turn(session, prompt) {
  if (typeof prompt !== "string" || !prompt.trim()) throw new Error("Empty prompt");
  const start = session.messages.length;
  await session.prompt(prompt, { expandPromptTemplates: false });
  await session.waitForIdle();
  const last = session.messages.slice(start).findLast(m => m.role === "assistant");
  if (last?.stopReason !== "stop") throw new Error("Pi turn failed");
  return last.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}

export async function nightly(session, config, rpc) {
  const summary = await turn(session, config.prompt);
  rpc("finish", { summary });
}

// A small line UI leaves no slash commands, !shell, session switching or
// extension reload path. A bracketed hc paste must stay one user turn.
export async function interactive(pi, session, { stdin, stdout } = process) {
  const terminal = !!stdin.isTTY;
  const { StdinBuffer } = await pi.dependency("pi-tui");
  const buffer = new StdinBuffer();
  const input = new PassThrough();
  const feed = data => buffer.process(data);
  const end = () => input.end();
  buffer.on("data", data => input.write(data));
  // Recent readline versions also submit on Unicode line separators.
  // Keep each bracketed paste in one turn, escaping literal return glyphs.
  buffer.on("paste", text => input.write(text.replaceAll("↵", "↵↵")
    .replace(/\r\n?|[\n\u2028\u2029]/g, "↵n")
    .replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f]/g, "")));
  const lines = createInterface({ input: terminal ? input : stdin, output: stdout, terminal, prompt: "pi> " });
  if (terminal) {
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", feed).on("end", end);
    stdout.write("\x1b[?2004h");
  }
  lines.on("SIGINT", () => {
    if (session.isStreaming) void session.abort();
    else lines.close();
  });
  try {
    lines.prompt();
    status("idle", stdout);
    for await (const line of lines) {
      if (line.trim() === "/exit") break;
      if (line.trim()) {
        status("working", stdout);
        try {
          const reply = await turn(session, line.replace(/↵([↵n])/g, (_, c) => c === "n" ? "\n" : c));
          stdout.write(stripVTControlCharacters(reply).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "") + "\n");
          status("done", stdout);
        } catch {
          stdout.write("Pi 请求失败，请检查额度、模型和后端。\n");
          status("error", stdout);
        }
      }
      if (!lines.closed) lines.prompt();
    }
  } finally {
    lines.close();
    buffer.destroy();
    if (terminal) {
      stdin.off("data", feed).off("end", end).pause();
      stdin.setRawMode(false);
      stdout.write("\x1b[?2004l");
    }
  }
}

async function main(args) {
  const pi = await loadPi();
  if (args.length === 1 && args[0] === "--probe") {
    console.log(JSON.stringify({ ok: true, version: pi.sdk.VERSION }));
    return;
  }
  if (args.length !== 4) throw new Error("Invalid arguments");
  const rpc = createRpc(args);
  const config = rpc("config");
  if (config.nightly !== (args[3] === "nightly")) throw new Error("Mode mismatch");
  const settings = join(pi.sdk.getAgentDir(), "settings.json");
  const defaults = existsSync(settings) ? readJson(settings) : {};
  const runtime = await pi.sdk.ModelRuntime.create({ allowModelNetwork: false });
  const session = await openSession(pi, config, rpc, runtime, defaults);
  try {
    if (config.nightly) {
      status("working");
      await nightly(session, config, rpc);
      status("done");
    } else await interactive(pi, session);
  } finally {
    session.dispose();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.env.PI_OFFLINE = "1"; // Suppress catalog refresh and tool downloads in this process.
  const args = process.argv.slice(2);
  main(args).catch(() => {
    if (args[0] === "--probe") console.log(JSON.stringify({ ok: false }));
    else {
      status("error");
      console.error("Pi 启动或执行失败，请检查 SDK、配置、额度和后端。");
    }
    process.exitCode = 1;
  });
}
