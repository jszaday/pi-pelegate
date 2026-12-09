// The Notifier a Claude Code owner's MCP server hands to the owner services in place of pi's. An
// MCP server cannot start a turn, so each OwnerNotice becomes a file in the owner's wake queue and
// `pelegate hook rewake` (an asyncRewake hook, docs/cli.md, "Claude Code as an owner") prints the
// queued text to stderr and exits 2, which is what wakes Claude Code.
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

import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Notifier, OwnerNotice } from "../ports/runtime.ts";
import { realpathAllowingMissing } from "../store/fs-atomic.ts";
import { FileQueue } from "./claude-queue.ts";

/** One owner notice waiting for `hook rewake` to print it. */
export interface OwnerWakeRecord {
  /** The model-visible text of the notice. */
  text: string;
  /** False for a notice that must not wake an idle owner on its own. */
  wake: boolean;
  /** The notice kind (`result`, `ask`, ...), kept for diagnosis. */
  kind: string;
  /** `Clock.now()` when it was queued. */
  at: number;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseOwnerWake(raw: unknown): OwnerWakeRecord | undefined {
  if (!isObject(raw)) return undefined;
  const { text, wake, kind, at } = raw;
  if (typeof text !== "string" || typeof wake !== "boolean") return undefined;
  if (typeof kind !== "string" || typeof at !== "number") return undefined;
  return { text, wake, kind, at };
}

// TODO(owner-wake-gc): the queue directory of a key that never returns (a session outside hc, or a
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
        `pelegate could not queue an owner notice for the wake hook: ${cause} Action: check that the data root's owner-wake directory is writable and has space; the notice stays in its mailbox and is retried.`,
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
