// The journal shard of the bench smoke pass (test/support/bench-smoke.ts says why the pass is split), with
// the notifier on (PELEGATE_BENCH_JOURNAL=real). The none/real/fsync comparison, the full-size runs and
// the fsync negative control that shows the timing gate can trip are the bench scripts' job
// (`npm run bench`), not the fast suite's; test/bench-journal-write.test.ts tests the bench world itself.
import assert from "node:assert/strict";
import test from "node:test";
import { SMOKE_BURST_SIZE } from "../scripts/bench/scenarios/journal-write-burst.ts";
import { perUnit, type ScenarioRun } from "../scripts/bench/verdict.ts";
import { shardScenarios, smokeShard } from "./support/bench-smoke.ts";

// Per unit, the baseline write path does 1 writeSync per append and 0 per state write (journal-write-world
// in mode none); the real notifier adds exactly one buffered write per write, and the scenarios
// themselves throw when the notices written differ from the writes made.
const COUNTED: Record<string, (perUnit: Record<string, number>) => void> = {
  "journal-write-append": (u) =>
    assert.equal(u.writeSync, 2, "an append is its own write plus one notice write"),
  "journal-write-state": (u) => assert.equal(u.writeSync, 1, "a state write adds one notice write"),
  "journal-first-write": (u) =>
    assert.ok((u.linkSync ?? 0) >= 1, "the header segment is linked into place"),
  // appends (1 writeSync each) + 2 notices per append/state pair
  "journal-write-burst": (u) =>
    assert.equal(u.writeSync, 3 * SMOKE_BURST_SIZE, "one buffered write per notice of the burst"),
};

smokeShard("journal", {
  env: { PELEGATE_BENCH_JOURNAL: "real" },
  // test/bench-sparse-history.test.ts and test/bench-sparse-history-watch.test.ts run these at
  // smoke size, in several modes, with the checks of what they measure.
  coveredElsewhere: ["journal-sparse-poll", "journal-sparse-watch"],
  check(name, result) {
    COUNTED[name]?.(perUnit(result as ScenarioRun));
  },
});

test("the journal scenarios whose counts are checked are in the journal shard", () => {
  const names = shardScenarios("journal");
  for (const name of Object.keys(COUNTED)) assert.ok(names.includes(name), `${name} is not run`);
});

test("a scenario listed as covered elsewhere or skipped here must be one of the shard's", () => {
  assert.throws(
    () => smokeShard("journal", { coveredElsewhere: ["journal-no-such-scenario"] }),
    /journal-no-such-scenario is listed in coveredElsewhere but is not one of its scenarios/,
  );
  assert.throws(
    () => smokeShard("journal", { skippedHere: { "journal-no-such-scenario": /./ } }),
    /journal-no-such-scenario is listed in skippedHere but is not one of its scenarios/,
  );
});
