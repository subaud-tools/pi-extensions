import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { ConnectionManager } from "./connection.ts";
import type { Connection } from "./connection.ts";
import { fakeSharedChannel } from "../test/fake-shared-channel.ts";
import type { ChannelEvent } from "./envelope.ts";

const FAKE = join(import.meta.dirname, "..", "test", "fake-channel-server.ts");
const FLAKY = join(import.meta.dirname, "..", "test", "flaky-channel-server.ts");
const SHARED_CMD = join(import.meta.dirname, "..", "test", "fake-shared-command.ts");

async function identityOf(conn: { client: { request(m: string, p: unknown): Promise<unknown> } }): Promise<string> {
  const result = (await conn.client.request("tools/call", { name: "fake_status", arguments: {} })) as {
    content: Array<{ text: string }>;
  };
  return result.content[0].text;
}

function manager(overrides: {
  retryBaseMs?: number;
  retryMaxMs?: number;
  env?: NodeJS.ProcessEnv;
  onToolsChanged?: (connections: Connection[]) => void;
} = {}) {
  const events: ChannelEvent[] = [];
  const statuses: string[] = [];
  const logs: string[] = [];
  const mgr = new ConnectionManager({
    onEvent: (e) => events.push(e),
    onStatus: (s) => statuses.push(s),
    log: (m) => logs.push(m),
    ...overrides,
  });
  return { mgr, events, statuses, logs };
}

test("connects a server declaring the channel capability and captures instructions and tools", async () => {
  const { mgr } = manager();
  const conns = await mgr.connectAll({ fake: { command: process.execPath, args: [FAKE] } });
  assert.equal(conns.length, 1);
  assert.equal(conns[0].name, "fake");
  assert.equal(conns[0].instructions, "FAKE CORE INSTRUCTIONS");
  assert.equal(conns[0].tools.length, 1);
  assert.equal(conns[0].tools[0].name, "fake_status");
  await mgr.closeAll();
});

test("rejects a server that does not declare the capability", async () => {
  const { mgr, logs } = manager();
  const conns = await mgr.connectAll({
    nope: { command: process.execPath, args: [FAKE], env: { FAKE_NO_CAPABILITY: "1" } },
  });
  assert.equal(conns.length, 0);
  assert.ok(logs.some((l) => /capability/i.test(l)), `expected a capability log, got: ${logs.join(" | ")}`);
  // Capability rejection is a permanent incompatibility, not a transient
  // fault — it must never be retried.
  assert.ok(!logs.some((l) => /retry|retrying/i.test(l)), `expected no retry log, got: ${logs.join(" | ")}`);
  await mgr.closeAll();
});

test("a missing binary is reported, not thrown, and is retried", async () => {
  const { mgr, logs } = manager();
  const conns = await mgr.connectAll({ ghost: { command: "definitely-not-a-real-binary-xyz" } });
  assert.equal(conns.length, 0);
  assert.ok(logs.some((l) => /ghost/.test(l)));
  assert.ok(logs.some((l) => /retry|retrying/i.test(l)), `expected a retry log, got: ${logs.join(" | ")}`);
  await mgr.closeAll();
});

test("an inbound channel notification reaches onEvent tagged with its source", async () => {
  const { mgr, events } = manager();
  await mgr.connectAll({
    fake: { command: process.execPath, args: [FAKE], env: { FAKE_PUSH_AFTER_MS: "50" } },
  });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(events.length, 1);
  assert.equal(events[0].source, "fake");
  assert.match(events[0].content, /something happened/);
  assert.equal(events[0].meta.intent, "fyi");
  await mgr.closeAll();
});

test("notifications other than the channel notification are ignored", async () => {
  const { mgr, events } = manager();
  const conns = await mgr.connectAll({ fake: { command: process.execPath, args: [FAKE] } });
  conns[0].client.notify("notifications/unrelated", { x: 1 });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(events.length, 0);
  await mgr.closeAll();
});

test("closeAll is idempotent and leaves no connections", async () => {
  const { mgr } = manager();
  await mgr.connectAll({ fake: { command: process.execPath, args: [FAKE] } });
  await mgr.closeAll();
  await mgr.closeAll();
  assert.equal(mgr.connections().length, 0);
});

test("connectAll after a previous connect replaces rather than duplicates", async () => {
  const { mgr } = manager();
  await mgr.connectAll({ fake: { command: process.execPath, args: [FAKE] } });
  await mgr.connectAll({ fake: { command: process.execPath, args: [FAKE] } });
  assert.equal(mgr.connections().length, 1);
  await mgr.closeAll();
});

test("a child that dies mid-handshake is not accepted, reports unhealthy, is retried, and connectAll returns promptly", async () => {
  const { mgr, logs, statuses } = manager();
  const start = Date.now();
  // This process spawns successfully but exits immediately without ever
  // reading stdin or writing a response — a deterministic way to die before
  // `initialize` can complete, without racing a timer against a fixture.
  const conns = await mgr.connectAll({
    dead: { command: process.execPath, args: ["-e", "process.exit(1)"] },
  });
  const elapsed = Date.now() - start;
  assert.equal(conns.length, 0);
  assert.equal(mgr.connections().length, 0);
  assert.ok(logs.some((l) => /handshake/i.test(l)), `expected a mid-handshake log, got: ${logs.join(" | ")}`);
  assert.ok(logs.some((l) => /retry|retrying/i.test(l)), `expected a retry log, got: ${logs.join(" | ")}`);
  assert.ok(statuses.some((s) => /DEGRADED/.test(s)), `expected a DEGRADED status, got: ${statuses.join(" | ")}`);
  assert.ok(elapsed < 5000, `connectAll took ${elapsed}ms — it must not stall on the JSON-RPC 30s timeout`);
  await mgr.closeAll();
});

test("a channel that dies after connecting is marked degraded and a retry is scheduled", async () => {
  const { mgr, logs, statuses } = manager();
  const conns = await mgr.connectAll({
    fake: { command: process.execPath, args: [FAKE], env: { FAKE_EXIT_AFTER_MS: "50" } },
  });
  assert.equal(conns.length, 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(mgr.connections().length, 0);
  assert.ok(statuses.some((s) => /DEGRADED/.test(s)), `expected a DEGRADED status, got: ${statuses.join(" | ")}`);
  assert.ok(logs.some((l) => /retrying/i.test(l)), `expected a retry log, got: ${logs.join(" | ")}`);
  await mgr.closeAll();
});

test("closeAll while a connect is mid-handshake kills the pending child promptly and it never becomes live", async () => {
  const { mgr } = manager();
  // Never responds to initialize and never exits on its own — the only way
  // this settles is if closeAll() actively kills it.
  const connectPromise = mgr.connectAll({
    hang: { command: process.execPath, args: ["-e", "setTimeout(() => {}, 60000)"] },
  });
  await new Promise((r) => setTimeout(r, 150));
  const start = Date.now();
  await mgr.closeAll();
  const conns = await connectPromise;
  const elapsed = Date.now() - start;
  assert.equal(conns.length, 0);
  assert.equal(mgr.connections().length, 0);
  assert.ok(elapsed < 5000, `closeAll + settle took ${elapsed}ms — the pending child must be killed, not waited out`);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("closeAll kills a child that ignores SIGTERM, and it exits promptly", async () => {
  const { mgr, logs } = manager();
  // A real muster channel process ignores SIGTERM outright — only SIGKILL
  // ends it. Without the escalation in killChild(), this child (and the
  // real one) survives closeAll() as an orphan, holding its stdio pipes
  // open and hanging the process that spawned it.
  await mgr.connectAll({
    stubborn: { command: process.execPath, args: [FAKE], env: { FAKE_IGNORE_SIGTERM: "1" } },
  });
  const pidLine = logs.find((l) => l.includes("PID:"));
  assert.ok(pidLine, `expected the fake server to report its pid, got: ${logs.join(" | ")}`);
  const pid = Number(pidLine.split("PID:")[1]);
  assert.ok(isAlive(pid), `expected pid ${pid} to be alive before closeAll()`);

  const start = Date.now();
  await mgr.closeAll();
  while (isAlive(pid)) {
    assert.ok(Date.now() - start < 2000, `pid ${pid} is still alive ${Date.now() - start}ms after closeAll()`);
    await new Promise((r) => setTimeout(r, 20));
  }
});

test("connections() is ordered by configured server order, not handshake completion order (F4)", async () => {
  const { mgr } = manager();
  // "slow" is listed first in the config but will finish its handshake
  // later — a fake server has no artificial handshake delay knob, so this
  // relies on "fast" being pushed a channel event to prove genuine liveness,
  // while ordering itself is asserted purely from `defs` key order.
  await mgr.connectAll({
    zeta: { command: process.execPath, args: [FAKE] },
    alpha: { command: process.execPath, args: [FAKE] },
    mid: { command: process.execPath, args: [FAKE] },
  });
  const names = mgr.connections().map((c) => c.name);
  assert.deepEqual(names, ["zeta", "alpha", "mid"], `expected configured order, got: ${names.join(", ")}`);
  await mgr.closeAll();
});

test("a live stream error is logged rather than silently swallowed (F3)", async () => {
  const { mgr, logs } = manager();
  const conns = await mgr.connectAll({ fake: { command: process.execPath, args: [FAKE] } });
  const entry = (mgr as unknown as { live: Map<string, { transport: { stdout: NodeJS.ReadableStream } }> }).live.get(
    "fake",
  );
  assert.ok(entry, "fake must be live");
  entry!.transport.stdout.emit("error", new Error("EPIPE synthetic"));
  assert.ok(
    logs.some((l) => /stdout error/i.test(l) && /EPIPE synthetic/.test(l)),
    `expected a logged stdout error, got: ${logs.join(" | ")}`,
  );
  assert.equal(conns.length, 1);
  await mgr.closeAll();
});

test("a retry that reconnects fires onConnected with the up-to-date connection list (F1)", async () => {
  const events: ChannelEvent[] = [];
  const statuses: string[] = [];
  const logs: string[] = [];
  const onConnectedCalls: string[][] = [];
  const mgr = new ConnectionManager({
    onEvent: (e) => events.push(e),
    onStatus: (s) => statuses.push(s),
    log: (m) => logs.push(m),
    onConnected: (conns) => onConnectedCalls.push(conns.map((c) => c.name)),
    retryBaseMs: 40,
    retryMaxMs: 40,
  });
  // A process that spawns and exits immediately without responding to
  // initialize: a deterministic mid-handshake death on the *first* attempt.
  // The retry's own connectOne (same command/args) will hit the same fate
  // every time with this fixture, so instead swap the def in place before
  // the retry fires: scheduleRetry reads `this.defs[name]` fresh each time,
  // so mutating the manager's stored def changes what the retry spawns.
  const conns = await mgr.connectAll({ flaky: { command: process.execPath, args: ["-e", "process.exit(1)"] } });
  assert.equal(conns.length, 0);
  (mgr as unknown as { defs: Record<string, unknown> }).defs.flaky = { command: process.execPath, args: [FAKE] };
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(onConnectedCalls.length > 0, "onConnected must fire once the retry connects");
  assert.deepEqual(onConnectedCalls.at(-1), ["flaky"]);
  assert.equal(mgr.connections().length, 1);
  await mgr.closeAll();
});

test("an unexpected rejection from a retry's connectOne is caught, not left unhandled (F7)", async () => {
  const { mgr, logs } = manager({ retryBaseMs: 40, retryMaxMs: 40 });
  await mgr.connectAll({ ghost: { command: "definitely-not-a-real-binary-xyz" } });

  // Force the retry's own connectOne to throw, simulating an unexpected
  // failure inside handshake (e.g. child.kill() EPERM) rather than one of
  // connectOne's normal resolve-to-undefined error paths.
  const patched = mgr as unknown as { connectOne: (...args: unknown[]) => Promise<unknown> };
  patched.connectOne = async () => {
    throw new Error("synthetic handshake throw");
  };

  let unhandled: unknown;
  const onUnhandled = (reason: unknown) => { unhandled = reason; };
  process.once("unhandledRejection", onUnhandled);
  await new Promise((r) => setTimeout(r, 250));
  process.removeListener("unhandledRejection", onUnhandled);

  assert.equal(unhandled, undefined, `expected no unhandled rejection, got: ${String(unhandled)}`);
  assert.ok(
    logs.some((l) => /retry attempt failed/.test(l) && /synthetic handshake throw/.test(l)),
    `expected a logged retry failure, got: ${logs.join(" | ")}`,
  );
  await mgr.closeAll();
});

test("closing a connection twice in the same tick does not stack kill timers or exit listeners (F11)", async () => {
  const { mgr, logs } = manager();
  const conns = await mgr.connectAll({
    stubborn3: { command: process.execPath, args: [FAKE], env: { FAKE_IGNORE_SIGTERM: "1" } },
  });
  const pidLine = logs.find((l) => l.includes("PID:"));
  assert.ok(pidLine, `expected the fake server to report its pid, got: ${logs.join(" | ")}`);
  const pid = Number(pidLine.split("PID:")[1]);
  assert.ok(isAlive(pid), `expected pid ${pid} to be alive before close()`);

  const start = Date.now();
  conns[0].close();
  conns[0].close(); // same tick: must not register a second SIGKILL timer / exit listener
  while (isAlive(pid)) {
    assert.ok(Date.now() - start < 2000, `pid ${pid} is still alive ${Date.now() - start}ms after double close()`);
    await new Promise((r) => setTimeout(r, 20));
  }
});

test("two concurrent connectAll calls do not interleave — the second supersedes the first cleanly", async () => {
  const { mgr } = manager();
  const p1 = mgr.connectAll({ a: { command: process.execPath, args: [FAKE] } });
  const p2 = mgr.connectAll({ b: { command: process.execPath, args: [FAKE] } });
  const [r1, r2] = await Promise.all([p1, p2]);

  // Both calls settle successfully (the first is superseded, not aborted),
  // but they must run one after the other — never interleaved.
  assert.equal(r1.length, 1);
  assert.equal(r1[0].name, "a");
  assert.equal(r2.length, 1);
  assert.equal(r2[0].name, "b");

  // The surviving live state must match the second call's defs exactly —
  // not a mix of both, and not zero connections.
  const conns = mgr.connections();
  assert.equal(conns.length, 1, `expected exactly one live connection, got: ${conns.map((c) => c.name).join(", ")}`);
  assert.equal(conns[0].name, "b");

  await mgr.closeAll();
});

test("a server is spawned with the session id passed to connectAll", async () => {
  const { mgr } = manager({ env: { ...process.env } });
  try {
    const conns = await mgr.connectAll(
      { fake: { command: process.execPath, args: [FAKE], env: { FAKE_ECHO_IDENTITY: "1" } } },
      "sess-1",
    );
    assert.equal(conns.length, 1);
    assert.equal(await identityOf(conns[0]), "identity:sess-1");
  } finally {
    await mgr.closeAll();
  }
});

test("with no session id, a stale AGENT_SESSION_ID in the base env is stripped, not inherited", async () => {
  const { mgr } = manager({ env: { ...process.env, AGENT_SESSION_ID: "stale-outer" } });
  try {
    const conns = await mgr.connectAll({
      fake: { command: process.execPath, args: [FAKE], env: { FAKE_ECHO_IDENTITY: "1" } },
    });
    assert.equal(await identityOf(conns[0]), "identity:unset");
  } finally {
    await mgr.closeAll();
  }
});

test("a server definition's env overrides the injected session id", async () => {
  const { mgr } = manager({ env: { ...process.env } });
  try {
    const conns = await mgr.connectAll(
      { fake: { command: process.execPath, args: [FAKE], env: { FAKE_ECHO_IDENTITY: "1", AGENT_SESSION_ID: "pinned" } } },
      "sess-1",
    );
    assert.equal(await identityOf(conns[0]), "identity:pinned");
  } finally {
    await mgr.closeAll();
  }
});

test("connectAll never writes the base environment", async () => {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.AGENT_SESSION_ID;
  const { mgr } = manager({ env: base });
  try {
    await mgr.connectAll({ fake: { command: process.execPath, args: [FAKE] } }, "sess-1");
    assert.equal(base.AGENT_SESSION_ID, undefined, "the manager must not stamp identity into the environment it was given");
  } finally {
    await mgr.closeAll();
  }
});

test("a retry respawns with the id captured for its generation, even if the base env changed meanwhile", async () => {
  const base: NodeJS.ProcessEnv = { ...process.env };
  const { mgr } = manager({ env: base, retryBaseMs: 50, retryMaxMs: 50 });
  const dir = mkdtempSync(join(tmpdir(), "pi-channels-identity-retry-"));
  const counterFile = join(dir, "count.txt");
  try {
    const first = await mgr.connectAll(
      { fake: { command: process.execPath, args: [FLAKY], env: { FLAKY_COUNTER_FILE: counterFile, FAKE_ECHO_IDENTITY: "1" } } },
      "sess-1",
    );
    assert.equal(first.length, 0, "the flaky server dies on its first attempt");
    // The pollution shape: something else writes the shared environment
    // after the first spawn. The retry must not read it.
    base.AGENT_SESSION_ID = "polluted-by-a-child";
    await new Promise((r) => setTimeout(r, 500));
    const conns = mgr.connections();
    assert.equal(conns.length, 1, "the retry must have reconnected");
    assert.equal(await identityOf(conns[0]), "identity:sess-1");
  } finally {
    await mgr.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("closeAll clears the session id, so a later connectAll without one spawns unowned", async () => {
  const { mgr } = manager({ env: { ...process.env } });
  try {
    await mgr.connectAll({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_ECHO_IDENTITY: "1" } } }, "sess-1");
    await mgr.closeAll();
    const conns = await mgr.connectAll({ fake: { command: process.execPath, args: [FAKE], env: { FAKE_ECHO_IDENTITY: "1" } } });
    assert.equal(await identityOf(conns[0]), "identity:unset");
  } finally {
    await mgr.closeAll();
  }
});

test("report sends notifications/channels/report to the named server only", async () => {
  const { mgr, logs } = manager();
  const env = { FAKE_RECORD_REPORTS: "1" };
  const conns = await mgr.connectAll({
    diazo: { command: process.execPath, args: [FAKE], env },
    other: { command: process.execPath, args: [FAKE], env },
  });
  mgr.report("diazo", { event: "landed", report: "t7" });
  mgr.report("nobody", { event: "held", report: "t1" });
  const text = async (name: string) => identityOf(conns.find((c) => c.name === name)!);
  assert.equal(await text("diazo"), `reports:[{"event":"landed","report":"t7"}]`);
  assert.equal(await text("other"), "reports:[]");
  assert.ok(logs.some((l) => /nobody/.test(l)), `a report to a server that is not live is logged, got: ${logs.join(" | ")}`);
  await mgr.closeAll();
});

test("a server that sends tools/list_changed has its tools listed again and onToolsChanged fires", async () => {
  const changed: string[][] = [];
  const { mgr } = manager({
    onToolsChanged: (conns) => changed.push(conns.flatMap((c) => c.tools.map((t) => `${c.name}:${t.name}`))),
  });
  try {
    await mgr.connectAll({
      fake: { command: process.execPath, args: [FAKE], env: { FAKE_ADD_TOOL_AFTER_MS: "50" } },
      other: { command: process.execPath, args: [FAKE] },
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(mgr.connections().find((c) => c.name === "fake")!.tools.map((t) => t.name), ["fake_status", "fake_added"]);
    assert.deepEqual(changed, [["fake:fake_status", "fake:fake_added", "other:fake_status"]]);
  } finally {
    await mgr.closeAll();
  }
});

test("a shared channel that closes the connection during tools/list is not taken as live, and is reconnected with its tools", async () => {
  // A shared channel exiting for a new binary can close a connection between
  // initialize and the tools/list answer. That connection must not go live
  // with no tools and no retry: it goes through the retry like any other end.
  const dir = mkdtempSync(join(tmpdir(), "chs-"));
  const fake = await fakeSharedChannel(join(dir, "channel.sock"), "shared_status", { dropFirstListing: true });
  const { mgr } = manager({ retryBaseMs: 50, retryMaxMs: 50 });
  try {
    await mgr.connectAll({
      shared: { command: process.execPath, args: [SHARED_CMD, "channel"], env: { FAKE_SOCKET: fake.path }, shared: true },
    }, "sid", dir);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(fake.connections.length, 2, "it reconnected after the dropped connection");
    const conns = mgr.connections();
    assert.equal(conns.length, 1);
    assert.deepEqual(conns[0].tools.map((t) => t.name), ["shared_status"]);
  } finally {
    await mgr.closeAll();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a shared channel that keeps closing live connections is reconnected at once only once per retry base", async () => {
  // A shared channel closing a live connection is reconnected at once (it is
  // exiting for a new binary). One that does it every time must not become a
  // reconnect loop: after one immediate reconnect it waits out the backoff.
  const dir = mkdtempSync(join(tmpdir(), "chs-"));
  const fake = await fakeSharedChannel(join(dir, "channel.sock"), "shared_status", { dropEveryConnection: true });
  const { mgr, logs } = manager({ retryBaseMs: 2_000, retryMaxMs: 2_000 });
  try {
    await mgr.connectAll({
      shared: { command: process.execPath, args: [SHARED_CMD, "channel"], env: { FAKE_SOCKET: fake.path }, shared: true },
    }, "sid", dir);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(fake.connections.length, 2, `the first connection and one immediate reconnect; logs: ${logs.join(" | ")}`);
    assert.ok(logs.some((l) => /retrying in 2s/.test(l)), `the second close waits out the backoff; logs: ${logs.join(" | ")}`);
  } finally {
    await mgr.closeAll();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
