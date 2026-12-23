import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interpret, loadConfig, matchesIf } from "./hooks.ts";

const runs = (rule: string, command: string) => matchesIf(rule, "Bash", { command }, "/");

test("a trailing :* in an if rule means the same as a trailing space and *", () => {
  assert.equal(runs("Bash(git push:*)", "git push origin main"), true);
  assert.equal(runs("Bash(git push:*)", "git pull"), false);
});

test("a trailing space and * in an if rule also matches the bare command", () => {
  assert.equal(runs("Bash(git push *)", "git push"), true);
  assert.equal(runs("Bash(ls *)", "lsof"), false);
});

test("an if rule is tested on a command after a single &", () => {
  assert.equal(runs("Bash(rm *)", "sleep 1 & rm -rf build"), true);
});

test("a hooks file that can't be parsed and a matcher that isn't a pattern are reported", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-hooks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home.json");
  const folder = join(dir, "folder.json");
  writeFileSync(home, "{ not json");
  writeFileSync(folder, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash(", hooks: [] }, { matcher: "*", hooks: [] }] } }));
  const { problems } = loadConfig(home, folder);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /home\.json/);
  assert.equal(problems[1], `${folder}: PreToolUse: the matcher "Bash(" isn't a valid pattern, so its hooks never run`);
});

test("an if rule is tested on the tool's own field, not on a stray one", () => {
  const matchesOn = (rule: string, tool: string, input: object) => matchesIf(rule, tool, { ...input }, "/work");
  assert.equal(matchesOn("Write(.env)", "Write", { file_path: "/work/.env", command: "x" }), true);
  assert.equal(matchesOn("Bash(rm *)", "Bash", { command: "ls", file_path: "/work/rm x" }), false);
  assert.equal(matchesOn("mcp__db(x)", "mcp__db", { command: "ls" }), true, "a tool with no field to test runs the hook");
});

for (const rule of ["Bash(rm *", "Bash rm *"]) {
  test(`an if that isn't Tool or Tool(pattern) runs the hook: ${rule}`, () => {
    assert.equal(runs(rule, "ls"), true);
  });
}

const noop = { type: "command", command: "true" };
const reported: [string, string, unknown, string][] = [
  ["a malformed if", "PreToolUse", { hooks: [{ ...noop, if: "Bash(rm *" }] }, `"Bash(rm *" isn't Tool or Tool(pattern), so the hook runs on every call its matcher allows`],
  ["an if on an event without a tool", "Stop", { hooks: [{ ...noop, if: "Bash(rm *)" }] }, "if only works on tool events, so the hook never runs"],
  ["a null group", "PreToolUse", null, "a group has no hooks list, so it is skipped"],
  ["a group with no hooks list", "PreToolUse", { matcher: "Bash" }, "a group has no hooks list, so it is skipped"],
  ["a handler with no command", "PreToolUse", { hooks: [{ type: "command" }] }, "a hook has no command, so it is skipped"],
  ["a null handler", "PreToolUse", { hooks: [null] }, "a hook has no command, so it is skipped"],
  ["a handler type pi-hooks doesn't run", "PreToolUse", { hooks: [{ type: "prompt", prompt: "ok?" }] }, `"prompt" hooks don't run in pi, so it is skipped`],
  ["onFailure block", "PreToolUse", { hooks: [{ ...noop, onFailure: "block" }] }, `onFailure "block" doesn't work in pi, so a hook that fails lets the action through`],
];
for (const [name, event, group, problem] of reported) {
  test(`${name} is reported once at load, with its file and event`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-hooks-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const home = join(dir, "home.json");
    writeFileSync(home, JSON.stringify({ hooks: { [event]: [group] } }));
    assert.deepEqual(loadConfig(home).problems, [`${home}: ${event}: ${problem}`]);
  });
}

test("an exit code other than 0 or 2 is reported, whatever the hook printed", () => {
  const { notices } = interpret("PreToolUse", { stdout: '{"continue":true}', stderr: "boom", code: 1 });
  assert.deepEqual(notices, ["PreToolUse hook failed with status 1: boom"]);
});

test("output that starts with { and isn't valid JSON is reported", () => {
  const { notices } = interpret("PreToolUse", { stdout: '{"decision":"block"} done', stderr: "", code: 0 });
  assert.deepEqual(notices, ["PreToolUse hook printed invalid JSON"]);
});
