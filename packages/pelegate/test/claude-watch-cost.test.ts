// What an idle poll of a waiting `hook rewake` costs, counted in file system calls, and that the
// shortcut loses nothing: what changes is read at the next poll, the rest at the backstop.

import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openOwnerWakeQueue, OwnerSession } from "../src/adapters/claude-owner-notifier.ts";
import { openClaudeQueues, watchGate } from "../src/adapters/claude-queue.ts";
import { waitForInjection } from "../src/cli/child-hook.ts";
import { childRewake, type ChildContext } from "../src/cli/child-main.ts";
import { HandoffNotifier, runCommand, type RunDeps } from "../src/cli/run.ts";
import { FakeClock } from "./support/fake-clock.ts";

const ID = "22222222-2222-4222-8222-222222222222";
const POLL_MS = 250;
const BACKSTOP_MS = 10_000;
/** How long a watch goes on reading after a directory changed (`watchGate`). */
const TICK_MS = 2_000;
/** One `stat` for each directory a watch reads. */
const IDLE_CALLS = 3;

const CALLS = [
  "closeSync",
  "existsSync",
  "fstatSync",
  "lstatSync",
  "mkdirSync",
  "openSync",
  "readFileSync",
  "readdirSync",
  "realpathSync",
  "renameSync",
  "rmSync",
  "statSync",
  "unlinkSync",
  "writeFileSync",
] as const;

/** Counts the synchronous `node:fs` calls of this process. */
function counting(t: TestContext) {
  const count = { calls: 0 };
  for (const name of CALLS) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      count.calls++;
      return real(...args);
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return count;
}

function directory(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "pelegate-cost-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** The calls of each of `polls` polls of a watch that is already waiting. */
async function perPoll(t: TestContext, clock: FakeClock, polls: number): Promise<number[]> {
  await clock.advanceAsync(TICK_MS + 2 * POLL_MS);
  const count = counting(t);
  const seen: number[] = [];
  for (let i = 0; i < polls; i++) {
    const before = count.calls;
    await clock.advanceAsync(POLL_MS);
    seen.push(count.calls - before);
  }
  t.mock.restoreAll();
  syncBuiltinESMExports();
  return seen;
}

/** Idle polls cost `IDLE_CALLS`; only the backstop's, one in forty here, cost more. */
function assertCheap(t: TestContext, seen: number[]) {
  const full = seen.filter((calls) => calls > IDLE_CALLS);
  t.diagnostic(
    `${seen.length} polls: ${seen.reduce((a, b) => a + b, 0)} calls, ${full.length} full reads of up to ${Math.max(0, ...full)}`,
  );
  assert.equal(Math.min(...seen), IDLE_CALLS);
  assert.ok(full.length >= 1, "the backstop reads");
  assert.ok(full.length <= (seen.length * POLL_MS) / BACKSTOP_MS + 1, `${full.length} full reads`);
}

function child(t: TestContext) {
  const root = directory(t);
  const mailbox = join(root, "mailboxes", "m1");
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
      PELEGATE_CHILD_TURN_HOOKS: "1",
      PELEGATE_WATCH_BACKSTOP_MS: String(BACKSTOP_MS),
      PELEGATE_MAILBOX: mailbox,
      PELEGATE_RUN_ID: ID,
      PELEGATE_OWNER_SESSION_ID: ID,
      PELEGATE_SCOPE: ID,
      PELEGATE_LABEL: "worker",
      PELEGATE_DEPTH: "1",
      PELEGATE_DEFINITION: "scout",
      PELEGATE_ALLOWED_DEFINITIONS: "",
    },
  };
  const queues = openClaudeQueues(join(root, "mailboxes"), mailbox);
  const watch = () => {
    const run = { code: undefined as number | undefined, printed: "" };
    void childRewake({
      ctx,
      timeoutMs: 3_600_000,
      err: (text) => (run.printed += text),
      toolsWait: { maxMs: 0, settleMs: 0 },
    }).then((code) => (run.code = code));
    return run;
  };
  return { clock, queues, watch };
}

test("an idle poll of a child's watch costs one stat for each directory", async (t) => {
  const c = child(t);
  // With queues that have been used, as after a first delivery.
  c.queues.injections.append({ text: "first", mode: "prompt", at: 0 });
  c.queues.reports.append({ text: "report", wake: false, kind: "result", at: 0 });
  c.watch();
  await c.clock.advanceAsync(POLL_MS);
  c.watch();
  assertCheap(t, await perPoll(t, c.clock, 100));
});

test("a child's idle watch delivers a new text, and yields to a newer watch, at its next poll", async (t) => {
  const c = child(t);
  const older = c.watch();
  await c.clock.advanceAsync(8 * POLL_MS);
  const newer = c.watch();
  await c.clock.advanceAsync(POLL_MS);
  assert.equal(older.code, 0);
  await c.clock.advanceAsync(8 * POLL_MS);
  c.queues.injections.append({ text: "use tabs", mode: "steer", at: c.clock.now() });
  await c.clock.advanceAsync(POLL_MS);
  assert.equal(newer.code, 2);
  assert.match(newer.printed, /use tabs$/);
});

test("a child's idle watch still queues an unconfirmed text again once it is overdue", async (t) => {
  const c = child(t);
  c.queues.injections.append({ text: "REQUEST", mode: "prompt", at: c.clock.now() });
  const first = c.watch();
  await c.clock.advanceAsync(POLL_MS);
  assert.equal(first.code, 2);
  const second = c.watch();
  await c.clock.advanceAsync(30_000 - 2 * POLL_MS);
  assert.equal(second.code, undefined);
  await c.clock.advanceAsync(BACKSTOP_MS + 2 * POLL_MS);
  assert.equal(second.code, 2);
});

test("an idle poll of an owner's watch costs one stat for each directory", async (t) => {
  const root = directory(t);
  const clock = new FakeClock(1_000_000);
  const notifier = new HandoffNotifier(() => {});
  const peers = {
    start: async () => {},
    stop: async () => {},
    list: async () => ({ ok: true, value: { peers: [] } }),
  } as unknown as RunDeps["peers"];
  const wake = openOwnerWakeQueue(root, "owner-1");
  wake.append({ text: "quiet", wake: false, kind: "result", at: 0 });
  const deps = {
    peers,
    notifier,
    clock,
    err: () => {},
    claimRewakeGuard: () => () => {},
    owner: {
      session: new OwnerSession(root, "cli-session-1"),
      wake,
      keep: (text: string) => text,
      notifier,
      markPeer: async () => {},
      inTerminal: true,
      turnHooks: true,
      backstopMs: BACKSTOP_MS,
    },
  } as unknown as RunDeps;
  const done = runCommand({ name: "hook", action: "rewake", timeoutMs: 60_000 }, "json", deps);
  assertCheap(t, await perPoll(t, clock, 100));
  await clock.advanceAsync(60_000);
  await done;
});

test("a change that no directory time shows is read at the backstop", (t) => {
  const clock = new FakeClock();
  const due = watchGate([directory(t)], clock, BACKSTOP_MS);
  const next = () => {
    clock.advance(POLL_MS);
    return due();
  };
  // The first poll, and those of the tick after a change.
  assert.equal(due(), true);
  for (let at = POLL_MS; at <= TICK_MS; at += POLL_MS) assert.equal(next(), true);
  assert.equal(next(), false);
  clock.advance(BACKSTOP_MS - POLL_MS - 1);
  assert.equal(due(), false);
  clock.advance(1);
  assert.equal(due(), true);
  assert.equal(due(), false);
});

// A second write within one step of a coarse file system clock leaves the stamp as the first set it,
// so a `stat` that never changes stands for it.
test("a second change under the same directory time is read within the tick, polls later", (t) => {
  const clock = new FakeClock();
  const root = directory(t);
  const stamp = fs.statSync(root);
  t.mock.method(fs, "statSync", () => stamp);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const due = watchGate([root], clock, BACKSTOP_MS);
  assert.equal(due(), true);
  for (const at of [POLL_MS * 4, TICK_MS]) {
    clock.advance(at - clock.now());
    assert.equal(due(), true, `${at} ms after the change`);
  }
});

test("a clock set back is read once more for a tick, then the watch is idle again", (t) => {
  let now = 1_000_000;
  const due = watchGate([directory(t)], { now: () => now }, BACKSTOP_MS);
  due();
  now += TICK_MS + POLL_MS;
  assert.equal(due(), false);
  now -= 3_600_000;
  assert.equal(due(), true);
  now += TICK_MS + POLL_MS;
  assert.equal(due(), false);
});

test("the read at the deadline does not wait for a change", async (t) => {
  const root = directory(t);
  const mailbox = join(root, "mailboxes", "m1");
  mkdirSync(mailbox, { recursive: true });
  const clock = new FakeClock();
  const queues = openClaudeQueues(join(root, "mailboxes"), mailbox);
  queues.injections.append({ text: "late", mode: "steer", at: 0 });
  let printed = "";
  const done = waitForInjection({
    source: queues.injections,
    deliveryId: () => "d1",
    due: () => false,
    clock,
    timeoutMs: 1000,
    pollMs: POLL_MS,
    print: (text) => (printed = text),
  });
  await clock.advanceAsync(1000);
  assert.equal(await done, "delivered");
  assert.match(printed, /late$/);
});

test("without a backstop every poll reads", (t) => {
  const due = watchGate([directory(t)], new FakeClock(), undefined);
  assert.deepEqual([due(), due(), due()], [true, true, true]);
});
