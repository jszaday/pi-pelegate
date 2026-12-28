import assert from "node:assert/strict";
import test from "node:test";
import type { HcRunParams, HcStreamItem } from "../../src/ports/hc.ts";
import { FakeHc } from "./fake-hc.ts";

const base: HcRunParams = {
  argv: ["pi"],
  cwd: "/w",
  env: {},
  labels: {},
  outlive_parent: false,
  no_notify: true,
};

const tick = () => Promise.resolve();

test("run, get, label (empty value removes), list filters and hides finished", async () => {
  const fake = new FakeHc();
  const a = await fake.run({ ...base, labels: { k: "1", x: "y" } });
  const b = await fake.run({ ...base, labels: { k: "2" } });
  assert.deepEqual(a.labels, { k: "1", x: "y" });
  assert.equal((await fake.label(a.address, { x: "", z: "3" })).labels.x, undefined);
  assert.equal((await fake.get(a.address))?.labels.z, "3");
  assert.equal(await fake.get("t99"), undefined);
  await fake.kill(b.address);
  const live = await fake.list({});
  assert.deepEqual(
    live.terminals.map((t) => t.address),
    [a.address],
  );
  assert.equal(live.hidden_finished, 1);
  const all = await fake.list({ all: true, labels: { k: "2" } });
  assert.deepEqual(
    all.terminals.map((t) => t.address),
    [b.address],
  );
  assert.equal(all.hidden_finished, 0);
});

test("kill cascades to non-outliving children; outliving children keep a stale parent", async () => {
  const fake = new FakeHc();
  const owner = await fake.run(base);
  const dies = await fake.run({ ...base, parent: owner.address });
  const lives = await fake.run({ ...base, parent: owner.address, outlive_parent: true });
  const killed = await fake.kill(owner.address);
  assert.equal(killed.state, "finished");
  assert.equal(killed.reason, "killed");
  assert.equal(fake.peek(dies.address)?.state, "finished");
  assert.equal(fake.peek(dies.address)?.reason, "killed");
  assert.equal(fake.peek(lives.address)?.state, "live");
  await fake.rm(owner.address);
  assert.equal(await fake.get(owner.address), undefined);
  assert.equal((await fake.get(lives.address))?.parent, owner.address, "stale parent pointer");
  // Negative control: the cascade is real, not a no-op: the survivor is not finished.
  assert.notEqual(fake.peek(lives.address)?.state, "finished");
});

test("kill on a finished terminal is a no-op returning the record", async () => {
  const fake = new FakeHc();
  const t = await fake.run(base);
  const first = await fake.kill(t.address);
  const second = await fake.kill(t.address);
  assert.deepEqual(second, first);
});

test("rm rejects with kind live while running, succeeds after kill, then not_found", async () => {
  const fake = new FakeHc();
  const t = await fake.run(base);
  await assert.rejects(
    fake.rm(t.address),
    (e: any) => e.name === "HcError" && e.kind === "live" && e.hint === "kill it first",
  );
  await fake.kill(t.address);
  assert.deepEqual(await fake.rm(t.address), { removed: t.address });
  await assert.rejects(fake.rm(t.address), (e: any) => e.kind === "not_found");
  await assert.rejects(
    fake.kill(t.address),
    (e: any) => e.kind === "not_found" && /list terminals/.test(e.message),
  );
});

test("interrupt: pi stops on esc and stays live; plain exits on ctrl+c", async () => {
  const fake = new FakeHc();
  const pi = await fake.run(base);
  fake.setStatus(pi.address, { state: "working" });
  assert.deepEqual(await fake.interrupt(pi.address, {}), { key: "esc", outcome: "stopped" });
  assert.equal(fake.peek(pi.address)?.state, "live");
  assert.equal(fake.peek(pi.address)?.status?.state, "idle");
  const sh = await fake.run({ ...base, argv: ["/bin/sh"] });
  assert.deepEqual(await fake.interrupt(sh.address, {}), { key: "ctrl+c", outcome: "exited" });
  assert.equal(fake.peek(sh.address)?.state, "finished");
  await assert.rejects(fake.interrupt(sh.address, {}), (e: any) => e.kind === "finished");
  fake.setProgram(pi.address, "stuck");
  assert.equal((await fake.interrupt(pi.address, {})).outcome, "still_working");
});

test("status, turn and read text with complete", async () => {
  const fake = new FakeHc();
  const t = await fake.run(base);
  fake.setStatus(t.address, { state: "working", app: "pi" });
  fake.bumpTurn(t.address);
  const rec = fake.peek(t.address)!;
  assert.equal(rec.status?.state, "working");
  assert.equal(rec.turn, 1);
  assert.ok(typeof rec.status_ms === "number");
  fake.setReadText(t.address, "a\nb\nc", { complete: false, why: "working" });
  assert.deepEqual(await fake.read(t.address, {}), {
    text: "a\nb\nc",
    complete: false,
    how: "screen",
    why: "working",
  });
  fake.setReadText(t.address, "a\nb\nc", { screenRows: 1 });
  assert.equal((await fake.read(t.address, {})).text, "c", "no lines: the screen only");
  assert.equal((await fake.read(t.address, { lines: 0 })).text, "c");
  assert.equal((await fake.read(t.address, { lines: 1 })).text, "b\nc");
});

test("injected failures: once then recovers; always until cleared; others unaffected", async () => {
  const fake = new FakeHc();
  fake.failOnce("terminal.run", { kind: "spawn_failed" });
  await assert.rejects(
    fake.run(base),
    (e: any) => e.kind === "spawn_failed" && e.method === "terminal.run",
  );
  const t = await fake.run(base);
  fake.failAlways("terminal.kill", {
    kind: "unavailable",
    message: "hc down; run `hc server start`",
  });
  await assert.rejects(fake.kill(t.address), /hc server start/);
  await assert.rejects(fake.kill(t.address), /hc server start/);
  assert.equal(fake.peek(t.address)?.state, "live", "failed kill changes nothing");
  assert.equal((await fake.get(t.address))?.state, "live");
  fake.clearFailures("terminal.kill");
  assert.equal((await fake.kill(t.address)).state, "finished");
  // An injected not_found on get is an error, not "removed".
  fake.failOnce("terminal.get", { kind: "not_found" });
  await assert.rejects(fake.get(t.address));
});

test("calls are logged with wire method and params; aborted and closed calls reject", async () => {
  const fake = new FakeHc();
  const t = await fake.run(base);
  await fake.get(t.address);
  assert.deepEqual(
    fake.calls.map((c) => c.method),
    ["terminal.run", "terminal.get"],
  );
  assert.deepEqual(fake.callsTo("terminal.get")[0]!.params, { terminal: t.address });
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(fake.get(t.address, ctl.signal), (e: any) => e.kind === "aborted");
  await fake.close();
  await assert.rejects(fake.get(t.address), (e: any) => e.kind === "closed");
});

test("hello lists the fixture's methods; unknown parent and empty argv are rejected", async () => {
  const fake = new FakeHc();
  const hello = await fake.hello();
  assert.equal(hello.generation, 1);
  assert.ok(hello.methods.includes("terminal.run") && hello.methods.includes("events.subscribe"));
  await assert.rejects(fake.run({ ...base, parent: "t42" }), (e: any) => e.kind === "not_found");
  await assert.rejects(fake.run({ ...base, argv: [] }), (e: any) => e.kind === "invalid_params");
  assert.deepEqual(await fake.serverStatus().then((s) => [s.live, s.finished]), [0, 0]);
});

test("subscribe: initial snapshot, filtered events, missed, disconnect and reconnect", async () => {
  const fake = new FakeHc();
  const mine = await fake.run({ ...base, labels: { r: "1" } });
  await fake.run({ ...base, labels: { r: "2" } });
  const items: HcStreamItem[] = [];
  const sub = fake.subscribe({ labels: { r: "1" } }, (i) => items.push(i));
  assert.equal(items.length, 0, "snapshot arrives after subscribe returns");
  await tick();
  assert.equal(items[0]?.kind === "snapshot" && items[0].reason, "initial");
  assert.deepEqual(items[0]?.kind === "snapshot" && items[0].terminals.map((t) => t.address), [
    mine.address,
  ]);

  fake.setStatus(mine.address, { state: "working" });
  fake.bumpTurn(mine.address);
  const other = [...(await fake.list({ labels: { r: "2" } })).terminals][0]!;
  fake.setStatus(other.address, { state: "idle" });
  const types = items.filter((i) => i.kind === "event").map((i) => (i as any).event.type);
  assert.deepEqual(types, ["status", "turn"], "the r=2 terminal's event is filtered out");

  fake.injectMissed();
  assert.equal((items.at(-1) as any).reason, "missed");

  fake.disconnect();
  assert.equal(items.at(-1)?.kind, "disconnected");
  const before = items.length;
  fake.setStatus(mine.address, { state: "idle" });
  assert.equal(items.length, before, "events during a disconnect are lost");
  fake.reconnect();
  const snap = items.at(-1) as any;
  assert.equal(snap.reason, "reconnect");
  assert.equal(snap.terminals[0].status.state, "idle", "the snapshot carries what was missed");

  fake.emit({ type: "title", terminal: mine.address, data: { title: "x" } });
  assert.equal((items.at(-1) as any).event.type, "title");
  sub.close();
  sub.close();
  const n = items.length;
  fake.setStatus(mine.address, { state: "working" });
  assert.equal(items.length, n, "closed subscription receives nothing");
});

test("finished and removed events reach subscribers", async () => {
  const fake = new FakeHc();
  const t = await fake.run(base);
  const events: any[] = [];
  fake.subscribe({ terminal: t.address }, (i) => i.kind === "event" && events.push(i.event));
  await fake.kill(t.address);
  await fake.rm(t.address);
  assert.deepEqual(
    events.map((e) => e.type),
    ["finished", "removed"],
  );
  assert.equal(events[0].data.reason, "killed");
  assert.ok(events[1].seq > events[0].seq);
});
