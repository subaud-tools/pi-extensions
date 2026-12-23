# pi-extensions

Extensions for the [pi](https://pi.dev) coding agent, developed in one
workspace and published as independent npm packages. Larger tools get their
own `.tools` domain (like galley/muster/hail); Channels lives at
[channels.subaud.tools](https://channels.subaud.tools).

| Package | Status | What it does |
|---|---|---|
| [`pi-quiet`](packages/pi-quiet) | ready | Calm one-line bash rendering (`ctrl+o` restores full built-in rendering), pi's shell settings honoured, `AGENT_SESSION_ID` stamped on every command from `PI_SESSION_ID`. Execution stays pi's built-in. |
| [`channels.tools`](packages/channels.tools) ([channels.subaud.tools](https://channels.subaud.tools)) | ready | Connect channel servers that push events into a live pi session — wake when idle, queue when busy — and proxy their tools. Client for the `claude/channel` convention, with a dependency-free reference server. |
| [`pi-bang`](packages/pi-bang) | new | Make `!` active: when a user-run shell command completes, trigger a model turn to react to the output (`!!` stays passive; `/bang on\|off` to toggle). Execution stays pi's built-in backend. |
| [`pi-hail`](packages/pi-hail) | new | Connect a pi session to the local hail daemon so a paired phone can watch it and drive it: registers the session, streams events, applies phone prompts as typed input, shows phone presence in the status line, and soft-locks each side against the other. |
| [`pi-auto-reload`](packages/pi-auto-reload) | new | Reload a session automatically, when it is idle, after the installed pi packages change on disk (`pi update`, kempt), so open sessions don't keep running a mix of old and new code. |
| [`pi-copy`](packages/pi-copy) | new | Copy one part of the last answer from its source text: a code block exactly as written, a quoted message, or the prose as plain text (`/copy-part`, alt+c), so it pastes cleanly into a terminal or an email. |
| [`@subaud-tools/pi-hooks`](packages/pi-hooks) | new | Run hooks written for Claude Code in pi, on any model: yours from `~/.pi/agent/hooks.json`, and a folder's own only once pi has a saved yes for it. A corrected copy of [`@cheetahbyte/pi-hooks`](https://www.npmjs.com/package/@cheetahbyte/pi-hooks). |

## Publishing standard

- One package per directory under `packages/`, npm workspaces.
- MIT, semver, `pi-package` keyword, `pi` key in `package.json`.
- CI typechecks on every push; publishing happens only from CI on a
  `<package>-v*` tag (e.g. `pi-quiet-v0.1.0`). Manual `npm publish` is not
  part of the workflow.

## Development

```bash
npm install
npm run typecheck
```

Try a package against a live pi session without installing:

```bash
pi -e ./packages/pi-quiet/src/index.ts
```
