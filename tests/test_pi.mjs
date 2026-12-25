import assert from "node:assert/strict";
import { test } from "node:test";
import { posix, resolve, win32 } from "node:path";
import { createRpc, toolNames } from "../mods/swarm/pi-adapter.mjs";
import { PassThrough } from "node:stream";
import { installationRoots, interactive, loadPi, openSession, nightly, turn } from "../mods/swarm/pi-host.mjs";

process.env.PI_OFFLINE = "1";
const pi = await loadPi();
const ai = await pi.dependency("pi-ai");

test("managed, npm shims and symlinks resolve on Windows and POSIX", () => {
  const pkg = "@earendil-works/pi-coding-agent";
  for (const paths of [win32, posix]) {
    const prefix = paths === win32 ? "X:/example prefix" : "/example prefix";
    const bin = paths.join(prefix, "bin");
    const roots = [...installationRoots(bin, paths, () => "1.10.0")];
    assert.equal(roots[0], paths.join(prefix, "install/releases/1.10.0/node_modules", pkg));
    assert.ok(roots.includes(paths.join(bin, "node_modules", pkg)));
    const linked = paths.join(prefix, "lib/node_modules", pkg);
    assert.ok(roots.includes(linked));
    const target = paths.join(linked, "dist/bundle");
    assert.ok([...installationRoots(target, paths, () => "")].includes(linked));
    assert.equal([...installationRoots(bin, paths, () => "../bad")].length, 2);
  }
});

async function fixture(t, responses, budget, options = {}) {
  const runtime = await pi.sdk.ModelRuntime.create({
    credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
    modelsStore: new ai.InMemoryModelsStore(), refreshOnCreate: false,
  });
  const fake = ai.fauxProvider({ tokensPerSecond: 100000 });
  runtime.registerNativeProvider(fake.provider);
  fake.setResponses(responses);
  const model = fake.getModel();
  const config = { provider: model.provider, model: model.id, tools: [], nightly: false, ...options };
  const calls = [];
  const rpc = (op, payload) => {
    calls.push([op, payload]);
    if (op === "charge") return typeof budget === "function" ? budget() : { allowed: budget-- > 0 };
    return {};
  };
  const session = await openSession(pi, config, rpc, runtime);
  t.after(() => session.dispose());
  return { session, config, rpc, calls, state: fake.state };
}

test("RPC uses fixed argv and JSON stdin, fails closed", () => {
  const args = [resolve("python interpreter"), resolve("swarm.py"), "s1", "worker"];
  const payload = { action: "post", body: "中文 & $()\n" };
  const rpc = createRpc(args, (exe, argv, options) => {
    assert.equal(exe, args[0]);
    assert.deepEqual(argv, ["-X", "utf8", "-B", args[1], "pi-rpc", "--swarm", "s1", "--name", "worker", "--op", "board"]);
    assert.equal(options.shell, false);
    assert.deepEqual(JSON.parse(options.input), payload);
    return { status: 0, stdout: '{"ok":true,"data":{}}' };
  });
  assert.deepEqual(rpc("board", payload), {});
  for (const stdout of ["bad", '{"ok":false}', '{"ok":true}']) {
    assert.throws(() => createRpc(args, () => ({ status: 0, stdout }))("charge"), /RPC failed/);
  }
});

test("only mapped capabilities are active", async t => {
  const tools = ["read", "edit", "write", "search", "shell", "mcp", "*"];
  const { session, config } = await fixture(t, [], 0, { tools });
  assert.deepEqual(new Set(session.getActiveToolNames()), new Set(toolNames(config)));
  assert.deepEqual(toolNames(config, "win32"), ["read", "edit", "write", "grep", "find", "ls", "powershell", "swarm_board"]);
  assert.ok(toolNames(config, "linux").includes("bash"));
});

test("board kwargs survive Pi validation and tool telemetry is minimal", async t => {
  const payload = { action: "post", body: "hello", kind: "context" };
  const { session, calls, state } = await fixture(t, [
    ai.fauxAssistantMessage(ai.fauxToolCall("swarm_board", payload), { stopReason: "toolUse" }),
    ai.fauxAssistantMessage("done"),
  ], 2);
  assert.equal(await turn(session, "post"), "done");
  assert.equal(state.callCount, 2);
  assert.deepEqual(calls, [["charge", undefined], ["board", payload],
    ["tool", { tool: "swarm_board", ok: true }], ["charge", undefined]]);
});

test("denied tool continuation never reaches provider", async t => {
  const { session, calls, state } = await fixture(t, [
    ai.fauxAssistantMessage(ai.fauxToolCall("swarm_board", { action: "invalid" }), { stopReason: "toolUse" }),
    ai.fauxAssistantMessage("unreachable"),
  ], 1);
  await assert.rejects(turn(session, "check"));
  assert.equal(state.callCount, 1);
  assert.equal(calls.filter(([op]) => op === "charge").length, 2);
  assert.ok(!calls.some(([op]) => op === "board"));
});

test("nightly returns final text without tools", async t => {
  const f = await fixture(t, [ai.fauxAssistantMessage("summary")], 1,
    { nightly: true, tools: ["shell"], prompt: "summarize" });
  assert.deepEqual(f.session.getActiveToolNames(), []);
  assert.deepEqual(f.session.getAllTools(), []);
  await nightly(f.session, f.config, f.rpc);
  assert.deepEqual(f.calls, [["charge", undefined], ["finish", { summary: "summary" }]]);
});

test("denied nightly cannot finish or invoke a model", async t => {
  const f = await fixture(t, [ai.fauxAssistantMessage("unreachable")], 0,
    { nightly: true, prompt: "summarize" });
  await assert.rejects(nightly(f.session, f.config, f.rpc));
  assert.deepEqual(f.calls, [["charge", undefined]]);
  assert.equal(f.state.callCount, 0);
});

test("charge failure, denial and non-boolean responses block provider", async t => {
  for (const budget of [0, () => ({ allowed: "true" }), () => { throw new Error("offline"); }]) {
    const f = await fixture(t, [ai.fauxAssistantMessage("unreachable")], budget);
    await assert.rejects(turn(f.session, "check"));
    assert.equal(f.state.callCount, 0);
    assert.equal(f.calls.length, 1);
  }
});

test("manual compaction shares the charge gate", async t => {
  const f = await fixture(t, [ai.fauxAssistantMessage("ok"), ai.fauxAssistantMessage("ok"), ai.fauxAssistantMessage("unreachable")], 2);
  await turn(f.session, "hello");
  await turn(f.session, "again");
  f.session.settingsManager.getCompactionKeepRecentTokens = () => 1;
  await assert.rejects(f.session.compact(), /budget denied/);
  assert.equal(f.state.callCount, 2);
  assert.equal(f.calls.length, 3);
});

test("interactive waits for a full hc paste and emits one Herdr turn", async t => {
  let request;
  const f = await fixture(t, [context => {
    request = JSON.stringify(context);
    return ai.fauxAssistantMessage("received");
  }], 1);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = enabled => { stdin.isRaw = enabled; };
  let output = "";
  stdout.on("data", chunk => {
    output += chunk;
    if (chunk.toString().includes("state=idle")) {
      assert.deepEqual(f.calls, []);
      setImmediate(() => {
        stdin.write("\x1b[200~第一行\r\n");
        stdin.end("第二行\u2028第三行↵n\x1b[201~\r");
      });
    }
  });
  await interactive(pi, f.session, { stdin, stdout });
  assert.equal(stdin.isRaw, false);
  assert.equal(f.state.callCount, 1);
  const user = f.session.messages.find(m => m.role === "user");
  assert.equal(typeof user.content === "string" ? user.content : user.content[0].text, "第一行\n第二行\n第三行↵n");
  assert.deepEqual(output.match(/state=\w+:app=pi/g),
    ["state=idle:app=pi", "state=working:app=pi", "state=done:app=pi"]);
  assert.ok(output.includes("received"));
  assert.ok(request.includes("Herdr Swarm member"));
  assert.ok(!request.includes(process.cwd().replaceAll("\\", "/")));
});
