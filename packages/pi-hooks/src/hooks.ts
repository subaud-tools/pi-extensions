import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, relative, resolve } from "node:path";

export const hookEvents = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "PreCompact", "PostCompact", "SessionEnd"] as const;
// Claude Code's other events, so a copied hook is told apart from a misspelled one.
const claudeOnlyEvents = new Set(["Setup", "UserPromptExpansion", "PreSkillShellCommand", "PermissionRequest", "PermissionDenied", "PostToolBatch", "Notification", "MessageDisplay", "SubagentStart", "SubagentStop", "TaskCreated", "TaskCompleted", "StopFailure", "Interrupt", "TeammateIdle", "InstructionsLoaded", "ConfigChange", "CwdChanged", "DirectoryAdded", "FileChanged", "WorktreeCreate", "WorktreeRemove", "PreModelSwitch", "PostModelSwitch", "Elicitation", "ElicitationResult"]);
export type HookEvent = (typeof hookEvents)[number];
export type Handler = { type?: string; command?: string; args?: string[]; timeout?: number; if?: string; onFailure?: string };
export type Group = { matcher?: string; hooks?: Handler[] };
export type Config = Partial<Record<HookEvent, Group[]>>;
export type Output = { stdout: string; stderr: string; code: number | null };
export type Outcome = { context: string[]; notices: string[]; block?: string; ask?: string; stop?: string; updatedInput?: Record<string, unknown> };

type HookOutput = {
  continue?: boolean;
  stopReason?: string;
  systemMessage?: string;
  decision?: string;
  reason?: string;
  hookSpecificOutput?: { additionalContext?: string; permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> };
};

const maxContextLength = 10_000;
const maxTimeoutMs = 2 ** 31 - 1; // The most setTimeout takes.
const toolEvents = new Set<HookEvent>(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);
const plainTextEvents = new Set<HookEvent>(["SessionStart", "UserPromptSubmit"]);
const legacyDecisions: Record<string, string> = { block: "deny", approve: "allow" };
const claudeTools: Record<string, string> = { bash: "Bash", read: "Read", write: "Write", edit: "Edit", grep: "Grep", find: "Glob" };
const fileTools = new Set(["read", "write", "edit"]);
const claudeFileTools = new Set(["Read", "Write", "Edit"]);

// The folder's file adds hooks to home's. disableAllHooks in home's file turns off every hook, and in the folder's only that folder's.
export function loadConfig(homeFile: string, folderFile?: string): { config: Config; problems: string[] } {
  const config: Config = {};
  const problems: string[] = [];
  for (const path of folderFile ? [homeFile, folderFile] : [homeFile]) {
    let settings: { hooks?: Config; disableAllHooks?: unknown } | null;
    try {
      settings = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${path}: ${error}`);
      continue;
    }
    if (settings?.disableAllHooks === true) {
      if (path === homeFile) return { config, problems };
      continue;
    }
    const hooks = settings?.hooks;
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) {
      const empty = settings && !Object.keys(settings).length;
      if (!empty) problems.push(`${path}: there is no "hooks" object, so it holds no hooks`);
      continue;
    }
    for (const name of Object.keys(hooks)) {
      if (claudeOnlyEvents.has(name)) problems.push(`${path}: ${name}: pi has no such moment, so its hooks never run`);
      else if (!(hookEvents as readonly string[]).includes(name)) problems.push(`${path}: ${name}: not an event name, so its hooks never run. The events are ${hookEvents.join(", ")}`);
    }
    for (const event of hookEvents) {
      const groups = hooks[event];
      if (groups === undefined) continue;
      if (!Array.isArray(groups)) {
        problems.push(`${path}: ${event}: its value isn't a list, so its hooks never run`);
        continue;
      }
      (config[event] ??= []).push(...usableGroups(event, groups, (problem) => problems.push(`${path}: ${event}: ${problem}`)));
    }
  }
  return { config, problems };
}

// Keeps what can run and reports the rest, so a guard that can't work never looks like one that does.
function usableGroups(event: HookEvent, groups: (Group | null)[], report: (problem: string) => void): Group[] {
  return groups.flatMap((group) => {
    if (!Array.isArray(group?.hooks)) report("a group has no hooks list, so it is skipped");
    else if (!isPattern(group.matcher)) report(`the matcher ${JSON.stringify(group.matcher)} isn't a valid pattern, so its hooks never run`);
    else return [{ ...group, hooks: group.hooks.filter((handler) => isUsable(event, handler, report)) }];
    return [];
  });
}

function isUsable(event: HookEvent, handler: Handler | null, report: (problem: string) => void): boolean {
  if (handler?.type !== undefined && handler.type !== "command") {
    report(`${JSON.stringify(handler.type)} hooks don't run in pi, so it is skipped`);
    return false;
  }
  if (typeof handler?.command !== "string" || !handler.command) {
    report("a hook has no command, so it is skipped");
    return false;
  }
  if (handler.type === undefined) {
    report("a hook has no type, so it is skipped");
    return false;
  }
  // null counts as left out, as it does in run.
  if (handler.args != null && !(Array.isArray(handler.args) && handler.args.every((arg) => typeof arg === "string"))) {
    report("a hook's args isn't a list of strings, so it is skipped");
    return false;
  }
  if (handler.timeout != null && !(typeof handler.timeout === "number" && handler.timeout > 0)) {
    report("a hook's timeout isn't a positive number, so it is skipped");
    return false;
  }
  if (handler.if && !toolEvents.has(event)) report("if only works on tool events, so the hook never runs");
  else if (handler.if && !parseRule(handler.if)) report(`${JSON.stringify(handler.if)} isn't Tool or Tool(pattern), so the hook runs on every call its matcher allows`);
  if (handler.onFailure === "block") report('onFailure "block" doesn\'t work in pi, so a hook that fails lets the action through');
  return true;
}

function isPattern(matcher: unknown): boolean {
  if (!matcher || matcher === "*") return true;
  if (typeof matcher !== "string") return false;
  try {
    return Boolean(new RegExp(matcher));
  } catch {
    return false;
  }
}

export function matches(matcher: string | undefined, value: string): boolean {
  if (!matcher || matcher === "*") return true;
  if (/^[\w\- ,|]+$/.test(matcher)) return matcher.split(/[|,]/).some((name) => name.trim() === value);
  try {
    return new RegExp(matcher).test(value);
  } catch {
    return false;
  }
}

function glob(pattern: string, star: string): RegExp {
  const source = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/?/g, "\0")
    .replace(/\*/g, star)
    .replace(/\0/g, ".*");
  return new RegExp(`^${source}$`);
}

function parseRule(rule: string): { tool: string; pattern?: string } | undefined {
  const [, tool, pattern] = /^([^\s()]+)(?:\((.+)\))?$/s.exec(rule) ?? [];
  return tool === undefined ? undefined : { tool, pattern };
}

// Best effort, like Claude Code: when the rule can't be evaluated, the hook runs.
export function matchesIf(rule: string, toolName: string, input: Record<string, unknown>, cwd: string): boolean {
  const parsed = parseRule(rule);
  if (!parsed) return true;
  const { tool, pattern } = parsed;
  if (tool !== toolName) return false;
  if (pattern === undefined) return true;
  if (toolName === "Bash" && typeof input.command === "string") {
    if (/\$\(|`/.test(input.command)) return true;
    // As in Claude Code, a trailing ":*" means " *", and a trailing " *" that is the only wildcard also matches the bare command.
    const spaced = pattern.replace(/:\*$/, " *");
    const bare = /^[^*]+ \*$/.test(spaced) ? spaced.slice(0, -2) : undefined;
    const test = glob(spaced, ".*");
    return input.command.split(/[;|\n]|(?<![<>])&(?!>)/).some((part) => {
      const command = part.trim().replace(/^(\w+=\S*\s+)+/, "");
      return command === bare || test.test(command);
    });
  }
  if (claudeFileTools.has(toolName) && typeof input.file_path === "string") return glob(pattern, "[^/]*").test(pattern.includes("/") ? relative(cwd, input.file_path) : basename(input.file_path));
  return true;
}

export const toClaudeTool = (toolName: string): string => claudeTools[toolName] ?? toolName;

// Hooks written for Claude Code read file_path, old_string, and new_string. Pi's own fields stay in place.
export function toClaudeInput(toolName: string, input: Record<string, unknown>, cwd: string): Record<string, unknown> {
  if (!fileTools.has(toolName) || typeof input.path !== "string") return input;
  const claudeInput: Record<string, unknown> = { ...input, file_path: resolve(cwd, input.path.replace(/^~(?=\/|$)/, homedir())) };
  const first = Array.isArray(input.edits) ? (input.edits[0] as { oldText?: unknown; newText?: unknown } | undefined) : undefined;
  if (toolName === "edit" && first) Object.assign(claudeInput, { old_string: first.oldText, new_string: first.newText });
  return claudeInput;
}

export function fromClaudeInput(toolName: string, updated: Record<string, unknown>): Record<string, unknown> {
  if (!fileTools.has(toolName)) return updated;
  const { file_path, old_string, new_string, ...input } = updated;
  if (file_path !== undefined) input.path = file_path;
  if (toolName === "edit" && old_string !== undefined && Array.isArray(input.edits)) input.edits = [{ oldText: old_string, newText: new_string }, ...input.edits.slice(1)];
  return input;
}

const cap = (text: string): string =>
  text.length > maxContextLength ? `${text.slice(0, maxContextLength)}\n[Hook output truncated at ${maxContextLength} characters]` : text;

export function interpret(event: HookEvent, { stdout, stderr, code }: Output): Outcome {
  const outcome: Outcome = { context: [], notices: [] };
  if (code === null) return outcome;

  let output: HookOutput = {};
  if (stdout.startsWith("{")) {
    try {
      output = JSON.parse(stdout);
    } catch {
      outcome.notices.push(`${event} hook printed invalid JSON`);
    }
  }
  if (!(stdout.startsWith("{") && stdout.endsWith("}")) && code === 0 && stdout && plainTextEvents.has(event)) outcome.context.push(cap(stdout));
  if (code !== 0 && code !== 2) outcome.notices.push(`${event} hook failed with status ${code}: ${stderr.split("\n")[0]}`);

  const specific = output.hookSpecificOutput ?? {};
  const legacy = output.decision === undefined ? undefined : legacyDecisions[output.decision];
  const decision = event === "PreToolUse" ? (specific.permissionDecision ?? legacy) : output.decision === "block" ? "deny" : undefined;
  const reason = specific.permissionDecisionReason ?? output.reason;
  if (decision === "deny") outcome.block = reason || stderr || "Blocked by hook";
  else if (code === 2) outcome.block = stderr || "Blocked by hook";
  else if (decision === "ask") outcome.ask = reason || "A hook asks you to confirm this tool call";

  if (typeof specific.additionalContext === "string" && specific.additionalContext) outcome.context.push(cap(specific.additionalContext));
  if (specific.updatedInput && typeof specific.updatedInput === "object") outcome.updatedInput = specific.updatedInput;
  if (output.continue === false) outcome.stop = output.stopReason || "Stopped by hook";
  if (typeof output.systemMessage === "string" && output.systemMessage) outcome.notices.push(output.systemMessage);
  return outcome;
}

// A code of null means the hook timed out, was aborted, or could not start. It then makes no decision.
export function run({ command = "", args }: Handler, cwd: string, input: string, timeoutSeconds: number, signal?: AbortSignal): Promise<Output> {
  return new Promise((done) => {
    const expand = (text: string): string => text.replaceAll("${CLAUDE_PROJECT_DIR}", cwd);
    const options = { cwd, signal, timeout: Math.min(Math.max(Math.round(timeoutSeconds * 1000), 1), maxTimeoutMs), env: { ...process.env, CLAUDE_PROJECT_DIR: cwd } };
    const child = args ? spawn(expand(command), args.map(expand), options) : spawn(command, { ...options, shell: true });
    child.on("error", () => done({ stdout: "", stderr: "", code: null }));
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => done({ stdout: stdout.trim(), stderr: stderr.trim(), code }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
