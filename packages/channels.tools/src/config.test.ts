import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadChannelConfig } from "./config.ts";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "pi-channels-config-"));
}

test("returns empty when no config files exist", () => {
  const home = scratch();
  const cwd = scratch();
  assert.deepEqual(loadChannelConfig({ home, cwd }), {});
});

test("reads the global config", () => {
  const home = scratch();
  const cwd = scratch();
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(home, ".pi", "agent", "channels.json"),
    JSON.stringify({ channelServers: { "muster-channel": { command: "muster", args: ["channel"] } } }),
  );
  assert.deepEqual(loadChannelConfig({ home, cwd }), {
    "muster-channel": { command: "muster", args: ["channel"] },
  });
});

test("project config overrides global by name and adds new names", () => {
  const home = scratch();
  const cwd = scratch();
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(home, ".pi", "agent", "channels.json"),
    JSON.stringify({ channelServers: { galley: { command: "galley", args: ["channel"] } } }),
  );
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "channels.json"),
    JSON.stringify({
      channelServers: {
        galley: { command: "galley", args: ["channel", "--scope", "."] },
        "muster-channel": { command: "muster", args: ["channel"] },
      },
    }),
  );
  assert.deepEqual(loadChannelConfig({ home, cwd }), {
    galley: { command: "galley", args: ["channel", "--scope", "."] },
    "muster-channel": { command: "muster", args: ["channel"] },
  });
});

test("malformed JSON is skipped, not thrown", () => {
  const home = scratch();
  const cwd = scratch();
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "channels.json"), "{ not json");
  assert.deepEqual(loadChannelConfig({ home, cwd }), {});
});

test("entries without a command string are rejected", () => {
  const home = scratch();
  const cwd = scratch();
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(
    join(home, ".pi", "agent", "channels.json"),
    JSON.stringify({ channelServers: { broken: { args: ["x"] }, ok: { command: "muster" } } }),
  );
  assert.deepEqual(loadChannelConfig({ home, cwd }), { ok: { command: "muster" } });
});

const nine = ["casebook", "cull", "diazo", "galley", "imprint", "kempt", "muda", "muster-channel", "sift"];

function globalWith(names: string[]): string {
  const home = scratch();
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  const servers: Record<string, { command: string }> = {};
  for (const n of names) servers[n] = { command: n };
  writeFileSync(join(home, ".pi", "agent", "channels.json"), JSON.stringify({ channelServers: servers }));
  return home;
}

test("PI_CHANNELS_ONLY keeps only the named channels", () => {
  const home = globalWith(nine);
  const got = loadChannelConfig({ home, cwd: scratch(), only: "diazo,muster-channel,galley,imprint" });
  assert.deepEqual(Object.keys(got).sort(), ["diazo", "galley", "imprint", "muster-channel"]);
});

test("a blank PI_CHANNELS_ONLY loads every channel", () => {
  const home = globalWith(nine);
  assert.deepEqual(Object.keys(loadChannelConfig({ home, cwd: scratch(), only: " " })).sort(), nine);
  assert.deepEqual(Object.keys(loadChannelConfig({ home, cwd: scratch(), only: undefined })).sort(), nine);
});

test("a name with no entry is ignored", () => {
  const home = globalWith(nine);
  assert.deepEqual(Object.keys(loadChannelConfig({ home, cwd: scratch(), only: "diazo,nosuch" })), ["diazo"]);
});

test("the filter applies after the project file merges", () => {
  const home = globalWith(nine);
  const cwd = scratch();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "channels.json"), JSON.stringify({ channelServers: { local: { command: "local" } } }));
  assert.deepEqual(Object.keys(loadChannelConfig({ home, cwd, only: "diazo,local" })).sort(), ["diazo", "local"]);
});
