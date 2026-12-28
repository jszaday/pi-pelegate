// A child that 0.5.0 started keeps its launch settings through an upgrade: SessionStart and Stop run
// the new code, but no `hook prompt` is registered, so nothing can confirm a printed text.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openClaudeQueues } from "../src/adapters/claude-queue.ts";
import { childRewake, childStop, type ChildContext } from "../src/cli/child-main.ts";
import { parseHookInput, rewakeExit } from "../src/cli/hook.ts";
import { FakeClock } from "./support/fake-clock.ts";

const ID = "22222222-2222-4222-8222-222222222222";
/** Longer than the hooks wait before they queue an unconfirmed text again. */
const LATER_MS = 60_000;

function child(t: TestContext, registration: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "pelegate-old-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mailboxes = join(root, "mailboxes");
  const mailbox = join(mailboxes, "m1");
  mkdirSync(mailbox, { recursive: true });
  const clock = new FakeClock(1_000_000);
  const ctx: ChildContext = {
    agentDir: root,
    dataRoot: root,
    cwd: root,
    clock,
    sessionId: ID,
    env: {
      PELEGATE_CHILD: "1",
      PELEGATE_MAILBOX: mailbox,
      PELEGATE_RUN_ID: ID,
      PELEGATE_OWNER_SESSION_ID: ID,
      PELEGATE_SCOPE: ID,
      PELEGATE_LABEL: "worker",
      PELEGATE_DEPTH: "1",
      PELEGATE_DEFINITION: "scout",
      PELEGATE_ALLOWED_DEFINITIONS: "",
      ...registration,
    },
  };
  const queues = openClaudeQueues(mailboxes, mailbox);
  const printed: string[] = [];
  /** One watch, through the exit path that `main.ts` takes. */
  const rewake = async () => {
    const done = rewakeExit(
      (io) =>
        childRewake({
          ctx,
          timeoutMs: 1000,
          err: io.err,
          deliver: io.deliver,
          toolsWait: { maxMs: 0, settleMs: 0 },
        }),
      (text) => printed.push(text),
    );
    let code: number | undefined;
    void done.then((c) => (code = c));
    while (code === undefined) await clock.advanceAsync(250);
    return code;
  };
  const stop = () => {
    const out: string[] = [];
    childStop({
      ctx,
      input: parseHookInput(JSON.stringify({ session_id: ID, last_assistant_message: "done" })),
      err: () => {},
      out: (text) => out.push(text),
    });
    return out;
  };
  const steer = (text: string) =>
    queues.injections.append({ text, mode: "steer", at: clock.now() });
  return { clock, queues, printed, rewake, stop, steer };
}

const count = (lines: string[], text: string) => lines.join("\n").split(text).length - 1;

test("a child of an older registration is woken with a text once, however many turns follow", async (t) => {
  const c = child(t, {});
  c.steer("REQUEST");
  assert.equal(await c.rewake(), 2);
  assert.equal(
    c.queues.injections.has(() => true),
    false,
    "nothing waits for a confirmation",
  );
  for (let turn = 0; turn < 3; turn++) {
    assert.deepEqual(c.stop(), []);
    await c.clock.advanceAsync(LATER_MS);
    // Nothing clears the waiting mark there, and it must not cost a turn either.
    assert.equal(await c.rewake(), 0);
  }
  assert.equal(count(c.printed, "REQUEST"), 1);
});

// The plugin's watch and the one `hook settings` prints set the owner's variable, and a child that
// loads either of them later must not take it for its own.
test("an older child that runs an owner's registration still gets a text once", async (t) => {
  const c = child(t, { PELEGATE_TURN_HOOKS: "1" });
  c.steer("REQUEST");
  assert.equal(await c.rewake(), 2);
  c.stop();
  await c.clock.advanceAsync(LATER_MS);
  assert.equal(await c.rewake(), 0);
  assert.equal(count(c.printed, "REQUEST"), 1);
});

test("a child of an older registration is given a mid-turn text by `hook stop` once", async (t) => {
  const c = child(t, {});
  c.steer("STEER");
  assert.equal(count(c.stop(), "STEER"), 1);
  assert.equal(
    c.queues.injections.has(() => true),
    false,
  );
  await c.clock.advanceAsync(LATER_MS);
  assert.deepEqual(c.stop(), []);
  assert.equal(await c.rewake(), 0);
});

test("a child of this registration keeps an unconfirmed text and is given it again", async (t) => {
  const c = child(t, { PELEGATE_CHILD_TURN_HOOKS: "1" });
  c.steer("REQUEST");
  assert.equal(await c.rewake(), 2);
  assert.equal(
    c.queues.injections.has(() => true),
    true,
  );
  c.stop();
  await c.clock.advanceAsync(LATER_MS);
  assert.equal(await c.rewake(), 2);
  assert.equal(count(c.printed, "REQUEST"), 2);
});
