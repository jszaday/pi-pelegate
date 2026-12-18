// Shared by the journal writer crash tests (design section 8, #254): real child processes running
// the journal writer worker, killed at a known point, with their data roots removed after the file.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { readJournal } from "../../support/journal-notices.ts";

const WORKER = new URL("./journal-writer-worker.ts", import.meta.url).pathname;
export const HOST = "host-a";

const roots: string[] = [];
const live = new Set<ChildProcess>();
after(() => {
  for (const child of live) child.kill("SIGKILL");
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

export const dataRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "pelegate-journal-crash-"));
  roots.push(root);
  return root;
};

export function run(job: Record<string, unknown>): { child: ChildProcess; line: Promise<string> } {
  const child = spawn(process.execPath, [WORKER, JSON.stringify(job)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  live.add(child);
  let text = "";
  let stderr = "";
  child.stderr!.on("data", (d: Buffer) => (stderr += String(d)));
  const line = new Promise<string>((resolve, reject) => {
    child.stdout!.on("data", (d: Buffer) => {
      text += String(d);
      const end = text.indexOf("\n");
      if (end >= 0) resolve(text.slice(0, end));
    });
    child.on("exit", (code) =>
      reject(new Error(`worker exited (${code}) before reporting: ${stderr}`)),
    );
  });
  return { child, line };
}

export async function killed(child: ChildProcess): Promise<void> {
  const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await done;
  live.delete(child);
  assert.equal(child.pid !== undefined && isAlive(child.pid), false, "the worker is gone");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export const appendedOf = (line: string) => Number(/appended=(\d+)/.exec(line)![1]);

/** A fresh process opens a new series and writes five notices. */
export async function recover(root: string, expectSeries: number): Promise<void> {
  const { line } = run({ mode: "clean", dataRoot: root, count: 5 });
  assert.match(await line, /^done appended=5$/);
  assert.equal(readJournal(root).length, expectSeries, "the restart used a new series");
}
