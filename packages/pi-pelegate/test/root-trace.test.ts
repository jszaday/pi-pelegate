// Recording in the pi composition roots (docs/design-trace.md, #482): off leaves nothing behind, on gives
// each session a recorder that its services and its hc client share, a child follows its owner, and the
// owner's retention deletes the files when recording is off again.

import assert from "node:assert/strict";
import { existsSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { TraceSink } from "@jszaday/pelegate/ports/trace";
import { DEFAULTS } from "@jszaday/pelegate/settings/schema";
import { CapturingLogger } from "@jszaday/pelegate/testing/service-harness";
import { NotifierSlot, openSession } from "../src/runtime/owner-root.ts";
import { FakePiHost } from "./support/fake-pi.ts";
import { rootWorld, type RootWorld } from "./support/root-world.ts";
import { traced } from "./support/trace-hc.ts";

const ON = { trace: { enabled: true } };

const roles = (files: ReturnType<ReturnType<typeof traced>["files"]>) =>
  files.map(({ file }) => file.head.role).sort();

async function delegate(world: RootWorld) {
  world.writeDefinition("poet", {});
  world.script = (child) => child.reply("done");
  const owner = await world.startOwner();
  const out = await world.drive(
    owner.pi.callTool("delegate_agent", { definition: "poet", task: "go" }),
  );
  assert.equal(out.isError, false, out.text);
  return owner;
}

test("off, neither root records: no sink for the hc client and no trace directory", async (t) => {
  const world = rootWorld(t);
  const trace = traced(world);
  await delegate(world);
  await world.shutdownAll();
  assert.deepEqual(trace.sinks, [undefined, undefined]);
  assert.equal(existsSync(trace.root), false);
});

test("on, owner and child record, and the services report to the sink of the hc client", async (t) => {
  const world = rootWorld(t);
  world.writeSettings(ON);
  const trace = traced(world);
  await delegate(world);
  await world.shutdownAll();
  assert.equal(trace.sinks.filter((sink) => sink !== undefined).length, 2);
  const files = trace.files();
  assert.deepEqual(roles(files), ["child", "owner"]);
  const ops = (role: string) =>
    files.find(({ file }) => file.head.role === role)!.file.operations.map((o) => o.op);
  assert.ok(ops("owner").includes("delegation.delegate"));
  assert.ok(ops("child").includes("child-runtime.start"));
  const child = world.processes.find((p) => p.role === "child")!;
  const { head } = files.find(({ file }) => file.head.role === "child")!.file;
  assert.deepEqual(
    [head.run, head.depth, head.terminal],
    [child.env.PELEGATE_RUN_ID, 1, child.terminal],
  );
});

test("a child follows its owner: its own settings that say on, or off, do not count", async (t) => {
  for (const [ownerOn, expected] of [
    [false, []],
    [true, ["child", "owner"]],
  ] as const) {
    const world = rootWorld(t);
    const trace = traced(world);
    world.writeSettings({ trace: { enabled: ownerOn } });
    // Written after the owner has read its settings and before the child starts.
    world.beforeStart = (process) => {
      if (process.role === "child") world.writeSettings({ trace: { enabled: !ownerOn } });
    };
    await delegate(world);
    await world.shutdownAll();
    assert.equal(existsSync(trace.root), ownerOn);
    assert.deepEqual(ownerOn ? roles(trace.files()) : [], expected);
  }
});

test("a reload closes the recorder, and the new session of the process gets one of its own", async (t) => {
  const world = rootWorld(t);
  world.writeSettings(ON);
  const trace = traced(world);
  const owner = await world.startOwner();
  await world.reload(owner);
  assert.equal(trace.files().length, 2);
  assert.equal(new Set(trace.files().map(({ id }) => id.process)).size, 2);
  const [first, second] = trace.sinks as [TraceSink, TraceSink];
  assert.notEqual(first, second);
  const count = () => trace.files().reduce((n, { file }) => n + file.operations.length, 0);
  await world.shutdownAll();
  const before = count();
  for (const sink of [first, second]) sink.start("peers.list").end("ok");
  world.clock.advance(DEFAULTS.trace.flushMs);
  await world.settle();
  assert.equal(count(), before, "a closed recorder records nothing");
});

test("a session that cannot build its hc client records all the same", async (t) => {
  const world = rootWorld(t);
  world.writeSettings(ON);
  const trace = traced(world);
  world.makeView = () => {
    throw new Error("no client");
  };
  await world.startOwner();
  assert.equal(trace.files().length, 1);
  await world.shutdownAll();
});

test("openSession closes the recorder it opened when a later step throws", (t) => {
  const world = rootWorld(t);
  world.writeSettings(ON);
  const trace = traced(world);
  let sink: TraceSink | undefined;
  const pi = new FakePiHost({ sessionId: "s", cwd: world.workDir });
  const deps = {
    ...world.deps({ HC_TERMINAL_SOCKET: world.socket }, [], new CapturingLogger(), []),
    hcClient: (input: { trace?: TraceSink }) => {
      sink = input.trace;
      throw new Error("no client");
    },
  };
  const slot = new NotifierSlot(pi, deps);
  const take = slot.take.bind(slot);
  slot.take = () => {
    const taken = take();
    taken.notifier.alert = () => {
      throw new Error("no screen");
    };
    return taken;
  };
  assert.throws(() => openSession(slot, deps, pi.ctx as never, {}), /no screen/);
  assert.equal(trace.files().length, 1, "it was opened");
  assert.ok(sink);
  const timers = world.clock.pending;
  sink.start("peers.list");
  assert.equal(world.clock.pending, timers, "a closed recorder arms no timer");
});

test("switched off after having been on, retention deletes the live files once they are old", async (t) => {
  const world = rootWorld(t);
  world.writeSettings(ON);
  const trace = traced(world);
  const owner = await world.startOwner();
  await owner.pi.shutdown();
  const [name] = readdirSync(trace.live);
  world.writeSettings({ trace: { enabled: false } });
  const age = (ms: number) => {
    const at = (world.clock.now() - ms) / 1000;
    utimesSync(join(trace.live, name!), at, at);
  };
  age(DEFAULTS.trace.maxAgeMs - 2 * DEFAULTS.mailbox.gcIntervalMs);
  world.stepMs = 60_000;
  const next = await world.startOwner();
  await world.settle();
  assert.deepEqual(readdirSync(trace.live), [name], "not old yet, and nothing new");
  await world.until(() => readdirSync(trace.live).length === 0);
  await next.pi.shutdown();
});
