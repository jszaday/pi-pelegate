// Opt-in end-to-end smoke run: real pi and a private herdr-core, a scripted faux model, depth 3.
// Usage: PELEGATE_SMOKE=1 npm run smoke. Exits 0 when it passed or was skipped, 1 on failure.
// Without PELEGATE_SMOKE=1 it prints why it skipped. See scripts/smoke/run.ts for the scenario.

import { SMOKE } from "./smoke/config.ts";
import { runSmoke } from "./smoke/run.ts";

if (process.env.PELEGATE_SMOKE !== "1") {
  console.log(
    "smoke SKIPPED: set PELEGATE_SMOKE=1 to run it (it starts a private herdr-core and real pi processes).",
  );
  process.exit(0);
}
const timer = setTimeout(() => {
  console.error(
    `smoke FAILED: exceeded ${SMOKE.timeouts.totalMs} ms; sending SIGTERM to tear down`,
  );
  process.kill(process.pid, "SIGTERM");
}, SMOKE.timeouts.totalMs);
const result = await runSmoke({ log: (line) => console.log(line) });
clearTimeout(timer);
console.log(`timings (ms since start): ${JSON.stringify(result.timings)}`);
if (result.ok) console.log("smoke PASSED");
else {
  console.error(`smoke FAILED: ${result.error}`);
  if (result.dump) console.error(`failure dump: ${result.dump}`);
}
process.exit(result.ok ? 0 : 1);
