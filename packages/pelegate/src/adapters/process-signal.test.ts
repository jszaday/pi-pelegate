import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createProcessSignaler, type ProcessSignalHost } from "./process-signal.ts";

const RUN = "11111111-1111-4111-8111-111111111111";

/** A `/proc/<pid>/stat` line whose starttime (the 20th field after comm) is `startTicks`. */
function statLine(pid: number, startTicks: string): string {
  return `${pid} (pi) S ${Array.from({ length: 18 }, () => "0").join(" ")} ${startTicks} 1 2\n`;
}

function host(patch: Partial<ProcessSignalHost> = {}) {
  const killed: Array<[number, string]> = [];
  const h: ProcessSignalHost = {
    platform: "linux",
    readStat: (pid) => statLine(pid, "777"),
    readEnviron: () => `HOME=/x\0PELEGATE_RUN_ID=${RUN}\0PATH=/bin\0`,
    kill: (pid, signal) => void killed.push([pid, signal]),
    ...patch,
  };
  return { h, killed };
}

test("signaler: a pid whose environment carries this run id is signalled", () => {
  const { h, killed } = host();
  assert.deepEqual(createProcessSignaler(h)(4242, "SIGTERM", RUN), { sent: true });
  assert.deepEqual(killed, [[4242, "SIGTERM"]]);
});

test("signaler: a different run id, an unreadable environment, pid 1, pid 0 and non-Linux are never signalled", () => {
  const cases: Array<[string, Partial<ProcessSignalHost>, number, RegExp]> = [
    [
      "mismatch",
      { readEnviron: () => "PELEGATE_RUN_ID=22222222-2222-4222-8222-222222222222\0" },
      4242,
      /does not carry PELEGATE_RUN_ID=1111/,
    ],
    [
      "a run id that only shares a prefix",
      { readEnviron: () => `PELEGATE_RUN_ID=${RUN}-x\0` },
      4242,
      /does not carry/,
    ],
    [
      "unreadable",
      {
        readEnviron: () => {
          throw new Error("EACCES");
        },
      },
      4242,
      /could not be read[\s\S]*EACCES[\s\S]*pid namespace/,
    ],
    [
      "unreadable stat",
      {
        readStat: () => {
          throw new Error("ENOENT");
        },
      },
      4242,
      /start time could not be read[\s\S]*ENOENT/,
    ],
    ["malformed stat", { readStat: () => "garbage" }, 4242, /Invalid Linux process stat/],
    ["pid 1", {}, 1, /not a process that can be/],
    ["pid 0", {}, 0, /not a process that can be/],
    ["non-Linux", { platform: "darwin" }, 4242, /only verified on Linux/],
  ];
  for (const [name, patch, pid, reason] of cases) {
    const { h, killed } = host(patch);
    const out = createProcessSignaler(h)(pid, "SIGTERM", RUN);
    assert.equal(out.sent, false, name);
    assert.match((out as { reason: string }).reason, reason, name);
    assert.deepEqual(killed, [], name);
  }
});

test("signaler: a failing kill (the process just exited) is reported, not thrown", () => {
  const { h } = host({
    kill: () => {
      throw new Error("ESRCH");
    },
  });
  const out = createProcessSignaler(h)(4242, "SIGTERM", RUN);
  assert.equal(out.sent, false);
  assert.match((out as { reason: string }).reason, /ESRCH/);
});

test("signaler: a start time that changes around the environ read (pid reuse) is refused and never signalled", () => {
  const ticks = ["777", "888"];
  const { h, killed } = host({ readStat: (pid) => statLine(pid, ticks.shift()!) });
  const out = createProcessSignaler(h)(4242, "SIGTERM", RUN);
  assert.equal(out.sent, false);
  assert.match((out as { reason: string }).reason, /changed start time \(777 to 888\)/);
  assert.deepEqual(killed, []);
});

test("signaler: a stat that becomes unreadable after the environ read is refused", () => {
  let reads = 0;
  const { h, killed } = host({
    readStat: (pid) => {
      if (++reads > 1) throw new Error("ENOENT");
      return statLine(pid, "777");
    },
  });
  const out = createProcessSignaler(h)(4242, "SIGTERM", RUN);
  assert.equal(out.sent, false);
  assert.match((out as { reason: string }).reason, /re-read[\s\S]*ENOENT/);
  assert.deepEqual(killed, []);
});

/**
 * Observed (#438): one `/proc/<pid>/environ` read right after `spawn` came back empty, so the signaler
 * refused a matching run id. Likely the child's exec was still in progress. Wait, bounded, until the
 * child's own environment carries the run id; the assertion reports the last read if it never does.
 */
async function untilExecuted(pid: number, runId: string): Promise<void> {
  const deadline = Date.now() + 10_000; // test-only bound, far above the microseconds exec takes
  let last = "unreadable";
  for (;;) {
    try {
      const environ = readFileSync(`/proc/${pid}/environ`, "latin1");
      if (environ.split("\0").includes(`PELEGATE_RUN_ID=${runId}`)) return;
      last = environ === "" ? "empty" : `${environ.length} bytes without the run id`;
    } catch (error) {
      last = `unreadable (${error instanceof Error ? error.message : String(error)})`;
    }
    assert.ok(
      Date.now() < deadline,
      `pid ${pid} did not carry the run id within the bound; last environ read: ${last}`,
    );
    await sleep(5);
  }
}

test(
  "signaler: the real host proves a process by its own environment before it signals it",
  { skip: process.platform !== "linux" && "pids are only verified on Linux" },
  async (t) => {
    const child = spawn("sleep", ["5"], { env: { ...process.env, PELEGATE_RUN_ID: RUN } });
    t.after(() => void child.kill("SIGKILL"));
    const exited = once(child, "exit");
    await once(child, "spawn");
    await untilExecuted(child.pid!, RUN);
    const signal = createProcessSignaler();
    const other = signal(child.pid!, "SIGTERM", "22222222-2222-4222-8222-222222222222");
    assert.equal(other.sent, false, "another run's process is left alone");
    assert.deepEqual(signal(child.pid!, "SIGTERM", RUN), { sent: true });
    assert.deepEqual(await exited, [null, "SIGTERM"]);
  },
);
