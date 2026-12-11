// Builders for hand-made process lock directories and a live unrelated process to point them at.

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEAD_PID = 2147483647; // beyond pid_max on Linux, so kill(pid, 0) says ESRCH

export interface Birth {
  bootId: string;
  startTicks: string;
}

export function tempDir(prefix = "pelegate-lockfault-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function bootId(): string {
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
}

/** The real boot id and start time of `pid`, as lock.ts reads them (proc(5): field 22). */
export function birthOf(pid: number): Birth {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat
    .slice(stat.lastIndexOf(") ") + 2)
    .trim()
    .split(/\s+/);
  return { bootId: bootId(), startTicks: fields[19]! };
}

/** Writes a lock directory at `path` holding one owner record for `pid`. Returns the owner id. */
export function writeLock(
  path: string,
  pid: number,
  birth?: Birth,
  options: { id?: string; text?: string } = {},
): string {
  const id = options.id ?? randomUUID();
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const body = options.text ?? JSON.stringify(birth ? { pid, id, linuxBirth: birth } : { pid, id });
  writeFileSync(join(path, `${pid}-${id}`), body, { mode: 0o600 });
  return id;
}

/** A start-time value different from `ticks`, so an identity check must reject it. */
export const otherTicks = (ticks: string): string => (ticks === "1" ? "2" : "1");

export interface Bystander {
  pid: number;
  stop(): Promise<void>;
}

/** A live process unrelated to the test, standing in for whoever recycled a dead holder's pid. */
export async function startBystander(): Promise<Bystander> {
  const child: ChildProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
  return {
    pid: child.pid!,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      }),
  };
}
