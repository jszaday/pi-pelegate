// Child-runtime tests, split from child-runtime.test.ts to keep each file well under the per-file timeout (#296).
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  OWNER_SESSION_ID,
  SCOPE_ID,
  ScriptedBackgroundTasks,
} from "../../test/support/service-harness.ts";
import { settingsWith } from "../../test/support/store-fixtures.ts";
import type { OwnerMessageRecord, ResultRecord } from "../ports/records.ts";
import { ChildRuntime, type ChildRuntimeDeps } from "./child-runtime.ts";
import {
  FlakySession,
  fixture,
  LABEL,
  ready,
  RUN,
  reload,
  exhaustSends,
  scoutResult,
  FakeRetirementHost,
} from "../../test/support/child-runtime-fixture.ts";

// ---- review round: duplicate injection, reservation, stop, bounded retry, ordering ---------

/** Makes the next `snapshotFile` wait until `release()`, to hold a tool call mid-await. */
function gateSnapshot(fx: Awaited<ReturnType<typeof fixture>>) {
  const evidence = fx.w.evidence as unknown as {
    snapshotFile: (...a: unknown[]) => Promise<unknown>;
  };
  const real = evidence.snapshotFile.bind(evidence);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  evidence.snapshotFile = async (...a: unknown[]) => {
    await gate;
    return real(...a);
  };
  return release;
}

function notesFile(fx: Awaited<ReturnType<typeof fixture>>): string {
  const file = join(fx.w.dir, "gated.txt");
  mkdirSync(fx.w.dir, { recursive: true });
  writeFileSync(file, "gated");
  return file;
}

test("interrupt: a failed marker-clearing write after the send does not send the text again", async (t) => {
  const session = new FlakySession();
  const fx = await fixture(t, { session });
  ready(fx.startup);
  session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "go elsewhere");
  await fx.rt.poll();
  const send = session.sendUserMessage.bind(session);
  session.sendUserMessage = (text, mode) => {
    send(text, mode);
    fx.faults.writeState = 1; // the clearing write that follows the send fails once
  };
  await fx.settle({ aborted: true });
  assert.equal(session.injections.filter((i) => i.text.includes("go elsewhere")).length, 1);
  assert.equal(fx.state().pendingInterrupt !== undefined, true, "marker still set, retry pending");
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  assert.equal(session.injections.filter((i) => i.text.includes("go elsewhere")).length, 1);
  assert.equal(fx.state().pendingInterrupt, undefined);
  assert.equal(fx.results().length, 0, "no interrupted result for a continuation that was sent");
});

test("interrupt: when the clearing write never lands, the text is still sent once and no result is written", async (t) => {
  const session = new FlakySession();
  const fx = await fixture(t, {
    session,
    settings: settingsWith({ mailbox: { resultWriteMaxAttempts: 2 } }),
  });
  ready(fx.startup);
  session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "again please");
  await fx.rt.poll();
  const send = session.sendUserMessage.bind(session);
  session.sendUserMessage = (text, mode) => {
    send(text, mode);
    fx.faults.writeState = 10;
  };
  await fx.settle({ aborted: true });
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs * 3);
  await fx.rt.whenIdle();
  assert.equal(session.injections.filter((i) => i.text.includes("again please")).length, 1);
  assert.equal(fx.results().length, 0);
  assert.ok(
    fx.w.logger.at("error").some((l) => /interrupt marker could not be cleared/.test(l.message)),
  );
});

test("awaitOwner: two concurrent calls write exactly one question", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const release = gateSnapshot(fx);
  const file = notesFile(fx);
  const first = fx.rt.awaitOwner({ text: "one", files: [file] });
  const second = await fx.rt.awaitOwner({ text: "two", files: [file] });
  assert.ok(!second.ok && second.error.code === "ask_pending");
  assert.equal(fx.asks().length, 0, "nothing visible to the owner while the first is preparing");
  release();
  const done = await first;
  assert.ok(done.ok, JSON.stringify(done));
  assert.equal(fx.asks().length, 1);
});

test("awaitOwner: a failed first call releases the reservation so a retry works", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const bad = await fx.rt.awaitOwner({ text: "q", files: ["/does/not/exist.txt"] });
  assert.ok(!bad.ok);
  const again = await fx.rt.awaitOwner({ text: "q" });
  assert.ok(again.ok, "a refused call must not leave the ask slot taken");
});

test("awaitOwner and notifyOwner: stop during a pending snapshot writes nothing", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const release = gateSnapshot(fx);
  const file = notesFile(fx);
  const ask = fx.rt.awaitOwner({ text: "q", files: [file] });
  const note = fx.rt.notifyOwner({ text: "n", files: [file] });
  await fx.rt.stop();
  release();
  const [a, n] = [await ask, await note];
  assert.ok(!a.ok && a.error.code === "not_live");
  assert.match(a.error.action, /restarts/);
  assert.ok(!n.ok && n.error.code === "not_live");
  assert.equal(fx.asks().length, 0);
  assert.equal(fx.owner().length, 0);
  assert.equal(fx.state().pendingAskId, undefined);
});

test("delivery R4: a record that keeps failing is refused in lastAck after the attempt budget and no longer retried", async (t) => {
  const session = new FlakySession();
  const fx = await fixture(t, {
    session,
    settings: settingsWith({ mailbox: { resultWriteMaxAttempts: 3 } }),
  });
  ready(fx.startup);
  const steer = await fx.send.steer(fx.firstRequest, "never lands");
  session.failSends = 100;
  await fx.rt.poll();
  const step = fx.rt.effectiveSettings().mailbox.childRetryMs;
  // Microtasks only: a real fs.watch event for the appended record would add an attempt that this
  // count does not intend (the pass is asynchronous now, so a macrotask turn would let it in).
  fx.w.clock.advance(step);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(fx.state().lastAck?.recordId === steer.id, false, "still within the budget");
  await fx.w.clock.advanceAsync(step);
  const ack = fx.state().lastAck;
  assert.equal(ack?.recordId, steer.id);
  assert.equal(ack?.accepted, false);
  assert.equal(ack?.code, "delivery");
  assert.match(ack?.message ?? "", /pi rejected the message/);
  assert.match(ack?.message ?? "", /Send it again/);
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", steer.id), true);
  const left = session.failSends;
  await fx.w.clock.advanceAsync(step * 10);
  assert.equal(session.failSends, left, "no more attempts for the dropped record");
});

test("delivery R4: a record whose text already went in is never refused as undelivered", async (t) => {
  const fx = await fixture(t, {
    settings: settingsWith({ mailbox: { resultWriteMaxAttempts: 2 } }),
  });
  ready(fx.startup);
  const steer = await fx.send.steer(fx.firstRequest, "went in");
  fx.faults.writeState = 2; // the whole budget, and no more: a refusal could be written
  await fx.rt.poll();
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs * 5);
  fx.faults.writeState = 0;
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  assert.equal(fx.session.injections.filter((i) => i.text.includes("went in")).length, 1);
  assert.equal(fx.state().lastAck?.recordId, steer.id);
  assert.equal(fx.state().lastAck?.accepted, true);
});

test("delivery: a steer that arrives while the result is being built is refused, not started on top of it", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  // Hold the result build open with an unresolved evidence write.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const evidence = fx.w.evidence as unknown as {
    putText: (...a: unknown[]) => Promise<unknown>;
  };
  const real = evidence.putText.bind(evidence);
  evidence.putText = async (...a: unknown[]) => {
    await gate;
    return real(...a);
  };
  fx.session.settle({ aborted: false, finalText: "x".repeat(200_000) });
  await new Promise((resolve) => setImmediate(resolve)); // the settle handler is now building
  const steer = await fx.send.steer(fx.firstRequest, "late steer");
  await fx.rt.poll();
  assert.equal(
    fx.session.injections.filter((i) => i.text.includes("late steer")).length,
    0,
    "not injected on top of a settling run",
  );
  release();
  await fx.rt.whenIdle();
  assert.equal(fx.session.injections.filter((i) => i.text.includes("late steer")).length, 0);
  assert.equal(fx.w.store.isProcessed(fx.mailbox, "child", steer.id), true);
  assert.equal(fx.state().lastAck?.recordId, steer.id);
  assert.equal(fx.state().lastAck?.accepted, false);
});

test("start: a failed ready write fails startup before any request is injected", async (t) => {
  const fx = await fixture(t, { start: false });
  fx.faults.writeStartup = 1;
  const r = (await fx.rt.start()) as { status: string; message: string };
  assert.equal(r.status, "failed");
  assert.match(r.message, /startup\.json is read-only/);
  assert.equal(fx.session.injections.length, 0, "pi is not left running an orphaned request");
  fx.w.store.claim(fx.mailbox)();
});

// -- background tasks left running (issue #4) -------------------------------------------------

const TASK = { id: "bg3", command: "npm test", description: "suite" };

async function withTasks(t: TestContext, extra: Partial<ChildRuntimeDeps> = {}) {
  const tasks = new ScriptedBackgroundTasks();
  const fx = await fixture(t, { deps: { backgroundTasks: tasks, ...extra } });
  ready(fx.startup);
  return { fx, tasks };
}

test("background: running tasks are published as a bounded summary on the pulse and cleared when they end", async (t) => {
  const { fx, tasks } = await withTasks(t);
  const pulse = fx.rt.effectiveSettings().ui.presentationMinIntervalMs;
  await fx.w.clock.advanceAsync(pulse);
  assert.equal(fx.state().backgroundTasks, undefined, "nothing running, nothing published");
  tasks.tasks = Array.from({ length: 12 }, (_, i) => ({ id: `bg${i + 1}`, command: "sleep 1" }));
  await fx.w.clock.advanceAsync(pulse);
  assert.deepEqual(fx.state().backgroundTasks, {
    count: 12,
    ids: ["bg1", "bg2", "bg3", "bg4", "bg5", "bg6", "bg7", "bg8"],
  });
  const stamp = fx.state().updatedAt;
  await fx.w.clock.advanceAsync(pulse * 3);
  assert.equal(fx.state().updatedAt, stamp, "an unchanged summary writes nothing");
  tasks.tasks = [];
  await fx.w.clock.advanceAsync(pulse);
  assert.equal(fx.state().backgroundTasks, undefined, "stale summary is removed, not kept");
});

test("background: a settle clears the summary when the tasks are gone and keeps it when they remain", async (t) => {
  const { fx, tasks } = await withTasks(t);
  tasks.tasks = [TASK];
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().ui.presentationMinIntervalMs);
  assert.deepEqual(fx.state().backgroundTasks, { count: 1, ids: ["bg3"] });
  tasks.tasks = [];
  await fx.settle();
  assert.equal(fx.state().backgroundTasks, undefined);
});

test("background: a turn ending with running tasks is nudged once, naming them", async (t) => {
  const { fx, tasks } = await withTasks(t);
  tasks.tasks = [TASK];
  const nudge = fx.session.beforeSettle();
  assert.ok(nudge?.includes("bg3: npm test (suite)"), String(nudge));
  assert.match(nudge!, /bg_wait/);
  assert.match(nudge!, /bg_kill/);
  assert.match(nudge!, /on purpose/);
  assert.equal(fx.session.beforeSettle(), undefined, "the same request is nudged once");
  await fx.settle();
  assert.equal(fx.results().length, 1, "the result is not held");
  assert.equal(fx.results()[0]!.outcome, "completed");
});

test("background: after a nudge, a result with tasks still running carries them", async (t) => {
  const { fx, tasks } = await withTasks(t);
  tasks.tasks = [TASK, { id: "bg4", command: "npm run dev" }];
  fx.session.beforeSettle();
  await fx.settle({ aborted: false, finalText: "left the dev server up" });
  const [result] = fx.results();
  assert.equal(result!.text, "left the dev server up");
  assert.deepEqual(result!.runningTasks, [
    { id: "bg3", command: "npm test", description: "suite" },
    { id: "bg4", command: "npm run dev" },
  ]);
  assert.equal(result!.runningTasksOmitted, undefined);
});

test("background: negative controls: none running, or pi-bg absent, never nudge or mark", async (t) => {
  const { fx, tasks } = await withTasks(t);
  assert.equal(fx.session.beforeSettle(), undefined);
  await fx.settle();
  assert.equal(fx.results()[0]!.runningTasks, undefined);
  assert.ok(tasks.queries > 0, "the runtime asked");

  const absent = await fixture(t);
  ready(absent.startup);
  assert.equal(absent.session.beforeSettle(), undefined);
  await absent.settle();
  assert.equal("runningTasks" in absent.results()[0]!, false);
});

test("background: a new request is nudged again; open delegations postpone the nudge", async (t) => {
  const { fx, tasks } = await withTasks(t);
  tasks.tasks = [TASK];
  assert.ok(fx.session.beforeSettle());
  await fx.send.request("second task");
  await fx.rt.poll();
  await fx.settle();
  assert.equal(fx.session.injections.length, 2, "the second request is now active");
  assert.ok(fx.session.beforeSettle(), "a later request gets its own nudge");

  let defer = true;
  const held = await withTasks(t, { shouldDeferSettle: () => defer });
  held.tasks.tasks = [TASK];
  assert.equal(
    held.fx.session.beforeSettle(),
    undefined,
    "delegations open: the real hand-back is later",
  );
  defer = false;
  assert.ok(held.fx.session.beforeSettle(), "nudged once the hand-back is real");
});

test("background: a child whose context is retired is not nudged", async (t) => {
  const host = new FakeRetirementHost();
  const { fx, tasks } = await withTasks(t, { retirement: host });
  tasks.tasks = [TASK];
  host.compact("threshold");
  assert.equal(fx.session.beforeSettle(), undefined);
  await fx.settle();
  assert.equal(fx.results()[0]!.runningTasks?.[0]?.id, "bg3", "the result still names the tasks");
});

test("background: a long task list is bounded and the rest counted", async (t) => {
  const { fx, tasks } = await withTasks(t);
  const many = Array.from({ length: 200 }, (_, i) => ({
    id: `bg${i}`,
    command: "sleep ".repeat(50),
  }));
  tasks.tasks = many;
  fx.session.beforeSettle();
  await fx.settle();
  const [result] = fx.results();
  assert.ok(result!.runningTasks!.length >= 1);
  assert.equal(result!.runningTasks!.length + result!.runningTasksOmitted!, many.length);
  assert.ok(result!.runningTasks!.every((n) => !n.command.includes("\n")));
});

test("settle: a turn after the hand-back reaches the owner as a message on the closed request", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.settle({ aborted: false, finalText: "first" });
  await fx.settle({ aborted: false, finalText: "late outcome" });
  assert.deepEqual(
    fx.results().map((r) => r.text),
    ["first"],
    "no second result record: the request is closed",
  );
  const [late, ...rest] = fx.owner();
  assert.equal(rest.length, 0);
  assert.equal(late!.requestId, fx.firstRequest);
  assert.match(late!.text, /after its result was handed back/);
  assert.match(late!.text, /late outcome/);
  assert.equal(fx.state().activeRequestId, undefined, "the assignment stays closed");
});

/** Gives the request the owner's stand-in result just before the child's own result is appended. */
function standInFirst(fx: Awaited<ReturnType<typeof fixture>>) {
  const append = fx.w.store.append.bind(fx.w.store);
  const seen = { id: "", ownerFailures: 0, ownerAttempts: 0 };
  fx.w.store.append = async (mailbox, kind, record) => {
    if (kind === "ownerMessage") {
      seen.ownerAttempts++;
      if (seen.ownerFailures > 0) {
        seen.ownerFailures--;
        throw new Error("disk full");
      }
    }
    if (kind === "result" && seen.id === "") {
      const standIn: ResultRecord = {
        ...(record as ResultRecord),
        id: fx.w.ids.uuid(),
        outcome: "exited",
        text: "the agent exited",
      };
      seen.id = standIn.id;
      await append(mailbox, "result", standIn);
      fx.w.store.writeState(mailbox, { ...fx.state(), lifecycle: "exited" });
    }
    return append(mailbox, kind, record);
  };
  return seen;
}

test("settle: a result refused by the owner's stand-in reaches the owner as a message (#479)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const seen = standInFirst(fx);
  await fx.settle({ aborted: false, finalText: "the real answer" });
  assert.deepEqual(
    fx.results().map((r) => r.id),
    [seen.id],
    "one result for the request",
  );
  const [message, ...rest] = fx.owner() as OwnerMessageRecord[];
  assert.equal(rest.length, 0);
  assert.equal(message!.requestId, fx.firstRequest);
  assert.match(message!.text, /already had a result/);
  assert.match(message!.text, /the real answer/);
  const state = fx.state();
  assert.deepEqual([state.lifecycle, state.completedRequestId], ["exited", fx.firstRequest]);
  assert.equal(state.activeRequestId, undefined);
  assert.equal(state.resultError, undefined);
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  assert.equal(fx.faults.resultAppends, 1, "the refused result is not tried again");
  assert.equal(seen.ownerAttempts, 1);
});

test("settle: the message for a refused result is retried when its write fails (#479)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const seen = standInFirst(fx);
  seen.ownerFailures = 1;
  await fx.settle({ aborted: false, finalText: "the real answer" });
  assert.equal(fx.owner().length, 0);
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  assert.equal(fx.owner().length, 1);
  assert.equal(fx.state().activeRequestId, undefined);
  assert.equal(fx.faults.resultAppends, 1);
});

test("settle: a message for a refused result stays owed while it cannot be written (#479)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const seen = standInFirst(fx);
  seen.ownerFailures = Number.MAX_SAFE_INTEGER;
  await fx.settle({ aborted: false, finalText: "the real answer" });
  const { childRetryMs } = fx.rt.effectiveSettings().mailbox;
  for (let i = 0; i < 8; i++) await fx.w.clock.advanceAsync(childRetryMs);
  assert.equal(fx.state().activeRequestId, undefined, "the request is closed all the same");
  assert.equal(fx.state().resultError, undefined, "the request does have a result");
  assert.match(fx.state().owedOutcome!.text, /the real answer/);
  assert.equal(
    fx.w.logger.at("error").filter((l) => /read it in this agent's session/.test(l.message)).length,
    1,
  );
  seen.ownerFailures = 0;
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().health.staleScanMs);
  assert.equal(fx.owner().length, 1);
  assert.equal(fx.state().owedOutcome, undefined);
});

test("settle: a message for a refused result that failed is sent after a /reload (#479)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const seen = standInFirst(fx);
  seen.ownerFailures = 1;
  await fx.settle({ aborted: false, finalText: "the real answer" });
  assert.equal(fx.owner().length, 0);
  const next = await reload(t, fx);
  await next.whenIdle();
  const [message, ...rest] = fx.owner() as OwnerMessageRecord[];
  assert.equal(rest.length, 0);
  assert.match(message!.text, /the real answer/);
  assert.equal(fx.state().owedOutcome, undefined);
});

test("settle: a child killed between the refusal and its message sends it at the next start (#479)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  standInFirst(fx);
  const append = fx.w.store.append.bind(fx.w.store);
  let reached!: () => void;
  let release!: () => void;
  const writing = new Promise<void>((resolve) => (reached = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  // The first process never gets its message written.
  fx.w.store.append = async (mailbox, kind, record) => {
    if (kind === "ownerMessage") {
      reached();
      await gate;
    }
    return append(mailbox, kind, record);
  };
  fx.session.settle({ aborted: false, finalText: "the real answer" });
  await writing;
  // What a killed process leaves: the state as it is now, and a claim anyone can take over.
  fx.w.store.append = append;
  fx.w.store.claim = () => () => {};
  const next = new ChildRuntime({ ...fx.deps });
  ready(await next.start());
  await next.whenIdle();
  const messages = fx.owner() as OwnerMessageRecord[];
  release();
  await fx.rt.whenIdle();
  await next.stop();
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.text, /the real answer/);
  assert.equal(fx.owner().length, 1, "a repeat writes nothing twice");
});

for (const [name, info] of [
  ["aborted", { aborted: true }],
  ["empty", { aborted: false, finalText: "  " }],
] as const)
  test(`settle: a refused ${name} turn sends a message only for its handoffs (#479)`, async (t) => {
    const bare = await fixture(t);
    ready(bare.startup);
    standInFirst(bare);
    await bare.settle(info);
    assert.equal(bare.owner().length, 0);
    assert.equal(bare.state().activeRequestId, undefined);

    const fx = await fixture(t);
    ready(fx.startup);
    const ref = await scoutResult(fx);
    assert.ok((await fx.rt.attachHandoff({ refs: [ref] })).ok);
    standInFirst(fx);
    await fx.settle(info);
    const [message] = fx.owner() as OwnerMessageRecord[];
    assert.match(message!.text, /ended without text/);
    assert.deepEqual(
      message!.attachments?.map((a) => a.type),
      ["result"],
    );
  });

test("settle: a refused result full of control characters fits the state file (#479)", async (t) => {
  const fx = await fixture(t, { settings: settingsWith({ mailbox: { stateLimitBytes: 8192 } }) });
  ready(fx.startup);
  const seen = standInFirst(fx);
  seen.ownerFailures = 1;
  await fx.settle({ aborted: false, finalText: "\x01".repeat(5000) });
  assert.equal(fx.state().activeRequestId, undefined, "the request is closed");
  assert.ok(fx.state().owedOutcome, "the message is kept in the state");
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  assert.equal(fx.owner().length, 1);
});

for (const [name, char, keeps] of [
  ["plain text keeps nearly the whole share", "x", 0.95],
  ["control characters still fits", "\x01", 0],
] as const)
  test(`settle: a long refused result of ${name} (#479)`, async (t) => {
    const fx = await fixture(t, { settings: settingsWith({ mailbox: { stateLimitBytes: 8192 } }) });
    ready(fx.startup);
    const seen = standInFirst(fx);
    seen.ownerFailures = 1;
    const putText = fx.w.evidence.putText.bind(fx.w.evidence);
    let stored = 0;
    fx.w.evidence.putText = (...args) => (stored++, putText(...args));
    await fx.settle({ aborted: false, finalText: char.repeat(5000) });
    const owed = fx.state().owedOutcome!;
    const share = 8192 / 4;
    const size = new TextEncoder().encode(JSON.stringify(owed.text)).length;
    assert.ok(size <= share, `${size} bytes in the state`);
    assert.ok(owed.text.length >= keeps * share, `${owed.text.length} characters kept`);
    assert.equal(stored, 1, "one copy of the full text");
    assert.equal(owed.attachments?.length, 1);
  });

test("settle: a late turn is still sent when the results cannot be read (#479)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.settle({ aborted: false, finalText: "first" });
  const list = fx.w.store.list.bind(fx.w.store);
  fx.w.store.list = ((mailbox, kinds, options) => {
    if (kinds.includes("result" as never)) throw new Error("EACCES");
    return list(mailbox, kinds, options);
  }) as typeof list;
  await fx.settle({ aborted: false, finalText: "late outcome" });
  fx.w.store.list = list;
  const [late] = fx.owner() as OwnerMessageRecord[];
  assert.match(late!.text, /no longer open/);
  assert.match(late!.text, /late outcome/);
});

test("settle: a late turn after a stand-in is not said to follow a hand-back (#479)", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.w.store.append(fx.mailbox, "result", {
    version: 1,
    id: fx.w.ids.uuid(),
    runId: RUN,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: SCOPE_ID,
    label: LABEL,
    createdAt: 1,
    kind: "result",
    requestId: fx.firstRequest,
    piSessionId: "x",
    outcome: "exited",
    completedAt: 1,
  });
  const { activeRequestId: _, ...closed } = fx.state();
  fx.w.store.writeState(fx.mailbox, {
    ...closed,
    lifecycle: "exited",
    completedRequestId: fx.firstRequest,
  });
  await fx.settle({ aborted: false, finalText: "the kept answer" });
  const [message] = fx.owner() as OwnerMessageRecord[];
  assert.match(message!.text, /already had a result/);
  assert.match(message!.text, /the kept answer/);
});

test("settle: a late turn with no text, or that was aborted, sends nothing", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.settle({ aborted: false, finalText: "first" });
  await fx.settle({ aborted: false, finalText: "  " });
  await fx.settle({ aborted: true });
  assert.equal(fx.owner().length, 0);
});

test("settle: a late turn that failed tells the owner the cause", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.settle({ aborted: false, finalText: "first" });
  await fx.settle({ aborted: false, error: "model exploded" });
  const [late] = fx.owner();
  assert.match(late!.text, /model exploded/);
});

test("settle: a settle before any request was assigned sends nothing", async (t) => {
  const fx = await fixture(t);
  await fx.settle({ aborted: false, finalText: "stray" });
  assert.equal(fx.owner().length, 0);
});

test("settle: a late turn over the injection cap is cut and the evidence holds the rest", async (t) => {
  const fx = await fixture(t, {
    settings: settingsWith({ mailbox: { resultInjectMaxBytes: 1024 } }),
  });
  ready(fx.startup);
  await fx.settle({ aborted: false, finalText: "first" });
  const full = `${"x".repeat(5000)}END`;
  await fx.settle({ aborted: false, finalText: full });
  const [late] = fx.owner();
  assert.ok(new TextEncoder().encode(late!.text).length <= 1024);
  assert.ok(!late!.text.includes("END"));
  const attachment = late!.attachments?.[0] as { evidenceId: string } | undefined;
  const item = await fx.w.evidence.get(attachment!.evidenceId);
  assert.equal(item?.bytes, 5003);
});

test("settle: a late turn fits the payload limit when it equals the inline cap", async (t) => {
  const fx = await fixture(t, {
    settings: settingsWith({
      mailbox: {
        payloadLimitBytes: 1024,
        resultInlineMaxBytes: 1024,
        resultInjectMaxBytes: 1048576,
      },
    }),
  });
  ready(fx.startup);
  await fx.settle({ aborted: false, finalText: "first" });
  await fx.settle({ aborted: false, finalText: "y".repeat(1024) });
  assert.equal(fx.owner().length, 1, "written, not refused as too large");
});

test("settle: a late turn's error is cut to the same cap as its text", async (t) => {
  const fx = await fixture(t, {
    settings: settingsWith({
      mailbox: {
        errorTextMaxBytes: 8192,
        resultInjectMaxBytes: 1024,
        resultInlineMaxBytes: 1024,
        payloadLimitBytes: 1024,
      },
    }),
  });
  ready(fx.startup);
  await fx.settle({ aborted: false, finalText: "first" });
  await fx.settle({ aborted: false, error: "e".repeat(6000) });
  const [late] = fx.owner();
  assert.ok(late, "the late error is reported");
  assert.ok(new TextEncoder().encode(late.text).length <= 1024);
});

/** An interrupt while idle whose every send fails, until the request is given up. */
async function failInterrupt(fx: Awaited<ReturnType<typeof fixture>>, session: FlakySession) {
  session.idle = true;
  session.failSends = Number.MAX_SAFE_INTEGER;
  await fx.send.interrupt(fx.state().activeRequestId!, "and this too");
  await fx.rt.poll();
  await exhaustSends(fx);
  session.failSends = 0;
}

test("interrupt #478: a report kept for a failed send is not given to a later request", async (t) => {
  const session = new FlakySession("child-session");
  const fx = await fixture(t, { session });
  ready(fx.startup);
  session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  await fx.rt.poll();
  session.failSends = Number.MAX_SAFE_INTEGER;
  await fx.settle({ aborted: false, finalText: "the first report" });
  await exhaustSends(fx);
  session.failSends = 0;
  await fx.send.request("the next task");
  await fx.rt.poll();
  await failInterrupt(fx, session);
  const results = fx.results() as ResultRecord[];
  assert.equal(results.length, 2);
  assert.equal(results[1]!.outcome, "interrupted");
  assert.equal(results[1]!.text, undefined);
});

for (const held of ["whose own interrupt failed", "ending after a sent interrupt"] as const)
  test(`interrupt #478: a held report ${held} survives a later interrupt that cannot be sent`, async (t) => {
    const session = new FlakySession("child-session");
    let working = true;
    const fx = await fixture(t, { session, deps: { shouldDeferSettle: () => working } });
    ready(fx.startup);
    const fails = held === "whose own interrupt failed";
    session.idle = false;
    await fx.send.interrupt(fx.firstRequest, "do this instead");
    await fx.rt.poll();
    if (fails) session.failSends = Number.MAX_SAFE_INTEGER;
    await fx.settle({ aborted: false, finalText: "the held report" });
    await exhaustSends(fx);
    if (!fails) await fx.settle({ aborted: false, finalText: "the held report" });
    assert.equal(fx.results().length, 0);
    working = false;
    await failInterrupt(fx, session);
    const [result] = fx.results() as ResultRecord[];
    assert.equal(result!.outcome, "completed");
    assert.equal(result!.text, "the held report");
    const notices = fx.owner() as OwnerMessageRecord[];
    assert.equal(notices.length, fails ? 2 : 1, "each text that was lost is reported");
    for (const notice of notices) assert.match(notice.text, /was not applied/);
  });

test("interrupt #478: an aborted run that is held is not kept as a report", async (t) => {
  const session = new FlakySession("child-session");
  let working = true;
  const fx = await fixture(t, { session, deps: { shouldDeferSettle: () => working } });
  ready(fx.startup);
  session.idle = false;
  await fx.settle({ aborted: true, finalText: "half an answer" });
  assert.equal(fx.results().length, 0);
  working = false;
  await failInterrupt(fx, session);
  const [result] = fx.results() as ResultRecord[];
  assert.equal(result!.outcome, "interrupted");
  assert.deepEqual(fx.owner(), [], "no report was kept, so none is said to be handed back");
});

test("interrupt #478: the run that a sent interrupt replaced is not reported for the next one", async (t) => {
  const session = new FlakySession("child-session");
  const fx = await fixture(t, { session });
  ready(fx.startup);
  session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  await fx.rt.poll();
  await fx.settle({ aborted: false, finalText: "an old report" });
  await failInterrupt(fx, session);
  const [result] = fx.results() as ResultRecord[];
  assert.equal(result!.outcome, "interrupted");
  assert.equal(result!.text, undefined);
});

/** Holds the first owner message until released; counts the attempts to write one. */
function gateNotices(fx: Awaited<ReturnType<typeof fixture>>, fail = false) {
  const append = fx.w.store.append.bind(fx.w.store);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const seen = { attempts: 0, release: () => release() };
  fx.w.store.append = async (mailbox, kind, record) => {
    if (kind !== "ownerMessage") return append(mailbox, kind, record);
    seen.attempts++;
    if (fail) throw new Error("disk full");
    await held;
    return append(mailbox, kind, record);
  };
  return seen;
}

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

test("interrupt #468: a notice added while an older one is written is sent too", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  const owe = (text: string) =>
    fx.w.store.writeState(fx.mailbox, {
      ...fx.state(),
      interruptNotice: { requestId: fx.firstRequest, text },
    });
  const gate = gateNotices(fx);
  owe("an older notice");
  const pass = fx.rt.poll();
  await settled();
  assert.equal(gate.attempts, 1);
  owe("an older notice\n\na newer one");
  gate.release();
  await pass;
  assert.ok(fx.state().interruptNotice, "still owed");
  await fx.w.clock.advanceAsync(fx.rt.effectiveSettings().mailbox.childRetryMs);
  assert.match((fx.owner().at(-1) as OwnerMessageRecord).text, /a newer one/);
  assert.equal(fx.state().interruptNotice, undefined);
});

test("interrupt #468: a settle and a pass that both find a notice owed write it once", async (t) => {
  const session = new FlakySession("child-session");
  const fx = await fixture(t, { session });
  ready(fx.startup);
  session.idle = false;
  await fx.send.interrupt(fx.firstRequest, "do this instead");
  await fx.rt.poll();
  session.failSends = Number.MAX_SAFE_INTEGER;
  const gate = gateNotices(fx);
  await fx.settle({ aborted: false, finalText: "the report" });
  const { childRetryMs, resultWriteMaxAttempts } = fx.rt.effectiveSettings().mailbox;
  for (let i = 0; i <= resultWriteMaxAttempts && gate.attempts === 0; i++)
    await fx.w.clock.advanceAsync(childRetryMs);
  assert.equal(gate.attempts, 1, "the settle is writing it");
  const pass = fx.rt.poll();
  await settled();
  const attempts = gate.attempts;
  gate.release(); // before any assertion: a held write would keep the teardown waiting
  await pass;
  await fx.rt.whenIdle();
  assert.equal(attempts, 1, "the pass leaves it to the settle");
  assert.equal(fx.owner().length, 1);
});

test("interrupt #468: a notice that keeps failing is logged once and tried ever less often", async (t) => {
  const fx = await fixture(t);
  ready(fx.startup);
  await fx.rt.stop();
  fx.w.store.writeState(fx.mailbox, {
    ...fx.state(),
    interruptNotice: { requestId: fx.firstRequest, text: "not delivered" },
  });
  const gate = gateNotices(fx, true);
  // No file watch: only the notice's own timer may cause an attempt here.
  fx.w.store.watch = () => () => {};
  await reload(t, fx);
  const { childRetryMs } = fx.rt.effectiveSettings().mailbox;
  const { staleScanMs } = fx.rt.effectiveSettings().health;
  for (let i = 0; i < 16; i++) await fx.w.clock.advanceAsync(childRetryMs);
  assert.equal(gate.attempts, 5, "at 0, 1, 3, 7 and 15 intervals");
  assert.equal(
    fx.w.logger.at("warn").filter((l) => /could not yet be told/.test(l.message)).length,
    1,
  );
  await fx.w.clock.advanceAsync(staleScanMs * 4);
  const before = gate.attempts;
  await fx.w.clock.advanceAsync(staleScanMs);
  assert.equal(gate.attempts, before + 1, "capped at the scan interval");
});
