// A Claude Code owner over a scripted hc, with the real hook processes (#452): the world of
// claude-owner-delivery*.test.ts.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  openOwnerWakeQueue,
  OwnerSession,
  ownerWakeKey,
} from "../../src/adapters/claude-owner-notifier.ts";
// pelegate-real-time: stamps the files that real hook processes read on their own clock.
import { createNodeClock } from "../../src/adapters/node-clock.ts";
import { KINDS } from "../../src/kinds/registry.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { HELLO_RESULT, WireServer } from "./rpc-server.ts";
import { shortRoot } from "./short-root.ts";
import { settingsWith } from "./store-fixtures.ts";

const MAIN = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
const SESSION = "claude-owner";
const TERMINAL = "t1";
const RECORD = "33333333-3333-4333-8333-333333333333";
/** Longer than a text stays in flight before the next watch queues it again. */
const LATER_MS = 60_000;

/** Preloaded into a hook: SIGKILL at its first write of the delivered text, or where it drains. */
const dieAt = (when: string) => `
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
  if (${when}) process.kill(process.pid, "SIGKILL");
  return write(chunk, ...rest);
};
`;
const DIE = {
  write: dieAt("/pelegate: delivered message( [0-9a-f]+)? follows/.test(String(chunk))"),
  // `flushStreams` waits for an empty write.
  drain: dieAt('chunk === ""'),
};

export async function ownerWorld(t: TestContext) {
  const dir = shortRoot(t);
  const data = join(dir, "data");
  const hc = await WireServer.start();
  t.after(() => hc.stop());
  const terminal = {
    address: TERMINAL,
    labels: {},
    argv: [],
    cwd: dir,
    state: "live",
    created_ms: 1,
    status: null,
    turn: 0,
  };
  hc.on("server.status", () => ({
    core: HELLO_RESULT.core,
    version: HELLO_RESULT.version,
    pid: 1,
    uptime_ms: 1,
    holders: [],
    live: 1,
    finished: 0,
  }));
  hc.on("terminal.list", () => ({ terminals: [terminal], hidden_finished: 0, machines: [] }));
  hc.on("terminal.get", () => terminal);
  hc.on("terminal.label", () => terminal);
  const store = new FileMailboxStore({
    mailboxRoot: join(data, "mailboxes"),
    peersRoot: join(data, "peers"),
    locksDir: join(data, "locks"),
    kinds: KINDS,
    settings: () => settingsWith(),
    clock: createNodeClock(),
  });
  const inbox = store.peerInbox(SESSION);
  const wake = openOwnerWakeQueue(
    data,
    ownerWakeKey({ sessionId: SESSION, terminalId: TERMINAL, hcEndpoint: hc.socketPath }),
  );

  /** One run of the real `pelegate hook <name>`, as Claude Code runs it. */
  async function hook(
    name: string,
    input: object = {},
    die?: "write" | "drain",
    extra: Record<string, string> = {},
  ) {
    const args: string[] = [];
    if (die) {
      const preload = join(dir, "die.mjs");
      writeFileSync(preload, DIE[die]);
      args.push("--import", pathToFileURL(preload).href);
    }
    args.push(MAIN, "hook", name);
    if (name === "rewake") args.push("--timeout-ms", "300");
    const child = spawn(process.execPath, args, {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: tmpdir(),
        PI_CODING_AGENT_DIR: join(dir, "agent"),
        PELEGATE_DATA_DIR: data,
        PELEGATE_TEST: "1",
        HC_SOCKET: hc.socketPath,
        HC_TERMINAL_SOCKET: hc.socketPath,
        HC_TERMINAL_ID: TERMINAL,
        ...extra,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.end(JSON.stringify({ session_id: SESSION, ...input }));
    const [code, signal] = await new Promise<[number | null, string | null]>((resolve) =>
      child.on("close", (c, s) => resolve([c, s])),
    );
    return { code, signal, stdout, stderr };
  }

  return {
    hook,
    wake,
    notice: (text: string) => wake.append({ text, wake: true, kind: "result", at: 0 }),
    message: (text: string) =>
      store.append(inbox, "peerMessage", {
        version: 1,
        id: RECORD,
        runId: "sender",
        ownerSessionId: "sender",
        scopeId: "sender",
        label: "sender",
        createdAt: Date.now(),
        kind: "peerMessage",
        fromSessionId: "sender",
        fromName: "sender",
        fromCwd: dir,
        toSessionId: SESSION,
        text,
      }),
    processed: () => store.isProcessed(inbox, "peer", RECORD),
    /** Both turn hooks have run since the session started: what a registered pair leaves. */
    hooksSeen() {
      const session = new OwnerSession(data, SESSION);
      session.begin(wake.directory, "startup", Date.now() - 3);
      session.noteTurn("started", Date.now() - 2);
      session.noteTurn("ended", Date.now() - 1);
    },
    /** Ages every entry in flight and turn mark, so that the next watch may queue one again. */
    age() {
      for (const top of ["owner-wake", "owner-sessions"]) {
        if (!existsSync(join(data, top))) continue;
        for (const file of readdirSync(join(data, top), { recursive: true }) as string[]) {
          const path = join(data, top, file);
          const since = /\.flight-[0-9a-f]+-([0-9]+)$/.exec(file)?.[1];
          if (since !== undefined)
            renameSync(path, path.slice(0, -since.length) + String(Number(since) - LATER_MS));
          else if (/\/turn-(started|ended)$/.test(file))
            writeFileSync(path, String(Number(readFileSync(path, "utf8")) - LATER_MS));
        }
      }
    },
  };
}

/** The killed-before-writing cases of one source, without and with the turn hooks. */
export function killedBeforeWrite(source: "notice" | "message"): void {
  for (const registered of [false, true]) {
    const how = registered ? "with the turn hooks" : "without the turn hooks";
    test(`a hook killed before it writes a queued ${source} leaves it for the next hook, ${how}`, async (t) => {
      const x = await ownerWorld(t);
      if (registered) x.hooksSeen();
      await x[source]("use tabs");
      const killed = await x.hook("rewake", {}, "write");
      assert.equal(killed.signal, "SIGKILL", `setup: killed at the write: ${killed.stderr}`);
      assert.doesNotMatch(killed.stderr, /use tabs/, "setup: nothing was written");
      assert.equal(x.processed(), false, "a text that did not arrive is not marked processed");
      x.age();
      const next = await x.hook("rewake");
      assert.equal(next.code, 2, next.stderr);
      assert.match(next.stderr, /use tabs/);
    });
  }
}
