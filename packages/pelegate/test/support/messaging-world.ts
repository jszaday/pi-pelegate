// Builders for the messaging tests: agents with mailboxes in the service world, and child-to-owner
// records written straight into them. Kept apart from service-harness.ts, which holds only what
// two or more services share.

import assert from "node:assert/strict";
import type {
  AgentLifecycle,
  AgentState,
  AskRecord,
  OwnerMessageRecord,
  RequestRecord,
  ResultRecord,
  StoredRecord,
} from "../../src/ports/records.ts";
import type { MailboxId } from "../../src/ports/store.ts";
import { OWNER_SESSION_ID, type ServiceWorld } from "./service-harness.ts";
import { agentState, RUN_ID } from "./store-fixtures.ts";

export interface TestAgent {
  label: string;
  mailbox: MailboxId;
  requestId: string;
  runId: string;
}

export interface AddAgentOptions {
  lifecycle?: AgentLifecycle;
  state?: Partial<AgentState>;
  /** Write the request record (default true). */
  withRequest?: boolean;
}

/** Claims a mailbox, writes the agent's state and (by default) its request record. */
export async function addAgent(
  w: ServiceWorld,
  label: string,
  options: AddAgentOptions = {},
): Promise<TestAgent> {
  const mailbox = w.store.locate(w.identity.scopeId, label);
  w.store.claim(mailbox)();
  const requestId = w.ids.uuid();
  const state: AgentState = agentState({
    label,
    scopeId: w.identity.scopeId,
    ownerSessionId: OWNER_SESSION_ID,
    runId: RUN_ID,
    lifecycle: options.lifecycle ?? "running",
    activeRequestId: requestId,
    updatedAt: w.clock.now(),
    ...options.state,
  });
  w.store.writeState(mailbox, state);
  if (options.withRequest !== false) {
    const request: RequestRecord = {
      version: 1,
      id: state.activeRequestId ?? requestId,
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      scopeId: state.scopeId,
      label,
      createdAt: w.clock.now(),
      kind: "request",
      text: `task for ${label}`,
    };
    await w.store.append(mailbox, "request", request);
  }
  return { label, mailbox, requestId: state.activeRequestId ?? requestId, runId: state.runId };
}

function envelope(w: ServiceWorld, agent: TestAgent) {
  return {
    version: 1 as const,
    id: w.ids.uuid(),
    runId: agent.runId,
    ownerSessionId: OWNER_SESSION_ID,
    scopeId: w.identity.scopeId,
    label: agent.label,
    createdAt: w.clock.now(),
  };
}

export async function writeResult(
  w: ServiceWorld,
  agent: TestAgent,
  patch: Partial<ResultRecord> = {},
): Promise<StoredRecord<"result">> {
  const record: ResultRecord = {
    ...envelope(w, agent),
    kind: "result",
    requestId: agent.requestId,
    piSessionId: "child-session",
    outcome: "completed",
    text: `answer from ${agent.label}`,
    completedAt: w.clock.now(),
    ...patch,
  };
  const stored = await w.store.append(agent.mailbox, "result", record);
  // Else the store dropped it (#479) and the test would go on with a record it never wrote.
  assert.equal(stored.record.id, record.id, "pass a new requestId for a further result");
  return stored;
}

export async function writeAsk(
  w: ServiceWorld,
  agent: TestAgent,
  patch: Partial<AskRecord> = {},
): Promise<StoredRecord<"ask">> {
  const record: AskRecord = {
    ...envelope(w, agent),
    kind: "ask",
    requestId: agent.requestId,
    piSessionId: "child-session",
    question: `question from ${agent.label}`,
    ...patch,
  };
  return await w.store.append(agent.mailbox, "ask", record);
}

export async function writeOwnerMessage(
  w: ServiceWorld,
  agent: TestAgent,
  patch: Partial<OwnerMessageRecord> = {},
): Promise<StoredRecord<"ownerMessage">> {
  const record: OwnerMessageRecord = {
    ...envelope(w, agent),
    kind: "ownerMessage",
    requestId: agent.requestId,
    piSessionId: "child-session",
    text: `note from ${agent.label}`,
    ...patch,
  };
  return await w.store.append(agent.mailbox, "ownerMessage", record);
}

/** Moves the fake clock past the store's polling interval, so every watcher notices a change. */
export function pollWatchers(w: ServiceWorld): void {
  w.clock.advance(w.settings.mailbox.watchFallbackPollMs);
}
