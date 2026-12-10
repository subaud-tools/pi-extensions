import { readFileSync } from "node:fs";
import { join } from "node:path";

export type ChannelServerDef = {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  // Connect to the tool's one shared channel instead of keeping a child per
  // session: run `command args... --shared`, which prints a unix socket's
  // path, and speak MCP over that socket after a hello naming the session.
  shared?: boolean;
};

function readServers(path: string): Record<string, ChannelServerDef> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A malformed file must not take the session down; the connection
    // layer surfaces "no channels configured" instead.
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const servers = (parsed as { channelServers?: unknown }).channelServers;
  if (typeof servers !== "object" || servers === null) return {};

  const out: Record<string, ChannelServerDef> = {};
  for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const def = value as Partial<ChannelServerDef>;
    if (typeof def.command !== "string" || def.command === "") continue;
    out[name] = { command: def.command, ...(def.args ? { args: def.args } : {}),
      ...(def.env ? { env: def.env } : {}), ...(def.cwd ? { cwd: def.cwd } : {}),
      ...(def.shared === true ? { shared: true } : {}) };
  }
  return out;
}

// only is PI_CHANNELS_ONLY: a comma-separated list of channel names. Set and
// not blank, it keeps only those channels, after the global and project files
// merge; a name with no entry is ignored. Unset or blank loads every channel.
export function loadChannelConfig(opts: { home: string; cwd: string; only?: string }): Record<string, ChannelServerDef> {
  const global = readServers(join(opts.home, ".pi", "agent", "channels.json"));
  const project = readServers(join(opts.cwd, ".pi", "channels.json"));
  const all = { ...global, ...project };
  const names = (opts.only ?? "").split(",").map((n) => n.trim()).filter((n) => n !== "");
  if (names.length === 0) return all;
  const out: Record<string, ChannelServerDef> = {};
  for (const n of names) if (Object.hasOwn(all, n)) out[n] = all[n];
  return out;
}
