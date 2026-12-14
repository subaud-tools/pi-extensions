// pi-creel — the request_secret tool.
//
// When the model needs an API key it calls request_secret instead of asking
// the user to paste it into chat. This wiring resolves tmux, opens a
// display-popup running the creel binary, and waits for creel to write a
// status token to a temp file. The captured value goes straight from the popup
// into the target .env; this process — and therefore the model's context —
// only ever sees the token (added / updated / cancelled / error), never the
// value.
//
// On a billet workspace (billet-agent's asks socket exists) it runs
// `creel ask NAME` instead: billet opens the masked field on the user's
// billet pages, the value goes to their billet vault, and creel prints one
// token (added / updated / cancelled / no-answer / error:<reason>). No tmux,
// no popup, no status file, no .env.
//
// The pure pieces (schema, command string, token mapping) live in capture.ts;
// this file is the thin, injectable pi/tmux/fs wiring, in the same split
// pi-wakeup and guardrails use.

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, watch } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { resolveTmux, type TmuxContext } from "./tmux.ts";
import {
  REQUEST_SECRET_PARAMS,
  BILLET_ASKS_SOCKET,
  creelCommand,
  tokenToText,
  vaultTokenToText,
  destInsideCwd,
  outsideCwdText,
  validName,
} from "./capture.ts";
import { parseEvent, savedMessage } from "./notify.ts";

const POPUP_WIDTH = "64";
const POPUP_HEIGHT = "14";
const TOKEN_TIMEOUT_MS = 120_000;
// After the popup closes, creel's one newline-terminated token write is
// already there or about to be; this is only the grace for it.
const POST_CLOSE_WAIT_MS = 3_000;
const POLL_INTERVAL_MS = 150;
// creel ask waits two minutes itself, and a little more for billet's own
// "no answer"; this only stops a creel that never returns.
const ASK_TIMEOUT_MS = TOKEN_TIMEOUT_MS + 30_000;

export type WatchHandle = { close: () => void };

export type Deps = {
  resolveTmux?: (env: NodeJS.ProcessEnv) => TmuxContext | undefined;
  creelOnPath?: () => boolean;
  spawnPopup?: (tmux: TmuxContext, command: string) => void | Promise<void>;
  waitForToken?: (statusPath: string, timeoutMs: number, signal?: AbortSignal) => Promise<string | undefined>;
  tmpStatusPath?: () => string;
  readStatus?: (statusPath: string) => string | undefined;
  resolveSessionId?: (tmux: TmuxContext) => string | undefined;
  homedir?: () => string;
  watch?: (dir: string, cb: (event: string, filename: string | null) => void) => WatchHandle;
  readEventFile?: (path: string) => string;
  eventMtimeMs?: (path: string) => number;
  mkdir?: (dir: string) => void;
  onBillet?: () => boolean;
  runAsk?: (name: string, why: string | undefined) => Promise<string>;
};

type ExecFileAsync = (
  cmd: string,
  args: string[],
  opts: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

// defaultRunAsk runs `creel ask NAME [--why TEXT]` without blocking pi (the
// popup path's execFileSync would hold it for two minutes) and returns its
// stdout: one token line. creel exits non-zero with error:<reason>, so a
// failing exit's stdout is the answer too; a failure with no stdout is
// thrown. Its stderr is never read into the reply.
export async function defaultRunAsk(
  name: string,
  why: string | undefined,
  run: ExecFileAsync = promisify(execFile) as unknown as ExecFileAsync,
): Promise<string> {
  const args = ["ask", name];
  if (why) args.push("--why", why);
  try {
    const { stdout } = await run("creel", args, { timeout: ASK_TIMEOUT_MS, maxBuffer: 64 * 1024 });
    return String(stdout);
  } catch (error: any) {
    if (error && typeof error.stdout === "string" && error.stdout !== "") return error.stdout;
    throw error;
  }
}

function defaultOnBillet(): boolean {
  return existsSync(BILLET_ASKS_SOCKET);
}

function defaultReadStatus(statusPath: string): string | undefined {
  try {
    return existsSync(statusPath) ? readFileSync(statusPath, "utf-8").trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

function defaultCreelOnPath(): boolean {
  try {
    execFileSync("creel", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function defaultSpawnPopup(tmux: TmuxContext, command: string): Promise<void> {
  // With -E, display-popup blocks until the popup closes, so it must never be
  // run synchronously: that would freeze pi's whole event loop (no channel
  // reconnects, no heartbeats, no timeouts) while the user is typing. It runs
  // async; completion is observed out-of-band via the status file, and the
  // returned promise only settles when the popup closes (rejecting if tmux
  // fails or exits non-zero).
  //
  // -d anchors the popup's working directory to this process's cwd — the folder
  // pi was launched in, i.e. the project being worked on. creel resolves a
  // relative --dest (".env") against that cwd, so the key lands in the project's
  // .env. Without -d, tmux opens the popup in $HOME and the .env goes there.
  return new Promise<void>((resolve, reject) => {
    execFile(
    "tmux",
    [
      "-L", tmux.socket,
      "display-popup",
      "-t", tmux.pane,
      "-d", process.cwd(),
      "-E",
      "-w", POPUP_WIDTH,
      "-h", POPUP_HEIGHT,
      "-T", " creel · request_secret ",
      command,
    ],
    { timeout: 0 },
    (error) => (error ? reject(error) : resolve()),
    );
  });
}

async function defaultWaitForToken(
  statusPath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !signal?.aborted) {
    if (existsSync(statusPath)) {
      const raw = readFileSync(statusPath, "utf-8");
      // creel writes "<token>\n" in a single write; wait for the newline so we
      // never read a half-written token.
      if (raw.endsWith("\n")) return raw.trim();
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return undefined;
}

function defaultTmpStatusPath(): string {
  return join(tmpdir(), `creel-status-${randomUUID()}`);
}

function reply(text: string) {
  return { content: [{ type: "text", text }] };
}

export function createCreel(pi: any, deps: Deps = {}): void {
  const resolve = deps.resolveTmux ?? resolveTmux;
  const onPath = deps.creelOnPath ?? defaultCreelOnPath;
  const spawn = deps.spawnPopup ?? defaultSpawnPopup;
  const wait = deps.waitForToken ?? defaultWaitForToken;
  const tmpPath = deps.tmpStatusPath ?? defaultTmpStatusPath;
  const readStatus = deps.readStatus ?? defaultReadStatus;
  const onBillet = deps.onBillet ?? defaultOnBillet;
  const openPopups = new Set<string>();
  const runAsk = deps.runAsk ?? ((name: string, why: string | undefined) => defaultRunAsk(name, why));

  pi.registerTool({
    name: "request_secret",
    label: "Request Secret",
    description:
      "Capture an API key, token, password, or any secret from the user WITHOUT it entering the chat or your context. Opens a masked tmux popup (the creel tool); the user pastes once and the value is written straight into a local .env (chmod 600). ALWAYS use this instead of asking the user to paste a secret into chat: any time you need a credential, or are about to say 'paste your ... key/token', call request_secret first. On a billet workspace it opens a masked field on the user's billet pages instead, and the value goes to their billet vault (no .env; dest is ignored). You receive only a confirmation (added/updated/cancelled), never the value. Requires a tmux session (or billet) and the 'creel' binary on PATH.",
    promptSnippet:
      "request_secret(name, dest?, why?) - need ANY secret, API key, token, or password? ALWAYS capture it via this popup instead of asking the user to paste it into chat.",
    parameters: REQUEST_SECRET_PARAMS,
    async execute(_id: string, params: { name?: string; dest?: string; why?: string }) {
      const name = typeof params?.name === "string" ? params.name : "";
      const dest = typeof params?.dest === "string" && params.dest ? params.dest : ".env";

      if (!validName(name)) {
        return reply(`"${name}" is not a valid environment-variable name; nothing captured.`);
      }

      if (onBillet()) {
        const why = typeof params?.why === "string" && params.why ? params.why : undefined;
        let stdout: string;
        try {
          stdout = await runAsk(name, why);
        } catch (error: any) {
          if (error?.code === "ENOENT") {
            return reply("The 'creel' binary was not found on PATH. Install the tackle 'creel' tool, then retry.");
          }
          stdout = "";
        }
        // One token line; anything after it is not read.
        const token = stdout.split("\n")[0].trim();
        if (token === "") {
          return reply(
            `creel ask gave no answer, so nothing is known to be saved for ${name}; this creel may be too old to ask on billet: update creel (kempt update), then retry.`,
          );
        }
        return reply(vaultTokenToText(token, name));
      }

      const tmux = resolve(process.env);
      if (!tmux) {
        return reply(
          "request_secret needs a tmux session and none is attached. Ask the user to paste the key manually, or run pi under tmux.",
        );
      }
      if (!onPath()) {
        return reply(
          "The 'creel' binary was not found on PATH. Install the tackle 'creel' tool, then retry.",
        );
      }

      if (!destInsideCwd(process.cwd(), dest)) {
        return reply(outsideCwdText(name, process.cwd()));
      }

      if (openPopups.has(name)) {
        return reply(
          `A popup for ${name} is already open; nothing new was opened. Ask the user to finish or cancel it, then retry if needed.`,
        );
      }
      const stopWaiting = new AbortController();
      let statusPath = "";
      try {
        openPopups.add(name);
        statusPath = tmpPath();
        // The request lasts as long as the popup is open: there is no timeout
        // while the user can still save. A synchronous throw or a rejection
        // (the popup failed to start, or exited non-zero) lands in the catch
        // below; on a clean close, creel's token is already (or momentarily)
        // in the status file.
        await Promise.resolve(spawn(tmux, creelCommand(name, dest, statusPath)));
        const token = await wait(statusPath, POST_CLOSE_WAIT_MS, stopWaiting.signal);
        return reply(tokenToText(token, name, dest));
      } catch (error) {
        // creel exits non-zero when it refuses, and tmux then reports a bare
        // "Command failed"; creel's reason is already in the status file.
        const token = statusPath ? readStatus(statusPath) : undefined;
        if (token) return reply(tokenToText(token, name, dest));
        return reply(`Failed to run the creel popup: ${String(error)}`);
      } finally {
        stopWaiting.abort();
        openPopups.delete(name);
        try {
          if (statusPath) rmSync(statusPath, { force: true });
        } catch {
          // best-effort cleanup
        }
      }
    },
  });
}

const EVENTS_SUBDIR = ".pi/agent/creel-events";

// defaultResolveSessionId asks tmux for the id of the session this pi runs in,
// so the watcher reacts only to saves made in THIS session (routing by tmux
// session). Returns undefined outside tmux or on any tmux error.
function defaultResolveSessionId(tmux: TmuxContext): string | undefined {
  try {
    const out = execFileSync(
      "tmux",
      ["-L", tmux.socket, "display-message", "-p", "-t", tmux.pane, "#{session_id}"],
      { stdio: ["ignore", "pipe", "ignore"] },
    ).toString("utf-8");
    const id = out.trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

// startCreelWatch notifies THIS pi session when the user saves a secret via
// creel outside a request_secret call (the tmux keybind runs creel with
// --event-file <root>/<socket>/<session>.json). Routing must be GLOBALLY
// unique: a tmux session id (`$0`, `$1`...) is only unique within one tmux
// server, and we run one socket per project against a shared events root, so
// the key is scoped by socket name first, session id second. Without this a
// save on one socket wakes a same-numbered session on every other socket. It
// watches this socket's subdir, and on a NEW event delivers a value-free note -
// steering a fresh turn when idle, queuing after the current turn when busy
// (mirroring pi-wakeup). It is a no-op outside tmux, where there is no keybind
// to hear.
export function startCreelWatch(pi: any, deps: Deps = {}): void {
  const resolveT = deps.resolveTmux ?? resolveTmux;
  const resolveSid = deps.resolveSessionId ?? defaultResolveSessionId;
  const home = (deps.homedir ?? homedir)();
  const startWatch = deps.watch ?? watch;
  const readEvent = deps.readEventFile ?? ((p: string) => readFileSync(p, "utf-8"));
  const mtimeMs = deps.eventMtimeMs ?? ((p: string) => statSync(p).mtimeMs);
  const ensureDir = deps.mkdir ?? ((d: string) => mkdirSync(d, { recursive: true }));

  const tmux = resolveT(process.env);
  if (!tmux) return;
  const sid = resolveSid(tmux);
  if (!sid) return;

  // Scope by socket so `$0` on proj-foo and `$0` on proj-bar never collide in
  // the shared events root.
  const dir = join(home, EVENTS_SUBDIR, tmux.socket);
  try {
    ensureDir(dir);
  } catch {
    return; // nothing to watch if the dir cannot be made
  }
  const fileName = `${sid}.json`;
  const target = join(dir, fileName);

  let ctx: any;
  pi.on?.("session_start", (_e: unknown, sessionCtx: any) => {
    ctx = sessionCtx;
  });

  // Dedupe by mtime: one write can fire the watcher twice (rename+change), and
  // two saves with identical name/dest/action have identical CONTENT, so mtime
  // - which advances on every write - is the reliable "is this a new save" key.
  // Seed from any file left by a PRIOR session at this same sid so a stray dir
  // event (macOS can deliver a null filename, bypassing the name filter) can
  // never re-deliver that stale note - only a fresh write, with a new mtime,
  // fires.
  let lastMtimeMs = -1;
  try {
    lastMtimeMs = mtimeMs(target);
  } catch {
    // no pre-existing file - the first real save is a genuine new event
  }
  const handle = startWatch(dir, (_event: string, changed: string | null) => {
    if (changed !== null && changed !== fileName) return;
    let m: number;
    try {
      m = mtimeMs(target);
    } catch {
      return; // file gone or unreadable
    }
    if (m === lastMtimeMs) return;
    lastMtimeMs = m;
    let raw: string;
    try {
      raw = readEvent(target);
    } catch {
      return;
    }
    const evt = parseEvent(raw);
    if (!evt) return;
    let idle = false;
    try {
      idle = ctx && typeof ctx.isIdle === "function" ? Boolean(ctx.isIdle()) : false;
    } catch {
      idle = false;
    }
    try {
      pi.sendMessage(
        { content: savedMessage(evt), customType: "creel_saved", display: true },
        { triggerTurn: true, deliverAs: idle ? "steer" : "followUp" },
      );
    } catch (error) {
      try {
        pi.appendEntry?.("creel_notify_failed", { error: String(error) });
      } catch {
        // best-effort
      }
    }
  });

  pi.on?.("session_shutdown", () => {
    try {
      handle?.close?.();
    } catch {
      // best-effort
    }
  });
}

export default function (pi: any) {
  createCreel(pi);
  startCreelWatch(pi);
}
