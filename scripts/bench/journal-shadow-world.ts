// One poll tick of the owner's journal shadow, for the journal-shadow-tick-* scenarios (#276): a ready
// journal of SERIES series written with the tree's own SeriesWriter, and the tree's own shadow over it
// (on a tree with the follower, the shadow's private follower reads; on the parent, the shadow reads
// itself). Not a scenario itself. The clock is fake and never advances, so no series retires and no
// timer fires: every tick is one shadow.poll() the scenario calls, timed alone.
//   idle  nothing new: the marker, the listings and two stats per series (the idle-pass bound)
//   busy  before each tick (untimed) BUSY_SERIES series append one notice each; the tick tells the
//         shadow the walk saw those mailboxes, then polls, so it reads, coalesces and compares them
import { join } from "node:path";
import type { Counters } from "./counters.ts";
import { importFrom } from "./load-tree.ts";
import { Meter } from "./status-world.ts";

const SERIES = 32;
const BUSY_SERIES = 8;
const TICKS = { idle: 2000, busy: 300 };
const SMOKE_TICKS = 5;
/** The change class of the fixture's default notice, a `result` record. */
const RESULT = ["record:result"];
const SUPPORT = "packages/pelegate/test/support";

export async function runShadowTicks(
  ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean },
  mode: "idle" | "busy",
) {
  let mods: any[];
  try {
    mods = await Promise.all([
      importFrom(ctx.tree, "packages/pelegate/src/store/journal-shadow.ts"),
      importFrom(ctx.tree, `${SUPPORT}/journal-shadow-fixtures.ts`),
      importFrom(ctx.tree, `${SUPPORT}/fake-clock.ts`),
      importFrom(ctx.tree, `${SUPPORT}/store-fixtures.ts`),
    ]);
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND")
      return {
        skipped: `journal shadow scenarios need modules this tree lacks: ${(error as Error).message}`,
      };
    throw error;
  }
  const [shadowMod, fx, fakeClock, storeFx] = mods;
  const dir = join(ctx.tmpDir, "journal");
  fx.writeMarker(dir);
  const writers = Array.from({ length: SERIES }, (_, n) => {
    const w = fx.openSeries(dir, `s${n}`);
    w.append(fx.notice(fx.mailboxName(n + 1))); // history: read past at the baseline
    return w;
  });
  const clock = new fakeClock.FakeClock(1700000000000);
  const settings = storeFx.settingsWith({ journal: { mode: "shadow" } });
  const shadow = shadowMod.createJournalShadow({
    journalDir: dir,
    locksDir: join(ctx.tmpDir, "locks"),
    hostId: "bench-host",
    settings: () => settings,
    clock,
  });
  // A tree whose shadow matches by change class (#289) takes what changed in each mailbox; an older
  // one takes bare mailbox names. Either way the change is the class the fixture's notice explains.
  const classified = typeof shadowMod.explains === "function";
  const ticks = ctx.smoke ? SMOKE_TICKS : TICKS[mode];
  let next = SERIES + 1;
  try {
    shadow.poll(); // the baseline, unmeasured
    const meter = new Meter(ctx.counters);
    for (let i = 0; i < ticks; i++) {
      const changed: unknown[] = [];
      if (mode === "busy") {
        for (let s = 0; s < BUSY_SERIES; s++) {
          const mailbox = fx.mailboxName(next++);
          writers[(i * BUSY_SERIES + s) % SERIES]!.append(fx.notice(mailbox));
          changed.push(classified ? { mailbox, changes: RESULT } : mailbox);
        }
      }
      await meter.step(async () => {
        if (changed.length > 0) shadow.observe(changed);
        shadow.poll();
      });
    }
    const stats = shadow.stats();
    const expected = mode === "busy" ? ticks * BUSY_SERIES : 0;
    if (stats.matched !== expected || stats.gaps !== 0)
      throw new Error(
        `journal-shadow-tick-${mode}: matched ${stats.matched} of ${expected} notices with ${stats.gaps} gaps; the scenario no longer measures a clean tick`,
      );
    return { units: ticks, counters: meter.counters, wallMs: meter.wallMs };
  } finally {
    shadow.close();
    for (const w of writers) w.close();
  }
}
