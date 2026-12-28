// Runs the peer race worker in several processes at once and collects what each reported.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "../../support/wait.ts";

const WORKER = new URL("./peer-race-worker.ts", import.meta.url).pathname;

export interface PeerRaceResult {
  outcome: string;
  detail?: string;
}

/**
 * Resolves once every worker has written its ready file. If one exits first, throws, naming it. There is
 * no deadline short of the test timeout: a slow start is not a failure, and the wait names the workers
 * that are not ready for as long as it lasts. On any failure it kills the workers and waits for them.
 */
export async function untilReady(
  worker: string,
  readyFiles: string[],
  children: ChildProcess[],
  reports: Promise<PeerRaceResult>[],
): Promise<void> {
  const missing = () => readyFiles.flatMap((f, i) => (existsSync(f) ? [] : [i]));
  const exitedEarly = () =>
    children.findIndex(
      (c, i) => (c.exitCode !== null || c.signalCode !== null) && !existsSync(readyFiles[i]!),
    );
  try {
    await waitFor(() => exitedEarly() >= 0 || missing().length === 0, {
      what: () => `race workers ${missing().join(", ")} of ${worker} to be ready`,
    });
    const gone = exitedEarly();
    if (gone < 0) return;
    const report = await reports[gone]!;
    throw new Error(
      `race worker ${gone} exited before ready: ${report.detail || "no error output"}. Check that node can start ${worker} on its own.`,
    );
  } catch (error) {
    // The gate stays shut, so a worker left alive would poll it and keep this process from exiting.
    for (const child of children) child.kill("SIGKILL");
    await Promise.all(reports);
    throw error;
  }
}

/**
 * One worker per job; each writes `ready-<n>` in `gateDir` once loaded and the gate opens only when
 * all have. Fails with the worker output if one exits early.
 * `gateDir` must be a private temp directory.
 */
export async function peerRace(
  gateDir: string,
  jobs: Record<string, unknown>[],
): Promise<PeerRaceResult[]> {
  const gate = join(gateDir, "go");
  const readyFiles = jobs.map((_, i) => join(gateDir, `ready-${i}`));
  const children: ChildProcess[] = [];
  const reports = jobs.map((job, i) => {
    const child = spawn(
      process.execPath,
      [WORKER, JSON.stringify({ ...job, gate, ready: readyFiles[i], parent: process.pid })],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(child);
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
  await untilReady(WORKER, readyFiles, children, reports);
  writeFileSync(gate, "");
  return Promise.all(reports);
}
