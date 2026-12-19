// The journal.mode default gate's rule (scripts/bench/default-gate-rule.ts, #281) at its
// boundaries: pass needs every run above zero and the median above the spread; a median at or below
// zero fails; anything between is inconclusive. Mutations: `>=` for either strict test, the min
// test dropped, or the fail test after the pass test each flip a row below.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gateVerdict, median, spread } from "../scripts/bench/default-gate-rule.ts";

test("the default gate's verdict at its boundaries", () => {
  const rows: [number[], string, string][] = [
    [[10, 11, 12], "pass", "every run above zero, median 11 above spread 2"],
    [[1, 2, 3], "inconclusive", "median 2 equals spread 2: not above it"],
    [[1, 2.5, 3], "pass", "median 2.5 just above spread 2"],
    [[0, 50, 50], "inconclusive", "median above spread, but one run at zero"],
    [[-1, 60, 60], "inconclusive", "one run below zero"],
    [[-5, 0, 5], "fail", "median exactly zero"],
    [[-5, -1, 100], "fail", "median below zero, whatever the best run"],
    [[-63, -61, -60], "fail", "the control's shape"],
    [[7], "pass", "one run: spread 0"],
  ];
  for (const [d, want, why] of rows)
    assert.equal(gateVerdict(d), want, `${JSON.stringify(d)}: ${why}`);
  assert.throws(() => gateVerdict([]), /at least one run/);
});

test("median and spread", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(spread([3, -1, 2]), 4);
});
