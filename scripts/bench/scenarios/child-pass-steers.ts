// One running child with hundreds of retained owner-to-child steers: the cost of one delivery pass.
// Unit of work: one pass in which the owner has sent one new steer (appended, then `poll()`). A tree
// whose pass lists every owner-to-child record reads every retained steer on each pass, one that skips
// records already marked processed (#175) reads only the new one, so the cost grows with the child's
// age only in the first case.
import type { Counters } from "../counters.ts";
import { importFrom } from "../load-tree.ts";
import { countReadKinds } from "../read-kinds.ts";
import { Meter } from "../status-world.ts";

export const STEERS = 500;
const PASSES = 20;
const SUPPORT = "packages/pelegate/test/support";
const RUN = "11111111-1111-4111-8111-111111111111";
const LABEL = "worker";

export default {
  name: "child-pass-steers",
  unit: "delivery pass of one child with retained steers",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    let modules: any[];
    try {
      modules = await Promise.all([
        importFrom(ctx.tree, `${SUPPORT}/service-harness.ts`),
        importFrom(ctx.tree, "packages/pelegate/src/services/child-runtime.ts"),
        importFrom(ctx.tree, "packages/pelegate/src/services/shared/hc-labels.ts"),
        importFrom(ctx.tree, "packages/pelegate/src/settings/resolve.ts"),
      ]);
    } catch (error) {
      return { skipped: `modules not loadable from this tree: ${String(error).split("\n")[0]}` };
    }
    const [harness, runtime, labels, resolve] = modules;
    const steers = ctx.smoke ? 6 : STEERS;
    const passes = ctx.smoke ? 2 : PASSES;
    const w = harness.serviceWorld();
    let child:
      | { stop(): Promise<void>; poll(): Promise<void>; start(): Promise<unknown> }
      | undefined;
    try {
      const mailbox = w.store.locate(harness.SCOPE_ID, LABEL);
      const term = await w.hc.run({
        argv: ["pi"],
        cwd: "/work",
        env: {},
        labels: labels.agentLabels({
          runId: RUN,
          ownerSessionId: harness.OWNER_SESSION_ID,
          scopeId: harness.SCOPE_ID,
          label: LABEL,
        }),
        outlive_parent: true,
        no_notify: true,
      });
      const release = w.store.claim(mailbox);
      w.store.writeBootstrap(mailbox, {
        version: 1,
        pelegateVersion: harness.TEST_VERSION,
        runId: RUN,
        ownerSessionId: harness.OWNER_SESSION_ID,
        scopeId: harness.SCOPE_ID,
        label: LABEL,
        depth: 1,
        definition: "scout",
        allowedDefinitions: ["scout"],
        settings: resolve.serializeSettings(w.settings),
      });
      w.store.writeState(mailbox, {
        version: 1,
        runId: RUN,
        ownerSessionId: harness.OWNER_SESSION_ID,
        scopeId: harness.SCOPE_ID,
        label: LABEL,
        coreId: "core-1",
        piSessionId: "owner-guess",
        definition: "scout",
        cwd: "/work",
        depth: 1,
        lifecycle: "starting",
        updatedAt: w.clock.now(),
      });
      release();
      let n = 0;
      const record = (kind: string, extra: Record<string, unknown>) => ({
        version: 1,
        id: w.ids.uuid(),
        runId: RUN,
        ownerSessionId: harness.OWNER_SESSION_ID,
        scopeId: harness.SCOPE_ID,
        label: LABEL,
        createdAt: w.clock.now() + n++,
        kind,
        ...extra,
      });
      const request = record("request", { text: "do the thing" });
      await w.store.append(mailbox, "request", request);
      child = new runtime.ChildRuntime({
        ...w.deps,
        identity: harness.childIdentity(
          { terminalId: term.address },
          { mailbox, runId: RUN, label: LABEL },
        ),
        store: w.store,
        evidence: w.evidence,
        hc: w.hc,
        session: w.childSession(),
      });
      const started = (await child!.start()) as { status: string };
      if (started.status !== "ready")
        throw new Error(`child-pass-steers: start failed: ${JSON.stringify(started)}`);
      // Steers the child already handled, delivered through its own passes so the marks are its own.
      for (let i = 0; i < steers; i++) {
        await w.store.append(
          mailbox,
          "steer",
          record("steer", { requestId: request.id, text: `steer ${i}` }),
        );
      }
      await child!.poll();
      countReadKinds(ctx.counters);
      const meter = new Meter(ctx.counters);
      for (let i = 0; i < passes; i++) {
        w.clock.advance(1);
        await w.store.append(
          mailbox,
          "steer",
          record("steer", { requestId: request.id, text: `new ${i}` }),
        );
        await meter.step(() => child!.poll());
      }
      if ((meter.counters["read.record"] ?? 0) === 0 && !ctx.smoke)
        throw new Error(
          "child-pass-steers: no record was read; the scenario no longer exercises the pass",
        );
      return { units: passes, counters: meter.counters, wallMs: meter.wallMs };
    } finally {
      await child?.stop();
      w.cleanup();
    }
  },
};
