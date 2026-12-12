// The stop fence as seen from inside a fenced agent (shared/reap.ts sets it): this process is a
// child whose own mailbox state carries `stoppingAt`, so its owner is stopping it and its subtree.

import type { SelfIdentity } from "../../ports/runtime.ts";
import type { MailboxStore } from "../../ports/store.ts";

/** True when this process is a child its owner is stopping. An unreadable state counts as not. */
export function isFenced(
  store: Pick<MailboxStore, "readState">,
  identity: Pick<SelfIdentity, "child">,
): boolean {
  const child = identity.child;
  if (!child) return false;
  try {
    const state = store.readState(child.mailbox);
    return state?.runId === child.runId && state.stoppingAt !== undefined;
  } catch {
    return false;
  }
}
