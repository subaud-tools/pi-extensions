// Stands in for `<tool> channel --shared`: prints the socket path a test's
// fake shared channel listens on, then exits 0, as the real command does once
// the shared channel answers. Refuses to run without `--shared`, so a test
// sees the flag was added.
//   FAKE_SOCKET=path     → the path to print
//   FAKE_SHARED_RUNS=f   → append one line per run, so a test can count runs
import { appendFileSync } from "node:fs";

if (!process.argv.includes("--shared")) {
  process.stderr.write("fake-shared-command: run without --shared\n");
  process.exit(2);
}
if (process.env.FAKE_SHARED_RUNS) appendFileSync(process.env.FAKE_SHARED_RUNS, `${process.env.AGENT_SESSION_ID ?? ""}\n`);
process.stdout.write(`${process.env.FAKE_SOCKET ?? ""}\n`);
