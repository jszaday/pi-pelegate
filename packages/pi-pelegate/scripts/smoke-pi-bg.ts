// Opt-in cross-repo smoke run: real pi, real pelegate and real pi-bg on a private herdr-core, with
// a scripted faux model (no API key). Usage: PELEGATE_SMOKE=1 npm run smoke:pi-bg.
// pi-bg comes from PELEGATE_SMOKE_PIBG_PATH (a checkout with node_modules) or a clone of
// PELEGATE_SMOKE_PIBG_REF (default main). Exits 0 when it passed or was skipped, 1 on failure.
// See scripts/smoke/bg-scenario.ts for the scenario.

import { SMOKE } from "./smoke/config.ts";
import { runSmoke } from "./smoke/run.ts";

if (process.env.PELEGATE_SMOKE !== "1") {
  console.log(
    "smoke:pi-bg SKIPPED: set PELEGATE_SMOKE=1 to run it (it starts a private herdr-core and real pi processes).",
  );
  process.exit(0);
}
const timer = setTimeout(() => {
  console.error(
    `smoke:pi-bg FAILED: exceeded ${SMOKE.timeouts.totalMs} ms; sending SIGTERM to tear down`,
  );
  process.kill(process.pid, "SIGTERM");
}, SMOKE.timeouts.totalMs);
const result = await runSmoke({ log: (line) => console.log(line), scenario: "pi-bg" });
clearTimeout(timer);
console.log(`timings (ms since start): ${JSON.stringify(result.timings)}`);
if (result.ok) console.log("smoke:pi-bg PASSED");
else {
  console.error(`smoke:pi-bg FAILED: ${result.error}`);
  if (result.dump) console.error(`failure dump: ${result.dump}`);
}
process.exit(result.ok ? 0 : 1);
