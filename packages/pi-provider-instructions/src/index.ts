import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// SECTION is the prompt section's tag: pi wraps it as <provider-instructions>.
export const SECTION = "provider-instructions";

// The package's own directory, which holds one <provider>.md per provider.
const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

type Deps = { dir?: string };

// instructionsFor is <provider>.md's text from dir, or undefined when the
// provider has none (or the name could leave dir).
function instructionsFor(dir: string, provider: unknown): string | undefined {
  if (typeof provider !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(provider)) return undefined;
  const file = join(dir, `${provider}.md`);
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return text === "" ? undefined : text;
}

// createProviderInstructions adds the active provider's instructions as one
// prompt section before each run, and touches nothing under a provider with
// no file: the prompt another provider's model sees is exactly as before.
export function createProviderInstructions(pi: any, deps: Deps = {}): void {
  const dir = deps.dir ?? PACKAGE_DIR;
  pi.on("before_agent_start", (event: any, ctx: any) => {
    try {
      const text = instructionsFor(dir, ctx?.model?.provider);
      const sections = event?.systemPromptOptions?.sections;
      if (text === undefined || !sections) return;
      sections[SECTION] = text;
    } catch {
      // Best-effort: a missing or unreadable file must never break a run.
    }
  });
}

export default function (pi: any) {
  createProviderInstructions(pi);
}
