// One retention pass over a large shared store: 500 mailboxes in 8 scopes (none due for removal) and
// 4,000 evidence snapshots, all referenced so nothing is deleted and each pass does the same work. The
// pass is the mailbox collect, the temp-file sweep and the evidence collect and trim, as
// `Recovery.collectGarbage` runs them. The first pass is cold (a size index, where a tree has one,
// is built); the second is the steady state and is what the counters report, with the cold pass and the
// longest event-loop block of each phase in `info`. The scenario calls only APIs both trees have, and
// runs the temp-file sweep through `sweepTemporaryFiles` where the tree has it (older trees sweep
// inside `collectBatches`).
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { importFrom } from "../load-tree.ts";

export const MAILBOXES = 500;
export const SCOPES = 8;
export const SNAPSHOTS = 4000;
const SUPPORT = "packages/pelegate/test/support";
const NOW = 1700000000000;
const DAY = 86_400_000;

type Fn = (...args: any[]) => any;

export default {
  name: "large-store",
  unit: "retention pass",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    let mods: any[];
    try {
      mods = await Promise.all([
        importFrom(ctx.tree, `${SUPPORT}/store-fixtures.ts`),
        importFrom(ctx.tree, "packages/pelegate/src/store/mailbox.ts"),
        importFrom(ctx.tree, "packages/pelegate/src/store/evidence.ts"),
        importFrom(ctx.tree, "packages/pelegate/src/kinds/registry.ts"),
        importFrom(ctx.tree, `${SUPPORT}/fake-clock.ts`),
        importFrom(ctx.tree, `${SUPPORT}/fake-ids.ts`),
      ]);
    } catch (error) {
      if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
        return {
          skipped: `large-store needs modules this tree lacks: ${(error as Error).message}`,
        };
      }
      throw error;
    }
    const [fixtures, mailbox, evidenceModule, registry, clockModule, idsModule] = mods;
    const mailboxes = ctx.smoke ? 16 : MAILBOXES;
    const scopes = ctx.smoke ? 4 : SCOPES;
    const snapshots = ctx.smoke ? 40 : SNAPSHOTS;
    const dir = join(ctx.tmpDir, "large-store");
    const settings = fixtures.settingsWith();
    const clock = new clockModule.FakeClock(NOW);
    const store = new mailbox.FileMailboxStore({
      mailboxRoot: join(dir, "mailboxes"),
      peersRoot: join(dir, "peers"),
      locksDir: join(dir, "locks"),
      kinds: registry.KINDS,
      settings: () => settings,
      clock,
    });
    const evidenceRoot = join(dir, "evidence");
    const evidence = new evidenceModule.FileEvidenceStore({
      root: evidenceRoot,
      settings: () => settings,
      clock,
      ids: new idsModule.FakeIds(),
    });

    // Mailboxes: running (so none is collected), one stale temp file in every tenth.
    const old = new Date(((NOW - 30 * DAY) / 1000) * 1000);
    for (let n = 0; n < mailboxes; n++) {
      const scopeId = `scope-${n % scopes}`;
      const id = store.locate(scopeId, `agent-${n}`);
      store.claim(id)();
      store.writeState(id, fixtures.agentState({ scopeId, label: `agent-${n}`, updatedAt: NOW }));
      if (n % 10 === 0) {
        const tmp = join(id, `.state.json.${randomUUID()}.tmp`);
        writeFileSync(tmp, "partial");
        utimesSync(tmp, old, old);
      }
    }
    // Snapshots written directly in the on-disk layout (content, then meta), without the fsyncs of putText.
    const referenced = new Set<string>();
    mkdirSync(evidenceRoot, { recursive: true });
    for (let n = 0; n < snapshots; n++) {
      const id = randomUUID();
      const snapshot = join(evidenceRoot, id);
      mkdirSync(snapshot, { mode: 0o700 });
      const text = `snapshot ${n}\n`.repeat(1 + (n % 7));
      writeFileSync(join(snapshot, "content"), text);
      writeFileSync(
        join(snapshot, "meta.json"),
        JSON.stringify({
          id,
          name: `f${n}.txt`,
          sha256: "0".repeat(64),
          bytes: Buffer.byteLength(text),
          createdAt: NOW - DAY,
        }),
      );
      referenced.add(id);
    }

    const cutoff = NOW - settings.mailbox.retentionMs;
    const cap = settings.evidence.totalMaxBytes;
    const plan = {
      protected: new Set<string>(),
      settledAt: new Map<string, number>(),
      keepNewerThan: cutoff,
    };

    const syncOf = (counts: Record<string, number>): number =>
      Object.entries(counts)
        .filter(([name]) => name.endsWith("Sync"))
        .reduce((sum, [, n]) => sum + n, 0);
    const asyncOf = (counts: Record<string, number>): number =>
      Object.entries(counts)
        .filter(([name]) => name.startsWith("promises."))
        .reduce((sum, [, n]) => sum + n, 0);

    /** Runs one phase and returns its fs-call counts and the longest event-loop block it caused. */
    const phase = async (fn: () => unknown | Promise<unknown>) => {
      ctx.counters.reset();
      // A 1 ms ticker: the longest gap between its ticks is the longest the main thread was held.
      let last = performance.now();
      let longest = 0;
      const ticker = setInterval(() => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
      }, 1);
      const started = performance.now();
      await fn();
      const wallMs = performance.now() - started;
      // Let a pending tick land, so a block that ended just now is observed.
      await new Promise((resolve) => setTimeout(resolve, 5));
      clearInterval(ticker);
      const counts = ctx.counters.snapshot();
      return { counts, wallMs, longestBlockMs: longest };
    };

    const pass = async () => {
      const phases: Record<string, Awaited<ReturnType<typeof phase>>> = {};
      phases.mailboxCollect = await phase(() => {
        const sweep = store.collectBatches(cutoff, settings.mailbox.gcBatchSize);
        for (let step = sweep.next(); !step.done; step = sweep.next());
      });
      if (typeof (store as Record<string, Fn>).sweepTemporaryFiles === "function")
        phases.tempSweep = await phase(() => store.sweepTemporaryFiles(cutoff));
      phases.evidenceCollect = await phase(() => evidence.collect(cutoff, referenced));
      phases.evidenceTrim = await phase(() => evidence.trim(cap, plan));
      const counts: Record<string, number> = {};
      for (const p of Object.values(phases))
        for (const [name, n] of Object.entries(p.counts)) counts[name] = (counts[name] ?? 0) + n;
      return { phases, counts };
    };

    const cold = await pass();
    const warm = await pass();
    const counters = {
      ...warm.counts,
      syncCalls: syncOf(warm.counts),
      asyncCalls: asyncOf(warm.counts),
    };
    const summary = (p: Awaited<ReturnType<typeof pass>>) =>
      Object.fromEntries(
        Object.entries(p.phases).map(([name, v]) => [
          name,
          {
            syncCalls: syncOf(v.counts),
            asyncCalls: asyncOf(v.counts),
            wallMs: Math.round(v.wallMs),
            longestBlockMs: Math.round(v.longestBlockMs * 10) / 10,
          },
        ]),
      );
    return { units: 1, counters, info: { cold: summary(cold), warm: summary(warm) } };
  },
};
