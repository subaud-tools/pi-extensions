// A minimal claude/channel server for tests.
// Env knobs:
//   FAKE_NO_CAPABILITY=1  → omit the experimental capability (must be rejected)
//   FAKE_PUSH_AFTER_MS=n  → emit one channel notification after n ms
//   FAKE_EXIT_AFTER_MS=n  → exit(1) after n ms, to exercise backoff
//   FAKE_TOOL_ISERROR=1   → tools/call responds with isError:true and error text
//   FAKE_TOOL_NAME=name   → advertise this tool name instead of fake_status,
//                            so two fixtures in one test expose distinct tools
//   FAKE_INIT_DELAY_MS=n  → delay the initialize response by n ms, so a
//                            sibling's retry can land before connectAll resolves
//   FAKE_IGNORE_SIGTERM=1 → install a no-op SIGTERM handler, like real
//                           `muster channel` — only SIGKILL ends the process;
//                           also reports "PID:<n>" to stderr so a test can
//                           verify the OS process actually dies
//   FAKE_ECHO_IDENTITY=1  → tools/call answers "identity:<AGENT_SESSION_ID>"
//                            ("identity:unset" when absent), so a test can see
//                            which session id the server was spawned with
//   FAKE_PUSH_REPORT=tok  → the pushed notification carries meta.report=tok
//   FAKE_RECORD_REPORTS=1 → tools/call answers "reports:<json>", the params of
//                            every notifications/channels/report received
//   FAKE_SPAWN_LOG=file   → append one line per process start, so a test can
//                            count how many servers were spawned
//   FAKE_ADD_TOOL_AFTER_MS=n → after n ms, add the tool FAKE_ADDED_TOOL
//                            (default fake_added) to tools/list and send
//                            notifications/tools/list_changed
//   FAKE_UNLOCK_ON_CALL=1 → the first tools/call adds FAKE_ADDED_TOOL (default
//                            fake_added) and sends notifications/tools/list_changed
//                            just before its answer, on the same stream, as
//                            diazo does when diazo_open unlocks its tools; the
//                            tools/list after it answers 200ms late, so the
//                            call's answer arrives well before the new list
import { appendFileSync } from "node:fs";

if (process.env.FAKE_SPAWN_LOG) appendFileSync(process.env.FAKE_SPAWN_LOG, `${process.pid}\n`);
if (process.env.FAKE_IGNORE_SIGTERM) {
  process.on("SIGTERM", () => {});
  process.stderr.write(`PID:${process.pid}\n`);
}

let buffer = "";
process.stdin.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf-8");
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line !== "") handle(JSON.parse(line));
    nl = buffer.indexOf("\n");
  }
});

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const reports: unknown[] = [];
let unlocked = false;
const toolNames = [process.env.FAKE_TOOL_NAME ?? "fake_status"];
const toolDef = (name: string) => ({
  name,
  description: "Report fake status",
  inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: {}, additionalProperties: false },
});

function handle(msg: Record<string, unknown>): void {
  if (msg.method === "notifications/channels/report") {
    reports.push(msg.params);
    return;
  }
  if (msg.method === "initialize") {
    const capabilities = process.env.FAKE_NO_CAPABILITY
      ? { tools: {} }
      : { experimental: { "claude/channel": {} }, tools: {} };
    const initDelay = Number(process.env.FAKE_INIT_DELAY_MS ?? 0);
    const respond = () => send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        capabilities,
        instructions: "FAKE CORE INSTRUCTIONS",
        protocolVersion: "2025-06-18",
        serverInfo: { name: "fake", version: "0.0.1" },
      },
    });
    if (initDelay > 0) setTimeout(respond, initDelay);
    else respond();
    return;
  }
  if (msg.method === "tools/list") {
    const answer = () => send({ jsonrpc: "2.0", id: msg.id, result: { tools: toolNames.map(toolDef) } });
    if (unlocked) setTimeout(answer, 200);
    else answer();
    return;
  }
  if (msg.method === "tools/call") {
    if (process.env.FAKE_UNLOCK_ON_CALL && !unlocked) {
      unlocked = true;
      toolNames.push(process.env.FAKE_ADDED_TOOL ?? "fake_added");
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    }
    if (process.env.FAKE_TOOL_ISERROR) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "FAKE TOOL ERROR TEXT" }], isError: true },
      });
      return;
    }
    const text = process.env.FAKE_RECORD_REPORTS
      ? `reports:${JSON.stringify(reports)}`
      : process.env.FAKE_ECHO_IDENTITY
        ? `identity:${process.env.AGENT_SESSION_ID ?? "unset"}`
        : "fake ok";
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } });
    return;
  }
  if (typeof msg.id === "number") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
}

const pushAfter = Number(process.env.FAKE_PUSH_AFTER_MS ?? 0);
if (pushAfter > 0) {
  setTimeout(() => {
    send({
      jsonrpc: "2.0",
      method: "notifications/claude/channel",
      params: { content: "fake: something happened\n\n---\nFAKE GUIDANCE", meta: {
        intent: "fyi",
        count: "1",
        ...(process.env.FAKE_PUSH_REPORT ? { report: process.env.FAKE_PUSH_REPORT } : {}),
      } },
    });
  }, pushAfter);
}

const addToolAfter = Number(process.env.FAKE_ADD_TOOL_AFTER_MS ?? 0);
if (addToolAfter > 0) {
  setTimeout(() => {
    toolNames.push(process.env.FAKE_ADDED_TOOL ?? "fake_added");
    send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }, addToolAfter);
}

const exitAfter = Number(process.env.FAKE_EXIT_AFTER_MS ?? 0);
if (exitAfter > 0) setTimeout(() => process.exit(1), exitAfter);
