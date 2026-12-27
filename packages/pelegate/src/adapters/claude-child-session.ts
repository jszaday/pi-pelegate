// ChildSession over Claude Code. The child runtime lives in the `pelegate mcp` process; Claude
// Code itself is reached only through the two file queues in claude-queue.ts and the hooks that
// read and write them (docs/cli.md, "Claude Code as a delegated child").
//
// Decisions:
// - `sendUserMessage` queues the text with its InjectMode and returns once it is durable. Claude
//   Code receives it when `hook rewake` prints it, or, when the turn is about to end, as the Stop
//   hook's block decision (`hook stop`); the mode does not change how.
// - An owner's interrupt needs nothing special to be continued: the hook armed when the turn started
//   is normally still waiting, so the continuation is queued like any other text. Where none waits,
//   the server tells the owner that the text was not read (cli/child-mcp.ts).
// - `isIdle` is true from construction (a fresh Claude Code session waits for input) until the
//   first injection, false from every injection until the next settle event. Claude Code reports
//   no other state, so a text that reaches a session that is mid-turn leaves it non-idle.
// - Each event in the settled queue is one `onSettled` with `aborted` false: Claude Code's Stop
//   hook does not run on a user interrupt, so an interrupted turn writes no event. `abort()`, which
//   the runtime calls when the owner interrupts a non-idle session (after hc has sent the terminal
//   its interrupt), reports that turn itself as one `onSettled({ aborted: true })` and records the
//   turn as ended. A turn whose settle
//   is already queued is not one: `abort()` delivers that settle and reports no aborted one, so the
//   runtime sends the text as the next turn, as for a run that ends with an interrupt pending. Not
//   for a queued settle of an earlier request, which sends nothing: the aborted one follows it.
// - A settle event is
//   removed once the listeners finished with it and remembered by name, so a failed removal is not
//   replayed.
// - A listener may return a promise (ports/runtime.ts `onSettled`): the event stays on disk until it
//   resolves, so a server that dies meanwhile reads it again (#453). Until then no further event is
//   handed out, which keeps the order of turns. So the event of a run that ended with an
//   interrupt's text unsent stays until a restart can no longer lose that run's result.
// - A settle listener that throws, or resolves `false`, leaves its event in the queue. It is retried
//   as `retry` says (MAX_SETTLE_ATTEMPTS polls without it), after which the event is dropped with an
//   error (a deterministic failure must not loop forever). Later events wait for it. Delivery is
//   at-least-once; the event's id (the UUID in its file name) lets the runtime tell a repeat.
// - `open()` drops nothing: entries left by an earlier process stay queued, and a record that the
//   runtime injects again is not queued twice. Settled events are kept too. If Claude Code
//   restarts the MCP server mid-session, a Stop hook may have written a settle in the gap; that turn
//   really ended, so it is delivered. So is an event the previous process had not finished with, or
//   could not remove; the runtime recognizes one it already wrote a record for.
// - What Claude Code does not tell the MCP server is reported as unknown: no session file, usage,
//   context usage or model, so none is published and the owner's model check cannot run.

import type {
  Clock,
  ChildSession,
  InjectMode,
  KeptSettle,
  Logger,
  SettledInfo,
  TimerHandle,
  Unsubscribe,
} from "../ports/runtime.ts";
import type { ContextUsage } from "../ports/runtime.ts";
import type { ClaudeQueues } from "./claude-queue.ts";

/** How often the settled queue is read. */
const SETTLED_POLL_MS = 250; // pelegate-protocol: settle latency bound, not a setting
/** How many polls a throwing settle listener may fail on one event before it is dropped. */
const MAX_SETTLE_ATTEMPTS = 5; // pelegate-protocol: bounds retries of a deterministic listener failure

export interface ClaudeChildSessionOptions {
  /** The Claude Code session id this child was launched with (`--session-id`). */
  sessionId: string;
  queues: ClaudeQueues;
  clock: Clock;
  logger: Logger;
  /** A delegating child's wake: called once by `open` to put back what dead hooks had claimed. */
  takeOver?(): void;
  /** False while the listener that keeps the result is not there yet; events then stay queued. */
  ready?(): boolean;
  /**
   * How a settle that could not be handled is retried: not before `delayMs`, and `attempts` times
   * in all. Absent: at the next poll, MAX_SETTLE_ATTEMPTS times.
   */
  retry?(): { delayMs: number; attempts: number };
  /** True while the hooks say a turn runs, including one this session did not start (a child report). */
  turnRunning?(): boolean;
  /** Records the running turn as ended, for an interrupted one that no hook will record. */
  endTurn?(): void;
}

export class ClaudeChildSession implements ChildSession {
  readonly #o: ClaudeChildSessionOptions;
  readonly #listeners = new Set<(info: SettledInfo, kept?: KeptSettle) => unknown>();
  readonly #seen = new Set<string>();
  readonly #attempts = new Map<string, number>();
  /** An event's listeners have not finished; no event is handed out meanwhile. */
  #handling = false;
  /** No event is handed out before this: the last one failed. */
  #retryAt = 0;
  #idle = true;
  #settledAt: number | undefined;
  #timer: TimerHandle | undefined;

  constructor(options: ClaudeChildSessionOptions) {
    this.#o = options;
  }

  /** Takes the queues over (nothing queued is dropped) and starts reading settle events. Idempotent. */
  open(): void {
    if (this.#timer) return;
    this.#o.takeOver?.();
    this.#timer = this.#o.clock.setInterval(() => this.poll(), SETTLED_POLL_MS);
  }

  /** Stops reading settle events. */
  dispose(): void {
    this.#timer?.cancel();
    this.#timer = undefined;
    this.#listeners.clear();
  }

  /** Reads the settled queue now. Failures are logged and retried by the next poll. */
  poll(): void {
    this.#readSettled();
  }

  /** The request of each settle handed to the listeners; undefined where an event names none. */
  #readSettled(): (string | undefined)[] {
    const delivered: (string | undefined)[] = [];
    if (this.#listeners.size === 0 || this.#handling || this.#o.ready?.() === false)
      return delivered;
    if (this.#o.clock.now() < this.#retryAt) return delivered;
    try {
      for (const { name, value } of this.#o.queues.settled.list()) {
        if (this.#seen.has(name)) {
          this.#remove(name);
          continue;
        }
        const kept: KeptSettle = {
          id: name.slice(name.indexOf("-") + 1, name.lastIndexOf(".")),
          ...(value.requestId !== undefined ? { requestId: value.requestId } : {}),
        };
        const info: SettledInfo = {
          aborted: false,
          ...(value.finalText !== undefined ? { finalText: value.finalText } : {}),
        };
        delivered.push(value.requestId);
        this.#idle = true;
        this.#settledAt = value.at;
        let threw = false;
        const waits: PromiseLike<unknown>[] = [];
        for (const listener of this.#listeners) {
          try {
            const returned = listener(info, kept);
            if (returned instanceof Promise) waits.push(returned);
          } catch (error) {
            threw = true;
            this.#o.logger.error("claude-child-session: a settle listener threw", {
              name,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (waits.length > 0) {
          this.#handling = true;
          void Promise.all(waits).then((results) => {
            this.#handling = false;
            // The next event is taken at once; a failed one waits for the next poll.
            if (this.#conclude(name, threw || results.includes(false))) this.poll();
          });
          return delivered;
        }
        // A kept event is retried before any later one.
        if (!this.#conclude(name, threw)) return delivered;
      }
    } catch (error) {
      this.#o.logger.warn("claude-child-session: could not read the settled queue", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return delivered;
  }

  /** Removes a handled event, or keeps a failed one for a retry; false when it is kept. */
  #conclude(name: string, failed: boolean): boolean {
    const attempts = (this.#attempts.get(name) ?? 0) + 1;
    const retry = failed ? this.#o.retry?.() : undefined;
    if (failed && attempts < (retry?.attempts ?? MAX_SETTLE_ATTEMPTS)) {
      this.#attempts.set(name, attempts);
      this.#retryAt = this.#o.clock.now() + (retry?.delayMs ?? 0);
      return false;
    }
    if (failed)
      this.#o.logger.error(
        "claude-child-session: dropping a settle event its listener could not handle; the turn's result may be missing. Action: check that the mailbox directory is writable, then ask the child again.",
        { name, attempts },
      );
    this.#attempts.delete(name);
    this.#seen.add(name);
    this.#remove(name);
    return true;
  }

  #remove(name: string): void {
    try {
      this.#o.queues.settled.remove(name);
    } catch (error) {
      this.#o.logger.warn("claude-child-session: could not remove a settled event", {
        name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  sendUserMessage(text: string, mode: InjectMode, id?: string): void {
    // After a restart the runtime injects some records again; one still queued or in flight is
    // enough. By record, not by text: two steers may well say the same.
    // Only a match suppresses: `has` also answers yes for an entry it cannot read, and that one may
    // be another record. A repeat is better than a lost text.
    let queued = false;
    if (id !== undefined) this.#o.queues.injections.has((entry) => (queued ||= entry.id === id));
    if (!queued)
      this.#o.queues.injections.append({
        text,
        mode,
        at: this.#o.clock.now(),
        ...(id === undefined ? {} : { id }),
      });
    this.#idle = false;
  }

  /**
   * The owner interrupted a turn. Claude Code's Stop hook does not run on an interrupt, so no settle
   * will come from it: report the aborted settle here, which makes the runtime send its
   * continuation text. If the interrupt did not land, the turn goes on, takes that text in (as a
   * block decision if it is about to stop) and its Stop settle is handled as any other.
   *
   * A settle already queued is delivered in place of the aborted one: that turn ended by itself. A
   * turn still marked as running is a later one, which the interrupt stopped, so it is recorded as
   * ended. That needs the settle to be the next event handed out; behind an earlier one, the aborted
   * settle is reported after all.
   */
  abort(): void {
    if (this.isIdle()) return; // the port contract: a no-op when idle, which also dedupes a repeat
    if (this.#readSettled().some((requestId) => this.#isCurrent(requestId))) {
      if (this.#o.turnRunning?.() === true) this.#endTurn();
      return;
    }
    this.#idle = true;
    this.#settledAt = undefined; // no turn end was recorded for this settle
    this.#endTurn();
    const info: SettledInfo = { aborted: true };
    for (const listener of this.#listeners) {
      try {
        listener(info);
      } catch (error) {
        this.#o.logger.error("claude-child-session: a settle listener threw on abort", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Whether a settle of `requestId` is of the open request. One of an earlier request is only
   * reported to the owner, so it cannot stand for the interrupted turn.
   */
  #isCurrent(requestId: string | undefined): boolean {
    if (requestId === undefined) return true;
    try {
      return requestId === this.#o.queues.marks.currentRequest();
    } catch {
      return false; // the aborted settle sends the text either way
    }
  }

  #endTurn(): void {
    try {
      this.#o.endTurn?.();
    } catch (error) {
      this.#o.logger.warn(
        "claude-child-session: could not record the interrupted turn as ended. Action: check that the mailbox directory is writable.",
        { error: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  isIdle(): boolean {
    return this.#idle && this.#o.turnRunning?.() !== true;
  }

  /** When the turn of the settle last handed to the listeners ended; undefined for an interrupt. */
  settledAt(): number | undefined {
    return this.#settledAt;
  }

  onSettled(listener: (info: SettledInfo, kept?: KeptSettle) => unknown): Unsubscribe {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  keptSettle(requestId: string): boolean {
    return this.#o.queues.settled.has(
      (event) => event.requestId === undefined || event.requestId === requestId,
    );
  }

  sessionId(): string {
    return this.#o.sessionId;
  }

  // TODO(#74): P3. The MCP server is not told the transcript path, usage,
  // context usage or model. Current behavior: all four are unknown, so the owner sees no usage and
  // no model echo, and the startup model assertion is skipped. The Stop payload carries
  // `transcript_path`; a later change can read usage from it.
  sessionFile(): string | undefined {
    return undefined;
  }
  contextUsage(): ContextUsage | undefined {
    return undefined;
  }
  model(): { id: string; thinking?: string } | undefined {
    return undefined;
  }

  // TODO(#75): P3. The context-retired marker has no Claude Code
  // equivalent here. Current behavior: no-op; retirement is not wired for Claude children.
  appendEntry(_customType: string, _data: unknown): void {}
}
