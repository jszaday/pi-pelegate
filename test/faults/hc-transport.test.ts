// hc transport faults: core restart, vanished or replaced socket, refused and slow connections on
// the request and the event connection, truncated and malformed frames, missed-event gaps, and how
// the services above react (no double launch, no false lost or completed).
// Sources: FM-20 (terminal.run cut off), R17 (core change), hc-client.ts reconnect design; the wire
// tests drive the real client over a unix socket, the service tests drive FakeHc.

import assert from "node:assert/strict";
import { unlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { HcError, HcRunParams, HcStreamItem } from "../../src/ports/hc.ts";
import { HELLO_RESULT, NO_REPLY, settled, until } from "../support/rpc-server.ts";
import { makeHcError } from "../support/fake-hc.ts";
import { expectFailure, expectOk, lifecycleWorld } from "../support/lifecycle-world.ts";
import { fastStop } from "./support/hc-races.ts";
import {
  clientAt,
  collect,
  Core,
  kindOf,
  serverRig,
  snapshotResult,
  spyDataChunks,
  staleSocketFile,
  tempDir,
  waitBackoff,
} from "./support/hc-wire.ts";

const RUN: HcRunParams = {
  argv: ["pi"],
  cwd: "/w",
  env: {},
  labels: { "pelegate.run": "r1" },
  outlive_parent: false,
  no_notify: true,
};

const errorOf = (item: HcStreamItem | undefined): HcError => (item as { error: HcError }).error;
const disconnects = (items: HcStreamItem[]) => items.filter((i) => i.kind === "disconnected");

// ------------------------------------------------------------------ core restart (wire level)

test("core restart mid-call: the pending run fails closed with cause and action, is not replayed, the next call meets the new core", async () => {
  const r = await serverRig({ callTimeoutMs: 5000 });
  let core: Core | undefined;
  try {
    r.server.on("terminal.run", () => NO_REPLY);
    const pending = r.client.run(RUN);
    const failure = assert.rejects(pending, (e: unknown) => {
      const err = e as HcError;
      assert.equal(kindOf(e), "closed");
      assert.equal(err.method, "terminal.run");
      assert.match(err.message, /reconnects on the next call/);
      assert.match(err.message, /hc server status/);
      return true;
    });
    await until(() => r.server.count("terminal.run") === 1, "run on the wire");
    const path = r.server.socketPath;
    await r.server.stop();
    await failure;
    core = await Core.start(path, "core-2");
    const hello = await r.client.hello();
    assert.equal(hello.core.id, "core-2", "hello is re-checked on the new connection");
    assert.equal(core.count("hello"), 1);
    assert.equal(r.server.count("terminal.run"), 1);
    assert.equal(core.count("terminal.run"), 0, "a cut-off run is never silently replayed");
  } finally {
    await r.client.close();
    await core?.stop();
    rmSync(join(r.server.socketPath, ".."), { recursive: true, force: true });
  }
});

test("core restart under the event stream: disconnected, then a reconnect snapshot of the new core only", async () => {
  const r = await serverRig();
  let core: Core | undefined;
  try {
    r.server.on("events.subscribe", () => snapshotResult(1, ["t1"]));
    const { items } = collect(r.client);
    await until(() => items.length === 1, "initial snapshot");
    const path = r.server.socketPath;
    await r.server.stop();
    await until(() => disconnects(items).length === 1, "disconnected");
    const why = errorOf(disconnects(items)[0]);
    assert.equal(why.kind, "closed");
    assert.match(why.message, /reconnects/);
    core = await Core.start(path, "core-2", ["t9"]);
    await waitBackoff(r.clock, 1000);
    r.clock.advance(1000);
    await until(() => items.length === 3, "reconnect snapshot");
    const snap = items[2] as Extract<HcStreamItem, { kind: "snapshot" }>;
    assert.equal(snap.reason, "reconnect");
    assert.deepEqual(
      snap.terminals.map((x) => x.address),
      ["t9"],
      "the old core's terminals are not merged in",
    );
    assert.equal(core.count("hello"), 1);
    assert.equal(core.count("events.subscribe"), 1);
  } finally {
    await r.client.close();
    await core?.stop();
    rmSync(join(r.server.socketPath, ".."), { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ socket file faults

test("socket file vanishes: the open request connection keeps working, a new event connection fails ENOENT with the action, and it recovers when the socket returns", async () => {
  const r = await serverRig({ eventReconnectMs: 500 });
  let core: Core | undefined;
  try {
    r.server.on("server.status", () => ({ pid: 1 }));
    await r.client.serverStatus();
    unlinkSync(r.server.socketPath);
    const { items } = collect(r.client);
    await until(() => disconnects(items).length === 1, "disconnected");
    const why = errorOf(items[0]);
    assert.equal(why.kind, "connect");
    assert.match(why.message, /ENOENT/);
    assert.match(why.message, /hc server start/);
    assert.equal(
      ((await r.client.serverStatus()) as { pid: number }).pid,
      1,
      "request side unaffected",
    );
    core = await Core.start(r.server.socketPath, "core-1", ["t1"]);
    await waitBackoff(r.clock, 500);
    r.clock.advance(500);
    await until(
      () => items.some((i) => i.kind === "snapshot"),
      "snapshot after the socket returned",
    );
    assert.equal(
      (items.find((i) => i.kind === "snapshot") as { reason: string }).reason,
      "initial",
    );
  } finally {
    await r.client.close();
    await core?.stop();
    await r.server.stop();
  }
});

for (const code of ["ENOENT", "ECONNREFUSED"] as const) {
  test(`${code} on the request connection names the code, the socket and the action; the next call retries`, async () => {
    const tmp = tempDir();
    const path = join(tmp.dir, "s.sock");
    if (code === "ECONNREFUSED") staleSocketFile(path);
    const rig = clientAt(path);
    let core: Core | undefined;
    try {
      await assert.rejects(rig.client.hello(), (e: unknown) => {
        const err = e as HcError;
        assert.equal(err.kind, "connect");
        assert.match(err.message, new RegExp(code));
        assert.ok(err.message.includes(path));
        assert.match(err.message, /hc server start/);
        return true;
      });
      await assert.rejects(rig.client.hello(), (e: unknown) => kindOf(e) === "connect");
      rmSync(path, { force: true });
      core = await Core.start(path, "core-1");
      assert.equal((await rig.client.hello()).core.id, "core-1", "a failed connect is not cached");
    } finally {
      await rig.client.close();
      await core?.stop();
      tmp.cleanup();
    }
  });

  test(`${code} on the event connection: one disconnected per outage, settings-driven backoff, resync when the core is back`, async () => {
    const tmp = tempDir();
    const path = join(tmp.dir, "s.sock");
    if (code === "ECONNREFUSED") staleSocketFile(path);
    const rig = clientAt(path, {
      eventReconnectMs: 200,
      eventReconnectBackoffFactor: 3,
      eventReconnectMaxMs: 1000,
    });
    let core: Core | undefined;
    try {
      const { items } = collect(rig.client);
      await until(() => disconnects(items).length === 1, "disconnected");
      assert.equal(errorOf(items[0]).kind, "connect");
      assert.match(errorOf(items[0]).message, new RegExp(code));
      // Frozen clock: nothing retries on its own, the only live timer is the backoff.
      await settled(Promise.resolve(), 30);
      assert.equal(rig.clock.pending, 1, "one backoff timer, no spin");
      // 200 * 3^n capped at 1000: 200, 600, 1000, 1000. Each wait is the configured delay exactly.
      for (const ms of [200, 600, 1000, 1000]) {
        await waitBackoff(rig.clock, ms);
        rig.clock.advance(ms);
        await settled(Promise.resolve(), 30);
      }
      assert.equal(disconnects(items).length, 1, "one disconnected for the whole outage");
      rmSync(path, { force: true });
      core = await Core.start(path, "core-1", ["t1"]);
      await waitBackoff(rig.clock, 1000);
      rig.clock.advance(1000);
      await until(() => items.some((i) => i.kind === "snapshot"), "snapshot");
      assert.equal(core.count("events.subscribe"), 1);
    } finally {
      await rig.client.close();
      await core?.stop();
      tmp.cleanup();
    }
  });
}

// ------------------------------------------------------------------ timeouts, separately

test("request connection: a hello that never answers times out with cause and action, and the next hello opens a fresh connection", async () => {
  const r = await serverRig({ callTimeoutMs: 2000 });
  try {
    r.server.on("hello", () => NO_REPLY);
    const failure = assert.rejects(r.client.hello(), (e: unknown) => {
      const err = e as HcError;
      assert.equal(err.kind, "timeout");
      assert.equal(err.method, "hello");
      assert.match(err.message, /hc\.callTimeoutMs/);
      assert.match(err.message, /hc server status/);
      return true;
    });
    await until(() => r.server.count("hello") === 1);
    r.clock.advance(2000);
    await failure;
    r.server.on("hello", () => HELLO_RESULT);
    assert.equal((await r.client.hello()).generation, 1);
    assert.equal(r.server.count("hello"), 2, "the half-open connection was not reused");
  } finally {
    await r.done();
  }
});

test("event connection: a subscribe that never answers times out as a disconnected item, then the stream retries and resyncs", async () => {
  const r = await serverRig({ callTimeoutMs: 2000, eventReconnectMs: 700 });
  try {
    r.server.on("events.subscribe", () => NO_REPLY);
    const { items } = collect(r.client);
    await until(() => r.server.count("events.subscribe") === 1);
    r.clock.advance(2000);
    await until(() => disconnects(items).length === 1, "disconnected");
    const why = errorOf(items[0]);
    assert.equal(why.kind, "timeout");
    assert.match(why.message, /hc\.callTimeoutMs/);
    r.server.on("events.subscribe", () => snapshotResult(3, ["t1"]));
    await waitBackoff(r.clock, 700);
    r.clock.advance(700);
    await until(() => items.some((i) => i.kind === "snapshot"), "snapshot");
    assert.equal(r.server.count("events.subscribe"), 2);
  } finally {
    await r.done();
  }
});

// ------------------------------------------------------------------ malformed and truncated frames

test("a reply cut off mid-frame by a closing core fails the pending call as closed (not hung, not replayed) and the next call reconnects", async () => {
  const r = await serverRig();
  try {
    r.server.on("terminal.run", (_p, seen) => {
      r.server.raw(seen.peer, '{"jsonrpc":"2.0","id":2,"result":{"addr');
      seen.peer.socket.end();
      return NO_REPLY;
    });
    r.server.on("server.status", () => ({ pid: 7 }));
    await assert.rejects(r.client.run(RUN), (e: unknown) => {
      const err = e as HcError;
      assert.equal(err.kind, "closed");
      assert.match(err.message, /reconnects on the next call/);
      return true;
    });
    assert.equal(((await r.client.serverStatus()) as { pid: number }).pid, 7);
    assert.equal(r.server.count("terminal.run"), 1, "not retried");
    assert.equal(r.server.count("hello"), 2, "hello re-checked on the new connection");
  } finally {
    await r.done();
  }
});

test("a reply split across socket writes is reassembled (control for the truncation test)", async () => {
  const r = await serverRig();
  const spy = spyDataChunks();
  try {
    let first = "";
    let second = "";
    r.server.on("server.status", (_p, seen) => {
      const id = r.server.seen.filter((s) => s.peer === seen.peer).length;
      const whole = `${JSON.stringify({ jsonrpc: "2.0", id, result: { pid: 9 } })}\n`;
      const cut = Math.floor(whole.length / 2);
      first = whole.slice(0, cut);
      second = whole.slice(cut);
      r.server.raw(seen.peer, first);
      // Send the second half only after the first half was read on its own, so the split is real.
      void until(() => spy.chunks.includes(first), "first half read alone").then(() =>
        r.server.raw(seen.peer, second),
      );
      return NO_REPLY;
    });
    assert.equal(((await r.client.serverStatus()) as { pid: number }).pid, 9);
    assert.ok(
      spy.chunks.includes(first) && spy.chunks.includes(second),
      `the reply arrived as two reads: ${JSON.stringify(spy.chunks)}`,
    );
  } finally {
    spy.stop();
    await r.done();
  }
});

test("a reply truncated and then terminated by a newline is a protocol error with the report action; the call after it reconnects", async () => {
  const r = await serverRig();
  try {
    r.server.on("terminal.list", (_p, seen) => {
      r.server.raw(seen.peer, '{"jsonrpc":"2.0","id":2,"res\n');
      return NO_REPLY;
    });
    r.server.on("server.status", () => ({ pid: 3 }));
    await assert.rejects(r.client.list({}), (e: unknown) => {
      assert.equal(kindOf(e), "protocol");
      assert.match((e as Error).message, /report it/);
      return true;
    });
    assert.equal(((await r.client.serverStatus()) as { pid: number }).pid, 3);
  } finally {
    await r.done();
  }
});

test.todo("TODO(hc-empty-reply) a reply with neither result nor error is a protocol error, not an empty success", async () => {
  // Today `terminal.get` resolves undefined for `{"id":N}`, which the client maps to "not found";
  // a caller then treats a live terminal as gone.
  const r = await serverRig();
  try {
    r.server.on("terminal.get", (_p, seen) => {
      const id = r.server.seen.filter((s) => s.peer === seen.peer).length;
      r.server.raw(seen.peer, `${JSON.stringify({ jsonrpc: "2.0", id })}\n`);
      return NO_REPLY;
    });
    await assert.rejects(r.client.get("t1"), (e: unknown) => kindOf(e) === "protocol");
  } finally {
    await r.done();
  }
});

test.todo("TODO(hc-result-shape) a terminal.list reply without a terminals array is a protocol error", async () => {
  // Today the client returns the raw result, so the caller fails later with a TypeError.
  const r = await serverRig();
  try {
    r.server.on("terminal.list", () => ({ nope: true }));
    await assert.rejects(r.client.list({}), (e: unknown) => kindOf(e) === "protocol");
  } finally {
    await r.done();
  }
});

// ------------------------------------------------------------------ missed events

test("a missed notification that arrives before the subscribe reply is applied after the initial snapshot, in order", async () => {
  const r = await serverRig();
  try {
    r.server.on("events.subscribe", (_p, seen) => {
      r.server.notify(seen.peer, "missed", snapshotResult(9, ["t3"]));
      return snapshotResult(4, ["t1"]);
    });
    const { items } = collect(r.client);
    await until(() => items.length === 2, "two snapshots");
    const snaps = items as Extract<HcStreamItem, { kind: "snapshot" }>[];
    assert.deepEqual(
      snaps.map((s) => [s.kind, s.reason, s.seq]),
      [
        ["snapshot", "initial", 4],
        ["snapshot", "missed", 9],
      ],
    );
    assert.deepEqual(
      snaps[1]!.terminals.map((t) => t.address),
      ["t3"],
    );
  } finally {
    await r.done();
  }
});

test("a missed notification cut off mid-frame by a closing core reconnects and resyncs with a fresh snapshot instead of trusting the cache", async () => {
  const r = await serverRig();
  try {
    let n = 0;
    r.server.on("events.subscribe", () => snapshotResult(++n, n === 1 ? ["t1"] : ["t2"]));
    const { items } = collect(r.client);
    await until(() => items.length === 1);
    const peer = r.server.subscribers[0]!;
    r.server.raw(peer, '{"jsonrpc":"2.0","method":"missed","params":{"seq":9,"termi');
    peer.socket.end();
    await until(() => disconnects(items).length === 1, "disconnected");
    await waitBackoff(r.clock, 1000);
    r.clock.advance(1000);
    await until(() => items.length === 3, "reconnect snapshot");
    const snap = items[2] as Extract<HcStreamItem, { kind: "snapshot" }>;
    assert.equal(snap.reason, "reconnect");
    assert.deepEqual(
      snap.terminals.map((x) => x.address),
      ["t2"],
    );
    assert.equal(items.filter((i) => i.kind === "event").length, 0, "no garbage delivered");
  } finally {
    await r.done();
  }
});

// ------------------------------------------------------------------ bounded reconnection

test("reconnection is bounded: attempts happen only at the configured delays, and close during a backoff stops them and leaves no timer", async () => {
  const r = await serverRig({
    eventReconnectMs: 250,
    eventReconnectBackoffFactor: 4,
    eventReconnectMaxMs: 2000,
  });
  try {
    r.server.on("hello", (_p, seen) => {
      seen.peer.socket.destroy();
      return NO_REPLY;
    });
    const { items } = collect(r.client);
    await until(() => r.server.count("hello") === 1, "first attempt");
    await settled(Promise.resolve(), 30);
    assert.equal(r.server.count("hello"), 1, "frozen clock: no second attempt");
    let attempts = 1;
    for (const ms of [250, 1000, 2000, 2000]) {
      await waitBackoff(r.clock, ms);
      r.clock.advance(ms - 1);
      await settled(Promise.resolve(), 20);
      assert.equal(r.server.count("hello"), attempts, `nothing before ${ms} ms`);
      r.clock.advance(1);
      attempts++;
      await until(() => r.server.count("hello") === attempts, `attempt ${attempts}`);
    }
    assert.equal(disconnects(items).length, 1);
    await waitBackoff(r.clock, 2000);
    await r.client.close();
    r.clock.advance(100000);
    await settled(Promise.resolve(), 30);
    assert.equal(r.server.count("hello"), attempts, "no attempt after close");
    assert.equal(r.clock.pending, 0, "no timer left behind");
  } finally {
    await r.done();
  }
});

// ------------------------------------------------------------------ services over a flaky hc

const startOwned = async (t: Parameters<typeof lifecycleWorld>[0]) => {
  const world = lifecycleWorld(t, { settings: fastStop() });
  await world.startOwner();
  return world;
};

test("terminal.run reply lost after hc created the terminal: delegate rolls back by label, ends with one dead terminal, no mailbox, and an error with cause and action", async (t) => {
  const world = await startOwned(t);
  world.childMode = "silent";
  const hc = world.w.hc;
  const realRun = hc.run.bind(hc);
  let lost = true;
  hc.run = async (params, signal) => {
    const made = await realRun(params, signal);
    if (lost && params.env.PELEGATE_MAILBOX !== undefined) {
      lost = false;
      throw makeHcError("closed", "the hc connection was closed; the client reconnects", {
        method: "terminal.run",
      });
    }
    return made;
  };
  const out = await world.drive(
    world.owner.delegation.delegate({ definition: "scout", task: "x" }),
  );
  const err = expectFailure(out, "hc_unavailable");
  assert.match(err.message, /closed/);
  assert.match(err.action, /hc server start/);
  assert.equal(hc.callsTo("terminal.run").length, 2, "owner shell plus one launch: no retry");
  assert.equal(
    hc.callsTo("terminal.kill").length,
    1,
    "the unreported terminal was found and killed",
  );
  assert.deepEqual(await world.knownTerminals(), [], "and removed: nothing left running");
  assert.deepEqual(world.w.store.scan().entries, [], "the mailbox was rolled back");
});

test("an event gap while the child lives: liveness is unknown during the outage and live after; nothing is killed, relaunched or settled", async (t) => {
  const world = await startOwned(t);
  expectOk(await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "x" })));
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  assert.equal(world.owner.status.status("scout")?.liveness, "live");
  const before = world.w.hc.calls.length;
  world.w.hc.disconnect();
  await world.flush(4);
  assert.equal(world.owner.status.status("scout")?.liveness, "unknown");
  world.w.hc.reconnect();
  await world.flush(8);
  assert.equal(world.owner.status.status("scout")?.liveness, "live");
  const mutations = world.w.hc.calls
    .slice(before)
    .filter((c) => ["terminal.run", "terminal.kill", "terminal.rm"].includes(c.method));
  assert.deepEqual(mutations, []);
  assert.equal(world.w.store.list(child.mailbox, ["result"]).length, 0);
  assert.equal(world.seen().length, 0);
  await child.finish("fine");
  await world.flush(8);
  assert.equal(world.seenOf("result").length, 1);
});

test("an event gap that hides the child's exit: the resync finds it and settles it exactly once", async (t) => {
  const world = await startOwned(t);
  const out = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "x" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  world.w.hc.disconnect();
  world.w.hc.exit(out.terminalId, { exit_code: 1 });
  await world.flush(4);
  assert.equal(world.seen().length, 0, "the owner has not been told anything it cannot know");
  world.w.hc.reconnect();
  await world.flush(10);
  const notices = world.seenOf("result");
  assert.equal(notices.length, 1, JSON.stringify(world.seen().map((n) => n.content)));
  assert.equal(notices[0]!.details?.outcome, "exited");
  await world.flush(10);
  assert.equal(world.seenOf("result").length, 1, "still once");
  assert.equal(world.w.store.list(child.mailbox, ["result"]).length, 1);
});

test("a missed snapshot makes the tracker re-list every owned terminal (all: true) rather than trust its cache", async (t) => {
  const world = await startOwned(t);
  const out = expectOk(
    await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "x" })),
  );
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  // The event stream silently drops the finish (no disconnected item), then hc reports `missed`.
  world.w.hc.connected = false;
  world.w.hc.exit(out.terminalId, { exit_code: 2 });
  await world.flush(4);
  assert.equal(world.owner.status.status("scout")?.liveness, "live", "cache still believes live");
  const lists = world.w.hc.callsTo("terminal.list").length;
  world.w.hc.connected = true;
  world.w.hc.injectMissed();
  await world.flush(10);
  const after = world.w.hc.callsTo("terminal.list").slice(lists);
  assert.ok(
    after.some((c) => c.params.all === true),
    JSON.stringify(after),
  );
  assert.equal(world.seenOf("result").length, 1);
  assert.equal(world.seenOf("result")[0]!.details?.outcome, "exited");
});

test("core restart during the startup wait: the launch fails with cause and action, rolls back, and launches nothing twice", async (t) => {
  const world = await startOwned(t);
  world.childMode = "silent";
  const launching = world.owner.delegation.delegate({ definition: "scout", task: "x" });
  await world.settle();
  const runsBefore = world.w.hc.callsTo("terminal.run").length;
  world.w.hc.restartCore("core-2");
  const out = await world.drive(launching);
  const err = expectFailure(out, "launch_failed");
  assert.match(err.message, /no longer known to hc/);
  assert.ok(err.action.length > 0);
  assert.equal(world.w.hc.callsTo("terminal.run").length, runsBefore, "no relaunch");
  assert.deepEqual(await world.liveTerminals(), []);
});

test("a new owner process after a core restart relaunches nothing and kills nothing", async (t) => {
  const world = await startOwned(t);
  expectOk(await world.drive(world.owner.delegation.delegate({ definition: "scout", task: "x" })));
  const child = world.child("scout");
  await child.startup;
  await world.flush();
  world.w.hc.restartCore("core-2");
  await world.flush(8);
  const before = world.w.hc.calls.length;
  await world.stopOwner();
  await world.startOwner();
  await world.flush(8);
  const mutating = world.w.hc.calls
    .slice(before)
    .filter((c) => ["terminal.run", "terminal.kill", "terminal.rm"].includes(c.method));
  assert.deepEqual(mutating, []);
  assert.equal(world.w.store.list(child.mailbox, ["result"]).length, 0, "not settled");
  assert.equal(world.owner.status.status("scout")?.liveness, "unknown");
});
