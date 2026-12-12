// The Notifier of a FreeHand owner (docs/cli.md, "FreeHand as an owner"): each notice becomes text
// POSTed to the session's message endpoint, in steer mode, so an idle session starts a turn and a
// busy one reads it at its next model step. The last hop uses FreeHand's own authenticated input
// API on the loopback server the launcher started; nothing is typed into a terminal.
//
// At-least-once, in two paths that feed one ordered pump:
// - An owner notice (`deliver(notice, onDelivered, onFailed)`, from the owner watcher) is held in
//   memory. `onDelivered` is called only after the POST got a 2xx, so the watcher marks the mailbox
//   record processed only then; until then the record stays unprocessed and a restart re-reads it.
// - A peer message (`durable()`) reaches the peer service, which marks the inbox record processed
//   as soon as `deliver` returns and gives no receipt. So that path first writes the text to a
//   durable outbox (the store's atomic queue) and returns; the pump deletes the file after the 2xx.
//   Files left by a launcher that died are re-posted on the next start (`resume`).
// The one duplicate window: the launcher is killed after the 2xx and before the receipt or the
// outbox delete (microseconds, two local file operations). The notice then reaches the model twice,
// each copy carrying its own envelope, and the model reads a repeated relayed notice as a repeat; a
// lost notice would be worse, because nobody would know to ask again.
//
// A failure that retrying can fix (session busy in another window, a 5xx, a refused connection, a
// timeout) is retried with a delay that doubles from `launch.freehandOwnerRetryMinMs` to
// `launch.freehandOwnerRetryMaxMs`, and is reported once per streak with cause and action. One that
// cannot be fixed by retrying (a rejected token, a vanished session) fails the batch's receipts
// (`onFailed`, so the watcher keeps the records), reports it and calls `onFatal` so the launcher can
// stop: the notices stay in their mailboxes and outbox for the next start. A notice with
// `wake: false` waits for a waking one and rides along with it.

import type { Clock, Logger, Notifier, OwnerNotice } from "../ports/runtime.ts";
import { FreehandWebError } from "./freehand-web-client.ts";
import type { FileQueue } from "./claude-queue.ts";

/** One peer message waiting in the outbox for its POST. */
export interface OutboxRecord {
  text: string;
  /** The notice kind, kept for diagnosis. */
  kind: string;
  /** `Clock.now()` when it was queued. */
  at: number;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseOutbox(raw: unknown): OutboxRecord | undefined {
  if (!isObject(raw)) return undefined;
  const { text, kind, at } = raw;
  if (typeof text !== "string" || typeof kind !== "string" || typeof at !== "number")
    return undefined;
  return { text, kind, at };
}

const BACKOFF_FACTOR = 2; // pelegate-protocol: the retry delay doubles up to its maximum

type Level = "info" | "warning" | "error";

export interface FreehandOwnerNotifierOptions {
  /** POSTs one text to the session; rejects (a `FreehandWebError`) unless the server answered 2xx. */
  post(text: string): Promise<unknown>;
  outbox: Pick<FileQueue<OutboxRecord>, "append" | "list" | "remove">;
  clock: Clock;
  logger: Logger;
  /** Where operator-visible text goes (the launcher's terminal). */
  alert(text: string, level: Level): void;
  retryMinMs: number;
  retryMaxMs: number;
  /** A failure that retrying cannot fix: the launcher stops. */
  onFatal?(error: FreehandWebError): void;
}

interface Entry {
  text: string;
  wake: boolean;
  receipt?: { onDelivered?: () => void; onFailed?: (error: unknown) => void };
  /** The outbox file, for a peer message. */
  queued?: string;
}

export class FreehandOwnerNotifier implements Notifier {
  readonly #o: FreehandOwnerNotifierOptions;
  readonly #stop = new AbortController();
  #pending: Entry[] = [];
  #running = false;

  constructor(options: FreehandOwnerNotifierOptions) {
    this.#o = options;
  }

  /** Re-posts what an earlier launcher left in the outbox; call once, before delivering. */
  resume(): void {
    for (const { name, value } of this.#o.outbox.list())
      this.#pending.push({ text: value.text, wake: true, queued: name });
    this.#kick();
  }

  /** Stops posting. Notices not yet posted stay in their mailbox or outbox; no receipt is called for them. */
  close(): void {
    this.#stop.abort();
    this.#pending = [];
  }

  deliver(
    notice: OwnerNotice,
    onDelivered?: () => void,
    onFailed?: (error: unknown) => void,
  ): void {
    if (this.#stop.signal.aborted) return;
    this.#pending.push({
      text: notice.content,
      wake: notice.wake !== false,
      receipt: { ...(onDelivered ? { onDelivered } : {}), ...(onFailed ? { onFailed } : {}) },
    });
    this.#kick();
  }

  alert(text: string, level: Level): void {
    this.#o.alert(text, level);
  }

  /**
   * The Notifier for the peer service: a message is durable before `deliver` returns, because the
   * service marks the inbox record processed then. A failed write throws, as the service expects,
   * and it keeps the record and retries.
   */
  durable(): Notifier {
    return {
      deliver: (notice) => {
        if (this.#stop.signal.aborted) throw new Error("the FreeHand owner is shutting down");
        const queued = this.#o.outbox.append({
          text: notice.content,
          kind: notice.kind,
          at: this.#o.clock.now(),
        });
        this.#pending.push({ text: notice.content, wake: true, queued });
        this.#kick();
      },
      alert: (text, level) => this.#o.alert(text, level),
    };
  }

  #kick(): void {
    if (this.#running) return;
    this.#running = true;
    void this.#pump().finally(() => {
      this.#running = false;
    });
  }

  async #pump(): Promise<void> {
    const { clock, logger } = this.#o;
    let delay = this.#o.retryMinMs;
    let failing = false;
    while (!this.#stop.signal.aborted && this.#pending.some((e) => e.wake)) {
      const batch = this.#pending.slice();
      try {
        await this.#o.post(batch.map((e) => e.text).join("\n\n"));
      } catch (error) {
        if (this.#stop.signal.aborted) return;
        const web = error instanceof FreehandWebError ? error : undefined;
        const cause = error instanceof Error ? error.message : String(error);
        if (web === undefined || web.retryable) {
          if (!failing) {
            failing = true;
            logger.warn("freehand owner: a delivery failed and is retried", { error: cause });
            this.#o.alert(
              `pelegate could not deliver ${batch.length} notice(s) to the FreeHand session: ${cause} The notice(s) are kept and retried every ${this.#o.retryMinMs}-${this.#o.retryMaxMs} ms; none is lost.`,
              "warning",
            );
          }
          try {
            await clock.sleep(delay, this.#stop.signal);
          } catch {
            return;
          }
          delay = Math.min(delay * BACKOFF_FACTOR, this.#o.retryMaxMs);
          continue;
        }
        // Not fixable by retrying: hand the batch back. Mailbox records stay unprocessed and outbox
        // files stay on disk, so the next launcher start delivers them.
        this.#pending = this.#pending.slice(batch.length);
        for (const entry of batch) this.#fail(entry, error);
        logger.error("freehand owner: a delivery was refused and is not retried", {
          status: web.status,
        });
        this.#o.alert(
          `pelegate could not deliver ${batch.length} notice(s) to the FreeHand session: ${cause} They stay in their mailbox or outbox and are delivered by the next \`pelegate freehand\` start.`,
          "error",
        );
        if (this.#o.onFatal === undefined) continue;
        this.close(); // the launcher is stopping; further notices would only fail the same way
        this.#o.onFatal(web);
        return;
      }
      if (failing) {
        failing = false;
        this.#o.alert("pelegate delivered the held notice(s) to the FreeHand session.", "info");
      }
      delay = this.#o.retryMinMs;
      this.#pending = this.#pending.slice(batch.length);
      for (const entry of batch) this.#settle(entry);
    }
  }

  /** After a 2xx: drop the outbox file first, then give the receipt (the processed mark). */
  #settle(entry: Entry): void {
    if (entry.queued !== undefined) {
      try {
        this.#o.outbox.remove(entry.queued);
      } catch (error) {
        this.#o.logger.error("freehand owner: could not remove a delivered outbox file", {
          error: error instanceof Error ? error.message : String(error),
        });
        this.#o.alert(
          `pelegate delivered a peer message but could not remove its outbox file: ${error instanceof Error ? error.message : String(error)} Action: check that the data root's freehand-owner directory is writable; the message may be shown to the model once more after a restart.`,
          "warning",
        );
      }
    }
    try {
      entry.receipt?.onDelivered?.();
    } catch (error) {
      this.#o.logger.error("freehand owner: a delivery receipt handler threw", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #fail(entry: Entry, error: unknown): void {
    try {
      entry.receipt?.onFailed?.(error);
    } catch (thrown) {
      this.#o.logger.error("freehand owner: a delivery failure handler threw", {
        error: thrown instanceof Error ? thrown.message : String(thrown),
      });
    }
  }
}
