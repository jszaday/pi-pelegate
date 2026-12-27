// A Claude Code owner's hook killed (SIGKILL) before any of its text reaches stderr must leave it
// for the next one (#452). The world is
// test/support/owner-delivery.ts; the two halves are separate files so that neither nears the limit
// on a test file.

import assert from "node:assert/strict";
import test from "node:test";
import { ownerWorld } from "./support/owner-delivery.ts";

for (const [source, registered] of [
  ["notice", false],
  ["notice", true],
  ["message", false],
  ["message", true],
] as const) {
  const how = registered ? "with the turn hooks" : "without the turn hooks";
  test(`a hook killed before it writes a queued ${source} leaves it for the next hook, ${how}`, async (t) => {
    const x = await ownerWorld(t);
    if (registered) x.hooksSeen();
    await x[source]("use tabs");
    const killed = await x.hook("rewake", {}, "write");
    assert.equal(killed.signal, "SIGKILL", `setup: killed at the write: ${killed.stderr}`);
    assert.doesNotMatch(killed.stderr, /use tabs/, "setup: nothing was written");
    assert.equal(x.processed(), false, "a text that did not arrive is not marked processed");
    x.age();
    const next = await x.hook("rewake");
    assert.equal(next.code, 2, next.stderr);
    assert.match(next.stderr, /use tabs/);
  });
}

test("a hook deletes a written text only after stderr has drained", async (t) => {
  const x = await ownerWorld(t);
  x.notice("agent finished");
  const killed = await x.hook("rewake", {}, "drain");
  assert.equal(killed.signal, "SIGKILL", `setup: killed at the drain: ${killed.stderr}`);
  assert.match(killed.stderr, /agent finished/, "setup: the text was written");
  assert.ok(
    x.wake.has(() => true),
    "kept until the drain is over",
  );
});
