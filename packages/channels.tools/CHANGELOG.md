# Changelog

## 0.10.1

- A tool call whose server sends `notifications/tools/list_changed` before its answer (diazo does when `diazo_open` unlocks its tools) returns only once the new list is registered, so the new tools are active when pi gets the result and callable in the same turn. The wait is at most 2 seconds (`TOOLS_SETTLE_MS`), then the result returns and the delay is logged; a re-list that fails doesn't fail the call. A call with no such notice waits for nothing.

## 0.10.0

- A `waiting` report says what the session waits on: `{"event":"waiting","waiting":{"kind":"tool","name":"<tool>","since":"<RFC 3339>"}}` from `tool_execution_start` (the earliest tool still running when tools run in parallel) until its `tool_execution_end`; `{"kind":"provider-error","message":"<the provider's error>","at":"<RFC 3339>"}` when a run's last assistant message stopped on an error (`agent_end`), sent at `agent_settled` (an `agent_start` before then, pi's retry, drops it) and kept until the next `agent_start`; and `{}` for nothing. It goes to every connected channel server when it changes and each time a server connects, beside activity and wakeups. `agent_settled` also clears any tool whose `tool_execution_end` never came. Only a tool's name goes out, never its arguments; a provider error's token-like runs (keys starting `sk-`, `pk-`, `ghp_`, `gho_`, `xox?-`, a `Bearer` credential, any run of 20 or more of `[A-Za-z0-9_-+/=]`) become `[redacted]`, and a name or message is cut to 300 characters. A server that doesn't know the event ignores it.

## 0.9.2

- When a channel reconnects, its tools become available again without restarting the session. Tools that were already inactive stay inactive.

## 0.9.1

- The package's homepage and README name the site at its new address, channels.subaud.tools (channels.tools redirects there). The package name stays `channels.tools`.

## 0.9.0

- A server that sends MCP's `notifications/tools/list_changed` on a live connection has its tools listed again (`tools/list` on that connection), and the new list is registered for the session and for the subagent sessions following its connections, so new tools are callable on the agent's next turn. A tool the new list lacks is dropped from the active set, as on any re-register. When notices come close together, only the newest list is kept. A shared channel's notice concerns only the session on that connection.

## 0.8.0

- While a turn or a background agent is working, the `activity` report `{"event":"activity","working":true}` is sent again every 5 minutes (`HEARTBEAT_MS`), so a server can tell a long turn from a session that went quiet. The beat starts when the session turns working, stops when it turns idle, and is cleared at `session_shutdown`. A change still reports at once; tool calls send nothing extra.

## 0.7.0

- `PI_CHANNELS_ONLY` in the session's environment, a comma-separated list of channel names as `channels.json` keys them, connects only those channels. It applies after the global and project files merge; a name with no entry is ignored. Unset or blank loads every channel, as before.

## 0.6.0

- A session's pending wake-ups are reported to every connected channel server as `{"event":"wakeups","wakeups":[{"fire_at":"<RFC 3339>"}]}`, soonest first and empty when none are pending, on each change and each time a server connects, beside the activity report. They come from pi-wakeup's `wakeup:pending` announcement on pi's event bus; only this session's are reported, never a subagent session's, and only the fire times go out.

## 0.5.1

- A shared channel that exits for a new binary no longer leaves sessions without it for 30 seconds. A shared channel that closes a live connection is reconnected at once, running `--shared` again, which starts the new channel; after one such reconnect per 30 seconds, a channel that keeps closing connections waits out the backoff as before.
- A tool call to a channel that is not connected waits up to 10 seconds for it to reconnect instead of failing at once with `channel client is closed`; if it does not come back, the call fails saying the channel is reconnecting.

## 0.5.0

- A `channels.json` entry may carry `"shared": true`. channels.tools then runs its command with `--shared` added, reads the unix socket path it prints, connects, sends a first line naming the session (`session`, `cwd`, `harness: "pi"`, `pid`, `tmux`, `tmux_pane`) and speaks the same MCP over the socket as over a child's stdio, wakes and reports included. A dropped connection is retried like a server that died, running `--shared` again first. An entry without the key is spawned over stdio as before.
- A subagent session that `@tintinweb/pi-subagents` runs in the parent's pi process no longer starts its own channel servers: the first session in the process owns the connections, and a later one registers its tools on them, so its tool calls act as the parent session, and it delivers no wakes. Its end leaves the parent's connections open.
- A server that exits or a connection that closes now fails its in-flight tool calls at once instead of after the 30-second timeout.
- A server or shared channel that ends during the handshake, `tools/list` included, is no longer taken as connected with no tools: it is retried like any other start that failed.

## 0.4.1

- An event's text can no longer end the `<channel>` block early: the `<` of any `</channel` in it (any case) is written `&lt;`. Nothing else in the text changes.
- A server's guidance is what follows the last `\n\n---\n` in an event's content, not the first, so that sequence inside the body stays body. A server whose guidance itself contains the sequence would now have it split there.

## 0.4.0

- channels.tools reports the session's activity to every connected channel server: `notifications/channels/report` with `{ event: "activity", working }`. Working is true while a turn runs (pi's `agent_start` until `agent_settled`) or any background agent does (`@tintinweb/pi-subagents`' `subagents:started`, by id, until its `subagents:completed` or `subagents:failed`). It is sent whenever that changes, and to a server each time it connects, a retry reconnect included. A server that does not know the event ignores it.

## 0.3.0

- An event whose meta carries a `report` token is reported back to its server with `notifications/channels/report`: `held` when it is buffered mid-turn, `landed` once its envelope is in a turn's context, and `turn_ended` when that turn settles.
