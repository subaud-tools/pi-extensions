import { homedir } from "node:os";
import { loadChannelConfig } from "./config.ts";
import type { ChannelServerDef } from "./config.ts";
import { ConnectionManager } from "./connection.ts";
import type { Connection } from "./connection.ts";
import { createWake } from "./wake.ts";
import { createActivity, HEARTBEAT_MS } from "./activity.ts";
import { createWaiting } from "./waiting.ts";
import { normalizeSchema, resolveToolNames, toTextContent } from "./tools.ts";

type Deps = {
  // Base environment for spawned channel servers (test seam). Production
  // leaves it unset: the manager reads process.env at spawn time. Nothing in
  // this extension ever writes to it — see identity.ts for why.
  env?: NodeJS.ProcessEnv;
  loadConfig?: (cwd: string) => Record<string, ChannelServerDef>;
  // Test seams only: override the ConnectionManager's retry backoff so tests
  // can exercise the retry path without waiting out the real 30s/5min timers.
  retryBaseMs?: number;
  retryMaxMs?: number;
};

// One pi process runs a parent session and, with @tintinweb/pi-subagents,
// every subagent as a session of its own in the same process, each loading a
// fresh instance of this extension (and, through jiti, maybe a fresh copy of
// this module). The process's connections are kept here, on globalThis, owned
// by the instance whose session started first. A later session_start while an
// owner holds it is a child's: that instance opens nothing, registers its
// tools on the owner's connections (its calls act as the parent session) and
// never delivers wakes. pi ends a session (session_shutdown) before it starts
// the next one on reload, /new, /resume and /fork, so the owner releases the
// registry first and the replacing instance takes it.
type Registry = {
  owner?: object;
  connections?: () => Connection[];
  whenConnected?: ConnectionManager["whenConnected"];
  // Settles once the owner's session_start has connected and registered.
  ready?: Promise<void>;
  // Child instances, re-registering their tools when the owner's connection
  // set changes (a retry reconnect).
  followers: Set<(connections: Connection[]) => void>;
};
const REGISTRY_KEY = Symbol.for("channels.tools/registry");
// How long a tool call waits for its channel to connect again when it is not
// live: long enough for a shared channel replaced by a new binary to come
// back, short enough that a channel that stays down fails the call promptly.
const RECONNECT_WAIT_MS = 10_000;
// How long a tool call's result waits for a tools/list_changed's re-list.
const TOOLS_SETTLE_MS = 2_000;
function processRegistry(): Registry {
  const g = globalThis as { [REGISTRY_KEY]?: Registry };
  g[REGISTRY_KEY] ??= { followers: new Set() };
  return g[REGISTRY_KEY];
}

export function createExtension(pi: any, deps: Deps = {}): void {
  const loadConfig = deps.loadConfig ?? ((cwd: string) => loadChannelConfig({ home: homedir(), cwd, only: process.env.PI_CHANNELS_ONLY }));
  const registry = processRegistry();
  const self = {};
  // Set at session_start: whether this instance owns the process's
  // connections or follows the owner's.
  let following = false;
  const follow = (connections: Connection[]) => {
    try {
      registerTools(connections);
    } catch (error) {
      log(`re-registering tools on the parent session's connections failed: ${String(error)}`);
    }
  };
  // The connections this instance's tools and instructions use.
  const liveConnections = (): Connection[] =>
    following ? (registry.connections?.() ?? []) : manager.connections();
  // Waits for target's in-flight re-list and registration, at most
  // TOOLS_SETTLE_MS; a re-list that takes longer is logged and not waited out.
  const toolsSettled = async (target: Connection, server: string): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), TOOLS_SETTLE_MS);
      if (typeof timer.unref === "function") timer.unref();
    });
    try {
      const timedOut = await Promise.race([target.toolsSettled().then(() => false), late]);
      if (timedOut) log(`channel ${server}: tools/list after tools/list_changed took over ${TOOLS_SETTLE_MS}ms; returning the tool's result without it`);
    } finally {
      clearTimeout(timer);
    }
  };
  // The connection named `name` once it is live again, or undefined.
  const whenConnected = (name: string, signal?: AbortSignal): Promise<Connection | undefined> =>
    following
      ? (registry.whenConnected?.(name, RECONNECT_WAIT_MS, signal) ?? Promise.resolve(undefined))
      : manager.whenConnected(name, RECONNECT_WAIT_MS, signal);

  const manager = new ConnectionManager({
    onEvent: (event) => {
      wake.onEvent(event);
      announcePending();
    },
    onStatus: (status) => uiSetStatus(status),
    log: (message) => log(message),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    // A channel that connects via retry — 30s+ after session_start already
    // ran registerTools() once — is otherwise never brought back into the
    // tool lifecycle: its instructions get injected and its events wake the
    // agent, but the tools it just told the agent to call were never
    // registered. registerTools() is idempotent (it clears and rebuilds
    // registeredNames every call), so re-running it here is safe.
    onConnected: (connections) => {
      try {
        registerTools(connections);
      } catch (error) {
        log(`re-registering tools after a retry reconnect failed: ${String(error)}`);
      }
      reportActivity(connections);
      reportWakeups(connections);
      reportWaiting(connections);
      for (const f of registry.followers) f(connections);
    },
    // A server that changed its tool list (diazo adds its tools when a folder
    // is opened): register the new list here and in every child session, so
    // the tools are callable on the next turn. A tool the new list lacks is
    // dropped from the active set as on any re-register.
    onToolsChanged: (connections) => {
      try {
        registerTools(connections);
      } catch (error) {
        log(`re-registering tools after a server changed its tool list failed: ${String(error)}`);
      }
      for (const f of registry.followers) f(connections);
    },
    ...(deps.retryBaseMs !== undefined ? { retryBaseMs: deps.retryBaseMs } : {}),
    ...(deps.retryMaxMs !== undefined ? { retryMaxMs: deps.retryMaxMs } : {}),
  });

  // A one-shot run (pi's "print" and "json" modes: `pi -p`, `pi --mode json`)
  // answers exactly one prompt and exits. A wake there would start a turn of
  // its own, and pi then refuses the run's prompt ("Agent is already
  // processing a prompt"), so events are logged, never delivered. The
  // channel's tools stay registered. Set from session_start's ctx.mode.
  let oneShot = false;

  // The pi-tmux-bridge coordination contract (README, "Coordinating with
  // pi-tmux-bridge"). That extension runs muster's Stop hook on every
  // agent_settled and injects a reminder when mail is unread. A turn this
  // extension starts at the same settle is queued ahead of that reminder, so
  // the reminder ran second, after the agent had already read the mail — a
  // stale "you have unread mail" turn. We announce held mail and deliveries on
  // pi.events so it can skip that settle; the settle after our turn drains
  // against fresh bus state. sessionId scopes the announcement, in case a
  // child session shares the bus. emit is synchronous, and optional: a pi
  // without an event bus just delivers.
  let sessionId: string | undefined;
  function announce(channel: string, data: Record<string, unknown>): void {
    try {
      pi.events?.emit?.(channel, { sessionId, ...data });
    } catch (error) {
      log(`announcing ${channel} failed: ${String(error)}`);
    }
  }
  function announcePending(): void {
    announce("channels:pending", { count: wake.pendingCount() });
  }

  // The lifecycle reports (notifications/channels/report). A server marks an event
  // with the meta key `report`, an opaque token; we tell that server when the
  // event is held, when its envelope lands in a turn, and when that turn
  // ends. An event without the key is never reported.
  //
  // `delivered` holds each envelope handed to pi with the tokens in it, until
  // a `context` event shows the envelope in a turn: the same signal
  // pi-casebook reads for its shown deliveries. Removing it there is what
  // makes landed fire once per token. `landedThisTurn` maps each server whose
  // event landed to the token that landed last, for its turn_ended report.
  let delivered: Array<{ envelope: string; source: string; tokens: string[] }> = [];
  let landedThisTurn = new Map<string, string>();
  const tokenOf = (event: { meta: Record<string, string> }): string => event.meta.report ?? "";

  function noteLanded(text: string): void {
    if (delivered.length === 0 || !text.includes("<channel ")) return;
    delivered = delivered.filter((d) => {
      if (!text.includes(d.envelope)) return true;
      for (const report of d.tokens) {
        manager.report(d.source, { event: "landed", report });
        landedThisTurn.set(d.source, report);
      }
      return false;
    });
  }

  // The activity report: whether this session is working (a turn or a
  // background agent is running), sent to every connected server on each
  // change, and to every server each time one connects (session_start and a
  // retry reconnect), so a server that restarted or came up late still knows.
  const activity = createActivity(() => reportActivity(manager.connections()), {
    every: HEARTBEAT_MS,
    send: () => reportActivity(manager.connections()),
  });
  function reportActivity(connections: Connection[]): void {
    for (const c of connections) manager.report(c.name, { event: "activity", working: activity.working() });
  }
  pi.events?.on?.("subagents:started", (data: unknown) => activity.backgroundStarted(data));
  pi.events?.on?.("subagents:completed", (data: unknown) => activity.backgroundEnded(data));
  pi.events?.on?.("subagents:failed", (data: unknown) => activity.backgroundEnded(data));

  // The waiting report: what this session waits on (the tool it is in, or the
  // provider error its run stopped on), from pi's tool_execution_start/_end,
  // agent_end (kept until agent_settled, as pi may still retry), agent_start
  // and agent_settled, sent to every connected server when it changes
  // and to every server each time one connects, like activity. diazo shows it
  // beside a session it can't hear from.
  const waiting = createWaiting(() => reportWaiting(manager.connections()));
  function reportWaiting(connections: Connection[]): void {
    for (const c of connections) manager.report(c.name, { event: "waiting", waiting: waiting.current() });
  }

  // The wakeups report: this session's pending wake-ups, as pi-wakeup
  // announces them on pi.events (`wakeup:pending`), sent to every connected
  // server when they change and to every server each time one connects, like
  // activity. A server that cannot read pi-wakeup's state file (diazo serve on
  // a billet machine runs as another user) learns them this way. Only fire_at
  // goes out: the server reads nothing else. The bus is shared with child
  // sessions, so the latest set is kept per session id and only this
  // session's is reported; kept by id because pi-wakeup may announce before
  // this instance's session_start has read its id.
  const wakeupsBySession = new Map<string, string[]>();
  const ownWakeups = (): string[] => (sessionId !== undefined ? wakeupsBySession.get(sessionId) : undefined) ?? [];
  function reportWakeups(connections: Connection[]): void {
    const wakeups = ownWakeups().map((fire_at) => ({ fire_at }));
    for (const c of connections) manager.report(c.name, { event: "wakeups", wakeups });
  }
  pi.events?.on?.("wakeup:pending", (data: unknown) => {
    try {
      const d = data as { sessionId?: unknown; wakeups?: unknown } | null;
      if (typeof d?.sessionId !== "string" || !Array.isArray(d.wakeups)) return;
      const times = d.wakeups
        .map((w) => (w as { fire_at?: unknown } | null)?.fire_at)
        .filter((t): t is string => typeof t === "string" && t !== "");
      const before = wakeupsBySession.get(d.sessionId) ?? [];
      if (times.length === 0) wakeupsBySession.delete(d.sessionId);
      else wakeupsBySession.set(d.sessionId, times);
      if (d.sessionId !== sessionId || following) return;
      if (before.join(",") === times.join(",")) return;
      reportWakeups(manager.connections());
    } catch (error) {
      log(`reporting wake-ups failed: ${String(error)}`);
    }
  });

  const wake = createWake({
    onHeld: (event) => {
      const report = tokenOf(event);
      if (report !== "") manager.report(event.source, { event: "held", report });
    },
    deliver: ({ envelope, summary, source, events }) => {
      if (oneShot) {
        log(`one-shot run: not delivering a channel event as a turn (${summary})`);
        return;
      }
      // Two-part delivery so the transcript shows a short readable line
      // instead of the raw XML envelope, while the model still receives the
      // envelope verbatim (pi serializes custom messages to the LLM as user
      // content; display:false only hides them from the TUI).
      //
      // Why not one custom message with triggerTurn: that path starts the
      // turn without emitting before_agent_start (verified against pi
      // 0.84.3 dist), so extensions that assemble or capture the system
      // prompt there never see the turn — a bridge provider can hard-fail a
      // session whose first turn is a channel wake. Instead the envelope is
      // queued deliverAs:"nextTurn" and the turn is triggered by the
      // summary via sendUserMessage: prompt() drains the nextTurn queue
      // into that same turn BEFORE emitting before_agent_start. Wake only
      // delivers while the agent is settled; if a turn starts in the narrow
      // race window, the summary steers into it and the envelope waits for
      // the next prompt — degraded (the summary stands alone by design),
      // never lost.
      pi.sendMessage(
        { customType: "channel-envelope", content: envelope, display: false },
        { deliverAs: "nextTurn" },
      );
      pi.sendUserMessage(summary, { deliverAs: "steer" });
      const tokens = events.map(tokenOf).filter((t) => t !== "");
      if (tokens.length > 0) delivered.push({ envelope, source, tokens });
      announce("channels:delivered", {});
    },
    log: (message) => log(message),
  });

  let ui:
    | {
        setStatus?: (key: string, value?: string) => void;
        notify?: (message: string, type?: string) => void;
      }
    | undefined;
  const registeredNames = new Set<string>();
  // Pi retains inactive definitions. Replacing one does not activate it.
  const deactivated = new Set<string>();
  // Every name this extension has EVER registered, never cleared. pi 0.84.4
  // has no working unregisterTool, so getAllTools() keeps returning our own
  // prior registrations across reload/resume/fork. Without excluding them from
  // the builtins baseline below, registerTools mistakes its own leaked tool
  // for a builtin, prefixes it, and eventually drops it ("collides with a
  // builtin"). registerTool replaces by name, so re-registering the bare
  // self-namespaced name every reload is correct.
  const ownNames = new Set<string>();

  function uiSetStatus(status: string): void {
    ui?.setStatus?.("channels", status === "" ? undefined : status);
  }

  function log(message: string): void {
    // Raw stderr writes corrupt the TUI's input line (the text bleeds into
    // the editor and sticks until pi exits). Once session_start has handed
    // us ctx.ui, route through notify; stderr is only the pre-UI fallback.
    if (ui?.notify) ui.notify(`[channels] ${message}`, "info");
    else process.stderr.write(`[channels] ${message}\n`);
  }

  function registerTools(connections: Connection[]): void {
    const builtins = (pi.getAllTools?.() ?? [])
      .map((t: { name: string }) => t.name)
      .filter((name: string) => !ownNames.has(name));
    const { resolved, dropped } = resolveToolNames(
      connections.map((c) => ({ name: c.name, tools: c.tools })),
      builtins,
    );
    // A dropped tool is uncallable and invisible; say so rather than letting
    // the agent wonder why a documented tool does not exist.
    for (const drop of dropped) {
      log(`channel ${drop.server}: tool "${drop.original}" not registered — ${drop.reason}`);
    }

    // session_start also fires for reload/resume/fork, each time with a
    // freshly reconnected `connections` array — the previous connectAll()
    // already closed the old children and clients. Re-registering
    // unconditionally (rather than skipping names already seen) replaces
    // each tool's `execute` closure so it captures the new connection;
    // skipping would leave the tool calling a client that is already
    // closed, failing silently on every future invocation.
    const stillPresent = new Set(resolved.map((e) => e.registered));
    // pi.unregisterTool does not exist in the installed pi 0.84.2 (verified
    // against its docs/ and dist/) — the optional call below is a permanent
    // no-op today, kept only for a future pi version that adds it. The
    // fallback that actually works now: drop the stale names from the
    // active set, computed from getActiveTools() minus what is stale, so a
    // resume never leaves a tool pointing at a closed client. Both calls are
    // guarded; nothing here may throw into session_start.
    const stillStale: string[] = [];
    for (const name of registeredNames) {
      if (stillPresent.has(name)) continue;
      let handled = false;
      try {
        handled = Boolean(pi.unregisterTool?.(name));
      } catch (error) {
        log(`failed to unregister stale tool "${name}": ${String(error)}`);
      }
      if (!handled) stillStale.push(name);
    }
    if (stillStale.length > 0) {
      try {
        const active: string[] = pi.getActiveTools?.() ?? [];
        const removed = active.filter((name) => stillStale.includes(name));
        pi.setActiveTools?.(active.filter((name) => !stillStale.includes(name)));
        for (const name of removed) deactivated.add(name);
      } catch (error) {
        log(`failed to drop stale tools from the active set: ${String(error)}`);
      }
    }
    registeredNames.clear();

    for (const entry of resolved) {
      // entry.server always names a connection from `connections` — it was
      // built from `connections.map(...)` above.
      const conn = connections.find((c) => c.name === entry.server)!;
      const def = conn.tools.find((t) => t.name === entry.original);
      ownNames.add(entry.registered);
      registeredNames.add(entry.registered);
      pi.registerTool({
        name: entry.registered,
        label: entry.original,
        description: def?.description ?? `Tool from the ${entry.server} channel`,
        // Plain JSON Schema: pi's toolWireSchema and validateToolArguments
        // treat it as such, and it keeps this module free of typebox.
        parameters: normalizeSchema(def?.inputSchema),
        // pi's documented signature is execute(toolCallId, params, signal,
        // onUpdate, ctx). Threading `signal` through to the JSON-RPC request
        // means an aborted turn rejects the pending call immediately instead
        // of leaving it pending for the full 30s timeout.
        async execute(_id: string, params: unknown, signal?: AbortSignal) {
          // pi only honors a thrown error as tool failure (it sets
          // isError: true on the reported result); returning any
          // error-shaped value — nested or not — is inert and the agent
          // reads it as a clean success.
          // The connection live now, by name: a child instance's tools keep
          // working across the owner's reconnects and session replacements.
          // A channel that is not live is waited for, never called through
          // the closed client it left behind.
          const target = liveConnections().find((c) => c.name === entry.server)
            ?? (await whenConnected(entry.server, signal));
          if (!target) {
            throw new Error(`channel tool "${entry.original}" on ${entry.server} failed: the ${entry.server} channel is not connected; it is reconnecting, so try again shortly`);
          }
          let result: unknown;
          try {
            result = await target.client.request(
              "tools/call",
              { name: entry.original, arguments: params ?? {} },
              undefined,
              signal,
            );
          } catch (error) {
            throw new Error(`channel tool "${entry.original}" on ${entry.server} failed: ${String(error)}`);
          }
          // A tools/list_changed sent before this answer (diazo_open unlocks
          // diazo's tools) is still being listed: wait for its registration,
          // so the new tools are active when pi gets this result.
          await toolsSettled(target, entry.server);
          const mapped = toTextContent(result);
          if (mapped.isError) {
            const text = mapped.content.map((c) => c.text).join("\n");
            throw new Error(`channel tool "${entry.original}" on ${entry.server} reported an error: ${text}`);
          }
          return { content: mapped.content, details: { server: entry.server } };
        },
      });
    }

    // Restore only tools we took out, preserving the current session's other choices.
    const returning = [...deactivated].filter((name) => stillPresent.has(name));
    if (returning.length > 0) {
      pi.setActiveTools([...new Set([...pi.getActiveTools(), ...returning])]);
      for (const name of returning) deactivated.delete(name);
    }
  }

  pi.on("session_start", async (_event: unknown, ctx: any) => {
    ui = ctx.ui;
    oneShot = ctx.mode === "print" || ctx.mode === "json";
    wake.onSessionStart();
    delivered = [];
    landedThisTurn = new Map();

    // The whole body runs under try/finally so wake.onReady() always fires,
    // even if something in between throws (most plausibly pi.registerTool
    // rejecting a schema shaped by an external, out-of-our-control server).
    // onReady() is the only thing that opens the mail gate; skipping it on
    // an unhandled error would silently swallow every channel event for the
    // rest of the session's lifetime.
    try {
      // THIS INSTANCE'S id, captured here and handed to the manager, which
      // passes it to every server it spawns for this generation — retries
      // included. It is never written to process.env: pi-subagents runs child
      // sessions in this same process, and a child instance's session_start
      // used to overwrite the parent's value for every later spawn and bash
      // command. Resolved before the first spawn because servers read
      // AGENT_SESSION_ID at their own startup to scope what they attach to.
      // The same id scopes this instance's pi.events announcements.
      sessionId = ctx.sessionManager?.getSessionId?.();

      if (registry.owner !== undefined && registry.owner !== self) {
        // A child session (see Registry): use the owner's connections.
        following = true;
        registry.followers.add(follow);
        await registry.ready;
        registerTools(registry.connections?.() ?? []);
        return;
      }
      following = false;
      registry.owner = self;
      registry.connections = () => manager.connections();
      registry.whenConnected = (name, timeoutMs, signal) => manager.whenConnected(name, timeoutMs, signal);
      let markReady!: () => void;
      registry.ready = new Promise<void>((resolve) => { markReady = resolve; });
      try {
        announcePending();
        const cwd = ctx.cwd ?? process.cwd();
        await manager.connectAll(loadConfig(cwd), sessionId, cwd);
      } finally {
        markReady();
      }
      // manager.connections(), NOT the array connectAll returned: a retry that
      // reconnected while a sibling was still handshaking has already
      // registered its tools via onConnected, and connectAll's array cannot
      // contain that server. Registering from the narrower array treats those
      // tools as stale and drops them — leaving a live channel whose
      // instructions are injected and whose events wake the agent, with no
      // tools and no further retry scheduled. connections() is a superset in
      // every other case.
      registerTools(manager.connections());
      reportActivity(manager.connections());
      reportWakeups(manager.connections());
      reportWaiting(manager.connections());
    } catch (error) {
      log(`session_start failed: ${String(error)}`);
    } finally {
      // The gate opens when session_start completes — never on first
      // settle, since agent_settled only fires after an agent run.
      wake.onReady();
    }
  });

  pi.on("before_agent_start", async (event: { systemPrompt?: string }) => {
    const blocks = liveConnections()
      .filter((c) => typeof c.instructions === "string" && c.instructions !== "")
      .map((c) => `<channel-instructions source="${c.name}">\n${c.instructions}\n</channel-instructions>`);
    if (blocks.length === 0) return undefined;
    return { systemPrompt: `${event.systemPrompt ?? ""}\n\n${blocks.join("\n\n")}` };
  });

  pi.on("context", (event: { messages?: unknown[] }) => {
    if (delivered.length === 0) return undefined;
    for (const msg of event.messages ?? []) {
      try {
        const content = (msg as { content?: unknown }).content;
        if (typeof content === "string") noteLanded(content);
        else if (Array.isArray(content)) {
          for (const block of content) {
            const b = block as { type?: unknown; text?: unknown } | null;
            if (b?.type === "text" && typeof b.text === "string") noteLanded(b.text);
          }
        }
      } catch (error) {
        log(`reading the context for landed channel events failed: ${String(error)}`);
      }
    }
    return undefined;
  });

  pi.on("agent_start", () => {
    wake.onAgentStart();
    activity.turnStarted();
    waiting.runStarted();
  });
  pi.on("agent_end", (event: unknown) => waiting.runEnded(event));
  pi.on("tool_execution_start", (event: unknown) => waiting.toolStarted(event));
  pi.on("tool_execution_end", (event: unknown) => waiting.toolEnded(event));
  pi.on("agent_settled", () => {
    // Before the settle flushes held events: those land in the next turn.
    const ended = landedThisTurn;
    landedThisTurn = new Map();
    for (const [source, report] of ended) manager.report(source, { event: "turn_ended", report });
    wake.onAgentSettled();
    announcePending();
    activity.turnSettled();
    waiting.runSettled();
  });
  pi.on("session_shutdown", async () => {
    activity.stop();
    if (following) {
      // A child's end leaves the owner's connections as they are.
      registry.followers.delete(follow);
      following = false;
      return;
    }
    await manager.closeAll();
    if (registry.owner === self) {
      registry.owner = undefined;
      registry.connections = undefined;
      registry.whenConnected = undefined;
      registry.ready = undefined;
    }
  });
}

export default function (pi: any): void {
  createExtension(pi);
}
