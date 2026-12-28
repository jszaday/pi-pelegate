import assert from "node:assert/strict";
import test from "node:test";
import type { OwnerViewAgent } from "../kinds/owner-view.ts";
import { age, statusLineText } from "./status-line.ts";

const NOW = 10_000_000;
const agent = (label: string, state: OwnerViewAgent["state"], seconds: number): OwnerViewAgent => ({
  label,
  state,
  startedAt: NOW - seconds * 1000,
});
const line = (agents: OwnerViewAgent[], columns?: number, maxAgents = 6) =>
  statusLineText({ agents, maxAgents }, NOW, columns);
const many = [
  ...Array.from({ length: 7 }, (_, i) => agent(`w${i}`, "working", 100 - i)),
  agent("api", "lost", 182),
  agent("db", "blocked", 40),
  agent("old", "done", 4000),
];

test("the age reads as in the status widget, and an unknown or future start shows none", () => {
  assert.deepEqual(
    [NOW, NOW - 59_999, NOW - 60_000, NOW - 3_599_000, NOW - 3_900_000].map((at) => age(at, NOW)),
    ["0s", "59s", "1m 0s", "59m 59s", "1h 5m"],
  );
  assert.equal(age(undefined, NOW), "");
  assert.equal(age(NOW + 1, NOW), "");
  assert.equal(line([{ label: "a", state: "starting" }]), "a starting");
});

test("agents that need the owner come first, then the longest running", () => {
  assert.equal(line([]), "");
  assert.equal(
    line([agent("a", "working", 5), agent("b", "working", 65), agent("c", "blocked", 9)]),
    "c blocked 9s · b working 1m 5s · a working 5s",
  );
  assert.match(line(many), /^api lost 3m 2s · db blocked 40s · w0 working 1m 40s · /);
});

test("agents that do not fit are counted by state, whole agents at a time", () => {
  assert.equal(line(many, 60), "api lost 3m 2s · db blocked 40s · +8: 7 working, 1 done");
  assert.equal(line(many, undefined, 1), "api lost 3m 2s · +9: 1 blocked, 7 working, 1 done");
  assert.equal(line(many, undefined, 0), "10 agents: 1 lost, 1 blocked, 7 working, 1 done");
  assert.equal(line(many, 20), "10 agents");
  assert.equal(line(many, 5), "");
});

test("no width takes more columns than Claude Code leaves, and every agent is accounted for", () => {
  for (let columns = 1; columns <= 200; columns++) {
    const text = line(many, columns);
    assert.ok(text.length <= Math.max(0, columns - 4), `${columns}: ${text}`);
    if (!text.includes(" · ")) continue;
    const named = text.split(" · ").filter((part) => !part.startsWith("+")).length;
    const rest = Number(/\+(\d+): /.exec(text)?.[1] ?? 0);
    assert.equal(named + rest, many.length, text);
  }
});
