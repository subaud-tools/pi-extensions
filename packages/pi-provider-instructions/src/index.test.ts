import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import providerInstructions, { createProviderInstructions, SECTION } from "./index.ts";

type Handler = (event: any, ctx: any) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler>();
  return {
    pi: { on: (name: string, h: Handler) => handlers.set(name, h) },
    start: (provider: string, sections: Record<string, string>) => {
      const event = { systemPrompt: "prompt", systemPromptOptions: { sections } };
      const ret = handlers.get("before_agent_start")!(event, { model: { provider, id: "m" } });
      return { event, ret };
    },
  };
}

function dirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ppi-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

test("under openai-codex the provider's file is added as a prompt section", () => {
  const { pi, start } = fakePi();
  createProviderInstructions(pi, { dir: dirWith({ "openai-codex.md": "rules\n" }) });
  const { event, ret } = start("openai-codex", { other: "x" });
  assert.deepEqual(event.systemPromptOptions.sections, { other: "x", [SECTION]: "rules" });
  assert.equal(ret, undefined);
  assert.equal(event.systemPrompt, "prompt");
});

test("under claude-bridge the sections are unchanged", () => {
  const { pi, start } = fakePi();
  createProviderInstructions(pi, { dir: dirWith({ "openai-codex.md": "rules\n" }) });
  const before = { other: "x" };
  const { event, ret } = start("claude-bridge", { ...before });
  assert.deepEqual(event.systemPromptOptions.sections, before);
  assert.equal(ret, undefined);
  assert.equal(event.systemPrompt, "prompt");
});

test("the package ships openai-codex.md, and its default adds it under openai-codex", () => {
  const { pi, start } = fakePi();
  providerInstructions(pi as any);
  const { event } = start("openai-codex", {});
  const added = event.systemPromptOptions.sections[SECTION];
  assert.ok(added && added.length > 0);
  assert.ok(added.split("\n").length <= 25);
});
