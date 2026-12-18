// Child process of host-identity.test.ts: resolves the host identifier against a shared home at a
// common start time, so several processes race to create the state file.
import { resolveHostIdentity } from "./host-identity.ts";

const [home, hostname, startAt] = process.argv.slice(2) as [string, string, string]; // pelegate-protocol: skips node and the script path
while (Date.now() < Number(startAt)) {
  // spin until the common start time
}
process.stdout.write(JSON.stringify(resolveHostIdentity({}, hostname, home)));
