// Cross-version check of the change journal (#254): a store from the published 0.4.0
// build next to this branch's. Opt in with PELEGATE_V040_TREE=<an installed @jszaday/pelegate@0.4.0
// directory>, for example after `npm install --prefix <dir> @jszaday/pelegate@0.4.0` and then
// <dir>/node_modules/@jszaday/pelegate. Without it the tests skip with a reason; when CI is set they
// fail instead, so a missing or wrong tree cannot pass silently (the validate jobs install 0.4.0).
//
// Direction 1: a 0.4.0 writer (it has no notice hook) writes in a child process while this branch's
// owner reads the journal (the real follower, reconcile scheduler and alerts, as OwnerSide wires
// them); its writes must be found by the reconcile scan and alerted as unannounced, and this
// branch's own write, as a negative control, must not. Until #320 this compared notices with the
// walk in the removed shadow mode.
// Direction 2: this branch's store announces its writes into a journal; a 0.4.0 store must list,
// read, scan and sweep the same mailboxes unaffected, and leave the journal files untouched.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { KINDS } from "../src/kinds/registry.ts";
import { createJournalNotifier } from "../src/store/journal-notifier.ts";
import { createJournalAlerts, unannouncedWaitMs } from "../src/services/journal-alerts.ts";
import { createReconcileScheduler } from "../src/services/journal-reconcile.ts";
import { RegistryAttribution } from "../src/store/journal-attribution.ts";
import { createJournalFollower } from "../src/store/journal-follower.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { CapturingLogger, RecordingNotifier } from "./support/service-harness.ts";
import { readJournal } from "./support/journal-notices.ts";
import { agentState, request, settingsWith, uuid } from "./support/store-fixtures.ts";

const tree = process.env["PELEGATE_V040_TREE"];
const problem = tree
  ? !existsSync(join(tree, "dist", "store", "mailbox.js")) &&
    `PELEGATE_V040_TREE has no dist/store/mailbox.js: point it at the installed @jszaday/pelegate@0.4.0 directory`
  : "set PELEGATE_V040_TREE to an installed @jszaday/pelegate@0.4.0 directory to run the cross-version check";
const inCi = Boolean(process.env["CI"]);
/** Skips locally without the tree; in CI the tests run and fail on it. */
const skip = inCi ? false : problem;

test("CI has the 0.4.0 tree the cross-version tests need", { skip: !inCi }, () => {
  assert.equal(problem, false, String(problem));
});

const CHILD = new URL("./support/journal-v040-child.fixture.ts", import.meta.url).pathname;
const settings = settingsWith();

function child(dir: string, mode: "write" | "read", mailbox = ""): Record<string, unknown> {
  const out = execFileSync(process.execPath, [CHILD, tree as string, dir, mode, mailbox], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return JSON.parse(out.trim().split("\n").pop() as string) as Record<string, unknown>;
}

/** Every file under `root` with its size and mtime, for before/after comparison. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else out.push(`${p}:${s.size}:${s.mtimeMs}`);
    }
  };
  walk(root);
  return out;
}

function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-xver-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = new FakeClock(1700000000000);
  const notifier = createJournalNotifier({
    dataRoot: dir,
    settings: () => settings,
    clock,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => crypto.randomUUID(),
    pid: process.pid,
    schedule: (fn) => fn(),
    version: "test",
  });
  t.after(() => notifier.close());
  const store = new FileMailboxStore({
    mailboxRoot: join(dir, "mailboxes"),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
    notices: notifier,
  });
  return { dir, clock, notifier, store };
}

/** This branch's owner reading the journal: follower, reconcile scheduler and alerts. */
async function journalOwner(
  t: TestContext,
  dir: string,
  clock: FakeClock,
  store: FileMailboxStore,
) {
  const logger = new CapturingLogger();
  const user = new RecordingNotifier();
  const follower = createJournalFollower({
    journalDir: join(dir, "journal"),
    settings: () => settings,
    clock,
  });
  const reconcile = createReconcileScheduler({
    clock,
    logger,
    settings,
    store,
    scopeId: "scope-session",
    follower,
  });
  const alerts = createJournalAlerts({
    clock,
    logger,
    settings,
    notifier: user,
    follower,
    reconcile,
    attribution: new RegistryAttribution({
      journalDir: join(dir, "journal"),
      locksDir: join(dir, "locks"),
      hostId: "owner-host",
      settings: () => settings,
    }),
  });
  t.after(async () => {
    await reconcile.stop();
    await alerts.stop();
    follower.close();
  });
  await alerts.start();
  await reconcile.start();
  /** Owner time passing: the follower polls at its fallback interval, as the owner watcher does. */
  const pass = async (ms: number) => {
    const step = settings.mailbox.watchFallbackPollMs;
    for (let left = ms; left > 0; left -= step) {
      await clock.advanceAsync(Math.min(step, left));
      follower.poll();
      await clock.advanceAsync(0);
    }
  };
  /** One reconcile interval, then the wait after which a change it found is judged. */
  const judge = () =>
    pass(
      settings.journal.reconcileMs +
        unannouncedWaitMs(settings) +
        settings.mailbox.watchFallbackPollMs,
    );
  const older = () => user.alerts.filter((a) => /does not announce/.test(a.text));
  return { alerts, pass, judge, older };
}

test(
  "a 0.4.0 writer's unannounced writes are found and alerted by this branch's journal owner",
  { skip },
  async (t) => {
    const { dir, clock, notifier, store } = world(t);
    // This branch's own write opens the journal before the owner starts.
    const own = store.locate("scope-session", "own");
    store.claim(own)();
    store.writeState(own, agentState({ label: "own", updatedAt: clock.now() }));
    notifier.flush();
    const o = await journalOwner(t, dir, clock, store);
    await o.pass(settings.mailbox.watchFallbackPollMs); // the baseline and its scan
    // The negative control: an announced write is not flagged.
    store.writeState(own, agentState({ label: "own", contextPercent: 7, updatedAt: clock.now() }));
    notifier.flush();
    await o.judge();
    assert.equal(o.alerts.stats().unannounced, 0, JSON.stringify(o.alerts.stats()));
    assert.deepEqual(o.older(), []);

    const announced = readJournal(dir).flatMap((s) => s.notices).length;
    child(dir, "write");
    assert.equal(
      readJournal(dir).flatMap((s) => s.notices).length,
      announced,
      "0.4.0 added no notice",
    );
    await o.judge();
    const stats = o.alerts.stats();
    assert.equal(stats.unannounced, 1, JSON.stringify(stats));
    assert.equal(stats.unattributed, 0);
    assert.equal(o.older().length, 1, "the user is told once");
  },
);

test(
  "a 0.4.0 store works unaffected beside this branch's journal and notices",
  { skip },
  async (t) => {
    const { dir, notifier, store } = world(t);
    const box = store.locate("scope-session", "worker");
    store.claim(box)();
    store.writeState(box, agentState());
    await store.append(box, "request", request(1));
    await store.markProcessed(box, "child", uuid(1));
    notifier.flush();
    assert.ok(existsSync(join(dir, "journal", "format.json")), "the journal is present");
    assert.ok(readJournal(dir).flatMap((s) => s.notices).length >= 4);
    assert.ok(readdirSync(join(dir, "locks")).some((n) => n.startsWith("journal-series-")));

    const before = snapshot(join(dir, "journal"));
    const seen = child(dir, "read", box);
    assert.deepEqual(
      seen["listed"],
      store.list(box, ["request"]).map((r) => r.record.id),
    );
    assert.deepEqual(seen["listed"], [uuid(1)]);
    assert.equal(seen["read"], uuid(1));
    assert.equal(seen["state"], "worker");
    assert.deepEqual(seen["processed"], [uuid(1)]);
    assert.deepEqual(seen["scanned"], ["worker"]);
    assert.equal(seen["scanIssues"], 0);
    assert.equal(seen["sweepIssues"], 0);
    assert.deepEqual(
      snapshot(join(dir, "journal")),
      before,
      // Cannot fail by construction: 0.4.0 has no journal code, so it never touches these files.
      // Kept as a guard against a future 0.4.x that does.
      "0.4.0 left the journal files untouched",
    );
  },
);
