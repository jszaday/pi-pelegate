// Opt-in end-to-end smoke: real pi and a private herdr-core (scripts/smoke/run.ts). Skipped
// unless PELEGATE_SMOKE=1, because it starts real processes; `npm run smoke` runs the same thing.

import assert from "node:assert/strict";
import test from "node:test";
import { SMOKE } from "../../scripts/smoke/config.ts";
import { runSmoke } from "../../scripts/smoke/run.ts";

const enabled = process.env.PELEGATE_SMOKE === "1";
const skip = enabled
  ? false
  : "PELEGATE_SMOKE is not 1: the depth-3 smoke starts a private herdr-core and real pi processes";

test(
  "a haiku written at depth 3 reaches the root owner in a real, private herdr-core",
  { skip, timeout: SMOKE.timeouts.totalMs },
  async (t) => {
    const result = await runSmoke({ log: (line) => t.diagnostic(line) });
    assert.ok(result.ok, `${result.error}${result.dump ? `; dump: ${result.dump}` : ""}`);
  },
);
