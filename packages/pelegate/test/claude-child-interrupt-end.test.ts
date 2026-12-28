// An interrupt whose key is late or has no effect: the old turn goes on although its end is
// recorded. Its text must not be queued again meanwhile (#484).

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { childRewake, endInterruptedTurn } from "../src/cli/child-main.ts";
import { fixture } from "./support/claude-child-settle-durability.ts";

/** Past the 30 s after which a printed text that no turn took in is queued again. */
const LONG_MS = 31_000;

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** One `hook rewake`, as SessionStart (a compaction too) or Stop arms it; what it printed. */
async function rewake(f: Fixture): Promise<string> {
  let printed = "";
  const done = childRewake({
    ctx: f.ctx,
    timeoutMs: 1,
    toolsWait: { maxMs: 0, settleMs: 0 },
    err: (text) => (printed += text),
  });
  await f.w.clock.advanceAsync(10);
  await done;
  return printed;
}

/** A running turn: the request has been taken in. */
async function running(t: TestContext) {
  const f = await fixture(t);
  const child = await f.restart();
  await f.take();
  return { f, child };
}

test("a watch armed while the old command still runs does not print the text again", async (t) => {
  const { f, child } = await running(t);
  await f.interrupt("do this instead");
  await child.runtime.poll();
  await child.runtime.whenIdle();
  assert.match(await rewake(f), /do this instead/, "setup: printed once");
  await child.close();
  const next = await f.restart();
  await f.w.clock.advanceAsync(LONG_MS);
  assert.doesNotMatch(await rewake(f), /do this instead/);
  // Once a Stop hook shows the end, a text never taken in is queued again as before.
  await f.stop("the old answer");
  await f.drain(next);
  assert.deepEqual(f.results(), [], "held while the text is on its way");
  await f.w.clock.advanceAsync(LONG_MS);
  assert.match(await rewake(f), /do this instead/);
});

test("an interrupt cut off between its two marks does not print the text again", async (t) => {
  const { f } = await running(t);
  let writes = 0;
  const cut =
    (write: (at: number) => void) =>
    (at: number): void => {
      if (++writes === 2) throw new Error("disk full");
      write(at);
    };
  const { marks } = f.queues;
  const failing = {
    ...marks,
    noteInterrupted: cut(marks.noteInterrupted),
    noteTurnEnded: cut(marks.noteTurnEnded),
  };
  await f.w.clock.advanceAsync(1);
  assert.throws(
    () => endInterruptedTurn({ ...f.queues, marks: failing }, f.w.clock.now(), assert.fail),
    /disk full/,
  );
  f.queues.injections.append({ text: "do this instead", mode: "prompt", at: f.w.clock.now() });
  assert.match(await rewake(f), /do this instead/, "setup: printed once");
  await f.w.clock.advanceAsync(LONG_MS);
  assert.doesNotMatch(await rewake(f), /do this instead/);
});
