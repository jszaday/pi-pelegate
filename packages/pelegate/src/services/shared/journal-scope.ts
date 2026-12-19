// Which journal notices a consumer of one scope reads (#343, docs/design-mailbox-journal.md
// sections 5.1 and 6, step 5). A notice carries a short digest of its mailbox's scope when the
// writing store knew it (the scope of the mailbox's state, learned from its `state.json` or the
// scope index); the follower passes them on per mailbox (`ChangedMailbox.scopes`). Both consumers
// decide what is theirs by that same state scope, so a mailbox named only with another scope's
// digest is one they would not read anyway. The status tracker and the owner watcher both filter
// through here.

import type { ChangedMailbox } from "../../ports/journal-follower.ts";

/**
 * False only when every notice for the mailbox named a scope digest and none was `ownDigest`. A
 * notice with no digest (a scope the writing store did not know, or a notice the reader did not trust) may be
 * any scope's, so it keeps the mailbox; a digest two scopes share keeps it too, at the cost of a read.
 */
export function mayConcernScope(
  changed: Pick<ChangedMailbox, "scopes" | "unscoped">,
  ownDigest: string,
): boolean {
  return changed.unscoped || changed.scopes.includes(ownDigest);
}
