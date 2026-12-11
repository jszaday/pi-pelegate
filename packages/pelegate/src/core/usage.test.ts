import assert from "node:assert/strict";
import test from "node:test";
import type { UsageTotals } from "../ports/records.ts";
import { addUsage, descendantUsage, indexUsage, treeUsage, type UsageNode } from "./usage.ts";

const use = (n: number): UsageTotals => ({
  input: n,
  output: n,
  cacheRead: n,
  cacheWrite: n,
  cost: n,
});

const node = (sessionId: string, ownerSessionId: string, n?: number): UsageNode => ({
  sessionId,
  ownerSessionId,
  ...(n !== undefined ? { usage: use(n) } : {}),
});

test("usage: addUsage sums fields; unknown plus unknown stays unknown", () => {
  assert.deepEqual(addUsage(use(1), use(2)), use(3));
  assert.deepEqual(addUsage(undefined, use(2)), use(2));
  assert.deepEqual(addUsage(use(1), undefined), use(1));
  assert.equal(addUsage(undefined, undefined), undefined);
});

test("usage: a tree total includes every descendant level, whatever its lifecycle", () => {
  // The caller passes every mailbox of the scope; settled or hidden rows are still nodes.
  const nodes = [node("a", "root", 1), node("b", "a", 10), node("c", "b", 100)];
  assert.deepEqual(descendantUsage(nodes, "root"), use(111));
  assert.deepEqual(treeUsage(nodes, nodes[0]!), use(111));
  assert.deepEqual(treeUsage(nodes, nodes[1]!), use(110));
});

test("usage: nodes of another tree are not counted (negative control)", () => {
  const nodes = [node("a", "root", 1), node("x", "other", 1000)];
  assert.deepEqual(descendantUsage(nodes, "root"), use(1));
});

test("usage: a tree where nobody published usage has none, not zero", () => {
  const nodes = [node("a", "root"), node("b", "a")];
  assert.equal(descendantUsage(nodes, "root"), undefined);
  assert.equal(treeUsage(nodes, nodes[0]!), undefined);
  // One old child among new ones: the known part is the total.
  assert.deepEqual(descendantUsage([...nodes, node("c", "a", 5)], "root"), use(5));
});

test("usage: cyclic ownership is visited once and ends", () => {
  const nodes = [node("a", "root", 1), node("b", "a", 1), node("a", "b", 1)];
  assert.deepEqual(descendantUsage(nodes, "root"), use(2));
});

test("usage: an index computes every tree total reading each node's usage once", () => {
  let reads = 0;
  const nodes: UsageNode[] = [];
  const size = 200;
  for (let i = 0; i < size; i++) {
    const n = { sessionId: `s${i}`, ownerSessionId: i === 0 ? "root" : `s${i - 1}` };
    Object.defineProperty(n, "usage", {
      enumerable: true,
      get: () => {
        reads += 1;
        return use(1);
      },
    });
    nodes.push(n);
  }
  const index = indexUsage(nodes);
  for (const n of nodes) index.tree(n.sessionId);
  assert.deepEqual(index.below("root"), use(size));
  assert.deepEqual(index.tree(`s${size - 1}`), use(1));
  assert.ok(reads <= size, `read usage ${reads} times for ${size} nodes`);
});
