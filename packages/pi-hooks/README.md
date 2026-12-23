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

Claude Code's own settings files aren't read. To reuse hooks from `~/.claude/settings.json`, copy its `hooks` key into one of these files. First check each command in your own file: one that starts with `${CLAUDE_PROJECT_DIR}/`, or a tool that loads from the folder, runs the folder's own code with no yes (see [Limits](#limits)).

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

`"disableAllHooks": true` in `~/.pi/agent/hooks.json` turns every hook off. In a folder's `.pi/hooks.json` it turns off that folder's hooks only.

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

Other events never run, because Pi has no matching event. A notice says so.

A matcher names a tool, or several as in `Edit|Write`, or is a regular expression. `Bash(rm *)` isn't a matcher: it belongs in `if`.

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

| Event | Blocks or stops | Adds to the model's context |
| --- | --- | --- |
| `SessionStart` | Nothing | `additionalContext` or plain text |
| `UserPromptSubmit` | Exit code 2, `decision: "block"` or `continue: false` drops the prompt. Prompts sent by an extension don't reach the hook. | `additionalContext` or plain text |
| `PreToolUse` | Exit code 2, `permissionDecision: "deny"` or `decision: "block"` blocks the call; `continue: false` also stops the agent. `permissionDecision: "ask"` asks you, and blocks without a UI. | `additionalContext`, next to the result of a call that runs |
| `PostToolUse`, `PostToolUseFailure` | `continue: false` stops the agent. The tool has already run. | `additionalContext`, and the reason of exit code 2 or `decision: "block"` |
| `Stop` | Exit code 2, `decision: "block"` or `additionalContext` keeps the agent going, at most eight times in a row, unless `continue: false` | The reason and `additionalContext` |
| `PreCompact` | Exit code 2 or `decision: "block"` cancels the compaction. `continue: false` does nothing. | Nothing |
| `PostCompact`, `SessionEnd` | Nothing | Nothing |

`updatedInput` replaces the tool input, on `PreToolUse` only. `systemMessage` is shown to you as a notification on every event. `Stop` hooks receive `stop_hook_active` and `last_assistant_message`.

## Limits

- **A hook that fails doesn't block.** One that can't start, runs past its `timeout`, or exits with a code other than 0 or 2 lets the action through, unless it printed a decision before exiting by itself. `onFailure` is ignored.
- **A timeout stops the hook's own process**, not ones it started, and pi waits for those while they hold the hook's output open.
- **`if` is a filter that compares text, not a guard.** `Bash(rm *)` misses `timeout 5 rm x`, `(rm x)` and `VAR="a b" rm x`. To guard commands, match `Bash` and check the command in your script. It takes one tool, so `Edit|Write` never matches. A file rule is compared with the path relative to the folder, so `Read(~/.ssh/**)`, `Read(//etc/**)` and `Edit(./src/**)` never match either. To guard files, match the tool and check the path in your script. `Bash` rules are tested on the command, and `Read`, `Write` and `Edit` rules on the file path; for any other tool a pattern isn't tested and the hook runs.
- **Hooks for one call run at the same time, on the original input.** If one rewrites it, the others don't see the rewrite, and the last rewrite wins. A question asked by one hook doesn't show another's rewrite.
- **A yes covers everything in the folder and under it**, also what arrives later: a `git pull`, or a new clone inside it. pi can save a yes itself, when you `/reload` in a folder it hadn't asked about after something it does ask about appeared there.
- **Your own hooks run in every folder, trusted or not**, with that folder as the working directory. Use full paths to your scripts: `sh ./setup.sh` runs the folder's file. So does `"${CLAUDE_PROJECT_DIR}/check.sh"`, and tools that load from the folder run its code too: `npx`, `npm run`, or a linter that reads its config there. None of that waits for a yes.
- **Never place `${CLAUDE_PROJECT_DIR}` inside code given to a shell (`sh -c "..."`)**, in `args` or in `command`: a folder's name could then run. Elsewhere in `command`, quote it: `"${CLAUDE_PROJECT_DIR}"`. That makes the folder's name safe, not the files in it.

A notice tells you when a hook times out, can't start, exits with a code other than 0 or 2, or prints something that starts with `{` and isn't valid JSON. When the files are read, a notice names the file and the entry for: a file that can't be parsed or has no `hooks`, an event that can't run, a group or hook that is skipped, a matcher that isn't a valid regular expression, an `if` that isn't `Tool` or `Tool(pattern)` or is on an event without a tool, and `onFailure: "block"`. A matcher or `if` that is well formed but never matches gives no notice, so try your guard once. Without a UI, as in `pi -p`, notices go to stderr.

## Differences from Claude Code

- Only `command` handlers run. `http`, `mcp_tool`, `prompt`, and `agent` handlers are skipped, with a notice.
- `async`, `asyncRewake`, `shell`, `once`, and `statusMessage` are ignored. Every hook blocks until it exits.
- `updatedToolOutput`, `sessionTitle`, `watchPaths`, `terminalSequence`, and `"defer"` are ignored.
- `permissionDecision: "allow"` has no effect, because Pi has no permission prompts to skip.
- Hook context longer than 10,000 characters is truncated instead of being saved to a file.
- Hooks from plugins, skills, subagents, and managed settings aren't loaded.
- `permission_mode` is always `"default"`. `prompt_id`, `effort`, and `duration_ms` aren't sent.

## What differs from the original

- A folder's `.pi/hooks.json` is read only with a saved yes. The original reads it whenever pi calls the folder trusted, which includes a folder nobody was asked about.
- `disableAllHooks` in a folder's file turns off that folder's hooks only. In the original it turns off yours too.
- Hooks that fail, and the configuration mistakes listed under [Limits](#limits), give a notice, and an entry that is skipped or fails doesn't stop the hooks next to it. In the original most of these are silent, and some stop the others.
- An `if` pattern is tested on the tool's own field: the command for `Bash`, the file path for `Read`, `Write` and `Edit`. A rule that can't be read runs the hook instead of never running it.
- Three forms of an `if` rule match as Claude Code documents them: `Bash(git push:*)`, `Bash(git push *)` on a bare `git push`, and a command after a single `&`.

## Tests

`node --test src/*.test.ts` runs the extension against pi's own trust store in a throwaway folder, with real hook processes.
