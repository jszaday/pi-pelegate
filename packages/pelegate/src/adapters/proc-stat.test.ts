import assert from "node:assert/strict";
import test from "node:test";
import { parseStartTicks } from "./proc-stat.ts";

// Fields after comm: state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime
// stime cutime cstime priority nice num_threads itrealvalue, then starttime (index 19).
export function statLine(pid: number, comm: string, startTicks: string): string {
  const rest = ["S", ...Array.from({ length: 18 }, () => "0"), startTicks, "1", "2"];
  return `${pid} (${comm}) ${rest.join(" ")}\n`;
}

test("parseStartTicks: reads starttime, including a comm with spaces and parentheses", () => {
  assert.equal(parseStartTicks(statLine(42, "pi", "123456"), 42), "123456");
  assert.equal(parseStartTicks(statLine(42, "a (b) c", "0"), 42), "0");
});

test("parseStartTicks: rejects a wrong pid, a truncated line and a non-numeric start time", () => {
  assert.throws(() => parseStartTicks(statLine(43, "pi", "5"), 42), /Invalid Linux process stat/);
  assert.throws(() => parseStartTicks("42 (pi) S 1 2", 42), /Invalid Linux process start time/);
  assert.throws(() => parseStartTicks(statLine(42, "pi", "x5"), 42), /start time/);
  assert.throws(() => parseStartTicks("", 42), /Invalid Linux process stat/);
});
