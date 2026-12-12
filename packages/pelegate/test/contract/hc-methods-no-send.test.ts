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

// The scan below is a tripwire for literal uses only. The main guard is the `satisfies HcMethodMap`
// type check in src/backend/hc-methods.ts. Evasion by computed property names or string
// concatenation is out of scope.

/** Every non-test TypeScript or JavaScript file under dir. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|mjs|js)$/.test(entry.name) && !/\.test\.(ts|mjs|js)$/.test(entry.name))
      out.push(path);
  }
  return out;
}

/** Names of hc terminal input methods; the last hop into a host uses the host's own input API instead. */
const FORBIDDEN_HC_METHOD = /\bterminal\.(send|keys)\b/;
/** A spawn of the hc CLI with send or keys, such as `"hc", ["send"`. */
const FORBIDDEN_HC_CLI = /["'`]hc["'`]\s*,\s*\[\s*["'`](send|keys)["'`]/;

/** Drops block comments and whole-line or trailing `//` comments, so prose may mention a method. */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

/** Returns the files under the roots whose code names a forbidden hc input method or CLI call. */
export function filesTypingIntoTerminals(...roots: string[]): string[] {
  return roots.flatMap(sourceFiles).filter((file) => {
    const code = withoutComments(readFileSync(file, "utf8"));
    return FORBIDDEN_HC_METHOD.test(code) || FORBIDDEN_HC_CLI.test(code);
  });
}

test("no source or script names hc terminal.send/keys or runs `hc send`/`hc keys` (FM-10: never type into a terminal)", () => {
  const root = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
  const packages = root("../../../");
  const sourceRoots = readdirSync(packages).map((name) => join(packages, name, "src"));
  const offenders = filesTypingIntoTerminals(...sourceRoots, root("../../../../scripts"));
  assert.deepEqual(
    offenders,
    [],
    `These files use hc's terminal send or keys: ${offenders.join(", ")}. Typing into a terminal is forbidden (FM-10). Deliver through the mailbox, and let the host hand the message to its session through its own input API.`,
  );
});

test("the terminal-input scan flags each literal form and ignores comments (negative controls)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-no-send-"));
  try {
    const bad = {
      "send.ts": 'client.call("terminal.send", {});\n',
      "keys.ts": 'client.call("terminal.keys", {});\n',
      "cli-send.mjs": 'spawn("hc", ["send", id]);\n',
      "cli-keys.ts": "spawn('hc', [ 'keys', id ]);\n",
    };
    const fine = {
      "get.ts": 'client.call("terminal.get", {});\n',
      "line-comment.ts": '// never call terminal.send\nclient.call("terminal.get", {});\n',
      "block-comment.ts": "/** terminal.keys is forbidden */\nconst x = 1;\n",
      "cli-list.ts": 'spawn("hc", ["list"]);\n',
      "prefix.ts": 'const a = "myterminal.sender";\n',
    };
    for (const [name, text] of Object.entries({ ...bad, ...fine }))
      writeFileSync(join(dir, name), text);
    assert.deepEqual(
      filesTypingIntoTerminals(dir).sort(),
      Object.keys(bad)
        .map((name) => join(dir, name))
        .sort(),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
