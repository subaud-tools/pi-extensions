// Loaded before every test file (package.json's test script). A test that
// injects no fake would otherwise run the real muster and tmux, and write its
// made-up session onto the session that runs the tests.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOME = mkdtempSync(join(tmpdir(), "pi-tmux-bridge-test-"));
process.env.PATH = "";
delete process.env.TMUX;
delete process.env.TMUX_PANE;
