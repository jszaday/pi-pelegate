// Two owners in one scope both see an exited, never-started ghost mailbox that holds an explicit
// label. The launch frees the label by clearing the ghost; that must happen under the claim, after
// a re-check, or the loser deletes the winner's live state and launches a second child. The race
// is between the owners' processes, so the test plays the winner inside the loser's window: a hook
// on the first `remove`/`claim` the loser makes writes the winner's live state first.
// Negative control: against the pre-fix code the loser removes that live mailbox and launches, so
// `label_taken` and the surviving state assertions fail (see the fix report).

import assert from "node:assert/strict";
import test from "node:test";
import type { MailboxStore } from "../../src/ports/store.ts";
import type { AgentState } from "../../src/ports/records.ts";
import {
  expectFailure,
  expectOk,
  lifecycleWorld,
  type LifecycleWorld,
} from "../support/lifecycle-world.ts";
import { CrashableOwner, crashSide } from "./support/crash-owner.ts";
import { crashAt, entryOf, mailboxes } from "./support/crash2-world.ts";

const WINNER = "eeeeeeee-0000-4000-8000-0000000000ee";

/** A launch whose rollback a crash cut short, then a fresh owner that has told itself about it. */
async function ghostWorld(t: Parameters<typeof lifecycleWorld>[0]) {
  const world = lifecycleWorld(t, { childMode: "silent" });
  await world.startOwner();
  await crashSide(world.owner);
  const doomed = new CrashableOwner(world);
  const restore = crashAt(world, doomed, "kill", { after: true });
  doomed.delegation
    .delegate({ definition: "scout", task: "job", label: "slow" })
    .catch(() => undefined);
  await world.drive(
    new Promise<void>((resolve) => {
      const poll = (): void => (doomed.dead ? resolve() : void setImmediate(poll));
      poll();
    }),
  );
  restore();
  const fresh = world.buildOwner();
  await world.startOwner(fresh);
  await world.flush(8);
  assert.equal(entryOf(world, "slow")!.state.lifecycle, "exited", "the ghost holds the label");
  world.childMode = "run";
  return { world, fresh };
}

/** Runs `fn` once, just before the first call of any listed store method (the loser's window). */
function before(store: MailboxStore, methods: (keyof MailboxStore)[], fn: () => void): () => void {
  const target = store as unknown as Record<string, (...args: unknown[]) => unknown>;
  const originals = methods.map((m) => [m, target[m]!] as const);
  let fired = false;
  for (const [name, original] of originals)
    target[name] = function patched(this: unknown, ...args: unknown[]) {
      if (!fired) {
        fired = true;
        fn();
      }
      return original.apply(this, args);
    };
  return () => {
    for (const [name, original] of originals) target[name] = original;
  };
}

/** The winner's launch, as it lands on disk: live state of a new run over the ghost's mailbox. */
function winnerLands(world: LifecycleWorld): AgentState {
  const store = world.w.store;
  const ghost = entryOf(world, "slow")!;
  const live: AgentState = {
    ...ghost.state,
    runId: WINNER,
    lifecycle: "starting",
    piSessionFile: undefined,
  };
  delete (live as { piSessionFile?: string }).piSessionFile;
  for (const stored of store.list(ghost.mailbox, ["result"]))
    store.delete(ghost.mailbox, "result", stored.record.id);
  store.writeState(ghost.mailbox, live);
  return live;
}

test("two owners race to free a ghost label: the loser re-checks under its claim and leaves the winner's live agent alone", async (t) => {
  const { world, fresh } = await ghostWorld(t);
  const runsBefore = world.runs.length;
  let live: AgentState | undefined;
  const restore = before(world.w.store, ["remove", "reset", "claim"], () => {
    live = winnerLands(world);
  });
  const outcome = await world.drive(
    fresh.delegation.delegate({ definition: "scout", task: "again", label: "slow" }),
  );
  restore();
  assert.ok(live, JSON.stringify(outcome));
  expectFailure(outcome, "label_taken");
  assert.equal(world.runs.length, runsBefore, "no second child was launched");
  assert.equal(mailboxes(world).length, 1);
  assert.equal(entryOf(world, "slow")!.state.runId, WINNER, "the winner's state survived");
  // The claim was released: the winner's mailbox can still be claimed by the next process.
  const again = world.w.store.claim(entryOf(world, "slow")!.mailbox);
  again();
});

test("a ghost label is still freed when nobody races (negative control)", async (t) => {
  const { world, fresh } = await ghostWorld(t);
  expectOk(
    await world.drive(
      fresh.delegation.delegate({ definition: "scout", task: "again", label: "slow" }),
    ),
  );
  assert.equal(mailboxes(world).length, 1);
  assert.notEqual(entryOf(world, "slow")!.state.lifecycle, "exited");
});

test("clearing the ghost fails: the launch fails with the cause and an action, and the claim is released", async (t) => {
  const { world, fresh } = await ghostWorld(t);
  const store = world.w.store;
  const original = store.reset;
  store.reset = () => {
    throw new Error("EACCES: permission denied, unlink 'state.json'");
  };
  let error;
  try {
    error = expectFailure(
      await world.drive(
        fresh.delegation.delegate({ definition: "scout", task: "again", label: "slow" }),
      ),
      "io",
    );
  } finally {
    store.reset = original;
  }
  assert.match(error.message, /EACCES/, "the cause");
  assert.ok(error.action.length > 0, "an action");
  assert.equal(entryOf(world, "slow")!.state.lifecycle, "exited", "the ghost is untouched");
  const release = store.claim(entryOf(world, "slow")!.mailbox);
  release();
  expectOk(
    await world.drive(
      fresh.delegation.delegate({ definition: "scout", task: "again", label: "slow" }),
    ),
  );
});
