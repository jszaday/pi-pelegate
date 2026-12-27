import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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

test("a second settler leaves the agent to the first, so it is not resumed under it (#26)", async (t) => {
  const w = setup(t);
  const agent = await launchAgent(w, { withTerminal: false });
  const slow = pausedAtAppend(w.store);
  const first = settleWith(w, slow.store, agent);
  await slow.paused;
  assert.deepEqual(await settleWith(w, otherStore(w), agent), { marked: false, skipped: "busy" });
  // Still live, so a resume, which refuses a live agent, cannot start here.
  assert.deepEqual(w.store.readState(agent.mailbox), agent.state);
  assert.match(w.logger.at("info").at(-1)?.message ?? "", /settle claim.*end that process/);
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
  assert.deepEqual(put, { marked: false, skipped: "busy" });
  assert.deepEqual(w.store.readState(agent.mailbox), agent.state);
  release!();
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
