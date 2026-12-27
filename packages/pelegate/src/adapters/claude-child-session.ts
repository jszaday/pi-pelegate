// ChildSession over Claude Code. The child runtime lives in the `pelegate mcp` process; Claude
// Code itself is reached only through the two file queues in claude-queue.ts and the hooks that
// read and write them (docs/cli.md, "Claude Code as a delegated child").
//
// Decisions:
// - `sendUserMessage` queues the text with its InjectMode and returns once it is durable. Claude
//   Code receives it when `hook rewake` prints it, or, when the turn is about to end, as the Stop
//   hook's block decision (`hook stop`); the mode does not change how.
// - After `abort()` a `prompt` injection (the owner's continuation) throws with cause and action
//   instead of queueing: nothing can wake the idle Claude Code, so the runtime exhausts its
//   retries and finishes the request as `interrupted`, which tells the owner within seconds. A real
//   settle clears the state. A steer still queues.
// - `isIdle` is true from construction (a fresh Claude Code session waits for input) until the
//   first injection, false from every injection until the next settle event. Claude Code reports
//   no other state, so a text that reaches a session that is mid-turn leaves it non-idle.
// - Each event in the settled queue is one `onSettled` with `aborted` false: Claude Code's Stop
//   hook does not run on a user interrupt, so an interrupted turn writes no event. `abort()`, which
//   the runtime calls when the owner interrupts a non-idle session (after hc has sent the terminal
//   its interrupt), reports that turn itself as one `onSettled({ aborted: true })`. The event is
//   removed after the listeners ran and remembered by name, so a failed removal is not replayed.
// - A settle listener that throws leaves its event in the queue and is retried by the next poll, up
//   to MAX_SETTLE_ATTEMPTS, after which the event is dropped with an error (a deterministic failure
//   must not loop forever). Delivery is at-least-once.
// - `open()` empties the injection queue (entries left by an earlier process are not this run's: the
//   runtime re-injects every unprocessed record itself) but NOT the settled queue. If Claude Code
//   restarts the MCP server mid-session, a Stop hook may have written a settle in the gap; that turn
//   really ended, so it is delivered. An event the previous process already processed was removed
//   then; a leftover whose removal failed is the one residual replay, and the runtime ignores a
//   settle when no request is active.
// - What Claude Code does not tell the MCP server is reported as unknown: no session file, usage,
//   context usage or model, so none is published and the owner's model check cannot run.

import type {
  Clock,
  ChildSession,
  InjectMode,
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
  /** True while the hooks say a turn runs, including one this session did not start (a child report). */
  turnRunning?(): boolean;
}

export class ClaudeChildSession implements ChildSession {
  readonly #o: ClaudeChildSessionOptions;
  readonly #listeners = new Set<(info: SettledInfo) => void>();
  readonly #seen = new Set<string>();
  readonly #attempts = new Map<string, number>();
  #idle = true;
  #interrupted = false;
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
    if (this.#listeners.size === 0) return;
    try {
      for (const { name, value } of this.#o.queues.settled.list()) {
        if (!this.#seen.has(name)) {
          const info: SettledInfo = {
            aborted: false,
            ...(value.finalText !== undefined ? { finalText: value.finalText } : {}),
          };
          this.#idle = true;
          this.#interrupted = false;
          this.#settledAt = value.at;
          let threw = false;
          for (const listener of this.#listeners) {
            try {
              listener(info);
            } catch (error) {
              threw = true;
              this.#o.logger.error("claude-child-session: a settle listener threw", {
                name,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
          const attempts = (this.#attempts.get(name) ?? 0) + 1;
          if (threw && attempts < MAX_SETTLE_ATTEMPTS) {
            this.#attempts.set(name, attempts); // keep the entry: the next poll retries it
            continue;
          }
          if (threw)
            this.#o.logger.error(
              "claude-child-session: dropping a settle event its listener rejected",
              {
                name,
                attempts,
              },
            );
          this.#attempts.delete(name);
          this.#seen.add(name);
        }
        try {
          this.#o.queues.settled.remove(name);
        } catch (error) {
          this.#o.logger.warn("claude-child-session: could not remove a settled event", {
            name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      this.#o.logger.warn("claude-child-session: could not read the settled queue", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  sendUserMessage(text: string, mode: InjectMode, id?: string): void {
    if (this.#interrupted && mode === "prompt")
      throw new Error(
        "The interrupted Claude Code child is idle at its prompt and nothing can wake it: no hook is armed after an interrupt, and pelegate does not type into terminals. The owner's continuation text was not delivered. Action: send the text again as a new request, or run `hc attach` on the agent's terminal and type it.",
      );
    // After a restart the runtime injects some records again; one still queued or in flight is
    // enough. By record, not by text: two steers may well say the same.
    if (id === undefined || !this.#o.queues.injections.has((queued) => queued.id === id))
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
   * continuation text. That text cannot be delivered (see `sendUserMessage`), so the runtime
   * gives up on it after its retries and finishes the request as `interrupted`, which tells the
   * owner. If the interrupt did not land and the turn ends normally, its Stop settle arrives later
   * and is handled as any other.
   *
   * TODO(#71): P2. After an interrupt no `hook rewake` is armed and typing into the
   * terminal is not allowed (FM-10), so the owner's continuation text is not delivered.
   */
  abort(): void {
    if (this.isIdle()) return; // the port contract: a no-op when idle, which also dedupes a repeat
    this.#idle = true;
    this.#interrupted = true;
    this.#settledAt = undefined; // no turn end was recorded for this settle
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

  isIdle(): boolean {
    // An interrupted turn records no end, so the hooks would call it running until the next one.
    return this.#idle && (this.#interrupted || this.#o.turnRunning?.() !== true);
  }

  /** When the turn of the settle last handed to the listeners ended; undefined for an interrupt. */
  settledAt(): number | undefined {
    return this.#settledAt;
  }

  /** True from an owner's interrupt until a later turn end is read. */
  interrupted(): boolean {
    return this.#interrupted;
  }

  onSettled(listener: (info: SettledInfo) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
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
