// The bench smoke pass over every scenario that no family in SMOKE_SHARDS claims; test/support/bench-smoke.ts
// says why the pass is split.
import { smokeShard } from "./support/bench-smoke.ts";

smokeShard("other", {
  // The test/bench-delivery*.test.ts files run it at smoke size, with checks of what it measures.
  coveredElsewhere: ["delivery-latency"],
});
