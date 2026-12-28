// Which processes of a Claude Code session record a trace (docs/design-trace.md, section 5, #482): the
// session commands and both MCP servers, called in this process as cli/main.ts calls them.

import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { openChildWake } from "../src/adapters/claude-owner-notifier.ts";
// pelegate-real-time: the recorder's stamps need a real clock; no assertion reads a time or waits for one.
import { createNodeClock } from "../src/adapters/node-clock.ts";
import type { RuntimeCommand } from "../src/cli/args.ts";
import { runSession } from "../src/cli/session-main.ts";
import { traceDirectories } from "../src/store/trace-files.ts";
import { harness } from "./support/claude-child-delegation.ts";
import { child } from "./support/cli-process.ts";
import { CapturingTrace } from "./support/service-harness.ts";
import { bootstrap, RUN_ID } from "./support/store-fixtures.ts";
import { dataRoot, HANG_GUARD, recorded, userSettings } from "./support/trace-process.ts";

/** Refused, since there is no hc; the attempt is an operation all the same. */
const DELEGATE = { definition: "scout", task: "look" };

/** One session of the MCP server that calls the tools in turn and then ends with its input. */
const mcpInput = (tools: string[]) =>
  [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    ...tools.map((name, i) => ({
      jsonrpc: "2.0",
      id: i + 2,
      method: "tools/call",
      params: { name, arguments: name === "delegate_agent" ? DELEGATE : {} },
    })),
  ]
    .map((frame) => `${JSON.stringify(frame)}\n`)
    .join("");

/** Runs one command over the data root `dir`, with no hc, and returns its error output. */
async function session(
  t: TestContext,
  dir: string,
  command: RuntimeCommand,
  o: { tools?: string[]; child?: Record<string, string> } = {},
): Promise<string> {
  const stdin = Readable.from([mcpInput(o.tools ?? [])]);
  const mocked = t.mock.getter(process, "stdin", () => stdin as never);
  t.mock.method(console, "log", () => {});
  // The server's answers; the runner's own output goes the same way and has to pass.
  const write = process.stdout.write.bind(process.stdout);
  const answers = t.mock.method(
    process.stdout,
    "write",
    ((chunk: string | Uint8Array) =>
      String(chunk).startsWith('{"jsonrpc"') || write(chunk)) as typeof process.stdout.write,
  );
  const err: string[] = [];
  const say = (text: string) => void err.push(text);
  try {
    await runSession({
      command,
      output: "json",
      env: {
        PATH: process.env.PATH,
        PELEGATE_TEST: "1",
        HC_SOCKET: join(dir, "hc.sock"),
        XDG_STATE_HOME: join(dir, "state"),
        ...o.child,
      },
      childMode: o.child !== undefined,
      session: { sessionId: "session-1", host: "cli" },
      clock: createNodeClock(),
      cwd: dir,
      agentDir: join(dir, ".pi", "agent"),
      dataRoot: dir,
      version: "0.0.0-test",
      mainPath: "/opt/pelegate/src/cli/main.ts",
      claimRewakeGuard: () => undefined,
      err: say,
      deliver: say,
    });
  } finally {
    mocked.mock.restore();
    answers.mock.restore();
  }
  return err.join("\n");
}

const traced = (dir: string) => existsSync(traceDirectories(dir).root);

test(
  "off, neither the MCP server nor a peer command leaves a trace directory",
  HANG_GUARD,
  async (t) => {
    const dir = dataRoot(t, false);
    await session(t, dir, { name: "mcp" }, { tools: ["list_peers"] });
    await session(t, dir, { name: "peers" });
    assert.equal(traced(dir), false);
  },
);

test(
  "on, the owner's MCP server records its services and its hc calls to their end",
  HANG_GUARD,
  async (t) => {
    const dir = dataRoot(t, true);
    await session(t, dir, { name: "mcp" }, { tools: ["list_peers", "delegate_agent"] });
    const [owner, ...more] = recorded(dir);
    assert.deepEqual(more, []);
    assert.deepEqual([owner!.head.role, owner!.head.run], ["owner", undefined]);
    const ops = owner!.operations.map((o) => o.op);
    for (const op of ["peers.list", "hc.hello", "delegation.delegate"] as const)
      assert.ok(ops.includes(op), `${op} in ${ops.join()}`);
    assert.ok(owner!.operations.every((o) => o.kind === "span"));
  },
);

test("on, a peer command records as a command; whoami and a hook do not", HANG_GUARD, async (t) => {
  const dir = dataRoot(t, true);
  await session(t, dir, { name: "whoami" });
  await session(t, dir, { name: "hook", action: "rewake", timeoutMs: 1 });
  assert.equal(traced(dir), false);
  await session(t, dir, { name: "peers" });
  assert.deepEqual(
    recorded(dir).map(({ head }) => head.role),
    ["command"],
  );
});

test(
  "a recorder that cannot write warns in the server's log and not in a command's output",
  HANG_GUARD,
  async (t) => {
    const dir = dataRoot(t, true);
    writeFileSync(traceDirectories(dir).root, "in the way");
    assert.match(await session(t, dir, { name: "mcp" }), /warn: .*trace/i);
    assert.equal(await session(t, dir, { name: "peers" }), "");
  },
);

test(
  "a Claude child records when its owner does, whatever its own settings say",
  HANG_GUARD,
  async (t) => {
    /** The child's own settings say `own`; `owner` is what the owner's record says, if there is one. */
    const run = async (own: boolean, owner?: boolean) => {
      const c = child(t);
      userSettings(c.dir, own);
      if (owner !== undefined)
        writeFileSync(
          join(c.mailbox, "bootstrap.json"),
          JSON.stringify({
            ...bootstrap(),
            ownerSessionId: "owner",
            scopeId: "owner",
            settings: { trace: { enabled: owner } },
          }),
        );
      await session(t, c.dir, { name: "mcp" }, { tools: ["list_agents"], child: c.env });
      return traced(c.dir) ? recorded(c.dir) : undefined;
    };
    const [file] = (await run(false, true)) ?? [];
    assert.deepEqual([file?.head.role, file?.head.run, file?.head.depth], ["child", RUN_ID, 1]);
    const ops = file!.operations.map((o) => o.op);
    assert.ok(ops.includes("child-runtime.start"), ops.join());
    assert.equal(await run(true, false), undefined, "the owner does not record");
    // The other records that mean off are in src/store/trace-root.test.ts.
    assert.equal(await run(true), undefined, "no record");
  },
);

test(
  "a Claude child that delegates reports its own side and its owner side to the same sink",
  HANG_GUARD,
  async (t) => {
    const trace = new CapturingTrace();
    const h = await harness(t, openChildWake, { trace });
    await h.begin();
    await h.delegate("kid-a");
    assert.equal(trace.of("child-runtime.start").length, 1);
    assert.equal(trace.of("delegation.delegate").length, 1);
  },
);
