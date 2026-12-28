// Test helpers for the status, recovery and inspection services: a fake SessionReader and a
// builder that launches one agent the way delegation leaves it (mailbox, request, state, hc
// terminal with the pelegate.* labels).

import type { HcTerminal } from "../../src/ports/hc.ts";
import type { AgentLifecycle, AgentState, RequestRecord } from "../../src/ports/records.ts";
import type {
  MailboxId,
  SessionFileInfo,
  SessionReader,
  Transcript,
} from "../../src/ports/store.ts";
import { agentLabels } from "../../src/services/shared/hc-labels.ts";
import type { ServiceWorld } from "./service-harness.ts";
import { waitFor } from "./wait.ts";

/** SessionReader over maps the test fills. */
export class FakeSessions implements SessionReader {
  readonly files = new Map<string, SessionFileInfo>();
  readonly transcripts = new Map<string, Transcript>();
  readonly located: string[] = [];
  failWith: Error | undefined;

  add(path: string, patch: Partial<SessionFileInfo> = {}): SessionFileInfo {
    const info: SessionFileInfo = {
      path,
      sessionId: `session-of-${path}`,
      cwd: "/work",
      retired: false,
      ...patch,
    };
    this.files.set(path, info);
    return info;
  }

  async locate(
    ref: { path: string } | { sessionId: string },
  ): Promise<SessionFileInfo | undefined> {
    if (this.failWith) throw this.failWith;
    if ("path" in ref) {
      this.located.push(ref.path);
      return this.files.get(ref.path);
    }
    this.located.push(ref.sessionId);
    return [...this.files.values()].find((f) => f.sessionId === ref.sessionId);
  }

  async read(path: string): Promise<Transcript> {
    if (this.failWith) throw this.failWith;
    const found = this.transcripts.get(path);
    if (!found) throw new Error(`FakeSessions: no transcript for ${path}`);
    return found;
  }
}

export interface LaunchOptions {
  label?: string;
  lifecycle?: AgentLifecycle;
  /** Session id of the owner that launched it; defaults to the world's owner. */
  ownerSessionId?: string;
  scopeId?: string;
  coreId?: string;
  /** Default true: write a request record and name it as the active request. */
  withRequest?: boolean;
  /** Mark the request processed by the child (the child accepted it). Default true. */
  childAccepted?: boolean;
  /** Create the hc terminal. Default true. */
  withTerminal?: boolean;
  /** Record the terminal id in the state, as the child does once it holds its claim. */
  recordTerminal?: boolean;
  /** Extra labels on the terminal. */
  labels?: Record<string, string>;
  /** Terminal's `parent`. */
  parent?: string;
  state?: Partial<AgentState>;
}

export interface Launched {
  label: string;
  runId: string;
  mailbox: MailboxId;
  requestId?: string;
  term?: HcTerminal;
  state: AgentState;
}

/** Leaves one agent in the world as delegation + the child would. */
export async function launchAgent(w: ServiceWorld, options: LaunchOptions = {}): Promise<Launched> {
  const label = options.label ?? "worker";
  const ownerSessionId = options.ownerSessionId ?? w.identity.sessionId;
  const scopeId = options.scopeId ?? w.identity.scopeId;
  const runId = w.ids.uuid();
  const mailbox = w.store.locate(scopeId, label);
  w.store.claim(mailbox)();
  let requestId: string | undefined;
  if (options.withRequest !== false) {
    requestId = w.ids.uuid();
    const request: RequestRecord = {
      version: 1,
      id: requestId,
      runId,
      ownerSessionId,
      scopeId,
      label,
      createdAt: w.clock.now(),
      kind: "request",
      text: `do the thing for ${label}\nsecond line`,
    };
    await w.store.append(mailbox, "request", request);
    if (options.childAccepted !== false) await w.store.markProcessed(mailbox, "child", requestId);
  }
  let term: HcTerminal | undefined;
  if (options.withTerminal !== false) {
    term = await w.hc.run({
      argv: ["pi"],
      cwd: "/work",
      env: {},
      labels: {
        ...agentLabels({ runId, ownerSessionId, scopeId, label }),
        ...options.labels,
      },
      ...(options.parent !== undefined ? { parent: options.parent } : {}),
      outlive_parent: true,
      no_notify: true,
    });
  }
  const state: AgentState = {
    version: 1,
    runId,
    ownerSessionId,
    scopeId,
    label,
    ...(term && options.recordTerminal !== false ? { terminalId: term.address } : {}),
    coreId: options.coreId ?? "fake-core",
    piSessionId: `child-${label}`,
    definition: "scout",
    cwd: "/work",
    depth: 1,
    lifecycle: options.lifecycle ?? "running",
    ...(requestId !== undefined ? { activeRequestId: requestId } : {}),
    lastActivityAt: w.clock.now(),
    updatedAt: w.clock.now(),
    ...options.state,
  };
  w.store.writeState(mailbox, state);
  return {
    label,
    runId,
    mailbox,
    ...(requestId ? { requestId } : {}),
    ...(term ? { term } : {}),
    state,
  };
}

/** A terminal that has exited, as an owner's whose process is over (#26): the parent of its children. */
export async function goneTerminal(w: ServiceWorld): Promise<string> {
  const request = {
    argv: ["pi"],
    cwd: "/work",
    env: {},
    labels: {},
    no_notify: true,
  };
  const terminal = await w.hc.run({ ...request, outlive_parent: true });
  w.hc.exit(terminal.address);
  return terminal.address;
}

/**
 * Waits, in real time, for a condition that depends on a store write that had to queue behind
 * another writer's: a contended mailbox lock is retried on a real timer. Throws, naming the
 * condition, if it still does not hold after the hang guard.
 */
export async function settleUntil(done: () => boolean, hangGuardMs?: number): Promise<void> {
  await waitFor(done, { what: String(done), hangGuardMs, intervalMs: 1 });
}

/**
 * Collects the process's unhandled rejections for the length of a test, so a fire-and-forget
 * promise that leaks one fails it explicitly (read `.seen` after `settle()`).
 */
export function trackUnhandledRejections(t: { after(fn: () => unknown): void }): {
  seen: unknown[];
} {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => void seen.push(reason);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  return { seen };
}

/** Lets promise callbacks (hc items, guarded background work) run. */
export async function settle(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}
