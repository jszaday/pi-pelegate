// Negative control of the delivery-latency bench scenario (#388): notices that are not merged are
// flagged by the verdict rule the bench runner uses. test/support/bench-delivery.ts says why it has
// its own file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compare } from "../scripts/bench/verdict.ts";
import { measureDirectly, MERGED } from "./support/bench-delivery.ts";

test("negative control: notices that are not merged are flagged by the message counts", async (t) => {
  const head = await measureDirectly(t, { steps: ["burst", "staggered"] });
  const counters = Object.fromEntries(
    Object.entries(head.messages).map(([step, n]) => [`messages.${step}`, n]),
  );
  assert.deepEqual(
    compare({ units: 1, counters: MERGED }, { units: 1, counters }).map((r) => [
      r.counter,
      r.verdict,
    ]),
    [
      ["messages.burst", "REGRESSION"],
      ["messages.staggered", "REGRESSION"],
    ],
    JSON.stringify(counters),
  );
});
