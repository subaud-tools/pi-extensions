# Changelog

## 0.4.0

- The pending wakeups are also announced on pi's event bus as `wakeup:pending` with `{"sessionId":"<id>","wakeups":[{"fire_at":"<RFC 3339 UTC>","reason":"<text>"}]}`, soonest first, the same set the state file holds: whenever a wakeup is scheduled, fires or is cancelled, at session start (with any wakeups a reload re-armed) and at session end, with an empty list when none are pending. channels.tools reports it to its channel servers, for a program that cannot read the state file. The state file is still written.

## 0.3.0

- Each session's pending wakeups are written to `$XDG_STATE_HOME/pi-wakeup/<session id>.json` (`~/.local/state/pi-wakeup` by default) as `{"session":"<id>","wakeups":[{"fire_at":"<RFC 3339 UTC>","reason":"<text>"}]}`, soonest first, so other programs can see them. The file is written atomically (temp file and rename) whenever a wakeup is scheduled, fires or is cancelled, and removed when none are pending or the session ends. A reload keeps it; a fresh start removes one a crashed run left behind.
