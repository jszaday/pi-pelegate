// Runs the race worker in several processes at once and collects what each reported.

import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { untilReady } from "./peer-race.ts";

const WORKER = new URL("./store-race-worker.ts", import.meta.url).pathname;

export interface RaceResult {
  outcome: string;
  detail?: string;
}

export interface Race {
  results: RaceResult[];
  /** Ends the processes that kept a lock or claim. */
  finish(): Promise<void>;
}

/**
 * Starts one worker per job; each writes `ready-<n>` in `gateDir` once loaded and the gate opens only
 * when all have. Fails by worker number if one exits early.
 * `gateDir` must be a private temp directory.
 */
export async function race(gateDir: string, jobs: Record<string, unknown>[]): Promise<Race> {
  const gate = join(gateDir, "go");
  const readyFiles = jobs.map((_, i) => join(gateDir, `ready-${i}`));
  const children: ChildProcess[] = [];
  const reports = jobs.map((job, i) => {
    const child = spawn(
      process.execPath,
      [WORKER, JSON.stringify({ ...job, gate, ready: readyFiles[i], parent: process.pid })],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    children.push(child);
    return new Promise<RaceResult>((resolve) => {
      let out = "";
      let err = "";
      child.stderr!.on("data", (chunk: Buffer) => (err += chunk));
      child.stdout!.on("data", (chunk: Buffer) => {
        out += chunk;
        const line = out.split("\n")[0];
        if (out.includes("\n")) resolve(JSON.parse(line!) as RaceResult);
      });
      child.on("exit", () => {
        if (!out.includes("\n")) resolve({ outcome: "crashed", detail: err.slice(0, 400) });
      });
    });
  });
  // Every process is loaded before the gate opens, so the start is simultaneous.
  await untilReady(WORKER, readyFiles, children, reports);
  writeFileSync(gate, "");
  const results = await Promise.all(reports);
  return {
    results,
    finish: async () => {
      for (const child of children) child.stdin!.end();
      await Promise.all(
        children.map(
          (child) =>
            new Promise<void>((resolve) => {
              if (child.exitCode !== null) resolve();
              else child.on("exit", () => resolve());
            }),
        ),
      );
    },
  };
}
