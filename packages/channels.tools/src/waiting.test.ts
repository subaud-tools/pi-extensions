import { test } from "node:test";
import assert from "node:assert/strict";
import { createWaiting, MAX_WAITING_TEXT, redactSecrets, type Waiting } from "./waiting.ts";

// pi's events, as the extension API hands them over.
const T0 = new Date("2026-12-13T21:36:00.000Z");
function harness() {
  const changes: Waiting[] = [];
  let now = T0;
  const waiting = createWaiting((w) => changes.push(w), () => now);
  return { waiting, changes, later: (ms: number) => { now = new Date(now.getTime() + ms); } };
}
const start = (toolCallId: string, toolName: string, args: unknown = {}) => ({ type: "tool_execution_start", toolCallId, toolName, args });
const end = (toolCallId: string, toolName: string) => ({ type: "tool_execution_end", toolCallId, toolName, result: {}, isError: false });
const errorEnd = (errorMessage: string) => ({
  type: "agent_end",
  messages: [
    { role: "user", content: "hi" },
    { role: "assistant", content: [], stopReason: "error", errorMessage },
  ],
});

test("a tool's start reports its name and start, never its arguments; its end clears it", () => {
  const { waiting, changes } = harness();
  assert.deepEqual(waiting.current(), {});
  waiting.toolStarted(start("c1", "request_secret", { name: "OPENAI_API_KEY" }));
  waiting.toolEnded(end("c1", "request_secret"));
  assert.deepEqual(changes, [{ kind: "tool", name: "request_secret", since: "2026-12-13T21:36:00.000Z" }, {}]);
});

test("with tools in parallel, the earliest still running is reported until none runs", () => {
  const { waiting, changes, later } = harness();
  waiting.toolStarted(start("a", "bash"));
  later(1000);
  waiting.toolStarted(start("b", "read"));
  waiting.toolEnded(end("a", "bash"));
  waiting.toolEnded(end("b", "read"));
  assert.deepEqual(changes, [
    { kind: "tool", name: "bash", since: "2026-12-13T21:36:00.000Z" },
    { kind: "tool", name: "read", since: "2026-12-13T21:36:01.000Z" },
    {},
  ]);
});

test("a run that stopped on the provider's error reports its message, cut, at the settle, until the next run starts", () => {
  const { waiting, changes } = harness();
  const long = "You have hit your usage limit. " + "x ".repeat(MAX_WAITING_TEXT);
  waiting.runEnded(errorEnd(long));
  assert.deepEqual(changes, [], "agent_end comes before pi decides to retry: nothing yet");
  waiting.runSettled();
  waiting.runStarted();
  assert.deepEqual(changes, [
    { kind: "provider-error", message: long.slice(0, MAX_WAITING_TEXT), at: "2026-12-13T21:36:00.000Z" },
    {},
  ]);
});

test("a run that ended normally or was aborted reports nothing", () => {
  const { waiting, changes } = harness();
  waiting.runEnded({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "stop" }] });
  waiting.runEnded({ type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Request was aborted" }] });
  waiting.runSettled();
  waiting.runStarted();
  assert.deepEqual(changes, []);
});

test("an error pi retries (a new agent_start before the settle) is never reported", () => {
  const { waiting, changes } = harness();
  waiting.runEnded(errorEnd("overloaded"));
  waiting.runStarted();
  waiting.runSettled();
  assert.deepEqual(changes, []);
});

test("a tool with no end is cleared at the settle, so a later provider error shows", () => {
  const { waiting, changes } = harness();
  waiting.toolStarted(start("c1", "bash"));
  waiting.runSettled();
  waiting.runStarted();
  waiting.runEnded(errorEnd("usage limit reached"));
  waiting.runSettled();
  assert.deepEqual(changes, [
    { kind: "tool", name: "bash", since: "2026-12-13T21:36:00.000Z" },
    {},
    { kind: "provider-error", message: "usage limit reached", at: "2026-12-13T21:36:00.000Z" },
  ]);
});

// Mirrored from tools-common channelmcp/report_test.go's redactVectors.
const REDACT_VECTORS: Array<[string, string]> = [
  ["You have hit your usage limit. Your limit will reset at 3am (Europe/Berlin).", "You have hit your usage limit. Your limit will reset at 3am (Europe/Berlin)."],
  ["Incorrect API key provided: sk-...abcd. Check your key.", "Incorrect API key provided: [redacted]. Check your key."],
  ["auth failed: Bearer abc.def and token ghp_0123456789abcdefABCDEF0123456789abcd", "auth failed: [redacted] and token [redacted]"],
  ["slack xoxb-123-456-abc denied; pk-live_x too", "slack [redacted] denied; [redacted] too"],
  ["request req_011CVabcdefghijklmnopq failed", "request [redacted] failed"],
];

test("token-like runs in a provider error are redacted; a usage-limit message stays readable", () => {
  for (const [input, want] of REDACT_VECTORS) assert.equal(redactSecrets(input), want);
});

test("a provider error that echoes a key is reported redacted", () => {
  const { waiting, changes } = harness();
  waiting.runEnded(errorEnd("Incorrect API key provided: sk-proj-abcdefghijklmnopqrstuvwxyz0123"));
  waiting.runSettled();
  assert.deepEqual(changes, [{ kind: "provider-error", message: "Incorrect API key provided: [redacted]", at: "2026-12-13T21:36:00.000Z" }]);
});
