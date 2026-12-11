import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appendTail,
  clampDelaySeconds,
  clampLimitMinutes,
  DEFAULT_LIMIT_MINUTES,
  lastLines,
  MAX_LIMIT_MINUTES,
  MAX_TAIL_CHARS,
  MIN_LIMIT_MINUTES,
  TAIL_LINES,
  waitMessage,
  decideDisplayMode,
  deliveryMode,
  formatCountdown,
  formatRemaining,
  pendingState,
  stateDir,
  truncateReason,
  wakeupMessage,
  MAX_REASON_LENGTH,
  MIN_DELAY_SECONDS,
  MAX_DELAY_SECONDS,
} from "./schedule.ts";

test("clampDelaySeconds: below the floor clamps up to the minimum", () => {
  assert.equal(clampDelaySeconds(1), MIN_DELAY_SECONDS);
  assert.equal(clampDelaySeconds(0), MIN_DELAY_SECONDS);
  assert.equal(clampDelaySeconds(-100), MIN_DELAY_SECONDS);
  assert.equal(clampDelaySeconds(59), MIN_DELAY_SECONDS);
});

test("clampDelaySeconds: above the ceiling clamps down to the maximum", () => {
  assert.equal(clampDelaySeconds(3601), MAX_DELAY_SECONDS);
  assert.equal(clampDelaySeconds(999999), MAX_DELAY_SECONDS);
});

test("clampDelaySeconds: an in-range value is floored, not rounded", () => {
  assert.equal(clampDelaySeconds(120), 120);
  assert.equal(clampDelaySeconds(120.9), 120);
  assert.equal(clampDelaySeconds(MIN_DELAY_SECONDS), MIN_DELAY_SECONDS);
  assert.equal(clampDelaySeconds(MAX_DELAY_SECONDS), MAX_DELAY_SECONDS);
});

test("clampDelaySeconds: a non-finite or non-numeric delay falls back to the minimum, never throws", () => {
  assert.equal(clampDelaySeconds(Number.NaN), MIN_DELAY_SECONDS);
  assert.equal(clampDelaySeconds(Number.POSITIVE_INFINITY), MIN_DELAY_SECONDS);
  // @ts-expect-error — deliberately passing a bad type the schema might miss
  assert.equal(clampDelaySeconds("120"), MIN_DELAY_SECONDS);
  // @ts-expect-error
  assert.equal(clampDelaySeconds(undefined), MIN_DELAY_SECONDS);
});

test("deliveryMode: idle steers a fresh turn, busy queues as followUp", () => {
  assert.equal(deliveryMode(true), "steer"); // idle
  assert.equal(deliveryMode(false), "followUp"); // busy/streaming
});

test("wakeupMessage: a reason is appended in parentheses", () => {
  assert.equal(
    wakeupMessage("check the build", "waiting on CI"),
    "check the build\n\n(scheduled wakeup — waiting on CI)",
  );
});

test("wakeupMessage: an empty or whitespace reason leaves the prompt bare", () => {
  assert.equal(wakeupMessage("check the build", ""), "check the build");
  assert.equal(wakeupMessage("check the build", "   "), "check the build");
});

// A fixed HH:MM formatter so these assertions never depend on the machine's TZ.
const clock = (ms: number) => (ms === 0 ? "17:34" : `t+${ms}`);

test("formatRemaining: whole minutes, and under a minute collapses to <1m", () => {
  assert.equal(formatRemaining(12 * 60_000), "12m");
  assert.equal(formatRemaining(12 * 60_000 + 59_000), "12m"); // floored
  assert.equal(formatRemaining(59_000), "<1m");
  assert.equal(formatRemaining(0), "<1m");
  assert.equal(formatRemaining(-5000), "<1m"); // a refresh racing the fire
});

test("truncateReason: long reasons are cut with an ellipsis, short ones pass through", () => {
  assert.equal(truncateReason("waiting on CI"), "waiting on CI");
  assert.equal(truncateReason("   waiting on CI   "), "waiting on CI"); // trimmed
  const long = "a".repeat(40);
  const out = truncateReason(long);
  assert.equal(out.length, MAX_REASON_LENGTH);
  assert.ok(out.endsWith("\u2026"));
});

test("formatCountdown: nothing pending clears the display", () => {
  assert.equal(formatCountdown([], 0, clock), undefined);
});

test("formatCountdown: soonest wakeup as time \u00b7 minutes \u00b7 reason", () => {
  const text = formatCountdown([{ fireAtMs: 0, reason: "waiting on CI" }], -12 * 60_000, clock);
  assert.equal(text, "17:34 \u00b7 12m \u00b7 waiting on CI");
});

test("formatCountdown: no reason omits that segment", () => {
  const text = formatCountdown([{ fireAtMs: 0, reason: "" }], -12 * 60_000, clock);
  assert.equal(text, "17:34 \u00b7 12m");
});

test("formatCountdown: more pending appends +N with the others' times, soonest first", () => {
  const pending = [
    { fireAtMs: 300_000, reason: "later" },
    { fireAtMs: 0, reason: "soon" },
    { fireAtMs: 600_000, reason: "latest" },
  ];
  const text = formatCountdown(pending, -60_000, clock);
  // Soonest (fireAtMs 0) drives the line; the two others become +2 with their times.
  assert.equal(text, "17:34 \u00b7 1m \u00b7 soon \u00b7 +2 [6m, 11m]");
});

test("formatCountdown: the others' times are capped, the rest shown as \u2026", () => {
  const pending = [0, 300_000, 600_000, 900_000, 1_200_000].map((fireAtMs) => ({ fireAtMs, reason: "" }));
  const text = formatCountdown(pending, -60_000, clock);
  assert.equal(text, "17:34 \u00b7 1m \u00b7 +4 [6m, 11m, \u2026]");
});

test("formatCountdown: a long reason is truncated in the line", () => {
  const text = formatCountdown(
    [{ fireAtMs: 0, reason: "x".repeat(40) }],
    -5 * 60_000,
    clock,
  );
  assert.ok(text!.includes("\u2026"));
});

test("decideDisplayMode: tmux only when in a pane AND the status renders @wakeup", () => {
  const inPane = { TMUX: "/tmp/sock,1,0", TMUX_PANE: "%3" };
  assert.equal(decideDisplayMode(inPane, "", "#{?@wakeup,x,}"), "tmux"); // status-right
  assert.equal(decideDisplayMode(inPane, "@wakeup", ""), "tmux"); // status-left
  assert.equal(decideDisplayMode(inPane, "", ""), "widget"); // config doesn't render it
  assert.equal(decideDisplayMode(inPane, undefined, undefined), "widget");
});

test("decideDisplayMode: no tmux env is always the widget", () => {
  assert.equal(decideDisplayMode({}, "@wakeup", "@wakeup"), "widget");
  assert.equal(decideDisplayMode({ TMUX: "/tmp/sock,1,0" }, "@wakeup", "@wakeup"), "widget");
  assert.equal(decideDisplayMode({ TMUX_PANE: "%3" }, "@wakeup", "@wakeup"), "widget");
});

test("stateDir: XDG_STATE_HOME wins, else ~/.local/state, each under pi-wakeup", () => {
  assert.equal(stateDir({ XDG_STATE_HOME: "/x/state" }, "/home/u"), "/x/state/pi-wakeup");
  assert.equal(stateDir({}, "/home/u"), "/home/u/.local/state/pi-wakeup");
  assert.equal(stateDir({ XDG_STATE_HOME: "" }, "/home/u"), "/home/u/.local/state/pi-wakeup");
  assert.equal(stateDir({ XDG_STATE_HOME: "relative" }, "/home/u"), "/home/u/.local/state/pi-wakeup");
});

test("pendingState: soonest first, RFC 3339 UTC with no milliseconds", () => {
  assert.deepEqual(
    pendingState("s", [
      { fireAtMs: Date.UTC(2026, 0, 2, 3, 4, 5, 678), reason: "later" },
      { fireAtMs: Date.UTC(2026, 0, 1), reason: "" },
    ]),
    {
      session: "s",
      wakeups: [
        { fire_at: "2026-01-01T00:00:00Z", reason: "" },
        { fire_at: "2026-01-02T03:04:05Z", reason: "later" },
      ],
    },
  );
});

// --- wake_when_done --------------------------------------------------------

test("clampLimitMinutes: omitted or not a number is the 30-minute default", () => {
  assert.equal(DEFAULT_LIMIT_MINUTES, 30);
  assert.equal(clampLimitMinutes(undefined), 30);
  assert.equal(clampLimitMinutes(Number.NaN), 30);
  // @ts-expect-error — a bad type the schema might miss
  assert.equal(clampLimitMinutes("10"), 30);
});

test("clampLimitMinutes: clamped to [1, 120] and floored", () => {
  assert.equal(MIN_LIMIT_MINUTES, 1);
  assert.equal(MAX_LIMIT_MINUTES, 120);
  assert.equal(clampLimitMinutes(0), 1);
  assert.equal(clampLimitMinutes(-5), 1);
  assert.equal(clampLimitMinutes(0.5), 1);
  assert.equal(clampLimitMinutes(500), 120);
  assert.equal(clampLimitMinutes(Number.POSITIVE_INFINITY), 120);
  assert.equal(clampLimitMinutes(12.9), 12);
});

test("appendTail + lastLines: keep only the last 20 lines across chunks", () => {
  let tail = "";
  for (let i = 1; i <= 50; i++) tail = appendTail(tail, `line ${i}\n`);
  const lines = lastLines(tail).split("\n");
  assert.equal(lines.length, TAIL_LINES);
  assert.equal(lines[0], "line 31");
  assert.equal(lines.at(-1), "line 50");
});

test("appendTail: a line split across chunks is joined, and a partial last line is kept", () => {
  let tail = appendTail("", "hel");
  tail = appendTail(tail, "lo\nwor");
  assert.equal(lastLines(tail), "hello\nwor");
});

test("appendTail: memory stays bounded even for one huge line", () => {
  const tail = appendTail("", "x".repeat(MAX_TAIL_CHARS * 3));
  assert.ok(tail.length <= MAX_TAIL_CHARS);
});

test("lastLines: empty output is empty", () => {
  assert.equal(lastLines(""), "");
  assert.equal(lastLines("\n\n"), "");
});

test("waitMessage: an exit carries the reason, the command, the exit code and the output", () => {
  const text = waitMessage({
    reason: "PR checks",
    command: "sh -c 'echo hi; exit 3'",
    outcome: { kind: "exited", code: 3, signal: null },
    output: "hi\n",
  });
  assert.match(text, /PR checks/);
  assert.match(text, /sh -c 'echo hi; exit 3'/);
  assert.match(text, /exit code 3/);
  assert.match(text, /\nhi\n/);
});

test("waitMessage: a signal, a time limit, a start failure and no output each say so", () => {
  assert.match(
    waitMessage({ reason: "", command: "x", outcome: { kind: "exited", code: null, signal: "SIGTERM" }, output: "" }),
    /killed by SIGTERM[\s\S]*\(no output\)/,
  );
  const timedOut = waitMessage({
    reason: "deploy",
    command: "aws cloudformation wait stack-update-complete",
    outcome: { kind: "timedOut", limitMinutes: 30 },
    output: "so far\n",
  });
  assert.match(timedOut, /timed out after 30 minutes/);
  assert.match(timedOut, /so far/);
  assert.match(
    waitMessage({ reason: "r", command: "x", outcome: { kind: "failed", error: "spawn ENOENT" }, output: "" }),
    /could not start[\s\S]*spawn ENOENT/,
  );
});
