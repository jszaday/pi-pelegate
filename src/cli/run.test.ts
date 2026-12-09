import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { KINDS } from "../kinds/registry.ts";
import type { Outcome, PeerService } from "../ports/services.ts";
import { PeerServiceImpl } from "../services/peers.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { FilePeerInboxCollector } from "../store/peer-gc.ts";
import {
  ownerIdentity,
  RecordingNotifier,
  serviceWorld,
} from "../../test/support/service-harness.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import { FirstNoticeNotifier } from "./notifier.ts";
import { EXIT_OK, EXIT_SERVICE, EXIT_TIMEOUT, runCommand, type RunDeps } from "./run.ts";
import type { WhoamiInfo } from "./format.ts";

type T = { after(fn: () => unknown): void };

const CLI_ID = "cli-session-1";
const PI_ID = "pi-session-1";
const unavailable: Outcome<never> = {
  ok: false,
  error: {
    code: "peers_unavailable",
    message: "no hc here",
    action: "start it inside hc",
  },
};

/** A real runtime on the fake hc: a pi-like peer (recording notifier) and the CLI side. */
async function world(t: T) {
  const settings = settingsWith();
  const w = serviceWorld({ settings, startTime: Date.now() });
  const store = new FileMailboxStore({
    mailboxRoot: join(w.dir, "mailboxes"),
    peersRoot: join(w.dir, "peers"),
    locksDir: join(w.dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock: w.clock,
    logger: w.logger,
  });
  const collector = new FilePeerInboxCollector({
    peersRoot: join(w.dir, "peers"),
    dataRoot: w.dir,
    store,
    settings: () => settings,
  });
  const started: PeerServiceImpl[] = [];
  t.after(async () => {
    for (const s of started) await s.stop();
    w.cleanup();
  });
  async function peer(id: string, name: string, notifier: RecordingNotifier | FirstNoticeNotifier) {
    const term = await w.hc.run({
      argv: ["pi"],
      cwd: `/work/${name}`,
      env: {},
      labels: {},
      outlive_parent: false,
      no_notify: true,
    });
    const svc = new PeerServiceImpl({
      ...w.deps,
      identity: ownerIdentity({
        sessionId: id,
        scopeId: id,
        cwd: `/work/${name}`,
        agentDir: w.dir,
        terminalId: term.address,
      }),
      hc: w.hc,
      store,
      notifier,
      collector,
      sessionName: () => name,
    });
    started.push(svc);
    return { svc, terminal: term.address };
  }
  const pi = await peer(PI_ID, "pelegate", new RecordingNotifier());
  await pi.svc.start();
  const notifier = new FirstNoticeNotifier(() => {});
  const cli = await peer(CLI_ID, "claude-t9", notifier);
  const out: string[] = [];
  const err: string[] = [];
  const who: WhoamiInfo = {
    peerId: CLI_ID,
    name: "claude-t9",
    terminalId: cli.terminal,
    cwd: "/work/claude-t9",
    agentDir: w.dir,
    socketPath: "/run/hc.sock",
  };
  const deps: RunDeps = {
    peers: cli.svc,
    notifier,
    clock: w.clock,
    who,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    serveMcp: async () => {
      out.push("mcp served");
    },
  };
  const tick = () => new Promise<void>((r) => setImmediate(r));
  return { w, pi, cli, deps, out, err, settings, tick };
}

test("whoami prints the identity without touching the service", async (t) => {
  const x = await world(t);
  const code = await runCommand({ name: "whoami" }, "json", x.deps);
  assert.equal(code, EXIT_OK);
  assert.equal(JSON.parse(x.out[0]!).peerId, CLI_ID);
  await runCommand({ name: "whoami" }, "text", x.deps);
  assert.match(x.out[1]!, /Peer id: cli-session-1\nName: claude-t9/);
});

test("peers lists the live pi peer, as JSON and as text", async (t) => {
  const x = await world(t);
  assert.equal(await runCommand({ name: "peers" }, "json", x.deps), EXIT_OK);
  const parsed = JSON.parse(x.out[0]!);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.peers[0].sessionId, PI_ID);
  assert.equal(parsed.value.peers[0].name, "pelegate");
  await runCommand({ name: "peers" }, "text", x.deps);
  assert.match(x.out[1]!, /Peer sessions \(1\):\n- "pelegate": session pi-session-1/);
});

test("peers with nobody else says so in text mode", async (t) => {
  const x = await world(t);
  await x.pi.svc.stop();
  await runCommand({ name: "peers" }, "text", x.deps);
  assert.match(x.out[0]!, /No other peer sessions are running/);
});

test("message reaches the pi peer's notifier and returns a receipt", async (t) => {
  const x = await world(t);
  const code = await runCommand(
    { name: "message", peer: "pelegate", text: "ping from the cli" },
    "text",
    x.deps,
  );
  assert.equal(code, EXIT_OK);
  assert.match(x.out[0]!, /Sent to "pelegate": session pi-session-1/);
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  // The record is in the pi peer's inbox.
  const inbox = x.w.store.peerInbox(PI_ID);
  const records = x.w.store.list(inbox, ["peerMessage"]);
  assert.equal(records.length, 1);
  assert.equal((records[0]!.record as { text: string }).text, "ping from the cli");
});

test("message to an unknown peer is a service failure with cause and action", async (t) => {
  const x = await world(t);
  const code = await runCommand({ name: "message", peer: "nobody", text: "hi" }, "text", x.deps);
  assert.equal(code, EXIT_SERVICE);
  assert.equal(x.out.length, 0);
  assert.match(x.err[0]!, /Action: /);
  assert.match(x.err[0]!, /\(code: [a-z_]+\)/);
  const json: string[] = [];
  await runCommand({ name: "message", peer: "nobody", text: "hi" }, "json", {
    ...x.deps,
    out: (s) => json.push(s),
  });
  assert.equal(JSON.parse(json[0]!).ok, false);
});

test("peers and message map a failed service to exit 2", async (t) => {
  const x = await world(t);
  const failing = {
    list: async () => unavailable,
    message: async () => unavailable,
    start: async () => {},
    stop: async () => {},
  } satisfies PeerService;
  const deps = { ...x.deps, peers: failing };
  assert.equal(await runCommand({ name: "peers" }, "text", deps), EXIT_SERVICE);
  assert.equal(
    await runCommand({ name: "message", peer: "a", text: "b" }, "text", deps),
    EXIT_SERVICE,
  );
  assert.match(x.err.join("\n"), /no hc here\nAction: start it inside hc/);
});

test("watch prints the first message in its envelope, unlabels and exits 0", async (t) => {
  const x = await world(t);
  const done = runCommand({ name: "watch", timeoutMs: 60_000 }, "text", x.deps);
  await x.tick();
  assert.equal(x.w.hc.peek(x.cli.terminal)!.labels["pelegate.peer"], CLI_ID);
  const sent = await x.pi.svc.message({ peer: CLI_ID, message: "the build is green" });
  assert.ok(sent.ok);
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await done, EXIT_OK);
  assert.match(x.out[0]!, /<pelegate from="peer:pelegate" kind="peerMessage">/);
  assert.match(x.out[0]!, /the build is green/);
  assert.match(x.err[0]!, /watching as "claude-t9"/);
  assert.equal(x.w.hc.peek(x.cli.terminal)!.labels["pelegate.peer"], undefined, "unlabelled");
});

test("watch in JSON mode wraps the envelope with its metadata", async (t) => {
  const x = await world(t);
  const done = runCommand({ name: "watch", timeoutMs: 60_000 }, "json", x.deps);
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "hello" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await done, EXIT_OK);
  const parsed = JSON.parse(x.out[0]!);
  assert.equal(parsed.kind, "peerMessage");
  assert.equal(parsed.from, "pelegate");
  assert.match(parsed.content, /<pelegate from="peer:pelegate"/);
});

test("watch times out with exit 3, an action, no stdout and the label removed", async (t) => {
  const x = await world(t);
  const done = runCommand({ name: "watch", timeoutMs: 5_000 }, "text", x.deps);
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await done, EXIT_TIMEOUT);
  assert.equal(x.out.length, 0);
  assert.match(x.err.join("\n"), /no message within 5000 ms\. Action: /);
  assert.equal(x.w.hc.peek(x.cli.terminal)!.labels["pelegate.peer"], undefined);
});

test("watch refuses to wait when peers are unavailable and still stops the service", async (t) => {
  const x = await world(t);
  let stopped = 0;
  const failing = {
    list: async () => unavailable,
    message: async () => unavailable,
    start: async () => {},
    stop: async () => void stopped++,
  } satisfies PeerService;
  const code = await runCommand({ name: "watch", timeoutMs: 60_000 }, "text", {
    ...x.deps,
    peers: failing,
  });
  assert.equal(code, EXIT_SERVICE);
  assert.match(x.err[0]!, /no hc here\nAction: start it inside hc/);
  assert.equal(stopped, 1);
});

test("a second message during one watch stays unprocessed for the next watch", async (t) => {
  const x = await world(t);
  const done = runCommand({ name: "watch", timeoutMs: 60_000 }, "text", x.deps);
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "first" });
  await x.pi.svc.message({ peer: CLI_ID, message: "second" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await done, EXIT_OK);
  assert.match(x.out[0]!, /first/);
  assert.doesNotMatch(x.out.join(""), /second/);
  const inbox = x.w.store.peerInbox(CLI_ID);
  const pending = x.w.store
    .list(inbox, ["peerMessage"])
    .filter((r) => !x.w.store.isProcessed(inbox, "peer", r.record.id));
  assert.equal(pending.length, 1);
  assert.equal((pending[0]!.record as { text: string }).text, "second");
});

test("mcp delegates to the injected server and exits 0", async (t) => {
  const x = await world(t);
  assert.equal(await runCommand({ name: "mcp" }, "json", x.deps), EXIT_OK);
  assert.deepEqual(x.out, ["mcp served"]);
});
