import assert from "node:assert/strict";
import test from "node:test";
import { parseOwnerView } from "./owner-view.ts";

const view = {
  version: 1,
  pid: 42,
  refreshMs: 30000,
  maxAgents: 6,
  agents: [
    { label: "api", state: "working", startedAt: 1000 },
    { label: "db", state: "lost" },
  ],
};
const parse = (patch: object) => parseOwnerView(JSON.stringify({ ...view, ...patch }));

test("a view reads back as it was written, without fields it does not know", () => {
  assert.deepEqual(parse({}), view);
  assert.deepEqual(parse({ later: true }), view);
});

test("anything else is no view", () => {
  for (const text of ["", "{", "null", "[]", '"x"']) assert.equal(parseOwnerView(text), undefined);
  for (const patch of [
    { version: 2 },
    { pid: 0 },
    { pid: "42" },
    { refreshMs: 0 },
    { refreshMs: undefined },
    { maxAgents: -1 },
    { agents: {} },
    { agents: [null] },
    { agents: [{ label: "api", state: "idle" }] },
    { agents: [{ label: "api", state: "working", startedAt: "now" }] },
  ])
    assert.equal(parse(patch), undefined, JSON.stringify(patch));
});

test("a label that could reach the terminal as more than a short name is refused", () => {
  for (const label of ["\x1b[31mred", "a\nb", "a\u{202e}b", "a\x9b1m", "x".repeat(33), ""])
    assert.equal(
      parse({ agents: [{ label, state: "working" }] }),
      undefined,
      JSON.stringify(label),
    );
});
