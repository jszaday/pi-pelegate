// Dropped notices against the owner's shadow counters (#271), with real writer processes: a child
// that knows it dropped notices and closes within journal.noticeGraceMs must have its misses counted
// unattributed, not unannounced (an older build), although its process is gone by the time the
// owner settles them. A child killed outright records nothing; that residual is pinned here too.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ShadowStats } from "../src/ports/journal-shadow.ts";
import type { NotifierStats } from "../src/store/journal-notifier.ts";
import { createJournalShadow } from "../src/store/journal-shadow.ts";
import { FakeClock } from "./support/fake-clock.ts";
import { readRegistry } from "./support/journal-notices.ts";
import { settingsWith } from "./support/store-fixtures.ts";

const CHILD = new URL("./support/journal-drop-child.fixture.ts", import.meta.url).pathname;
const settings = settingsWith({ journal: { mode: "shadow" } as never });

interface Outcome {
  child: { mailboxes: string[]; stats: NotifierStats };
  signal: NodeJS.Signals | null;
  stats: ShadowStats;
  registry: Record<string, unknown>[];
}

function run(t: TestContext, mode: "overflow-close" | "failing-close" | "kill"): Outcome {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-shadow-drops-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The owner's clock starts at the real time, so the child's registry times read as fresh.
  const clock = new FakeClock(Date.now());
  const shadow = createJournalShadow({
    journalDir: join(dir, "journal"),
    locksDir: join(dir, "locks"),
    hostId: "owner-host",
    settings: () => settings,
    clock,
  });
  t.after(() => shadow.close());
  shadow.poll(); // no journal yet: every series the child creates is read from byte 0
  const result = spawnSync(process.execPath, [CHILD, dir, mode], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.error, undefined);
  const line = result.stdout.trim().split("\n").pop() ?? "";
  assert.ok(line.startsWith("{"), `child output: ${result.stdout} ${result.stderr}`);
  const child = JSON.parse(line) as Outcome["child"];
  // The child has exited; the owner's walk now reports every mailbox it wrote. Each was created
  // after the walk's first sync, so the walk reports it as `other` (#289), as the owner watcher does
  // a mailbox it finds then: one unit per mailbox, which any notice of that mailbox explains.
  shadow.poll();
  shadow.observe(child.mailboxes.map((mailbox) => ({ mailbox, changes: ["other"] })));
  clock.advance(settings.journal.noticeGraceMs * 3);
  shadow.poll();
  return { child, signal: result.signal, stats: shadow.stats(), registry: readRegistry(dir) };
}

test("a child that overflows its queue and closes at once: its misses are unattributed, not unannounced", (t) => {
  const r = run(t, "overflow-close");
  assert.equal(r.signal, null);
  const { written, dropped } = r.child.stats;
  assert.ok(dropped > 0, `the child dropped notices: ${JSON.stringify(r.child.stats)}`);
  assert.equal(written + dropped, r.child.mailboxes.length, "every write was announced or dropped");
  assert.equal(r.stats.matched, written, JSON.stringify(r.stats));
  assert.equal(r.stats.unattributed, dropped, JSON.stringify(r.stats));
  assert.equal(r.stats.unannounced, 0, JSON.stringify(r.stats));
  assert.equal(r.registry.length, 1, "the closed writer's record is kept as evidence");
  assert.equal(typeof r.registry[0]!.closedAt, "number");
  assert.equal((r.registry[0]!.stats as NotifierStats).state, "off");
  assert.equal((r.registry[0]!.stats as NotifierStats).dropped, dropped);
});

test("a child whose journal fails and closes at once: its misses are unattributed, not unannounced", (t) => {
  const r = run(t, "failing-close");
  assert.equal(r.signal, null);
  const { written, dropped } = r.child.stats;
  assert.equal(written, 1, "only the first write reached the journal");
  assert.equal(dropped, r.child.mailboxes.length - 1, JSON.stringify(r.child.stats));
  assert.equal(r.stats.matched, 1, JSON.stringify(r.stats));
  assert.equal(r.stats.unattributed, dropped, JSON.stringify(r.stats));
  assert.equal(r.stats.unannounced, 0, JSON.stringify(r.stats));
  assert.equal(r.registry.length, 1, "the failed series' record is kept, marked closed");
  assert.equal(typeof r.registry[0]!.closedAt, "number");
});

test("a child killed with notices still queued records nothing: those misses count as unannounced (the residual)", (t) => {
  const r = run(t, "kill");
  assert.equal(r.signal, "SIGKILL");
  assert.equal(r.child.stats.written, 1, "the burst was still queued at the kill");
  const lost = r.child.mailboxes.length - 1;
  assert.equal(r.stats.matched, 1, JSON.stringify(r.stats));
  assert.equal(r.stats.unannounced, lost, JSON.stringify(r.stats));
  assert.equal(r.stats.unattributed, 0, JSON.stringify(r.stats));
  assert.equal(
    r.registry.length,
    1,
    "the killed writer's record stays as its last refresh left it",
  );
  assert.equal(r.registry[0]!.closedAt, undefined);
  assert.equal((r.registry[0]!.stats as NotifierStats).dropped, 0);
});
