// Runs the peer race worker in several processes at once and collects what each reported.

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const WORKER = new URL("./peer-race-worker.ts", import.meta.url).pathname;

export interface PeerRaceResult {
  outcome: string;
  detail?: string;
}

/** One worker per job; the gate opens when all are up. `gateDir` must be a private temp directory. */
export async function peerRace(
  gateDir: string,
  jobs: Record<string, unknown>[],
): Promise<PeerRaceResult[]> {
  const gate = join(gateDir, "go");
  const reports = jobs.map((job) => {
    const child = spawn(process.execPath, [WORKER, JSON.stringify({ ...job, gate })], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    return new Promise<PeerRaceResult>((resolve) => {
      let out = "";
      let err = "";
      child.stderr.on("data", (chunk: Buffer) => (err += chunk));
      child.stdout.on("data", (chunk: Buffer) => (out += chunk));
      child.on("exit", () => {
        const line = out.split("\n")[0];
        resolve(
          line
            ? (JSON.parse(line) as PeerRaceResult)
            : { outcome: "crashed", detail: err.slice(0, 400) },
        );
      });
    });
  });
  await new Promise((r) => setTimeout(r, 400));
  writeFileSync(gate, "");
  return Promise.all(reports);
}
