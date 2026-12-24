import { test } from "node:test";
import assert from "node:assert/strict";

import { createCreel, defaultRunAsk, type Deps } from "./index.ts";
import type { TmuxContext } from "./tmux.ts";

type Registered = {
  name: string;
  execute: (id: string, params: any) => Promise<{ content: { text: string }[] }>;
};

function harness(deps: Deps): Registered {
  let reg: Registered | undefined;
  const pi = {
    registerTool(def: Registered) {
      reg = def;
    },
  };
  createCreel(pi, deps);
  if (!reg) throw new Error("tool not registered");
  return reg;
}

const tmux: TmuxContext = { socket: "proj-x", pane: "%1" };
const okDeps = (overrides: Partial<Deps> = {}): Deps => ({
  resolveTmux: () => tmux,
  creelOnPath: () => true,
  spawnPopup: () => {},
  waitForToken: async () => "added",
  tmpStatusPath: () => "/tmp/creel-status-test",
  onBillet: () => false,
  ...overrides,
});

async function run(reg: Registered, params: any): Promise<string> {
  const out = await reg.execute("id", params);
  return out.content[0].text;
}

test("registers request_secret", () => {
  const reg = harness(okDeps());
  assert.equal(reg.name, "request_secret");
});

test("rejects an invalid name before touching tmux", async () => {
  let spawned = false;
  const reg = harness(okDeps({ spawnPopup: () => { spawned = true; } }));
  const text = await run(reg, { name: "BAD-NAME" });
  assert.match(text, /not a valid environment-variable name/);
  assert.equal(spawned, false);
});

test("fails fast when not in tmux", async () => {
  const reg = harness(okDeps({ resolveTmux: () => undefined }));
  const text = await run(reg, { name: "OPENAI_API_KEY" });
  assert.match(text, /needs a tmux session/);
  assert.match(text, /Ask the user to run `cd \S+ && creel OPENAI_API_KEY --dest \.env` in their own terminal, then use it with `creel exec OPENAI_API_KEY -- <command>`\./);
  assert.doesNotMatch(text, /paste/);
});

test("without tmux the destination is quoted as a shell word", async () => {
  const reg = harness(okDeps({ resolveTmux: () => undefined }));
  const text = await run(reg, { name: "K", dest: "my dir/.env" });
  assert.match(text, /&& creel K --dest 'my dir\/\.env'`/);
  assert.match(text, /`creel exec K --dest 'my dir\/\.env' -- <command>`/);
});

test("without tmux a dest outside the working directory is refused, not handed to the user", async () => {
  const reg = harness(okDeps({ resolveTmux: () => undefined }));
  const text = await run(reg, { name: "K", dest: "../x/.env" });
  assert.match(text, /inside the working directory/);
  assert.doesNotMatch(text, /creel K/);
});

test("fails when creel is not on PATH", async () => {
  const reg = harness(okDeps({ creelOnPath: () => false }));
  const text = await run(reg, { name: "OPENAI_API_KEY" });
  assert.match(text, /'creel' binary was not found/);
});

test("passes name and default dest to the popup and maps the token", async () => {
  let gotCommand = "";
  const reg = harness(
    okDeps({
      spawnPopup: (_t, command) => { gotCommand = command; },
      waitForToken: async () => "updated",
    }),
  );
  const text = await run(reg, { name: "OPENAI_API_KEY" });
  assert.match(gotCommand, /creel 'OPENAI_API_KEY' --dest '\.env' --status-file/);
  assert.match(text, /Updated OPENAI_API_KEY in \.env/);
});

test("honors a custom dest", async () => {
  let gotCommand = "";
  const reg = harness(okDeps({ spawnPopup: (_t, c) => { gotCommand = c; } }));
  await run(reg, { name: "K", dest: "config/.env" });
  assert.match(gotCommand, /--dest 'config\/\.env'/);
});

test("reports a timeout when no token arrives", async () => {
  const reg = harness(okDeps({ waitForToken: async () => undefined }));
  const text = await run(reg, { name: "K" });
  assert.match(text, /never opened/);
});

test("surfaces a creel error token", async () => {
  const reg = harness(okDeps({ waitForToken: async () => "error:dest-outside-cwd" }));
  const text = await run(reg, { name: "K", dest: "sub/.env" });
  assert.match(text, /Could not store K: dest must be inside the working directory/);
});

// The popup exits non-zero when creel refuses (tmux then throws), but creel has
// already written its reason to the status file: the agent must get that
// reason, not a bare "Command failed".
test("a popup that exits non-zero still reports creel's reason", async () => {
  const reg = harness(okDeps({
    spawnPopup: () => { throw new Error("Command failed: tmux display-popup ..."); },
    readStatus: () => "error:dest-outside-cwd",
  }));
  const text = await run(reg, { name: "K", dest: "sub/.env" });
  assert.match(text, /Could not store K/);
  assert.match(text, /inside the working directory/);
  assert.doesNotMatch(text, /Command failed/);
});

test("a popup that fails with no status keeps the tmux error", async () => {
  const reg = harness(okDeps({
    spawnPopup: () => { throw new Error("no server running"); },
    readStatus: () => undefined,
  }));
  const text = await run(reg, { name: "K" });
  assert.match(text, /Failed to run the creel popup: .*no server running/);
  assert.match(text, /Ask the user to run `cd \S+ && creel K --dest \.env` in their own terminal/);
});

// A dest outside the working directory is refused before any popup opens, with
// the rule and a path that works.
test("a dest outside the working directory is refused without opening the popup", async () => {
  for (const dest of ["../../tmp/x/.env", "/tmp/x/.env"]) {
    let spawned = false;
    const reg = harness(okDeps({ spawnPopup: () => { spawned = true; } }));
    const text = await run(reg, { name: "K", dest });
    assert.equal(spawned, false, `popup opened for ${dest}`);
    assert.match(text, /inside the working directory/);
    assert.match(text, /\.worktrees\//);
  }
});

test("a dest inside the working directory, absolute or relative, opens the popup", async () => {
  for (const dest of [".worktrees/check/.env", `${process.cwd()}/sub/.env`]) {
    let spawned = false;
    const reg = harness(okDeps({ spawnPopup: () => { spawned = true; } }));
    await run(reg, { name: "K", dest });
    assert.equal(spawned, true, `popup not opened for ${dest}`);
  }
});

test("the tool description states the dest rule", () => {
  let def: any;
  createCreel({ registerTool(d: any) { def = d; } }, okDeps());
  assert.match(def.parameters.properties.dest.description, /inside the working directory/);
});

// On billet: creel ask, no tmux, no popup, no status file.
const SENTINEL = "sk-VAULT-SENTINEL-3c9e1f7a2b";

function billetDeps(stdout: string, asks: { name: string; why?: string }[] = []): Deps {
  return okDeps({
    onBillet: () => true,
    resolveTmux: () => undefined,
    spawnPopup: () => { throw new Error("the popup ran on billet"); },
    tmpStatusPath: () => { throw new Error("a status file was made on billet"); },
    waitForToken: async () => { throw new Error("a status file was waited on on billet"); },
    runAsk: async (name, why) => {
      asks.push({ name, why });
      return stdout;
    },
  });
}

test("on billet request_secret runs creel ask and maps each token", async () => {
  const cases: [string, RegExp][] = [
    ["added\n", /^Added WANDB_API_KEY to your billet vault\. .*creel exec WANDB_API_KEY -- <command>/],
    ["updated\n", /^Updated WANDB_API_KEY in your billet vault\. .*creel exec WANDB_API_KEY -- <command>/],
    ["cancelled\n", /^Capture cancelled; nothing was saved for WANDB_API_KEY\.$/],
    ["no-answer\n", /^Nobody answered within two minutes; nothing was saved for WANDB_API_KEY\.$/],
    ["error:billet-agent answered 403 Forbidden\n", /^Could not ask for WANDB_API_KEY on your billet pages \(billet-agent answered 403 Forbidden\); nothing was saved\.$/],
  ];
  for (const [stdout, want] of cases) {
    const asks: { name: string; why?: string }[] = [];
    const reg = harness(billetDeps(stdout, asks));
    const text = await run(reg, { name: "WANDB_API_KEY", dest: "../outside/.env", why: "to run the live W&B test" });
    assert.match(text, want, stdout);
    assert.doesNotMatch(text, /\.env/, stdout);
    assert.deepEqual(asks, [{ name: "WANDB_API_KEY", why: "to run the live W&B test" }]);
  }
});

test("on billet the reply holds only the token's meaning", async () => {
  for (const stdout of [SENTINEL + "\n", "", "added\n" + SENTINEL + "\n"]) {
    const reg = harness(billetDeps(stdout));
    const text = await run(reg, { name: "K" });
    assert.doesNotMatch(text, new RegExp(SENTINEL), JSON.stringify(stdout));
  }
  const reg = harness(billetDeps(SENTINEL + "\n"));
  assert.match(await run(reg, { name: "K" }), /unexpected answer; nothing is known to be saved for K/);
});

test("on billet a creel ask that fails says so without its output", async () => {
  const reg = harness(okDeps({
    onBillet: () => true,
    runAsk: async () => { throw Object.assign(new Error("spawn creel ENOENT"), { code: "ENOENT" }); },
  }));
  assert.match(await run(reg, { name: "K" }), /'creel' binary was not found/);
  const old = harness(billetDeps(""));
  assert.match(await run(old, { name: "K" }), /creel ask gave no answer.*update creel/);
});

test("on billet a bad name is refused before creel ask", async () => {
  const asks: { name: string; why?: string }[] = [];
  const reg = harness(billetDeps("added\n", asks));
  assert.match(await run(reg, { name: "A-B" }), /not a valid environment-variable name/);
  assert.equal(asks.length, 0);
});

test("the default creel ask passes only the name and why, and reads the token from a failing exit", async () => {
  const calls: string[][] = [];
  const execFile = (async (_cmd: string, args: string[]) => {
    calls.push(args);
    if (args.includes("--why")) return { stdout: "added\n", stderr: "" };
    throw Object.assign(new Error("Command failed"), { stdout: "error:no sheet\n", code: 1 });
  }) as any;
  assert.equal(await defaultRunAsk("K", "to test", execFile), "added\n");
  assert.equal(await defaultRunAsk("K", undefined, execFile), "error:no sheet\n");
  assert.deepEqual(calls, [["ask", "K", "--why", "to test"], ["ask", "K"]]);
});

test("the description and why say the field opens on billet", () => {
  let def: any;
  createCreel({ registerTool(d: any) { def = d; } }, okDeps());
  assert.match(def.description, /billet/);
  assert.match(def.parameters.properties.why.description, /billet/);
  assert.deepEqual(def.parameters.required, ["name"]);
});

test("off billet why is accepted and the popup runs as before", async () => {
  let gotCommand = "";
  const reg = harness(okDeps({ spawnPopup: (_t, c) => { gotCommand = c; } }));
  await run(reg, { name: "K", why: "to test" });
  assert.equal(gotCommand.includes("to test"), false);
  assert.match(gotCommand, /creel 'K' --dest '\.env'/);
});

// --- the popup must not block pi's event loop -------------------------------
// A fake tmux on PATH (in a temp dir) stands in for display-popup: it sleeps,
// then writes the status token, like a popup that stays open for a while.

import { mkdtempSync, writeFileSync, chmodSync, existsSync as fsExists, rmSync as fsRm } from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { join as pjoin } from "node:path";

async function withFakeTmux<T>(script: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(pjoin(osTmpdir(), "fake-tmux-"));
  writeFileSync(pjoin(dir, "tmux"), `#!/bin/sh\n${script}\n`);
  chmodSync(pjoin(dir, "tmux"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  try {
    return await fn(dir);
  } finally {
    process.env.PATH = oldPath;
    fsRm(dir, { recursive: true, force: true });
  }
}

const realPopupDeps = (statusPath: string, dir: string, overrides: Partial<Deps> = {}): Deps => ({
  resolveTmux: () => tmux,
  creelOnPath: () => true,
  onBillet: () => false,
  tmpStatusPath: () => statusPath,
  ...overrides,
});

test("while the popup is open the event loop keeps running", async () => {
  await withFakeTmux(`sleep 1; echo "added" > "$FAKE_STATUS"`, async (dir) => {
    const statusPath = pjoin(dir, "status");
    process.env.FAKE_STATUS = statusPath;
    const reg = harness(realPopupDeps(statusPath, dir));
    let ticked = false;
    const timer = setTimeout(() => { ticked = true; }, 200);
    const started = Date.now();
    const pending = reg.execute("1", { name: "K" });
    // A blocking popup call would not return control until the popup closed.
    assert.ok(Date.now() - started < 500, "execute returned control while the popup ran");
    const out = await pending;
    clearTimeout(timer);
    assert.equal(ticked, true, "a timer set before the call fired during the popup");
    assert.match(out.content[0].text, /K/);
    delete process.env.FAKE_STATUS;
  });
});

test("a second request for the same name while one is open opens no second popup", async () => {
  await withFakeTmux(`echo x >> "$FAKE_COUNT"; sleep 1; echo "added" > "$FAKE_STATUS"`, async (dir) => {
    const statusPath = pjoin(dir, "status");
    process.env.FAKE_STATUS = statusPath;
    process.env.FAKE_COUNT = pjoin(dir, "count");
    const reg = harness(realPopupDeps(statusPath, dir));
    const first = reg.execute("1", { name: "K" });
    await new Promise((r) => setTimeout(r, 200));
    const second = await reg.execute("2", { name: "K" });
    assert.match(second.content[0].text, /already open/i);
    await first;
    const { readFileSync: rf } = await import("node:fs");
    assert.equal(rf(pjoin(dir, "count"), "utf-8").trim().split("\n").length, 1);
    // once closed, the name can be requested again
    const third = await reg.execute("3", { name: "K" });
    assert.doesNotMatch(third.content[0].text, /already open/i);
    delete process.env.FAKE_STATUS;
    delete process.env.FAKE_COUNT;
  });
});

test("a popup that fails to start still reports its error", async () => {
  await withFakeTmux(`echo "no server running" >&2; exit 1`, async (dir) => {
    const statusPath = pjoin(dir, "status");
    const reg = harness(realPopupDeps(statusPath, dir));
    const out = await reg.execute("1", { name: "K" });
    assert.match(out.content[0].text, /Failed to run the creel popup/);
    assert.equal(fsExists(statusPath), false);
    const retry = await reg.execute("2", { name: "K" });
    assert.doesNotMatch(retry.content[0].text, /already open/i);
  });
});

test("a popup that exits non-zero after creel wrote a token reports creel's reason", async () => {
  await withFakeTmux(`echo "cancelled" > "$FAKE_STATUS"; exit 1`, async (dir) => {
    const statusPath = pjoin(dir, "status");
    process.env.FAKE_STATUS = statusPath;
    const reg = harness(realPopupDeps(statusPath, dir));
    const out = await reg.execute("1", { name: "K" });
    assert.doesNotMatch(out.content[0].text, /Failed to run/);
    assert.match(out.content[0].text, /Capture cancelled; nothing was written for K\./);
    const retry = await reg.execute("2", { name: "K" });
    assert.doesNotMatch(retry.content[0].text, /already open/i);
    delete process.env.FAKE_STATUS;
  });
});

test("the request does not time out while the popup is open; it ends when the popup closes", async () => {
  let closePopup!: () => void;
  const popup = new Promise<void>((r) => { closePopup = r; });
  const waitCalls: number[] = [];
  const reg = harness(okDeps({
    spawnPopup: () => popup,
    waitForToken: async (_p, timeoutMs) => { waitCalls.push(timeoutMs); return "added"; },
  }));
  let settled = false;
  const first = reg.execute("1", { name: "K" }).then((o) => { settled = true; return o; });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(settled, false, "no reply while the popup is open");
  assert.deepEqual(waitCalls.filter((t) => t >= 60_000), [], "no long token timeout runs while the popup is open");
  const second = await reg.execute("2", { name: "K" });
  assert.match(second.content[0].text, /already open/i);
  closePopup();
  const out = await first;
  assert.match(out.content[0].text, /Added K/);
});

test("a setup failure does not leave the name stuck open", async () => {
  let calls = 0;
  let spawned = 0;
  const reg = harness(okDeps({
    tmpStatusPath: () => { if (calls++ === 0) throw new Error("no tmp"); return "/tmp/creel-status-test"; },
    spawnPopup: () => { spawned++; },
  }));
  await reg.execute("1", { name: "K" }).catch(() => {});
  const retry = await reg.execute("2", { name: "K" });
  assert.doesNotMatch(retry.content[0].text, /already open/i);
  assert.equal(spawned, 1);
});

test("the popup enters the folder in its command, not with display-popup -d", async () => {
  await withFakeTmux(`printf '%s\\n' "$@" > "$FAKE_ARGS"; echo "added" > "$FAKE_STATUS"`, async (dir) => {
    const statusPath = pjoin(dir, "status");
    process.env.FAKE_STATUS = statusPath;
    process.env.FAKE_ARGS = pjoin(dir, "args");
    const reg = harness(realPopupDeps(statusPath, dir));
    await reg.execute("1", { name: "K" });
    const { readFileSync: rf } = await import("node:fs");
    const args = rf(pjoin(dir, "args"), "utf-8").trim().split("\n");
    assert.equal(args.includes("-d"), false);
    assert.ok(args.at(-1)!.startsWith(`cd -- '${process.cwd()}' && exec creel 'K' `), args.at(-1));
    delete process.env.FAKE_STATUS;
    delete process.env.FAKE_ARGS;
  });
});
