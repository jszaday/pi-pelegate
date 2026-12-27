// Child process of host-identity.test.ts: resolves the host identifier against a shared home once the
// parent opens the gate, so several processes race to create the state file. It writes `ready` first
// (its imports are loaded by then), so the parent opens the gate only when every racer is waiting.
import { existsSync, writeFileSync } from "node:fs";
import { resolveHostIdentity } from "./host-identity.ts";

const [home, hostname, ready, gate] = process.argv.slice(2) as [string, string, string, string]; // pelegate-protocol: skips node and the script path
writeFileSync(ready, "");
const pause = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
// pelegate-real-time: polls for the parent's gate file; the parent opens the gate or kills this child, so the wait is bounded
while (!existsSync(gate)) Atomics.wait(pause, 0, 0, 1);
process.stdout.write(JSON.stringify(resolveHostIdentity({}, hostname, home)));
