import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_WATCH_TIMEOUT_MS, parseArgs } from "./args.ts";

function ok(argv: string[]) {
  const r = parseArgs(argv);
  assert.ok(r.ok, r.ok ? "" : r.message);
  return r.args;
}
function bad(argv: string[]) {
  const r = parseArgs(argv);
  assert.ok(!r.ok, `expected a usage error for ${JSON.stringify(argv)}`);
  return r;
}

test("whoami and peers parse, JSON by default and text with --text", () => {
  assert.deepEqual(ok(["whoami"]), { command: { name: "whoami" }, output: "json" });
  assert.deepEqual(ok(["--text", "peers"]), { command: { name: "peers" }, output: "text" });
  assert.deepEqual(ok(["peers", "--text"]), { command: { name: "peers" }, output: "text" });
});

test("whoami and peers reject stray arguments with the action", () => {
  const r = bad(["peers", "extra"]);
  assert.match(r.message, /takes no arguments/);
  assert.match(r.message, /Action:/);
});

test("message joins the words after the peer", () => {
  assert.deepEqual(ok(["message", "bob", "hello", "there", "friend"]).command, {
    name: "message",
    peer: "bob",
    text: "hello there friend",
  });
});

test("message keeps flag-looking words in the text, and --text only counts right after message", () => {
  const args = ok(["message", "--text", "bob", "--timeout-ms", "--text"]);
  assert.equal(args.output, "text");
  assert.deepEqual(args.command, { name: "message", peer: "bob", text: "--timeout-ms --text" });
  assert.equal(ok(["message", "bob", "--text"]).output, "json");
  assert.deepEqual(ok(["message", "--", "--text", "hi"]).command, {
    name: "message",
    peer: "--text",
    text: "hi",
  });
});

test("message without a peer or a text is a usage error", () => {
  for (const argv of [["message"], ["message", "bob"], ["message", "bob", "  "]]) {
    const r = bad(argv);
    assert.match(r.message, /needs a peer and a text/);
    assert.match(r.message, /Action:/);
  }
});

test("watch defaults the timeout and parses --timeout-ms", () => {
  assert.deepEqual(ok(["watch"]).command, { name: "watch", timeoutMs: DEFAULT_WATCH_TIMEOUT_MS });
  assert.deepEqual(ok(["watch", "--timeout-ms", "1500", "--text"]), {
    command: { name: "watch", timeoutMs: 1500 },
    output: "text",
  });
});

test("watch rejects a missing, zero, negative, fractional or non-numeric timeout", () => {
  for (const raw of [undefined, "0", "-5", "1.5", "abc", "1e3", "07"]) {
    const argv = raw === undefined ? ["watch", "--timeout-ms"] : ["watch", "--timeout-ms", raw];
    assert.match(bad(argv).message, /positive whole number/, String(raw));
  }
  assert.match(bad(["watch", "--nope"]).message, /Unknown `watch` argument/);
});

test("no command, an unknown command and --help", () => {
  assert.match(bad([]).message, /No command given/);
  assert.match(bad(["frobnicate"]).message, /Unknown command "frobnicate"/);
  const help = bad(["--help"]);
  assert.ok(!help.ok && help.help);
});

test("mcp parses with no arguments", () => {
  assert.deepEqual(ok(["mcp"]), { command: { name: "mcp" }, output: "json" });
});

test("mcp rejects arguments and --text, since stdout is the protocol channel", () => {
  for (const argv of [
    ["mcp", "x"],
    ["mcp", "--text"],
    ["--text", "mcp"],
  ]) {
    const r = bad(argv);
    assert.match(r.message, /`mcp` takes no arguments or options/);
    assert.match(r.message, /Action:/);
  }
});
