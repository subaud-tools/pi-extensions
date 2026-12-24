import { test } from "node:test";
import assert from "node:assert/strict";

import { validName, creelCommand, tokenToText, vaultTokenToText, BILLET_ASKS_SOCKET, shellWord } from "./capture.ts";

test("validName accepts env identifiers and rejects the rest", () => {
  for (const s of ["A", "OPENAI_API_KEY", "_x", "a1_b2"]) {
    assert.equal(validName(s), true, s);
  }
  for (const s of ["", "1ABC", "A-B", "A B", "A.B", "$X"]) {
    assert.equal(validName(s), false, s);
  }
});

test("creelCommand single-quotes its arguments", () => {
  assert.equal(
    creelCommand("/work/p", "OPENAI_API_KEY", ".env", "/tmp/creel-status-abc"),
    "cd -- '/work/p' && exec creel 'OPENAI_API_KEY' --dest '.env' --status-file '/tmp/creel-status-abc'",
  );
});

test("creelCommand neutralizes a quote in the destination", () => {
  const cmd = creelCommand("/w'd/x#(id)", "K", "a'b/.env", "/tmp/s");
  assert.equal(cmd, "cd -- '/w'\\''d/x#(id)' && exec creel 'K' --dest 'a'\\''b/.env' --status-file '/tmp/s'");
});

test("a backslash goes outside the quotes, which fish needs too", () => {
  assert.equal(shellWord(String.raw`a\';id`), String.raw`'a'\\''\'';id'`);
});

test("tokenToText maps every outcome and never echoes a value", () => {
  assert.match(tokenToText("added", "OPENAI_API_KEY", ".env"), /Added OPENAI_API_KEY to \.env/);
  assert.match(tokenToText("updated", "OPENAI_API_KEY", ".env"), /Updated OPENAI_API_KEY in \.env/);
  assert.match(tokenToText("cancelled", "K", ".env"), /cancelled/i);
  assert.match(tokenToText("error:dest-outside-cwd", "K", ".env", "/p"), /Could not store K: dest must be inside the working directory \(\/p\)/);
  assert.match(tokenToText(undefined, "K", ".env"), /never opened; .*Ask the user to run `cd \S+ && creel K --dest \.env`/);
  assert.match(tokenToText("", "K", ".env"), /never opened; .*Ask the user to run `cd \S+ && creel K --dest \.env`/);
  assert.match(tokenToText("weird", "K", ".env"), /unexpected status \(weird\)/);
});

test("a successful capture tells the model how to consume the secret", () => {
  for (const token of ["added", "updated"]) {
    const text = tokenToText(token, "TYPESAFE_API_KEY", ".env");
    // Points at the containment path (creel exec) with the real var name...
    assert.match(text, /creel exec TYPESAFE_API_KEY -- /);
    // ...promises nothing that loads the .env into pi...
    assert.doesNotMatch(text, /process\.env|relaunch/);
    // ...and steers the model away from reading the .env itself.
    assert.match(text, /do not read|don't read/i);
  }
});

test("the billet test is the asks socket, as creel has it", () => {
  assert.equal(BILLET_ASKS_SOCKET, "/run/billet-asks.sock");
});

test("vaultTokenToText names the vault, never a file, and never repeats an unknown token", () => {
  assert.match(vaultTokenToText("added", "K"), /^Added K to your billet vault\./);
  assert.match(vaultTokenToText("updated", "K"), /^Updated K in your billet vault\./);
  assert.equal(vaultTokenToText("cancelled", "K"), "Capture cancelled; nothing was saved for K.");
  assert.equal(vaultTokenToText("no-answer", "K"), "Nobody answered within two minutes; nothing was saved for K.");
  assert.equal(vaultTokenToText("error:it broke", "K"), "Could not ask for K on your billet pages (it broke); nothing was saved.");
  assert.doesNotMatch(vaultTokenToText("sk-secret", "K"), /sk-secret/);
  for (const t of ["added", "updated", "cancelled", "no-answer", "error:x"]) {
    assert.doesNotMatch(vaultTokenToText(t, "K"), /\.env/);
  }
});

test("tokenToText knows no-answer", () => {
  assert.match(tokenToText("no-answer", "K", ".env"), /Nobody answered within two minutes; nothing was recorded for K/);
});

test("creel exec is given --dest when the file is not .env", () => {
  assert.match(tokenToText("added", "K", ".env"), /`creel exec K -- <command>`/);
  assert.match(tokenToText("added", "K", "config/.env"), /`creel exec K --dest config\/\.env -- <command>`/);
  assert.match(tokenToText("updated", "K", "my dir/.env"), /`creel exec K --dest 'my dir\/\.env' -- <command>`/);
});
