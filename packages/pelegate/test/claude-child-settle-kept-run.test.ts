// A held result or turn, and a run kept for an unsent interrupt: each is handed back at most once,
// and later turns and requests are answered by their own (#453).

import assert from "node:assert/strict";
import test from "node:test";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { waitFor } from "./support/wait.ts";
import {
  SESSION,
  fixture,
  kill,
  passes,
  endedAndInterrupted,
  failSends,
} from "./support/claude-child-settle-durability.ts";

test("a held result: the server dies, and the turn that takes the waiting text ends it", async (t) => {
  const f = await fixture(t);
  const server = await f.spawnServer("after-remove");
  await f.take();
  f.queues.injections.append({
    text: "one more",
    mode: "steer",
    at: f.w.clock.now(),
  });
  // A settle recorded although a text is queued, as after Claude Code's Stop block limit.
  f.queues.settled.append({
    sessionId: SESSION,
    finalText: "too early",
    stopHookActive: false,
    at: f.w.clock.now(),
  });
  await f.died(server);
  assert.deepEqual(f.results(), [], "setup: held");
  const child = await f.restart();
  await f.take();
  await f.stop("after the text");
  await f.drain(child);
  assert.deepEqual(f.results(), ["after the text"]);
  assert.deepEqual(f.messages(), []);
});

test("a held turn replayed after a restart does not replace the later turn", async (t) => {
  const f = await fixture(t);
  await kill(await f.spawnServer());
  await f.take();
  await f.stop("superseded");
  // A later turn starts before any server has handled the first one.
  f.queues.marks.noteTurnStarted(f.w.clock.now() + 1);
  const child = await f.restart();
  await f.drain(child);
  assert.deepEqual(f.results(), []);
  await f.stop("the later answer");
  await f.drain(child);
  assert.deepEqual(f.results(), ["the later answer"]);
});

/** A finished turn whose result is held, for a text still queued; returns how to lift the hold. */
async function heldReport(
  f: Awaited<ReturnType<typeof fixture>>,
  child: ReturnType<typeof f.open>,
) {
  await f.take();
  await f.stop("the report");
  // Queued after the Stop hook ran, which would otherwise hand it to the turn itself.
  f.queues.injections.append({
    text: "one more",
    mode: "steer",
    at: f.w.clock.now(),
  });
  const event = f.queues.settled.list()[0]!.name;
  await f.drain(child);
  assert.deepEqual(f.results(), [], "setup: held");
  return {
    id: event.slice(event.indexOf("-") + 1, event.lastIndexOf(".")),
    lift: () => {
      for (const entry of f.queues.injections.list()) f.queues.injections.remove(entry.name);
    },
  };
}

const resultIds = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.w.store.list(f.mailbox, ["result"]).map((s) => s.record.id);

test("a held result's event is not kept, so the later turn ends the request", async (t) => {
  const f = await fixture(t);
  const child = await f.restart();
  const held = await heldReport(f, child);
  await f.take();
  await f.stop("the later answer");
  await f.drain(child);
  assert.deepEqual(f.results(), ["the later answer"]);
  assert.notEqual(resultIds(f)[0], held.id);
});

test("a held report is handed back once after a later interrupt cannot be sent", async (t) => {
  const f = await fixture(t);
  const child = await f.restart();
  const held = await heldReport(f, child);
  held.lift();
  failSends(t);
  await f.interrupt("do this instead");
  await passes(f, child, f.w.settings.mailbox.resultWriteMaxAttempts + 2);
  assert.deepEqual(f.results(), ["the report"]);
  assert.deepEqual(resultIds(f), [held.id]);
  assert.equal(f.messages().length, 1);
  assert.match(f.messages()[0]!, /interrupt was not applied/);
  await child.close();
  const next = await f.restart();
  await passes(f, next, 3);
  assert.deepEqual(f.results(), ["the report"]);
  assert.equal(f.messages().length, 1);
});

test("two interrupts that cannot be sent hand back a held report once", async (t) => {
  const f = await fixture(t);
  const child = await f.restart();
  const held = await heldReport(f, child);
  failSends(t);
  const attempts = f.w.settings.mailbox.resultWriteMaxAttempts + 2;
  await f.interrupt("do this instead");
  await passes(f, child, attempts);
  assert.deepEqual(f.results(), [], "setup: still held after the first one");
  held.lift();
  await f.interrupt("no, do that");
  await passes(f, child, attempts);
  assert.deepEqual(f.results(), ["the report"]);
  assert.deepEqual(resultIds(f), [held.id]);
});

test("a new request after a kept run is answered by its own turn", async (t) => {
  const f = await fixture(t);
  await endedAndInterrupted(f);
  const recover = failSends(t);
  const child = await f.restart();
  await passes(f, child, f.w.settings.mailbox.resultWriteMaxAttempts + 2);
  assert.deepEqual(f.results(), ["the answer"], "setup: the run stayed kept and was handed back");
  recover();
  await f.append(f.w.ids.uuid(), "second task");
  await child.runtime.poll();
  await f.take();
  await f.stop("second answer");
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer", "second answer"]);
});

test("a kept run stays kept when handling its settle again finds another interrupt", async (t) => {
  const f = await fixture(t);
  await endedAndInterrupted(f);
  failSends(t);
  // The first interrupt's notice is written before the run's settle is handled again. It is held
  // until a second interrupt has arrived, which that handling then finds.
  const append = FileMailboxStore.prototype.append;
  let release: (() => void) | undefined;
  t.mock.method(FileMailboxStore.prototype, "append", async function (
    this: FileMailboxStore,
    ...args
  ) {
    if (args[1] === "ownerMessage" && !release)
      await new Promise<void>((resolve) => (release = resolve));
    return append.apply(this, args as Parameters<typeof append>);
  } as typeof append);
  const child = await f.restart();
  await waitFor(
    async () => {
      await f.w.clock.advanceAsync(300);
      return release !== undefined;
    },
    { what: "the first interrupt's notice" },
  );
  // Released whatever an assertion does: closing the child waits for the held write.
  try {
    await f.interrupt("no, do that");
  } finally {
    release!();
  }
  await passes(f, child, 2);
  assert.deepEqual(f.results(), [], "setup: the second interrupt's text is still unsent");
  assert.equal(f.queues.settled.list().length, 1, "kept until the result is written");
  await passes(f, child, f.w.settings.mailbox.resultWriteMaxAttempts + 2);
  await f.drain(child);
  assert.deepEqual(f.results(), ["the answer"]);
});
