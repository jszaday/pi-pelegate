// The Notifier a Claude Code owner's MCP server hands to the owner services in place of pi's. An
// MCP server cannot start a turn, so each OwnerNotice becomes a file in the owner's wake queue and
// `pelegate hook rewake` (an asyncRewake hook, docs/cli.md, "Claude Code as an owner") prints the
// queued text to stderr and exits 2, which is what wakes Claude Code.
//
// A delegated child that has children of its own uses the same notifier over a second queue in its
// mailbox (`openChildWake`, #76).
//
// Decisions:
// - The queue is `<dataRoot>/owner-wake/<sha256 of the queue key>/`, written with the same atomic
//   queue primitive as a child's injections. The key (`ownerWakeKey`) is the hc terminal id when
//   the owner runs inside one, else the session id: Claude Code's `/clear` gives the hook a new
//   session id while the MCP server keeps the one it was spawned with, and only the terminal is
//   common to both. The key is hashed because it comes from the environment and must not be able to
//   name a path; the directory is checked to sit directly under the real `owner-wake` root.
// - `onDelivered` is called only after the file is durable (written, fsynced, renamed, directory
//   synced), so the owner watcher marks a mailbox record processed only once the text cannot be
//   lost. A failed write calls `onFailed` (the watcher keeps the record and retries); with no
//   `onFailed` to call it throws, as the Notifier contract says a rejected call does.
// - A notice with `wake: false` is queued like any other and carries `wake: false`; the reader
//   delivers it with the next waking notice but does not wake Claude for it alone (a Claude turn
//   costs more than a pi follow-up, and pi shows such a notice only when the owner next runs too).
//   A delegated child differs while a delivery's size bound has left a backlog (`claude-backlog`,
//   cli/child-hook.ts): such a report is then delivered, and holds the result, without a waking one.
//   A text is "due" when it wakes or a backlog is left; every injection wakes.

import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Clock, Logger, Notifier, OwnerNotice } from "../ports/runtime.ts";
import { realpathAllowingMissing } from "../store/fs-atomic.ts";
import {
  FileQueue,
  parseOwnerWake,
  type ClaudeQueues,
  type OwnerWakeRecord,
} from "./claude-queue.ts";

export { parseOwnerWake, type OwnerWakeRecord };

// TODO(#78): the queue directory of a key that never returns (a session outside hc, or a
// terminal that is gone; any undelivered entries in it) stays under `owner-wake/`. Current behavior: nothing collects it.
const WAKE_ROOT = "owner-wake";

/**
 * The key naming an owner's wake queue, shared by the MCP server (writer) and `hook rewake`
 * (reader). Inside an hc terminal it is the terminal, which survives `/clear`; outside one it is
 * the session id, so a `/clear` there still strands notices (documented in docs/cli.md).
 */
export function ownerWakeKey(who: {
  sessionId: string;
  terminalId?: string;
  /** The hc endpoint (socket path): terminal ids repeat across cores sharing a data root. */
  hcEndpoint?: string;
}): string {
  return who.terminalId !== undefined
    ? `terminal:${who.hcEndpoint ?? ""}:${who.terminalId}`
    : `session:${who.sessionId}`;
}

/** The wake queue named by `key` (see `ownerWakeKey`) under `dataRoot`; created on first write. */
export function openOwnerWakeQueue(
  dataRoot: string,
  key: string,
  warn?: (message: string) => void,
): FileQueue<OwnerWakeRecord> {
  const root = join(dataRoot, WAKE_ROOT);
  const directory = join(root, createHash("sha256").update(key).digest("hex"));
  const expected = join(realpathAllowingMissing(dataRoot), WAKE_ROOT);
  if (realpathAllowingMissing(root) !== expected)
    throw new Error(
      `The owner wake root ${root} resolves outside the data root (${expected}), so no owner wake queue is opened there. Action: remove the link or directory at ${root}, then restart the pelegate MCP server.`,
    );
  return new FileQueue({
    directory,
    parse: parseOwnerWake,
    anchor: dataRoot,
    ...(warn ? { warn } : {}),
  });
}

export interface ClaudeOwnerNotifierOptions {
  queue: Pick<FileQueue<OwnerWakeRecord>, "append">;
  now(): number;
  /** The queue's directory as a failure message names it. */
  where?: string;
  /** Where `alert` goes (stderr in the CLI). */
  alert(text: string, level: "info" | "warning" | "error"): void;
}

export class ClaudeOwnerNotifier implements Notifier {
  readonly #o: ClaudeOwnerNotifierOptions;

  constructor(options: ClaudeOwnerNotifierOptions) {
    this.#o = options;
  }

  deliver(
    notice: OwnerNotice,
    onDelivered?: () => void,
    onFailed?: (error: unknown) => void,
  ): void {
    try {
      this.#o.queue.append({
        text: notice.content,
        wake: notice.wake !== false,
        kind: notice.kind,
        at: this.#o.now(),
      });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      const failure = new Error(
        `pelegate could not queue an owner notice for the wake hook: ${cause} Action: check that ${this.#o.where ?? "the data root's owner-wake directory"} is writable and has space; the notice stays in its mailbox and is retried.`,
        { cause: error },
      );
      if (onFailed === undefined) throw failure;
      onFailed(failure);
      return;
    }
    onDelivered?.();
  }

  alert(text: string, level: "info" | "warning" | "error"): void {
    this.#o.alert(text, level);
  }
}

/** The wake side of a delegated child that has children of its own. */
export interface ChildWake {
  /** Receives the notices of this child's own children; OwnerSide wraps it in its CoalescingNotifier. */
  notifier: Notifier;
  /** Called once when a new MCP server process takes the queues over: nothing is cleared. */
  takeOver(): void;
  /** True while a turn that ended at settledAt must not become this child's result: a due text is queued, claimed or in flight, or a later turn has started. */
  mustHold(settledAt: number | undefined): boolean;
  /** When the oldest due text still pending was queued; undefined when none is. */
  pendingSince(): number | undefined;
  /** How many texts are pending, counted as for `pendingSince`. */
  pendingCount(): number;
  /** Tells the hooks, through a file, whether this child is idle with its result held for its children. */
  noteWaiting(waiting: boolean): void;
  /** True from a recorded turn start until the turn is recorded as ended. */
  turnRunning(): boolean;
  dispose(): void;
}

export interface ChildWakeInput {
  queues: ClaudeQueues;
  dataRoot: string;
  mailbox: string;
  clock: Clock;
  logger: Logger;
  alert(text: string, level: "info" | "warning" | "error"): void;
}

export type OpenChildWake = (input: ChildWakeInput) => ChildWake;

export const openChildWake: OpenChildWake = ({ queues, clock, logger, alert }) => {
  /** A report the child is still owed: one that wakes, or any one a full delivery left behind. */
  const owed = (report: { wake: boolean }) => report.wake || queues.marks.backlog();
  const pending = () => {
    let oldest: number | undefined;
    // A queue that moves is scanned again, so an entry may be seen twice: keyed, not counted.
    const texts = new Set<string>();
    // Never a match, so that the scan visits every entry.
    const note = (at: number, key: string) => {
      oldest = Math.min(oldest ?? at, at);
      texts.add(key);
      return false;
    };
    // An entry that cannot be read is as old as anything: its queue time is unknown.
    let unread = 0;
    const unreadable = () => void note(0, `unreadable ${unread++}`);
    queues.reports.has(
      (report) => owed(report) && note(report.at, `${report.at} ${report.text}`),
      unreadable,
    );
    queues.injections.has(
      (injection) => note(injection.at, `${injection.at} ${injection.text}`),
      unreadable,
    );
    return { oldest, count: texts.size };
  };
  return {
    notifier: new ClaudeOwnerNotifier({
      queue: queues.reports,
      now: () => clock.now(),
      where: `this agent's mailbox directory ${queues.reports.directory}`,
      alert,
    }),
    takeOver() {
      queues.injections.recoverClaims();
      queues.reports.recoverClaims();
    },
    mustHold(settledAt) {
      // The queues first: `hook prompt` records the turn start before it deletes an entry.
      if (queues.reports.has(owed) || queues.injections.has(() => true)) return true;
      const startedAt = queues.marks.turnStartedAt();
      return settledAt !== undefined && startedAt !== undefined && startedAt > settledAt;
    },
    pendingSince: () => pending().oldest,
    pendingCount: () => pending().count,
    turnRunning: () => queues.marks.turnRunning(),
    noteWaiting(waiting) {
      try {
        queues.marks.setWaiting(waiting);
      } catch (error) {
        logger.warn(
          `pelegate could not record whether this agent is waiting for its agents: ${error instanceof Error ? error.message : String(error)} Action: check that the mailbox directory is writable; if the agent stays idle after its agents finish, ask the owner to steer it.`,
        );
      }
    },
    dispose() {}, // nothing is held open, and the files outlive this process for the hooks
  };
};
