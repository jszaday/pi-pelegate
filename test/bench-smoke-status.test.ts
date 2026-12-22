// The status shard of the bench smoke pass; test/support/bench-smoke.ts says why the pass is split.
import assert from "node:assert/strict";
import test from "node:test";
import { shardScenarios, smokeShard } from "./support/bench-smoke.ts";

// The status-cost scenarios exist to count which files the tracker reads; a scenario that counted
// nothing would pass the smoke checks and compare nothing.
const COUNTED: Record<string, string[]> = {
  "status-scan-idle": ["read.state"],
  "status-scan-settled": ["read.state"],
  "status-reload-burst": ["read.state", "read.record", "read.processed"],
  "status-reload-records": ["read.state", "read.record", "read.processed"],
  "status-reload-named": ["read.state", "read.record", "read.processed"],
  "status-start": ["fullReads", "read.record"],
  "status-reconnect": ["fullReads", "statSync"],
  "status-launch": ["read.state", "read.record"],
};

smokeShard("status", {
  check(name, result, line) {
    const counters = COUNTED[name];
    if (counters === undefined) return;
    for (const counter of counters)
      assert.ok((result.counters[counter] ?? 0) > 0, `${name}: ${counter} is zero\n${line}`);
    assert.ok(result.wallMs > 0, `${name}: no wall time reported`);
  },
});

test("the status-cost scenarios whose counts are checked are in the status shard", () => {
  const names = shardScenarios("status");
  for (const name of Object.keys(COUNTED)) assert.ok(names.includes(name), `${name} is not run`);
});
