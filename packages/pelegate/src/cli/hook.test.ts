import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { shortRoot } from "../../test/support/short-root.ts";
import { openClaudeQueues } from "../adapters/claude-queue.ts";
import { openOwnerWakeQueue } from "../adapters/claude-owner-notifier.ts";
import {
  collectText,
  hookSettings,
  isRewakeInvocation,
  isStopInvocation,
  keepPeerLabels,
  parseHookInput,
  promptExit,
  rewakeExit,
  WAKE_NOTICE,
  wakeNotice,
  shellQuote,
  stopExit,
  type PeerHc,
} from "./hook.ts";

test("parseHookInput reads session_id and source and ignores everything else", () => {
  assert.deepEqual(
    parseHookInput(
      '{"session_id":"abc","source":"clear","cwd":"/x","hook_event_name":"SessionStart"}',
    ),
    { sessionId: "abc", source: "clear" },
  );
  assert.deepEqual(parseHookInput('{"session_id":"abc","hook_event_name":"Stop"}'), {
    sessionId: "abc",
  });
});

test("parseHookInput returns nothing for empty, malformed or mistyped input", () => {
  for (const raw of ["", "not json", "null", "[]", '"s"', '{"session_id":7}', '{"session_id":""}'])
    assert.deepEqual(parseHookInput(raw), {}, JSON.stringify(raw));
});

test("shellQuote survives a shell round trip, including spaces and single quotes", () => {
  for (const word of ["/a b/c", "it's", '$HOME `x` "y"', "plain"]) {
    const run = spawnSync("sh", ["-c", `printf %s ${shellQuote(word)}`], { encoding: "utf8" });
    assert.equal(run.stdout, word);
  }
});

test("hookSettings arms rewake and the turn hooks with absolute, quoted paths", () => {
  const settings = hookSettings({
    nodePath: "/opt/my node/bin/node",
    mainPath: "/w/src/cli/main.ts",
  }) as {
    hooks: Record<string, { hooks: Record<string, unknown>[] }[]>;
  };
  const base = "'/opt/my node/bin/node' '/w/src/cli/main.ts' hook";
  const rewake = {
    type: "command",
    command: `PELEGATE_TURN_HOOKS=1 ${base} rewake`,
    asyncRewake: true,
    timeout: 3600,
  };
  // A delegated child has its own turn hooks, so these two step aside there.
  const turn = (name: string) => ({
    type: "command",
    command: `[ -n "\${PELEGATE_CHILD:-}" ] || ${base} ${name}`,
    timeout: 30,
  });
  assert.deepEqual(settings.hooks, {
    SessionStart: [{ hooks: [rewake] }],
    UserPromptSubmit: [{ hooks: [turn("prompt")] }],
    Stop: [{ hooks: [turn("stop"), rewake] }],
  });
});

test("the printed turn hooks run nothing in a delegated child, and run in any other session", () => {
  const settings = hookSettings({ nodePath: "/bin/echo", mainPath: "/m" }) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
  };
  const command = settings.hooks.UserPromptSubmit![0]!.hooks[0]!.command;
  const run = (env: Record<string, string>) =>
    spawnSync("sh", ["-c", command], { encoding: "utf8", env });
  const child = run({ PELEGATE_CHILD: "1" });
  assert.deepEqual([child.status, child.stdout], [0, ""]);
  assert.equal(run({}).stdout, "/m hook prompt\n");
});

test("`hook settings` prints settings whose command runs this checkout's main.ts", () => {
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const run = spawnSync(process.execPath, [main, "hook", "settings"], {
    encoding: "utf8",
    env: {},
  });
  assert.equal(run.status, 0, run.stderr);
  const command = JSON.parse(run.stdout).hooks.SessionStart[0].hooks[0].command as string;
  assert.equal(
    command,
    `PELEGATE_TURN_HOOKS=1 ${shellQuote(process.execPath)} ${shellQuote(main)} hook rewake`,
  );
});

test("`hook mcp-config` prints an mcpServers entry that runs this checkout's main.ts mcp", () => {
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const run = spawnSync(process.execPath, [main, "hook", "mcp-config"], {
    encoding: "utf8",
    env: {},
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    mcpServers: { pelegate: { command: process.execPath, args: [main, "mcp"] } },
  });
});

test("keepPeerLabels drops label removals but forwards real label sets and reads", async () => {
  const calls: string[] = [];
  const terminal = { address: "t1" };
  const hc = {
    get: async () => (calls.push("get"), terminal),
    list: async () => (calls.push("list"), { terminals: [] }),
    label: async (_t: string, labels: Record<string, string>) => (
      calls.push(`label ${JSON.stringify(labels)}`),
      terminal
    ),
  } as unknown as PeerHc;
  const kept = keepPeerLabels(hc);
  await kept.label("t1", { "pelegate.peer": "", "pelegate.peer.name": "" });
  assert.deepEqual(calls, ["get"], "a removal never reaches hc.label");
  await kept.label("t1", { "pelegate.peer": "abc" });
  assert.equal(calls.at(-1), 'label {"pelegate.peer":"abc"}');
  await kept.list({} as never);
  assert.equal(calls.at(-1), "list");
});

test("isRewakeInvocation matches `hook rewake` even with bad flags, and nothing else", () => {
  assert.equal(isRewakeInvocation(["hook", "rewake"]), true);
  assert.equal(isRewakeInvocation(["hook", "rewake", "--timeout-ms", "x"]), true);
  assert.equal(isRewakeInvocation(["hook", "settings"]), false);
  assert.equal(isRewakeInvocation(["watch"]), false);
  assert.equal(isRewakeInvocation([]), false);
});

test("rewakeExit says a text is written only once stderr has drained", async () => {
  const order: string[] = [];
  let drained = () => {};
  const code = rewakeExit(
    async ({ deliver }) => {
      deliver("text", true, () => order.push("written"));
      return 2;
    },
    () => order.push("print"),
    () => new Promise<void>((resolve) => (drained = resolve)),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["print"]);
  drained();
  assert.equal(await code, 2);
  assert.deepEqual(order, ["print", "written"]);
});

test("rewakeExit passes exit 2 (a delivery) and 0 through", async () => {
  assert.equal(
    await rewakeExit(
      async () => 2,
      () => assert.fail("no output"),
    ),
    2,
  );
  assert.equal(
    await rewakeExit(
      async () => 0,
      () => assert.fail("no output"),
    ),
    0,
  );
});

test("rewakeExit maps usage (64), service (2 is reserved) and other codes to 0", async () => {
  for (const code of [64, 1, 3])
    assert.equal(
      await rewakeExit(
        async () => code,
        () => {},
      ),
      0,
    );
});

test("rewakeExit turns a thrown error into one line with cause and action and exit 0", async () => {
  const lines: string[] = [];
  const code = await rewakeExit(
    async () => {
      throw new Error("lock owner cannot be verified.\nremove it");
    },
    (t) => lines.push(t),
  );
  assert.equal(code, 0);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.includes("\n"), false);
  assert.match(lines[0]!, /^pelegate hook: lock owner cannot be verified\. remove it Action: /);
});

test("rewakeExit still prints a message taken before the error: its record is already marked done", async () => {
  const lines: string[] = [];
  const code = await rewakeExit(
    async ({ deliver }) => {
      deliver("the result");
      throw new Error("bad. Action: do x");
    },
    (t) => lines.push(t),
  );
  assert.equal(code, 0);
  assert.deepEqual(lines, ["the result", "pelegate hook: bad. Action: do x"]);
});

test("rewakeExit keeps an error's own action and handles a non-Error throw", async () => {
  const lines: string[] = [];
  await rewakeExit(
    async () => Promise.reject(new Error("bad. Action: do x")),
    (t) => lines.push(t),
  );
  await rewakeExit(
    async () => Promise.reject("plain"),
    (t) => lines.push(t),
  );
  assert.equal(lines[0], "pelegate hook: bad. Action: do x");
  assert.match(lines[1]!, /^pelegate hook: plain Action: /);
});

test("collectText keeps a multibyte character split across chunks whole", async () => {
  const bytes = Buffer.from("a\u20acb\u{1F600}", "utf8");
  async function* split() {
    for (let i = 0; i < bytes.length; i++) yield bytes.subarray(i, i + 1);
  }
  assert.equal(await collectText(split()), "a\u20acb\u{1F600}");
  // Negative control: the old per-chunk String(chunk) corrupts the same input.
  const naive = Array.from({ length: bytes.length }, (_, i) =>
    String(bytes.subarray(i, i + 1)),
  ).join("");
  assert.notEqual(naive, "a\u20acb\u{1F600}");
});

test("collectText accepts string chunks", async () => {
  async function* strings() {
    yield "ab";
    yield "cd";
  }
  assert.equal(await collectText(strings()), "abcd");
});

test("parseHookInput reads the Stop payload fields", () => {
  assert.deepEqual(
    parseHookInput(
      '{"session_id":"s","transcript_path":"/t.jsonl","last_assistant_message":"done","stop_hook_active":true,"hook_event_name":"Stop"}',
    ),
    {
      sessionId: "s",
      transcriptPath: "/t.jsonl",
      lastAssistantMessage: "done",
      stopHookActive: true,
    },
  );
  // Negative control: wrongly typed fields are dropped, not coerced.
  assert.deepEqual(
    parseHookInput('{"last_assistant_message":7,"stop_hook_active":"yes","transcript_path":""}'),
    {},
  );
});

test("stopExit always exits 0 and turns a failure into one line with cause and action", async () => {
  const lines: string[] = [];
  assert.equal(
    await stopExit(
      async () => 0,
      (t) => lines.push(t),
    ),
    0,
  );
  assert.equal(lines.length, 0);
  assert.equal(
    await stopExit(
      async (): Promise<number> => {
        throw new Error("disk full\nsecond line");
      },
      (t) => void lines.push(t),
    ),
    0,
  );
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^pelegate hook stop: disk full second line Action: /);
  assert.ok(isStopInvocation(["hook", "stop"]) && !isStopInvocation(["hook", "rewake"]));
});

test("`hook stop` outside a delegated child is a silent no-op that exits 0", () => {
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const run = spawnSync(process.execPath, [main, "hook", "stop"], {
    encoding: "utf8",
    env: {},
    input: '{"session_id":"s","last_assistant_message":"x"}',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, "");
});

test("`hook stop` in a child with a broken contract exits 0 with one line naming cause and action", (t) => {
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const dir = shortRoot(t);
  const run = spawnSync(process.execPath, [main, "hook", "stop"], {
    encoding: "utf8",
    env: { PELEGATE_CHILD: "1", PI_CODING_AGENT_DIR: dir, HOME: dir },
    input: '{"session_id":"s","last_assistant_message":"x"}',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /pelegate hook stop: .*PELEGATE_MAILBOX is not set.*Action:/);
  assert.equal(run.stderr.trim().split("\n").length, 1);
});

const ENVELOPE = '<pelegate from="child:x" kind="result">\ndone\n</pelegate>';

test("rewakeExit leads a delivery with the notice and keeps the envelope after it unchanged", async () => {
  const lines: string[] = [];
  const code = await rewakeExit(
    async (io) => {
      io.deliver(ENVELOPE);
      return 2;
    },
    (t) => lines.push(t),
  );
  assert.equal(code, 2);
  assert.deepEqual(lines, [WAKE_NOTICE, ENVELOPE]);
  assert.match(WAKE_NOTICE, /^pelegate: delivered message follows; this is not an error\.$/);
  // It leads child-side injections too, so it must not claim a hook failed.
  assert.doesNotMatch(WAKE_NOTICE, /hook failed/);
});

test("rewakeExit passes warnings through as they happen and holds only the delivery", async () => {
  const lines: string[] = [];
  let seenBeforeExit: string[] = [];
  const code = await rewakeExit(
    async (io) => {
      io.err("warn: settings x ignored");
      io.deliver(ENVELOPE);
      io.err("[alert] late");
      seenBeforeExit = [...lines];
      return 2;
    },
    (t) => lines.push(t),
  );
  assert.equal(code, 2);
  assert.deepEqual(seenBeforeExit, ["warn: settings x ignored", "[alert] late"]);
  // The notice still directly precedes the envelope.
  assert.deepEqual(lines, ["warn: settings x ignored", "[alert] late", WAKE_NOTICE, ENVELOPE]);
});

test("rewakeExit: a run that never returns (killed) has already shown its warnings", async () => {
  const lines: string[] = [];
  void rewakeExit(
    async (io) => {
      io.err("warn: hc unreachable");
      return new Promise<number>(() => undefined);
    },
    (t) => lines.push(t),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(lines, ["warn: hc unreachable"]);
});

test("rewakeExit adds no notice to a text that carries its own", async () => {
  const lines: string[] = [];
  const own = `${wakeNotice("abc123")}\n${ENVELOPE}`;
  await rewakeExit(
    async (io) => {
      io.deliver(own, true);
      return 2;
    },
    (line) => lines.push(line),
  );
  assert.deepEqual(lines, [own]);
});

test("promptExit always exits 0: exit 2 would block the prompt", async () => {
  const lines: string[] = [];
  const code = await promptExit(
    async () => {
      throw new Error("disk full");
    },
    (line) => lines.push(line),
  );
  assert.equal(code, 0);
  assert.match(lines.join(), /hook prompt: disk full Action: /);
  assert.equal(
    await promptExit(
      async () => 2,
      () => assert.fail(),
    ),
    0,
  );
});

test("`hook prompt` outside a delegated child exits 0 without resolving a session", (t) => {
  const dir = shortRoot(t);
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const run = spawnSync(process.execPath, [main, "hook", "prompt"], {
    encoding: "utf8",
    input: "{}",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      PI_CODING_AGENT_DIR: join(dir, "agent"),
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout + run.stderr, "", "no session id is asked for");
});

test("rewakeExit adds no notice when nothing was delivered", async () => {
  const lines: string[] = [];
  const code = await rewakeExit(
    async (io) => {
      io.err("pelegate hook: cannot read the wake queue. Action: check it.");
      return 0;
    },
    (t) => lines.push(t),
  );
  assert.equal(code, 0);
  assert.deepEqual(lines, ["pelegate hook: cannot read the wake queue. Action: check it."]);
});

test("rewakeExit prints held text as it is, without a notice, when the run did not deliver", async () => {
  const lines: string[] = [];
  const code = await rewakeExit(
    async (io) => {
      io.deliver(ENVELOPE);
      return 0;
    },
    (t) => lines.push(t),
  );
  assert.equal(code, 0);
  assert.deepEqual(lines, [ENVELOPE]);
});

test("`hook rewake` spawned in a child leads a delivery with one notice naming its id, then the envelope", async (t) => {
  const dir = shortRoot(t);
  const dataRoot = join(dir, "data");
  const mailbox = join(dataRoot, "mailboxes", "child-1");
  mkdirSync(mailbox, { recursive: true });
  writeFileSync(join(mailbox, "claude-tools-listed"), ""); // releases the first-wake wait
  const queues = openClaudeQueues(join(dataRoot, "mailboxes"), mailbox);
  queues.injections.append({ text: ENVELOPE, mode: "prompt", at: 1 });
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const run = spawnSync(process.execPath, [main, "hook", "rewake", "--timeout-ms", "20000"], {
    encoding: "utf8",
    input: JSON.stringify({ session_id: "s1", hook_event_name: "Stop" }),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      PI_CODING_AGENT_DIR: join(dir, "agent"),
      PELEGATE_DATA_DIR: dataRoot,
      PELEGATE_CLI_SESSION_ID: "child-session-1",
      PELEGATE_CHILD: "1",
      PELEGATE_MAILBOX: mailbox,
      PELEGATE_RUN_ID: "11111111-1111-4111-8111-111111111111",
      PELEGATE_OWNER_SESSION_ID: "owner-1",
      PELEGATE_SCOPE: "scope-1",
      PELEGATE_LABEL: "x",
      PELEGATE_DEPTH: "1",
      PELEGATE_DEFINITION: "worker",
      PELEGATE_ALLOWED_DEFINITIONS: "",
    },
  });
  assert.equal(run.status, 2, run.stderr);
  const [notice, ...rest] = run.stderr.split("\n");
  assert.match(
    notice!,
    /^pelegate: delivered message [0-9a-f]{12} follows; this is not an error\.$/,
  );
  assert.equal(rest.join("\n"), `${ENVELOPE}\n`, "no second notice line");
});

test("`hook rewake` spawned as an owner leads a queued wake with WAKE_NOTICE, then the envelope", (t) => {
  const dir = shortRoot(t);
  const dataRoot = join(dir, "data");
  mkdirSync(dataRoot, { recursive: true });
  openOwnerWakeQueue(dataRoot, "session:owner-s1").append({
    text: ENVELOPE,
    wake: true,
    kind: "result",
    at: 1,
  });
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const run = spawnSync(process.execPath, [main, "hook", "rewake", "--timeout-ms", "20000"], {
    encoding: "utf8",
    input: JSON.stringify({ session_id: "owner-s1", hook_event_name: "Stop" }),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      PI_CODING_AGENT_DIR: join(dir, "agent"),
      PELEGATE_DATA_DIR: dataRoot,
      PELEGATE_CLI_SESSION_ID: "owner-s1",
    },
  });
  assert.equal(run.status, 2, run.stderr);
  // An owner's notice names its delivery id, as a child's does (#452).
  const [notice = ""] = run.stderr.split("\n");
  assert.equal(notice.replace(/ [0-9a-f]+ follows/, " follows"), WAKE_NOTICE);
  assert.notEqual(notice, WAKE_NOTICE);
  assert.ok(run.stderr.includes(ENVELOPE), run.stderr);
});

// What a watch does not read it has to `stat` (`watchGate`); without a backstop it does neither.
test("`hook rewake` spawned as an owner watches its wake queue's directory for changes", (t) => {
  const dir = shortRoot(t);
  const dataRoot = join(dir, "data");
  mkdirSync(dataRoot, { recursive: true });
  const wake = openOwnerWakeQueue(dataRoot, "session:owner-s1");
  wake.append({ text: "quiet", wake: false, kind: "result", at: 1 });
  const seen = join(dir, "stats");
  const preload = join(dir, "stats.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const stat = fs.statSync;
fs.statSync = (path, ...rest) => {
  if (String(path) === ${JSON.stringify(realpathSync(wake.directory))})
    fs.appendFileSync(${JSON.stringify(seen)}, ".");
  return stat(path, ...rest);
};
syncBuiltinESMExports();`,
  );
  const main = fileURLToPath(new URL("./main.ts", import.meta.url));
  const run = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(preload).href, main, "hook", "rewake", "--timeout-ms", "3000"],
    {
      encoding: "utf8",
      input: JSON.stringify({ session_id: "owner-s1", hook_event_name: "Stop" }),
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        PI_CODING_AGENT_DIR: join(dir, "agent"),
        PELEGATE_DATA_DIR: dataRoot,
        PELEGATE_CLI_SESSION_ID: "owner-s1",
      },
    },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.ok(existsSync(seen), "the wake queue's directory was never looked at");
});
