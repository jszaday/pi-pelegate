import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FakeClock } from "../../test/support/fake-clock.ts";
import type { Logger } from "../ports/runtime.ts";
import {
  CallServer,
  callDriver,
  openFreehandCalls,
  prepareFreehandCalls,
  type CallHandler,
} from "./freehand-calls.ts";

const RUN = "run-1";

function world(t: TestContext) {
  const mailbox = mkdtempSync(join(tmpdir(), "pelegate-calls-"));
  t.after(() => rmSync(mailbox, { recursive: true, force: true }));
  const clock = new FakeClock(1000);
  const lines: string[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (m) => void lines.push(m),
    error: (m) => void lines.push(m),
  };
  const queues = prepareFreehandCalls(mailbox);
  const seen: Record<string, unknown>[] = [];
  const handler: CallHandler = {
    name: "notify_owner",
    async call(args) {
      seen.push(args);
      return { text: `queued ${String(args.message)}`, isError: false };
    },
  };
  const server = (handlers: CallHandler[] = [handler]) => {
    const s = new CallServer({ queues, runId: RUN, handlers, clock, logger });
    s.open();
    t.after(() => s.close());
    return s;
  };
  /** Runs a call to its answer by advancing the fake clock. */
  const call = async (over: Partial<Parameters<typeof callDriver>[0]> = {}) => {
    let outcome: { answer?: Awaited<ReturnType<typeof callDriver>>; error?: Error } | undefined;
    void callDriver({
      queues: openFreehandCalls(queues.dir, undefined),
      runId: RUN,
      tool: "notify_owner",
      args: { message: "hi" },
      clock,
      waitMs: 1000,
      ...over,
    }).then(
      (answer) => (outcome = { answer }),
      (error: Error) => (outcome = { error }),
    );
    for (let i = 0; i < 30 && outcome === undefined; i++) await clock.advanceAsync(100);
    assert.ok(outcome, "the call settled");
    return outcome;
  };
  return { mailbox, queues, clock, lines, seen, server, call };
}

test("a call round-trips through the queues: the driver runs the handler and the CLI gets its text", async (t) => {
  const w = world(t);
  w.server();
  const out = await w.call();
  assert.deepEqual(out.answer && { text: out.answer.text, isError: out.answer.isError }, {
    text: "queued hi",
    isError: false,
  });
  assert.deepEqual(w.seen, [{ message: "hi" }]);
  assert.equal(w.queues.requests.list().length, 0, "the request was consumed");
  assert.equal(w.queues.answers.list().length, 0, "the answer was consumed");
});

test("a request with another run id is refused with cause and action, and runs nothing", async (t) => {
  const w = world(t);
  w.server();
  const out = await w.call({ runId: "someone-else" });
  assert.equal(out.answer?.isError, true);
  assert.match(out.answer?.text ?? "", /run id someone-else, not this agent's.*Action:/s);
  assert.deepEqual(w.seen, []);
});

test("a tool outside the three is refused with the allowed names", async (t) => {
  const w = world(t);
  w.server();
  const out = await w.call({ tool: "list_agents" as never });
  assert.equal(out.answer?.isError, true);
  assert.match(out.answer?.text ?? "", /not a tool a shell command can reach.*notify_owner/s);
  assert.deepEqual(w.seen, []);
});

test("a handler that throws becomes an error answer naming cause and action", async (t) => {
  const w = world(t);
  w.server([
    {
      name: "notify_owner",
      async call() {
        throw new Error("disk full");
      },
    },
  ]);
  const out = await w.call();
  assert.equal(out.answer?.isError, true);
  assert.match(out.answer?.text ?? "", /failed unexpectedly: disk full.*Action:/s);
});

test("a handler's own error text is relayed unchanged", async (t) => {
  const w = world(t);
  w.server([
    { name: "notify_owner", call: async () => ({ text: "No active assignment.", isError: true }) },
  ]);
  const out = await w.call();
  assert.deepEqual(out.answer && { text: out.answer.text, isError: out.answer.isError }, {
    text: "No active assignment.",
    isError: true,
  });
});

test("with no driver the CLI times out naming cause and action, and withdraws its request", async (t) => {
  const w = world(t);
  const out = await w.call();
  assert.match(out.error?.message ?? "", /did not answer notify_owner.*nothing was sent.*Action:/s);
  assert.equal(w.queues.requests.list().length, 0, "the late request cannot run afterwards");
  assert.deepEqual(w.seen, []);
});

test("a request whose caller already gave up is dropped, not run", async (t) => {
  const w = world(t);
  w.queues.requests.append({
    id: "late",
    runId: RUN,
    tool: "notify_owner",
    args: { message: "stale" },
    expiresAt: w.clock.now() - 1,
  });
  const s = new CallServer({
    queues: w.queues,
    runId: RUN,
    handlers: [{ name: "notify_owner", call: async () => ({ text: "x", isError: false }) }],
    clock: w.clock,
    logger: { debug() {}, info() {}, warn: (m) => void w.lines.push(m), error() {} },
  });
  await s.poll();
  assert.equal(w.queues.answers.list().length, 0);
  assert.match(w.lines.join("\n"), /dropped notify_owner late.*Action:/s);
});

test("a new server empties requests an earlier driver left behind", async (t) => {
  const w = world(t);
  w.queues.requests.append({
    id: "old",
    runId: RUN,
    tool: "notify_owner",
    args: { message: "left over" },
    expiresAt: w.clock.now() + 1e6,
  });
  w.server();
  await w.clock.advanceAsync(300);
  assert.deepEqual(w.seen, []);
  assert.equal(w.queues.requests.list().length, 0);
});

test("openFreehandCalls refuses a missing, shared or linked queue directory with cause and action", (t) => {
  const w = world(t);
  assert.throws(
    () => openFreehandCalls(join(w.mailbox, "nope"), undefined),
    /does not exist.*Action:/s,
  );
  chmodSync(join(w.queues.dir, "answers"), 0o755);
  assert.throws(
    () => openFreehandCalls(w.queues.dir, undefined),
    /not private to this user \(mode 755\).*Action:/s,
  );
  chmodSync(join(w.queues.dir, "answers"), 0o700);
  const link = join(w.mailbox, "link");
  symlinkSync(w.queues.dir, link);
  assert.throws(() => openFreehandCalls(link, undefined), /not a plain directory.*Action:/s);
  // Negative control: the private directory opens.
  assert.ok(openFreehandCalls(w.queues.dir, undefined));
  assert.throws(
    () => openFreehandCalls(w.queues.dir, (process.getuid?.() ?? 0) + 1),
    /not private to this user/,
  );
});

test("when the driver had already taken the request, the CLI says the outcome is unknown, never 'nothing was sent'", async (t) => {
  const w = world(t);
  // A driver that takes the request and then hangs in the handler: the request is gone, no answer comes.
  w.server([{ name: "notify_owner", call: () => new Promise(() => {}) }]);
  const out = await w.call();
  const message = out.error?.message ?? "";
  assert.match(message, /whether it ran is unknown.*Action: do not repeat the call/s);
  assert.doesNotMatch(message, /nothing was sent/);
});

test("an answer that lands as the CLI gives up is returned, not lost", async (t) => {
  const w = world(t);
  const cli = openFreehandCalls(w.queues.dir, undefined);
  const origRemove = cli.requests.remove.bind(cli.requests);
  cli.requests.remove = (name) => {
    origRemove(name);
    // the driver answers between the CLI's last look and its withdrawal
    cli.answers.append({ id: "late-answer", text: "queued late", isError: false });
  };
  const out = await w.call({ queues: cli, newId: () => "late-answer" });
  assert.equal(out.answer?.text, "queued late");
  assert.equal(w.queues.answers.list().length, 0);
});

test("a new server empties answers an earlier driver left behind", async (t) => {
  const w = world(t);
  w.queues.answers.append({ id: "orphan", text: "nobody reads this", isError: false });
  w.server();
  await w.clock.advanceAsync(300);
  assert.equal(w.queues.answers.list().length, 0);
});

test("a call that finishes after its caller gave up leaves no answer behind and says the call took effect", async (t) => {
  const w = world(t);
  let release!: () => void;
  const slow: CallHandler = {
    name: "notify_owner",
    call: () =>
      new Promise((resolve) => {
        release = () => resolve({ text: "queued", isError: false });
      }),
  };
  w.queues.requests.append({
    id: "slow",
    runId: RUN,
    tool: "notify_owner",
    args: { message: "hi" },
    expiresAt: w.clock.now() + 500,
  });
  const s = new CallServer({
    queues: w.queues,
    runId: RUN,
    handlers: [slow],
    clock: w.clock,
    logger: { debug() {}, info() {}, warn: (m) => void w.lines.push(m), error() {} },
  });
  const polling = s.poll();
  await w.clock.advanceAsync(600); // the caller's wait is over while the handler is still running
  release();
  await polling;
  assert.equal(w.queues.answers.list().length, 0);
  assert.match(
    w.lines.join("\n"),
    /finished after its caller stopped waiting.*Action:.*took effect/s,
  );
});
