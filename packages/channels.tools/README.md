# channels.tools

Channels for the [pi](https://pi.dev) coding agent. Connect **channel
servers** — small local processes that push events into a live session — and
the session becomes reachable by your other tools: a push **wakes it when
idle** and **queues, coalesced, when it's mid-turn**. Each server's tools are
registered so the agent can act on what arrived.

Mail buses, code-review servers, CI and file watchers — anything on your
machine that can speak the (simple) protocol below can drive an agent
session. Servers are subprocesses the session itself spawns from your config;
nothing listens on a network.

Site: [channels.subaud.tools](https://channels.subaud.tools)


**One-shot runs.** In pi's `print` and `json` modes (`pi -p`, `pi --mode json`) a channel event is logged, not delivered: a wake would start a turn beside the run's single prompt, and pi would refuse that prompt ("Agent is already processing a prompt"). The channels' tools stay available. Interactive (`tui`) and `rpc` sessions wake as usual.

## Install

```bash
pi install npm:channels.tools
```

## Configure

`~/.pi/agent/channels.json` (global) or `<project>/.pi/channels.json`
(project wins on name collision). Nothing connects until one of these files
exists:

```json
{ "channelServers": {
    "file":  { "command": "node", "args": ["examples/file-channel.js", "inbox.txt"] },
    "my-bus": { "command": "mybus", "args": ["channel"], "env": {}, "cwd": "." }
} }
```

An entry with `"shared": true` connects to the tool's one shared channel
instead of starting a server per session: channels.tools runs `command` with
`args` plus `--shared`, which prints a unix socket's path, connects, sends a
first line naming the session (`{"session", "cwd", "harness": "pi", "pid",
"tmux", "tmux_pane"}`), then speaks the same MCP as over stdio. A shared channel that closes a live
connection is exiting for a new binary, so channels.tools runs `--shared`
again at once (it starts the replacement) and reconnects; after that, a
dropped connection is retried with backoff like a crashed server.
An entry without the key is spawned over stdio as before.

Real-world servers: [muster](https://muster.subaud.tools) (`muster channel`, a
multi-agent mail bus) and galley (`galley channel`, document review) both
speak this protocol.

### Loading only some channels

Set `PI_CHANNELS_ONLY` in the session's environment to a comma-separated list
of channel names, as `channels.json` keys them, and only those channels
connect. The filter applies after the global and project files merge; a name
with no entry is ignored. Unset or blank loads every channel.

```bash
PI_CHANNELS_ONLY=my-bus,file pi
```

## Behavior

- An event arriving while the session is idle starts a turn immediately
  (delivered as a steer with the server's event payload).
- Events arriving mid-turn are buffered and delivered coalesced once the turn
  settles (pi's `agent_settled`, not `agent_end`) — a running turn is never
  interrupted.
- Each server's tools are registered under their own names, so instructions a
  server hands the agent stay literally true.
- `AGENT_SESSION_ID` is passed into each server's environment at spawn, and never written to the host process's environment; a server reads it at startup to scope itself to the session that spawned it. A retry respawn carries the same id.
- Identity for the session's own bash commands is not this package's job: pi sets `PI_SESSION_ID` per command, and on this rig [pi-quiet](../pi-quiet) copies it to `AGENT_SESSION_ID`, so a rig without pi-quiet has no `AGENT_SESSION_ID` in shell commands.
- A server that crashes is retried with backoff; its tools re-register on
  reconnect. A misbehaving or non-conforming process is killed and logged.
- A tool call to a channel that is not connected waits up to 10 seconds for
  it to reconnect, then fails saying the channel is reconnecting.
- Subagent sessions that `@tintinweb/pi-subagents` runs inside the parent's
  pi process open no connections of their own: they register their tools on
  the parent session's connections, so their calls act as the parent session,
  and they never deliver wakes.

## Coordinating with pi-tmux-bridge

[pi-tmux-bridge](../pi-tmux-bridge) runs muster's Stop hook on every settle and
starts a turn when mail is unread. pi queues every turn requested during a
settle and runs them in order, so when both extensions start one for the same
mail, the second turn is stale. To let pi-tmux-bridge stand down, this
extension announces on `pi.events`:

| Channel | Payload | When |
|---|---|---|
| `channels:pending` | `{ sessionId, count }` | the number of held events changes (arrival mid-turn, flush at settle, session start) |
| `channels:delivered` | `{ sessionId }` | an event was delivered as a turn (never in a one-shot run) |

`sessionId` is the session that loaded this instance, so a child session
sharing the bus is not mistaken for its parent.

## The protocol

A channel server is a subprocess speaking **newline-delimited JSON-RPC 2.0
over stdio** (no `Content-Length` framing, no network, no ports).

1. **Handshake** — client sends `initialize`; the server's result must
   declare `capabilities.experimental["claude/channel"]` and may include an
   `instructions` string (injected as guidance) and `tools` (see below).
   Servers not declaring the capability are rejected.
2. **Events** — the server pushes `notifications/claude/channel` with a
   `params` payload: freeform text plus optional `meta` attributes
   (`count`, `thread_id`, `from`, …). Multiple notifications may be
   coalesced by the client; servers that pre-coalesce should say how many
   events one push represents in `meta.count`.
3. **Tools** — servers may expose tools (name, description, JSON-schema
   input). The client registers them with pi and proxies invocations via
   `tools/call`. A server that sends `notifications/tools/list_changed` has
   its tools listed again and registered anew, callable on the next turn.
4. **Shutdown** — SIGTERM on session end (SIGKILL after a grace period).

The reference server in [`examples/file-channel.js`](examples/file-channel.js)
implements the whole convention dependency-free (the server itself is ~60
lines; the rest of the file is the demo): append a line to a watched file and
an idle pi session wakes with it.

```bash
node examples/file-channel.js --demo          # narrated walkthrough, no pi needed
node examples/file-channel.js --demo --wire   # the same exchange as raw wire frames
```

## Test

```bash
npm test                        # unit, no binaries needed
node --test test/live.test.ts   # integration; skips servers not installed
```
