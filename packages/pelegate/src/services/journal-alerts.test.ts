// The owner's journal alerts (#281, docs/design-mailbox-journal.md section 7.2). The
// follower, the reconcile scheduler and the attribution are stubs that serve the shapes of their
// ports, so these tests drive the comparison directly; the OwnerSide tests run it over the real
// store and journal.
import assert from "node:assert/strict";
import test from "node:test";
import type { MissAttribution } from "../ports/journal-alerts.ts";
import type { JournalBatch, JournalSubscriber } from "../ports/journal-follower.ts";
import type { ReconcileSubscriber, ReconcileTrigger } from "../ports/journal-reconcile.ts";
import type { MailboxEntry, MailboxIssue } from "../ports/store.ts";
import { FakeClock } from "../../test/support/fake-clock.ts";
import { CapturingLogger, RecordingNotifier } from "../../test/support/service-harness.ts";
import { agentState, settingsWith } from "../../test/support/store-fixtures.ts";
import { createJournalAlerts, noticeExplains, unannouncedWaitMs } from "./journal-alerts.ts";

const A = "a".repeat(32);
const B = "b".repeat(32);
const path = (name: string): string => `/data/mailboxes/${name}`;
const OLDER = /does not announce its writes/;
const INACTIVE = /has not been followed/;
/** Each test mailbox's agent label, so an alert's names can be checked. */
const LABELS: Record<string, string> = { [A]: "alpha", [B]: "beta" };

/** A registry view the test sets; records the interval starts it was asked about. */
function stubAttribution(answer: (since: number) => boolean = () => false) {
  const asked: number[] = [];
  const attribution: MissAttribution = {
    writerFailedOrDied: (since) => (asked.push(since), answer(since)),
  };
  return { attribution, asked };
}

function setup(t: test.TestContext, options: { attribution?: MissAttribution } = {}) {
  const clock = new FakeClock(1_000_000);
  const settings = settingsWith();
  const logger = new CapturingLogger();
  const notifier = new RecordingNotifier();
  const followers = new Set<JournalSubscriber>();
  const scanners = new Set<ReconcileSubscriber>();
  const alerts = createJournalAlerts({
    clock,
    logger,
    settings,
    notifier,
    follower: { subscribe: (s) => (followers.add(s), () => followers.delete(s)) },
    reconcile: { subscribe: (s) => (scanners.add(s), () => scanners.delete(s)) },
    attribution: options.attribution ?? stubAttribution().attribution,
  });
  t.after(() => alerts.stop());
  /** One follower poll: the notices it read, as `[mailbox, kind]` pairs. */
  const batch = (
    notices: readonly (readonly [string, string])[] = [],
    over: Partial<JournalBatch> = {},
  ) => {
    const changed = new Map<string, string[]>();
    for (const [mailbox, kind] of notices)
      changed.set(mailbox, [...(changed.get(mailbox) ?? []), kind]);
    const b: JournalBatch = {
      at: clock.now(),
      active: true,
      complete: true,
      changed: [...changed].map(([mailbox, kinds]) => ({
        mailbox,
        notices: kinds.length,
        kinds,
        gapsUs: [],
        scopes: [],
        unscoped: true,
      })),
      reconcile: [],
      series: { found: 0, created: 0, tornCompleted: 0 },
      ...over,
    };
    for (const s of followers) s(b);
  };
  /** One reconcile scan that found these mailboxes with these state versions. */
  const scan = (
    states: Record<string, number>,
    over: { triggers?: ReconcileTrigger[]; issues?: MailboxIssue[] } = {},
  ) => {
    const entries: MailboxEntry[] = Object.entries(states).map(([name, v]) => ({
      mailbox: path(name),
      state: agentState({ updatedAt: v, label: LABELS[name] ?? name }),
    }));
    for (const s of scanners)
      s({
        at: clock.now(),
        triggers: over.triggers ?? ["interval"],
        reasons: [],
        entries,
        issues: over.issues ?? [],
      });
  };
  const { reconcileMs, noticeGraceMs, quietWindowMs } = settings.journal;
  /** How long after a scan an unexplained change waits for a writer's published drops. */
  const waitMs = unannouncedWaitMs(settings);
  /** Advances the clock with a follower poll every second, as the owner watcher polls. */
  const run = (ms: number, notices: () => readonly (readonly [string, string])[] = () => []) => {
    const step = settings.mailbox.watchFallbackPollMs;
    for (let left = ms; left > 0; left -= step) {
      clock.advance(Math.min(step, left));
      batch(notices());
    }
  };
  const older = () => notifier.alerts.filter((a) => OLDER.test(a.text));
  const inactive = () => notifier.alerts.filter((a) => INACTIVE.test(a.text));
  return {
    clock,
    settings,
    logger,
    notifier,
    alerts,
    batch,
    scan,
    run,
    older,
    inactive,
    reconcileMs,
    noticeGraceMs,
    quietWindowMs,
    waitMs,
  };
}

/** Started, followed, with a first scan: the comparison's baseline. */
async function started(t: test.TestContext, options: Parameters<typeof setup>[1] = {}) {
  const s = setup(t, options);
  await s.alerts.start();
  s.batch();
  s.scan({ [A]: 1 });
  return s;
}

// Mutations tried: the alert raised at the grace (before a published drop can reach the follower);
// raised for every unannounced change. Each fails an assertion below.
// The wait is two journal.registryRefreshMs plus mailbox.watchFallbackPollMs (a writer's later drop
// is published at its next refresh, read at the follower's next registry read, on the poll that
// makes it). Mutations tried: the wait without the poll term, or with one refresh; the alert
// without the agent's label. Each fails below.
test("journal alerts (#281): an unannounced state change raises one warning naming the agent, two registry refreshes and a poll after the scan", async (t) => {
  const s = await started(t);
  s.clock.advance(s.reconcileMs);
  s.scan({ [A]: 2 }); // an older build rewrote A's state: no notice
  s.run(s.waitMs - 1000);
  assert.equal(
    s.older().length,
    0,
    "not before a writer's drop could have been published and read",
  );
  s.run(1000);
  assert.equal(s.older().length, 1);
  assert.equal(s.older()[0]!.level, "warning");
  assert.match(s.older()[0]!.text, /journal\.reconcileMs/);
  assert.match(s.older()[0]!.text, /changed agent "alpha" in this data root/);
  assert.doesNotMatch(s.older()[0]!.text, /0\.4/, "no version number to go stale");
  const { registryRefreshMs } = s.settings.journal;
  assert.equal(s.waitMs, 2 * registryRefreshMs + s.settings.mailbox.watchFallbackPollMs);
  assert.equal(s.alerts.stats().unannounced, 1);
  assert.ok(
    s.logger
      .at("info")
      .some(
        (l) => /agent "alpha" that no notice announced/.test(l.message) && l.fields?.mailbox === A,
      ),
    "every unannounced change is logged",
  );
});

// Mutations tried: the episode not restarted by a later change (the alert comes back while the
// older build still writes); the window never ending (no second alert). Each fails below.
test("journal alerts (#281): once per episode, which ends only journal.quietWindowMs after the last unannounced change", async (t) => {
  const s = await started(t);
  let version = 1;
  const olderWrite = () => {
    s.clock.advance(s.reconcileMs);
    s.scan({ [A]: ++version });
    s.run(s.waitMs);
  };
  olderWrite();
  const first = s.clock.now();
  s.clock.advance(s.quietWindowMs / 2);
  olderWrite();
  const last = s.clock.now();
  assert.equal(s.older().length, 1, "the second change is in the same episode");
  assert.equal(s.alerts.stats().unannounced, 2);
  // Past the first change's window, inside the last one's.
  s.clock.advance(first + s.quietWindowMs - s.clock.now() + 1);
  olderWrite();
  assert.equal(s.older().length, 1, "the window restarted with each change");
  s.clock.advance(s.clock.now() - last + s.quietWindowMs);
  olderWrite();
  assert.equal(s.older().length, 2, "a quiet window with none ends the episode");
  assert.equal(s.alerts.stats().alerts, 2);
});

// The #281 review: a notice heard after a scan, in the same millisecond, belongs to the next
// interval. Mutation: an `at > since` test on the notices heard. Fails: the notice is ignored.
// The #281 cold review: a notice heard after the grace still explains the change at the second
// stage. Mutation: the second stage not re-checking the notices. Fails the last case.
test("journal alerts (#281): a state notice heard since the previous scan, in its millisecond too, or after this one and before the next, explains the change", async (t) => {
  for (const when of [
    "same millisecond",
    "before the scan",
    "within the grace",
    "after the grace, before the next scan",
  ] as const) {
    const s = await started(t);
    if (when === "same millisecond") s.batch([[A, "state"]]);
    s.clock.advance(s.reconcileMs - 1000);
    if (when === "before the scan") s.batch([[A, "state"]]);
    s.clock.advance(1000);
    s.scan({ [A]: 2 });
    if (when === "within the grace") s.batch([[A, "state"]]);
    if (when === "after the grace, before the next scan") {
      s.run(s.noticeGraceMs * 2);
      s.batch([[A, "state"]]);
    }
    s.run(s.waitMs);
    assert.equal(s.older().length, 0, when);
    assert.equal(s.alerts.stats().unannounced, 0, when);
  }
});

test("journal alerts (#281): a notice heard before the previous scan explains nothing after it", async (t) => {
  const s = setup(t);
  await s.alerts.start();
  s.clock.advance(1);
  s.batch([[A, "state"]]); // explained the baseline's interval, not the next one
  s.clock.advance(1);
  s.scan({ [A]: 1 });
  s.clock.advance(s.reconcileMs);
  s.scan({ [A]: 2 });
  s.run(s.waitMs);
  assert.equal(s.older().length, 1);
});

test("journal alerts (#281): a notice of another kind, or of another mailbox, does not explain a state change (#289)", async (t) => {
  for (const notice of [
    [A, "processed"],
    [A, "record:to-owner"],
    [B, "state"],
  ] as const) {
    const s = await started(t);
    s.clock.advance(s.reconcileMs);
    s.batch([notice]);
    s.scan({ [A]: 2 });
    s.run(s.waitMs);
    assert.equal(s.older().length, 1, notice.join(" "));
  }
});

test("journal alerts (#281): the notice kinds that explain each scan change", () => {
  assert.equal(noticeExplains("state", "state"), true);
  assert.equal(noticeExplains("processed", "state"), false);
  assert.equal(noticeExplains("record:to-owner", "state"), false);
  assert.equal(noticeExplains("created", "state"), false);
  for (const any of ["removed", "reset", "unknown", "a-later-kind"]) {
    assert.equal(noticeExplains(any, "state"), true, any);
    assert.equal(noticeExplains(any, "removed"), true, any);
  }
  assert.equal(noticeExplains("state", "removed"), false);
  assert.equal(noticeExplains("deleted:to-owner", "removed"), false);
  for (const any of ["created", "state", "processed", "record:steer"])
    assert.equal(noticeExplains(any, "created"), true, any);
});

test("journal alerts (#281): a mailbox that appears or vanishes with no notice is unannounced; its notice, or a state the scan could not read, is not", async (t) => {
  const cases: {
    name: string;
    next: Record<string, number>;
    notice?: readonly [string, string];
    issues?: MailboxIssue[];
    alerted: boolean;
  }[] = [
    { name: "appeared", next: { [A]: 1, [B]: 1 }, alerted: true },
    {
      name: "appeared, announced",
      next: { [A]: 1, [B]: 1 },
      notice: [B, "created"],
      alerted: false,
    },
    { name: "vanished", next: {}, alerted: true },
    { name: "vanished, announced", next: {}, notice: [A, "removed"], alerted: false },
    {
      name: "vanished, record notice only",
      next: {},
      notice: [A, "deleted:to-owner"],
      alerted: true,
    },
    {
      name: "unreadable",
      next: {},
      issues: [{ mailbox: path(A), message: "state.json is not valid JSON" }],
      alerted: false,
    },
  ];
  for (const c of cases) {
    const s = await started(t);
    s.clock.advance(s.reconcileMs);
    if (c.notice) s.batch([c.notice]);
    s.scan(c.next, c.issues ? { issues: c.issues } : {});
    s.run(s.waitMs);
    assert.equal(s.older().length, c.alerted ? 1 : 0, c.name);
  }
});

// A notice heard after the next scan belongs to that scan's interval. Mutation: the second stage
// reading every notice heard since (a later announced write would hide an older one). Fails below.
test("journal alerts (#281): a notice heard after the next scan does not explain the previous interval's change", async (t) => {
  const s = await started(t);
  s.clock.advance(s.reconcileMs);
  s.scan({ [A]: 2 }); // unannounced
  s.run(s.reconcileMs);
  s.scan({ [A]: 2 }); // the next scan: nothing new
  s.batch([[A, "state"]]);
  s.run(s.waitMs);
  assert.equal(s.older().length, 1);
});

// The #281 cold review: a mailbox dropped from the comparison when one scan could not read it came
// back as `created`. Mutations tried: an unreadable mailbox not carried over (the repro alerts);
// the truncated issue list not treated as possibly missing mailboxes (the second case alerts twice:
// removed, then created); a mailbox first seen unreadable compared on its first read. Each fails
// below.
test("journal alerts (#281): a mailbox the scan could not read keeps its state, so reading it again unchanged is no change", async (t) => {
  const s = await started(t, { attribution: { writerFailedOrDied: () => false } });
  s.run(s.reconcileMs);
  s.scan({}, { issues: [{ mailbox: path(A), message: "EMFILE: too many open files" }] });
  s.run(s.reconcileMs);
  s.scan({ [A]: 1 }); // the same state, read again
  s.run(s.waitMs);
  assert.equal(s.alerts.stats().unannounced, 0, "nothing changed on disk");
  assert.deepEqual(s.notifier.alerts, []);
  // A real change after the outage is still found.
  s.run(s.reconcileMs);
  s.scan({ [A]: 2 });
  s.run(s.waitMs);
  assert.equal(s.older().length, 1);
});

test("journal alerts (#281): with the issue list full, a mailbox the scan did not list keeps its state", async (t) => {
  const s = await started(t);
  const { issueLimit } = s.settings.mailbox;
  const others = Array.from({ length: issueLimit }, (_, i) => ({
    mailbox: path(i.toString(16).padStart(32, "c")),
    message: "EACCES",
  }));
  s.run(s.reconcileMs);
  s.scan({}, { issues: others }); // A not listed and not among the issues: the list may be cut
  s.run(s.reconcileMs);
  s.scan({ [A]: 1 });
  s.run(s.waitMs);
  assert.equal(s.alerts.stats().unannounced, 0);
  // Control: one issue short of the limit, A unlisted is a removal.
  s.run(s.reconcileMs);
  s.scan({}, { issues: others.slice(1) });
  s.run(s.waitMs);
  assert.equal(s.alerts.stats().unannounced, 1, "removed");
});

test("journal alerts (#281): a mailbox first seen unreadable is not compared on its first read", async (t) => {
  const s = await started(t);
  s.run(s.reconcileMs);
  s.scan({ [A]: 1 }, { issues: [{ mailbox: path(B), message: "EMFILE" }] });
  s.run(s.reconcileMs);
  s.scan({ [A]: 1, [B]: 1 });
  s.run(s.waitMs);
  assert.equal(s.alerts.stats().unannounced, 0);
});

test("journal alerts (#281): a scan after a reason, a failed or inactive poll, or this process's own drops does not count (section 7.2)", async (t) => {
  const cases: { name: string; between?: Partial<JournalBatch>; triggers?: ReconcileTrigger[] }[] =
    [
      {
        name: "a gap",
        between: {
          reconcile: [{ kind: "gap", series: "h/s", reason: "crc", segment: 0, offset: 0 }],
        },
      },
      // A series the retention sweep removed (#256) with notices not yet read: lost, so not counted.
      { name: "a vanished series", between: { reconcile: [{ kind: "vanished", series: "h/s" }] } },
      {
        name: "a missing segment",
        between: {
          reconcile: [
            { kind: "gap", series: "h/s", reason: "missing-segment", segment: 1, offset: 0 },
          ],
        },
      },
      { name: "a poll that failed part-way", between: { complete: false } },
      { name: "an inactive poll", between: { active: false } },
      { name: "a recovery scan (own drops)", triggers: ["recovery"] },
      { name: "a reason scan", triggers: ["reason"] },
    ];
  for (const c of cases) {
    const s = await started(t);
    s.clock.advance(s.reconcileMs / 2);
    if (c.between) s.batch([], c.between);
    s.clock.advance(s.reconcileMs / 2);
    s.batch();
    s.scan({ [A]: 2 }, c.triggers ? { triggers: c.triggers } : {});
    s.run(s.waitMs);
    assert.equal(s.older().length, 0, c.name);
    assert.equal(s.alerts.stats().unattributed, 0, `${c.name}: the scan compared nothing`);
    // The next interval counts again: the scan rebaselined.
    s.clock.advance(s.reconcileMs);
    s.scan({ [A]: 3 });
    s.run(s.waitMs);
    assert.equal(s.older().length, 1, `${c.name}: the following interval counts`);
  }
});

// A newer writer's later drop is published at its next refresh and read at the follower's next
// registry read, so its `drops` reason can come well after the grace. Mutation: the change judged
// once, at the grace (the reason that comes later excuses nothing). Fails below.
test("journal alerts (#281): a drops reason heard after the grace, before journal.waitMs, excuses the change", async (t) => {
  for (const reason of ["drops", "vanished"] as const) {
    const s = await started(t);
    s.clock.advance(s.reconcileMs);
    s.scan({ [A]: 2 });
    s.run(s.noticeGraceMs * 2);
    s.batch([], { reconcile: [{ kind: reason, series: "h/s" }] });
    s.run(s.waitMs);
    assert.equal(s.older().length, 0, reason);
    assert.equal(s.alerts.stats().unattributed, 1, reason);
  }
});

// Mutations tried: the attribution asked about the time of the judgement instead of the interval's
// start (a writer that died early in the interval has a stale record by then); its answer ignored;
// asked once per change rather than per interval. Each fails an assertion below.
test("journal alerts (#281): a failing or dead writer excuses a change, asked once per interval about the interval's start", async (t) => {
  for (const explains of [true, false]) {
    const stub = stubAttribution(() => explains);
    const s = await started(t, { attribution: stub.attribution });
    const since = s.clock.now();
    s.run(s.reconcileMs - 1000, () => [[A, "state"]]);
    s.clock.advance(1000);
    s.scan({ [A]: 2 });
    const second = s.clock.now();
    s.run(s.noticeGraceMs);
    assert.deepEqual(stub.asked, [], "an explained change reads no registry");
    s.clock.advance(s.reconcileMs);
    s.scan({ [A]: 3, [B]: 1 });
    s.run(s.waitMs);
    assert.deepEqual(stub.asked, [second], "one read for both misses of the interval");
    assert.ok(second > since);
    assert.equal(s.older().length, explains ? 0 : 1);
    assert.equal(s.alerts.stats().unattributed, explains ? 2 : 0);
  }
});

// The inactive alert waits one journal.reconcileMs, the delay the user can see (section 7.2).
// Mutations tried: an alert at a journal never followed (every fresh data root has no marker until
// its first announced write); no alert when following stops; an alert at once (no debounce); the
// wait not cancelled when the journal is followed again; one alert per inactive batch. Each fails an
// assertion below.
test("journal alerts (#281): a journal unfollowed for journal.reconcileMs is alerted once per stretch; a shorter stretch, or one never followed, is not", async (t) => {
  const s = setup(t);
  await s.alerts.start();
  const inactive = { active: false };
  s.batch([], inactive);
  s.run(s.reconcileMs * 2, () => []);
  assert.equal(s.inactive().length, 0, "not followed since the start: the writer warns instead");
  s.batch();
  s.clock.advance(1000);
  s.batch([], inactive);
  s.clock.advance(s.reconcileMs - 1000);
  s.batch();
  s.clock.advance(s.reconcileMs);
  assert.equal(s.inactive().length, 0, "followed again within the interval: no alert");
  assert.ok(s.logger.at("info").some((l) => /followed again/.test(l.message)));
  s.batch([], inactive);
  s.clock.advance(s.reconcileMs - 1);
  s.batch([], inactive);
  assert.equal(s.inactive().length, 0, "not before journal.reconcileMs");
  s.clock.advance(1);
  s.batch([], inactive);
  s.clock.advance(s.reconcileMs * 2);
  s.batch([], inactive);
  assert.equal(s.inactive().length, 1, "it lasted: alerted once");
  assert.equal(s.inactive()[0]!.level, "warning");
  s.batch();
  s.batch([], inactive);
  s.clock.advance(s.reconcileMs);
  assert.equal(s.inactive().length, 2, "a second stretch is alerted again");
  assert.equal(s.alerts.stats().inactive, 2);
});

// Mutation: the wait not cancelled when the journal is followed again (a second stretch is alerted
// by the first one's timer, before it has lasted journal.reconcileMs). Fails below.
test("journal alerts (#281): each inactive stretch waits its own journal.reconcileMs", async (t) => {
  const s = setup(t);
  await s.alerts.start();
  s.batch();
  s.batch([], { active: false });
  s.clock.advance(s.reconcileMs / 2);
  s.batch();
  s.batch([], { active: false }); // a second stretch, half an interval after the first began
  s.clock.advance(s.reconcileMs / 2);
  assert.equal(s.inactive().length, 0, "the second stretch has lasted half an interval");
  s.clock.advance(s.reconcileMs / 2);
  assert.equal(s.inactive().length, 1);
});

test("journal alerts (#281): nothing is alerted after stop", async (t) => {
  const s = await started(t);
  s.clock.advance(s.reconcileMs);
  s.scan({ [A]: 2 });
  await s.alerts.stop();
  s.run(s.waitMs);
  s.batch([], { active: false });
  assert.deepEqual(s.notifier.alerts, []);
});

// Flapping (section 7.2's bound on mode changes, now on alerts): steady older-build traffic for
// twelve hours raises one alert, and intermittent traffic at most one per quiet window.
test("journal alerts (#281): steady older-build traffic raises one alert; intermittent traffic at most one per quiet window", async (t) => {
  const steady = await started(t);
  let version = 1;
  for (let h = 0; h < 12 * 60; h++) {
    steady.clock.advance(steady.reconcileMs);
    steady.scan({ [A]: ++version });
    steady.run(steady.noticeGraceMs);
  }
  steady.run(steady.waitMs);
  assert.equal(steady.older().length, 1);
  const gaps = await started(t);
  for (let h = 0; h < 12; h++) {
    gaps.clock.advance(gaps.reconcileMs);
    gaps.scan({ [A]: ++version });
    gaps.run(gaps.waitMs);
    gaps.clock.advance(gaps.quietWindowMs / 2);
  }
  // One change every 0.5 quiet window plus a little: each falls inside the previous one's window.
  assert.equal(gaps.older().length, 1);
});
