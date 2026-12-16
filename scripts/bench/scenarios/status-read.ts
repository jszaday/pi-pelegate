// One status read (readMailboxView) of a mailbox with a long list of processed steers. It exists to
// catch a change that re-reads and re-parses the processed-ids file once per record instead of once
// per pass: the read count then grows with the backlog.
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { importFrom } from "../load-tree.ts";

/** Steers already processed by the child, then the reads timed over them. */
export const STEERS = 200;
export const READS = 10;

const SUPPORT = "packages/pelegate/test/support";

export default {
  name: "status-read",
  unit: "status read",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string }) {
    let mods: any[];
    try {
      mods = await Promise.all([
        importFrom(ctx.tree, "packages/pelegate/src/services/status-facts.ts"),
        importFrom(ctx.tree, `${SUPPORT}/store-fixtures.ts`),
        importFrom(ctx.tree, "packages/pelegate/src/store/mailbox.ts"),
        importFrom(ctx.tree, "packages/pelegate/src/kinds/registry.ts"),
        importFrom(ctx.tree, `${SUPPORT}/fake-clock.ts`),
        importFrom(ctx.tree, "packages/pelegate/src/settings/schema.ts"),
      ]);
    } catch (error) {
      if ((error as { code?: string }).code === "ERR_MODULE_NOT_FOUND") {
        return {
          skipped: `status-read needs modules this tree lacks: ${(error as Error).message}`,
        };
      }
      throw error;
    }
    const [facts, fixtures, mailbox, registry, clockModule] = mods;
    if (!facts.readMailboxView) return { skipped: "this tree has no readMailboxView" };
    const proto = mailbox.FileMailboxStore.prototype;
    ctx.counters.wrapMethod(proto, "list", "storeList");
    ctx.counters.wrapMethod(proto, "isProcessed", "isProcessedCalls");
    ctx.counters.wrapMethod(proto, "processedIds", "processedIdsCalls");

    const dir = join(ctx.tmpDir, "status-read");
    const settings = fixtures.settingsWith();
    const store = new mailbox.FileMailboxStore({
      mailboxRoot: join(dir, "mailboxes"),
      peersRoot: join(dir, "peers"),
      locksDir: join(dir, "locks"),
      kinds: registry.KINDS,
      settings: () => settings,
      clock: new clockModule.FakeClock(1700000000000),
    });
    const mailboxId = store.locate("scope-session", "worker");
    const release = store.claim(mailboxId);
    try {
      const request = fixtures.request(1);
      const state = fixtures.agentState({ activeRequestId: request.id });
      store.writeState(mailboxId, state);
      store.append(mailboxId, "request", request);
      store.markProcessed(mailboxId, "child", request.id);
      for (let n = 2; n <= STEERS; n++) {
        const steer = {
          ...request,
          id: fixtures.uuid(n),
          kind: "steer",
          requestId: request.id,
          text: `steer ${n}`,
        };
        store.append(mailboxId, "steer", steer);
        store.markProcessed(mailboxId, "child", steer.id);
      }
      // One steer the child has not processed ends the scan, so every earlier record is checked.
      store.append(mailboxId, "steer", {
        ...request,
        id: fixtures.uuid(STEERS + 1),
        kind: "steer",
        requestId: request.id,
        text: "pending steer",
      });
      ctx.counters.reset();
      let view: any;
      for (let i = 0; i < READS; i++)
        view = facts.readMailboxView(store, settings, mailboxId, state);
      const counters = ctx.counters.snapshot();
      if (view.facts.unacknowledged?.id !== fixtures.uuid(STEERS + 1)) {
        throw new Error(
          "status-read: the pending steer was not reported unacknowledged; the scenario no longer exercises every record",
        );
      }
      return { units: READS, counters };
    } finally {
      release();
    }
  },
};
