// Token and cost usage across an agent tree (TODO list entry status-usage, closed here).
//
// Decisions:
// - A tree is found by the ownerSessionId chain: a node's children are the nodes whose
//   `ownerSessionId` is its `sessionId`. The caller passes every mailbox of the scope, settled and
//   hidden ones included, so a total never shrinks when a row hides.
// - A node that published no usage adds nothing, and a tree in which no node published usage has
//   no usage at all (undefined), so an old child renders as nothing rather than as 0.
// - A session id seen twice is visited once, so cyclic or duplicated ancestry cannot loop or
//   double-count.

import type { UsageTotals } from "../ports/records.ts";

/** One agent of the tree: its own pi session, the session that owns it, and its own usage. */
export interface UsageNode {
  sessionId: string;
  ownerSessionId: string;
  usage?: UsageTotals;
}

/** The sum of `a` and `b`; undefined only when both are. */
export function addUsage(
  a: UsageTotals | undefined,
  b: UsageTotals | undefined,
): UsageTotals | undefined {
  if (a === undefined) return b === undefined ? undefined : { ...b };
  if (b === undefined) return { ...a };
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: a.cost + b.cost,
  };
}

/** Tree totals over one set of nodes, each computed once (memoized). */
export interface UsageIndex {
  /** The node's own usage plus all of its descendants'. */
  tree(sessionId: string): UsageTotals | undefined;
  /** Usage of every descendant of `sessionId` (the session itself excluded). */
  below(sessionId: string): UsageTotals | undefined;
}

/**
 * Indexes `nodes` once, so every tree total costs O(nodes) together rather than per call. The
 * first node of a session id gives its own usage; a session already on the current path is not
 * entered again, so a cycle ends.
 */
export function indexUsage(nodes: readonly UsageNode[]): UsageIndex {
  const own = new Map<string, UsageNode>();
  const children = new Map<string, Set<string>>();
  for (const node of nodes) {
    if (!own.has(node.sessionId)) own.set(node.sessionId, node);
    let set = children.get(node.ownerSessionId);
    if (set === undefined) children.set(node.ownerSessionId, (set = new Set()));
    set.add(node.sessionId);
  }
  const memo = new Map<string, UsageTotals | undefined>();
  const active = new Set<string>();
  const sumBelow = (id: string): UsageTotals | undefined => {
    let total: UsageTotals | undefined;
    for (const child of children.get(id) ?? [])
      if (child !== id) total = addUsage(total, tree(child));
    return total;
  };
  const tree = (id: string): UsageTotals | undefined => {
    if (memo.has(id)) return memo.get(id);
    if (active.has(id)) return undefined;
    active.add(id);
    const total = addUsage(own.get(id)?.usage, sumBelow(id));
    active.delete(id);
    memo.set(id, total);
    return total;
  };
  return { tree, below: sumBelow };
}

/** Usage of every descendant of `sessionId` in `nodes` (the session itself excluded). */
export function descendantUsage(
  nodes: readonly UsageNode[],
  sessionId: string,
): UsageTotals | undefined {
  return indexUsage(nodes).below(sessionId);
}

/** A node's own usage plus all of its descendants'. */
export function treeUsage(nodes: readonly UsageNode[], node: UsageNode): UsageTotals | undefined {
  return addUsage(node.usage, descendantUsage(nodes, node.sessionId));
}
