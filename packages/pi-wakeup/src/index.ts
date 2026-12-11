// pi-wakeup — schedule_wakeup / cancel_wakeup / wake_when_done tools.
//
// The pi analog of Claude Code's ScheduleWakeup in dynamic mode: a running
// session can pace itself, asking to be woken after a delay to re-check
// something (a build, a remote queue) without a human poking it. Wakeups are
// session-local — an in-process timer, not a cron job. The pure decisions
// (clamp, delivery mode, message) live in schedule.ts; this file is the thin,
// best-effort pi wiring, in the same split guardrails uses.
//
// Delivery: at fire time we ask pi's authoritative ctx.isIdle() rather than
// tracking a local busy flag (which races the real streaming state), and we
// always pass triggerTurn:true — pi's dispatch routes a triggerTurn:false
// message into a dead branch that neither steers nor queues, so deliverAs is
// only honoured alongside triggerTurn:true. Idle -> steer a fresh turn; busy
// -> followUp after the current turn (never interrupts it).
//
// Persistence: each schedule / fire / cancel / delivery-failure is written with
// pi.appendEntry so the session transcript records the wakeup lifecycle.
// Re-arming a pending wakeup across a session RESUME is a documented follow-up
// (the extension API exposes no entry read-back). Within a live session,
// wakeups fire, including across /reload: a reload shuts this extension down
// and loads a fresh copy in the same process, so shutdown hands the pending
// wakeups to the new copy through a global, which re-arms them on start.
//
// Visibility: the pending wakeups are also written to
// $XDG_STATE_HOME/pi-wakeup/<session id>.json (~/.local/state by default) on
// every schedule, fire and cancel, atomically (temp file + rename), and the
// file is removed when none are pending or the session ends. A workspace's
// idle stop reads it, so a session waiting on a wakeup keeps the machine up.
// The same set is announced on pi.events as `wakeup:pending` (see announce()),
// which channels.tools reports to its servers.
//
// Waits: wake_when_done runs a command that itself waits for something (gh
// event listen, gh run watch, aws cloudformation wait) as a background child
// process in its own process group, and wakes the session through the same
// deliver() a timer uses when it exits. A wait is one more pending entry: it
// shows in the countdown, the state file and `wakeup:pending` with its time
// limit as the fire time, and its limit is an ordinary timer that, on firing,
// kills the group and wakes with "timed out". cancel_wakeup and session end
// kill it; a /reload hands the live process to the new copy like a timer.

import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  appendTail,
  clampDelaySeconds,
  clampLimitMinutes,
  decideDisplayMode,
  deliveryMode,
  formatCountdown,
  pendingState,
  stateDir as defaultStateDir,
  waitMessage,
  wakeupMessage,
} from "./schedule.ts";
import type { PendingState, WaitOutcome } from "./schedule.ts";

// A running wait's process and what it has said so far. The output and exit
// listeners are attached once at spawn and write here, so a /reload can hand
// the record to the new copy, which only swaps onEnd. An end with no onEnd
// (in the reload gap) is kept in `ended` for the new copy to deliver.
type Wait = {
  command: string;
  limitMinutes: number;
  child: ChildProcess;
  tail: string;
  ended?: WaitOutcome;
  onEnd?: (outcome: WaitOutcome) => void;
};

// fireAtMs is tracked per pending wakeup so the countdown display can derive
// how long is left; it's the same value persisted in the wakeup_scheduled entry.
// A wait's fireAtMs is its time limit.
type Pending = { prompt: string; reason: string; fireAtMs: number; wait?: Wait };

// After a wait's process exits, how long to wait for its output pipes to close
// before waking anyway (a backgrounded grandchild can hold them open).
const CLOSE_GRACE_MS = 1000;
// After SIGTERM to a wait's process group, how long before SIGKILL.
const KILL_GRACE_MS = 3000;

// Process groups of waits still running anywhere in this process. One exit
// hook, installed once across reloads, kills them if pi exits without a
// session_shutdown, so a `gh event listen` is never orphaned.
const LIVE_KEY = Symbol.for("pi-wakeup:live-waits");
function liveGroups(): Set<number> {
  const store = globalThis as Record<symbol, Set<number> | undefined>;
  let live = store[LIVE_KEY];
  if (!live) {
    live = new Set();
    store[LIVE_KEY] = live;
    const groups = live;
    // pi is exiting: there is no later moment to escalate, so kill outright.
    process.once("exit", () => {
      for (const pid of groups) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    });
  }
  return live;
}

// Start a wait's command with the user's shell in its own process group,
// collecting a bounded tail of stdout and stderr. Never throws: a spawn that
// fails ends the wait with a "could not start" outcome instead.
function startWait(command: string, limitMinutes: number, shell: string, cwd: string): Wait {
  const wait = { command, limitMinutes, tail: "" } as Wait;
  const end = (outcome: WaitOutcome) => {
    if (wait.ended) return;
    wait.ended = outcome;
    if (wait.child?.pid) liveGroups().delete(wait.child.pid);
    try {
      wait.onEnd?.(outcome);
    } catch {
      // onEnd is guarded itself; nothing may escape a child-process callback.
    }
  };
  try {
    wait.child = spawn(shell, ["-c", command], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    wait.child = undefined as unknown as ChildProcess;
    queueMicrotask(() => end({ kind: "failed", error: String(error) }));
    return wait;
  }
  const child = wait.child;
  if (child.pid) liveGroups().add(child.pid);
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      wait.tail = appendTail(wait.tail, chunk);
    });
  }
  child.on("error", (error) => end({ kind: "failed", error: String(error) }));
  child.on("exit", (code, signal) => {
    const t = setTimeout(() => end({ kind: "exited", code, signal }), CLOSE_GRACE_MS);
    t.unref?.();
  });
  child.on("close", (code, signal) => end({ kind: "exited", code, signal }));
  return wait;
}

// Stop a wait that is still running: SIGTERM to its whole group, SIGKILL a
// moment later if it ignored that. Detaches onEnd first, so the exit wakes
// nothing. Best-effort.
function stopWait(wait: Wait): void {
  wait.onEnd = undefined;
  const pid = wait.child?.pid;
  if (wait.ended || !pid) return;
  const kill = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        wait.child.kill(signal);
      } catch {
        // already gone
      }
    }
  };
  kill("SIGTERM");
  const t = setTimeout(() => {
    if (!wait.ended) kill("SIGKILL");
  }, KILL_GRACE_MS);
  t.unref?.();
}

// Where a shutdown for /reload leaves the pending wakeups (and the id counter,
// so new ids don't collide) for the freshly loaded copy to pick up.
const HANDOFF_KEY = Symbol.for("pi-wakeup:reload-handoff");
type Handoff = { counter: number; pending: Array<[string, Pending]> };

// How often the countdown re-renders while anything is pending. The interval is
// unref'd so it never holds the process open on its own.
const REFRESH_MS = 30_000;

export type Deps = {
  // Injectable so the wiring is testable without real time passing. Default to
  // the globals; a test passes controllable stand-ins.
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  now?: () => number;
  // The countdown's periodic refresh, also injectable so tests can drive it.
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  // The tmux runner, mirroring pi-tmux-bridge's `tmux()`: best-effort, returns
  // the trimmed stdout or undefined. Injected so the tmux-bar path is testable.
  runTmux?: (socket: string, args: string[]) => string | undefined;
  // The environment the tmux mode decision reads ($TMUX / $TMUX_PANE).
  env?: NodeJS.ProcessEnv;
  // Where the pending-wakeups file is written; defaults from $XDG_STATE_HOME.
  stateDir?: string;
};

// The user's shell for a wait's command: $SHELL when it is an absolute path,
// else /bin/sh.
function userShell(env: NodeJS.ProcessEnv): string {
  const shell = env.SHELL;
  return shell && shell.startsWith("/") ? shell : "/bin/sh";
}

const SCHEDULE_PARAMS = {
  type: "object",
  properties: {
    delay_seconds: {
      type: "number",
      description: "Seconds from now to wake up. Clamped to [60, 3600].",
    },
    prompt: {
      type: "string",
      description: "The message delivered back into the session when the wakeup fires.",
    },
    reason: {
      type: "string",
      description: "One short line on why you are waking up. Shown with the delivered prompt.",
    },
  },
  required: ["delay_seconds", "prompt"],
};

const WAIT_PARAMS = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description:
        "A shell command that waits until the thing is done and then exits, such as `gh run watch <run> --exit-status` or `gh event listen --resource <PR URL> --event ...`. Runs with your shell in this session's directory.",
    },
    reason: {
      type: "string",
      description: "One short line on what you are waiting for. Shown in the countdown and with the wake.",
    },
    limit_minutes: {
      type: "number",
      description: "Stop the command and wake with \"timed out\" after this many minutes. Default 30, clamped to [1, 120].",
    },
  },
  required: ["command", "reason"],
};

const CANCEL_PARAMS = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description: "The wakeup or wait id to cancel. Omit to cancel every pending wakeup and wait.",
    },
  },
};

export function createWakeup(pi: any, deps: Deps = {}): void {
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      const handle = setTimeout(fn, ms);
      // Don't let a pending wakeup hold the event loop open on an exit path
      // that skips session_shutdown. Interactive sessions keep other handles
      // alive, so the timer still fires.
      const unrefable = handle as { unref?: () => void };
      if (typeof unrefable.unref === "function") unrefable.unref();
      return handle;
    });
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const now = deps.now ?? (() => Date.now());
  const setIntervalFn =
    deps.setInterval ??
    ((fn: () => void, ms: number) => {
      const handle = setInterval(fn, ms);
      // Unref'd like the per-wakeup timer: the refresh loop is cosmetic and must
      // never be the reason the process stays alive.
      const unrefable = handle as { unref?: () => void };
      if (typeof unrefable.unref === "function") unrefable.unref();
      return handle;
    });
  const clearIntervalFn =
    deps.clearInterval ??
    ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  const runTmux =
    deps.runTmux ??
    ((socket: string, args: string[]) => {
      // Best-effort, mirroring pi-tmux-bridge's tmux(): a display call must never
      // fail a tool call, a timer callback, or a shutdown.
      try {
        return execFileSync("tmux", ["-L", socket, ...args], {
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        return undefined;
      }
    });
  const env = deps.env ?? process.env;
  const stateDir = deps.stateDir ?? defaultStateDir(env, homedir());

  const pending = new Map<string, Pending>();
  const timers = new Map<string, unknown>();
  // The session context, captured from session_start and refreshed on each
  // tool call; deliver() reads ctx.isIdle() at fire time.
  let ctx: any;
  let counter = 0;
  // This session's id, read at session_start; names the pending-wakeups file.
  let sessionId: string | undefined;

  // Countdown display state, decided ONCE at session_start. In tmux mode we set
  // a pane-session option the status line renders; otherwise we draw a widget
  // above the pi editor. intervalHandle re-renders the minutes ticking down.
  let displayTarget: "tmux" | "widget" = "widget";
  let tmuxSocket: string | undefined;
  let tmuxPane: string | undefined;
  let intervalHandle: unknown;

  function log(message: string): void {
    try {
      process.stderr.write(`[wakeup] ${message}\n`);
    } catch {
      // best-effort logging
    }
  }

  // Local HH:MM in the machine's timezone — the fire time a human reads off
  // the bar. Kept here (not in schedule.ts) so the pure formatter stays TZ-free.
  function formatClock(ms: number): string {
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }

  // $TMUX is "<socket-path>,<pid>,<session>"; the socket NAME is the basename of
  // the first field, exactly as pi-tmux-bridge resolves it. undefined unless
  // both $TMUX and $TMUX_PANE are set.
  function resolveTmuxCtx(): { socket: string; pane: string } | undefined {
    const tmuxEnv = env.TMUX;
    const pane = env.TMUX_PANE;
    if (!tmuxEnv || !pane) return undefined;
    const socketPath = tmuxEnv.split(",")[0];
    if (!socketPath) return undefined;
    const socket = socketPath.slice(socketPath.lastIndexOf("/") + 1);
    if (!socket) return undefined;
    return { socket, pane };
  }

  // Decide where the countdown shows, ONCE, from the env and the tmux server's
  // global status strings. Best-effort: any failure falls back to the widget.
  function decideDisplay(): void {
    try {
      const t = resolveTmuxCtx();
      if (!t) {
        displayTarget = "widget";
        return;
      }
      const left = runTmux(t.socket, ["show", "-gv", "status-left"]);
      const right = runTmux(t.socket, ["show", "-gv", "status-right"]);
      displayTarget = decideDisplayMode(env, left, right);
      if (displayTarget === "tmux") {
        tmuxSocket = t.socket;
        tmuxPane = t.pane;
      }
    } catch (error) {
      displayTarget = "widget";
      log(`display mode decision failed: ${String(error)}`);
    }
  }

  // The widget line matches the tmux bar: a clock and the theme's warning
  // (yellow) colour, so it stands out above the editor. The theme read is
  // guarded like every other ctx.ui access; without one the line is plain.
  function widgetLine(text: string): string {
    const line = `⏰ ${text}`;
    try {
      const theme = ctx?.ui?.theme;
      return theme && typeof theme.fg === "function" ? theme.fg("warning", line) : line;
    } catch {
      return line;
    }
  }

  // Render the current pending list to the chosen target, or clear it when
  // nothing is pending. Runs inside timer/interval callbacks, so every tmux and
  // ctx.ui call is guarded — a throw here must never escape (best-effort).
  function refresh(): void {
    const view = [...pending.values()].map((p) => ({ fireAtMs: p.fireAtMs, reason: p.reason }));
    const text = formatCountdown(view, now(), formatClock);
    try {
      if (displayTarget === "tmux" && tmuxSocket && tmuxPane) {
        // Follows muster's @muster_inbox pattern: set the user option on THIS
        // pane's session; `-u` unsets it so the status segment collapses.
        if (text === undefined) {
          runTmux(tmuxSocket, ["set-option", "-u", "-t", tmuxPane, "@wakeup"]);
        } else {
          runTmux(tmuxSocket, ["set-option", "-t", tmuxPane, "@wakeup", text]);
        }
        return;
      }
      // Widget mode. Guard ctx.ui: a ctx captured at session_start goes stale
      // after /reload or a session switch, and setWidget would then throw.
      if (ctx?.ui?.setWidget) {
        ctx.ui.setWidget("wakeup", text === undefined ? undefined : [widgetLine(text)]);
      }
    } catch (error) {
      log(`display refresh failed: ${String(error)}`);
    }
  }

  // Re-render now and keep the refresh interval in step with the pending set:
  // start it when something is pending, stop it (and clear the display implied
  // by an empty set) when nothing is.
  function syncDisplay(): void {
    refresh();
    if (pending.size === 0) {
      stopInterval();
    } else if (intervalHandle === undefined) {
      intervalHandle = setIntervalFn(() => {
        try {
          refresh();
        } catch {
          // refresh is already guarded; this is belt-and-braces for the callback.
        }
        if (pending.size === 0) stopInterval();
      }, REFRESH_MS);
    }
  }

  function stopInterval(): void {
    if (intervalHandle !== undefined) {
      clearIntervalFn(intervalHandle);
      intervalHandle = undefined;
    }
  }

  function stateFile(): string | undefined {
    return sessionId ? join(stateDir, `${sessionId}.json`) : undefined;
  }

  // Write the pending set to the state file, or remove it when nothing is
  // pending, and announce it on pi.events. Best-effort: a failure is logged
  // and never fails a tool call, a timer callback or a shutdown.
  function writeState(): void {
    const file = stateFile();
    if (!file) return;
    let state: PendingState;
    try {
      const view = [...pending.values()].map((p) => ({ fireAtMs: p.fireAtMs, reason: p.reason }));
      state = pendingState(sessionId!, view);
    } catch (error) {
      log(`pending set unreadable: ${String(error)}`);
      return;
    }
    try {
      if (pending.size === 0) {
        rmSync(file, { force: true });
      } else {
        mkdirSync(stateDir, { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(state)}\n`);
        renameSync(tmp, file);
      }
    } catch (error) {
      log(`state file write failed: ${String(error)}`);
    }
    announce(state.wakeups);
  }

  // The same set, soonest first, as `wakeup:pending` on pi.events, so
  // channels.tools can report it to a server that cannot read the state file
  // (diazo serve on a billet machine runs as another user). Every change
  // announces it, an empty list when none are pending; session_start
  // announces what it re-armed, so a listener learns the set it starts with.
  function announce(wakeups: PendingState["wakeups"]): void {
    try {
      pi.events?.emit?.("wakeup:pending", { sessionId, wakeups });
    } catch (error) {
      log(`announcing pending wakeups failed: ${String(error)}`);
    }
  }

  function forget(id: string): void {
    const handle = timers.get(id);
    if (handle !== undefined) clearTimer(handle);
    timers.delete(id);
    // A wait still running is stopped; one that ended is left alone.
    const wait = pending.get(id)?.wait;
    if (wait) stopWait(wait);
    pending.delete(id);
  }

  // A wait's command ended: wake with how it ended and the last lines it said.
  function finishWait(id: string, outcome: WaitOutcome): void {
    const w = pending.get(id);
    if (!w?.wait) return;
    deliver(id, waitMessage({ reason: w.reason, command: w.wait.command, outcome, output: w.wait.tail }));
  }

  // A wait ran past its limit: wake with "timed out" and the output so far;
  // deliver() forgets it, which kills the process group.
  function timeOutWait(id: string): void {
    const w = pending.get(id);
    if (!w?.wait) return;
    const outcome: WaitOutcome = { kind: "timedOut", limitMinutes: w.wait.limitMinutes };
    deliver(id, waitMessage({ reason: w.reason, command: w.wait.command, outcome, output: w.wait.tail }));
  }

  // Watch a wait from this copy: its end wakes the session, and its limit
  // timer is armed for the time left. A wait that ended in a reload gap
  // wakes now.
  function adoptWait(id: string, w: Pending): void {
    const wait = w.wait!;
    wait.onEnd = (outcome) => {
      try {
        finishWait(id, outcome);
      } catch (error) {
        log(`finishing ${id} failed: ${String(error)}`);
      }
    };
    timers.set(id, setTimer(() => timeOutWait(id), Math.max(0, w.fireAtMs - now())));
    if (wait.ended) wait.onEnd(wait.ended);
  }

  function deliver(id: string, content?: string): void {
    const w = pending.get(id);
    if (!w) return;
    // Remove BEFORE delivering: one-shot, and a throw in sendMessage must not
    // leave a half-fired wakeup armed. Refresh the countdown off the firing.
    forget(id);
    syncDisplay();
    writeState();
    // Reading ctx.isIdle() can THROW: a ctx captured at session_start goes
    // stale after /reload, fork, or a session switch (assertActive() throws),
    // and this runs up to an hour later inside a setTimeout callback where an
    // escaped throw would kill the pi process. Guard it, and default idle=false
    // on any failure — with triggerTurn:true, "followUp" is safe whether or not
    // a turn is streaming (it queues when busy and still starts a turn when
    // idle), whereas "steer" would interrupt a live turn.
    let idle = false;
    try {
      idle = ctx && typeof ctx.isIdle === "function" ? Boolean(ctx.isIdle()) : false;
    } catch {
      idle = false;
    }
    try {
      pi.sendMessage(
        { content: content ?? wakeupMessage(w.prompt, w.reason), customType: "wakeup", display: true },
        { triggerTurn: true, deliverAs: deliveryMode(idle) },
      );
    } catch (error) {
      // A throw here runs inside the timer callback; uncaught it would kill the
      // pi process. Contain it, and make the loss OBSERVABLE — a silently
      // vanished wakeup is the worst outcome for a self-pacing tool.
      log(`delivery of ${id} failed: ${String(error)}`);
      try {
        pi.appendEntry?.("wakeup_delivery_failed", { id, error: String(error) });
      } catch {
        // best-effort persistence
      }
      try {
        ctx?.ui?.notify?.(`wakeup ${id} could not be delivered: ${String(error)}`, "error");
      } catch {
        // best-effort surface
      }
      return;
    }
    try {
      pi.appendEntry?.("wakeup_fired", { id, reason: w.reason, ...(w.wait ? { wait: true } : {}) });
    } catch {
      // best-effort persistence
    }
  }

  pi.on("session_start", (event: any, sessionCtx: any) => {
    ctx = sessionCtx;
    try {
      const id = sessionCtx?.sessionManager?.getSessionId?.();
      sessionId = typeof id === "string" && id ? id : undefined;
    } catch {
      sessionId = undefined;
    }
    // Decide the display target once, now, from the env + tmux status strings.
    decideDisplay();
    const store = globalThis as Record<symbol, Handoff | undefined>;
    const handoff = event?.reason === "reload" ? store[HANDOFF_KEY] : undefined;
    delete store[HANDOFF_KEY];
    const adopted: Array<[string, Pending]> = [];
    if (handoff) {
      counter = handoff.counter;
      for (const [id, w] of handoff.pending) {
        pending.set(id, w);
        if (w.wait) adopted.push([id, w]);
        else timers.set(id, setTimer(() => deliver(id), Math.max(0, w.fireAtMs - now())));
      }
    }
    // Shows the re-armed wakeups, or clears any stale display.
    syncDisplay();
    // Writes the re-armed wakeups, or removes a file a crashed run left behind.
    writeState();
    // Waits last: one that ended in the reload gap wakes (and leaves) now.
    for (const [id, w] of adopted) adoptWait(id, w);
  });
  pi.on("session_shutdown", (event: any) => {
    const reload = event?.reason === "reload";
    if (reload) {
      (globalThis as Record<symbol, Handoff | undefined>)[HANDOFF_KEY] = { counter, pending: [...pending] };
    }
    // A reload keeps each wait's process running for the new copy, detached
    // from this one; any other end stops it.
    for (const w of pending.values()) {
      if (!w.wait) continue;
      if (reload) w.wait.onEnd = undefined;
      else stopWait(w.wait);
    }
    for (const handle of timers.values()) clearTimer(handle);
    timers.clear();
    pending.clear();
    stopInterval();
    // Clear the display: with pending now empty, refresh() unsets the option /
    // removes the widget.
    refresh();
    // The session ends: remove its file. A reload keeps it, since the new copy
    // re-arms the same wakeups and rewrites it on start.
    if (event?.reason !== "reload") writeState();
  });

  pi.registerTool({
    name: "schedule_wakeup",
    label: "Schedule Wakeup",
    description:
      "Ask to be woken after a delay to re-check something without a human prompting you. The prompt is delivered back into this session when the timer fires (steered immediately if idle, queued after the current turn if busy). Session-local; delay clamped to [60, 3600] seconds.",
    promptSnippet: "schedule_wakeup(delay_seconds, prompt, reason?) — self-pace: wake this session after a delay",
    parameters: SCHEDULE_PARAMS,
    async execute(
      _id: string,
      params: { delay_seconds: number; prompt: string; reason?: string },
      _signal: unknown,
      _onUpdate: unknown,
      execCtx: any,
    ) {
      if (execCtx) ctx = execCtx;
      const delay = clampDelaySeconds(params.delay_seconds);
      const prompt = typeof params.prompt === "string" ? params.prompt : "";
      const reason = typeof params.reason === "string" ? params.reason : "";
      counter += 1;
      const id = `wake-${counter}`;
      const fireAtMs = now() + delay * 1000;
      pending.set(id, { prompt, reason, fireAtMs });
      const handle = setTimer(() => deliver(id), delay * 1000);
      timers.set(id, handle);
      try {
        pi.appendEntry?.("wakeup_scheduled", { id, delaySeconds: delay, reason, fireAtMs });
      } catch {
        // best-effort persistence
      }
      // Show the new wakeup and arm the refresh loop.
      syncDisplay();
      writeState();
      const reasonText = reason ? ` (${reason})` : "";
      return {
        content: [{ type: "text", text: `Scheduled ${id}: waking in ${delay}s${reasonText}.` }],
        details: { id, delaySeconds: delay },
      };
    },
  });

  pi.registerTool({
    name: "wake_when_done",
    label: "Wake When Done",
    description:
      "Run a command that waits until something is done (a PR's checks or merge: `gh event listen --resource <PR URL> --event ...`; a workflow run: `gh run watch <run> --exit-status`; a deploy: `aws cloudformation wait ...`) in the background, and be woken the moment it exits with its exit code and last 20 lines of output (steered immediately if idle, queued after the current turn if busy). Returns an id at once; nothing waits in the session. At the time limit (default 30 minutes, at most 120) the command is stopped and the wake says timed out. cancel_wakeup stops it.",
    promptSnippet: "wake_when_done(command, reason, limit_minutes?) — run a waiting command in the background; wake when it exits",
    parameters: WAIT_PARAMS,
    async execute(
      _id: string,
      params: { command: string; reason: string; limit_minutes?: number },
      _signal: unknown,
      _onUpdate: unknown,
      execCtx: any,
    ) {
      if (execCtx) ctx = execCtx;
      const command = typeof params.command === "string" ? params.command.trim() : "";
      if (!command) {
        return { content: [{ type: "text", text: "wake_when_done needs a command." }], isError: true };
      }
      const reason = typeof params.reason === "string" ? params.reason : "";
      const limitMinutes = clampLimitMinutes(params.limit_minutes);
      let cwd = process.cwd();
      try {
        if (typeof ctx?.cwd === "string" && ctx.cwd) cwd = ctx.cwd;
      } catch {
        // a stale ctx: the process's directory
      }
      counter += 1;
      const id = `wait-${counter}`;
      const fireAtMs = now() + limitMinutes * 60_000;
      const wait = startWait(command, limitMinutes, userShell(env), cwd);
      const w: Pending = { prompt: "", reason, fireAtMs, wait };
      pending.set(id, w);
      try {
        pi.appendEntry?.("wait_started", { id, command, reason, limitMinutes, fireAtMs });
      } catch {
        // best-effort persistence
      }
      syncDisplay();
      writeState();
      adoptWait(id, w);
      return {
        content: [
          {
            type: "text",
            text: `Started ${id}: you will be woken when it exits, or in ${limitMinutes} minutes if it has not (then it is stopped).`,
          },
        ],
        details: { id, limitMinutes, pid: wait.child?.pid },
      };
    },
  });

  pi.registerTool({
    name: "cancel_wakeup",
    label: "Cancel Wakeup",
    description:
      "Cancel a pending wakeup or wait (wake_when_done; its command is stopped) by id, or omit the id to cancel every pending wakeup and wait in this session.",
    promptSnippet: "cancel_wakeup(id?) — cancel a pending wakeup or wait, or all of them",
    parameters: CANCEL_PARAMS,
    async execute(_id: string, params: { id?: string }) {
      if (params && typeof params.id === "string" && params.id) {
        const existed = pending.has(params.id);
        forget(params.id);
        if (existed) {
          try {
            pi.appendEntry?.("wakeup_cancelled", { id: params.id });
          } catch {
            // best-effort persistence
          }
          // Update (or clear) the countdown now that one is gone.
          syncDisplay();
          writeState();
        }
        return {
          content: [
            { type: "text", text: existed ? `Cancelled ${params.id}.` : `No pending wakeup ${params.id}.` },
          ],
        };
      }
      const count = pending.size;
      for (const id of [...pending.keys()]) forget(id);
      if (count > 0) {
        try {
          pi.appendEntry?.("wakeup_cancelled", { all: true, count });
        } catch {
          // best-effort persistence
        }
        // Everything's gone: clear the display and stop the refresh loop.
        syncDisplay();
        writeState();
      }
      return { content: [{ type: "text", text: `Cancelled ${count} pending wakeup${count === 1 ? "" : "s"}.` }] };
    },
  });
}

export default function (pi: any) {
  createWakeup(pi);
}
