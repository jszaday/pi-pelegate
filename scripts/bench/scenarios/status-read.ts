// One status read (readMailboxView) of a mailbox with a long list of processed steers. It exists to
// catch a change that re-reads and re-parses the processed-ids file once per record instead of once
// per pass: the read count then grows with the backlog.
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import { importFrom } from "../load-tree.ts";

/** Steers already processed by the child, then the reads timed over them (tiny under ctx.smoke). */
export const STEERS = 200;
export const READS = 10;

const SUPPORT = "packages/pelegate/test/support";

export default {
  name: "status-read",
  unit: "status read",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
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
    const steers = ctx.smoke ? 5 : STEERS;
    const reads = ctx.smoke ? 1 : READS;
    const mailboxId = store.locate("scope-session", "worker");
    const release = store.claim(mailboxId);
    try {
      const request = fixtures.request(1);
      const state = fixtures.agentState({ activeRequestId: request.id });
      store.writeState(mailboxId, state);
      // append and markProcessed return promises (since the async sequence lock); an unawaited
      // write lands after the reads below, so the view would see a near-empty mailbox.
      await store.append(mailboxId, "request", request);
      await store.markProcessed(mailboxId, "child", request.id);
      for (let n = 2; n <= steers; n++) {
        const steer = {
          ...request,
          id: fixtures.uuid(n),
          kind: "steer",
          requestId: request.id,
          text: `steer ${n}`,
        };
        await store.append(mailboxId, "steer", steer);
        await store.markProcessed(mailboxId, "child", steer.id);
      }
      // One steer the child has not processed ends the scan, so every earlier record is checked.
      await store.append(mailboxId, "steer", {
        ...request,
        id: fixtures.uuid(steers + 1),
        kind: "steer",
        requestId: request.id,
        text: "pending steer",
      });
      ctx.counters.reset();
      let view: any;
      for (let i = 0; i < reads; i++)
        view = facts.readMailboxView(store, settings, mailboxId, state);
      const counters = ctx.counters.snapshot();
      if (view.facts.unacknowledged?.id !== fixtures.uuid(steers + 1)) {
        throw new Error(
          "status-read: the pending steer was not reported unacknowledged; the scenario no longer exercises every record",
        );
      }
      return { units: reads, counters };
    } finally {
      release();
    }
  },
};
