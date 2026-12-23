# @subaud-tools/pi-hooks

A pi extension that runs [hooks written for Claude Code](https://code.claude.com/docs/en/hooks) in pi, on any model. Your own hooks run everywhere; a folder's hooks run only once pi has a saved yes for that folder.

It is a corrected copy of [`@cheetahbyte/pi-hooks`](https://www.npmjs.com/package/@cheetahbyte/pi-hooks) 0.3.0 by Leonhard Breuer (MIT, from [pi-kit](https://github.com/cheetahbyte/pi-kit)). [What differs](#what-differs-from-the-original) is listed below.

## Install

```sh
pi install npm:@subaud-tools/pi-hooks
```

It needs pi 0.99.0 or later, the oldest version it is tested against; it is developed against 1.11. Don't load it next to `@cheetahbyte/pi-hooks`: every hook would run twice, and the original would still run an untrusted folder's hooks.

Or try it against a live session without installing:

```sh
pi -e ./packages/pi-hooks/src/index.ts
```

## Configuration files

| File | Whose | Read when |
| --- | --- | --- |
| `~/.pi/agent/hooks.json` | Yours, in every folder | Always |
| `.pi/hooks.json` | One folder's | pi trusts the folder in this session, and its trust store holds a yes for the folder or one above it |

A hook runs any command with your permissions. pi doesn't ask about a folder whose only pi file is `.pi/hooks.json`, and calls it trusted, so a repo you just cloned could run commands when you open pi in it. This extension therefore also looks for the yes that `/trust` saves in `~/.pi/agent/trust.json`. `--approve`, "Trust (this session only)" and `defaultProjectTrust: "always"` save nothing, so they don't run a folder's hooks. When a folder has hooks that weren't read, one notice says so:

> This folder has hooks, and pi has no saved yes for it. To run them: /trust, then /reload.

If you had told pi not to trust the folder, restart pi after `/trust` instead of `/reload`.

Claude Code's own settings files aren't read. To reuse hooks from `~/.claude/settings.json`, copy its `hooks` key into one of these files:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "sh ~/.agents/hooks/guard.sh" }] }
    ]
  }
}
```

A folder's hooks are added to yours, so both run. A handler that appears in both files runs once.

`"disableAllHooks": true` in `~/.pi/agent/hooks.json` turns every hook off. In a folder's `.pi/hooks.json` it turns off that folder's hooks only: a folder can't turn yours off.

Files are read when a session starts and on `/reload`.

## Supported events

| Hook event | Pi event | Matcher tests |
| --- | --- | --- |
| `SessionStart` | `session_start`, and `session_compact` with source `compact` | `startup`, `resume`, `clear`, `fork`, `compact` |
| `UserPromptSubmit` | `input` | No matcher |
| `PreToolUse` | `tool_call` | Tool name |
| `PostToolUse` | `tool_result` without an error | Tool name |
| `PostToolUseFailure` | `tool_result` with an error | Tool name |
| `Stop` | `agent_end` | No matcher |
| `PreCompact` | `session_before_compact` | `manual` or `auto` |
| `PostCompact` | `session_compact` | `manual` or `auto` |
| `SessionEnd` | `session_shutdown` | `clear`, `resume`, or `other` |

Other events are ignored, because Pi has no matching event.

## Tool names and input

Hooks see Claude Code's names for Pi's built-in tools, so existing matchers and scripts keep working:

| Pi tool | Name in hooks | Added input fields |
| --- | --- | --- |
| `bash` | `Bash` | None. `command` has the same name. |
| `read` | `Read` | `file_path` (absolute) |
| `write` | `Write` | `file_path` (absolute) |
| `edit` | `Edit` | `file_path` (absolute), and `old_string` and `new_string` from the first edit |
| `grep` | `Grep` | None |
| `find` | `Glob` | None |

A matcher is tested against both names, so `bash` also matches. Other tools, such as MCP tools, keep their Pi names.

Pi's own input fields stay in `tool_input` next to the added ones. When a hook returns `updatedInput`, the added fields are translated back.

## What hooks can do

| Output | Effect in Pi |
| --- | --- |
| `additionalContext`, or plain text from `SessionStart` and `UserPromptSubmit` | Added to the model's context as a hidden message, or next to the tool result for tool events. |
| Exit code 2, `permissionDecision: "deny"`, or `decision: "block"` | Blocks the tool call, prompt, or compaction. On `Stop`, the agent continues with the reason. On `PostToolUse`, the reason is added to the tool result. |
| `permissionDecision: "ask"` | Asks you to confirm the tool call. Without a UI, the call is blocked. |
| `updatedInput` | Replaces the tool input. |
| `continue: false` | Stops the agent. |
| `systemMessage` | Shown to you as a notification. |

`Stop` hooks receive `stop_hook_active` and `last_assistant_message`. A `Stop` hook can keep the agent going at most eight times in a row.

A hook that can't start, or runs past its `timeout`, decides nothing: the tool call goes ahead, as in Claude Code, and a notice names the hook. Don't rely on a stalled hook to block. Without a UI, as in `pi -p`, notices go to stderr.

Matchers, the `if` field, `timeout`, exec form with `args`, and `${CLAUDE_PROJECT_DIR}` work as documented for Claude Code. The `if` field handles `Tool(pattern)` rules for Bash commands and file paths.

## Differences from Claude Code

- Only `command` handlers run. `http`, `mcp_tool`, `prompt`, and `agent` handlers are skipped.
- `async`, `asyncRewake`, `shell`, `once`, and `statusMessage` are ignored. Every hook blocks until it exits.
- `updatedToolOutput`, `sessionTitle`, `watchPaths`, `terminalSequence`, and `"defer"` are ignored.
- `permissionDecision: "allow"` has no effect, because Pi has no permission prompts to skip.
- Hook context longer than 10,000 characters is truncated instead of being saved to a file.
- Hooks from plugins, skills, subagents, and managed settings aren't loaded.
- `permission_mode` is always `"default"`. `prompt_id`, `effort`, and `duration_ms` aren't sent.
- `onFailure` is ignored: a hook that fails or times out never blocks.

## What differs from the original

- A folder's `.pi/hooks.json` is read only with a saved yes. The original reads it whenever pi calls the folder trusted, which includes a folder nobody was asked about.
- `disableAllHooks` in a folder's file turns off that folder's hooks only. In the original it turns off yours too.
- A guard is no longer dropped without a word. There is a notice when a hook times out or can't start, when a matcher isn't a valid pattern, and when a hooks file can't be parsed, and notices reach stderr without a UI.
- Three forms of an `if` rule match as Claude Code documents them: `Bash(git push:*)`, `Bash(git push *)` on a bare `git push`, and a command after a single `&`.

## Tests

`node --test src/*.test.ts` runs the extension against pi's own trust store in a throwaway folder, with real hook processes.
