// ChildSession over Claude Code. The child runtime lives in the `pelegate mcp` process; Claude
// Code itself is reached only through the two file queues in claude-queue.ts and the hooks that
// read and write them (docs/cli.md, "Claude Code as a delegated child").
//
// Decisions:
// - `sendUserMessage` queues the text with its InjectMode and returns once it is durable. Claude
//   Code receives it when `hook rewake` prints it; the mode does not change how (a steer arriving
//   mid-turn waits for the next arm, see TODO(claude-child-steer-at-stop)).
// - `isIdle` is true from construction (a fresh Claude Code session waits for input) until the
//   first injection, false from every injection until the next settle event. Claude Code reports
//   no other state, so a text that reaches a session that is mid-turn leaves it non-idle.
// - Each event in the settled queue is one `onSettled`: `aborted` is always false because Claude
//   Code's Stop hook does not run on a user interrupt (TODO(claude-child-abort)). The event is
//   removed after the listeners ran and remembered by name, so a failed removal is not replayed.
// - `open()` empties both queues: entries left by an earlier process are not this run's, and the
//   runtime re-injects every unprocessed record itself.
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

export interface ClaudeChildSessionOptions {
  /** The Claude Code session id this child was launched with (`--session-id`). */
  sessionId: string;
  queues: ClaudeQueues;
  clock: Clock;
  logger: Logger;
}

export class ClaudeChildSession implements ChildSession {
  readonly #o: ClaudeChildSessionOptions;
  readonly #listeners = new Set<(info: SettledInfo) => void>();
  readonly #seen = new Set<string>();
  #idle = true;
  #timer: TimerHandle | undefined;

  constructor(options: ClaudeChildSessionOptions) {
    this.#o = options;
  }

  /** Takes the queues over (empties them) and starts reading settle events. Idempotent. */
  open(): void {
    if (this.#timer) return;
    this.#o.queues.injections.clear();
    this.#o.queues.settled.clear();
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
          this.#seen.add(name);
          this.#idle = true;
          const info: SettledInfo = {
            aborted: false,
            ...(value.finalText !== undefined ? { finalText: value.finalText } : {}),
          };
          for (const listener of this.#listeners) {
            try {
              listener(info);
            } catch (error) {
              this.#o.logger.error("claude-child-session: a settle listener threw", {
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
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

  sendUserMessage(text: string, mode: InjectMode): void {
    this.#o.queues.injections.append({ text, mode, at: this.#o.clock.now() });
    this.#idle = false;
  }

  // TODO(claude-child-abort): P2. Claude Code's Stop hook does not run on a user interrupt, so an
  // interrupted turn produces no settle and the runtime keeps waiting for one. Current behavior:
  // no-op; the owner's interrupt_agent already sends hc's interrupt to the terminal.
  abort(): void {}

  isIdle(): boolean {
    return this.#idle;
  }

  onSettled(listener: (info: SettledInfo) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  sessionId(): string {
    return this.#o.sessionId;
  }

  // TODO(claude-child-session-metadata): P3. The MCP server is not told the transcript path, usage,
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

  // TODO(claude-child-context-marker): P3. The context-retired marker has no Claude Code
  // equivalent here. Current behavior: no-op; retirement is not wired for Claude children.
  appendEntry(_customType: string, _data: unknown): void {}
}
