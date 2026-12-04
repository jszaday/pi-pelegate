// Process bookkeeping for the smoke teardown: enumerate a process tree by parent pid from /proc,
// and assert by exact pid that processes are gone, killing leftovers by pid (never by name).

import { readFileSync, readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

/** Parent pid of `pid` from /proc, or undefined when the process is gone. */
function ppidOf(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name is in parentheses and may contain spaces; fields follow the last ')'.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return Number(fields[1]);
  } catch {
    return undefined;
  }
}

/** True when `pid` exists and is not a zombie. */
export function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
  } catch {
    return false;
  }
}

/** `root` and all its descendants, from one /proc scan. */
export function processTree(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const entry of readdirSync("/proc")) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) continue;
    const ppid = ppidOf(pid);
    if (ppid === undefined) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const out: number[] = [];
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift()!;
    if (!alive(pid) && pid !== root) continue;
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

/** The environment of a live process, or undefined when unreadable. */
export function environOf(pid: number): Record<string, string> | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
    const out: Record<string, string> = {};
    for (const entry of raw.split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return out;
  } catch {
    return undefined;
  }
}

export function cmdlineOf(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
  } catch {
    return "";
  }
}

async function waitGone(pids: number[], timeoutMs: number, pollMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = pids.filter(alive);
    if (!left.length || Date.now() >= deadline) return left;
    await sleep(pollMs);
  }
}

/**
 * Waits for `pids` to exit; kills survivors with SIGKILL by exact pid and waits again.
 * Returns the pids still alive after that (an empty list means verified clean).
 */
export async function reap(
  pids: number[],
  timeoutMs: number,
  pollMs: number,
  log: (line: string) => void,
): Promise<number[]> {
  const unique = [...new Set(pids)].filter((pid) => pid > 1 && pid !== process.pid);
  const left = await waitGone(unique, timeoutMs, pollMs);
  for (const pid of left) {
    log(`teardown: pid ${pid} (${cmdlineOf(pid)}) survived; sending SIGKILL`);
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone between the check and the kill.
    }
  }
  return left.length ? waitGone(left, timeoutMs, pollMs) : [];
}
