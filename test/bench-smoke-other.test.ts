// The bench smoke pass over every scenario that no family in SMOKE_SHARDS claims; test/support/bench-smoke.ts
// says why the pass is split.
import { smokeShard } from "./support/bench-smoke.ts";

smokeShard("other", {
  // The store watch's wake-ups (#142): an owner that discovers by the change journal alone opens
  // none since #320; journal-sparse-watch measures its discovery.
  skippedHere: { "idle-watch": /discovers by the change journal alone \(#320\)/ },
});
