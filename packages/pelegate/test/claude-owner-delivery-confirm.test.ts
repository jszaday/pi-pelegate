// What a Claude Code owner's prompt confirms is not delivered again, and a session without the turn
// hooks deletes what it has written (#452). The world is
// test/support/owner-delivery.ts; the cases of a killed hook are in the other
// claude-owner-delivery*.test.ts files, so that no file nears the limit on a test file.

import assert from "node:assert/strict";
import test from "node:test";
import { ownerWorld } from "./support/owner-delivery.ts";

test("a printed text stays until a prompt confirms it, then its peer message is marked processed", async (t) => {
  const x = await ownerWorld(t);
  x.hooksSeen();
  x.notice("agent finished");
  await x.message("use tabs");
  const woken = await x.hook("rewake");
  assert.match(woken.stderr, /use tabs\n[\s\S]*agent finished/);
  assert.ok(
    x.wake.has(() => true),
    "kept until it is confirmed",
  );
  assert.equal(x.processed(), false);
  const prompt = await x.hook("prompt", { prompt: woken.stderr });
  assert.deepEqual([prompt.code, prompt.stdout, prompt.stderr], [0, "", ""]);
  assert.equal(
    x.wake.has(() => true),
    false,
  );
  x.age();
  const next = await x.hook("rewake");
  assert.equal(next.code, 0, `nothing is repeated: ${next.stderr}`);
  assert.equal(x.processed(), true, "the watch after the confirmation saves the mark");
});

test("control: a session without the turn hooks deletes a written text and never repeats it", async (t) => {
  const x = await ownerWorld(t);
  x.notice("agent finished");
  await x.message("use tabs");
  assert.match((await x.hook("rewake")).stderr, /use tabs\n[\s\S]*agent finished/);
  assert.equal(
    x.wake.has(() => true),
    false,
  );
  x.age();
  assert.equal((await x.hook("rewake")).code, 0);
  assert.equal(x.processed(), true);
});

test("a watch registered with the turn hooks keeps its first text until the first prompt", async (t) => {
  const x = await ownerWorld(t);
  x.notice("agent finished");
  const woken = await x.hook("rewake", { source: "startup" }, undefined, {
    PELEGATE_TURN_HOOKS: "1",
  });
  assert.match(woken.stderr, /agent finished/);
  assert.ok(
    x.wake.has(() => true),
    "kept, although neither turn hook has run yet",
  );
  await x.hook("prompt", { prompt: woken.stderr });
  assert.equal(
    x.wake.has(() => true),
    false,
  );
});
