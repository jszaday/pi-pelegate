// The two hooks of a delegated Claude Code child (docs/cli.md, "Claude Code as a delegated
// child"), as functions over injected queue handles so they test without Claude Code. No I/O of
// their own: the composition root passes the queues, the clock and the output sinks.

import type { InjectionRecord, SettledEvent } from "../adapters/claude-queue.ts";
import type { Clock } from "../ports/runtime.ts";
import type { HookInput } from "./hook.ts";

/** The read side of the injection queue, as `hook rewake` uses it. */
export interface WakeSource {
  list(): { name: string; value: InjectionRecord }[];
  remove(name: string): void;
}

/** The write side of the settled queue, as `hook stop` uses it. */
export interface SettleSink {
  append(event: SettledEvent): string;
}

export interface WaitForInjection {
  source: WakeSource;
  clock: Clock;
  timeoutMs: number;
  /** How often the queue is read. */
  pollMs: number;
  /** Writes the wake text to stderr; must throw if it could not. */
  print(text: string): void;
}

/**
 * Waits for queued injections and prints all that are queued at once, joined by a blank line, then
 * removes them. The text is printed before any entry is removed, so a failure in between repeats a
 * message (at-least-once) instead of losing one. A removal that fails after the print is reported
 * on the same stream (the wake text), since the delivery itself succeeded. Returns "delivered" (the
 * caller exits 2) or "timeout" (exit 0).
 */
export async function waitForInjection(o: WaitForInjection): Promise<"delivered" | "timeout"> {
  const deadline = o.clock.now() + o.timeoutMs;
  for (;;) {
    const entries = o.source.list();
    if (entries.length > 0) {
      o.print(entries.map((e) => e.value.text).join("\n\n"));
      for (const { name } of entries) {
        try {
          o.source.remove(name);
        } catch (error) {
          o.print(
            `pelegate hook: could not remove the delivered message ${name}: ${error instanceof Error ? error.message : String(error)} Action: none needed unless it appears again; then ignore the repeat.`,
          );
        }
      }
      return "delivered";
    }
    const left = deadline - o.clock.now();
    if (left <= 0) return "timeout";
    await o.clock.sleep(Math.min(o.pollMs, left));
  }
}

export interface WaitForTools {
  /** Whether the MCP server has answered `tools/list` for this session. */
  listed(): boolean;
  clock: Clock;
  /** The longest wait; the wake goes ahead after it whatever the answer. */
  maxMs: number;
  pollMs: number;
  /** Extra wait once listed, for the client to register the tools before its next request. */
  settleMs: number;
}

/**
 * Holds the first wake until Claude Code has listed the pelegate tools. The `SessionStart` hook
 * can fire within about 150 ms of the MCP connection, and a first turn that starts before the tool
 * list arrives has no `notify_owner`/`await_owner` to call (the request is then refused as
 * unactionable). Returns whether the tools were listed; false means the wake goes ahead anyway.
 */
export async function waitForTools(o: WaitForTools): Promise<boolean> {
  const deadline = o.clock.now() + o.maxMs;
  while (!o.listed()) {
    const left = deadline - o.clock.now();
    if (left <= 0) return false;
    await o.clock.sleep(Math.min(o.pollMs, left));
  }
  await o.clock.sleep(o.settleMs);
  return true;
}

/** Cuts `text` to at most `maxBytes` of UTF-8, at a character boundary, noting the cut. */
export function capText(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return text;
  const notice = "\n\n[pelegate: the final text was cut here because it exceeded the queue limit.]";
  const room = maxBytes - encoder.encode(notice).length;
  let end = Math.max(0, room);
  const bytes = encoder.encode(text);
  // Step back off a continuation byte so the cut does not split a character.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--; // pelegate-protocol: UTF-8 continuation-byte mask
  return `${new TextDecoder().decode(bytes.subarray(0, end))}${notice}`;
}

export interface DecideStop {
  source: WakeSource;
  /** Writes the Stop decision JSON to stdout; must throw if it could not. */
  out(text: string): void;
  /** Reports a delivered message that could not be removed (stderr). */
  err(text: string): void;
}

/**
 * The Stop hook's answer to queued injections. When the injection queue is non-empty the turn must
 * not end: a steer or reply that arrived mid-turn would otherwise wait for the next arm of
 * `hook rewake`, after the result was already sent. The queued texts leave as Claude Code's Stop
 * block decision (`{"decision":"block","reason":<text>}` on stdout, exit 0), Claude continues with
 * them as its next instruction, and no settle is recorded: the turn did not end, the continued one
 * will. The text is printed before any entry is removed (at-least-once, as in `waitForInjection`).
 * Returns whether it blocked. Claude Code ends the turn itself after eight blocks in a row.
 */
export function blockStopOnInjections(o: DecideStop): boolean {
  const entries = o.source.list();
  if (entries.length === 0) return false;
  o.out(
    JSON.stringify({
      decision: "block",
      reason: entries.map((e) => e.value.text).join("\n\n"),
    }),
  );
  for (const { name } of entries) {
    try {
      o.source.remove(name);
    } catch (error) {
      o.err(
        `pelegate hook stop: could not remove the delivered message ${name}: ${error instanceof Error ? error.message : String(error)} Action: none needed unless it appears again; then ignore the repeat.`,
      );
    }
  }
  return true;
}

export interface RecordSettle {
  input: HookInput;
  /** The session id to record when the payload has none. */
  fallbackSessionId: string;
  sink: SettleSink;
  clock: Clock;
  /** Largest final text to record, in bytes. */
  maxTextBytes: number;
  err(text: string): void;
}

/**
 * Records that the turn ended. `stop_hook_active` is stored but does not change the decision: this
 * hook blocks a stop only for queued injections (`blockStopOnInjections`, which runs first and
 * records nothing), so a payload that says Claude is continuing because of a Stop hook means
 * another hook did, and this turn really ended; skipping it would lose the result for good. A payload
 * with no `last_assistant_message` is still recorded (as an empty final text, which the runtime
 * reports as an `empty_result` failure) and said so, because a silent gap would leave the owner
 * waiting forever.
 */
export function recordSettle(o: RecordSettle): void {
  const { input } = o;
  if (input.lastAssistantMessage === undefined)
    o.err(
      "pelegate hook stop: the Stop payload had no last_assistant_message, so the turn is recorded without text and the owner will see an empty result. Action: none needed if the turn really ended without text; otherwise ask the owner to re-ask.",
    );
  o.sink.append({
    sessionId: input.sessionId ?? o.fallbackSessionId,
    stopHookActive: input.stopHookActive === true,
    at: o.clock.now(),
    finalText: capText(input.lastAssistantMessage ?? "", o.maxTextBytes),
    ...(input.transcriptPath !== undefined ? { transcriptPath: input.transcriptPath } : {}),
  });
}
