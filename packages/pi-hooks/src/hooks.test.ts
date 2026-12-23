import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, matchesIf } from "./hooks.ts";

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
  assert.equal(problems[1], `${folder}: the PreToolUse matcher "Bash(" isn't a valid pattern, so its hooks never run`);
});
