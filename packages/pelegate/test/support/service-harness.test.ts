import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { agentState } from "./store-fixtures.ts";
import {
  childIdentity,
  ownerIdentity,
  RecordingNotifier,
  ScriptedChildSession,
  serviceWorld,
} from "./service-harness.ts";

test("world wires the real stores on a temp dir and cleans it up", () => {
  const w = serviceWorld();
  const box = w.store.locate(w.identity.scopeId, "w");
  w.store.claim(box)();
  w.store.writeState(box, agentState({ scopeId: w.identity.scopeId }));
  assert.equal(w.store.scan(w.identity.scopeId).entries.length, 1);
  assert.equal(w.deps.clock, w.clock);
  assert.ok(existsSync(w.dir));
  w.cleanup();
  assert.equal(existsSync(w.dir), false);
});

test("worlds are isolated from each other", () => {
  const a = serviceWorld();
  const b = serviceWorld();
  try {
    assert.notEqual(a.dir, b.dir);
    a.logger.info("x");
    assert.equal(b.logger.lines.length, 0);
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

test("identity factories: owner has no child contract, child has one", () => {
  assert.equal(ownerIdentity().child, undefined);
  assert.equal(childIdentity({}, { label: "x" }).child?.label, "x");
  assert.equal(childIdentity().role, "child");
});

test("scripted child session records injections, entries and fires settled until unsubscribed", () => {
  const s = new ScriptedChildSession();
  const seen: boolean[] = [];
  const off = s.onSettled((i) => seen.push(i.aborted));
  s.sendUserMessage("a", "steer");
  s.appendEntry("c", { n: 1 });
  s.idle = false;
  s.settle({ aborted: true });
  assert.deepEqual(s.injections, [{ text: "a", mode: "steer" }]);
  assert.deepEqual(s.entries, [{ customType: "c", data: { n: 1 } }]);
  assert.deepEqual(seen, [true]);
  assert.equal(s.isIdle(), true);
  assert.equal(s.model()?.id, "test-model");
  off();
  s.settle();
  assert.deepEqual(seen, [true], "unsubscribed listener is not called");
});

test("recording notifier keeps deliveries and can simulate pi rejecting", () => {
  const n = new RecordingNotifier();
  n.deliver({ kind: "result", content: "c" });
  assert.equal(n.delivered.length, 1);
  n.failDeliveryWith = new Error("pi rejected");
  assert.throws(() => n.deliver({ kind: "result", content: "d" }), /pi rejected/);
  assert.equal(n.delivered.length, 1);
});
