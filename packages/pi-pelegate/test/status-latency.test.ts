// End-to-end latency of the owner status widget on the fake clock: the real StatusTracker over the
// fake hc and the real mailbox store announcing through a real process journal, feeding the real
// owner widget. Each test drives one event and counts the fake milliseconds until the rendered lines
// reflect it. The follower's early polls are held, as the owner watcher holds them while it has an
// unsettled child (#310), so a mailbox change is read at the follower's next early poll where an
// append wakes it early (Linux), and at its timer poll elsewhere.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Component } from "@earendil-works/pi-tui";
import { agentLabels } from "@jszaday/pelegate/services/shared/hc-labels";
import { StatusTrackerService } from "@jszaday/pelegate/services/status-tracker";
import {
  createProcessJournal,
  type ProcessJournal,
} from "@jszaday/pelegate/store/journal-notifier";
import type { Clock, TimerHandle } from "@jszaday/pelegate/ports/runtime";
import type { UiTheme } from "../src/ui/herdsman-presentation.ts";
import { createOwnerStatusWidget, type WidgetHost } from "../src/ui/status-widget.ts";
import { serviceWorld, type ServiceWorld } from "@jszaday/pelegate/testing/service-harness";
import {
  FakeSessions,
  launchAgent,
  type Launched,
  settle,
} from "@jszaday/pelegate/testing/status-world";
import { appendWakesEarly } from "@jszaday/pelegate/testing/journal-series-fixtures";
import { agentState, settingsWith } from "@jszaday/pelegate/testing/store-fixtures";

const plainTheme: UiTheme = { fg: (_color, text) => text, bold: (text) => text };
type Factory = (tui: { requestRender(): void }, theme: UiTheme) => Component;

/** A pi host that renders on every requestRender, as pi's TUI does on its next frame. */
class RenderingHost implements WidgetHost {
  component: Component | undefined;
  lines: string[] = [];
  renders = 0;
  readonly width = 120;
  setWidget(_key: string, content: Factory | undefined): void {
    this.component = content?.({ requestRender: () => this.#render() }, plainTheme);
    this.#render();
  }
  #render(): void {
    this.renders++;
    this.lines = [...(this.component?.render(this.width) ?? [])];
  }
}

/** Fake ms per step while waiting for a render; small enough to resolve the latencies measured. */
const STEP_MS = 10;
/** Real ms granted to the journal's fs.watch per step, so its events land before the fake clock moves on. */
const FS_GRACE_MS = 5;
/** Give up after this much fake time: the widget never showed the change. */
const GIVE_UP_MS = 40_000;

const realPause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * `clock`, counting the timers its user holds: scheduled, not yet fired, not cancelled (#348). The
 * process journal runs on the test's fake clock, and its follower schedules a wake timer when an
 * fs.watch event arrives, in real time; on macOS FSEvents can report the setup's write after the
 * grace, so the journal's timers are left out of the widget's and tracker's idle count.
 */
function countingTimers(clock: Clock): { clock: Clock; held: () => number } {
  const held = new Set<TimerHandle>();
  const track = (schedule: (fn: () => void) => TimerHandle, fn: () => void, once: boolean) => {
    const handle: TimerHandle = {
      cancel: () => {
        held.delete(handle);
        inner.cancel();
      },
    };
    const inner = schedule(() => {
      if (once) held.delete(handle);
      fn();
    });
    held.add(handle);
    return handle;
  };
  return {
    clock: {
      now: () => clock.now(),
      setTimeout: (fn, ms) => track((f) => clock.setTimeout(f, ms), fn, true),
      setInterval: (fn, ms) => track((f) => clock.setInterval(f, ms), fn, false),
      sleep: (ms, signal) => clock.sleep(ms, signal),
    },
    held: () => held.size,
  };
}

async function world(t: test.TestContext, patch: Parameters<typeof settingsWith>[0] = {}) {
  let journal: ProcessJournal | undefined;
  const w = serviceWorld({
    settings: settingsWith(patch),
    notices: { announce: (change) => journal?.notices.announce(change) },
  });
  t.after(w.cleanup);
  const journalClock = countingTimers(w.clock);
  journal = createProcessJournal({
    dataRoot: w.dir,
    settings: () => w.settings,
    clock: journalClock.clock,
    host: () => ({ ok: true, hostId: "host-a", hostname: "alpha" }),
    runId: () => randomUUID(),
    pid: process.pid,
    version: "test",
  });
  t.after(() => journal?.close());
  // A write in another scope opens this process's series first, as the owner's first write of a
  // session does, so the follower has a journal to watch.
  const primer = w.store.locate("another-scope", "primer");
  w.store.claim(primer)();
  w.store.writeState(primer, agentState({ scopeId: "another-scope", label: "primer" }));
  await settle();
  const { follower } = journal;
  follower.poll(); // the baseline, as the owner watcher's start polls first
  // The owner watcher's poll, and its hold on the early polls while it has an unsettled child.
  const poll = w.clock.setInterval(() => follower.poll(), w.settings.mailbox.watchFallbackPollMs);
  t.after(() => poll.cancel());
  t.after(follower.wakeOnChange());
  // The primer's own early poll, if its watch event came late, runs before anything is measured.
  await realPause(FS_GRACE_MS);
  await w.clock.advanceAsync(w.settings.journal.wakeMinIntervalMs);
  const tracker = new StatusTrackerService({
    ...w.deps,
    journal: { follower, reconcile: w.journal.reconcile },
    hc: w.hc,
    store: w.store,
    sessions: new FakeSessions(),
    notifier: w.notifier,
  });
  t.after(() => tracker.stop());
  await tracker.start();
  await settle();
  const host = new RenderingHost();
  const widget = createOwnerStatusWidget({
    host,
    view: tracker,
    clock: w.clock,
    settings: () => w.settings.ui,
  });
  t.after(() => widget.dispose());
  widget.start();
  return { w, tracker, host, widget, journalTimers: journalClock.held };
}

/** Fake ms from now until the rendered lines satisfy `shown`. */
async function latency(w: ServiceWorld, host: RenderingHost, shown: (lines: string[]) => boolean) {
  const start = w.clock.now();
  await realPause(FS_GRACE_MS);
  await settle();
  while (!shown(host.lines)) {
    assert.ok(
      w.clock.now() - start < GIVE_UP_MS,
      `the widget never showed the change; last lines:\n${host.lines.join("\n")}`,
    );
    await w.clock.advanceAsync(STEP_MS);
    await realPause(FS_GRACE_MS);
    await settle();
  }
  return w.clock.now() - start;
}

const row = (lines: string[], label: string) => lines.slice(1).find((l) => l.includes(label));

/** The child settles its assignment: the result record and the settled state. */
async function childSettles(w: ServiceWorld, a: Launched): Promise<string> {
  const id = w.ids.uuid();
  await w.store.append(a.mailbox, "result", {
    version: 1,
    id,
    runId: a.runId,
    ownerSessionId: w.identity.sessionId,
    scopeId: w.identity.scopeId,
    label: a.label,
    requestId: a.requestId!,
    createdAt: w.clock.now(),
    kind: "result",
    piSessionId: a.state.piSessionId,
    outcome: "completed",
    text: "done",
    completedAt: w.clock.now(),
  });
  const { activeRequestId: _active, ...rest } = a.state;
  w.store.writeState(a.mailbox, {
    ...rest,
    lifecycle: "settled",
    completedRequestId: a.requestId!,
    updatedAt: w.clock.now(),
  });
  return id;
}

const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u;
const SECOND_MS = 1000;

/** Distinct spinner frames the rendered row showed over `spanMs` of fake time. */
async function spinnerFrames(w: ServiceWorld, host: RenderingHost, spanMs: number) {
  const seen: string[] = [];
  for (let at = 0; at < spanMs; at += STEP_MS) {
    const glyph = SPINNER.exec(row(host.lines, "worker") ?? "")?.[0];
    if (glyph !== undefined && glyph !== seen.at(-1)) seen.push(glyph);
    await w.clock.advanceAsync(STEP_MS);
  }
  return seen.length;
}

/** Delegation's launch order: the agent state first, then its terminal. */
async function launchLikeDelegation(w: ServiceWorld): Promise<Launched> {
  const a = await launchAgent(w, { withTerminal: false });
  const term = await w.hc.run({
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: agentLabels({
      runId: a.runId,
      ownerSessionId: w.identity.sessionId,
      scopeId: w.identity.scopeId,
      label: a.label,
    }),
    outlive_parent: true,
    no_notify: true,
  });
  return { ...a, term };
}

test("latency: each event renders within its window, spinners animate, idle leaves no timer", async (t) => {
  const { w, host, journalTimers } = await world(t);
  const ui = w.settings.ui;
  // An hc event is applied at once. A mailbox change is read at the follower's next early poll, at
  // most journal.wakeMinIntervalMs after the last, where an append wakes the follower early; else
  // at the next timer poll (macOS, TODO(#329)). Then comes the reload window, and the journal's
  // fs.watch gets one step of real time to report it.
  const hcBound = ui.redrawCoalesceMs;
  const mailboxBound =
    (appendWakesEarly
      ? w.settings.journal.wakeMinIntervalMs
      : w.settings.mailbox.watchFallbackPollMs) +
    ui.statusReloadCoalesceMs +
    ui.redrawCoalesceMs +
    STEP_MS;
  /** Pending timers other than the journal's. */
  const ownTimers = () => w.clock.pending - journalTimers();
  const idleTimers = ownTimers();
  const took: Record<string, number> = {};

  const a = await launchLikeDelegation(w);
  took.launched = await latency(w, host, (l) => row(l, "worker") !== undefined);

  await w.clock.advanceAsync(STEP_MS);
  w.hc.setStatus(a.term!.address, { state: "working" });
  took.working = await latency(w, host, (l) => SPINNER.test(row(l, "worker") ?? ""));
  const frames = await spinnerFrames(w, host, SECOND_MS);

  w.hc.setStatus(a.term!.address, { state: "blocked", kind: "permission" });
  took.blocked = await latency(w, host, (l) => /blocked/u.test(row(l, "worker") ?? ""));

  await w.clock.advanceAsync(STEP_MS);
  const resultId = await childSettles(w, a);
  took.settled = await latency(w, host, (l) => /◌/u.test(row(l, "worker") ?? ""));

  await w.clock.advanceAsync(STEP_MS);
  await w.store.markProcessed(a.mailbox, "owner", resultId);
  took.hidden = await latency(w, host, (l) => row(l, "worker") === undefined);
  // The blocked spell scheduled one attention scan; it is the tracker's, not the footer's.
  await w.clock.advanceAsync(w.settings.health.blockedAttentionMs);

  t.diagnostic(JSON.stringify({ latencyMs: took, framesPerSecond: frames }));
  assert.ok(took.launched! <= mailboxBound, `launch rendered after ${took.launched} ms`);
  assert.ok(took.working! <= hcBound, `working rendered after ${took.working} ms`);
  assert.ok(took.blocked! <= hcBound, `blocked rendered after ${took.blocked} ms`);
  assert.ok(took.settled! <= mailboxBound, `settle rendered after ${took.settled} ms`);
  assert.ok(took.hidden! <= mailboxBound, `hiding rendered after ${took.hidden} ms`);
  assert.ok(
    frames >= Math.floor(SECOND_MS / ui.spinnerFrameMs) - 1,
    `${frames} spinner frames in a second at ${ui.spinnerFrameMs} ms per frame`,
  );
  assert.equal(ownTimers(), idleTimers, "no widget or tracker timer left with no agent shown");
});
