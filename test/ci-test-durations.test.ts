import assert from "node:assert/strict";
import test from "node:test";
import { formatDurations } from "../scripts/ci-test-durations.ts";

test("duration table: slowest first, capped, with the remainder counted", () => {
  const table = formatDurations(
    [
      { file: "a.test.ts", ms: 10 },
      { file: "b.test.ts", ms: 300 },
      { file: "c.test.ts", ms: 20 },
    ],
    2,
  );
  const rows = table.split("\n").filter((l) => l.startsWith("| `"));
  assert.deepEqual(rows, ["| `b.test.ts` | 300 |", "| `c.test.ts` | 20 |"]);
  assert.match(table, /3 test files/);
  assert.match(table, /and 1 faster files/);
});
