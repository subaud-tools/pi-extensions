import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { JsonRpcClient } from "./client.ts";
import type { ChannelServerDef } from "./config.ts";
import type { ChannelEvent } from "./envelope.ts";
import { spawnEnv } from "./identity.ts";
import type { Waiting } from "./waiting.ts";

export const CHANNEL_CAPABILITY = "claude/channel";
export const CHANNEL_NOTIFICATION = "notifications/claude/channel";
// Sent back to a channel server about an event it marked with a `report` meta
// key: held (buffered mid-turn), landed (its envelope is in a turn's
// context), turn_ended (the turn it landed in settled). A notification needs
// no answer, so a server that does not know it is unaffected. Also carries
// activity, sent to every server: whether the session is working (a turn or a
// background agent is running), on each change and each time it connects;
// and wakeups, the session's pending wake-ups (pi-wakeup's `fire_at` times,
// soonest first, empty when none), sent the same way; and waiting, what the
// session waits on (the tool it is in, or the provider error its run stopped
// on, {} for nothing; see waiting.ts), sent the same way. A server that does
// not know an event ignores it.
export const REPORT_NOTIFICATION = "notifications/channels/report";
// MCP's notice that a server's tool list changed. A shared channel sends it on
// one session's connection, so it concerns only this session.
export const TOOLS_CHANGED_NOTIFICATION = "notifications/tools/list_changed";

export type Report =
  | { event: "held" | "landed" | "turn_ended"; report: string }
  | { event: "activity"; working: boolean }
  | { event: "wakeups"; wakeups: Array<{ fire_at: string }> }
  | { event: "waiting"; waiting: Waiting };

const PROTOCOL_VERSION = "2025-06-18";
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;
// Some real channel servers ignore SIGTERM outright — only SIGKILL ends
// them. A well-behaved server exits on SIGTERM well inside this
// window, so the escalation almost never fires against it. Deliberately not
// unref'd: elsewhere in this file timers are unref'd so they cannot hold the
// process open, but here that would let Node exit before the SIGKILL is
// delivered, orphaning the very child this timer exists to kill.
const KILL_GRACE_MS = 300;
// How long `<tool> channel --shared` may take to print its socket path. The
// command itself waits a bounded time for a new shared channel to answer, so
// this only catches a command that hangs.
const SHARED_START_MS = 30_000;
// After `--shared` exits, how long to wait for its stdout to close. A shared
// channel started in the background that kept the pipe would otherwise hold
// it open for its whole life.
const SHARED_DRAIN_MS = 1_000;

// Tracks children currently mid-kill so two killChild() calls landing in the
// same tick (e.g. conn.close() followed by closeAll() sweeping `pending`)
// don't each register their own SIGKILL timer and their own `exit` listener.
const killing = new WeakSet<ChildProcess>();

// SIGTERM, then SIGKILL after a short grace period if the child hasn't
// exited on its own. Cleared the moment the child's 'exit' fires, so a
// well-behaved server is never force-killed and a clean shutdown is never
// delayed.
function killChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (killing.has(child)) return;
  killing.add(child);
  child.kill();
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, KILL_GRACE_MS);
  child.once("exit", () => {
    clearTimeout(timer);
    killing.delete(child);
  });
}

// What a connection's MCP runs over: a stdio child's pipes, or the socket of a
// shared channel. One JSON-RPC client and one handshake serve both.
type Transport = {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  // Fires once when the channel ends, with how: the child exited, or the
  // shared channel closed the connection.
  onEnd(cb: (how: string) => void): void;
  close(): void;
  // A shared channel's socket. A shared channel that closes a live
  // connection is exiting for a new binary, and the next `--shared` run
  // starts its replacement, so the connection is made again at once.
  shared?: boolean;
};

function childTransport(child: ChildProcess): Transport {
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    ...(child.stderr ? { stderr: child.stderr } : {}),
    onEnd: (cb) => { child.once("exit", (code) => cb(`exited (code ${code ?? "null"})`)); },
    close: () => killChild(child),
  };
}

function socketTransport(socket: Socket): Transport {
  return {
    stdin: socket,
    stdout: socket,
    onEnd: (cb) => { socket.once("close", () => cb("connection closed")); },
    close: () => { socket.destroy(); },
    shared: true,
  };
}

// The first line on a shared channel's socket: who this session is. The
// shared channel serves every session from one process, so it learns here the
// identity a stdio child reads from its own environment and folder.
export type Hello = {
  session: string;
  cwd: string;
  harness: "pi";
  pid: number;
  tmux: string;
  tmux_pane: string;
};

export type McpToolDef = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export type Connection = {
  name: string;
  client: JsonRpcClient;
  instructions?: string;
  tools: McpToolDef[];
  // Settles once the newest tools/list a tools/list_changed started has
  // answered (or failed) and onToolsChanged has run; at once when none is in
  // flight. Never rejects.
  toolsSettled(): Promise<void>;
  close(): void;
};

type ManagerOpts = {
  onEvent: (event: ChannelEvent) => void;
  onStatus: (status: string) => void;
  log: (message: string) => void;
  // Fired after a *retry* connects a server that was not part of the
  // connections array most recently returned by connectAll()/connections().
  // Without this, a channel that reconnects 30s after session_start is live
  // in `this.live` (instructions injected, events waking the agent) but was
  // never handed back to the caller to re-run tool registration — the exact
  // "healthy-looking but deaf channel" failure this component exists to
  // avoid.
  onConnected?: (connections: Connection[]) => void;
  // Fired after a live connection's server sent tools/list_changed and its
  // tools were listed again, with the up-to-date connections, so the caller
  // registers the new list.
  onToolsChanged?: (connections: Connection[]) => void;
  // Test seams only: production always uses the real RETRY_BASE_MS/
  // RETRY_MAX_MS. Overriding lets tests exercise the retry path (including
  // onConnected above) without waiting out a real 30s backoff.
  retryBaseMs?: number;
  retryMaxMs?: number;
  // Base environment for every spawned server. Production leaves it unset and
  // reads process.env at spawn time; tests pass a plain object so they can
  // prove nothing here writes it and that a retry ignores later changes to it.
  env?: NodeJS.ProcessEnv;
};

export class ConnectionManager {
  private live = new Map<string, { conn: Connection; transport: Transport }>();
  // Transports (children or sockets) mid-handshake, not yet in `live`.
  // closeAll() must close these directly — they are otherwise invisible to it,
  // which is how a hung handshake used to survive closeAll() as an orphan.
  private pending = new Set<Transport>();
  private retries = new Map<string, { attempts: number; timer?: NodeJS.Timeout }>();
  // When each shared channel was last reconnected at once after closing a
  // live connection. At most one immediate reconnect per retry base, so a
  // shared channel that keeps closing connections falls back to the backoff.
  private reconnectedAt = new Map<string, number>();
  // Tool calls waiting for a channel that is not live to connect again.
  private waiters = new Map<string, Set<(conn: Connection | undefined) => void>>();
  private defs: Record<string, ChannelServerDef> = {};

  // The session every server of the current generation is spawned for. Set by
  // connectAll, cleared by closeAll, and read by every spawn including retries
  // — so a retry after something else changed the environment still names the
  // session that configured it. Never read from process.env.
  private sessionId: string | undefined;
  // The session's folder, sent in a shared channel's hello. Set with sessionId.
  private cwd: string | undefined;

  // Bumped by closeAll(). Every connectOne()/retry call captures the
  // generation it started with; if the generation has moved on by the time
  // it would mutate shared state (this.live), it backs out instead of
  // resurrecting a connection the caller believes is torn down.
  private generation = 0;

  // Serializes connectAll() calls. closeAll() has no internal await, so two
  // unawaited connectAll() calls would otherwise both run their `await
  // this.closeAll()` before either resumes, letting the second call's
  // generation bump land underneath the first call's continuation — both
  // then pass the generation check and end up live together. Each
  // connectAll() call chains onto this promise instead of running
  // immediately, so a queued call always starts only after the previous one
  // has fully settled (including its own closeAll()), and captures the
  // generation it will actually run under.
  private queue: Promise<void> = Promise.resolve();

  // Field + body assignment, not a constructor parameter property: Node's
  // strip-only TypeScript rejects those with ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX.
  private readonly opts: ManagerOpts;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;

  constructor(opts: ManagerOpts) {
    this.opts = opts;
    this.retryBaseMs = opts.retryBaseMs ?? RETRY_BASE_MS;
    this.retryMaxMs = opts.retryMaxMs ?? RETRY_MAX_MS;
  }

  // Ordered by the configured server order (spec §4: "connection order for
  // prefix stability"), not by whichever server happened to finish its
  // handshake first — `this.live` is populated inside a `Promise.all`, so
  // insertion order there varies run to run, and the instructions block
  // built from this is a system-prompt prefix. A flipped order costs a full
  // prompt-cache miss.
  connections(): Connection[] {
    const order = Object.keys(this.defs);
    return [...this.live.values()]
      .map((e) => e.conn)
      .sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
  }

  // Deliberately not `async`: the chaining onto `this.queue` must happen
  // synchronously, before control ever returns to the caller, so that a
  // second connectAll() called back-to-back (no await in between) sees the
  // link this call just made rather than the pre-call queue tail.
  connectAll(defs: Record<string, ChannelServerDef>, sessionId?: string, cwd?: string): Promise<Connection[]> {
    const run = this.queue.then(() => this.runConnectAll(defs, sessionId, cwd));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runConnectAll(
    defs: Record<string, ChannelServerDef>,
    sessionId: string | undefined,
    cwd: string | undefined,
  ): Promise<Connection[]> {
    await this.closeAll();
    this.defs = defs;
    this.sessionId = sessionId;
    this.cwd = cwd;
    const gen = this.generation;
    const results = await Promise.all(
      Object.entries(defs).map(([name, def]) => this.connectOne(name, def, gen)),
    );
    const ok = results.filter((c): c is Connection => c !== undefined);
    this.publishStatus();
    return ok;
  }

  private async connectOne(name: string, def: ChannelServerDef, gen: number): Promise<Connection | undefined> {
    const transport = def.shared ? await this.openShared(name, def, gen) : await this.openChild(name, def, gen);
    if (!transport) return undefined;
    if (gen !== this.generation) {
      // closeAll() ran while we were starting the child or the connection.
      transport.close();
      return undefined;
    }

    this.pending.add(transport);
    try {
      return await this.handshake(name, gen, transport);
    } finally {
      this.pending.delete(transport);
    }
  }

  private async openChild(name: string, def: ChannelServerDef, gen: number): Promise<Transport | undefined> {
    let child: ChildProcess;
    try {
      child = spawn(def.command, def.args ?? [], {
        stdio: ["pipe", "pipe", "pipe"],
        env: spawnEnv(this.opts.env ?? process.env, this.sessionId, def.env),
        ...(def.cwd ? { cwd: def.cwd } : {}),
      });
    } catch (error) {
      this.opts.log(`channel ${name}: spawn failed: ${String(error)}`);
      this.scheduleRetry(name, gen);
      return undefined;
    }

    // spawn() is async: ENOENT arrives on 'error', not as a throw. Wiring the
    // connection before this resolves turns a missing binary into a silent
    // dead pipe. A failure here is transient-looking (the binary may appear
    // later), so it is retried like any other startup failure.
    const started = await new Promise<boolean>((resolve) => {
      const onSpawn = () => { cleanup(); resolve(true); };
      const onError = (err: Error) => {
        cleanup();
        this.opts.log(`channel ${name}: spawn failed: ${err.message}`);
        resolve(false);
      };
      const cleanup = () => {
        child.removeListener("spawn", onSpawn);
        child.removeListener("error", onError);
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });

    if (!started) {
      this.scheduleRetry(name, gen);
      return undefined;
    }
    if (!child.stdin || !child.stdout) {
      killChild(child);
      this.scheduleRetry(name, gen);
      return undefined;
    }
    return childTransport(child);
  }

  // A shared entry: run `command args... --shared`, which starts the tool's
  // shared channel if none answers and prints its socket's path; connect; and
  // say hello. Every failure here is retried like a child that failed to
  // start, so a retry runs `--shared` again and picks up a new release.
  private async openShared(name: string, def: ChannelServerDef, gen: number): Promise<Transport | undefined> {
    let path: string;
    try {
      path = await this.runShared(def);
    } catch (error) {
      this.opts.log(`channel ${name}: ${def.command} --shared failed: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleRetry(name, gen);
      return undefined;
    }
    if (gen !== this.generation) return undefined;

    const socket = createConnection(path);
    const connected = await new Promise<boolean>((resolve) => {
      const onConnect = () => { cleanup(); resolve(true); };
      const onError = (err: Error) => {
        cleanup();
        this.opts.log(`channel ${name}: connecting to ${path} failed: ${err.message}`);
        resolve(false);
      };
      const cleanup = () => {
        socket.removeListener("connect", onConnect);
        socket.removeListener("error", onError);
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
    });
    if (!connected) {
      socket.destroy();
      this.scheduleRetry(name, gen);
      return undefined;
    }

    const env = this.opts.env ?? process.env;
    const hello: Hello = {
      session: this.sessionId ?? "",
      cwd: this.cwd ?? process.cwd(),
      harness: "pi",
      pid: process.pid,
      tmux: env.TMUX ?? "",
      tmux_pane: env.TMUX_PANE ?? "",
    };
    socket.write(JSON.stringify(hello) + "\n");
    return socketTransport(socket);
  }

  // Runs `<command> <args...> --shared` with the environment a stdio child
  // gets and resolves with the first line it prints: the socket's path.
  private runShared(def: ChannelServerDef): Promise<string> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(def.command, [...(def.args ?? []), "--shared"], {
          stdio: ["ignore", "pipe", "pipe"],
          env: spawnEnv(this.opts.env ?? process.env, this.sessionId, def.env),
          ...(def.cwd ? { cwd: def.cwd } : {}),
        });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      let out = "";
      let err = "";
      let settled = false;
      let exitCode: number | null = null;
      const timers: NodeJS.Timeout[] = [];
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        fn();
      };
      const settle = () => finish(() => {
        if (exitCode !== 0) {
          const detail = err.trim();
          reject(new Error(`exited (code ${exitCode ?? "null"})${detail ? `: ${detail}` : ""}`));
          return;
        }
        const path = out.split("\n")[0]?.trim() ?? "";
        if (path === "") reject(new Error("printed no socket path"));
        else resolve(path);
      });
      child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString("utf-8"); });
      child.stderr?.on("data", (chunk: Buffer) => { err += chunk.toString("utf-8"); });
      const overall = setTimeout(() => finish(() => {
        killChild(child);
        reject(new Error(`printed no socket path within ${SHARED_START_MS / 1000}s`));
      }), SHARED_START_MS);
      if (typeof overall.unref === "function") overall.unref();
      timers.push(overall);
      child.once("error", (error) => finish(() => reject(error)));
      child.once("exit", (code) => {
        exitCode = code;
        const drain = setTimeout(settle, SHARED_DRAIN_MS);
        if (typeof drain.unref === "function") drain.unref();
        timers.push(drain);
      });
      child.once("close", (code) => {
        exitCode = code;
        settle();
      });
    });
  }

  private async handshake(name: string, gen: number, transport: Transport): Promise<Connection | undefined> {
    // If the child's own pipe is already broken (it died before we got here,
    // or dies mid-write), a write must not surface as an unhandled 'error'
    // event and crash the process — the exit handler below is what reports
    // the death.
    // The handler must stay — an unhandled stream 'error' crashes the
    // process — but it must log. Silently swallowing a *live* pipe error
    // stops delivery with no 'exit' event, so no retry is scheduled and
    // publishStatus() keeps reporting healthy: mail is then lost silently
    // and indefinitely with zero evidence.
    if ((transport.stdin as unknown) === transport.stdout) {
      transport.stdin.on("error", (err) => this.opts.log(`channel ${name}: socket error: ${String(err)}`));
    } else {
      transport.stdin.on("error", (err) => this.opts.log(`channel ${name}: stdin error: ${String(err)}`));
      transport.stdout.on("error", (err) => this.opts.log(`channel ${name}: stdout error: ${String(err)}`));
    }

    transport.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (text !== "") this.opts.log(`channel ${name} stderr: ${text}`);
    });

    const client = new JsonRpcClient({ stdin: transport.stdin, stdout: transport.stdout });

    // Registered BEFORE the handshake requests: a child that dies mid-
    // handshake must not fire 'exit' into a void (a listener installed only
    // after `initialize` resolves would miss it entirely, leaving a dead
    // child silently inserted into `live` as if it were healthy). Closing
    // the client here makes the in-flight request reject immediately
    // instead of waiting out JsonRpcClient's 30s timeout.
    let handshakeDone = false;
    // Set when the transport ends before the handshake finished. A failed
    // tools/list is otherwise tolerated, so without this a connection that
    // closed during it went live with no tools and no retry.
    let endedDuringHandshake = false;
    transport.onEnd((how) => {
      const entry = this.live.get(name);
      if (entry && entry.transport === transport) {
        this.live.delete(name);
        client.close();
        this.opts.log(`channel ${name}: ${how}`);
        this.publishStatus();
        const last = this.reconnectedAt.get(name);
        const now = transport.shared === true && (last === undefined || Date.now() - last >= this.retryBaseMs);
        if (now) this.reconnectedAt.set(name, Date.now());
        this.scheduleRetry(name, gen, now);
        return;
      }
      if (!handshakeDone) {
        endedDuringHandshake = true;
        this.opts.log(`channel ${name}: ${how} during handshake`);
        client.close();
      }
    });

    let result: Record<string, unknown>;
    try {
      result = (await client.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "channels.tools", version: "0.1.0" },
      })) as Record<string, unknown>;
    } catch (error) {
      this.opts.log(`channel ${name}: initialize failed: ${String(error)}`);
      handshakeDone = true;
      client.close();
      transport.close();
      this.scheduleRetry(name, gen);
      return undefined;
    }

    if (gen !== this.generation) {
      handshakeDone = true;
      client.close();
      transport.close();
      return undefined;
    }

    const capabilities = (result.capabilities ?? {}) as { experimental?: Record<string, unknown> };
    if (!capabilities.experimental || !(CHANNEL_CAPABILITY in capabilities.experimental)) {
      this.opts.log(`channel ${name}: rejected — no ${CHANNEL_CAPABILITY} capability declared`);
      handshakeDone = true;
      client.close();
      transport.close();
      // Permanent incompatibility, not a transient fault: never retried.
      return undefined;
    }

    client.notify("notifications/initialized");

    let tools: McpToolDef[] = [];
    try {
      const listed = (await client.request("tools/list", {})) as { tools?: McpToolDef[] };
      tools = listed.tools ?? [];
    } catch (error) {
      this.opts.log(`channel ${name}: tools/list failed: ${String(error)}`);
    }

    handshakeDone = true;

    if (endedDuringHandshake) {
      client.close();
      transport.close();
      this.scheduleRetry(name, gen);
      return undefined;
    }

    if (gen !== this.generation) {
      client.close();
      transport.close();
      return undefined;
    }

    // Each tools/list_changed lists the tools again; only the newest answer
    // is kept, so two notices in quick succession cannot leave the older list.
    // `settled` is the newest re-list with its registration: a tool call whose
    // answer came after the notice (diazo sends it just before the answer of
    // the call that unlocked the tools) waits on it, so the tools are
    // registered by the time pi sees the result.
    let listing = 0;
    let settled: Promise<void> = Promise.resolve();
    client.onNotification((method) => {
      if (method !== TOOLS_CHANGED_NOTIFICATION) return;
      const mine = ++listing;
      settled = client.request("tools/list", {})
        .then((listed) => {
          const entry = this.live.get(name);
          if (mine !== listing || gen !== this.generation || entry?.conn !== conn) return;
          conn.tools = (listed as { tools?: McpToolDef[] }).tools ?? [];
          this.opts.onToolsChanged?.(this.connections());
        })
        .catch((error) => {
          this.opts.log(`channel ${name}: tools/list after tools/list_changed failed: ${String(error)}`);
        });
    });

    client.onNotification((method, params) => {
      if (method !== CHANNEL_NOTIFICATION) return;
      const p = (params ?? {}) as { content?: unknown; meta?: unknown };
      const meta: Record<string, string> = {};
      if (typeof p.meta === "object" && p.meta !== null) {
        for (const [k, v] of Object.entries(p.meta as Record<string, unknown>)) {
          if (v !== undefined && v !== null) meta[k] = String(v);
        }
      }
      this.opts.onEvent({ source: name, content: String(p.content ?? ""), meta });
    });

    const conn: Connection = {
      name,
      client,
      ...(typeof result.instructions === "string" ? { instructions: result.instructions } : {}),
      tools,
      toolsSettled: () => settled,
      close: () => { client.close(); transport.close(); },
    };

    this.live.set(name, { conn, transport });
    this.retries.delete(name);
    const waiting = this.waiters.get(name);
    this.waiters.delete(name);
    for (const resolve of waiting ?? []) resolve(conn);
    return conn;
  }

  // The live connection named `name`, or the one a reconnect makes within
  // timeoutMs; undefined when none comes, the signal aborts, or closeAll runs.
  // A tool call waits here rather than failing on the closed client of a
  // channel that is reconnecting.
  whenConnected(name: string, timeoutMs: number, signal?: AbortSignal): Promise<Connection | undefined> {
    const entry = this.live.get(name);
    if (entry) return Promise.resolve(entry.conn);
    if (!this.defs[name] || signal?.aborted) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const waiting = this.waiters.get(name) ?? new Set();
      this.waiters.set(name, waiting);
      const done = (conn: Connection | undefined) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiting.delete(done);
        resolve(conn);
      };
      const onAbort = () => done(undefined);
      const timer = setTimeout(() => done(undefined), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.add(done);
    });
  }

  private scheduleRetry(name: string, gen: number, now = false): void {
    if (gen !== this.generation) return;
    const def = this.defs[name];
    if (!def) return;
    const state = this.retries.get(name) ?? { attempts: 0 };
    if (!now) state.attempts += 1;
    const delay = now ? 0 : Math.min(this.retryBaseMs * 2 ** (state.attempts - 1), this.retryMaxMs);
    this.opts.log(now
      ? `channel ${name}: reconnecting now`
      : `channel ${name}: retrying in ${Math.round(delay / 1000)}s (attempt ${state.attempts})`);
    const timer = setTimeout(() => {
      if (gen !== this.generation) return;
      this.connectOne(name, def, gen)
        .then((conn) => {
          if (!conn || gen !== this.generation) return;
          this.publishStatus();
          // The caller (index.ts) is not otherwise notified that a
          // previously-failed channel just came up: its instructions and
          // events are now live via `this.live`, but the tool layer never
          // heard about it without this callback.
          this.opts.onConnected?.(this.connections());
        })
        .catch((error) => {
          // connectOne's own error paths all resolve rather than reject;
          // this only catches an unexpected throw (e.g. inside handshake).
          // Without a rejection handler here, that throw becomes an
          // unhandled rejection and exits the process under Node's default.
          this.opts.log(`channel ${name}: retry attempt failed: ${String(error)}`);
        });
    }, delay);
    if (typeof timer.unref === "function") timer.unref();
    state.timer = timer;
    this.retries.set(name, state);
  }

  // Not retried: a report to a server that is gone or fails is logged, and
  // the server's page keeps the state it last heard.
  report(server: string, report: Report): void {
    const entry = this.live.get(server);
    if (!entry) {
      this.opts.log(`channel ${server}: not connected, ${report.event} report dropped`);
      return;
    }
    try {
      entry.conn.client.notify(REPORT_NOTIFICATION, report);
    } catch (error) {
      this.opts.log(`channel ${server}: sending a ${report.event} report failed: ${String(error)}`);
    }
  }

  private publishStatus(): void {
    const configured = Object.keys(this.defs).length;
    const up = this.live.size;
    if (configured === 0) { this.opts.onStatus(""); return; }
    // A dead channel loses mail silently, so degraded state must be visible.
    this.opts.onStatus(up === configured ? `channels ${up}/${configured}` : `channels ${up}/${configured} DEGRADED`);
  }

  async closeAll(): Promise<void> {
    this.generation++;
    for (const [, state] of this.retries) if (state.timer) clearTimeout(state.timer);
    this.retries.clear();
    this.reconnectedAt.clear();
    const waiting = [...this.waiters.values()].flatMap((set) => [...set]);
    this.waiters.clear();
    for (const resolve of waiting) resolve(undefined);
    for (const [, entry] of this.live) entry.conn.close();
    this.live.clear();
    // Kill anything still mid-handshake too — otherwise a hung handshake
    // outlives closeAll() as an orphan process.
    for (const transport of this.pending) transport.close();
    this.pending.clear();
    this.defs = {};
    this.sessionId = undefined;
    this.cwd = undefined;
    this.opts.onStatus("");
  }
}
