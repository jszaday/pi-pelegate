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

/** Usage of every descendant of `sessionId` in `nodes` (the session itself excluded). */
export function descendantUsage(
  nodes: readonly UsageNode[],
  sessionId: string,
): UsageTotals | undefined {
  const byOwner = new Map<string, UsageNode[]>();
  for (const node of nodes)
    byOwner.set(node.ownerSessionId, [...(byOwner.get(node.ownerSessionId) ?? []), node]);
  const seen = new Set([sessionId]);
  let total: UsageTotals | undefined;
  for (let frontier = [sessionId]; frontier.length > 0;) {
    const next: string[] = [];
    for (const owner of frontier)
      for (const child of byOwner.get(owner) ?? []) {
        if (seen.has(child.sessionId)) continue;
        seen.add(child.sessionId);
        total = addUsage(total, child.usage);
        next.push(child.sessionId);
      }
    frontier = next;
  }
  return total;
}

/** A node's own usage plus all of its descendants'. */
export function treeUsage(nodes: readonly UsageNode[], node: UsageNode): UsageTotals | undefined {
  return addUsage(node.usage, descendantUsage(nodes, node.sessionId));
}
