import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createExtension } from "./index.ts";
import { loadChannelConfig } from "./config.ts";
import { fakeSharedChannel } from "../test/fake-shared-channel.ts";

const FAKE = join(import.meta.dirname, "..", "test", "fake-channel-server.ts");
const FLAKY = join(import.meta.dirname, "..", "test", "flaky-channel-server.ts");
const SHARED_CMD = join(import.meta.dirname, "..", "test", "fake-shared-command.ts");

type Handler = (event: unknown, ctx: unknown) => unknown;

type ToolDef = { name: string; execute(id: string, params: unknown): Promise<unknown> };

function fakePi(sessionId = "session-xyz", mode = "tui") {
  const handlers = new Map<string, Handler[]>();
  const sent: Array<{ msg: unknown; opts: unknown }> = [];
  const customs: Array<{ msg: unknown; opts: unknown }> = [];
  const registered: string[] = [];
  const unregistered: string[] = [];
  const tools = new Map<string, ToolDef>();
  const statuses: string[] = [];
  const emitted: Array<{ channel: string; data: any }> = [];
  const listeners = new Map<string, Array<(data: unknown) => void>>();
  const pi = {
    events: {
      emit(channel: string, data: unknown) { emitted.push({ channel, data }); },
      on(channel: string, handler: (data: unknown) => void) {
        listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
        return () => {};
      },
    },
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    sendUserMessage(content: unknown, opts: unknown) { sent.push({ msg: content, opts }); },
    sendMessage(message: unknown, opts: unknown) { customs.push({ msg: message, opts }); },
    registerTool(def: ToolDef) { registered.push(def.name); tools.set(def.name, def); },
    unregisterTool(name: string) { unregistered.push(name); tools.delete(name); },
    // Faithful to pi 0.84.4: getAllTools() reads the full _toolDefinitions
    // registry, so a tool this extension registered on a prior pass is still
    // returned here (there is no working unregisterTool to evict it). A static
    // [bash, read] would hide the reload self-collision this guards against.
    getAllTools() { return [{ name: "bash" }, { name: "read" }, ...[...tools.keys()].map((name) => ({ name }))]; },
    getActiveTools() { return ["bash", "read"]; },
    setActiveTools(_names: string[]) {},
  };
  const ctx = {
    sessionManager: { getSessionId: () => sessionId },
    ui: { setStatus: (_k: string, v?: string) => { statuses.push(v ?? ""); } },
    hasUI: mode === "tui" || mode === "rpc",
    mode,
    cwd: process.cwd(),
  };
  async function fire(event: string, payload: unknown = {}): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const h of handlers.get(event) ?? []) out.push(await h(payload, ctx));
    return out;
  }
  // What another extension emits on pi.events (pi-subagents' lifecycle).
  function bus(channel: string, data: unknown): void {
    for (const h of listeners.get(channel) ?? []) h(data);
  }
  return { pi, ctx, fire, bus, sent, customs, registered, unregistered, tools, statuses, emitted };
}

test("session_start never writes AGENT_SESSION_ID into the host environment", async () => {
  const { pi, fire } = fakePi();
  const host: NodeJS.ProcessEnv = { ...process.env, AGENT_SESSION_ID: "outer-agent" };
  createExtension(pi as never, {
    env: host,
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE] } }),
  });
  await fire("session_start", { reason: "startup" });
  assert.equal(host.AGENT_SESSION_ID, "outer-agent", "the host environment is read at spawn, never written");
  // session_start's connectAll() spawns and fully handshakes the fake server;
  // leaving it open here leaks the child process and hangs node --test.
  await fire("session_shutdown");
});

test("a server spawned at session_start is handed this session's id", async () => {
  const { pi, fire, tools } = fakePi("session-xyz");
  createExtension(pi as never, {
    env: { ...process.env },
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_ECHO_IDENTITY: "1" } } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 300));
  const tool = tools.get("fake_status");
  assert.ok(tool, "fake_status must be registered");
  const result = (await tool!.execute("call-1", {})) as { content: Array<{ text: string }> };
  assert.deepEqual(result.content, [{ type: "text", text: "identity:session-xyz" }]);
  await fire("session_shutdown");
});

test("a child session in the same process uses the parent's connections and opens none of its own", async () => {
  // pi-subagents runs a subagent as a session inside the parent's process
  // and loads a fresh instance of every extension for it. That instance must
  // not spawn a second server or open a second socket: it registers its
  // tools on the parent's connections, so its calls act as the parent, and it
  // never delivers wakes.
  const dir = mkdtempSync(join(tmpdir(), "chs-"));
  const fake = await fakeSharedChannel(join(dir, "channel.sock"));
  const spawns = join(dir, "spawns");
  const runs = join(dir, "runs");
  writeFileSync(spawns, "");
  writeFileSync(runs, "");
  const parent = fakePi("parent-session");
  const child = fakePi("child-session");
  const defs = () => ({
    stdio: { command: process.execPath, args: [FAKE], env: { FAKE_ECHO_IDENTITY: "1", FAKE_SPAWN_LOG: spawns } },
    shared: { command: process.execPath, args: [SHARED_CMD, "channel"], env: { FAKE_SOCKET: fake.path, FAKE_SHARED_RUNS: runs }, shared: true },
  });
  createExtension(parent.pi as never, { env: { ...process.env }, loadConfig: defs });
  createExtension(child.pi as never, { env: { ...process.env }, loadConfig: defs });
  try {
    await parent.fire("session_start", { reason: "startup" });
    await child.fire("session_start", { reason: "startup" });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(readFileSync(spawns, "utf-8").trim().split("\n").length, 1, "one stdio server for the process");
    assert.equal(readFileSync(runs, "utf-8").trim().split("\n").length, 1, "one --shared run for the process");
    assert.equal(fake.connections.length, 1, "one socket connection for the process");
    const childTool = child.tools.get("fake_status");
    assert.ok(childTool && child.tools.has("shared_status"), `child registered: ${child.registered.join(", ")}`);
    const c = (await childTool!.execute("c", {})) as { content: Array<{ text: string }> };
    assert.equal(c.content[0].text, "identity:parent-session", "the child's call acts as the parent session");
    assert.equal(parent.sent.length, 1, "the parent is woken by the shared channel's notification");
    assert.equal(child.sent.length, 0, "the child never delivers wakes");
    await child.fire("session_shutdown");
    const p = (await parent.tools.get("fake_status")!.execute("p", {})) as { content: Array<{ text: string }> };
    assert.equal(p.content[0].text, "identity:parent-session", "the child's shutdown leaves the parent's connections open");
  } finally {
    await child.fire("session_shutdown");
    await parent.fire("session_shutdown");
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a shared entry connects to the socket its command prints, says hello first, then gets tools and a notification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chs-"));
  const fake = await fakeSharedChannel(join(dir, "channel.sock"));
  const home = join(dir, "home");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "channels.json"), JSON.stringify({ channelServers: {
    diazo: { command: process.execPath, args: [SHARED_CMD, "channel"], env: { FAKE_SOCKET: fake.path }, shared: true },
  } }));
  const { pi, ctx, fire, tools, sent, customs } = fakePi("session-xyz");
  (ctx as { cwd: string }).cwd = dir;
  createExtension(pi as never, {
    env: { ...process.env, TMUX: "/tmp/tmux-1/default,1,0", TMUX_PANE: "%7" },
    loadConfig: (cwd) => loadChannelConfig({ home, cwd }),
  });
  try {
    await fire("session_start", { reason: "startup" });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fake.connections.length, 1);
    const [hello, first] = fake.connections[0].lines;
    assert.deepEqual(hello, {
      session: "session-xyz", cwd: dir, harness: "pi", pid: process.pid,
      tmux: "/tmp/tmux-1/default,1,0", tmux_pane: "%7",
    });
    assert.equal(first.method, "initialize", "MCP starts after the hello");
    const tool = tools.get("shared_status");
    assert.ok(tool, "the shared channel's tool is registered");
    const result = (await tool!.execute("c", {})) as { content: Array<{ text: string }> };
    assert.deepEqual(result.content, [{ type: "text", text: "shared ok" }]);
    assert.equal(sent.length, 1, "the shared channel's notification wakes the session");
    assert.match((customs[0].msg as { content: string }).content, /<channel source="diazo"/);
  } finally {
    await fire("session_shutdown");
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a shared channel that exits for a new binary: the next tool call lands on the new channel, with no 30s wait", async () => {
  // 2026-12-05: diazo 0.199.0 was installed, the shared channel finished its
  // sessions' calls and exited, and a new one listened on the same socket in
  // the same second. Every session's diazo tool calls then failed with
  // "channel client is closed" until the 30s retry reconnected; agents gave
  // up inside that window. Production retry timings: no test seam here.
  const dir = mkdtempSync(join(tmpdir(), "chs-"));
  const sock = join(dir, "channel.sock");
  const old = await fakeSharedChannel(sock);
  const { pi, ctx, fire, tools } = fakePi("session-xyz");
  (ctx as { cwd: string }).cwd = dir;
  createExtension(pi as never, {
    env: { ...process.env },
    loadConfig: () => ({
      diazo: { command: process.execPath, args: [SHARED_CMD, "channel"], env: { FAKE_SOCKET: sock }, shared: true },
    }),
  });
  let next: Awaited<ReturnType<typeof fakeSharedChannel>> | undefined;
  try {
    await fire("session_start", { reason: "startup" });
    await old.drain();
    next = await fakeSharedChannel(sock);
    await new Promise((r) => setTimeout(r, 50));
    const result = (await tools.get("shared_status")!.execute("c", {})) as { content: Array<{ text: string }> };
    assert.deepEqual(result.content, [{ type: "text", text: "shared ok" }]);
    assert.equal(next.connections.length, 1, "the call went to the new channel");
  } finally {
    await fire("session_shutdown");
    await next?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool call made while a shared channel is gone waits for it to come back instead of failing on the closed client", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chs-"));
  const sock = join(dir, "channel.sock");
  const old = await fakeSharedChannel(sock);
  const { pi, ctx, fire, tools } = fakePi("session-xyz");
  (ctx as { cwd: string }).cwd = dir;
  createExtension(pi as never, {
    env: { ...process.env },
    loadConfig: () => ({
      diazo: { command: process.execPath, args: [SHARED_CMD, "channel"], env: { FAKE_SOCKET: sock }, shared: true },
    }),
    retryBaseMs: 300,
  });
  let next: Awaited<ReturnType<typeof fakeSharedChannel>> | undefined;
  try {
    await fire("session_start", { reason: "startup" });
    await old.drain();
    // The new channel is not up yet: the immediate reconnect fails and the
    // call is made before the next retry.
    await new Promise((r) => setTimeout(r, 100));
    const call = tools.get("shared_status")!.execute("c", {});
    next = await fakeSharedChannel(sock);
    const result = (await call) as { content: Array<{ text: string }> };
    assert.deepEqual(result.content, [{ type: "text", text: "shared ok" }]);
  } finally {
    await fire("session_shutdown");
    await next?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("after a reload (session_shutdown, then a new instance's session_start in the same process) a drained shared channel reconnects the new instance", async () => {
  // Rules out a reload leaving the process's registry owned by the old,
  // shut-down instance, which would make the new one a follower of closed
  // connections.
  const dir = mkdtempSync(join(tmpdir(), "chs-"));
  const sock = join(dir, "channel.sock");
  const old = await fakeSharedChannel(sock);
  const defs = () => ({
    diazo: { command: process.execPath, args: [SHARED_CMD, "channel"], env: { FAKE_SOCKET: sock }, shared: true },
  });
  const before = fakePi("session-xyz");
  const after = fakePi("session-xyz");
  // A short retry, so this test isolates the reload from the retry's wait.
  createExtension(before.pi as never, { env: { ...process.env }, loadConfig: defs, retryBaseMs: 100 });
  let next: Awaited<ReturnType<typeof fakeSharedChannel>> | undefined;
  try {
    await before.fire("session_start", { reason: "startup" });
    await before.fire("session_shutdown", { reason: "reload" });
    createExtension(after.pi as never, { env: { ...process.env }, loadConfig: defs, retryBaseMs: 100 });
    await after.fire("session_start", { reason: "reload" });
    assert.equal(old.connections.length, 2, "the reloaded instance opened its own connection");
    await old.drain();
    next = await fakeSharedChannel(sock);
    await new Promise((r) => setTimeout(r, 400));
    const result = (await after.tools.get("shared_status")!.execute("c", {})) as { content: Array<{ text: string }> };
    assert.deepEqual(result.content, [{ type: "text", text: "shared ok" }]);
  } finally {
    await after.fire("session_shutdown");
    await before.fire("session_shutdown");
    await next?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an entry without shared still spawns its command over stdio", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chs-"));
  const spawns = join(dir, "spawns");
  writeFileSync(spawns, "");
  const home = join(dir, "home");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "channels.json"), JSON.stringify({ channelServers: {
    plain: { command: process.execPath, args: [FAKE], env: { FAKE_SPAWN_LOG: spawns } },
  } }));
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, { env: { ...process.env }, loadConfig: (cwd) => loadChannelConfig({ home, cwd }) });
  try {
    await fire("session_start", { reason: "startup" });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(readFileSync(spawns, "utf-8").trim().split("\n").length, 1, "its command was spawned");
    const result = (await tools.get("fake_status")!.execute("c", {})) as { content: Array<{ text: string }> };
    assert.deepEqual(result.content, [{ type: "text", text: "fake ok" }]);
  } finally {
    await fire("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an inbound event delivers a hidden envelope plus a visible summary line", async () => {
  const { pi, fire, sent, customs } = fakePi();
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_PUSH_AFTER_MS: "50" } } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 500));
  // The envelope rides a hidden custom message queued for the next turn —
  // pi injects the nextTurn queue before before_agent_start fires.
  assert.equal(customs.length, 1);
  const custom = customs[0].msg as { customType: string; content: string; display: boolean };
  assert.equal(custom.customType, "channel-envelope");
  assert.equal(custom.display, false);
  assert.match(custom.content, /<channel source="fake"/);
  assert.equal((customs[0].opts as { deliverAs?: string }).deliverAs, "nextTurn");
  // The visible user message is the short summary — no raw XML — and it is
  // what triggers the turn through the full prompt pipeline.
  assert.equal(sent.length, 1);
  const opts = sent[0].opts as { deliverAs?: string };
  assert.equal(opts.deliverAs, "steer");
  const text = sent[0].msg as string;
  assert.doesNotMatch(text, /<channel/);
  await fire("session_shutdown");
});

// A one-shot run (`pi -p`, `pi --mode json`) answers exactly one prompt and
// exits. A channel wake there starts a turn of its own, and pi then refuses
// the run's prompt with "Agent is already processing a prompt": a pi -p
// started in a tmux pane whose muster alias had unread mail failed every time.
// In those modes an event is not delivered as a turn; the tools stay usable.
for (const mode of ["print", "json"]) {
  test(`in ${mode} mode an inbound event starts no turn, and tools still register`, async () => {
    const { pi, fire, sent, customs, registered } = fakePi("session-xyz", mode);
    createExtension(pi as never, {
      env: {},
      loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_PUSH_AFTER_MS: "50" } } }),
    });
    await fire("session_start", { reason: "startup" });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(sent.length, 0, "no user message: it would start a turn beside the run's own prompt");
    assert.equal(customs.length, 0, "no envelope: it would ride into the run's one prompt");
    assert.ok(registered.includes("fake_status"), "the channel's tools are still available");
    await fire("session_shutdown");
  });
}

test("in rpc mode an inbound event still wakes the session", async () => {
  const { pi, fire, sent } = fakePi("session-xyz", "rpc");
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_PUSH_AFTER_MS: "50" } } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(sent.length, 1);
  await fire("session_shutdown");
});

// The coordination contract with pi-tmux-bridge (see README): mail held while
// a turn runs is announced as channels:pending, and every delivery that starts
// a turn is announced as channels:delivered. pi-tmux-bridge skips its settle
// drain on either, because this extension is already starting the turn and
// the drain would otherwise run a second, stale turn right after it.
test("mail held during a turn is announced as pending, then as delivered at the settle", async () => {
  const { pi, fire, sent, emitted } = fakePi("session-xyz");
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_PUSH_AFTER_MS: "50" } } }),
  });
  await fire("session_start", { reason: "startup" });
  await fire("agent_start");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(sent.length, 0, "held while the turn runs");
  const pending = emitted.filter((e) => e.channel === "channels:pending");
  assert.deepEqual(pending.at(-1)?.data, { sessionId: "session-xyz", count: 1 });
  assert.ok(!emitted.some((e) => e.channel === "channels:delivered"), "nothing delivered yet");

  await fire("agent_settled");
  assert.equal(sent.length, 1);
  assert.deepEqual(emitted.filter((e) => e.channel === "channels:delivered").map((e) => e.data), [{ sessionId: "session-xyz" }]);
  assert.deepEqual(emitted.filter((e) => e.channel === "channels:pending").at(-1)?.data, { sessionId: "session-xyz", count: 0 });
  await fire("session_shutdown");
});

test("a delivery while idle is announced as delivered", async () => {
  const { pi, fire, sent, emitted } = fakePi("session-xyz");
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_PUSH_AFTER_MS: "50" } } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(sent.length, 1);
  assert.deepEqual(emitted.filter((e) => e.channel === "channels:delivered").map((e) => e.data), [{ sessionId: "session-xyz" }]);
  await fire("session_shutdown");
});

test("a one-shot run delivers nothing, so it announces no delivery", async () => {
  const { pi, fire, emitted } = fakePi("session-xyz", "print");
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_PUSH_AFTER_MS: "50" } } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!emitted.some((e) => e.channel === "channels:delivered"));
  await fire("session_shutdown");
});

test("a pi without an event bus still delivers", async () => {
  const { pi, fire, sent } = fakePi("session-xyz");
  delete (pi as { events?: unknown }).events;
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_PUSH_AFTER_MS: "50" } } }),
  });
  await fire("session_start", { reason: "startup" });
  await fire("agent_start");
  await new Promise((r) => setTimeout(r, 500));
  await fire("agent_settled");
  assert.equal(sent.length, 1);
  await fire("session_shutdown");
});

test("a server's tools are registered under their own names", async () => {
  const { pi, fire, registered } = fakePi();
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE] } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(registered.includes("fake_status"), `registered: ${registered.join(", ")}`);
  await fire("session_shutdown");
});

test("before_agent_start injects the connected server's instructions", async () => {
  const { pi, fire } = fakePi();
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE] } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 300));
  const results = await fire("before_agent_start", { systemPrompt: "BASE PROMPT" });
  const returned = results.find((r): r is { systemPrompt: string } =>
    typeof r === "object" && r !== null && "systemPrompt" in r);
  assert.ok(returned, "before_agent_start must return a modified systemPrompt");
  assert.match(returned.systemPrompt, /BASE PROMPT/);
  assert.match(returned.systemPrompt, /FAKE CORE INSTRUCTIONS/);
  await fire("session_shutdown");
});

test("before_agent_start returns undefined when nothing is connected", async () => {
  const { pi, fire } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: () => ({}) });
  await fire("session_start", { reason: "startup" });
  const results = await fire("before_agent_start", { systemPrompt: "BASE PROMPT" });
  assert.deepEqual(results, [undefined]);
  await fire("session_shutdown");
});

test("session_shutdown closes connections and clears status", async () => {
  const { pi, fire, statuses } = fakePi();
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE] } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 300));
  await fire("session_shutdown");
  assert.equal(statuses.at(-1), "");
});

test("a tool still works after a resume re-registers it against a fresh connection", async () => {
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE] } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 300));
  // Simulate a resume: session_start fires again, connectAll() closes the
  // first connection's client and spawns a fresh one. A stale registration
  // guard would leave the tool's execute() bound to the now-closed client.
  await fire("session_start", { reason: "resume" });
  await new Promise((r) => setTimeout(r, 300));
  const tool = tools.get("fake_status");
  assert.ok(tool, "fake_status must still be registered after resume");
  const result = (await tool.execute("call-1", {})) as { content: Array<{ text: string }> };
  assert.deepEqual(result.content, [{ type: "text", text: "fake ok" }]);
  await fire("session_shutdown");
});

test("a reload does not self-collide: the second pass re-registers the bare name, dropping nothing", async () => {
  // The reload self-collision: pi.getAllTools() returns this extension's own
  // prior registration (no working unregisterTool in 0.84.4), so a naive
  // builtins baseline mistakes the leaked fake_status for a builtin, prefixes
  // to fake_fake_status, and after enough reloads even the prefixed name is
  // taken and the tool is dropped — with a misleading "collides with a builtin"
  // reason. The fix excludes the extension's own names from the baseline.
  const { pi, fire, tools, registered } = fakePi();
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE] } }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 300));
  // Two more reloads: without the fix, getAllTools() now reports fake_status,
  // so the second pass prefixes and the third drops the prefixed name too.
  await fire("session_start", { reason: "resume" });
  await new Promise((r) => setTimeout(r, 300));
  await fire("session_start", { reason: "resume" });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(tools.has("fake_status"), "the bare name must survive every reload");
  assert.ok(!tools.has("fake_fake_status"), "the extension must never prefix against its own prior registration");
  assert.ok(
    !registered.includes("fake_fake_status"),
    `no reload may register a self-prefixed name; registered: ${registered.join(", ")}`,
  );
  const tool = tools.get("fake_status");
  const result = (await tool!.execute("call-1", {})) as { content: Array<{ text: string }> };
  assert.deepEqual(result.content, [{ type: "text", text: "fake ok" }], "the bare tool must still work after reloads");
  await fire("session_shutdown");
});

test("a tool result with isError:true is signaled by throwing, not returned silently", async () => {
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({
      fake: { command: process.execPath, args: [FAKE], env: { FAKE_TOOL_ISERROR: "1" } },
    }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 300));
  const tool = tools.get("fake_status");
  assert.ok(tool, "fake_status must be registered");
  await assert.rejects(() => tool!.execute("call-1", {}), /FAKE TOOL ERROR TEXT/);
  await fire("session_shutdown");
});

test("a retry that lands before connectAll resolves does not have its tools dropped as stale", async () => {
  // The race F1's own fix created: `fake` fails, schedules a 50ms retry, and
  // reconnects while `slow` is still handshaking. onConnected registers
  // fake_status. Then session_start's own registerTools() runs — and if it
  // registers from connectAll's returned array (which cannot contain `fake`,
  // whose first attempt failed) instead of manager.connections(), it treats
  // fake_status as stale and unregisters it. The channel is live, its
  // instructions are injected, its events wake the agent, and its tool is gone
  // for the rest of the session with no further retry scheduled.
  const { pi, fire, tools, unregistered } = fakePi();
  const dir = mkdtempSync(join(tmpdir(), "pi-channels-race-"));
  const counterFile = join(dir, "count.txt");
  try {
    createExtension(pi as never, {
      env: {},
      loadConfig: () => ({
        fake: { command: process.execPath, args: [FLAKY], env: { FLAKY_COUNTER_FILE: counterFile } },
        // A DISTINCT tool name is essential: if both servers advertised
        // fake_status, the stale computation would never drop it and this test
        // would pass against the buggy code.
        slow: {
          command: process.execPath,
          args: [FAKE],
          env: { FAKE_INIT_DELAY_MS: "400", FAKE_TOOL_NAME: "slow_status" },
        },
      }),
      retryBaseMs: 50,
      retryMaxMs: 50,
    });
    // session_start does not resolve until `slow` finishes its 400ms handshake,
    // so the 50ms retry lands squarely inside it.
    await fire("session_start", { reason: "startup" });
    assert.ok(
      tools.has("fake_status"),
      `fake_status must survive session_start's registerTools; unregistered: ${unregistered.join(", ")}`,
    );
    assert.ok(
      !unregistered.includes("fake_status"),
      "fake_status must not be treated as stale — the retry had already registered it",
    );
    const tool = tools.get("fake_status");
    const result = (await tool!.execute("call-1", {})) as { content: Array<{ text: string }> };
    assert.deepEqual(result.content, [{ type: "text", text: "fake ok" }], "the surviving tool must still work");
  } finally {
    // In the finally, not after the assertions: a failing assertion would
    // otherwise skip it and leave the channels open, hanging the test runner.
    await fire("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a channel that reconnects via retry gets its tools re-registered (F1)", async () => {
  const { pi, fire, tools } = fakePi();
  const dir = mkdtempSync(join(tmpdir(), "pi-channels-flaky-"));
  const counterFile = join(dir, "count.txt");
  try {
    createExtension(pi as never, {
      env: {},
      loadConfig: () => ({
        fake: { command: process.execPath, args: [FLAKY], env: { FLAKY_COUNTER_FILE: counterFile } },
      }),
      retryBaseMs: 50,
      retryMaxMs: 50,
    });
    await fire("session_start", { reason: "startup" });
    // The first attempt dies mid-handshake, so session_start's own
    // registerTools() call runs with zero connections — this is the state
    // pre-fix leaves the channel in forever.
    assert.ok(!tools.has("fake_status"), "the first (failed) attempt must not have registered anything yet");
    // 50ms later the retry connects for real.
    await new Promise((r) => setTimeout(r, 500));
    const tool = tools.get("fake_status");
    assert.ok(tool, "fake_status must be registered once the retry reconnects");
    const result = (await tool!.execute("call-1", {})) as { content: Array<{ text: string }> };
    assert.deepEqual(result.content, [{ type: "text", text: "fake ok" }]);
    await fire("session_shutdown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool a server adds with tools/list_changed is registered for the session and a child session, and callable", async () => {
  const parent = fakePi("parent-session");
  const child = fakePi("child-session");
  const defs = () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_ADD_TOOL_AFTER_MS: "300" } } });
  createExtension(parent.pi as never, { env: { ...process.env }, loadConfig: defs });
  createExtension(child.pi as never, { env: { ...process.env }, loadConfig: defs });
  try {
    await parent.fire("session_start", { reason: "startup" });
    await child.fire("session_start", { reason: "startup" });
    assert.ok(!parent.tools.has("fake_added"), "not registered before the server adds it");
    await new Promise((r) => setTimeout(r, 700));
    for (const s of [parent, child]) {
      const tool = s.tools.get("fake_added");
      assert.ok(tool && s.tools.has("fake_status"), `registered: ${s.registered.join(", ")}`);
      const result = (await tool!.execute("c", {})) as { content: Array<{ text: string }> };
      assert.deepEqual(result.content, [{ type: "text", text: "fake ok" }]);
    }
  } finally {
    await child.fire("session_shutdown");
    await parent.fire("session_shutdown");
  }
});

test("a tool call that unlocks tools resolves only once the new tools are registered", async () => {
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, {
    env: { ...process.env },
    loadConfig: () => ({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_TOOL_NAME: "unlock", FAKE_UNLOCK_ON_CALL: "1" } } }),
  });
  try {
    await fire("session_start", { reason: "startup" });
    assert.ok(tools.has("unlock") && !tools.has("fake_added"));
    await tools.get("unlock")!.execute("c", {});
    assert.ok(tools.has("fake_added"), "the unlocked tool is registered when the call that unlocked it returns");
  } finally {
    await fire("session_shutdown");
  }
});

test("stale tools leave the active set and become callable again on reconnect without unregisterTool", async () => {
  const { pi, fire, tools } = fakePi();
  (pi as { unregisterTool?: unknown }).unregisterTool = undefined;
  let active = ["bash", "read", "fake_status"];
  pi.getActiveTools = () => active;
  pi.setActiveTools = (names: string[]) => { active = names; };
  let channelConfigured = true;
  createExtension(pi as never, {
    env: {},
    loadConfig: (): Record<string, import("./config.ts").ChannelServerDef> =>
      channelConfigured ? { fake: { command: process.execPath, args: [FAKE] } } : {},
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(tools.has("fake_status"));
  // Simulate a resume where the channel is no longer configured: connectAll
  // tears down the old connection and there is nothing left to register, so
  // "fake_status" is now stale.
  channelConfigured = false;
  await fire("session_start", { reason: "resume" });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(active, ["bash", "read"]);
  channelConfigured = true;
  await fire("session_start", { reason: "resume" });
  try {
    assert.deepEqual(active, ["bash", "read", "fake_status"]);
    const result = await tools.get("fake_status")!.execute("c", {}) as { content: unknown };
    assert.deepEqual(result.content, [{ type: "text", text: "fake ok" }]);
  } finally {
    await fire("session_shutdown");
  }
});

test("a registerTool failure during session_start does not block the mail gate from opening", async () => {
  const { pi, fire, sent } = fakePi();
  pi.registerTool = () => {
    throw new Error("boom: registerTool exploded");
  };
  createExtension(pi as never, {
    env: {},
    loadConfig: () => ({
      fake: { command: process.execPath, args: [FAKE], env: { FAKE_PUSH_AFTER_MS: "50" } },
    }),
  });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(sent.length, 1,
    "mail must still be delivered even though session_start's registerTool step threw");
  await fire("session_shutdown");
});

// The lifecycle reports (notifications/channels/report): an event whose meta
// carries a `report` token is reported back to its server as held, landed and
// turn_ended. The fake server answers fake_status with what it received.
async function allReportsOf(tools: Map<string, ToolDef>): Promise<Array<{ event: string }>> {
  const result = (await tools.get("fake_status")!.execute("c", {})) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0].text.replace(/^reports:/, ""));
}

// The event reports only; the activity, wakeups and waiting reports have tests of their own below.
async function reportsOf(tools: Map<string, ToolDef>): Promise<unknown[]> {
  return (await allReportsOf(tools)).filter((r) => r.event !== "activity" && r.event !== "wakeups" && r.event !== "waiting");
}

async function waitingOf(tools: Map<string, ToolDef>): Promise<unknown[]> {
  return (await allReportsOf(tools)).filter((r) => r.event === "waiting");
}

async function wakeupsOf(tools: Map<string, ToolDef>): Promise<unknown[]> {
  return (await allReportsOf(tools)).filter((r) => r.event === "wakeups");
}

async function activityOf(tools: Map<string, ToolDef>): Promise<unknown[]> {
  return (await allReportsOf(tools)).filter((r) => r.event === "activity");
}

function reportingFake(report?: string) {
  const env: Record<string, string> = { FAKE_PUSH_AFTER_MS: "50", FAKE_RECORD_REPORTS: "1" };
  if (report !== undefined) env.FAKE_PUSH_REPORT = report;
  return () => ({ fake: { command: process.execPath, args: [FAKE], env } });
}

test("an event with a report token held during a turn is reported held", async () => {
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake("t7") });
  await fire("session_start", { reason: "startup" });
  await fire("agent_start");
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(await reportsOf(tools), [{ event: "held", report: "t7" }]);
  await fire("session_shutdown");
});

test("an event is reported landed once, when its envelope is in a turn's context", async () => {
  const { pi, fire, tools, customs } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake("t7") });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(await reportsOf(tools), [], "delivered, but not yet in a turn");
  const envelope = (customs[0].msg as { content: string }).content;
  await fire("context", { messages: [{ role: "user", content: "hi" }, { role: "custom", content: envelope }] });
  // A later call in the same turn, and a later turn, still carry it.
  await fire("context", { messages: [{ role: "user", content: [{ type: "text", text: envelope }] }] });
  assert.deepEqual(await reportsOf(tools), [{ event: "landed", report: "t7" }]);
  await fire("session_shutdown");
});

test("a text-block envelope in the context also lands", async () => {
  const { pi, fire, tools, customs } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake("t7") });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 500));
  const envelope = (customs[0].msg as { content: string }).content;
  await fire("context", { messages: [{ role: "user", content: [{ type: "image" }, { type: "text", text: envelope }] }] });
  assert.deepEqual(await reportsOf(tools), [{ event: "landed", report: "t7" }]);
  await fire("session_shutdown");
});

test("agent_settled reports turn_ended once to a server whose event landed in that turn", async () => {
  const { pi, fire, tools, customs } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake("t7") });
  await fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 500));
  const envelope = (customs[0].msg as { content: string }).content;
  await fire("agent_start");
  await fire("context", { messages: [{ role: "custom", content: envelope }] });
  await fire("agent_settled");
  await fire("agent_start");
  await fire("agent_settled");
  assert.deepEqual(await reportsOf(tools), [
    { event: "landed", report: "t7" },
    { event: "turn_ended", report: "t7" },
  ]);
  await fire("session_shutdown");
});

test("an event without a report key sends no report at all", async () => {
  const { pi, fire, tools, customs } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  await fire("session_start", { reason: "startup" });
  await fire("agent_start");
  await new Promise((r) => setTimeout(r, 500));
  await fire("agent_settled");
  const envelope = (customs[0].msg as { content: string }).content;
  await fire("agent_start");
  await fire("context", { messages: [{ role: "custom", content: envelope }] });
  await fire("agent_settled");
  assert.deepEqual(await reportsOf(tools), []);
  await fire("session_shutdown");
});

// The activity report: working while a turn or a background agent runs, sent
// to every connected server when that changes and each time a server connects.
test("a server is told the session is idle when it connects at session_start", async () => {
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  try {
    await fire("session_start", { reason: "startup" });
    assert.deepEqual(await activityOf(tools), [{ event: "activity", working: false }]);
  } finally {
    await fire("session_shutdown");
  }
});

test("a turn reports working at agent_start and idle at agent_settled", async () => {
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  try {
    await fire("session_start", { reason: "startup" });
    await fire("agent_start");
    await fire("agent_settled");
    assert.deepEqual(await activityOf(tools), [
      { event: "activity", working: false },
      { event: "activity", working: true },
      { event: "activity", working: false },
    ]);
  } finally {
    await fire("session_shutdown");
  }
});

test("a background agent keeps the session working after its turn settles", async () => {
  const { pi, fire, bus, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  try {
    await fire("session_start", { reason: "startup" });
    await fire("agent_start");
    bus("subagents:started", { id: "a1", type: "worker", description: "build" });
    bus("subagents:started", { id: "a2", type: "worker", description: "test" });
    await fire("agent_settled");
    bus("subagents:completed", { id: "a1" });
    assert.deepEqual(await activityOf(tools), [
      { event: "activity", working: false },
      { event: "activity", working: true },
    ], "still working while a2 runs");
    bus("subagents:failed", { id: "a2" });
    assert.deepEqual((await activityOf(tools)).at(-1), { event: "activity", working: false });
  } finally {
    await fire("session_shutdown");
  }
});

test("a server that connects on a retry is told the current state", async () => {
  const { pi, fire, tools } = fakePi();
  const dir = mkdtempSync(join(tmpdir(), "pi-channels-activity-"));
  const counterFile = join(dir, "count.txt");
  try {
    createExtension(pi as never, {
      env: {},
      loadConfig: () => ({
        fake: { command: process.execPath, args: [FLAKY], env: { FLAKY_COUNTER_FILE: counterFile, FAKE_RECORD_REPORTS: "1" } },
      }),
      retryBaseMs: 200,
      retryMaxMs: 200,
    });
    await fire("session_start", { reason: "startup" });
    await fire("agent_start");
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(tools.has("fake_status"), "the retry connected");
    assert.deepEqual(await activityOf(tools), [{ event: "activity", working: true }]);
  } finally {
    await fire("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

// The waiting report: what the session waits on (a tool, or the provider's
// error its run stopped on), sent when it changes and each time a server
// connects.
test("a server is told the session waits on nothing when it connects", async () => {
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  try {
    await fire("session_start", { reason: "startup" });
    assert.deepEqual(await waitingOf(tools), [{ event: "waiting", waiting: {} }]);
  } finally {
    await fire("session_shutdown");
  }
});

test("a running tool is reported by its name, and cleared when it ends", async () => {
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  try {
    await fire("session_start", { reason: "startup" });
    await fire("agent_start");
    await fire("tool_execution_start", { type: "tool_execution_start", toolCallId: "c1", toolName: "request_secret", args: { name: "KEY" } });
    await fire("tool_execution_end", { type: "tool_execution_end", toolCallId: "c1", toolName: "request_secret", result: {}, isError: false });
    const reports = (await waitingOf(tools)) as Array<{ waiting: { kind?: string; name?: string; since?: string } }>;
    assert.equal(reports.length, 3);
    assert.equal(reports[1].waiting.kind, "tool");
    assert.equal(reports[1].waiting.name, "request_secret");
    assert.ok(!Number.isNaN(Date.parse(reports[1].waiting.since ?? "")));
    assert.deepEqual(reports[2], { event: "waiting", waiting: {} });
  } finally {
    await fire("session_shutdown");
  }
});

test("a run that stopped on a provider error is reported until the next run starts", async () => {
  const { pi, fire, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  try {
    await fire("session_start", { reason: "startup" });
    await fire("agent_start");
    await fire("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "usage limit reached" }] });
    await fire("agent_settled");
    await fire("agent_start");
    const reports = (await waitingOf(tools)) as Array<{ waiting: { kind?: string; message?: string } }>;
    assert.equal(reports.length, 3);
    assert.equal(reports[1].waiting.kind, "provider-error");
    assert.equal(reports[1].waiting.message, "usage limit reached");
    assert.deepEqual(reports[2], { event: "waiting", waiting: {} });
  } finally {
    await fire("session_shutdown");
  }
});

// The wakeups report: the session's pending wake-ups, as pi-wakeup announces
// them on pi.events, sent to every connected server when they change and each
// time a server connects. Only fire_at goes out.
const WAKE = { fire_at: "2026-12-06T18:10:00Z", reason: "CI" };

test("a server is told the session's wake-ups when it connects, and again when they change", async () => {
  const { pi, fire, bus, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  try {
    await fire("session_start", { reason: "startup" });
    bus("wakeup:pending", { sessionId: "session-xyz", wakeups: [WAKE] });
    bus("wakeup:pending", { sessionId: "session-xyz", wakeups: [WAKE] });
    bus("wakeup:pending", { sessionId: "session-xyz", wakeups: [] });
    assert.deepEqual(await wakeupsOf(tools), [
      { event: "wakeups", wakeups: [] },
      { event: "wakeups", wakeups: [{ fire_at: "2026-12-06T18:10:00Z" }] },
      { event: "wakeups", wakeups: [] },
    ], "an unchanged set is not sent again");
  } finally {
    await fire("session_shutdown");
  }
});

test("wake-ups announced before session_start are sent when the server connects", async () => {
  const { pi, fire, bus, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  try {
    bus("wakeup:pending", { sessionId: "session-xyz", wakeups: [WAKE] });
    await fire("session_start", { reason: "startup" });
    assert.deepEqual(await wakeupsOf(tools), [
      { event: "wakeups", wakeups: [{ fire_at: "2026-12-06T18:10:00Z" }] },
    ]);
  } finally {
    await fire("session_shutdown");
  }
});

test("another session's wake-ups are ignored", async () => {
  const { pi, fire, bus, tools } = fakePi();
  createExtension(pi as never, { env: {}, loadConfig: reportingFake() });
  try {
    await fire("session_start", { reason: "startup" });
    bus("wakeup:pending", { sessionId: "child-session", wakeups: [WAKE] });
    bus("wakeup:pending", { wakeups: [WAKE] });
    assert.deepEqual(await wakeupsOf(tools), [{ event: "wakeups", wakeups: [] }]);
  } finally {
    await fire("session_shutdown");
  }
});

test("a server that connects on a retry is told the current wake-ups", async () => {
  const { pi, fire, bus, tools } = fakePi();
  const dir = mkdtempSync(join(tmpdir(), "pi-channels-wakeups-"));
  const counterFile = join(dir, "count.txt");
  try {
    createExtension(pi as never, {
      env: {},
      loadConfig: () => ({
        fake: { command: process.execPath, args: [FLAKY], env: { FLAKY_COUNTER_FILE: counterFile, FAKE_RECORD_REPORTS: "1" } },
      }),
      retryBaseMs: 200,
      retryMaxMs: 200,
    });
    await fire("session_start", { reason: "startup" });
    bus("wakeup:pending", { sessionId: "session-xyz", wakeups: [WAKE] });
    await new Promise((r) => setTimeout(r, 800));
    assert.ok(tools.has("fake_status"), "the retry connected");
    assert.deepEqual(await wakeupsOf(tools), [
      { event: "wakeups", wakeups: [{ fire_at: "2026-12-06T18:10:00Z" }] },
    ]);
  } finally {
    await fire("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});
