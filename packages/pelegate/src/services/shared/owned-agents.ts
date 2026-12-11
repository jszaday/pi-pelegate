// The agents this owner session launched. A mailbox belongs to the owner session id that launched
// it (amendment R13): after /new or /fork the new session does not adopt earlier children, so
// nothing here ever returns an agent of another owner session id.

import type { MailboxEntry, MailboxIssue, MailboxStore } from "../../ports/store.ts";
import type { SelfIdentity } from "../../ports/runtime.ts";
import type { Outcome } from "../../ports/services.ts";
import { fail, ok } from "./outcome.ts";

export function listOwnedAgents(
  store: Pick<MailboxStore, "scan">,
  identity: Pick<SelfIdentity, "scopeId" | "sessionId">,
): { entries: MailboxEntry[]; issues: MailboxIssue[] } {
  const { entries, issues } = store.scan(identity.scopeId);
  return {
    entries: entries.filter((e) => e.state.ownerSessionId === identity.sessionId),
    issues,
  };
}

export function findOwnedAgent(
  store: Pick<MailboxStore, "scan">,
  identity: Pick<SelfIdentity, "scopeId" | "sessionId">,
  label: string,
): Outcome<MailboxEntry> {
  const entry = listOwnedAgents(store, identity).entries.find((e) => e.state.label === label);
  if (entry) return ok(entry);
  return fail(
    "not_found",
    `No agent labelled "${label}" belongs to this session.`,
    "Call list_agents to see the agents this session started, then retry with one of their labels.",
    { label },
  );
}
