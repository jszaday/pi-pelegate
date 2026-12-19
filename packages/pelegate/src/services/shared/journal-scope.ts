// Which journal notices a consumer of one scope reads (#343, docs/design-mailbox-journal.md
// sections 5.1 and 6, step 5). Every notice carries a short digest of its writer's scope when the
// writer knew it; the follower passes them on per mailbox (`ChangedMailbox.scopes`). A mailbox's
// directory name hashes its scope, so a mailbox named only with another scope's digest is not
// this scope's, and reading it would find nothing. The status tracker and the owner watcher both
// filter through here.

import type { ChangedMailbox } from "../../ports/journal-follower.ts";

/**
 * False only when every notice for the mailbox named a scope digest and none was `ownDigest`. A
 * notice with no digest (an unknown writer's scope, or a notice the reader did not trust) may be
 * any scope's, so it keeps the mailbox; a digest two scopes share keeps it too, at the cost of a read.
 */
export function mayConcernScope(
  changed: Pick<ChangedMailbox, "scopes" | "unscoped">,
  ownDigest: string,
): boolean {
  return changed.unscoped || changed.scopes.includes(ownDigest);
}
