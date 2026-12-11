// Runs the peer race worker in several processes at once and collects what each reported.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const WORKER = new URL("./peer-race-worker.ts", import.meta.url).pathname;

export interface PeerRaceResult {
  outcome: string;
  detail?: string;
}

/** How long the workers get to report ready before the race is abandoned; below the 10 s test timeout. */
const READY_TIMEOUT_MS = 8000;

/**
 * One worker per job; each writes `ready-<n>` in `gateDir` once loaded and the gate opens only when
 * all have. Fails with the worker output if one exits early or they are not all ready in time.
 * `gateDir` must be a private temp directory.
 */
export async function peerRace(
  gateDir: string,
  jobs: Record<string, unknown>[],
): Promise<PeerRaceResult[]> {
  const gate = join(gateDir, "go");
  const readyFiles = jobs.map((_, i) => join(gateDir, `ready-${i}`));
  const children: ChildProcess[] = [];
  const failures: string[] = [];
  let abandoned = false;
  const reports = jobs.map((job, i) => {
    const child = spawn(
      process.execPath,
      [WORKER, JSON.stringify({ ...job, gate, ready: readyFiles[i] })],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(child);
    return new Promise<PeerRaceResult>((resolve) => {
      let out = "";
      let err = "";
      child.stderr.on("data", (chunk: Buffer) => (err += chunk));
      child.stdout.on("data", (chunk: Buffer) => (out += chunk));
      child.on("exit", () => {
        if (!abandoned && !existsSync(readyFiles[i]!))
          failures.push(`worker ${i} exited before ready: ${err.slice(0, 400)}`);
        const line = out.split("\n")[0];
        resolve(
          line
            ? (JSON.parse(line) as PeerRaceResult)
            : { outcome: "crashed", detail: err.slice(0, 400) },
        );
      });
    });
  });
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!readyFiles.every((f) => existsSync(f))) {
    if (failures.length > 0 || Date.now() > deadline) {
      abandoned = true;
      for (const child of children) child.kill("SIGKILL");
      await Promise.all(reports);
      throw new Error(
        `peer race workers were not all ready within ${READY_TIMEOUT_MS} ms (${failures.join("; ") || "no worker failed, they are only slow"}). Check that node can start ${WORKER} on its own, or raise READY_TIMEOUT_MS on a slow machine.`,
      );
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  writeFileSync(gate, "");
  return Promise.all(reports);
}
