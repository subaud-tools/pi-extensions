// What this session waits on, for the `waiting` report, from pi's own events:
// the tool a run is in (tool_execution_start until its tool_execution_end;
// the earliest still running when tools run in parallel), or the provider's
// error a run stopped on (agent_end whose last assistant message has
// stopReason "error"), until the next run starts (agent_start). pi raises
// agent_end before it decides to retry, so the error is kept aside and only
// reported at agent_settled; an agent_start before then (a retry) drops it.
// The settle also clears any tool whose end never came. Only a tool's name
// goes out, never its arguments; a message has its token-like runs redacted
// (redactSecrets) and is cut to MAX_WAITING_TEXT characters. onChange fires
// only when the answer changes.
export const MAX_WAITING_TEXT = 300;

export type Waiting =
  | { kind: "tool"; name: string; since: string }
  | { kind: "provider-error"; message: string; at: string }
  | Record<string, never>;

export type WaitingState = {
  current(): Waiting;
  toolStarted(event: unknown): void;
  toolEnded(event: unknown): void;
  runStarted(): void;
  runEnded(event: unknown): void;
  runSettled(): void;
};

// The same pattern as tools-common's channelmcp.RedactSecrets: a Bearer
// credential; a key starting sk-, pk-, ghp_, gho_ or xox?- (a masked one
// such as sk-...abcd included); or any run of 20 or more of
// [A-Za-z0-9_-+/=]. A provider's error can echo a key, and diazo keeps the
// message in a store that syncs.
const SECRET_RUN = /\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+\S+|\b(?:sk|pk)-[A-Za-z0-9_\-*+/=]*(?:\.+[A-Za-z0-9_\-*+/=]+)*|\bgh[po]_[A-Za-z0-9_]*|\bxox[A-Za-z]-[A-Za-z0-9\-]*|[A-Za-z0-9_\-+/=]{20,}/g;

export function redactSecrets(s: string): string {
  return s.replace(SECRET_RUN, "[redacted]");
}

const cut = (s: string): string => [...s].slice(0, MAX_WAITING_TEXT).join("");

export function createWaiting(onChange: (waiting: Waiting) => void, now: () => Date = () => new Date()): WaitingState {
  // Running tools by toolCallId, in start order (a Map keeps insertion order).
  const tools = new Map<string, { name: string; since: string }>();
  let error: { message: string; at: string } | undefined;
  // The error agent_end saw, reported at agent_settled unless a retry's
  // agent_start comes first.
  let staged: { message: string; at: string } | undefined;

  function current(): Waiting {
    const first = tools.values().next();
    if (!first.done) return { kind: "tool", name: first.value.name, since: first.value.since };
    if (error) return { kind: "provider-error", message: error.message, at: error.at };
    return {};
  }

  function change(apply: () => void): void {
    const before = JSON.stringify(current());
    apply();
    const after = current();
    if (JSON.stringify(after) !== before) onChange(after);
  }

  return {
    current,
    toolStarted: (event) => change(() => {
      const e = event as { toolCallId?: unknown; toolName?: unknown } | null;
      if (typeof e?.toolCallId !== "string" || typeof e.toolName !== "string" || e.toolName === "") return;
      tools.set(e.toolCallId, { name: cut(e.toolName), since: now().toISOString() });
    }),
    toolEnded: (event) => change(() => {
      const id = (event as { toolCallId?: unknown } | null)?.toolCallId;
      if (typeof id === "string") tools.delete(id);
    }),
    runStarted: () => change(() => {
      error = undefined;
      staged = undefined;
    }),
    runSettled: () => change(() => {
      tools.clear();
      if (staged) error = staged;
      staged = undefined;
    }),
    runEnded: (event) => {
      const messages = (event as { messages?: unknown } | null)?.messages;
      if (!Array.isArray(messages)) return;
      const last = [...messages].reverse().find((m) => (m as { role?: unknown } | null)?.role === "assistant") as
        | { stopReason?: unknown; errorMessage?: unknown }
        | undefined;
      if (last?.stopReason !== "error") return;
      const message = typeof last.errorMessage === "string" ? last.errorMessage : "";
      staged = { message: cut(redactSecrets(message)), at: now().toISOString() };
    },
  };
}
