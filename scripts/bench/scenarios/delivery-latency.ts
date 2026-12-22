// Delegation and result delivery, end to end over the real owner side on the real clock (#388):
// how long `delegate_agent` takes until the child reports ready, how long a written result takes to
// reach the host, alone and with a sibling working, and how many host messages several results
// cost. ../delivery-world.ts describes the steps and what each time holds: `delegate` is mostly one
// `launch.statusPollMs` sleep, so work a child does inside it does not show.
//
// The latencies are measured at the shipped settings and judged by verdict.ts's `compareLatency`.
//
// The counters are the message counts only: per round, burst and staggered are 1 while notices are
// merged and the number of children when they are not; lone is 1 and sibling 2, one per result. The
// counted steps run in an owner of their own whose follower polls every COUNTED_POLL_MS, because
// they are about the notice window, not discovery: where fs.watch reports no append (macOS, or a tree
// from before #310), the shipped 1 s poll could spread the staggered results over two windows. File
// system calls are left out, because on the real clock with real fs.watch they vary between runs;
// other scenarios count them.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Counters } from "../counters.ts";
import {
  COUNTED_STEPS,
  deliveryParams,
  measureDelivery,
  type Step,
  TIMED_STEPS,
} from "../delivery-world.ts";

const COUNTED_POLL_MS = 100;

export default {
  name: "delivery-latency",
  unit: "round",
  async run(ctx: { tree: string; counters: Counters; tmpDir: string; smoke?: boolean }) {
    const p = deliveryParams(ctx.smoke);
    const counters: Record<string, number> = {};
    const problems: string[] = [];
    let latencyMs: Record<string, number[]> = {};
    for (const [part, own, defaults] of [
      ["timed", TIMED_STEPS, {}],
      ["counted", COUNTED_STEPS, { watchFallbackPollMs: COUNTED_POLL_MS }],
    ] as const) {
      const steps = p.steps.filter((step) => (own as readonly Step[]).includes(step));
      if (steps.length === 0) continue;
      const tmpDir = join(ctx.tmpDir, part);
      mkdirSync(tmpDir);
      const out = await measureDelivery({ tree: ctx.tree, tmpDir }, { ...defaults, ...p, steps });
      if ("skipped" in out) return out;
      latencyMs = { ...latencyMs, ...out.latencyMs };
      problems.push(...out.problems);
      for (const [step, n] of Object.entries(out.messages))
        counters[`messages.${step}`] = (counters[`messages.${step}`] ?? 0) + n;
    }
    return {
      units: p.rounds,
      counters,
      latencyMs,
      info: { params: p, problems: problems.slice(0, 20) },
    };
  },
};
