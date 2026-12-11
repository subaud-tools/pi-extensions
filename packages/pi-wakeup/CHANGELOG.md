# Changelog

## 0.5.0

- New tool `wake_when_done(command, reason, limit_minutes?)`: runs a command that waits until something is done (`gh event listen`, `gh run watch --exit-status`, `aws cloudformation wait ...`) with the user's shell as a background process in its own process group, returns an id at once, and wakes the session when it exits (steered if idle, a `followUp` if busy) with the reason, the command, its exit code and the last 20 lines of its output. The time limit defaults to 30 minutes, clamped to 1 to 120; at the limit the process group is killed and the wake says it timed out, with the output so far. A pending wait shows in the countdown, the state file and `wakeup:pending` with its limit as `fire_at` (the format is unchanged; it is one more entry), `cancel_wakeup` kills one by id or all, session end kills them, and a `/reload` hands a running wait to the reloaded extension.

## 0.4.0

- The pending wakeups are also announced on pi's event bus as `wakeup:pending` with `{"sessionId":"<id>","wakeups":[{"fire_at":"<RFC 3339 UTC>","reason":"<text>"}]}`, soonest first, the same set the state file holds: whenever a wakeup is scheduled, fires or is cancelled, at session start (with any wakeups a reload re-armed) and at session end, with an empty list when none are pending. channels.tools reports it to its channel servers, for a program that cannot read the state file. The state file is still written.

## 0.3.0

- Each session's pending wakeups are written to `$XDG_STATE_HOME/pi-wakeup/<session id>.json` (`~/.local/state/pi-wakeup` by default) as `{"session":"<id>","wakeups":[{"fire_at":"<RFC 3339 UTC>","reason":"<text>"}]}`, soonest first, so other programs can see them. The file is written atomically (temp file and rename) whenever a wakeup is scheduled, fires or is cancelled, and removed when none are pending or the session ends. A reload keeps it; a fresh start removes one a crashed run left behind.
