import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { serviceWorld, type ServiceWorld } from "../../test/support/service-harness.ts";
import { launchAgent } from "../../test/support/status-world.ts";
import { result } from "../../test/support/store-fixtures.ts";
import { KINDS } from "../kinds/registry.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { settleDeadAgent, type SettleDeps } from "./status-exit.ts";

function setup(t: test.TestContext): ServiceWorld {
  const w = serviceWorld();
  t.after(w.cleanup);
  return w;
}

/** The store a second owner process on the same data root has: nothing shared in memory. */
function otherStore(w: ServiceWorld): FileMailboxStore {
  return new FileMailboxStore({
    mailboxRoot: join(w.dir, "mailboxes"),
    peersRoot: join(w.dir, "peers"),
    locksDir: join(w.dir, "locks"),
    kinds: KINDS,
    settings: () => w.settings,
    clock: w.clock,
    logger: w.logger,
  });
}

function settleWith(
  w: ServiceWorld,
  store: SettleDeps["store"],
  agent: { mailbox: string; runId: string },
) {
  return settleDeadAgent({ ...w.deps, hc: w.hc, store }, agent.mailbox, agent.runId, {
    gone: true,
    coreId: "fake-core",
  });
}

/** What a settle reports while this process holds the claim. */
const busy = (mailbox: string, pid: number = process.pid) => ({
  marked: false,
  skipped: "busy",
  held: { claim: join(mailbox, ".settling"), pid },
});

const results = (w: ServiceWorld, mailbox: string) => w.store.list(mailbox, ["result"]);

/** `store`, stopped at its first append until `resume`: the gap another process runs in. */
function pausedAtAppend(store: FileMailboxStore) {
  let resume!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => (resume = resolve));
  const paused = new Promise<void>((resolve) => (reached = resolve));
  const append: FileMailboxStore["append"] = async (mailbox, kind, record) => {
    reached();
    await gate;
    return store.append(mailbox, kind, record);
  };
  const wrapped: SettleDeps["store"] = {
    readState: store.readState.bind(store),
    writeState: store.writeState.bind(store),
    list: store.list.bind(store),
    claimSettle: store.claimSettle.bind(store),
    append,
  };
  return { store: wrapped, paused, resume };
}

test("two processes settling one agent leave one stand-in result (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const outcomes = await Promise.all([
    settleWith(w, w.store, agent),
    settleWith(w, otherStore(w), agent),
  ]);
  assert.equal(results(w, agent.mailbox).length, 1, "the owner is told once");
  assert.equal(outcomes.filter((o) => o.marked).length, 1);
  assert.equal(w.store.readState(agent.mailbox)?.lifecycle, "exited");
});

test("a result the child writes after the settle's check leaves no stand-in beside it (#479)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const slow = pausedAtAppend(w.store);
  const settling = settleWith(w, slow.store, agent);
  await slow.paused;
  const real = { ...result(1, agent.requestId!), runId: agent.runId };
  await otherStore(w).append(agent.mailbox, "result", real);
  slow.resume();
  assert.deepEqual(await settling, { marked: true });
  assert.deepEqual(
    results(w, agent.mailbox).map((r) => r.record.id),
    [real.id],
  );
  const state = w.store.readState(agent.mailbox);
  assert.deepEqual([state?.lifecycle, state?.completedRequestId], ["exited", agent.requestId]);
  assert.equal(state?.activeRequestId, undefined);
});

test("a result for another request does not keep the stand-in out (#479)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const slow = pausedAtAppend(w.store);
  const settling = settleWith(w, slow.store, agent);
  await slow.paused;
  const other = { ...result(1, w.ids.uuid()), runId: agent.runId };
  await otherStore(w).append(agent.mailbox, "result", other);
  slow.resume();
  const outcome = await settling;
  assert.equal(outcome.requestId, agent.requestId);
  assert.deepEqual(
    results(w, agent.mailbox).map((r) => r.record.id),
    [other.id, outcome.syntheticRecordId],
  );
});

test("an old result that cannot be read does not keep a new one out (#479)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const old = await w.store.append(agent.mailbox, "result", {
    ...result(1, w.ids.uuid()),
    runId: agent.runId,
  });
  const directory = join(agent.mailbox, "to-owner");
  const file = join(
    directory,
    readdirSync(directory).find((n) => n.includes(old.record.id))!,
  );
  chmodSync(file, 0o000);
  const next = { ...result(2, agent.requestId!), runId: agent.runId };
  const stored = await otherStore(w)
    .append(agent.mailbox, "result", next)
    .finally(() => chmodSync(file, 0o600));
  assert.equal(stored.record.id, next.id);
  assert.ok(w.logger.at("warn").some((l) => /fix its permissions or remove it/.test(l.message)));
});

test("a result known to answer the request is not passed over when it cannot be read (#479)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const first = await w.store.append(agent.mailbox, "result", {
    ...result(1, agent.requestId!),
    runId: agent.runId,
  });
  const directory = join(agent.mailbox, "to-owner");
  const file = join(
    directory,
    readdirSync(directory).find((n) => n.includes(first.record.id))!,
  );
  chmodSync(file, 0o000);
  const next = { ...result(2, agent.requestId!), runId: agent.runId };
  await assert
    .rejects(w.store.append(agent.mailbox, "result", next), /EACCES/)
    .finally(() => chmodSync(file, 0o600));
  assert.equal(results(w, agent.mailbox).length, 1);
});

test("a second settler leaves the agent to the first, so it is not resumed under it (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const slow = pausedAtAppend(w.store);
  const first = settleWith(w, slow.store, agent);
  await slow.paused;
  assert.deepEqual(await settleWith(w, otherStore(w), agent), busy(agent.mailbox));
  // Still live, so a resume, which refuses a live agent, cannot start here.
  assert.deepEqual(w.store.readState(agent.mailbox), agent.state);
  assert.match(
    w.logger.at("info").at(-1)?.message ?? "",
    new RegExp(`process ${process.pid} holds its settle claim .*\\.settling.*end that process`),
  );
  slow.resume();
  assert.equal((await first).marked, true);
});

test("a settle does not write over a run resumed while it waited (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const slow = pausedAtAppend(w.store);
  const first = settleWith(w, slow.store, agent);
  await slow.paused;
  // Another process stops the agent and resumes it, neither of which takes the settle claim.
  const second = otherStore(w);
  const release = second.claim(agent.mailbox);
  const resumed = { ...agent.state, runId: w.ids.uuid(), lifecycle: "starting" as const };
  second.writeState(agent.mailbox, resumed);
  release();
  slow.resume();
  assert.equal((await first).skipped, "superseded");
  assert.deepEqual(w.store.readState(agent.mailbox), resumed);
});

test("a stop fence set while the stand-in result is written is kept (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const slow = pausedAtAppend(w.store);
  const settling = settleWith(w, slow.store, agent);
  await slow.paused;
  otherStore(w).writeState(agent.mailbox, { ...agent.state, stoppingAt: 7 });
  slow.resume();
  await settling;
  const state = w.store.readState(agent.mailbox);
  assert.deepEqual([state?.stoppingAt, state?.lifecycle], [7, "exited"]);
});

test("a held claim puts off clearing what an exited agent still names (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false, lifecycle: "exited" });
  await w.store.append(agent.mailbox, "result", {
    ...result(1, agent.requestId!),
    runId: agent.runId,
  });
  const release = otherStore(w).claimSettle(agent.mailbox);
  const put = await settleWith(w, w.store, agent);
  assert.deepEqual(put, busy(agent.mailbox));
  assert.deepEqual(w.store.readState(agent.mailbox), agent.state);
  assert.ok(typeof release === "function");
  release();
  assert.equal((await settleWith(w, w.store, agent)).cleared, true);
});

test("a child process still holding its startup claim does not put off the settle (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const release = otherStore(w).claim(agent.mailbox);
  t.after(release);
  assert.equal((await settleWith(w, w.store, agent)).marked, true);
});

for (const step of ["append", "writeState"] as const)
  test(`a settler that died before ${step} does not block the agent (#26)`, async (t) => {
    const w = setup(t);
    const agent = await launchAgent(w, { withTerminal: false });
    // The dead settler: it took the claim, and for the later step appended its result, then exited.
    if (step === "writeState")
      await w.store.append(agent.mailbox, "result", {
        ...result(1, agent.requestId!),
        runId: agent.runId,
      });
    const lock = new URL("../store/lock.ts", import.meta.url).href;
    execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      `const { claimProcessLock } = await import(${JSON.stringify(lock)});
       claimProcessLock(${JSON.stringify(join(agent.mailbox, ".settling"))});
       process.exit(0);`,
    ]);
    assert.ok(existsSync(join(agent.mailbox, ".settling")), "the dead settler left its claim");
    const outcome = await settleWith(w, w.store, agent);
    assert.equal(outcome.marked, true);
    assert.equal(results(w, agent.mailbox).length, 1);
    assert.equal(w.store.readState(agent.mailbox)?.lifecycle, "exited");
  });

/** Whether no process holds the settle claim now. */
function claimFree(w: ServiceWorld, mailbox: string): boolean {
  const taken = otherStore(w).claimSettle(mailbox);
  if (typeof taken !== "function") return false;
  taken();
  return true;
}

test("the last screen is read before the settle claim is taken, which is released after (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w);
  w.hc.exit(agent.term!.address);
  const free: boolean[] = [];
  const read = w.hc.read.bind(w.hc);
  w.hc.read = (...args) => {
    free.push(claimFree(w, agent.mailbox));
    return read(...args);
  };
  const outcome = await settleDeadAgent(
    { ...w.deps, hc: w.hc, store: w.store },
    agent.mailbox,
    agent.runId,
    { gone: false, terminalId: agent.term!.address, coreId: "fake-core" },
  );
  assert.equal(outcome.marked, true);
  assert.deepEqual(free, [true]);
  assert.ok(claimFree(w, agent.mailbox));
});

test("a settle that fails, or only clears leftovers, releases its claim (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const failing = pausedAtAppend(w.store);
  failing.store.append = async () => {
    throw new Error("disk full");
  };
  await assert.rejects(settleWith(w, failing.store, agent), /disk full/);
  assert.ok(claimFree(w, agent.mailbox));
  const exited = await launchAgent(w, {
    label: "done",
    withTerminal: false,
    lifecycle: "exited",
    withRequest: false,
    state: { pendingAskId: w.ids.uuid() },
  });
  assert.equal((await settleWith(w, w.store, exited)).cleared, true);
  assert.ok(claimFree(w, exited.mailbox));
});

test("claiming the settle of an absent mailbox does not create it (#26)", (t) => {
  const w = setup(t);
  const mailbox = w.store.locate(w.identity.scopeId, "gone");
  const taken = w.store.claimSettle(mailbox);
  assert.ok(typeof taken === "function");
  taken();
  assert.equal(existsSync(mailbox), false);
});

test("a damaged settle claim is reported with its path and what to do (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  writeFileSync(join(agent.mailbox, ".settling"), "not a claim directory");
  await assert.rejects(
    settleWith(w, w.store, agent),
    /\.settling is unreadable or damaged; delete it and the next scan settles the agent/,
  );
  rmSync(join(agent.mailbox, ".settling"));
  assert.equal((await settleWith(w, w.store, agent)).marked, true);
});

test("a holder's pid taken by another user's process keeps the settle claim held (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  // A pid above any platform's limit, so only the mock decides what a signal to it says.
  const pid = 2 ** 30;
  const id = "11111111-1111-4111-8111-111111111111";
  mkdirSync(join(agent.mailbox, ".settling"));
  writeFileSync(join(agent.mailbox, ".settling", `${pid}-${id}`), JSON.stringify({ pid, id }));
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (target: number, signal?: string | number) => {
    if (target === pid) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    return kill(target, signal);
  });
  assert.deepEqual(await settleWith(w, w.store, agent), busy(agent.mailbox, pid));
  assert.match(w.logger.at("info").at(-1)?.message ?? "", new RegExp(`process ${pid} holds`));
});
