// A Claude Code owner's hook keeps a written text until stderr has drained, so that a kill at that
// point cannot lose it (#452). The world is test/support/owner-delivery.ts.

import assert from "node:assert/strict";
import test from "node:test";
import { ownerWorld } from "./support/owner-delivery.ts";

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
