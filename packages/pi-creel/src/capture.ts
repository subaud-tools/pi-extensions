import { isAbsolute, relative, resolve, sep } from "node:path";
// Pure pieces of the request_secret tool: parameter schema, env-var name
// validation, the popup command string, and the status-token -> reply mapping.
// None of these ever see the captured value — creel writes it straight to the
// .env, and this layer only ever handles a name, a destination, and a token.

export const REQUEST_SECRET_PARAMS = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description:
        "The environment-variable name to store the secret under, e.g. OPENAI_API_KEY.",
    },
    dest: {
      type: "string",
      description:
        "Path to the .env file to write. Must be inside the working directory (relative, e.g. .env or .worktrees/<name>/.env); creel refuses anything outside it. Defaults to .env. Ignored on billet, where the value goes to the user's billet vault.",
    },
    why: {
      type: "string",
      description:
        "One short line on what the secret is for, shown on billet's masked field, e.g. to run the live W&B test.",
    },
  },
  required: ["name"],
} as const;

// BILLET_ASKS_SOCKET mirrors creel's asksSocketPath: billet-agent's asks
// socket. Its existing is how pi-creel knows it is on a billet workspace,
// where request_secret runs `creel ask` instead of the tmux popup (billet
// sessions run in tmux too, so tmux can't tell).
export const BILLET_ASKS_SOCKET = "/run/billet-asks.sock";

// ValidName mirrors the Go creel.ValidName: a legal env-var name.
export function validName(s: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
}

// shq quotes s for a shell. tmux runs the popup's command with the user's own
// shell, and fish reads \\ and \' inside single quotes, so a backslash goes
// outside the quotes as a quote does: the same in sh, zsh and fish.
function shq(s: string): string {
  return "'" + s.replace(/['\\]/g, (c) => "'\\" + c + "'") + "'";
}

// shellWord is s as one word of a shell command: quoted only when it holds
// anything a shell would read.
export function shellWord(s: string): string {
  return /^[A-Za-z0-9._/-]+$/.test(s) ? s : shq(s);
}

// creelCommand is the sh command tmux display-popup runs. The folder is entered
// here, not with display-popup -d: tmux expands formats there, so a folder
// named x#(cmd) would run cmd. The popup's creel writes the value to dest and
// the token to statusFile.
export function creelCommand(cwd: string, name: string, dest: string, statusFile: string): string {
  return `cd -- ${shq(cwd)} && exec creel ${shq(name)} --dest ${shq(dest)} --status-file ${shq(statusFile)}`;
}

// execCommand uses name from dest, which it names unless it is the .env creel
// exec reads by itself.
function execCommand(name: string, dest: string): string {
  const from = dest === ".env" ? "" : ` --dest ${shellWord(dest)}`;
  return `creel exec ${name}${from} -- <command>`;
}

// ownTerminalText is what to do when no popup can open: the user runs creel
// themselves, so the value still never passes through the chat.
export function ownTerminalText(name: string, dest: string, cwd: string = process.cwd()): string {
  return (
    `Ask the user to run \`cd ${shellWord(cwd)} && creel ${name} --dest ${shellWord(dest)}\` in their own terminal, ` +
    `then use it with \`${execCommand(name, dest)}\`.`
  );
}

// tokenToText maps creel's status token to the reply the model sees. It never
// includes the secret — only the outcome.
// destInsideCwd mirrors creel's own rule (ResolveDest): an agent-chosen dest
// resolves against the working directory and may not leave it. Checked here
// too, so a refused path never opens a popup the user then sees fail.
export function destInsideCwd(cwd: string, dest: string): boolean {
  const rel = relative(cwd, resolve(cwd, dest));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// outsideCwdText is the reply for a dest outside the working directory: the
// rule, and a path that works.
export function outsideCwdText(name: string, cwd: string): string {
  return (
    `Could not store ${name}: dest must be inside the working directory (${cwd}), ` +
    "so a secret only lands where this project keeps its own files. Use a path under it, " +
    "e.g. .env, or .worktrees/<name>/.env for scratch work; nothing was written."
  );
}

export function tokenToText(
  token: string | undefined,
  name: string,
  dest: string,
  cwd: string = process.cwd(),
): string {
  if (token === undefined || token === "") {
    // tmux also exits 0 having opened nothing, when a popup or a menu is
    // already open there.
    return (
      `The creel popup closed without an answer, or never opened; nothing was recorded for ${name}. ` +
      `If the user saw no popup: ${ownTerminalText(name, dest, cwd)}`
    );
  }
  // howToUse tells the model how to consume a mid-session secret without ever
  // handling the value itself. It must never suggest
  // reading the .env directly (the value must not enter the harness/context).
  const howToUse =
    ` The value was not shown here. To use it, run \`${execCommand(name, dest)}\`` +
    ` (that puts ${name} in the command's environment only). Do not read ${dest} yourself.`;
  switch (token) {
    case "added":
      return `Added ${name} to ${dest} (chmod 600).` + howToUse;
    case "updated":
      return `Updated ${name} in ${dest}.` + howToUse;
    case "cancelled":
      return `Capture cancelled; nothing was written for ${name}.`;
    case "no-answer":
      return `Nobody answered within two minutes; nothing was recorded for ${name}.`;
    default:
      if (token === "error:dest-outside-cwd") return outsideCwdText(name, cwd);
      if (token.startsWith("error:")) {
        return `Could not store ${name}: ${token.slice("error:".length)}.`;
      }
      return `Capture finished with an unexpected status (${token}).`;
  }
}

// vaultTokenToText maps `creel ask`'s token on billet to the reply the model
// sees. It names the user's billet vault, never a file, and never repeats a
// token creel doesn't print.
export function vaultTokenToText(token: string, name: string): string {
  const howToUse =
    ` The value was not shown here. To use it, run \`creel exec ${name} -- <command>\`,` +
    ` which puts ${name} in that command's environment only.`;
  switch (token) {
    case "added":
      return `Added ${name} to your billet vault.` + howToUse;
    case "updated":
      return `Updated ${name} in your billet vault.` + howToUse;
    case "cancelled":
      return `Capture cancelled; nothing was saved for ${name}.`;
    case "no-answer":
      return `Nobody answered within two minutes; nothing was saved for ${name}.`;
    default:
      if (token.startsWith("error:")) {
        return `Could not ask for ${name} on your billet pages (${token.slice("error:".length)}); nothing was saved.`;
      }
      return `creel ask gave an unexpected answer; nothing is known to be saved for ${name}.`;
  }
}
