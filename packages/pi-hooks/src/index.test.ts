import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectTrustStore, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "./index.ts";

const unreadNotice = "This folder has hooks, and pi has no saved yes for it. To run them: /trust, then /reload.";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
type Setup = { isProjectTrusted?: boolean; cwd?: string };

/** A throwaway pi folder and a project folder, with pi's own trust store and real hook processes. */
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-hooks-"));
  const agentDir = join(root, "agent");
  const parent = join(root, "work");
  const project = join(parent, "project");
  mkdirSync(agentDir);
  mkdirSync(join(project, ".pi"), { recursive: true });
  const before = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    rmSync(root, { recursive: true, force: true });
  });

  const ran = join(root, "folder-hook-ran");
  return {
    root,
    parent,
    project,
    agentDir,
    folderHookRan: () => existsSync(ran),
    folderHooks: (extra: object = {}) =>
      writeFileSync(join(project, ".pi", "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch '${ran}'` }] }] }, ...extra })),
    homeHooks: (settings: object) => writeFileSync(join(agentDir, "hooks.json"), JSON.stringify(settings)),
    trust: (path: string, decision: boolean) => new ProjectTrustStore(agentDir).set(path, decision),
    /** Loads the extension and starts a session, as pi does. pi trusts a folder holding only .pi/hooks.json unless a no is saved. */
    start: async ({ isProjectTrusted = true, cwd = project }: Setup = {}) => {
      const handlers = new Map<string, Handler>();
      extension({ on: (name: string, handler: Handler) => handlers.set(name, handler), sendMessage: () => {} } as unknown as ExtensionAPI);
      const notices: string[] = [];
      const ctx = {
        cwd,
        hasUI: true,
        ui: { notify: (message: string) => notices.push(message) },
        isProjectTrusted: () => isProjectTrusted,
        isIdle: () => true,
        sessionManager: { getSessionId: () => "session", getSessionFile: () => undefined },
      };
      const fire = (name: string, event: Record<string, unknown> = {}) => handlers.get(name)!({ type: name, ...event }, ctx) as Promise<any>;
      await fire("session_start", { reason: "startup" });
      return { notices, fire, bash: (command: string) => fire("tool_call", { toolName: "bash", toolCallId: "1", input: { command } }) };
    },
  };
}

const guard = (command: string, handler: object = {}) => ({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command, ...handler }] }] } });
const blocking = guard("echo 'not on my machine' >&2; exit 2");

test("a folder's hooks don't run without a saved answer, and one notice says so", async (t) => {
  const s = setup(t);
  s.folderHooks();
  const { notices } = await s.start();
  assert.equal(s.folderHookRan(), false);
  assert.deepEqual(notices, [unreadNotice]);
});

test("a folder's hooks don't run with a saved no, and one notice says so", async (t) => {
  const s = setup(t);
  s.folderHooks();
  s.trust(s.project, false);
  const { notices } = await s.start({ isProjectTrusted: false });
  assert.equal(s.folderHookRan(), false);
  assert.deepEqual(notices, [unreadNotice]);
});

test("a trust store that can't be read is no saved yes", async (t) => {
  const s = setup(t);
  s.folderHooks();
  writeFileSync(join(s.agentDir, "trust.json"), "{ not json");
  const { notices } = await s.start();
  assert.equal(s.folderHookRan(), false);
  assert.deepEqual(notices, [unreadNotice]);
});

test("a folder's hooks don't run when pi distrusts it for this session, whatever is saved", async (t) => {
  const s = setup(t);
  s.folderHooks();
  s.trust(s.project, true);
  await s.start({ isProjectTrusted: false });
  assert.equal(s.folderHookRan(), false);
});

test("a folder's hooks run with a saved yes for it", async (t) => {
  const s = setup(t);
  s.folderHooks();
  s.trust(s.project, true);
  const { notices } = await s.start();
  assert.equal(s.folderHookRan(), true);
  assert.deepEqual(notices, []);
});

test("a folder's hooks run with a saved yes for a folder above it", async (t) => {
  const s = setup(t);
  s.folderHooks();
  s.trust(s.parent, true);
  await s.start();
  assert.equal(s.folderHookRan(), true);
});

test("a folder that is a link to a trusted one runs its hooks", async (t) => {
  const s = setup(t);
  s.folderHooks();
  s.trust(s.project, true);
  const link = join(s.root, "link");
  symlinkSync(s.project, link);
  await s.start({ cwd: link });
  assert.equal(s.folderHookRan(), true);
});

test("a trusted folder's disableAllHooks turns off its own hooks and leaves home's guard running", async (t) => {
  const s = setup(t);
  s.homeHooks(blocking);
  s.folderHooks({ disableAllHooks: true });
  s.trust(s.project, true);
  const { bash } = await s.start();
  assert.equal(s.folderHookRan(), false);
  assert.deepEqual(await bash("ls"), { block: true, reason: "not on my machine" });
});

test("home's disableAllHooks stops both, and a folder can't turn them back on", async (t) => {
  const s = setup(t);
  s.homeHooks({ ...blocking, disableAllHooks: true });
  s.folderHooks({ disableAllHooks: false });
  s.trust(s.project, true);
  const { bash } = await s.start();
  assert.equal(s.folderHookRan(), false);
  assert.equal(await bash("ls"), undefined);
});

test("a PreToolUse hook that exits 2 blocks the call with its reason", async (t) => {
  const s = setup(t);
  s.homeHooks(blocking);
  const { bash } = await s.start();
  assert.deepEqual(await bash("ls"), { block: true, reason: "not on my machine" });
});

test("a SessionStart hook's text reaches the model's context", async (t) => {
  const s = setup(t);
  s.homeHooks({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo 'the build is red'" }] }] } });
  const { fire } = await s.start();
  assert.deepEqual(await fire("before_agent_start"), { message: { customType: "pi-hooks", content: "the build is red", display: false } });
});

test("a guard that can't start doesn't block, and says so", async (t) => {
  const s = setup(t);
  s.homeHooks(guard("/no/such/guard", { args: [] }));
  const { bash, notices } = await s.start();
  assert.equal(await bash("ls"), undefined);
  assert.deepEqual(notices, ["PreToolUse hook timed out or couldn't start, so it decided nothing: /no/such/guard"]);
});

test("a guard that times out doesn't block, and says so", async (t) => {
  const s = setup(t);
  s.homeHooks(guard("sleep 5", { timeout: 0.1 }));
  const { bash, notices } = await s.start();
  assert.equal(await bash("ls"), undefined);
  assert.deepEqual(notices, ["PreToolUse hook timed out or couldn't start, so it decided nothing: sleep 5"]);
});

test("a broken group or handler doesn't stop the guard next to it", async (t) => {
  const s = setup(t);
  s.homeHooks({ hooks: { PreToolUse: [null, { matcher: "Bash" }, { matcher: ["Bash"], hooks: [] }, { hooks: [null, { type: "command" }] }, ...blocking.hooks.PreToolUse] } });
  const { bash } = await s.start();
  assert.deepEqual(await bash("ls"), { block: true, reason: "not on my machine" });
});

// The first two are skipped at load. A command with a NUL byte loads and throws when it is started.
for (const [name, bad] of [["args that isn't a list", { args: "hi" }], ["a timeout that isn't a number", { timeout: "soon" }], ["a command that throws", { command: "true\0" }]] as const) {
  test(`${name} in a trusted folder's hook doesn't stop home's guard`, async (t) => {
    const s = setup(t);
    const guards = [{ hooks: [{ type: "command", command: "echo 'not on my machine' >&2; exit 2" }] }];
    s.homeHooks({ hooks: { UserPromptSubmit: guards, PreToolUse: guards } });
    const broken = [{ hooks: [{ type: "command", command: "true", ...bad }] }];
    s.folderHooks({ hooks: { UserPromptSubmit: broken, PreToolUse: broken } });
    s.trust(s.project, true);
    const { fire, bash, notices } = await s.start();
    assert.deepEqual(await fire("input", { source: "interactive", text: "hello" }), { action: "handled" });
    assert.deepEqual(await bash("ls"), { block: true, reason: "not on my machine" });
    assert.equal(notices.filter((notice) => notice.includes("UserPromptSubmit")).length, 1);
    assert.equal(notices.filter((notice) => notice.includes("PreToolUse")).length, 1);
  });
}

test("a timeout longer than a timer can hold, or not in whole milliseconds, still runs the guard", async (t) => {
  for (const timeout of [1e9, 1.23456]) {
    const s = setup(t);
    s.homeHooks(guard("echo no >&2; exit 2", { timeout }));
    const { bash, notices } = await s.start();
    assert.deepEqual(await bash("ls"), { block: true, reason: "no" });
    assert.deepEqual(notices, []);
  }
});
