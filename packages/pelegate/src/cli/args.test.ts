import assert from "node:assert/strict";
import test from "node:test";
import { HOOK_TIMEOUT_SECONDS } from "./hook.ts";
import {
  DEFAULT_REWAKE_TIMEOUT_MS,
  DEFAULT_WATCH_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  parseArgs,
} from "./args.ts";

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
  assert.match(bad(["watch", "--nope"]).message, /Unknown option "--nope" for `watch`/);
});

test("watch and hook rewake refuse a timeout the timer cannot honor", () => {
  assert.equal(ok(["watch", "--timeout-ms", String(MAX_TIMEOUT_MS)]).command.name, "watch");
  for (const argv of [["watch"], ["hook", "rewake"]])
    for (const raw of [String(MAX_TIMEOUT_MS + 1), "999999999999999999999999"])
      assert.match(bad([...argv, "--timeout-ms", raw]).message, /is at most 2147483647/, raw);
});

test("the version command takes no arguments or options", () => {
  for (const argv of [
    ["version", "unexpected"],
    ["version", "--text"],
    ["version", "--", "x"],
  ]) {
    const r = bad(argv);
    assert.ok(!r.help, JSON.stringify(argv));
    assert.match(r.message, /`version` takes no arguments or options/);
  }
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

test("hook rewake defaults the timeout below the hook timeout and parses --timeout-ms", () => {
  assert.deepEqual(ok(["hook", "rewake"]).command, {
    name: "hook",
    action: "rewake",
    timeoutMs: DEFAULT_REWAKE_TIMEOUT_MS,
  });
  assert.ok(DEFAULT_REWAKE_TIMEOUT_MS < HOOK_TIMEOUT_SECONDS * 1000);
  assert.deepEqual(ok(["hook", "rewake", "--timeout-ms", "900"]).command, {
    name: "hook",
    action: "rewake",
    timeoutMs: 900,
  });
});

test("hook rewake rejects --text, a bad timeout and extra arguments", () => {
  assert.match(
    bad(["hook", "rewake", "--text"]).message,
    /Unknown option "--text" for `hook rewake`\. `hook rewake` has no --text mode/,
  );
  assert.match(bad(["hook", "rewake", "--timeout-ms", "0"]).message, /positive whole number/);
  assert.match(
    bad(["hook", "rewake", "now"]).message,
    /`hook rewake` takes no arguments, got "now"/,
  );
});

test("hook settings parses bare and rejects options; hook needs a known action", () => {
  assert.deepEqual(ok(["hook", "settings"]), {
    command: { name: "hook", action: "settings" },
    output: "json",
  });
  for (const argv of [
    ["hook", "settings", "--text"],
    ["--text", "hook", "settings"],
    ["hook", "settings", "x"],
  ])
    assert.match(bad(argv).message, /`hook settings` takes no arguments or options/);
  assert.match(bad(["hook"]).message, /`hook` needs an action, got nothing\. Action:/);
  assert.match(bad(["hook", "nope"]).message, /needs an action, got "nope"/);
});

test("hook mcp-config parses bare and rejects options", () => {
  assert.deepEqual(ok(["hook", "mcp-config"]), {
    command: { name: "hook", action: "mcp-config" },
    output: "json",
  });
  for (const argv of [
    ["hook", "mcp-config", "--text"],
    ["hook", "mcp-config", "x"],
  ])
    assert.match(bad(argv).message, /`hook mcp-config` takes no arguments or options/);
});

test("hook stop parses bare and rejects options", () => {
  assert.deepEqual(ok(["hook", "stop"]), {
    command: { name: "hook", action: "stop" },
    output: "json",
  });
  for (const argv of [
    ["hook", "stop", "--text"],
    ["--text", "hook", "stop"],
    ["hook", "stop", "x"],
  ])
    assert.match(bad(argv).message, /`hook stop` takes no arguments or options/);
});

test("hook prompt parses bare and rejects options", () => {
  assert.deepEqual(ok(["hook", "prompt"]), {
    command: { name: "hook", action: "prompt" },
    output: "json",
  });
  for (const argv of [
    ["hook", "prompt", "--text"],
    ["hook", "prompt", "x"],
  ])
    assert.match(bad(argv).message, /`hook prompt` takes no arguments or options/);
});

test("-h and --help after a command show that command's page, wherever they sit before --", () => {
  for (const argv of [
    ["watch", "--help"],
    ["--help", "watch"],
    ["watch", "--timeout-ms", "5", "-h"],
  ]) {
    const r = parseArgs(argv);
    assert.ok(!r.ok && r.help, JSON.stringify(argv));
    assert.match(r.message, /^pelegate watch \[--timeout-ms N\]/);
  }
  // `message` text never starts help once `--` precedes it, so a literal -h can still be sent.
  assert.deepEqual(ok(["message", "--", "bob", "-h"]).command, {
    name: "message",
    peer: "bob",
    text: "-h",
  });
  const asked = parseArgs(["message", "--help", "bob", "hi"]);
  assert.ok(!asked.ok && asked.help);
  assert.match(asked.message, /^pelegate message /);
});

test("help <command> and <command> --help print the same page; hook alone lists its actions", () => {
  for (const words of [["whoami"], ["hook", "rewake"], ["hook"]]) {
    const viaHelp = parseArgs(["help", ...words]);
    const viaFlag = parseArgs([...words, "--help"]);
    assert.ok(!viaHelp.ok && viaHelp.help && !viaFlag.ok && viaFlag.help);
    assert.equal(viaHelp.message, viaFlag.message, words.join(" "));
  }
  const group = parseArgs(["hook", "--help"]);
  assert.ok(!group.ok);
  assert.match(group.message, /ACTIONS[\s\S]*rewake[\s\S]*stop/);
  assert.match(bad(["help", "nope"]).message, /Unknown command "nope"/);
});

test("--version, -V and the version command print the version; later positions do not", () => {
  for (const argv of [["--version"], ["-V"], ["version"]]) {
    const r = parseArgs(argv, "1.2.3");
    assert.ok(!r.ok && r.help, JSON.stringify(argv));
    assert.equal(r.message, "pelegate 1.2.3");
  }
  assert.match(bad(["watch", "-V"]).message, /Unknown option "-V" for `watch`/);
});

test("an unknown option names the command, suggests a close flag and points at the help", () => {
  const r = bad(["watch", "--tex"]);
  assert.match(r.message, /Unknown option "--tex" for `watch`\. Did you mean `--text`\?/);
  assert.match(r.message, /Action: run `pelegate watch --help`/);
  assert.doesNotMatch(bad(["watch", "--zzzzzz"]).message, /Did you mean/);
  assert.match(bad(["message", "--tex", "bob", "hi"]).message, /Did you mean `--text`/);
  assert.match(bad(["whoam"]).message, /Unknown command "whoam"\. Did you mean `whoami`\?/);
});

test("--text is accepted before the command and before the message peer, not after the peer", () => {
  assert.equal(ok(["--text", "message", "bob", "hi"]).output, "text");
  assert.equal(ok(["message", "--text", "bob", "hi"]).output, "text");
  assert.equal(ok(["message", "bob", "hi", "--text"]).output, "json");
  assert.equal(ok(["watch", "--text", "--timeout-ms", "7"]).output, "text");
});

test("no command prints the problem and the way to the list, not the whole usage", () => {
  const r = bad([]);
  assert.match(r.message, /No command given\. Action: run `pelegate --help`/);
  assert.ok(r.message.split("\n").length === 1);
});

test("trace: each action parses; export takes one file and --from a window", () => {
  for (const action of ["status", "keep", "clear"])
    assert.deepEqual(ok(["trace", action]).command, { name: "trace", action });
  const exported = { name: "trace", action: "export", file: "out.json" };
  assert.deepEqual(ok(["trace", "export", "out.json"]).command, exported);
  for (const argv of [
    ["trace", "export", "out.json", "--from", "w1"],
    ["trace", "export", "--from", "w1", "out.json", "--text"],
  ])
    assert.deepEqual(ok(argv).command, { ...exported, from: "w1" });
});

test("trace: a missing file, a second one and --from without a window are usage errors with the action", () => {
  for (const [argv, cause] of [
    [["trace", "export"], /needs one file to write, got none/],
    [["trace", "export", "a", "b"], /needs one file to write, got "a b"/],
    [["trace", "export", "a", "--from"], /`--from` needs the name of a kept window, got nothing/],
    [["trace", "export", "a", "--from", "--text"], /`--from` needs the name of a kept window/],
    [["trace", "keep", "a"], /takes no arguments/],
  ] as const) {
    const r = bad([...argv]);
    assert.match(r.message, cause);
    assert.match(r.message, /Action:/);
  }
});
