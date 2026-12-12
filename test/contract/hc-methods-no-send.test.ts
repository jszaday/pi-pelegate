// Contract guard: pelegate never calls hc's `terminal.send`. The mailbox is the only message path
// to a child (FM-10), so a message sent through hc would bypass the durable, acknowledged record.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HC_METHODS } from "../../src/backend/hc-methods.ts";

test("HC_METHODS does not include terminal.send (FM-10: the mailbox is the only message path)", () => {
  const methods: readonly string[] = [...HC_METHODS];
  assert.ok(
    !methods.includes("terminal.send"),
    "HC_METHODS lists terminal.send. The mailbox is the only message path to a child (FM-10), so hc's terminal.send must never be used. Remove terminal.send from the client's method table in src/backend/hc-methods.ts and send the message through the mailbox instead.",
  );
});

/** Every non-test TypeScript file under src/. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

/** Names of hc terminal input methods; the last hop into a host uses the host's own input API instead. */
const FORBIDDEN_HC_INPUT = /terminal\.(send|keys)\b/;

/** Returns the source files whose text names a forbidden hc input method. */
export function filesTypingIntoTerminals(root: string): string[] {
  return sourceFiles(root).filter((file) => FORBIDDEN_HC_INPUT.test(readFileSync(file, "utf8")));
}

test("no source file names hc terminal.send or terminal.keys (FM-10: never type into a terminal)", () => {
  const offenders = filesTypingIntoTerminals(fileURLToPath(new URL("../../src", import.meta.url)));
  assert.deepEqual(
    offenders,
    [],
    `These files name hc's terminal.send or terminal.keys: ${offenders.join(", ")}. Typing into a terminal is forbidden (FM-10). Deliver through the mailbox, and let the host hand the message to its session through its own input API.`,
  );
});

test("the terminal-input scan detects a violation (negative control)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-no-send-"));
  try {
    writeFileSync(join(dir, "bad.ts"), 'client.call("terminal.send", {});\n');
    writeFileSync(join(dir, "ok.ts"), 'client.call("terminal.get", {});\n');
    assert.deepEqual(filesTypingIntoTerminals(dir), [join(dir, "bad.ts")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
