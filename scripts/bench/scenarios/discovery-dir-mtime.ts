// Which directory mtimes move for each kind of store write (issue #243): decides whether a
// directory-mtime short-circuit can tell "nothing changed" without listing. For each write, the mtime
// (nanosecond) of the mailbox root, the mailbox directory and its record directories is compared before
// and after. Counters `moved.<write>.<dir>` are 1 when that directory's mtime changed, 0 when not.
// Unit of work: one pass through every write kind (the counters are the table, not a cost).
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { loadModules, makeStore, OWN_OWNER, OWN_SCOPE } from "../discovery-lib.ts";

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GAP_MS = 40; // above any timestamp granularity this check meets (ext4 jiffies, APFS ns)

export default {
  name: "discovery-dir-mtime",
  unit: "pass over every write kind",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const m = await loadModules(ctx.tree);
    if ("skipped" in m) return m;
    const store = makeStore(m, ctx.tmpDir, m.clock.createNodeClock(), false);
    const root = join(ctx.tmpDir, "mailboxes");
    const base = (label: string) => ({
      version: 1,
      runId: uuid(1),
      ownerSessionId: OWN_OWNER,
      scopeId: OWN_SCOPE,
      label,
    });
    const stateOf = (label: string) => ({
      ...base(label),
      piSessionId: `pi-${label}`,
      definition: "scout",
      cwd: "/work",
      depth: 1,
      lifecycle: "running",
      updatedAt: 1,
    });
    const box = store.locate(OWN_SCOPE, "w");
    store.writeState(box, stateOf("w"));
    const dirs: Record<string, string> = {
      root,
      mailbox: box,
      "to-child": join(box, "to-child"),
      "to-owner": join(box, "to-owner"),
    };
    // Make the record directories exist, as a running mailbox has them.
    await store.append(box, "steer", {
      ...base("w"),
      id: uuid(10),
      createdAt: 1,
      kind: "steer",
      requestId: uuid(2),
      text: "s0",
    });
    await store.append(box, "result", {
      ...base("w"),
      id: uuid(11),
      createdAt: 1,
      kind: "result",
      requestId: uuid(2),
      piSessionId: "pi-w",
      outcome: "completed",
      text: "r0",
      completedAt: 1,
    });
    const mtimes = () => {
      const out: Record<string, string> = {};
      for (const [name, path] of Object.entries(dirs)) {
        try {
          out[name] = String(statSync(path, { bigint: true }).mtimeNs);
        } catch {
          out[name] = "absent";
        }
      }
      return out;
    };
    const table: Record<string, Record<string, boolean>> = {};
    const step = async (name: string, write: () => unknown) => {
      await pause(GAP_MS);
      const before = mtimes();
      await write();
      await pause(GAP_MS);
      const after = mtimes();
      table[name] = Object.fromEntries(Object.keys(dirs).map((d) => [d, before[d] !== after[d]]));
    };
    const moved: Record<string, number> = {};
    await step("state-rewrite", () => store.writeState(box, { ...stateOf("w"), updatedAt: 2 }));
    await step("append-to-child", () =>
      store.append(box, "steer", {
        ...base("w"),
        id: uuid(12),
        createdAt: 2,
        kind: "steer",
        requestId: uuid(2),
        text: "s1",
      }),
    );
    await step("append-to-owner", () =>
      store.append(box, "result", {
        ...base("w"),
        id: uuid(13),
        createdAt: 2,
        kind: "result",
        requestId: uuid(2),
        piSessionId: "pi-w",
        outcome: "completed",
        text: "r1",
        completedAt: 2,
      }),
    );
    await step("mark-processed", () => store.markProcessed(box, "child", uuid(12)));
    await step("record-delete", () => store.delete(box, "steer", uuid(12)));
    await step("mailbox-create", () => {
      store.writeState(store.locate(OWN_SCOPE, "w2"), stateOf("w2"));
    });
    await step("mailbox-retire", () => store.retire(store.locate(OWN_SCOPE, "w2")));
    for (const [write, row] of Object.entries(table))
      for (const [dir, did] of Object.entries(row)) moved[`moved.${write}.${dir}`] = did ? 1 : 0;
    return { units: 1, counters: moved, extra: { table } };
  },
};
