import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { KINDS } from "../kinds/registry.ts";
import type { Logger } from "../ports/runtime.ts";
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
import { rewakeExit } from "./hook.ts";
import { FirstNoticeNotifier, withoutRefusalAlerts, withoutRefusalLogs } from "./notifier.ts";
import {
  EXIT_OK,
  EXIT_REWAKE,
  EXIT_SERVICE,
  EXIT_TIMEOUT,
  runCommand,
  type RunDeps,
} from "./run.ts";
import { keepPeerLabels, type PeerHc } from "./hook.ts";
import {
  claimProcessLock,
  ProcessLockOccupiedError,
  ProcessLockUnverifiableError,
} from "../store/lock.ts";
import type { WhoamiInfo } from "./format.ts";
import { openOwnerWakeQueue } from "../adapters/claude-owner-notifier.ts";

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
  async function peer(
    id: string,
    name: string,
    notifier: RecordingNotifier | FirstNoticeNotifier,
    hc: PeerHc = w.hc,
    logger?: Logger,
  ) {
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
      ...(logger === undefined ? {} : { logger }),
      identity: ownerIdentity({
        sessionId: id,
        scopeId: id,
        cwd: `/work/${name}`,
        agentDir: w.dir,
        terminalId: term.address,
      }),
      hc,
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
    claimRewakeGuard: () => () => {},
  };
  const tick = () => new Promise<void>((r) => setImmediate(r));
  return { w, pi, cli, deps, out, err, settings, tick, peer };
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

const rewakeCmd = (timeoutMs = 60_000) => ({ name: "hook", action: "rewake", timeoutMs }) as const;

/** The real guard: a process lock under the world's directory, as main.ts builds it. */
function lockGuard(dir: string): RunDeps["claimRewakeGuard"] {
  return () => {
    try {
      return claimProcessLock(join(dir, "locks", "hook-test"), { name: "rewake watch" });
    } catch (error) {
      if (error instanceof ProcessLockOccupiedError) return undefined;
      throw error;
    }
  };
}

test("hook rewake delivers a message as exit 2 with the envelope on stderr and nothing on stdout", async (t) => {
  const x = await world(t);
  const done = runCommand(rewakeCmd(), "json", x.deps);
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "the build is green" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await done, EXIT_REWAKE);
  assert.equal(x.out.length, 0);
  assert.equal(x.err.length, 1, "no `watching as` status line on the idle path");
  assert.match(x.err[0]!, /<pelegate from="peer:pelegate" kind="peerMessage">/);
  assert.match(x.err[0]!, /the build is green/);
  assert.equal(x.w.hc.peek(x.cli.terminal)!.labels["pelegate.peer"], undefined, "unlabelled");
});

test("hook rewake exits 0 silently on timeout, never 2 without a message", async (t) => {
  const x = await world(t);
  const done = runCommand(rewakeCmd(5_000), "json", x.deps);
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await done, EXIT_OK);
  assert.deepEqual([x.out, x.err], [[], []]);
  assert.equal(x.w.hc.peek(x.cli.terminal)!.labels["pelegate.peer"], undefined);
});

test("hook rewake exits 0 with a one-line cause and action when peers are unavailable", async (t) => {
  const x = await world(t);
  let stopped = 0;
  const failing = {
    list: async () => unavailable,
    message: async () => unavailable,
    start: async () => {},
    stop: async () => void stopped++,
  } satisfies PeerService;
  const code = await runCommand(rewakeCmd(), "json", { ...x.deps, peers: failing });
  assert.equal(code, EXIT_OK);
  assert.equal(x.err.length, 1);
  assert.match(
    x.err[0]!,
    /^pelegate hook: no hc here Action: start it inside hc \(code: peers_unavailable\)$/,
  );
  assert.equal(x.out.length, 0);
  assert.equal(stopped, 1);
});

test("hook rewake exits 0 quietly without waiting when another watch holds the guard", async (t) => {
  const x = await world(t);
  let started = 0;
  const counting = {
    list: (...a: Parameters<PeerService["list"]>) => x.deps.peers.list(...a),
    message: (...a: Parameters<PeerService["message"]>) => x.deps.peers.message(...a),
    start: async () => void started++,
    stop: async () => {},
  } satisfies PeerService;
  const code = await runCommand(rewakeCmd(), "json", {
    ...x.deps,
    peers: counting,
    claimRewakeGuard: () => undefined,
  });
  assert.equal(code, EXIT_OK);
  assert.deepEqual([x.out, x.err, started], [[], [], 0]);
});

test("two concurrent hook rewakes for one session run one watch; without the guard they run two", async (t) => {
  for (const guarded of [true, false]) {
    const x = await world(t);
    let started = 0;
    const counting: PeerService = {
      list: (...a) => x.deps.peers.list(...a),
      message: (...a) => x.deps.peers.message(...a),
      start: async () => {
        started++;
        await x.deps.peers.start();
      },
      stop: () => x.deps.peers.stop(),
    };
    const deps: RunDeps = {
      ...x.deps,
      peers: counting,
      claimRewakeGuard: guarded ? lockGuard(x.w.dir) : () => () => {},
    };
    const first = runCommand(rewakeCmd(5_000), "json", deps);
    const second = runCommand(rewakeCmd(5_000), "json", deps);
    await x.tick();
    await x.tick();
    assert.equal(started, guarded ? 1 : 2, `guarded=${guarded}`);
    x.w.clock.advance(5_000);
    assert.deepEqual(await Promise.all([first, second]), [EXIT_OK, EXIT_OK]);
  }
});

test("hook rewake releases the guard on every path, so the next re-arm can claim it", async (t) => {
  const x = await world(t);
  const deps: RunDeps = { ...x.deps, claimRewakeGuard: lockGuard(x.w.dir) };
  const done = runCommand(rewakeCmd(), "json", deps);
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "one" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await done, EXIT_REWAKE);
  const again = deps.claimRewakeGuard();
  assert.ok(again, "released after a delivery");
  again();
});

test("hook rewake delivers the second of two back-to-back messages on the next arm", async (t) => {
  const x = await world(t);
  const first = runCommand(rewakeCmd(), "json", x.deps);
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "first" });
  await x.pi.svc.message({ peer: CLI_ID, message: "second" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await first, EXIT_REWAKE);
  assert.match(x.err[0]!, /first/);
  assert.doesNotMatch(x.err.join(""), /second/);
  // Every `pelegate hook rewake` process builds its own service and notifier.
  const notifier = new FirstNoticeNotifier(() => {});
  const cli = await x.peer(CLI_ID, "claude-t9", notifier);
  const err: string[] = [];
  const next = runCommand(rewakeCmd(), "json", {
    ...x.deps,
    peers: cli.svc,
    notifier,
    err: (s) => err.push(s),
  });
  await x.tick();
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await next, EXIT_REWAKE);
  assert.match(err[0]!, /second/);
});

test("hook mode leaves the peer labels on exit so a send in the re-arm gap resolves; plain watch unlabels", async (t) => {
  for (const hookMode of [true, false]) {
    const x = await world(t);
    const notifier = new FirstNoticeNotifier(() => {});
    const cli = await x.peer(
      CLI_ID,
      "claude-t9",
      notifier,
      hookMode ? keepPeerLabels(x.w.hc) : x.w.hc,
    );
    const deps: RunDeps = { ...x.deps, peers: cli.svc, notifier };
    const done = runCommand(
      hookMode ? rewakeCmd() : { name: "watch", timeoutMs: 60_000 },
      "text",
      deps,
    );
    await x.tick();
    await x.pi.svc.message({ peer: CLI_ID, message: "wake" });
    x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
    assert.equal(await done, hookMode ? EXIT_REWAKE : EXIT_OK);
    const label = x.w.hc.peek(cli.terminal)!.labels["pelegate.peer"];
    assert.equal(label, hookMode ? CLI_ID : undefined, `hookMode=${hookMode}`);
    if (hookMode) {
      // The gap: no watch is running, yet the sender still resolves this session.
      const sent = await x.pi.svc.message({ peer: CLI_ID, message: "in the gap" });
      assert.ok(sent.ok, "send during the re-arm gap succeeds");
    }
  }
});

test("the envelope is printed before the message is marked processed, and a failed print leaves it unprocessed", async (t) => {
  const x = await world(t);
  const inbox = x.w.store.peerInbox(CLI_ID);
  const processed = () =>
    x.w.store
      .list(inbox, ["peerMessage"])
      .filter((r) => x.w.store.isProcessed(inbox, "peer", r.record.id)).length;
  const seenAtPrint: number[] = [];
  let failures = 1;
  const done = runCommand(rewakeCmd(), "json", {
    ...x.deps,
    err: (text) => {
      seenAtPrint.push(processed());
      if (failures-- > 0) throw new Error("EPIPE: stderr closed");
      x.err.push(text);
    },
  });
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "the build is green" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  x.w.clock.advance(x.settings.mailbox.deliveryRetryMs); // the service retries the failed print
  assert.equal(await done, EXIT_REWAKE);
  assert.deepEqual(seenAtPrint, [0, 0], "nothing is marked processed while the print is pending");
  assert.match(x.err[0]!, /the build is green/);
  assert.equal(processed(), 1, "marked processed only after the print succeeded");
});

test("hook rewake prints only the delivered envelope when a second message is refused", async (t) => {
  for (const quiet of [true, false]) {
    const x = await world(t);
    const err: string[] = [];
    const logs: Logger = {
      debug() {},
      info() {},
      warn: (m, f) => err.push(`warn: ${m} ${JSON.stringify(f)}`),
      error: (m) => err.push(`error: ${m}`),
    };
    const alert = (text: string, level: string) => err.push(`[${level}] ${text}`);
    const notifier = new FirstNoticeNotifier(quiet ? withoutRefusalAlerts(alert) : alert);
    const cli = await x.peer(
      CLI_ID,
      "claude-t9",
      notifier,
      x.w.hc,
      quiet ? withoutRefusalLogs(logs) : logs,
    );
    const done = runCommand(rewakeCmd(), "json", {
      ...x.deps,
      peers: cli.svc,
      notifier,
      err: (s) => err.push(s),
    });
    await x.tick();
    await x.pi.svc.message({ peer: CLI_ID, message: `first-${quiet}` });
    await x.pi.svc.message({ peer: CLI_ID, message: `second-${quiet}` });
    x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
    assert.equal(await done, EXIT_REWAKE);
    if (quiet) {
      assert.equal(err.length, 1, "only the envelope reaches stderr");
      assert.match(err[0]!, /first-true/);
    } else {
      assert.match(err.join("\n"), /already received/, "negative control: unfiltered, it leaks");
    }
    const inbox = x.w.store.peerInbox(CLI_ID);
    const pending = x.w.store
      .list(inbox, ["peerMessage"])
      .filter((r) => !x.w.store.isProcessed(inbox, "peer", r.record.id))
      .map((r) => (r.record as { text: string }).text);
    assert.ok(pending.includes(`second-${quiet}`), "the second message stays for the next arm");
    await cli.svc.stop();
  }
});

test("hook rewake with a guard that cannot verify its lock throws, and rewakeExit turns that into exit 0 with cause and action", async (t) => {
  const x = await world(t);
  const err: string[] = [];
  const code = await rewakeExit(
    () =>
      runCommand(rewakeCmd(), "json", {
        ...x.deps,
        claimRewakeGuard: () => {
          throw new ProcessLockUnverifiableError(
            "lock owner cannot be verified; remove /locks/hook-x",
          );
        },
      }),
    (s) => err.push(s),
  );
  assert.equal(code, EXIT_OK);
  assert.equal(err.length, 1);
  assert.match(err[0]!, /^pelegate hook: .*Action: /);
});

test("hook rewake exits 0 with cause and action when the session id is malformed (MailboxError)", async (t) => {
  const x = await world(t);
  const err: string[] = [];
  const bad = await x.peer("../bad/id", "claude-bad", new FirstNoticeNotifier(() => {}));
  const code = await rewakeExit(
    () => runCommand(rewakeCmd(), "json", { ...x.deps, peers: bad.svc, err: (s) => err.push(s) }),
    (s) => err.push(s),
  );
  assert.equal(code, EXIT_OK);
  assert.equal(err.length, 1);
  assert.match(err[0]!, /^pelegate hook: session id .* cannot name a peer inbox.* Action: /);
});

// ---- hook rewake in owner mode: the peer inbox and the owner wake queue --------------------------

const wakeRecord = (text: string, wake = true) => ({ text, wake, kind: "result", at: 1 });

/** The owner wake queue of the world, with the stderr length seen at each removal. */
function ownerWake(x: Awaited<ReturnType<typeof world>>) {
  const queue = openOwnerWakeQueue(x.w.dir, "owner-1");
  const removedAfter: number[] = [];
  const source: RunDeps["ownerWake"] = {
    list: () => queue.list(),
    remove: (name) => {
      removedAfter.push(x.err.length);
      queue.remove(name);
    },
  };
  return { queue, source, removedAfter };
}

test("owner hook rewake delivers a queued notice: printed first, removed after, exit 2", async (t) => {
  const x = await world(t);
  const wake = ownerWake(x);
  wake.queue.append(wakeRecord("agent kid finished: the answer"));
  const code = await runCommand(rewakeCmd(), "json", { ...x.deps, ownerWake: wake.source });
  assert.equal(code, EXIT_REWAKE);
  assert.deepEqual(x.err, ["agent kid finished: the answer"]);
  assert.deepEqual(wake.removedAfter, [1], "the text was on stderr before the entry was removed");
  assert.deepEqual(wake.queue.list(), []);
  assert.equal(x.out.length, 0);
});

test("owner hook rewake writes the delivered text to `deliver` when one is given, and nothing else there", async (t) => {
  const x = await world(t);
  const wake = ownerWake(x);
  wake.queue.append(wakeRecord("agent kid finished: the answer"));
  const delivered: string[] = [];
  const code = await runCommand(rewakeCmd(), "json", {
    ...x.deps,
    ownerWake: wake.source,
    deliver: (text) => delivered.push(text),
  });
  assert.equal(code, EXIT_REWAKE);
  assert.deepEqual(delivered, ["agent kid finished: the answer"]);
  assert.deepEqual(x.err, [], "the delivery does not go through the pass-through sink");
});

test("owner hook rewake wakes on a notice queued while it waits, and prints all queued text in order", async (t) => {
  const x = await world(t);
  const wake = ownerWake(x);
  const done = runCommand(rewakeCmd(), "json", { ...x.deps, ownerWake: wake.source });
  await x.tick();
  wake.queue.append(wakeRecord("first"));
  wake.queue.append(wakeRecord("second"));
  x.w.clock.advance(250);
  assert.equal(await done, EXIT_REWAKE);
  assert.deepEqual(x.err, ["first\n\nsecond"]);
  assert.deepEqual(wake.queue.list(), []);
});

test("owner hook rewake still delivers a peer message and leaves the wake queue alone", async (t) => {
  const x = await world(t);
  const wake = ownerWake(x);
  const done = runCommand(rewakeCmd(), "json", { ...x.deps, ownerWake: wake.source });
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "ping from a peer" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await done, EXIT_REWAKE);
  assert.match(x.err.join("\n"), /ping from a peer/);
  // A notice queued after the peer message won stays for the next arm.
  wake.queue.append(wakeRecord("later"));
  assert.equal(wake.queue.list().length, 1);
  assert.deepEqual(wake.removedAfter, []);
});

test("owner hook rewake leaves the wake queue to the hook holding its guard, and releases the guard after", async (t) => {
  const x = await world(t);
  const wake = ownerWake(x);
  wake.queue.append(wakeRecord("for the live session"));
  let held = true;
  let released = 0;
  const claimWakeGuard = () => (held ? undefined : () => void released++);
  // Another hook (the old session's, after /clear) reads the queue: this one must not consume it.
  const blocked = runCommand(rewakeCmd(5_000), "json", {
    ...x.deps,
    ownerWake: wake.source,
    claimWakeGuard,
  });
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await blocked, EXIT_OK);
  assert.deepEqual(x.err, []);
  assert.equal(wake.queue.list().length, 1, "left for the reader that holds the guard");
  held = false;
  const code = await runCommand(rewakeCmd(), "json", {
    ...x.deps,
    ownerWake: wake.source,
    claimWakeGuard,
  });
  assert.equal(code, EXIT_REWAKE);
  assert.deepEqual(x.err, ["for the live session"]);
  assert.equal(released, 1);
});

test("owner hook rewake exits 0 silently on timeout with the queue empty", async (t) => {
  const x = await world(t);
  const wake = ownerWake(x);
  const done = runCommand(rewakeCmd(5_000), "json", { ...x.deps, ownerWake: wake.source });
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await done, EXIT_OK);
  assert.deepEqual([x.out, x.err], [[], []]);
});

test("owner hook rewake: a notice with wake false alone does not wake; it rides with the next waking one", async (t) => {
  const x = await world(t);
  const wake = ownerWake(x);
  wake.queue.append(wakeRecord("fyi only", false));
  const quiet = runCommand(rewakeCmd(5_000), "json", { ...x.deps, ownerWake: wake.source });
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await quiet, EXIT_OK);
  assert.deepEqual(x.err, []);
  assert.equal(wake.queue.list().length, 1, "kept for the next waking notice");
  wake.queue.append(wakeRecord("result ready"));
  assert.equal(
    await runCommand(rewakeCmd(), "json", { ...x.deps, ownerWake: wake.source }),
    EXIT_REWAKE,
  );
  assert.deepEqual(x.err, ["fyi only\n\nresult ready"]);
  assert.deepEqual(wake.queue.list(), []);
});

test("negative control: without the owner wake source a queued notice is not delivered", async (t) => {
  const x = await world(t);
  const wake = ownerWake(x);
  wake.queue.append(wakeRecord("never read"));
  const done = runCommand(rewakeCmd(5_000), "json", x.deps);
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await done, EXIT_OK);
  assert.equal(wake.queue.list().length, 1);
});

test("owner hook rewake still delivers the wake queue when peers are unavailable, and says why only when nothing arrives", async (t) => {
  const x = await world(t);
  const wake = ownerWake(x);
  const failing = {
    list: async () => unavailable,
    message: async () => unavailable,
    start: async () => {},
    stop: async () => {},
  } satisfies PeerService;
  wake.queue.append(wakeRecord("still reaches you"));
  const woke = await runCommand(rewakeCmd(), "json", {
    ...x.deps,
    peers: failing,
    ownerWake: wake.source,
  });
  assert.equal(woke, EXIT_REWAKE);
  assert.deepEqual(x.err, ["still reaches you"]);
  x.err.length = 0;
  const done = runCommand(rewakeCmd(5_000), "json", {
    ...x.deps,
    peers: failing,
    ownerWake: wake.source,
  });
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await done, EXIT_OK);
  assert.match(x.err[0]!, /^pelegate hook: no hc here Action: start it inside hc/);
});

test("owner hook rewake: a wake queue that cannot be read throws, and rewakeExit maps it to exit 0 with cause and action", async (t) => {
  const x = await world(t);
  const err: string[] = [];
  const code = await rewakeExit(
    () =>
      runCommand(rewakeCmd(), "json", {
        ...x.deps,
        err: (s) => err.push(s),
        ownerWake: {
          list: () => {
            throw new Error("EACCES: permission denied");
          },
          remove: () => {},
        },
      }),
    (s) => err.push(s),
  );
  assert.equal(code, EXIT_OK);
  assert.match(err.join("\n"), /EACCES.*Action: /);
});
