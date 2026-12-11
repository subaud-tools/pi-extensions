// Pure decision logic for the wakeup extension. No pi imports, no timers,
// no I/O — so every rule here is exercised by node --test with zero mocking,
// exactly the split the guardrails package uses (gate.ts vs index.ts).

// pi-side clamp matching Claude Code's ScheduleWakeup: a wakeup delay under a
// minute would busy-loop the session, and one over an hour is a scheduler's
// job, not a session's self-pacing tool.
export const MIN_DELAY_SECONDS = 60;
export const MAX_DELAY_SECONDS = 3600;

// Clamp an arbitrary caller-supplied delay into [MIN, MAX]. A non-finite or
// non-numeric value (the model omitted it, or sent a string that slipped the
// schema) falls back to the minimum rather than throwing — a guardrail tool
// must never fail the turn over a bad argument.
export function clampDelaySeconds(seconds: number): number {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return MIN_DELAY_SECONDS;
  const floored = Math.floor(seconds);
  if (floored < MIN_DELAY_SECONDS) return MIN_DELAY_SECONDS;
  if (floored > MAX_DELAY_SECONDS) return MAX_DELAY_SECONDS;
  return floored;
}

// How to deliver a fired wakeup, given the session's authoritative idle state
// (ctx.isIdle()). When idle we steer a fresh turn; when a turn is already
// streaming we queue as a followUp so the wakeup lands after it rather than
// interrupting it. NOTE: the caller always passes triggerTurn:true — pi's
// dispatch only honours deliverAs while streaming, and routes a
// triggerTurn:false message into a dead branch that neither steers nor queues.
export type DeliveryMode = "steer" | "followUp";
export function deliveryMode(idle: boolean): DeliveryMode {
  return idle ? "steer" : "followUp";
}

// The message content a fired wakeup delivers into the session. The reason is
// appended in parentheses so the woken turn can see why it was scheduled,
// mirroring the `reason` field ScheduleWakeup surfaces back to the user.
export function wakeupMessage(prompt: string, reason: string): string {
  const trimmedReason = typeof reason === "string" ? reason.trim() : "";
  const suffix = trimmedReason ? `\n\n(scheduled wakeup — ${trimmedReason})` : "";
  return `${prompt}${suffix}`;
}

// --- Countdown display -----------------------------------------------------
// The session's pending wakeups, shown with a live countdown so a human can
// see what the session is waiting on and when it restarts. Pure here (text +
// mode decision); the I/O — reading tmux, writing a widget or a tmux option —
// lives in index.ts.

// A pending wakeup, reduced to just what the countdown needs: when it fires and
// why. index.ts carries the full record (prompt, timer handle); this is the
// view the formatter sees.
export type PendingView = { fireAtMs: number; reason: string };

// Reasons are shown inline in a status bar, so a long one is truncated to keep
// the line short; the ellipsis marks the cut.
export const MAX_REASON_LENGTH = 25;

export function truncateReason(reason: string, max = MAX_REASON_LENGTH): string {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (trimmed.length <= max) return trimmed;
  // Reserve one char for the ellipsis so the result is exactly `max` wide.
  return `${trimmed.slice(0, max - 1)}…`;
}

// Whole minutes remaining until a fire time. Anything under a minute (including
// a fire time already past, if a refresh races the timer) collapses to `<1m`
// rather than showing `0m`.
export function formatRemaining(remainingMs: number): string {
  if (remainingMs < 60_000) return "<1m";
  return `${Math.floor(remainingMs / 60_000)}m`;
}

// The countdown line for the soonest pending wakeup:
//   `17:34 · 12m · <reason>`  (fire time, minutes remaining, truncated reason)
// A missing reason drops that segment; more than one pending appends
// ` · +N [6m, 11m]`, the others' minutes left, capped at MAX_OTHER_TIMES with
// `…` for the rest.
// Returns undefined when nothing is pending, so the caller clears the display.
// The HH:MM formatter is injected so tests need not depend on the machine's TZ.
export function formatCountdown(
  pending: PendingView[],
  nowMs: number,
  formatHHMM: (ms: number) => string,
): string | undefined {
  if (pending.length === 0) return undefined;
  // Soonest fire time first — that's the one we count down to.
  const sorted = [...pending].sort((a, b) => a.fireAtMs - b.fireAtMs);
  const soonest = sorted[0];
  const parts = [formatHHMM(soonest.fireAtMs), formatRemaining(soonest.fireAtMs - nowMs)];
  const reason = truncateReason(soonest.reason ?? "");
  if (reason) parts.push(reason);
  let text = parts.join(" · ");
  const others = sorted.slice(1);
  if (others.length > 0) {
    const times = others.slice(0, MAX_OTHER_TIMES).map((w) => formatRemaining(w.fireAtMs - nowMs));
    if (others.length > MAX_OTHER_TIMES) times.push("…");
    text += ` · +${others.length} [${times.join(", ")}]`;
  }
  return text;
}

// How many of the other pending wakeups list their time after `+N`; two keeps
// the status bar to one short line.
export const MAX_OTHER_TIMES = 2;

// Where the countdown shows, decided ONCE at session_start. The tmux bar is
// used only when this pane is inside tmux AND the server's global status line
// actually renders `@wakeup` (otherwise the option we set would go nowhere);
// everything else falls back to a widget above the pi editor.
export type DisplayMode = "tmux" | "widget";

export function decideDisplayMode(
  env: { TMUX?: string; TMUX_PANE?: string },
  statusLeft: string | undefined,
  statusRight: string | undefined,
): DisplayMode {
  if (!env.TMUX || !env.TMUX_PANE) return "widget";
  const left = statusLeft ?? "";
  const right = statusRight ?? "";
  if (left.includes("@wakeup") || right.includes("@wakeup")) return "tmux";
  return "widget";
}

// --- Pending wakeups file --------------------------------------------------
// Each session's pending wakeups are written to <stateDir>/<session id>.json so
// other programs can see them: diazo's machine verdict reads them to keep a
// workspace up for, and wake it before, a scheduled check. Pure here (path and
// shape); the atomic write lives in index.ts.

// $XDG_STATE_HOME/pi-wakeup, or ~/.local/state/pi-wakeup. The XDG spec says a
// relative XDG_STATE_HOME is invalid and is ignored.
export function stateDir(env: { XDG_STATE_HOME?: string }, home: string): string {
  const xdg = env.XDG_STATE_HOME;
  const base = xdg && xdg.startsWith("/") ? xdg : `${home}/.local/state`;
  return `${base}/pi-wakeup`;
}

export type PendingState = {
  session: string;
  wakeups: Array<{ fire_at: string; reason: string }>;
};

// The file's content: soonest first, each fire time RFC 3339 in UTC with the
// milliseconds dropped (a reader waking a little early is harmless).
export function pendingState(session: string, pending: PendingView[]): PendingState {
  const sorted = [...pending].sort((a, b) => a.fireAtMs - b.fireAtMs);
  return {
    session,
    wakeups: sorted.map((w) => ({
      fire_at: new Date(w.fireAtMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
      reason: w.reason ?? "",
    })),
  };
}

// --- wake_when_done --------------------------------------------------------
// A wait runs a command that itself waits for something (a PR's checks, a
// workflow run, a deploy) and wakes the session when it exits. Pure here: the
// time limit, the bounded output tail and the wake's text; the child process
// lives in index.ts.

// Every wait has a time limit, so a command that never returns cannot hold a
// session (or a workspace's idle stop) forever.
export const DEFAULT_LIMIT_MINUTES = 30;
export const MIN_LIMIT_MINUTES = 1;
export const MAX_LIMIT_MINUTES = 120;

// Omitted or not a number -> the default; otherwise floored into [MIN, MAX].
// Never throws, like clampDelaySeconds.
export function clampLimitMinutes(minutes: number | undefined): number {
  if (typeof minutes !== "number" || Number.isNaN(minutes)) return DEFAULT_LIMIT_MINUTES;
  if (minutes === Number.POSITIVE_INFINITY) return MAX_LIMIT_MINUTES;
  if (!Number.isFinite(minutes)) return MIN_LIMIT_MINUTES;
  const floored = Math.floor(minutes);
  if (floored < MIN_LIMIT_MINUTES) return MIN_LIMIT_MINUTES;
  if (floored > MAX_LIMIT_MINUTES) return MAX_LIMIT_MINUTES;
  return floored;
}

// The wake carries the last TAIL_LINES lines of the command's combined
// stdout and stderr. Only a bounded tail is kept in memory: a chatty command
// running for two hours must not grow the session process.
export const TAIL_LINES = 20;
export const MAX_TAIL_CHARS = 16_384;

// Add a chunk of output to the tail, keeping at most TAIL_LINES complete lines
// plus the partial line after them, and at most MAX_TAIL_CHARS characters.
export function appendTail(tail: string, chunk: string): string {
  let text = tail + chunk;
  const lines = text.split("\n");
  if (lines.length > TAIL_LINES + 1) text = lines.slice(-(TAIL_LINES + 1)).join("\n");
  if (text.length > MAX_TAIL_CHARS) text = text.slice(-MAX_TAIL_CHARS);
  return text;
}

// The last n lines of the tail, trailing blank lines dropped.
export function lastLines(tail: string, n = TAIL_LINES): string {
  const lines = tail.replace(/\s+$/, "").split("\n");
  return lines.slice(-n).join("\n");
}

// How a wait ended: the command exited (with a code, or by a signal), it ran
// past its time limit and was stopped, or it could not be started at all.
export type WaitOutcome =
  | { kind: "exited"; code: number | null; signal: string | null }
  | { kind: "timedOut"; limitMinutes: number }
  | { kind: "failed"; error: string };

// The message a finished wait delivers into the session.
export function waitMessage(w: {
  reason: string;
  command: string;
  outcome: WaitOutcome;
  output: string;
}): string {
  const o = w.outcome;
  let what: string;
  if (o.kind === "timedOut") {
    what = `timed out after ${o.limitMinutes} minutes and was stopped`;
  } else if (o.kind === "failed") {
    what = `could not start: ${o.error}`;
  } else if (o.code !== null) {
    what = `exited with exit code ${o.code}`;
  } else {
    what = `was killed by ${o.signal ?? "a signal"}`;
  }
  const reason = typeof w.reason === "string" ? w.reason.trim() : "";
  const head = reason ? `${reason}: the waited command ${what}.` : `The waited command ${what}.`;
  const output = lastLines(w.output ?? "");
  const shown = output ? `Last ${TAIL_LINES} lines of output:\n${output}` : "(no output)";
  return `${head}\n\nCommand: ${w.command}\n\n${shown}\n\n(wake_when_done)`;
}
