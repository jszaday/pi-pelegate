// Agents spawning in other scopes while several owner sessions idle on the same store of 500
// mailboxes in 8 scopes. Unit of work: one spawn (a new mailbox in a scope nobody here owns) and the
// poll tick each session then takes. Catches a store whose cost per spawn grows with the number of
// sessions or the size of the store: the scope index is read by each session that meets the new
// directory and written, with fsyncs, by the one that learns it first (`fsyncSync`, `readFileSync`,
// `renameSync`), where a store without it makes each session read the new state.json.
import { buildLargeStore, countDirents, OWN_SCOPE, SMOKE_MAILBOXES } from "../scoped-store.ts";
import type { Counters } from "../counters.ts";

const SESSIONS = 4; // owner sessions on the store, each with its own scope
const SPAWNS = 20;
const SPAWN_SCOPE = "bench-scope-5"; // not owned by any session below

export default {
  name: "scoped-churn-large",
  unit: "spawn seen by 4 sessions",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const { tree, counters, tmpDir } = ctx;
    const spawns = ctx.smoke ? 2 : SPAWNS;
    let big: Awaited<ReturnType<typeof buildLargeStore>>;
    try {
      big = await buildLargeStore(tree, tmpDir, ctx.smoke ? SMOKE_MAILBOXES : undefined);
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    countDirents(counters);
    const scopes = [OWN_SCOPE, "bench-scope-1", "bench-scope-2", "bench-scope-3"].slice(
      0,
      SESSIONS,
    );
    const sessions = scopes.map((scopeId) => {
      const session = big.makeSession();
      session.store.scan(scopeId);
      const stop = session.store.watchAll(() => {}, { scopeId, content: true });
      session.tick(); // the first tick may attach watches
      return { ...session, stop };
    });
    // Only the sessions' ticks count: creating the mailbox is the same work on every tree.
    const total: Record<string, number> = {};
    for (let i = 0; i < spawns; i++) {
      big.addMailbox(SPAWN_SCOPE);
      const before = counters.snapshot();
      for (const s of sessions) s.tick();
      const after = counters.snapshot();
      for (const [name, value] of Object.entries(after))
        total[name] = (total[name] ?? 0) + value - (before[name] ?? 0);
    }
    for (const s of sessions) s.stop();
    const measured = Object.fromEntries(Object.entries(total).filter(([, v]) => v !== 0));
    return { units: spawns, counters: measured };
  },
};
