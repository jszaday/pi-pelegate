// The operating system's side of a graceful stop, for tests that run a composition root: the host
// behind `createProcessSignaler()` is replaced by one whose process table is the FakeHc. A pid's
// environment carries its terminal's run id, and SIGTERM ends the program, as pi's own shutdown does.
// No real process is read or signalled.

import {
  nodeProcessSignalHost,
  type ProcessSignalHost,
} from "../../src/adapters/process-signal.ts";
import type { FakeHc } from "./fake-hc.ts";

/** Installs the fake host until the test ends; returns the terminals signalled, in order. */
export function fakeProcesses(t: { after(fn: () => void): void }, hc: FakeHc): string[] {
  const signalled: string[] = [];
  const real = { ...nodeProcessSignalHost };
  const terminal = (pid: number) => {
    const found = hc.byPid(pid);
    if (!found) throw new Error(`fake processes: no live terminal has pid ${pid}`);
    return found;
  };
  const fake: ProcessSignalHost = {
    platform: "linux",
    readStat: (pid) => `${pid} (pi) S ${"0 ".repeat(18)}777 1 2\n`,
    readEnviron: (pid) => `PELEGATE_RUN_ID=${terminal(pid).labels["pelegate.run"]}\0`,
    kill: (pid) => {
      const { address } = terminal(pid);
      signalled.push(address);
      hc.exit(address);
    },
  };
  Object.assign(nodeProcessSignalHost, fake);
  t.after(() => void Object.assign(nodeProcessSignalHost, real));
  return signalled;
}
