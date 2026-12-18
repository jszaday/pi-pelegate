// Cross-version check of the change journal's shadow mode (#254): a store from the published 0.4.0
// build next to this branch's. Opt in with PELEGATE_V040_TREE=<an installed @jszaday/pelegate@0.4.0
// directory>, for example after `npm install --prefix <dir> @jszaday/pelegate@0.4.0` and then
// <dir>/node_modules/@jszaday/pelegate. Without it the tests skip with a reason; when CI is set they
// fail instead, so a missing or wrong tree cannot pass silently (the validate jobs install 0.4.0).
//
// Direction 1: a 0.4.0 writer (it has no notice hook) writes in a child process while this branch's
// shadow reader watches; its writes must count as unannounced, and this branch's own write, as a
// negative control, as matched.
// Direction 2: this branch's store announces its writes into a journal; a 0.4.0 store must list,
// read, scan and sweep the same mailboxes unaffected, and leave the journal files untouched.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { KINDS } from "../src/kinds/registry.ts";
import { createJournalNotifier } from "../src/store/journal-notifier.ts";
import { createJournalShadow } from "../src/store/journal-shadow.ts";
import { FileMailboxStore } from "../src/store/mailbox.ts";
import { FakeClock } from "./support/fake-clock.ts";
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
// Shadow is opt-in (the default is scan), and this test is about shadow mode.
const settings = settingsWith({ journal: { mode: "shadow" } as never });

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

test(
  "a 0.4.0 writer's unannounced writes are flagged by this branch's shadow reader",
  { skip },
  async (t) => {
    const { dir, clock, notifier, store } = world(t);
    // This branch's own write opens the journal and, as the negative control, must be matched.
    const own = store.locate("scope-session", "own");
    store.claim(own)();
    notifier.flush();
    const shadow = createJournalShadow({
      journalDir: join(dir, "journal"),
      locksDir: join(dir, "locks"),
      hostId: "owner-host",
      settings: () => settings,
      clock,
    });
    t.after(() => shadow.close());
    shadow.poll();
    store.writeState(own, agentState({ label: "own" }));
    notifier.flush();
    shadow.poll();
    shadow.observe([{ mailbox: basename(own), changes: ["state"] }]);
    clock.advance(settings.journal.noticeGraceMs * 3);
    assert.equal(shadow.stats().matched, 1, JSON.stringify(shadow.stats()));
    assert.equal(shadow.stats().unannounced, 0, "control: an announced write is not flagged");

    const written = child(dir, "write");
    const theirs = written["mailbox"] as string;
    assert.equal(readJournal(dir).flatMap((s) => s.notices).length, 2, "0.4.0 added no notice");
    shadow.poll();
    shadow.observe([{ mailbox: basename(theirs), changes: ["state"] }]);
    clock.advance(settings.journal.noticeGraceMs * 3);
    const stats = shadow.stats();
    assert.equal(stats.unannounced, 1, JSON.stringify(stats));
    assert.equal(stats.matched, 1, "the 0.4.0 write matched nothing");
    assert.equal(stats.unattributed, 0);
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
