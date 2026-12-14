import { test } from "node:test";
import assert from "node:assert/strict";
import { createWaiting, MAX_WAITING_TEXT, type Waiting } from "./waiting.ts";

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

test("a run that stopped on the provider's error reports its message, cut, until the next run starts", () => {
  const { waiting, changes } = harness();
  const long = "You have hit your usage limit. " + "x".repeat(MAX_WAITING_TEXT);
  waiting.runEnded(errorEnd(long));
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
  waiting.runStarted();
  assert.deepEqual(changes, []);
});
