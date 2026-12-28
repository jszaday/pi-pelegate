// Which agents are Claude Code children, for the messages that differ for them.

import type { AgentState } from "../../ports/records.ts";
import type { MailboxEntry, MailboxId, MailboxStore } from "../../ports/store.ts";

/** The labels of a scope's agents that ran on Claude Code. */
export const claudeLabels = (
  store: Pick<MailboxStore, "hasClaudeFiles">,
  world: { scope: readonly MailboxEntry[] },
): Set<string> =>
  new Set(
    world.scope
      .filter(({ mailbox, state }) => ranOnClaude(store, mailbox, state))
      .map(({ state }) => state.label),
  );

/** By the harness in the state, else by the files a Claude Code child writes: 0.5.0 stored no harness. */
export const ranOnClaude = (
  store: Pick<MailboxStore, "hasClaudeFiles">,
  mailbox: MailboxId,
  state: AgentState | undefined,
): boolean => state?.childHarness === "claude" || store.hasClaudeFiles(mailbox);
