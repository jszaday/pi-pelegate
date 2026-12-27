// #26: recovery reaps a child only of an owner proven gone, never of one hc merely does not list.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import { FakeSessions, goneTerminal, launchAgent } from "../../test/support/status-world.ts";
import { FileOwnerPresence, type ProcessProbe } from "../store/owner-presence.ts";
import { RecoveryService } from "./recovery.ts";

const OWNER = "outside-owner";

/** A process table the test scripts: a pid runs while it is in `live`. */
function processes() {
  const live = new Set<number>([1000]);
  const probe = (pid: number, pidNamespace?: string): ProcessProbe => ({
    self: () => ({
      pid,
      ...(pidNamespace === undefined ? {} : { pidNamespace }),
    }),
    runs: (identity) => live.has(identity.pid),
  });
  return { live, probe };
}

function setup(t: test.TestContext) {
  const w = serviceWorld();
  t.after(w.cleanup);
  const table = processes();
  const root = join(w.dir, "owners");
  /** The presence of one process: the sweeper's by default. */
  const presence = (pid: number, hostId: string | null = "host-a", ns?: string) => {
    table.live.add(pid);
    return new FileOwnerPresence({
      root,
      hostId: () => hostId ?? undefined,
      probe: table.probe(pid, ns),
    });
  };
  const owners = presence(1000);
  const recovery = new RecoveryService({
    ...w.deps,
    hc: w.hc,
    store: w.store,
    evidence: w.evidence,
    sessions: new FakeSessions(),
    notifier: w.notifier,
    owners,
  });
  return { w, table, root, presence, owners, recovery };
}

async function drive<T>(w: ServiceWorld, fn: () => Promise<T>): Promise<T> {
  let done = false;
  const p = fn().finally(() => (done = true));
  while (!done) await w.clock.advanceAsync(w.settings.delegation.stopGraceMs);
  return p;
}

/** A child of another top-level session, which has no terminal unless `parent` names one. */
const child = (w: ServiceWorld, parent?: string) =>
  launchAgent(w, {
    label: "kid",
    ownerSessionId: OWNER,
    scopeId: OWNER,
    ...(parent === undefined ? {} : { parent }),
  });

/** One GC round after the child has been silent past the TTL; the labels reclaimed. */
async function gc(w: ServiceWorld, recovery: RecoveryService) {
  w.clock.advance(w.settings.delegation.orphanTtlMs + 1);
  return (await drive(w, () => recovery.collectGarbage())).reclaimedOrphans;
}

test("an owner outside hc that is alive (running or suspended) keeps its children", async (t) => {
  const { w, presence, recovery } = setup(t);
  presence(2000).claim(OWNER);
  const kid = await child(w);
  assert.deepEqual(await gc(w, recovery), []);
  assert.equal(w.hc.peek(kid.term!.address)?.state, "live");
});

test("an owner outside hc that crashed has its children reclaimed after the TTL, not before", async (t) => {
  const { w, table, presence, recovery } = setup(t);
  presence(2000).claim(OWNER);
  const kid = await child(w);
  table.live.delete(2000);
  w.clock.advance(w.settings.delegation.orphanTtlMs / 2);
  assert.deepEqual((await drive(w, () => recovery.collectGarbage())).reclaimedOrphans, []);
  assert.deepEqual(await gc(w, recovery), ["kid"]);
  assert.equal(w.hc.peek(kid.term!.address), undefined);
});

test("an owner that left its session (/new, quit) is gone although its process runs", async (t) => {
  const { w, presence, recovery } = setup(t);
  const owner = presence(2000);
  owner.claim(OWNER);
  await child(w);
  owner.leave();
  owner.claim(OWNER);
  assert.equal(owner.judge(OWNER), "dead", "a claim after leaving is ignored");
  assert.deepEqual(await gc(w, recovery), ["kid"]);
});

test("an owner on another host, or with no host identity, is never proven gone by its pid", async (t) => {
  for (const hostId of ["host-b", null]) {
    const { w, table, presence, recovery } = setup(t);
    presence(2000, hostId).claim(OWNER);
    await child(w);
    table.live.delete(2000);
    assert.deepEqual(await gc(w, recovery), [], String(hostId));
  }
});

test("an owner in another pid namespace of this host is not proven gone", async (t) => {
  const { w, table, presence, recovery } = setup(t);
  presence(2000, "host-a", "pid:[2]").claim(OWNER);
  await child(w);
  table.live.delete(2000);
  assert.deepEqual(await gc(w, recovery), []);
});

test("an owner that moves into hc is alive by its new record, although its old terminal is gone", async (t) => {
  const { w, table, presence, recovery } = setup(t);
  presence(2000).claim(OWNER);
  table.live.delete(2000);
  presence(3000).claim(OWNER);
  await child(w, await goneTerminal(w));
  assert.deepEqual(await gc(w, recovery), []);
  table.live.delete(3000);
  assert.deepEqual(await gc(w, recovery), ["kid"]);
});

test("a record left by an older build is none: only a terminal that is gone proves that owner gone", async (t) => {
  const { w, recovery } = setup(t);
  await child(w, await goneTerminal(w));
  assert.deepEqual(await gc(w, recovery), ["kid"]);
  const other = setup(t);
  await child(other.w);
  assert.deepEqual(await gc(other.w, other.recovery), []);
});

test("an unreadable record keeps the children", async (t) => {
  const { w, table, root, presence, recovery } = setup(t);
  presence(2000).claim(OWNER);
  await child(w);
  table.live.delete(2000);
  const directory = join(root, readdirSync(root)[0]!);
  writeFileSync(join(directory, readdirSync(directory)[0]!), "{ not json");
  assert.deepEqual(await gc(w, recovery), []);
});

test("sweep: an owner with no mailbox and no terminal is reaped only when proven gone", async (t) => {
  const { w, table, presence, recovery } = setup(t);
  // In the sweeper's own scope, owned by a session that is not its root.
  const kid = await launchAgent(w, { label: "kid", ownerSessionId: OWNER });
  await drive(w, () => recovery.recover());
  assert.equal(w.hc.peek(kid.term!.address)?.state, "live", "no record: not proven gone");
  presence(2000).claim(OWNER);
  await drive(w, () => recovery.recover());
  assert.equal(w.hc.peek(kid.term!.address)?.state, "live", "alive");
  table.live.delete(2000);
  await drive(w, () => recovery.recover());
  assert.equal(w.hc.peek(kid.term!.address), undefined, "crashed: reaped");
});

test("recover records this session before it reads hc, and reports a record it cannot write", async (t) => {
  const first = setup(t);
  first.w.hc.failAlways("server.status", { kind: "connect", message: "no hc" });
  await first.recovery.recover();
  assert.equal(first.owners.judge(first.w.identity.sessionId), "alive");

  const second = setup(t);
  writeFileSync(second.root, "in the way");
  const report = await second.recovery.recover();
  assert.ok(
    report.issues.some(
      (m) => /Cannot record .* owns session owner-session/.test(m) && /writable/.test(m),
    ),
    report.issues.join("\n"),
  );
  assert.ok(second.w.notifier.alerts.some((a) => /Cannot record/.test(a.text)));
});

test("gc drops the record of a dead owner that owns no mailbox, and keeps one that does", async (t) => {
  const { w, table, presence, owners, recovery } = setup(t);
  presence(2000).claim("childless");
  presence(3000).claim(OWNER);
  await launchAgent(w, {
    label: "kid",
    ownerSessionId: OWNER,
    scopeId: OWNER,
    lifecycle: "settled",
    withTerminal: false,
  });
  table.live.delete(2000);
  table.live.delete(3000);
  await drive(w, () => recovery.collectGarbage());
  assert.equal(owners.judge("childless"), "unrecorded");
  assert.equal(owners.judge(OWNER), "dead");
});

test("gc bounds the records that protect nothing by age, and never removes a live one", async (t) => {
  const { w, root, presence, owners, recovery } = setup(t);
  presence(2000).claim("live");
  presence(3000, "host-b").claim("foreign-old");
  presence(4000, "host-b").claim("foreign-fresh");
  presence(5000, "host-b").claim("foreign-named");
  await launchAgent(w, {
    label: "kid",
    ownerSessionId: "foreign-named",
    scopeId: "foreign-named",
    lifecycle: "settled",
    withTerminal: false,
  });
  const old = new Date(w.clock.now() - w.settings.mailbox.retentionMs - 1);
  const directory = (session: string) =>
    join(root, createHash("sha256").update(session).digest("hex"));
  for (const session of ["live", "foreign-old", "foreign-named"])
    for (const name of readdirSync(directory(session)))
      utimesSync(join(directory(session), name), old, old);
  const empty = directory("crashed-before-the-write");
  const leftover = directory("crashed-during-the-write");
  const claiming = directory("being-claimed");
  for (const path of [empty, leftover, claiming]) mkdirSync(path);
  writeFileSync(join(leftover, ".x.json.1.tmp"), "{");
  utimesSync(join(leftover, ".x.json.1.tmp"), old, old);
  for (const path of [empty, leftover]) utimesSync(path, old, old);

  await drive(w, () => recovery.collectGarbage());

  assert.equal(owners.judge("live"), "alive", "live, however old");
  assert.equal(owners.judge("foreign-old"), "unrecorded");
  assert.equal(owners.judge("foreign-fresh"), "unproven", "not old yet");
  assert.equal(owners.judge("foreign-named"), "unproven", "it keeps an agent");
  assert.equal(existsSync(directory("foreign-old")), false);
  assert.equal(existsSync(empty), false);
  assert.equal(existsSync(leftover), false);
  assert.equal(existsSync(claiming), true, "an empty directory that is recent stays");
});

test("one process that left does not speak for another still on the session", async (t) => {
  const { w, presence, recovery } = setup(t);
  const first = presence(2000);
  first.claim(OWNER);
  presence(3000).claim(OWNER);
  first.leave();
  await child(w);
  assert.deepEqual(await gc(w, recovery), []);
});

test("every retention round claims the session again", async (t) => {
  const { w, owners, recovery } = setup(t);
  await drive(w, () => recovery.collectGarbage());
  assert.equal(owners.judge(w.identity.sessionId), "alive");
});

test("a claim that cannot be written still drops this session's left record", async (t) => {
  const { table, root, presence, owners } = setup(t);
  const before = presence(2000);
  before.claim(OWNER);
  before.leave();
  assert.equal(owners.judge(OWNER), "dead");
  const resumed = new FileOwnerPresence({
    root,
    hostId: () => "host-a",
    probe: {
      ...table.probe(3000),
      self: () => {
        throw new Error("no space left");
      },
    },
  });
  assert.throws(() => resumed.claim(OWNER), /may stop this session's idle agents.*writable/);
  assert.equal(owners.judge(OWNER), "unrecorded", "no longer reads as gone");
});

test("a new claim of a session drops the records of its dead processes only", async (t) => {
  const { table, root, presence } = setup(t);
  presence(2000).claim(OWNER);
  presence(3000).claim(OWNER);
  table.live.delete(2000);
  presence(4000).claim(OWNER);
  const directory = join(root, readdirSync(root)[0]!);
  const pids = readdirSync(directory).map(
    (name) =>
      (
        JSON.parse(readFileSync(join(directory, name), "utf8")) as {
          pid: number;
        }
      ).pid,
  );
  assert.deepEqual(pids.sort(), [3000, 4000]);
});

test("the real probe: this process is alive; a pid with other start ticks is a reused one", async (t) => {
  const w = serviceWorld();
  t.after(w.cleanup);
  const root = join(w.dir, "owners");
  mkdirSync(root);
  const owners = new FileOwnerPresence({ root, hostId: () => "host-a" });
  owners.claim(OWNER);
  assert.equal(owners.judge(OWNER), "alive");
  await t.test(
    "reused pid",
    {
      skip: process.platform === "linux" ? false : "start ticks are read on Linux only",
    },
    () => {
      const directory = join(root, readdirSync(root)[0]!);
      const path = join(directory, readdirSync(directory)[0]!);
      const record = JSON.parse(readFileSync(path, "utf8")) as {
        linuxBirth: { startTicks: string };
      };
      record.linuxBirth.startTicks = "1";
      writeFileSync(path, JSON.stringify(record));
      assert.equal(owners.judge(OWNER), "dead");
    },
  );
});
