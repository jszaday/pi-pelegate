import { existsSync, readFileSync } from "node:fs";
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
import { FirstNoticeNotifier } from "./notifier.ts";
import {
  EXIT_OK,
  EXIT_REWAKE,
  EXIT_SERVICE,
  EXIT_TIMEOUT,
  HandoffNotifier,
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
import {
  holdsWholeText,
  keepWholeText,
  openOwnerWakeQueue,
  OwnerSession,
} from "../adapters/claude-owner-notifier.ts";
import { FileEvidenceStore } from "../store/evidence.ts";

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
async function world(t: T, o: { hook?: boolean } = {}) {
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
    notifier: RecordingNotifier | FirstNoticeNotifier | HandoffNotifier,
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
  const handoff = new HandoffNotifier(() => {});
  const cli = await peer(CLI_ID, "claude-t9", o.hook ? handoff : notifier);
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
  const session = new OwnerSession(w.dir, CLI_ID);
  const evidence = new FileEvidenceStore({
    root: join(w.dir, "evidence"),
    settings: () => settings,
    clock: w.clock,
    ids: w.ids,
  });
  const inbox = store.peerInbox(CLI_ID);
  /** `hook rewake`'s owner side; each hook process builds its own notifier. */
  const owner = (held: HandoffNotifier = handoff): NonNullable<RunDeps["owner"]> => ({
    session,
    wake: openOwnerWakeQueue(w.dir, "owner-1"),
    keep: keepWholeText(evidence, openOwnerWakeQueue(w.dir, "owner-1").directory, {
      now: () => w.clock.now(),
      retentionMs: settings.mailbox.retentionMs,
    }),
    notifier: held,
    markPeer: (id) => store.markProcessed(inbox, "peer", id),
    inTerminal: true,
    backstopMs: settings.mailbox.watchFallbackPollMaxMs,
  });
  if (o.hook) deps.owner = owner();
  const tick = () => new Promise<void>((r) => setImmediate(r));
  return { w, pi, cli, deps, out, err, settings, tick, peer, store, session, owner };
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
  const x = await world(t, { hook: true });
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
  const x = await world(t, { hook: true });
  const done = runCommand(rewakeCmd(5_000), "json", x.deps);
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await done, EXIT_OK);
  assert.deepEqual([x.out, x.err], [[], []]);
  assert.equal(x.w.hc.peek(x.cli.terminal)!.labels["pelegate.peer"], undefined);
});

test("hook rewake exits 0 with a one-line cause and action when peers are unavailable", async (t) => {
  const x = await world(t, { hook: true });
  let stopped = 0;
  const failing = {
    list: async () => unavailable,
    message: async () => unavailable,
    start: async () => {},
    stop: async () => void stopped++,
  } satisfies PeerService;
  // With the wake queue to itself the watch would go on waiting for a notice.
  const code = await runCommand(rewakeCmd(), "json", {
    ...x.deps,
    peers: failing,
    claimWakeGuard: () => undefined,
  });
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
  const x = await world(t, { hook: true });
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
    const x = await world(t, { hook: true });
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
  const x = await world(t, { hook: true });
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
  const x = await world(t, { hook: true });
  const first = runCommand(rewakeCmd(), "json", x.deps);
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "first" });
  await x.pi.svc.message({ peer: CLI_ID, message: "second" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await first, EXIT_REWAKE);
  assert.match(x.err[0]!, /first/);
  assert.doesNotMatch(x.err.join(""), /second/);
  // Every `pelegate hook rewake` process builds its own service and notifier.
  const notifier = new HandoffNotifier(() => {});
  const cli = await x.peer(CLI_ID, "claude-t9", notifier);
  const err: string[] = [];
  const next = runCommand(rewakeCmd(), "json", {
    ...x.deps,
    peers: cli.svc,
    owner: x.owner(notifier),
    err: (s) => err.push(s),
  });
  await x.tick();
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await next, EXIT_REWAKE);
  assert.match(err[0]!, /second/);
});

test("hook mode leaves the peer labels on exit so a send in the re-arm gap resolves; plain watch unlabels", async (t) => {
  for (const hookMode of [true, false]) {
    const x = await world(t, { hook: true });
    const notifier = new FirstNoticeNotifier(() => {});
    const handoff = new HandoffNotifier(() => {});
    const cli = await x.peer(
      CLI_ID,
      "claude-t9",
      hookMode ? handoff : notifier,
      hookMode ? keepPeerLabels(x.w.hc) : x.w.hc,
    );
    const deps: RunDeps = { ...x.deps, peers: cli.svc, notifier, owner: x.owner(handoff) };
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

test("a failed print keeps the message for the next arm, and it is marked processed only once it is out", async (t) => {
  const x = await world(t, { hook: true });
  const inbox = x.w.store.peerInbox(CLI_ID);
  const processed = () =>
    x.w.store
      .list(inbox, ["peerMessage"])
      .filter((r) => x.w.store.isProcessed(inbox, "peer", r.record.id)).length;
  const failed = runCommand(rewakeCmd(), "json", {
    ...x.deps,
    err: () => {
      throw new Error("EPIPE: stderr closed");
    },
  });
  failed.catch(() => {});
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "the build is green" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  await assert.rejects(failed, /EPIPE/);
  assert.equal(processed(), 0);
  // The next two arms: the first prints it, the second finds it through and saves the mark.
  const arm = async () => {
    const notifier = new HandoffNotifier(() => {});
    const cli = await x.peer(CLI_ID, "claude-t9", notifier);
    const err: string[] = [];
    const done = runCommand(rewakeCmd(5_000), "json", {
      ...x.deps,
      peers: cli.svc,
      owner: x.owner(notifier),
      err: (s) => {
        assert.equal(processed(), 0, "nothing is marked processed while the print is pending");
        err.push(s);
      },
    });
    await x.tick();
    x.w.clock.advance(5_000);
    return { code: await done, err };
  };
  const printed = await arm();
  assert.equal(printed.code, EXIT_REWAKE);
  assert.match(printed.err[0]!, /the build is green/);
  assert.equal((await arm()).code, EXIT_OK, "not repeated");
  assert.equal(processed(), 1);
});

test("hook rewake prints one peer message at a time, and nothing about the one that waits", async (t) => {
  const x = await world(t, { hook: true });
  const done = runCommand(rewakeCmd(), "json", x.deps);
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "first of two" });
  await x.pi.svc.message({ peer: CLI_ID, message: "second of two" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await done, EXIT_REWAKE);
  assert.equal(x.err.length, 1, "only the envelope reaches stderr");
  assert.match(x.err[0]!, /first of two/);
  assert.doesNotMatch(x.err[0]!, /second of two/);
  const inbox = x.w.store.peerInbox(CLI_ID);
  const pending = x.w.store
    .list(inbox, ["peerMessage"])
    .filter((r) => !x.w.store.isProcessed(inbox, "peer", r.record.id))
    .map((r) => (r.record as { text: string }).text);
  assert.ok(pending.includes("second of two"), "it stays for the next arm");
});

test("hook rewake with a guard that cannot verify its lock throws, and rewakeExit turns that into exit 0 with cause and action", async (t) => {
  const x = await world(t, { hook: true });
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
  const x = await world(t, { hook: true });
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

/** The delivered texts without their notice line, which every delivery leads with. */
const texts = (err: string[]) =>
  err.map((s) => {
    const [notice = "", ...rest] = s.split("\n");
    assert.match(notice, /^pelegate: delivered message [0-9a-f]+ follows; this is not an error\.$/);
    return rest.join("\n");
  });

test("owner hook rewake delivers a queued notice: in flight while printed, gone after, exit 2", async (t) => {
  const x = await world(t, { hook: true });
  const { wake } = x.deps.owner!;
  wake.append(wakeRecord("agent kid finished: the answer"));
  const atPrint: boolean[] = [];
  const code = await runCommand(rewakeCmd(), "json", {
    ...x.deps,
    err: (text) => {
      atPrint.push(wake.has(() => true));
      x.err.push(text);
    },
  });
  assert.equal(code, EXIT_REWAKE);
  assert.deepEqual(texts(x.err), ["agent kid finished: the answer"]);
  assert.deepEqual(atPrint, [true], "the entry was still there when the text went out");
  assert.equal(
    wake.has(() => true),
    false,
  );
  assert.equal(x.out.length, 0);
});

test("owner hook rewake writes the delivered text to `deliver` when one is given, and nothing else there", async (t) => {
  const x = await world(t, { hook: true });
  const { wake } = x.deps.owner!;
  wake.append(wakeRecord("agent kid finished: the answer"));
  const delivered: string[] = [];
  const written: (() => void)[] = [];
  const code = await runCommand(rewakeCmd(), "json", {
    ...x.deps,
    deliver: (text, noticed, done) => {
      assert.equal(noticed, true);
      delivered.push(text);
      written.push(done);
    },
  });
  assert.equal(code, EXIT_REWAKE);
  assert.deepEqual(texts(delivered), ["agent kid finished: the answer"]);
  assert.deepEqual(x.err, [], "the delivery does not go through the pass-through sink");
  assert.ok(
    wake.has(() => true),
    "kept until the writer says it is out",
  );
  written[0]!();
  assert.equal(
    wake.has(() => true),
    false,
  );
});

test("owner hook rewake wakes on a notice queued while it waits, and prints all queued text in order", async (t) => {
  const x = await world(t, { hook: true });
  const { wake } = x.deps.owner!;
  const done = runCommand(rewakeCmd(), "json", x.deps);
  await x.tick();
  wake.append(wakeRecord("first"));
  wake.append(wakeRecord("second"));
  x.w.clock.advance(250);
  assert.equal(await done, EXIT_REWAKE);
  assert.deepEqual(texts(x.err), ["first\n\nsecond"]);
  assert.deepEqual(wake.list(), []);
});

test("owner hook rewake still delivers a peer message and leaves the wake queue alone", async (t) => {
  const x = await world(t, { hook: true });
  const { wake } = x.deps.owner!;
  const done = runCommand(rewakeCmd(), "json", x.deps);
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "ping from a peer" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await done, EXIT_REWAKE);
  assert.match(x.err.join("\n"), /ping from a peer/);
  // A notice queued after the peer message won stays for the next arm.
  wake.append(wakeRecord("later"));
  assert.equal(wake.list().length, 1);
});

test("owner hook rewake leaves the wake queue to the hook holding its guard, and releases the guard after", async (t) => {
  const x = await world(t, { hook: true });
  const { wake } = x.deps.owner!;
  wake.append(wakeRecord("for the live session"));
  let held = true;
  let released = 0;
  const claimWakeGuard = () => (held ? undefined : () => void released++);
  // Another hook (the old session's, after /clear) reads the queue: this one must not consume it.
  const blocked = runCommand(rewakeCmd(5_000), "json", { ...x.deps, claimWakeGuard });
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await blocked, EXIT_OK);
  assert.deepEqual(x.err, []);
  assert.equal(wake.list().length, 1, "left for the reader that holds the guard");
  held = false;
  const code = await runCommand(rewakeCmd(), "json", { ...x.deps, claimWakeGuard });
  assert.equal(code, EXIT_REWAKE);
  assert.deepEqual(texts(x.err), ["for the live session"]);
  assert.equal(released, 1);
});

test("owner hook rewake exits 0 silently on timeout with the queue empty", async (t) => {
  const x = await world(t, { hook: true });
  const done = runCommand(rewakeCmd(5_000), "json", x.deps);
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await done, EXIT_OK);
  assert.deepEqual([x.out, x.err], [[], []]);
});

test("owner hook rewake: a notice with wake false alone does not wake; it rides with the next waking one", async (t) => {
  const x = await world(t, { hook: true });
  const { wake } = x.deps.owner!;
  wake.append(wakeRecord("fyi only", false));
  const quiet = runCommand(rewakeCmd(5_000), "json", x.deps);
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await quiet, EXIT_OK);
  assert.deepEqual(x.err, []);
  assert.equal(wake.list().length, 1, "kept for the next waking notice");
  wake.append(wakeRecord("result ready"));
  assert.equal(await runCommand(rewakeCmd(), "json", x.deps), EXIT_REWAKE);
  assert.deepEqual(texts(x.err), ["fyi only\n\nresult ready"]);
  assert.deepEqual(wake.list(), []);
});

test("negative control: without the owner side `hook rewake` delivers nothing", async (t) => {
  const x = await world(t);
  const wake = x.owner().wake;
  wake.append(wakeRecord("never read"));
  assert.equal(await runCommand(rewakeCmd(5_000), "json", x.deps), EXIT_OK);
  assert.equal(wake.list().length, 1);
});

test("owner hook rewake still delivers the wake queue when peers are unavailable, and says why only when nothing arrives", async (t) => {
  const x = await world(t, { hook: true });
  const failing = {
    list: async () => unavailable,
    message: async () => unavailable,
    start: async () => {},
    stop: async () => {},
  } satisfies PeerService;
  x.deps.owner!.wake.append(wakeRecord("still reaches you"));
  const woke = await runCommand(rewakeCmd(), "json", { ...x.deps, peers: failing });
  assert.equal(woke, EXIT_REWAKE);
  assert.deepEqual(texts(x.err), ["still reaches you"]);
  x.err.length = 0;
  const done = runCommand(rewakeCmd(5_000), "json", { ...x.deps, peers: failing });
  await x.tick();
  x.w.clock.advance(5_000);
  assert.equal(await done, EXIT_OK);
  assert.match(x.err[0]!, /^pelegate hook: no hc here Action: start it inside hc/);
});

test("owner hook rewake: a wake queue that cannot be read throws, and rewakeExit maps it to exit 0 with cause and action", async (t) => {
  const x = await world(t, { hook: true });
  const err: string[] = [];
  x.deps.owner!.wake.list = () => {
    throw new Error("EACCES: permission denied");
  };
  const code = await rewakeExit(
    () => runCommand(rewakeCmd(), "json", { ...x.deps, err: (s) => err.push(s) }),
    (s) => err.push(s),
  );
  assert.equal(code, EXIT_OK);
  assert.match(err.join("\n"), /EACCES.*Action: /);
});

test("outside hc a watch delivers and marks no session, so the turn hooks write nothing", async (t) => {
  const x = await world(t, { hook: true });
  const { wake } = x.deps.owner!;
  wake.append(wakeRecord("a result"));
  const owner = { ...x.deps.owner!, inTerminal: false };
  assert.equal(await runCommand(rewakeCmd(), "json", { ...x.deps, owner }), EXIT_REWAKE);
  x.session.noteTurn("started", 1);
  x.session.noteTurn("ended", 2);
  assert.equal(x.session.confirms(), false);
  assert.equal(existsSync(x.session.directory), false);
  // Nor does a long delivery with more behind it.
  wake.append(wakeRecord("a".repeat(50_000)));
  wake.append(wakeRecord("behind"));
  assert.equal(await runCommand(rewakeCmd(), "json", { ...x.deps, owner }), EXIT_REWAKE);
  assert.equal(existsSync(x.session.directory), false);
});

/** The processed peer messages of the CLI session. */
const marks = (x: Awaited<ReturnType<typeof world>>) => {
  const inbox = x.w.store.peerInbox(CLI_ID);
  return x.w.store
    .list(inbox, ["peerMessage"])
    .filter((r) => x.w.store.isProcessed(inbox, "peer", r.record.id)).length;
};

test("a watch saves the processed mark at its start, and while it waits", async (t) => {
  const x = await world(t, { hook: true });
  x.session.begin(x.deps.owner!.wake.directory, "startup", 0);
  x.session.noteTurn("started", 1);
  x.session.noteTurn("ended", 2);
  const watch = async () => {
    const notifier = new HandoffNotifier(() => {});
    const cli = await x.peer(CLI_ID, "claude-t9", notifier, keepPeerLabels(x.w.hc));
    const done = runCommand(rewakeCmd(5_000), "json", {
      ...x.deps,
      peers: cli.svc,
      owner: x.owner(notifier),
    });
    await x.tick();
    // Boxed, so that awaiting the arm does not await the watch.
    return { done };
  };
  const finish = async ({ done }: { done: Promise<number> }) => {
    await x.w.clock.advanceAsync(5_000);
    return done;
  };
  // Printed, and kept in flight: the session confirms.
  const first = await watch();
  await x.tick();
  await x.pi.svc.message({ peer: CLI_ID, message: "one" });
  x.w.clock.advance(x.settings.mailbox.watchFallbackPollMs);
  assert.equal(await first.done, EXIT_REWAKE);
  assert.equal(marks(x), 0);
  // Confirmed while the next watch waits: it saves the mark without ending.
  const waiting = await watch();
  await x.tick();
  x.session.confirm(() => true, undefined);
  x.w.clock.advance(1_000);
  await x.tick();
  await x.tick();
  assert.equal(marks(x), 1, "saved during the watch");
  assert.equal(await finish(waiting), EXIT_OK);
  // Confirmed with no watch running: the next one saves it at its start.
  assert.equal((await x.pi.svc.message({ peer: CLI_ID, message: "two" })).ok, true, "setup");
  assert.equal(await finish(await watch()), EXIT_REWAKE);
  x.session.confirm(() => true, undefined);
  assert.equal(marks(x), 1, "setup");
  assert.equal(await finish(await watch()), EXIT_OK);
  assert.equal(marks(x), 2);
  assert.deepEqual(x.session.delivered(), [], "and its record is gone");
});

test("owner hook rewake bounds one delivery, and the rest follows without a waking notice", async (t) => {
  const x = await world(t, { hook: true });
  const { wake } = x.deps.owner!;
  const first = "a".repeat(30_000);
  const second = "b".repeat(30_000);
  wake.append(wakeRecord(first));
  wake.append(wakeRecord(second, false));
  assert.equal(await runCommand(rewakeCmd(), "json", x.deps), EXIT_REWAKE);
  assert.deepEqual(texts(x.err), [first]);
  x.err.length = 0;
  assert.equal(await runCommand(rewakeCmd(), "json", x.deps), EXIT_REWAKE);
  assert.deepEqual(texts(x.err), [second], "left behind, so it was due");
  // Once the next arm has found both queues empty, a notice that does not wake waits again.
  x.err.length = 0;
  const quiet = runCommand(rewakeCmd(5_000), "json", x.deps);
  await x.tick();
  wake.append(wakeRecord("fyi", false));
  x.w.clock.advance(5_000);
  assert.equal(await quiet, EXIT_OK);
  assert.deepEqual(x.err, []);
});

test("owner hook rewake cuts a single text over the limit and says how to read the whole text", async (t) => {
  const x = await world(t, { hook: true });
  const { wake } = x.deps.owner!;
  const exact = "c".repeat(40_000);
  wake.append(wakeRecord(exact));
  assert.equal(await runCommand(rewakeCmd(), "json", x.deps), EXIT_REWAKE);
  assert.deepEqual(texts(x.err), [exact], "a text at the limit is not cut");
  x.err.length = 0;
  const long = `<pelegate from="agent:kid" kind="result">\n${"d".repeat(60_000)}\nTHE END\n</pelegate>`;
  wake.append(wakeRecord(long));
  assert.equal(await runCommand(rewakeCmd(), "json", x.deps), EXIT_REWAKE);
  const [text = ""] = texts(x.err);
  assert.ok(text.length <= 40_000, String(text.length));
  assert.ok(text.startsWith(long.slice(0, 30_000)));
  assert.doesNotMatch(text, /THE END/);
  assert.match(text, /\n<\/pelegate>\n\n\[pelegate: this text is \d+ characters, over the 40000/);
  const [, id = ""] = /read_evidence, ref "([0-9a-f-]{36})"/.exec(text)!;
  assert.ok(!text.includes(x.w.dir), "no path, which Claude Code would ask to read");
  assert.equal(readFileSync(join(x.w.dir, "evidence", id, "content"), "utf8"), long);
  assert.equal(holdsWholeText(x.deps.owner!.wake.directory, id), true);
  assert.deepEqual(wake.list(), []);
});
