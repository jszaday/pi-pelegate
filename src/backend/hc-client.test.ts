import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS } from "../settings/schema.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import {
  Fault,
  HELLO_RESULT,
  NO_REPLY,
  settled,
  until,
  WireServer,
} from "../../test/support/rpc-server.ts";
import type { HcBackend, HcError, HcRunParams, HcStreamItem, HcTerminal } from "../ports/hc.ts";
import type { Logger, TraceEvent } from "../ports/runtime.ts";
import { createHcClient, type HcClientDeps } from "./hc-client.ts";
import { HC_METHODS } from "./hc-methods.ts";
import { isHcError } from "./hc-rpc.ts";
import { fixture, methodOf, resultValidator } from "../../test/contract/schema.ts";

interface Rig {
  server: WireServer;
  clock: FakeClock;
  client: HcBackend;
  trace: TraceEvent[];
  warnings: string[];
  done(): Promise<void>;
}

async function rig(
  settings: Partial<HcClientDeps["settings"]> = {},
  callerTerminalId?: string,
): Promise<Rig> {
  const server = await WireServer.start();
  const clock = new FakeClock();
  const trace: TraceEvent[] = [];
  const warnings: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (m) => void warnings.push(m),
    error() {},
  };
  const client = createHcClient({
    endpoint: {
      socketPath: server.socketPath,
      source: "setting",
      ...(callerTerminalId ? { callerTerminalId } : {}),
    },
    env: { PELEGATE_TEST: "1" },
    clock,
    settings: { ...DEFAULTS.hc, ...settings },
    logger,
    trace: { emit: (e) => void trace.push(e) },
  });
  return {
    server,
    clock,
    client,
    trace,
    warnings,
    done: async () => {
      await client.close();
      await server.stop();
    },
  };
}

/** Wait until the earliest fake-clock timer is a reconnect backoff of exactly `ms` from now. */
const waitBackoff = (clock: FakeClock, ms: number) =>
  until(() => clock.nextDue() === clock.now() + ms, `a ${ms} ms backoff timer`);

const term = (address: string): HcTerminal => ({
  address,
  labels: {},
  argv: [],
  cwd: "/",
  state: "live",
  created_ms: 0,
});

const kind = (e: unknown) => (isHcError(e) ? e.kind : "not-an-HcError");

const RUN: HcRunParams = {
  argv: ["pi"],
  cwd: "/w",
  env: {},
  labels: { "pelegate.run": "r1" },
  outlive_parent: false,
  no_notify: true,
};

// ---------------------------------------------------------------- hello (S6)

test("hello asserts generation 1 and the method list, and is cached per connection", async () => {
  const r = await rig();
  try {
    const first = await r.client.hello();
    deepEqual(first.methods, [...HC_METHODS]);
    await r.client.hello();
    await r.client.serverStatus().catch(() => {});
    equal(r.server.count("hello"), 1);
  } finally {
    await r.done();
  }
});

test("hello rejects another generation with kind incompatible and the generation named", async () => {
  const r = await rig();
  try {
    r.server.on("hello", () => ({ ...HELLO_RESULT, generation: 2 }));
    await rejects(r.client.hello(), (e: unknown) => {
      const err = e as HcError;
      return (
        err.kind === "incompatible" &&
        /generation 2/.test(err.message) &&
        /needs generation 1/.test(err.message)
      );
    });
    // A failed hello is not cached: the next call asks again.
    r.server.on("hello", () => HELLO_RESULT);
    equal((await r.client.hello()).generation, 1);
  } finally {
    await r.done();
  }
});

test("hello names every missing method", async () => {
  const r = await rig();
  try {
    r.server.on("hello", () => ({
      ...HELLO_RESULT,
      methods: HELLO_RESULT.methods.filter(
        (m) => m !== "terminal.interrupt" && m !== "terminal.rm",
      ),
    }));
    await rejects(r.client.hello(), (e: unknown) => {
      const err = e as HcError;
      return (
        err.kind === "incompatible" &&
        /terminal\.interrupt/.test(err.message) &&
        /terminal\.rm/.test(err.message) &&
        !/terminal\.run/.test(err.message) &&
        /update hc/.test(err.message)
      );
    });
    // Every request goes through hello, so a missing method blocks calls too.
    r.server.on("terminal.list", () => ({ terminals: [], hidden_finished: 0 }));
    await rejects(r.client.list({}), (e: unknown) => kind(e) === "incompatible");
  } finally {
    await r.done();
  }
});

// ---------------------------------------------------------------- requests

test("get maps not_found to undefined and rethrows other errors", async () => {
  const r = await rig();
  try {
    r.server.on("terminal.get", (p) => {
      if (p.terminal === "t9") throw new Fault("not_found");
      if (p.terminal === "t8") throw new Fault("unavailable", "busy");
      return term(p.terminal);
    });
    equal(await r.client.get("t9"), undefined);
    equal((await r.client.get("t1"))?.address, "t1");
    await rejects(r.client.get("t8"), (e: unknown) => kind(e) === "unavailable");
    // Other methods keep not_found as an error.
    r.server.on("terminal.kill", () => {
      throw new Fault("not_found");
    });
    await rejects(r.client.kill("t9"), (e: unknown) => kind(e) === "not_found");
  } finally {
    await r.done();
  }
});

test("errors carry name, kind, method and hint; live rm says what to do", async () => {
  const r = await rig();
  try {
    r.server.on("terminal.rm", () => {
      throw new Fault("live", "terminal t1 is live", "kill it first");
    });
    await rejects(r.client.rm("t1"), (e: unknown) => {
      const err = e as HcError;
      return (
        err.name === "HcError" &&
        err.kind === "live" &&
        err.method === "terminal.rm" &&
        err.hint === "kill it first"
      );
    });
  } finally {
    await r.done();
  }
});

test("list passes all:true and label filters through unchanged", async () => {
  const r = await rig();
  try {
    r.server.on("terminal.list", () => ({ terminals: [term("t1")], hidden_finished: 2 }));
    const res = await r.client.list({ all: true, labels: { "pelegate.owner": "o1" } });
    equal(res.hidden_finished, 2);
    deepEqual(r.server.seen.find((s) => s.method === "terminal.list")!.params, {
      all: true,
      labels: { "pelegate.owner": "o1" },
    });
  } finally {
    await r.done();
  }
});

test("F9: caller accompanies parent on run, and on get, kill, rm and read, when the id is trusted", async () => {
  const r = await rig({}, "t7");
  try {
    r.server.on("terminal.run", () => term("t8"));
    r.server.on("terminal.get", () => term("t8"));
    r.server.on("terminal.kill", () => term("t8"));
    r.server.on("terminal.rm", () => ({ removed: "t8" }));
    r.server.on("terminal.read", () => ({ text: "", complete: true, how: "screen" }));
    r.server.on("terminal.label", () => term("t8"));
    await r.client.run({ ...RUN, parent: "t7" });
    await r.client.get("t8");
    await r.client.kill("t8");
    await r.client.rm("t8");
    await r.client.read("t8", { lines: 5 });
    await r.client.label("t8", { a: "b" });
    const params = (m: string) =>
      r.server.seen.find((s) => s.method === m)!.params as Record<string, unknown>;
    for (const m of [
      "terminal.run",
      "terminal.get",
      "terminal.kill",
      "terminal.rm",
      "terminal.read",
    ]) {
      equal(params(m).caller, "t7", m);
    }
    equal(params("terminal.run").parent, "t7");
    // label has no caller parameter in the schema.
    equal("caller" in params("terminal.label"), false);
  } finally {
    await r.done();
  }
});

test("F9 negative: with no trusted terminal id no caller is sent", async () => {
  const r = await rig();
  try {
    r.server.on("terminal.run", () => term("t8"));
    r.server.on("terminal.get", () => term("t8"));
    await r.client.run(RUN);
    await r.client.get("t8");
    for (const m of ["terminal.run", "terminal.get"]) {
      equal("caller" in (r.server.seen.find((s) => s.method === m)!.params as object), false, m);
    }
  } finally {
    await r.done();
  }
});

test("run sends the configured size unless the caller gave one", async () => {
  const r = await rig({ terminalCols: 90, terminalRows: 30 });
  try {
    r.server.on("terminal.run", () => term("t1"));
    await r.client.run(RUN);
    await r.client.run({ ...RUN, size: { cols: 10, rows: 5 } });
    const runs = r.server.seen
      .filter((s) => s.method === "terminal.run")
      .map((s) => (s.params as any).size);
    deepEqual(runs, [
      { cols: 90, rows: 30 },
      { cols: 10, rows: 5 },
    ]);
  } finally {
    await r.done();
  }
});

test("read surfaces complete:false and why", async () => {
  const r = await rig();
  try {
    r.server.on("terminal.read", () => ({
      text: "x",
      complete: false,
      how: "screen",
      why: "working",
    }));
    const res = await r.client.read("t1", {});
    equal(res.complete, false);
    equal(res.why, "working");
  } finally {
    await r.done();
  }
});

test("interrupt waits longer than hc watches: the deadline is callTimeoutMs plus the watch window", async () => {
  const r = await rig({ callTimeoutMs: 5000 });
  try {
    r.server.on("terminal.interrupt", () => NO_REPLY);
    const p = r.client.interrupt("t1", { timeout: 10 });
    const failure = rejects(p, (e: unknown) => kind(e) === "timeout");
    await until(() => r.server.count("terminal.interrupt") > 0);
    r.clock.advance(5000);
    equal(await settled(p), false, "still watching after callTimeoutMs");
    r.clock.advance(10000);
    await failure;
  } finally {
    await r.done();
  }
});

test("a request that times out leaves the connection usable", async () => {
  const r = await rig({ callTimeoutMs: 2000 });
  try {
    r.server.on("terminal.get", () => NO_REPLY);
    r.server.on("server.status", () => ({ pid: 1 }));
    const p = r.client.get("t1");
    const failure = rejects(
      p,
      (e: unknown) => kind(e) === "timeout" && (e as HcError).method === "terminal.get",
    );
    await until(() => r.server.count("terminal.get") > 0);
    r.clock.advance(2000);
    await failure;
    equal((await r.client.serverStatus()).pid, 1);
    equal(r.server.count("hello"), 1);
  } finally {
    await r.done();
  }
});

test("abort: an aborted signal rejects with kind aborted; a pre-aborted one sends nothing", async () => {
  const r = await rig();
  try {
    r.server.on("terminal.get", () => NO_REPLY);
    const ac = new AbortController();
    const p = r.client.get("t1", ac.signal);
    const failure = rejects(p, (e: unknown) => kind(e) === "aborted");
    await until(() => r.server.count("terminal.get") > 0);
    ac.abort();
    await failure;
    const pre = new AbortController();
    pre.abort();
    const before = r.server.seen.length;
    await rejects(r.client.get("t2", pre.signal), (e: unknown) => kind(e) === "aborted");
    equal(r.server.seen.length, before);
  } finally {
    await r.done();
  }
});

test("a dropped request connection reconnects on the next call and re-checks hello", async () => {
  const r = await rig();
  try {
    r.server.on("server.status", () => ({ pid: 1 }));
    await r.client.serverStatus();
    r.server.dropAll();
    await until(() => r.server.peers.size === 0, "peers gone");
    await settled(Promise.resolve(), 20); // let the client see the FIN
    equal((await r.client.serverStatus()).pid, 1);
    equal(r.server.count("hello"), 2);
  } finally {
    await r.done();
  }
});

test("hc not running: connect error names the socket and `hc server start`", async () => {
  const r = await rig();
  await r.server.stop();
  await rejects(r.client.hello(), (e: unknown) => {
    const err = e as HcError;
    return (
      err.kind === "connect" &&
      /hc server start/.test(err.message) &&
      err.message.includes(r.server.socketPath)
    );
  });
  await r.client.close();
});

test("A2: the client refuses a socket outside os.tmpdir() under PELEGATE_TEST=1", async () => {
  const client = createHcClient({
    endpoint: { socketPath: "/run/user/1000/herdr-core/default.sock", source: "runtime-dir" },
    env: { PELEGATE_TEST: "1" },
    clock: new FakeClock(),
    settings: DEFAULTS.hc,
  });
  await rejects(client.hello(), (e: unknown) => kind(e) === "guard");
  const sub: HcStreamItem[] = [];
  const s = client.subscribe({}, (i) => sub.push(i));
  await until(() => sub.length > 0, "disconnected item");
  equal(sub[0]!.kind, "disconnected");
  equal((sub[0] as any).error.kind, "guard");
  s.close();
  await client.close();
});

test("after close every call rejects with kind closed", async () => {
  const r = await rig();
  await r.client.close();
  await rejects(r.client.hello(), (e: unknown) => kind(e) === "closed");
  await r.client.close(); // idempotent
  await r.server.stop();
});

test("requests emit start and end trace events with the outcome", async () => {
  const r = await rig();
  try {
    r.server.on("server.status", () => ({ pid: 1 }));
    r.server.on("terminal.get", () => {
      throw new Fault("not_found");
    });
    await r.client.serverStatus();
    await r.client.get("t1");
    const ops = r.trace.filter((e) => e.op === "server.status").map((e) => [e.phase, e.outcome]);
    deepEqual(ops, [
      ["start", undefined],
      ["end", "ok"],
    ]);
    const get = r.trace.filter((e) => e.op === "terminal.get" && e.phase === "end");
    equal(get[0]!.outcome, "error");
    deepEqual(get[0]!.fields, { kind: "not_found" });
    ok(r.trace.every((e) => e.source === "hc"));
  } finally {
    await r.done();
  }
});

// ---------------------------------------------------------------- events

function collect(r: Rig, filter = {}): { items: HcStreamItem[]; close(): void } {
  const items: HcStreamItem[] = [];
  const sub = r.client.subscribe(filter, (i) => items.push(i));
  return { items, close: () => sub.close() };
}

const snapshotResult = (seq: number, ids: string[] = []) => ({ seq, terminals: ids.map(term) });

test("S3: subscribe uses its own connection and the first item is the initial snapshot; events follow in order", async () => {
  const r = await rig();
  try {
    r.server.on("events.subscribe", (_p, seen) => {
      // Events written in the same tick as the result must still arrive after the snapshot.
      setImmediate(() => {});
      r.server.notify(seen.peer, "event", { type: "created", terminal: "t2", seq: 5, data: {} });
      r.server.notify(seen.peer, "event", {
        type: "turn",
        terminal: "t2",
        seq: 6,
        data: { turn: 1 },
      });
      return snapshotResult(4, ["t1"]);
    });
    r.server.on("server.status", () => ({ pid: 1 }));
    const { items } = collect(r, { labels: { "pelegate.owner": "o1" } });
    await until(() => items.length === 3, "snapshot and two events");
    deepEqual(
      items.map((i) => i.kind),
      ["snapshot", "event", "event"],
    );
    const snap = items[0] as Extract<HcStreamItem, { kind: "snapshot" }>;
    deepEqual(
      [snap.reason, snap.seq, snap.terminals.map((t) => t.address)],
      ["initial", 4, ["t1"]],
    );
    deepEqual((items[1] as any).event.seq, 5);
    // The filter went to the event connection, and requests still work on the other one.
    deepEqual(r.server.seen.find((s) => s.method === "events.subscribe")!.params, {
      labels: { "pelegate.owner": "o1" },
    });
    equal((await r.client.serverStatus()).pid, 1);
    const requestPeer = r.server.seen.find((s) => s.method === "server.status")!.peer;
    equal(r.server.subscribers.includes(requestPeer), false);
    equal(r.server.subscribers.length, 1);
  } finally {
    await r.done();
  }
});

test("missed yields a fresh snapshot with reason missed", async () => {
  const r = await rig();
  try {
    r.server.on("events.subscribe", () => snapshotResult(1));
    const { items } = collect(r);
    await until(() => items.length === 1);
    r.server.notify(r.server.subscribers[0]!, "missed", snapshotResult(9, ["t3"]));
    await until(() => items.length === 2, "missed snapshot");
    const snap = items[1] as Extract<HcStreamItem, { kind: "snapshot" }>;
    deepEqual([snap.reason, snap.seq, snap.terminals.map((t) => t.address)], ["missed", 9, ["t3"]]);
    // Not treated as an event, and the connection stays up.
    equal(
      items.some((i) => i.kind === "event" || i.kind === "disconnected"),
      false,
    );
  } finally {
    await r.done();
  }
});

test("a malformed missed notification reconnects instead of delivering garbage", async () => {
  const r = await rig();
  try {
    r.server.on("events.subscribe", () => snapshotResult(1));
    const { items } = collect(r);
    await until(() => items.length === 1);
    r.server.notify(r.server.subscribers[0]!, "missed", { nope: true });
    await until(() => items.some((i) => i.kind === "disconnected"), "disconnected");
    equal((items.find((i) => i.kind === "disconnected") as any).error.kind, "protocol");
  } finally {
    await r.done();
  }
});

test("heartbeat loss: disconnected, then a reconnect snapshot after hc.eventReconnectMs", async () => {
  const r = await rig({ heartbeatGraceMs: 20000, eventReconnectMs: 1000 });
  try {
    r.server.on("events.subscribe", () => snapshotResult(1));
    const { items } = collect(r);
    await until(() => items.length === 1);
    // Heartbeats keep it alive across more than one grace period.
    for (let i = 0; i < 3; i++) {
      r.clock.advance(19999);
      r.server.notify(r.server.subscribers[0]!, "heartbeat", { seq: 1 });
      await until(() => true);
      await settled(Promise.resolve(), 5);
    }
    equal(items.length, 1, "no disconnect while heartbeats arrive");
    // Silence for the grace period.
    r.clock.advance(20000);
    await until(() => items.some((i) => i.kind === "disconnected"), "disconnected");
    const lapse = (items.find((i) => i.kind === "disconnected") as any).error as HcError;
    equal(lapse.kind, "timeout");
    ok(/hc\.heartbeatGraceMs/.test(lapse.message));
    equal(r.server.count("events.subscribe"), 1, "backoff not elapsed yet");
    await waitBackoff(r.clock, 1000);
    r.clock.advance(1000);
    await until(() => items.length === 3, "reconnect snapshot");
    const snap = items[2] as Extract<HcStreamItem, { kind: "snapshot" }>;
    equal(snap.reason, "reconnect");
    equal(r.server.count("events.subscribe"), 2);
  } finally {
    await r.done();
  }
});

test("a dropped event connection reconnects with doubling backoff capped at hc.eventReconnectMaxMs", async () => {
  const r = await rig({
    eventReconnectMs: 1000,
    eventReconnectMaxMs: 3000,
    heartbeatGraceMs: 600000,
  });
  try {
    let refuse = false;
    r.server.on("events.subscribe", (_p, seen) => {
      if (!refuse) return snapshotResult(1);
      seen.peer.socket.destroy();
      return NO_REPLY;
    });
    const { items } = collect(r);
    await until(() => items.length === 1);
    refuse = true;
    r.server.dropAll();
    await until(() => items.some((i) => i.kind === "disconnected"), "disconnected");
    equal(r.server.count("events.subscribe"), 1);
    const attempt = async (ms: number, expected: number) => {
      await waitBackoff(r.clock, ms);
      r.clock.advance(ms - 1);
      await settled(Promise.resolve(), 20);
      equal(
        r.server.count("events.subscribe"),
        expected - 1,
        `no attempt ${expected} before ${ms} ms`,
      );
      r.clock.advance(1);
      await until(() => r.server.count("events.subscribe") === expected, `attempt ${expected}`);
    };
    await attempt(1000, 2);
    await attempt(2000, 3);
    await attempt(3000, 4); // capped
    await attempt(3000, 5); // stays capped
    equal(items.filter((i) => i.kind === "disconnected").length, 1, "one disconnected per outage");
    // Recovery resets the backoff.
    refuse = false;
    await waitBackoff(r.clock, 3000);
    r.clock.advance(3000);
    await until(
      () => items.some((i) => i.kind === "snapshot" && i.reason === "reconnect"),
      "reconnect snapshot",
    );
    r.server.dropAll();
    await until(() => items.filter((i) => i.kind === "disconnected").length === 2, "second outage");
    refuse = true;
    await waitBackoff(r.clock, 1000);
    const n = r.server.count("events.subscribe");
    r.clock.advance(999);
    await settled(Promise.resolve(), 20);
    equal(r.server.count("events.subscribe"), n, "base delay again, not the cap");
    r.clock.advance(1);
    await until(() => r.server.count("events.subscribe") === n + 1);
  } finally {
    await r.done();
  }
});

test("hc not running at subscribe: one disconnected item, then retries until it comes back", async () => {
  const r = await rig({ eventReconnectMs: 1000 });
  try {
    r.server.on("hello", () => {
      throw new Fault("unavailable", "starting");
    });
    const { items } = collect(r);
    await until(() => items.some((i) => i.kind === "disconnected"), "disconnected");
    equal((items[0] as any).error.kind, "unavailable");
    r.server.on("hello", () => HELLO_RESULT);
    r.server.on("events.subscribe", () => snapshotResult(2, ["t1"]));
    await waitBackoff(r.clock, 1000);
    r.clock.advance(1000);
    await until(() => items.some((i) => i.kind === "snapshot"), "snapshot");
    // Never connected before, so this is still the initial snapshot.
    equal((items.find((i) => i.kind === "snapshot") as any).reason, "initial");
  } finally {
    await r.done();
  }
});

test("close stops delivery and closes the event connection; client.close closes the rest", async () => {
  const r = await rig();
  try {
    r.server.on("events.subscribe", () => snapshotResult(1));
    const a = collect(r);
    const b = collect(r);
    await until(() => a.items.length === 1 && b.items.length === 1);
    equal(r.server.subscribers.length, 2);
    a.close();
    a.close(); // idempotent
    await until(() => r.server.subscribers.length === 1, "one event connection left");
    const peers = [...r.server.subscribers];
    r.server.notify(peers[0]!, "event", { type: "created", terminal: "t1", seq: 2, data: {} });
    await until(() => b.items.length === 2);
    equal(a.items.length, 1, "closed subscription gets nothing more");
    await r.client.close();
    await until(() => r.server.subscribers.length === 0, "all event connections closed");
    equal(r.clock.pending, 0, "no timer left behind");
    equal(b.items.length, 2, "no disconnected item after an intentional close");
  } finally {
    await r.done();
  }
});

test("a throwing listener is logged and dropped, and the stream keeps going", async () => {
  const r = await rig();
  try {
    r.server.on("events.subscribe", () => snapshotResult(1));
    let n = 0;
    r.client.subscribe({}, () => {
      n++;
      throw new Error("listener bug");
    });
    await until(() => n === 1);
    r.server.notify(r.server.subscribers[0]!, "event", {
      type: "created",
      terminal: "t1",
      seq: 2,
      data: {},
    });
    await until(() => n === 2, "second item despite the throw");
    ok(r.warnings.length >= 2);
  } finally {
    await r.done();
  }
});

test("subscribe on a closed client reports a closed error item", async () => {
  const r = await rig();
  await r.client.close();
  const items: HcStreamItem[] = [];
  r.client.subscribe({}, (i) => items.push(i));
  await until(() => items.length === 1);
  equal((items[0] as any).error.kind, "closed");
  await r.server.stop();
});

for (const [factor, delays] of [
  [3, [1000, 3000, 9000]],
  [1, [1000, 1000, 1000]],
] as const) {
  test(`hc.eventReconnectBackoffFactor ${factor} sets the delays ${delays.join(", ")}`, async () => {
    const r = await rig({
      eventReconnectMs: 1000,
      eventReconnectMaxMs: 600000,
      eventReconnectBackoffFactor: factor,
      heartbeatGraceMs: 600000,
    });
    try {
      let refuse = false;
      r.server.on("events.subscribe", (_p, seen) => {
        if (!refuse) return snapshotResult(1);
        seen.peer.socket.destroy();
        return NO_REPLY;
      });
      const { items } = collect(r);
      await until(() => items.length === 1);
      refuse = true;
      r.server.dropAll();
      let expected = 1;
      for (const ms of delays) {
        await waitBackoff(r.clock, ms);
        r.clock.advance(ms - 1);
        await settled(Promise.resolve(), 20);
        equal(r.server.count("events.subscribe"), expected, `no retry before ${ms} ms`);
        r.clock.advance(1);
        expected++;
        await until(() => r.server.count("events.subscribe") === expected, `attempt ${expected}`);
      }
    } finally {
      await r.done();
    }
  });
}

// ---- result shape check against the vendored hc contract fixture ---------------------------

/** The smallest value the fixture schema allows: required properties only, zero-ish leaves. */
function minimalOf(schema: any, root: { components: { schemas: Record<string, any> } }): unknown {
  if (schema.$ref)
    return minimalOf(root.components.schemas[String(schema.$ref).split("/").pop()!], root);
  if (schema.type === "string") return "x";
  if (schema.type === "integer" || schema.type === "number") return schema.minimum ?? 0;
  if (schema.type === "boolean") return false;
  if (schema.type === "array") return [];
  const out: Record<string, unknown> = {};
  for (const k of schema.required ?? []) out[k] = minimalOf(schema.properties[k], root);
  return out;
}

test("the shape check accepts the minimal fixture-valid result of every method", async () => {
  const methods = [
    "server.status",
    "terminal.run",
    "terminal.get",
    "terminal.kill",
    "terminal.label",
    "terminal.list",
    "terminal.rm",
    "terminal.read",
    "terminal.interrupt",
    "events.subscribe",
  ] as const;
  const calls: Record<(typeof methods)[number], (c: HcBackend) => Promise<unknown>> = {
    "server.status": (c) => c.serverStatus(),
    "terminal.run": (c) => c.run({ argv: ["pi"], cwd: "/w", env: {}, labels: {} } as HcRunParams),
    "terminal.get": (c) => c.get("t1"),
    "terminal.kill": (c) => c.kill("t1"),
    "terminal.label": (c) => c.label("t1", {}),
    "terminal.list": (c) => c.list({}),
    "terminal.rm": (c) => c.rm("t1"),
    "terminal.read": (c) => c.read("t1", {}),
    "terminal.interrupt": (c) => c.interrupt("t1", {}),
    "events.subscribe": (c) =>
      new Promise((resolve) => {
        const sub = c.subscribe({}, (item) => {
          sub.close();
          resolve(item);
        });
      }),
  };
  for (const method of methods) {
    const r = await rig();
    try {
      const value = minimalOf(methodOf(method).result.schema, fixture);
      ok(resultValidator(method)(value), `${method}: generated sample is not fixture-valid`);
      r.server.on(method, () => value);
      await calls[method](r.client);
    } finally {
      await r.done();
    }
  }
});

test("the shape check rejects a server.status reply missing the fixture-required pid", async () => {
  const r = await rig();
  try {
    r.server.on("server.status", () => ({}));
    await rejects(r.client.serverStatus(), /server\.status without a valid "pid"/);
  } finally {
    await r.done();
  }
});
