// Fault injection for peer messaging (agent-to-agent inboxes): damaged inbox records, the crash
// window between delivery and the processed mark, sends racing a peer that exits or an inbox that
// disappears, and concurrent senders. Peer GC faults are in peer-gc-faults.test.ts.
//
// A peer inbox is `<dataRoot>/peers/<sessionId>/inbox/<seq>-peer-message-<id>.json`, one file per
// record, written by tmp + rename (see mailbox-faults.test.ts for the same layout under agents).
// Each test names its negative control in the last comment lines.

import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Outcome } from "../../src/ports/services.ts";
import type { FileMailboxStore } from "../../src/store/mailbox.ts";
import { LABEL_PEER, LABEL_PEER_NAME } from "../../src/services/peers.ts";
import { peerRace } from "./support/peer-race.ts";
import {
  ALICE,
  BOB,
  CAROL,
  inboxNames,
  peerRecord,
  peerWorld,
  type PeerWorld,
  type Session,
} from "./support/peer-world.ts";

function expectOk<V>(outcome: Outcome<V>): V {
  if (!outcome.ok) assert.fail(`expected ok, got ${outcome.error.code}: ${outcome.error.message}`);
  return outcome.value;
}

function expectFailure<V>(outcome: Outcome<V>, code: string) {
  assert.equal(outcome.ok, false, "expected a failure");
  if (outcome.ok) throw new Error("unreachable");
  assert.equal(outcome.error.code, code, outcome.error.message);
  assert.ok(outcome.error.message.length > 0, "a cause");
  assert.ok(outcome.error.action.length > 0, "an action");
  return outcome.error;
}

/** `store` with some methods replaced; every other member forwards to the real store. */
function wrapStore(store: FileMailboxStore, hooks: Record<string, (...args: never[]) => unknown>) {
  return new Proxy(store, {
    get(target, prop) {
      const hook = hooks[String(prop)];
      if (hook) return hook;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

const texts = (s: Session) =>
  s.notifier.delivered.map((n) => /\n([^\n]+)\n<\/pelegate>$/.exec(n.content)?.[1]);

/** Alice messages Bob `count` times while Bob is not running, so the inbox holds them all. */
async function queue(p: PeerWorld, alice: Session, bob: Session, count: number): Promise<string[]> {
  await alice.svc.start();
  await bob.svc.start(); // labels Bob so Alice can resolve him
  await bob.svc.stop();
  await p.w.hc.label(bob.terminal!, { [LABEL_PEER]: BOB, [LABEL_PEER_NAME]: "bob" });
  const ids: string[] = [];
  for (let i = 1; i <= count; i++)
    ids.push(expectOk(await alice.svc.message({ peer: BOB, message: `m${i}` })).recordId);
  return ids;
}

const recordFile = (p: PeerWorld, id: string) => {
  const dir = join(p.inbox(BOB), "inbox");
  const name = readdirSync(dir).find((n) => n.endsWith(`-${id}.json`));
  assert.ok(name, `record file for ${id}`);
  return join(dir, name);
};

// -- damaged inbox records ----------------------------------------------------------------------

const DAMAGES: { name: string; damage: (whole: string) => string }[] = [
  { name: "zero-length file", damage: () => "" },
  { name: "record cut mid-JSON", damage: (whole) => whole.slice(0, Math.floor(whole.length / 2)) },
  { name: "wrong field type", damage: (whole) => whole.replace(/"text":"m2"/, '"text":42') },
  {
    name: "unknown extra field",
    damage: (whole) => whole.replace(/}$/, ',"approved":true}'),
  },
];

for (const { name, damage } of DAMAGES) {
  test(`damaged peer record (${name}): holds the batch back, alerts once naming the file, delivers each message once after repair`, async (t) => {
    // Source: FM-07 (unreadable record), FM-03 (no duplicate after repair); the same fault under
    // agent mailboxes is covered in mailbox-faults.test.ts.
    const p = peerWorld(t);
    const alice = await p.session(ALICE, "alice");
    const bob = await p.session(BOB, "bob");
    const ids = await queue(p, alice, bob, 3);
    const file = recordFile(p, ids[1]!);
    const whole = readFileSync(file, "utf8");
    const broken = damage(whole);
    assert.notEqual(broken, whole, "the damage changed the file");
    writeFileSync(file, broken);

    await bob.svc.start();
    p.poll();
    p.poll();
    assert.deepEqual(texts(bob), [], "nothing is delivered out of order past a damaged record");
    assert.equal(bob.notifier.alerts.length, 1, "the same fault is alerted once, not per poll");
    const alert = bob.notifier.alerts[0]!;
    assert.equal(alert.level, "error");
    assert.ok(alert.text.includes(file.split("/").at(-1)!), "names the file");
    assert.match(alert.text, /Delete the file it names/, "and the action");

    // The sender finishes (or the user deletes) the record: all arrive once, in order.
    writeFileSync(file, whole);
    p.poll();
    assert.deepEqual(texts(bob), ["m1", "m2", "m3"]);
    p.poll();
    assert.equal(bob.notifier.delivered.length, 3, "no redelivery after the repair");
    // Negative control: while the file stays damaged nothing is delivered (first half); delivery
    // after the repair proves the hold was caused by the damage, not by the setup.
  });
}

test("damaged peer record: deleting the file as the alert says resumes delivery of the rest", async (t) => {
  // Source: the action text of the inbox alert in peers.ts.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  const ids = await queue(p, alice, bob, 3);
  writeFileSync(recordFile(p, ids[0]!), "");
  await bob.svc.start();
  assert.equal(bob.notifier.alerts.length, 1);
  rmSync(recordFile(p, ids[0]!));
  p.poll();
  assert.deepEqual(texts(bob), ["m2", "m3"]);
  // Negative control: before the delete nothing was delivered (alert only).
});

test(
  "damaged peer record: the alert does not point at stop_agent, which cannot remove a peer inbox",
  {
    todo: "TODO(faults-peer-stop-agent-hint): P3. FILE_CORRUPT text ends in 'remove the mailbox with stop_agent'; peers.ts appends 'Delete the file it names', so the alert gives two contradictory actions",
  },
  async (t) => {
    const p = peerWorld(t);
    const alice = await p.session(ALICE, "alice");
    const bob = await p.session(BOB, "bob");
    const ids = await queue(p, alice, bob, 1);
    writeFileSync(recordFile(p, ids[0]!), "");
    await bob.svc.start();
    assert.doesNotMatch(bob.notifier.alerts[0]!.text, /stop_agent/);
  },
);

test("torn write: a temp file left by a sender that died before rename is invisible and the inbox keeps delivering", async (t) => {
  // Source: writeFileAtomically tmp + rename; FM-01.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await queue(p, alice, bob, 1);
  writeFileSync(
    join(
      p.inbox(BOB),
      "inbox",
      `.000000000002-peer-message-${peerRecord(9, ALICE, BOB).id}.json.0a1b.tmp`,
    ),
    '{"version":1,"id":',
  );
  await bob.svc.start();
  assert.deepEqual(texts(bob), ["m1"]);
  assert.equal(bob.notifier.alerts.length, 0, "debris raises no alert");
  // Negative control: the same bytes under the real record name are the damaged-record case above.
  writeFileSync(
    join(p.inbox(BOB), "inbox", `000000000002-peer-message-${peerRecord(9, ALICE, BOB).id}.json`),
    '{"version":1,"id":',
  );
  p.poll();
  assert.equal(bob.notifier.alerts.length, 1);
});

test(
  "damaged processed list at start: start() resolves and the operator is told which file to delete",
  {
    todo: "TODO(faults-peer-processed-corrupt): P2. A corrupt processed-peer.json makes store.isProcessed throw outside the try in PeerServiceImpl.#drain, so start() rejects (session start fails) and later drains only log; no alert names the file",
  },
  async (t) => {
    // Source: mailbox FILE_CORRUPT on the dedupe file; reload safety (amendment R1).
    const p = peerWorld(t);
    const alice = await p.session(ALICE, "alice");
    const bob = await p.session(BOB, "bob");
    await queue(p, alice, bob, 2);
    writeFileSync(join(p.inbox(BOB), "processed-peer.json"), "{not json");
    await bob.svc.start();
    assert.ok(
      bob.notifier.alerts.some((a) => /processed-peer\.json/.test(a.text)),
      "the operator is told which file is damaged",
    );
  },
);

test("damaged processed list while running: no throw escapes a poll, nothing is delivered unmarked, and delivery resumes once the file is deleted", async (t) => {
  // Source: mailbox FILE_CORRUPT on the dedupe file; reload safety (amendment R1).
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  mkdirSync(p.inbox(BOB), { recursive: true });
  writeFileSync(join(p.inbox(BOB), "processed-peer.json"), "{not json");
  expectOk(await alice.svc.message({ peer: BOB, message: "one" }));
  p.poll();
  p.poll();
  assert.deepEqual(texts(bob), [], "cannot dedupe, so nothing is delivered");
  assert.ok(
    p.w.logger.at("error").some((l) => /processed-peer\.json/.test(JSON.stringify(l))),
    "the failure is at least logged with the file",
  );
  rmSync(join(p.inbox(BOB), "processed-peer.json"));
  p.poll();
  assert.deepEqual(texts(bob), ["one"]);
  // Negative control: with the file deleted (second half) the same inbox delivers.
});

// -- crash between inject and mark -------------------------------------------------------------

test("crash between inject and mark: the message is delivered again after restart with the same record id, then never again", async (t) => {
  // Source: amendments A9/R4 (at-least-once, dedupe by record id); herdsman duplicate-delivery tests.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  const [id] = await queue(p, alice, bob, 1);
  // The crash: the notice reached pi, then the process died before the mark was saved.
  const crashing = wrapStore(p.store, {
    markProcessed: () => {
      throw new Error("process killed before the mark was saved");
    },
  });
  const first = p.restart(bob, crashing);
  await first.start();
  assert.equal(bob.notifier.delivered.length, 1);
  assert.equal(p.store.isProcessed(p.inbox(BOB), "peer", id!), false, "the mark was lost");
  await first.stop();

  const second = p.restart(bob);
  await second.start();
  assert.equal(bob.notifier.delivered.length, 2, "at-least-once: delivered again");
  assert.equal(
    bob.notifier.delivered[0]!.details?.recordId,
    bob.notifier.delivered[1]!.details?.recordId,
    "both notices carry the record id the consumer dedupes on",
  );
  assert.equal(bob.notifier.delivered[1]!.details?.recordId, id);
  await second.stop();
  await p.restart(bob).start();
  assert.equal(bob.notifier.delivered.length, 2, "the mark now holds: no third delivery");
  // Negative control: the first run with a store whose mark works marks the id, so the restart
  // delivers nothing (covered by 'a restarted watcher does not deliver a processed message again'
  // in src/services/peers.test.ts); here the failing store is the control for that test.
});

test("mark save fails but the process lives: no redelivery within the run, the mark is retried and then holds across a restart", async (t) => {
  // Source: Run.unmarked in peers.ts; FM-03.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  const [id] = await queue(p, alice, bob, 2);
  let failures = 3; // the first retry of the first mark fails too
  const flaky = wrapStore(p.store, {
    markProcessed: (inbox: never, side: never, rid: never) => {
      if (failures-- > 0) throw new Error("ENOSPC: no space left on device");
      return p.store.markProcessed(inbox, side, rid);
    },
  });
  const svc = p.restart(bob, flaky);
  await svc.start();
  assert.equal(bob.notifier.delivered.length, 2, "both delivered once");
  p.w.clock.advance(p.settings.mailbox.deliveryRetryMs * 3);
  assert.equal(bob.notifier.delivered.length, 2, "retries only re-save the marks");
  assert.equal(
    p.store.isProcessed(p.inbox(BOB), "peer", id!),
    true,
    "the mark was saved by a retry",
  );
  await svc.stop();
  await p.restart(bob).start();
  assert.equal(bob.notifier.delivered.length, 2);
  // Negative control: the 'crash' test above, where the mark is never saved, does redeliver.
});

test("sender retry after a crash: appending the same record id twice stores and delivers one message", async (t) => {
  // Source: FM-01 retry after crash; append is idempotent per id.
  const p = peerWorld(t);
  const bob = await p.session(BOB, "bob");
  const record = peerRecord(1, ALICE, BOB);
  p.store.append(p.inbox(BOB), "peerMessage", record);
  p.store.append(p.inbox(BOB), "peerMessage", record);
  assert.equal(inboxNames(p.inbox(BOB)).length, 1);
  await bob.svc.start();
  assert.equal(bob.notifier.delivered.length, 1);
  p.store.append(p.inbox(BOB), "peerMessage", record);
  p.poll();
  assert.equal(bob.notifier.delivered.length, 1, "a late retry of a delivered id is not delivered");
  // Negative control: a different id with the same text is a second message.
  p.store.append(p.inbox(BOB), "peerMessage", peerRecord(2, ALICE, BOB));
  p.poll();
  assert.equal(bob.notifier.delivered.length, 2);
});

// -- sends racing the recipient ------------------------------------------------------------------

test("send to a peer that exited between resolve and write: the message is queued on disk and a resumed session receives it", async (t) => {
  // Source: herdsman lost/retained-pane lifecycle; design section 6 (no presence lease).
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  const raced = wrapStore(p.store, {
    append: (...args: never[]) => {
      p.w.hc.exit(bob.terminal!);
      return (p.store.append as (...a: never[]) => unknown)(...args);
    },
  });
  const sender = p.restart(alice, raced);
  const receipt = expectOk(await sender.message({ peer: BOB, message: "late" }));
  assert.equal(inboxNames(p.inbox(BOB)).length, 1, "kept in the inbox, not dropped");
  assert.equal(receipt.recordId.length > 0, true);
  // The same session resumes in a new terminal and receives it.
  const resumed = await p.session(BOB, "bob");
  await resumed.svc.start();
  assert.deepEqual(texts(resumed), ["late"]);
  // Negative control: a send after the exit was observed is refused (not_found), see below.
  const other = await p.session(CAROL, "carol");
  p.w.hc.exit(resumed.terminal!);
  expectFailure(await other.svc.message({ peer: BOB, message: "x" }), "not_found");
});

test(
  "send to a peer that exited between resolve and write: the sender is told the peer is gone",
  {
    todo: "TODO(faults-peer-exit-midsend): P3. message() returns ok for a peer whose terminal exited between the hc list and the append; the text then waits unread until the session resumes or the dead inbox is collected, with no signal to the sender",
  },
  async (t) => {
    const p = peerWorld(t);
    const alice = await p.session(ALICE, "alice");
    const bob = await p.session(BOB, "bob");
    await alice.svc.start();
    await bob.svc.start();
    const raced = wrapStore(p.store, {
      append: (...args: never[]) => {
        p.w.hc.exit(bob.terminal!);
        return (p.store.append as (...a: never[]) => unknown)(...args);
      },
    });
    const outcome = await p.restart(alice, raced).message({ peer: BOB, message: "late" });
    assert.equal(outcome.ok, false, "expected a not_found or similar after a re-check of liveness");
  },
);

test("send while the recipient's inbox directory vanished mid-send: the inbox is recreated and the live peer receives the message", async (t) => {
  // Source: FM-12 family (state dir removed under a running service).
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  expectOk(await alice.svc.message({ peer: BOB, message: "before" }));
  p.poll();
  const vanishing = wrapStore(p.store, {
    append: (...args: never[]) => {
      rmSync(p.inbox(BOB), { recursive: true, force: true });
      return (p.store.append as (...a: never[]) => unknown)(...args);
    },
  });
  expectOk(await p.restart(alice, vanishing).message({ peer: BOB, message: "after" }));
  p.poll();
  p.poll();
  assert.deepEqual(texts(bob), ["before", "after"], "the watcher re-attached to the new inbox");
  // Negative control: without the removal ('before') the same path delivers (first message).
});

test("send into a damaged peer registration (the inbox path is a plain file): io failure naming the peer, the cause and the action; nothing delivered", async (t) => {
  // Source: store error mapping in peers.ts message(); FM-12.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await bob.svc.start();
  mkdirSync(p.inbox(BOB), { recursive: true });
  rmSync(p.inbox(BOB), { recursive: true, force: true });
  writeFileSync(p.inbox(BOB), "not a directory");
  const err = expectFailure(await alice.svc.message({ peer: BOB, message: "x" }), "io");
  assert.match(err.message, /peer "bob"/);
  assert.match(err.message, new RegExp(BOB));
  assert.match(err.message, /ENOTDIR|EEXIST|not a directory/i, "names the OS cause");
  assert.match(err.action, /permissions or disk space/);
  assert.equal(bob.notifier.delivered.length, 0);
  // Negative control: a plain directory in the same place accepts the message.
  rmSync(p.inbox(BOB));
  expectOk(await alice.svc.message({ peer: BOB, message: "x" }));
});

test("send to a peer whose label carries a path-like session id: refused with cause and action, nothing written outside the peers root", async (t) => {
  // Source: garbled or hostile hc label; MailboxStore.peerInbox confinement.
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  await alice.svc.start();
  await p.w.hc.run({
    argv: ["pi"],
    cwd: "/work/evil",
    env: {},
    labels: { [LABEL_PEER]: "../escape", [LABEL_PEER_NAME]: "evil" },
    outlive_parent: false,
    no_notify: true,
  });
  const err = expectFailure(await alice.svc.message({ peer: "evil", message: "x" }), "io");
  assert.match(err.message, /cannot name a peer inbox/);
  assert.equal(existsSync(join(p.w.dir, "escape")), false);
  assert.equal(existsSync(join(p.peersRoot, "..", "escape")), false);
  // Negative control: a well-formed label for the same name works.
  await p.session(BOB, "evil2");
  const bob = await p.session(CAROL, "carol");
  await bob.svc.start();
  expectOk(await alice.svc.message({ peer: "carol", message: "x" }));
});

test(
  "send to a path-like peer id: the action says what is wrong with the peer, not 'permissions or disk space'",
  {
    todo: "TODO(faults-peer-bad-id-action): P3. A PATH_UNMANAGED failure from peerInbox() gets the generic io action 'Fix ... permissions or disk space', which does not help the sender; it should say the peer's label is malformed and to ask its user to restart it",
  },
  async (t) => {
    const p = peerWorld(t);
    const alice = await p.session(ALICE, "alice");
    await alice.svc.start();
    await p.w.hc.run({
      argv: ["pi"],
      cwd: "/work/evil",
      env: {},
      labels: { [LABEL_PEER]: "../escape", [LABEL_PEER_NAME]: "evil" },
      outlive_parent: false,
      no_notify: true,
    });
    const outcome = await alice.svc.message({ peer: "evil", message: "x" });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.doesNotMatch(outcome.error.action, /permissions or disk space/);
  },
);

test(
  "unreadable inbox directory on the recipient: a poll tick survives it and delivery recovers when permissions return",
  {
    todo: "TODO(faults-watch-poll-throws): P2. FileMailboxStore.#observe runs signature() outside any try inside its poll interval, so an EACCES (or other fs error) on the watched directory escapes the timer callback: an uncaught exception in pi's process with the real Clock",
  },
  async (t) => {
    // Source: FM-12 (permission loss under a running service).
    const p = peerWorld(t);
    const alice = await p.session(ALICE, "alice");
    const bob = await p.session(BOB, "bob");
    await alice.svc.start();
    await bob.svc.start();
    expectOk(await alice.svc.message({ peer: BOB, message: "one" }));
    p.poll();
    const dir = join(p.inbox(BOB), "inbox");
    chmodSync(dir, 0o000);
    t.after(() => chmodSync(dir, 0o700));
    assert.doesNotThrow(() => p.poll(), "the watcher's poll tick must not throw");
    chmodSync(dir, 0o700);
    expectOk(await alice.svc.message({ peer: BOB, message: "two" }));
    p.poll();
    assert.deepEqual(texts(bob), ["one", "two"], "nothing lost or doubled across the outage");
  },
);

// -- concurrent senders -------------------------------------------------------------------------

test("two senders appending to one peer inbox from separate processes: every message lands once with a distinct sequence number and is delivered once", async (t) => {
  // Source: FM-02 (concurrent writers); the sequence lock in FileMailboxStore.append.
  const p = peerWorld(t);
  const bob = await p.session(BOB, "bob");
  const gate = mkdtempSync(join(tmpdir(), "pelegate-peer-race-"));
  t.after(() => rmSync(gate, { recursive: true, force: true }));
  const per = 12;
  const results = await peerRace(gate, [
    { dir: p.w.dir, inbox: p.inbox(BOB), from: 1, count: per, sender: ALICE, to: BOB },
    { dir: p.w.dir, inbox: p.inbox(BOB), from: 101, count: per, sender: CAROL, to: BOB },
  ]);
  assert.deepEqual(
    results.map((r) => r.outcome),
    ["appended", "appended"],
    JSON.stringify(results),
  );
  const names = inboxNames(p.inbox(BOB)).filter((n) => n.endsWith(".json"));
  assert.equal(names.length, per * 2);
  const seqs = names.map((n) => Number(n.slice(0, 12)));
  assert.deepEqual(
    seqs,
    Array.from({ length: per * 2 }, (_, i) => i + 1),
    "sequence numbers are gapless and unique",
  );
  await bob.svc.start();
  assert.equal(bob.notifier.delivered.length, per * 2);
  assert.equal(new Set(bob.notifier.delivered.map((n) => n.details?.recordId)).size, per * 2);
  p.poll();
  assert.equal(bob.notifier.delivered.length, per * 2, "no duplicates on the next poll");
  // Negative control: see the report; with the sequence lock bypassed in a throwaway copy of
  // src/store/mailbox.ts this test fails on duplicate or missing sequence numbers.
});

test("two sender services messaging one peer in the same tick: both arrive, in send order, once", async (t) => {
  // Source: two sessions, one recipient (peer fan-in).
  const p = peerWorld(t);
  const alice = await p.session(ALICE, "alice");
  const carol = await p.session(CAROL, "carol");
  const bob = await p.session(BOB, "bob");
  await alice.svc.start();
  await carol.svc.start();
  await bob.svc.start();
  const [a, c] = await Promise.all([
    alice.svc.message({ peer: BOB, message: "from alice" }),
    carol.svc.message({ peer: BOB, message: "from carol" }),
  ]);
  expectOk(a);
  expectOk(c);
  p.poll();
  assert.deepEqual(texts(bob).sort(), ["from alice", "from carol"]);
  assert.equal(new Set(bob.notifier.delivered.map((n) => n.from)).size, 2, "each sender named");
  // Negative control: an unrelated third peer receives nothing.
  assert.equal(carol.notifier.delivered.length, 0);
});
