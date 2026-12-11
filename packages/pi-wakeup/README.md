# pi-wakeup

A pi extension giving a running session three tools to pace itself — the pi analog of Claude Code's `ScheduleWakeup` in dynamic mode.

## Tools

- **`schedule_wakeup(delay_seconds, prompt, reason?)`** — ask to be woken after a delay. When the timer fires, `prompt` is delivered back into the session: immediately as a steered turn if the session is idle, or queued as a `followUp` if a turn is already running. `delay_seconds` is clamped to `[60, 3600]`. Returns a wakeup id.
- **`wake_when_done(command, reason, limit_minutes?)`** — run a command that itself waits until something is done, in the background, and be woken the moment it exits. The command runs with the user's shell (`$SHELL -c`, else `/bin/sh -c`) in the session's directory, as a child process of pi in its own process group; the tool returns an id (`wait-N`) at once, so nothing in the session waits. When the command exits, the session is woken exactly as a timer wakes it (steered if idle, a `followUp` if busy) with the reason, the command, its exit code and the last 20 lines of its combined stdout and stderr (only a bounded tail is kept in memory). `limit_minutes` defaults to 30 and is clamped to `[1, 120]`; at the limit the process group is killed (`SIGTERM`, then `SIGKILL` if it lingers) and the wake says it timed out, with the output so far.
- **`cancel_wakeup(id?)`** — cancel one pending wakeup or wait by id (a wait's command is killed), or every pending one when the id is omitted.

Use `wake_when_done` whenever a command can wait for the thing; use `schedule_wakeup` only when none can (a wait on a person, a rate-limit window). Commands that wait:

| What the session waits on | The command |
|---|---|
| A pull request's checks or merge | `gh event listen --resource <PR URL> --event com.github.pull_request.check_suite.status.changed.v1,com.github.pull_request.state.changed.v1` |
| A release or any other GitHub workflow run | `gh run watch <run> --exit-status` |
| An AWS deploy | `aws cloudformation wait stack-update-complete --stack-name <stack>` (or its create or delete form) |
| A long local test run | the test command itself |

`gh event listen` reports only events after it attaches, so read the pull request's state once after starting the wait.

## Countdown

While a wakeup is pending, the session shows a live countdown to the soonest one: `17:34 · 12m · <reason>` (local fire time, whole minutes left, a truncated reason). Under a minute reads `<1m`; a missing reason drops that segment; more than one pending appends ` · +N [6m, 11m]`, the minutes left on the next two others (`…` when there are more). It re-renders every 30 s (an unref'd interval) and immediately on schedule / fire / cancel / delivery failure, and clears when nothing is pending or on shutdown.

Where it shows is decided once at session start:

- **tmux bar** — if this pane is inside tmux (`$TMUX` + `$TMUX_PANE`) *and* the server's global `status-left` / `status-right` already renders `@wakeup`, the countdown is written to the pane-session user option `@wakeup` (muster's `@muster_inbox` pattern) and nothing is drawn in the pi pane. Add this to your tmux `status-right` to render it:

  ```tmux
  set -g status-right '#{?@wakeup,⏰ #{@wakeup}  ,}'
  ```

- **above the editor** — otherwise (no tmux, or a config that doesn't render `@wakeup`), one line via `ctx.ui.setWidget("wakeup", …)` above the pi editor.

Every tmux / UI call is best-effort: a failure in a timer callback is caught and logged, never thrown.

## Design

- **Session-local.** A wakeup is an in-process `setTimeout`, not a cron job. It lives and dies with the session, and survives `/reload`: the pending wakeups are handed to the reloaded extension, which re-arms each one for the time it had left. A wait's command keeps running across `/reload` (the reloaded extension takes over its process and its time limit) and is killed when the session ends; if pi exits without ending the session, an exit hook kills its process group with `SIGKILL`. Only a pi killed outright leaves a waiting command running. A wait is one more pending entry: it shows in the countdown and the state file below, with its time limit as the fire time. This is deliberate: subagents and pacing in pi are in-process (the muster-teammate shape is shelved), and cross-session scheduling is a different product (`cron` + `pi -p`), not this tool.
- **Busy-gated delivery.** `agent_start` / `agent_settled` track whether a turn is running; delivery picks `steer` (idle) or `followUp` (busy) accordingly, so a wakeup never interrupts a turn in flight.
- **Best-effort.** Every handler and the timer callback swallow-and-log on error — a missed wakeup must never take the session process down. The pure decisions (clamp, delivery mode, message shape) live in `src/schedule.ts` and are unit-tested with zero mocking; `src/index.ts` is the thin pi wiring, in the same split the guardrails package uses.
- **Persistence.** Each schedule / fire / cancel is written with `pi.appendEntry` so the session transcript records the wakeup lifecycle.
- **Visible to other programs.** The pending wakeups are also written to `$XDG_STATE_HOME/pi-wakeup/<session id>.json` (`~/.local/state/pi-wakeup` by default): `{"session":"<id>","wakeups":[{"fire_at":"2026-11-06T18:10:00Z","reason":"CI"}]}`, soonest first, fire times in UTC. It is rewritten atomically on every schedule, fire and cancel and removed when none are pending or the session ends, so a workspace's idle stop can keep the machine up for a pending wakeup and start it again before one. The same set is announced on pi's event bus as `wakeup:pending`, `{"sessionId":"<id>","wakeups":[...]}`, on each change, at session start and at session end (an empty list when none are pending), so another extension such as channels.tools can pass it on.

## Known follow-up

**Re-arming a pending wakeup across a session *resume* is not yet implemented.** The extension API exposes no entry read-back, and reconstructing pending wakeups by parsing the transcript blind is exactly the kind of vacuous code this project avoids. Within a live session, wakeups fire; a session closed with a pending wakeup drops it on resume. When pi exposes a custom-entry reader (or a resume hook carrying prior entries), `SessionStartEvent.reason === "resume"` is the place to re-arm from the persisted `wakeup_scheduled` / `wakeup_fired` / `wakeup_cancelled` records.

## Tests

`node --test src/*.test.ts` — pure clamp/delivery/message logic plus the wired tool behavior (registration, idle-vs-busy delivery, clamp, cancel-one, cancel-all, a throwing `sendMessage` contained, shutdown cleanup) against a fake pi with an injectable timer. `wake_when_done`'s tests run real short commands (an exit code and output, a process group killed at its limit, cancel, shutdown, a reload handing a running command over).

## Install

```sh
pi install npm:pi-wakeup
```
