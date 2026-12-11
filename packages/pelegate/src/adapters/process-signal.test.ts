import assert from "node:assert/strict";
import test from "node:test";
import { createProcessSignaler, type ProcessSignalHost } from "./process-signal.ts";

const RUN = "11111111-1111-4111-8111-111111111111";

function host(patch: Partial<ProcessSignalHost> = {}) {
  const killed: Array<[number, string]> = [];
  const h: ProcessSignalHost = {
    platform: "linux",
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
