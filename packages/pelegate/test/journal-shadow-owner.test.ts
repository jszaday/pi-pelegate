// The real journal shadow under the real owner watcher: a store that does not announce its writes (no
// notice sink, standing in for a 0.4.0 build) writes while the journal is in shadow mode.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import type { ObservedChange } from "../src/ports/journal-shadow.ts";
import type { ContentChange } from "../src/ports/store.ts";
import { OwnerWatcher } from "../src/services/owner-watcher.ts";
import { createJournalShadow } from "../src/store/journal-shadow.ts";
import { addAgent, pollWatchers, writeResult } from "./support/messaging-world.ts";
import { serviceWorld, type ServiceWorld } from "./support/service-harness.ts";
import { settle } from "./support/status-world.ts";
import { settingsWith } from "./support/store-fixtures.ts";
import {
  notice,
  openSeries,
  writeMarker,
  writeRegistry,
} from "./support/journal-shadow-fixtures.ts";

type Hooks = { after(fn: () => unknown): void };

/** The notice a store that announces would have written for one class of change (#289). */
function noticeFor(mailbox: string, change: ContentChange): Record<string, unknown> {
  if (change === "other") return notice(mailbox);
  if (change === "state" || change === "processed")
    return notice(mailbox, { kind: change, recordKind: undefined });
  const at = change.indexOf(":");
  const kind = change.slice(0, at) as "record" | "deleted";
  return notice(mailbox, { kind, recordKind: change.slice(at + 1) });
}

async function run(
  t: Hooks,
  options: {
    withShadow: boolean;
    prepare?: (w: ServiceWorld, dir: string) => void;
    announce?: boolean;
  },
) {
  const w = serviceWorld({ settings: settingsWith({ journal: { mode: "shadow" } }) });
  t.after(w.cleanup);
  const dir = join(w.dir, "journal");
  writeMarker(dir);
  const other = openSeries(dir, "other");
  options.prepare?.(w, dir);
  const shadow = createJournalShadow({
    journalDir: dir,
    hostId: "owner-host",
    settings: () => w.settings,
    clock: w.clock,
    logger: w.logger,
  });
  const watcher = new OwnerWatcher({
    ...w.deps,
    store: w.store,
    notifier: w.notifier,
    ...(options.withShadow
      ? {
          // A store that announces writes has put each notice in the journal by the time its change
          // reaches the walk; with `announce` the stand-in writer does that for every change.
          shadow: options.announce
            ? {
                observe: (changed: readonly (string | ObservedChange)[]) => {
                  for (const c of changed) {
                    if (typeof c === "string") other.append(notice(c));
                    else for (const change of c.changes) other.append(noticeFor(c.mailbox, change));
                  }
                  shadow.poll();
                  shadow.observe(changed);
                },
                poll: () => shadow.poll(),
                stats: () => shadow.stats(),
                close: () => shadow.close(),
              }
            : shadow,
        }
      : {}),
  });
  const agent = await addAgent(w, "worker");
  await watcher.start();
  await settle();
  await writeResult(w, agent, { text: "written by a store that announces nothing" });
  pollWatchers(w);
  await settle();
  w.clock.advance(w.settings.journal.noticeGraceMs * 3);
  await settle();
  const delivered = w.notifier.delivered.map((n) => ({ kind: n.kind, content: n.content }));
  await watcher.stop();
  return { stats: shadow.stats(), delivered };
}

test("a writer with no notice sink makes the unannounced counter rise", async (t) => {
  const r = await run(t, { withShadow: true });
  assert.ok(r.stats.unannounced >= 1, JSON.stringify(r.stats));
  assert.equal(r.stats.unattributed, 0);
});

test("the same write with its notice present is matched, not unannounced (negative control)", async (t) => {
  const r = await run(t, { withShadow: true, announce: true });
  assert.ok(r.stats.matched >= 1, JSON.stringify(r.stats));
  assert.equal(r.stats.unannounced, 0, JSON.stringify(r.stats));
});

test("drops reported in a live registry make the same unannounced write unattributed", async (t) => {
  const r = await run(t, {
    withShadow: true,
    prepare: (w, dir) =>
      writeRegistry(dir, "other", {
        refreshedAt: w.clock.now() + 10 * w.settings.journal.noticeGraceMs,
        dropped: 1,
      }),
  });
  assert.ok(r.stats.unattributed >= 1, JSON.stringify(r.stats));
  assert.equal(r.stats.unannounced, 0, JSON.stringify(r.stats));
});

test("the watcher's deliveries are identical with and without the shadow", async (t) => {
  const without = await run(t, { withShadow: false });
  const withShadow = await run(t, { withShadow: true });
  assert.ok(without.delivered.length > 0);
  assert.deepEqual(withShadow.delivered, without.delivered);
});
