import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWakeup } from "./index.ts";
import type { Deps } from "./index.ts";

type Timer = { fn: () => void; ms: number; cancelled: boolean };
type Interval = { fn: () => void; ms: number; cancelled: boolean };
type TmuxCall = { socket: string; args: string[] };
type WidgetCall = { key: string; lines: string[] | undefined };

function harness(
  opts: {
    idle?: boolean;
    sendThrows?: boolean;
    idleThrows?: boolean;
    // Countdown display knobs. By default no tmux env -> widget mode.
    env?: NodeJS.ProcessEnv;
    // The tmux status-left / status-right the mode decision reads.
    statusLeft?: string;
    statusRight?: string;
    // Make a tmux call or setWidget throw, to prove containment.
    tmuxThrows?: boolean;
    widgetThrows?: boolean;
    // The session_start event (a reload re-arms handed-over wakeups) and clock.
    startEvent?: unknown;
    nowMs?: number;
    // Where the pending-wakeups file goes; a fresh temp dir by default so no
    // test writes to the real ~/.local/state.
    stateDir?: string;
    sessionId?: string;
    // Make pi.events.emit throw, to prove containment.
    emitThrows?: boolean;
  } = {},
) {
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), "pi-wakeup-test-"));
  const idle = opts.idle ?? true;
  const tools = new Map<string, any>();
  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => void>();
  const sent: Array<{ msg: any; opts: any }> = [];
  // Resolvers waiting for the next delivered message (a wait wakes on a real
  // process exit, so a test awaits it rather than firing a timer).
  const sendWaiters: Array<() => void> = [];
  const entries: Array<{ type: string; data: any }> = [];
  const notifies: Array<{ text: string; level: string }> = [];
  const timers: Timer[] = [];
  const intervals: Interval[] = [];
  const tmuxCalls: TmuxCall[] = [];
  const widgetCalls: WidgetCall[] = [];
  const emitted: Array<{ channel: string; data: any }> = [];

  const ctx = {
    sessionManager: { getSessionId: () => opts.sessionId ?? "sess-1" },
    isIdle: () => {
      if (opts.idleThrows) throw new Error("stale ctx");
      return idle;
    },
    ui: {
      theme: { fg: (color: string, text: string) => `<${color}>${text}` },
      notify: (text: string, level: string) => notifies.push({ text, level }),
      setWidget: (key: string, lines: string[] | undefined) => {
        if (opts.widgetThrows) throw new Error("stale widget ctx");
        widgetCalls.push({ key, lines });
      },
    },
  };

  const pi = {
    registerTool(t: any) {
      tools.set(t.name, t);
    },
    on(ev: string, h: (event?: unknown, c?: unknown) => void) {
      handlers.set(ev, h);
    },
    sendMessage(msg: any, o: any) {
      if (opts.sendThrows) throw new Error("boom");
      sent.push({ msg, opts: o });
      for (const resolve of sendWaiters.splice(0)) resolve();
    },
    appendEntry(type: string, data: any) {
      entries.push({ type, data });
    },
    events: {
      emit(channel: string, data: unknown) {
        if (opts.emitThrows) throw new Error("bus boom");
        emitted.push({ channel, data });
      },
    },
  };

  const deps: Deps = {
    setTimer: (fn: () => void, ms: number) => {
      const t: Timer = { fn, ms, cancelled: false };
      timers.push(t);
      return t;
    },
    clearTimer: (handle: unknown) => {
      (handle as Timer).cancelled = true;
    },
    now: () => opts.nowMs ?? 1000,
    setInterval: (fn: () => void, ms: number) => {
      const i: Interval = { fn, ms, cancelled: false };
      intervals.push(i);
      return i;
    },
    clearInterval: (handle: unknown) => {
      (handle as Interval).cancelled = true;
    },
    runTmux: (socket: string, args: string[]) => {
      tmuxCalls.push({ socket, args });
      // Serve the status strings the mode decision reads (these never throw, so
      // the decision can still land on tmux mode even when writes blow up).
      if (args[0] === "show" && args.includes("status-left")) return opts.statusLeft ?? "";
      if (args[0] === "show" && args.includes("status-right")) return opts.statusRight ?? "";
      // A write (set-option) is where a flaky tmux surfaces.
      if (opts.tmuxThrows) throw new Error("tmux boom");
      return "";
    },
    env: opts.env ?? {},
    stateDir,
  };

  createWakeup(pi, deps);
  // Prime the captured ctx as a real session would via session_start.
  handlers.get("session_start")?.(opts.startEvent, ctx);

  const schedule = (params: any) =>
    tools.get("schedule_wakeup").execute("call", params, undefined, undefined, ctx);
  const cancel = (params: any) => tools.get("cancel_wakeup").execute("call", params);
  const wait = (params: any) =>
    tools.get("wake_when_done").execute("call", params, undefined, undefined, ctx);
  // Resolves on the next delivered message, or rejects after ms.
  const nextSend = (ms = 5000) =>
    new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no wake delivered")), ms);
      sendWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  const fire = (t: Timer) => {
    if (!t.cancelled) t.fn();
  };
  const tmuxSets = () =>
    tmuxCalls.filter((c) => c.args[0] === "set-option");
  const stateFile = join(stateDir, `${opts.sessionId ?? "sess-1"}.json`);
  const readState = () => JSON.parse(readFileSync(stateFile, "utf-8"));
  return {
    stateDir,
    stateFile,
    readState,
    tools,
    handlers,
    sent,
    entries,
    notifies,
    timers,
    intervals,
    tmuxCalls,
    tmuxSets,
    widgetCalls,
    emitted,
    announced: () => emitted.filter((e) => e.channel === "wakeup:pending").map((e) => e.data),
    schedule,
    cancel,
    wait,
    nextSend,
    fire,
  };
}

// A tmux env whose status line renders @wakeup -> the extension uses the bar.
const TMUX_ENV = { TMUX: "/tmp/sock,42,0", TMUX_PANE: "%7" };

test("registers all three tools", () => {
  const h = harness();
  assert.ok(h.tools.has("schedule_wakeup"));
  assert.ok(h.tools.has("cancel_wakeup"));
  assert.ok(h.tools.has("wake_when_done"));
});

test("scheduling arms a timer, persists, and firing while idle steers a fresh turn", async () => {
  const h = harness({ idle: true });
  const res = await h.schedule({ delay_seconds: 120, prompt: "check the build", reason: "CI" });
  assert.match(res.content[0].text, /waking in 120s/);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 120000);
  assert.ok(h.entries.some((e) => e.type === "wakeup_scheduled" && e.data.delaySeconds === 120));

  h.fire(h.timers[0]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].opts.triggerTurn, true); // ALWAYS true — see the dispatch note
  assert.equal(h.sent[0].opts.deliverAs, "steer");
  assert.match(h.sent[0].msg.content, /check the build/);
  assert.match(h.sent[0].msg.content, /CI/);
  assert.equal(h.sent[0].msg.customType, "wakeup");
  assert.ok(h.entries.some((e) => e.type === "wakeup_fired"));
});

test("firing while a turn is streaming keeps triggerTurn:true and queues as followUp", async () => {
  const h = harness({ idle: false });
  await h.schedule({ delay_seconds: 300, prompt: "ping" });
  h.fire(h.timers[0]);
  assert.equal(h.sent[0].opts.triggerTurn, true); // NOT false — false lands in pi's dead branch
  assert.equal(h.sent[0].opts.deliverAs, "followUp");
});

test("delay is clamped up to the floor", async () => {
  const h = harness();
  const res = await h.schedule({ delay_seconds: 1, prompt: "x" });
  assert.match(res.content[0].text, /waking in 60s/);
  assert.equal(h.timers[0].ms, 60000);
});

test("delay is clamped down to the ceiling", async () => {
  const h = harness();
  const res = await h.schedule({ delay_seconds: 999999, prompt: "x" });
  assert.match(res.content[0].text, /waking in 3600s/);
  assert.equal(h.timers[0].ms, 3600000);
});

test("cancel_wakeup by id prevents delivery and records the cancel", async () => {
  const h = harness();
  const res = await h.schedule({ delay_seconds: 120, prompt: "x" });
  const id = res.details.id;
  const c = await h.cancel({ id });
  assert.match(c.content[0].text, new RegExp(`Cancelled ${id}`));
  assert.equal(h.timers[0].cancelled, true);
  h.fire(h.timers[0]);
  assert.equal(h.sent.length, 0);
  assert.ok(h.entries.some((e) => e.type === "wakeup_cancelled" && e.data.id === id));
});

test("cancel_wakeup of an unknown id records NO cancel entry", async () => {
  const h = harness();
  const c = await h.cancel({ id: "wake-999" });
  assert.match(c.content[0].text, /No pending wakeup wake-999/);
  assert.equal(h.entries.filter((e) => e.type === "wakeup_cancelled").length, 0);
});

test("cancel_wakeup with no id cancels all pending", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "a" });
  await h.schedule({ delay_seconds: 200, prompt: "b" });
  const res = await h.cancel({});
  assert.match(res.content[0].text, /Cancelled 2 pending wakeups/);
  h.timers.forEach(h.fire);
  assert.equal(h.sent.length, 0);
});

test("cancel-all with nothing pending reports zero and records no entry", async () => {
  const h = harness();
  const res = await h.cancel({});
  assert.match(res.content[0].text, /Cancelled 0 pending wakeups/);
  assert.equal(h.entries.filter((e) => e.type === "wakeup_cancelled").length, 0);
});

test("a throwing sendMessage is contained, recorded as a failure, and the wakeup is not left armed", async () => {
  const h = harness({ sendThrows: true });
  await h.schedule({ delay_seconds: 120, prompt: "x" });
  assert.doesNotThrow(() => h.fire(h.timers[0]));
  // Observable: a delivery-failed entry (NOT a silent vanish), and no fired entry.
  assert.equal(h.entries.filter((e) => e.type === "wakeup_delivery_failed").length, 1);
  assert.equal(h.entries.filter((e) => e.type === "wakeup_fired").length, 0);
  assert.equal(h.notifies.length, 1);
  // Removed on the first fire: firing the same handle again does nothing new.
  h.fire(h.timers[0]);
  assert.equal(h.entries.filter((e) => e.type === "wakeup_delivery_failed").length, 1);
});

test("a stale ctx whose isIdle() throws (after /reload) does not crash the timer callback; delivers as followUp", async () => {
  const h = harness({ idleThrows: true });
  await h.schedule({ delay_seconds: 120, prompt: "x" });
  assert.doesNotThrow(() => h.fire(h.timers[0]));
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].opts.triggerTurn, true);
  assert.equal(h.sent[0].opts.deliverAs, "followUp"); // safe fallback: never "steer"
});

test("session_shutdown clears every timer and no wakeup can still deliver", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "a" });
  await h.schedule({ delay_seconds: 200, prompt: "b" });
  h.handlers.get("session_shutdown")!();
  assert.ok(h.timers.every((t) => t.cancelled));
  // Even if a stray timer callback still ran, pending was cleared, so nothing delivers.
  h.timers.forEach((t) => t.fn());
  assert.equal(h.sent.length, 0);
});

test("a /reload hands pending wakeups to the new copy, which re-arms them for the time left", async () => {
  const before = harness();
  await before.schedule({ delay_seconds: 120, prompt: "a", reason: "ci" });
  await before.schedule({ delay_seconds: 200, prompt: "b" });
  await before.cancel({ id: "wake-2" });
  before.handlers.get("session_shutdown")!({ reason: "reload" });
  assert.ok(before.timers.every((t) => t.cancelled));

  const after = harness({ startEvent: { reason: "reload" }, nowMs: 31_000 });
  assert.equal(after.timers.length, 1);
  assert.equal(after.timers[0].ms, 90_000, "120s scheduled at t=1s, reloaded at t=31s");
  after.fire(after.timers[0]);
  assert.equal(after.sent.length, 1);
  assert.match(after.sent[0].msg.content, /a/);
  await after.schedule({ delay_seconds: 60, prompt: "c" });
  assert.match(after.entries.at(-1)!.data.id, /wake-3/, "ids continue, not reused");
});

test("a quit hands nothing over, and a fresh start re-arms nothing", async () => {
  const before = harness();
  await before.schedule({ delay_seconds: 120, prompt: "a" });
  before.handlers.get("session_shutdown")!({ reason: "quit" });
  const after = harness({ startEvent: { reason: "reload" } });
  assert.equal(after.timers.length, 0);

  const reloaded = harness();
  await reloaded.schedule({ delay_seconds: 120, prompt: "a" });
  reloaded.handlers.get("session_shutdown")!({ reason: "reload" });
  const fresh = harness({ startEvent: { reason: "startup" } });
  assert.equal(fresh.timers.length, 0);
});

// --- Countdown display -----------------------------------------------------

test("widget mode: scheduling shows a line above the editor and arms a refresh", async () => {
  const h = harness(); // no tmux env -> widget
  await h.schedule({ delay_seconds: 120, prompt: "x", reason: "CI" });
  const last = h.widgetCalls.at(-1)!;
  assert.equal(last.key, "wakeup");
  assert.equal(last.lines!.length, 1);
  assert.match(last.lines![0], /2m/); // 120s from now()=1000 -> 2m remaining
  assert.match(last.lines![0], /CI/);
  assert.match(last.lines![0], /^<warning>⏰ /); // styled like the tmux bar
  assert.equal(h.intervals.length, 1);
  assert.equal(h.intervals[0].cancelled, false);
  // The tmux runner is never touched in widget mode.
  assert.equal(h.tmuxSets().length, 0);
});

test("widget mode: a refresh tick re-renders while pending", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "x" });
  const before = h.widgetCalls.length;
  h.intervals[0].fn(); // simulate a 30s tick
  assert.ok(h.widgetCalls.length > before);
});

test("widget mode: cancelling the last wakeup clears the widget and stops the refresh", async () => {
  const h = harness();
  const res = await h.schedule({ delay_seconds: 120, prompt: "x" });
  await h.cancel({ id: res.details.id });
  const last = h.widgetCalls.at(-1)!;
  assert.equal(last.lines, undefined); // cleared
  assert.equal(h.intervals[0].cancelled, true);
});

test("widget mode: firing clears the display when nothing else is pending", async () => {
  const h = harness({ idle: true });
  await h.schedule({ delay_seconds: 120, prompt: "x" });
  h.fire(h.timers[0]);
  assert.equal(h.widgetCalls.at(-1)!.lines, undefined);
  assert.equal(h.intervals[0].cancelled, true);
});

test("tmux mode: sets @wakeup on the pane session and never draws a widget", async () => {
  const h = harness({ env: TMUX_ENV, statusRight: "#{?@wakeup,x,}" });
  await h.schedule({ delay_seconds: 120, prompt: "x", reason: "CI" });
  const set = h.tmuxSets().at(-1)!;
  assert.deepEqual(set.args.slice(0, 4), ["set-option", "-t", "%7", "@wakeup"]);
  assert.match(set.args[4], /2m/);
  assert.equal(set.socket, "sock"); // basename of /tmp/sock
  assert.equal(h.widgetCalls.length, 0); // nothing in the pi pane
});

test("tmux mode: cancelling the last wakeup unsets @wakeup", async () => {
  const h = harness({ env: TMUX_ENV, statusRight: "#{?@wakeup,x,}" });
  await h.cancel({}); // nothing pending -> no-op, but prove the unset path on real cancel
  const res = await h.schedule({ delay_seconds: 120, prompt: "x" });
  await h.cancel({ id: res.details.id });
  const set = h.tmuxSets().at(-1)!;
  assert.deepEqual(set.args, ["set-option", "-u", "-t", "%7", "@wakeup"]);
  assert.equal(h.widgetCalls.length, 0);
});

test("tmux mode is NOT used when the status line doesn't render @wakeup", async () => {
  const h = harness({ env: TMUX_ENV, statusRight: "plain bar", statusLeft: "also plain" });
  await h.schedule({ delay_seconds: 120, prompt: "x" });
  // Falls back to the widget; no @wakeup option set.
  assert.ok(h.widgetCalls.length > 0);
  assert.equal(h.tmuxSets().length, 0);
});

test("tmux mode: a throwing set-option is contained and does not fail the schedule", async () => {
  // Decision lands on tmux (show calls succeed); the set-option write throws.
  const h = harness({ env: TMUX_ENV, statusRight: "#{?@wakeup,x,}", tmuxThrows: true });
  await assert.doesNotReject(() => h.schedule({ delay_seconds: 120, prompt: "x" }));
  assert.ok(h.tmuxSets().length >= 1); // it tried the write
  assert.equal(h.widgetCalls.length, 0); // still never drew a widget
});

test("a throwing setWidget is contained and does not fail the schedule", async () => {
  const h = harness({ widgetThrows: true });
  await assert.doesNotReject(() => h.schedule({ delay_seconds: 120, prompt: "x" }));
});

test("session_shutdown clears the display and stops the refresh interval", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "x" });
  h.handlers.get("session_shutdown")!();
  assert.equal(h.widgetCalls.at(-1)!.lines, undefined); // cleared
  assert.equal(h.intervals[0].cancelled, true);
});

// --- Pending wakeups file --------------------------------------------------

test("state file: a scheduled wakeup appears with its fire time in UTC and its reason", async () => {
  const h = harness({ nowMs: Date.UTC(2026, 10, 6, 18, 0, 0) });
  await h.schedule({ delay_seconds: 600, prompt: "x", reason: "CI" });
  await h.schedule({ delay_seconds: 120, prompt: "y" });
  assert.deepEqual(h.readState(), {
    session: "sess-1",
    wakeups: [
      { fire_at: "2026-11-06T18:02:00Z", reason: "" },
      { fire_at: "2026-11-06T18:10:00Z", reason: "CI" },
    ],
  });
  // Written atomically: no temp file is left beside it.
  assert.deepEqual(readdirSync(h.stateDir), ["sess-1.json"]);
});

test("state file: a fired wakeup leaves it, and the file goes when none are pending", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "a", reason: "first" });
  await h.schedule({ delay_seconds: 300, prompt: "b", reason: "second" });
  h.fire(h.timers[0]);
  assert.deepEqual(h.readState().wakeups.map((w: any) => w.reason), ["second"]);
  h.fire(h.timers[1]);
  assert.equal(existsSync(h.stateFile), false);
});

test("state file: a cancelled wakeup leaves it; cancelling all removes the file", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "a", reason: "first" });
  await h.schedule({ delay_seconds: 300, prompt: "b", reason: "second" });
  await h.schedule({ delay_seconds: 400, prompt: "c", reason: "third" });
  await h.cancel({ id: "wake-1" });
  assert.deepEqual(h.readState().wakeups.map((w: any) => w.reason), ["second", "third"]);
  await h.cancel({});
  assert.equal(existsSync(h.stateFile), false);
});

test("state file: a session end removes it", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "a" });
  assert.ok(existsSync(h.stateFile));
  h.handlers.get("session_shutdown")!({ reason: "quit" });
  assert.equal(existsSync(h.stateFile), false);
});

test("state file: a /reload keeps it, and the new copy writes what it re-armed", async () => {
  const before = harness();
  await before.schedule({ delay_seconds: 120, prompt: "a", reason: "ci" });
  before.handlers.get("session_shutdown")!({ reason: "reload" });
  assert.ok(existsSync(before.stateFile), "kept across the reload gap");
  const after = harness({ startEvent: { reason: "reload" }, stateDir: before.stateDir, nowMs: 31_000 });
  assert.deepEqual(after.readState().wakeups.map((w: any) => w.reason), ["ci"]);
});

test("state file: a fresh start clears a stale file left by a crash", async () => {
  const before = harness();
  await before.schedule({ delay_seconds: 120, prompt: "a" });
  // No shutdown: the process died. The next start of the same session clears it.
  const after = harness({ stateDir: before.stateDir });
  assert.equal(existsSync(after.stateFile), false);
});

test("state file: an unwritable state dir never fails the schedule", async () => {
  const h = harness({ stateDir: "/dev/null/pi-wakeup" });
  const res = await h.schedule({ delay_seconds: 120, prompt: "a" });
  assert.match(res.content[0].text, /Scheduled wake-1/);
});

// --- Pending wakeups announced on pi.events --------------------------------

test("announce: session_start announces the empty set", () => {
  const h = harness();
  assert.deepEqual(h.announced(), [{ sessionId: "sess-1", wakeups: [] }]);
});

test("announce: a schedule announces the set as the file has it, soonest first", async () => {
  const h = harness({ nowMs: Date.UTC(2026, 10, 6, 18, 0, 0) });
  await h.schedule({ delay_seconds: 600, prompt: "x", reason: "CI" });
  await h.schedule({ delay_seconds: 120, prompt: "y" });
  assert.deepEqual(h.announced().at(-1), {
    sessionId: "sess-1",
    wakeups: [
      { fire_at: "2026-11-06T18:02:00Z", reason: "" },
      { fire_at: "2026-11-06T18:10:00Z", reason: "CI" },
    ],
  });
});

test("announce: a fire announces what is left, then the empty set", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "a", reason: "first" });
  await h.schedule({ delay_seconds: 300, prompt: "b", reason: "second" });
  h.fire(h.timers[0]);
  assert.deepEqual(h.announced().at(-1).wakeups.map((w: any) => w.reason), ["second"]);
  h.fire(h.timers[1]);
  assert.deepEqual(h.announced().at(-1), { sessionId: "sess-1", wakeups: [] });
});

test("announce: cancelling one, then all, announces each set", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "a", reason: "first" });
  await h.schedule({ delay_seconds: 300, prompt: "b", reason: "second" });
  await h.cancel({ id: "wake-1" });
  assert.deepEqual(h.announced().at(-1).wakeups.map((w: any) => w.reason), ["second"]);
  await h.cancel({});
  assert.deepEqual(h.announced().at(-1), { sessionId: "sess-1", wakeups: [] });
});

test("announce: a session end announces the empty set; a reload's new copy announces what it re-armed", async () => {
  const quit = harness();
  await quit.schedule({ delay_seconds: 120, prompt: "a" });
  quit.handlers.get("session_shutdown")!({ reason: "quit" });
  assert.deepEqual(quit.announced().at(-1), { sessionId: "sess-1", wakeups: [] });

  const before = harness();
  await before.schedule({ delay_seconds: 120, prompt: "a", reason: "ci" });
  before.handlers.get("session_shutdown")!({ reason: "reload" });
  const after = harness({ startEvent: { reason: "reload" }, stateDir: before.stateDir, nowMs: 31_000 });
  assert.deepEqual(after.announced().map((a: any) => a.wakeups.map((w: any) => w.reason)), [["ci"]]);
});

test("announce: a throwing event bus never fails a schedule or a fire", async () => {
  const h = harness({ emitThrows: true });
  const res = await h.schedule({ delay_seconds: 120, prompt: "a" });
  assert.match(res.content[0].text, /Scheduled wake-1/);
  assert.doesNotThrow(() => h.fire(h.timers[0]));
  assert.equal(h.sent.length, 1);
});

// --- wake_when_done --------------------------------------------------------

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// True once pid is gone, checking for up to 3s; a killed process takes a moment.
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    if (!alive(pid)) return true;
    await tick(100);
  }
  return false;
}

// A command that starts a grandchild sleep, prints its pid and writes it to a
// file, and waits on it: stopping the wait must kill the whole process group,
// not just the shell.
function grandchild(): { command: string; pid: () => Promise<number> } {
  const file = join(mkdtempSync(join(tmpdir(), "pi-wakeup-pid-")), "pid");
  return {
    command: `sleep 30 & echo $! | tee ${file}; wait`,
    async pid() {
      for (let i = 0; i < 30; i++) {
        const pid = existsSync(file) ? Number(readFileSync(file, "utf-8").trim()) : 0;
        if (pid > 0) {
          await tick(200); // let the echo reach the wait's output too
          return pid;
        }
        await tick(100);
      }
      throw new Error("no pid written");
    },
  };
}

test("wake_when_done returns at once and wakes with the reason, command, exit code and output", async () => {
  const h = harness({ idle: true });
  const sent = h.nextSend();
  const res = await h.wait({ command: "echo hi; exit 3", reason: "PR checks" });
  assert.equal(res.details.id, "wait-1");
  assert.equal(h.sent.length, 0, "returns before the command ends");
  assert.equal(h.timers.at(-1)!.ms, 30 * 60_000, "default 30-minute limit");
  await sent;
  const msg = h.sent[0].msg.content;
  assert.match(msg, /PR checks/);
  assert.match(msg, /echo hi; exit 3/);
  assert.match(msg, /exit code 3/);
  assert.match(msg, /\nhi\n/);
  assert.equal(h.sent[0].opts.triggerTurn, true);
  assert.equal(h.sent[0].opts.deliverAs, "steer");
  assert.equal(h.timers.at(-1)!.cancelled, true, "the limit timer is cleared");
  assert.equal(existsSync(h.stateFile), false);
});

test("wake_when_done while a turn runs queues the wake as a followUp", async () => {
  const h = harness({ idle: false });
  const sent = h.nextSend();
  await h.wait({ command: "true", reason: "x" });
  await sent;
  assert.equal(h.sent[0].opts.deliverAs, "followUp");
  assert.match(h.sent[0].msg.content, /exit code 0/);
});

test("wake_when_done: a pending wait shows in the countdown, the state file and the announcement at its limit", async () => {
  const h = harness({ nowMs: Date.UTC(2026, 11, 10, 18, 0, 0) });
  const res = await h.wait({ command: "sleep 30", reason: "merge", limit_minutes: 10 });
  assert.equal(h.timers.at(-1)!.ms, 10 * 60_000);
  const expected = [{ fire_at: "2026-12-10T18:10:00Z", reason: "merge" }];
  assert.deepEqual(h.readState().wakeups, expected);
  assert.deepEqual(h.announced().at(-1).wakeups, expected);
  assert.match(h.widgetCalls.at(-1)!.lines![0], /10m · merge/);
  await h.cancel({ id: res.details.id });
});

test("wake_when_done: past its limit the process group is killed and the wake says timed out with the output so far", async () => {
  const h = harness({ idle: true });
  const g = grandchild();
  await h.wait({ command: g.command, reason: "deploy", limit_minutes: 1 });
  assert.equal(h.timers.at(-1)!.ms, 60_000);
  const pid = await g.pid();
  assert.ok(alive(pid));
  h.fire(h.timers.at(-1)!);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].msg.content, /timed out after 1 minutes/);
  assert.match(h.sent[0].msg.content, new RegExp(String(pid)));
  assert.ok(await gone(pid), "the grandchild died with the group");
  await tick(200);
  assert.equal(h.sent.length, 1, "the exit after the kill wakes nothing more");
});

test("cancel_wakeup by id kills a pending wait and nothing is delivered", async () => {
  const h = harness();
  const g = grandchild();
  const res = await h.wait({ command: g.command, reason: "x" });
  const pid = await g.pid();
  const c = await h.cancel({ id: res.details.id });
  assert.match(c.content[0].text, /Cancelled wait-1/);
  assert.equal(h.timers.at(-1)!.cancelled, true);
  assert.ok(await gone(pid));
  await tick(200);
  assert.equal(h.sent.length, 0);
  assert.equal(existsSync(h.stateFile), false);
});

test("cancel_wakeup with no id cancels timers and waits alike", async () => {
  const h = harness();
  await h.schedule({ delay_seconds: 120, prompt: "a" });
  const g = grandchild();
  const res = await h.wait({ command: g.command, reason: "x" });
  const pid = await g.pid();
  const c = await h.cancel({});
  assert.match(c.content[0].text, /Cancelled 2 pending wakeups/);
  assert.ok(await gone(pid));
  await tick(200);
  assert.equal(h.sent.length, 0);
});

test("session_shutdown kills a pending wait and nothing is delivered", async () => {
  const h = harness();
  const g = grandchild();
  const res = await h.wait({ command: g.command, reason: "x" });
  const pid = await g.pid();
  h.handlers.get("session_shutdown")!({ reason: "quit" });
  assert.ok(await gone(pid));
  await tick(200);
  assert.equal(h.sent.length, 0);
  assert.equal(existsSync(h.stateFile), false);
});

test("a /reload hands a pending wait to the new copy, which wakes when it exits", async () => {
  const before = harness({ nowMs: 1000 });
  await before.wait({ command: "sleep 1; echo late; exit 4", reason: "ci", limit_minutes: 5 });
  before.handlers.get("session_shutdown")!({ reason: "reload" });
  const after = harness({ startEvent: { reason: "reload" }, stateDir: before.stateDir, nowMs: 61_000 });
  assert.equal(after.timers.at(-1)!.ms, 4 * 60_000, "the limit re-armed for the time left");
  assert.deepEqual(after.readState().wakeups.map((w: any) => w.reason), ["ci"]);
  await after.nextSend();
  assert.match(after.sent[0].msg.content, /exit code 4[\s\S]*late/);
  assert.equal(before.sent.length, 0);
  const next = await after.schedule({ delay_seconds: 60, prompt: "c" });
  assert.equal(next.details.id, "wake-2", "ids continue, not reused");
});
