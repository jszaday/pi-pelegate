// The two hooks of a delegated Claude Code child (docs/cli.md, "Claude Code as a delegated
// child"), as functions over injected queue handles so they test without Claude Code. No I/O of
// their own: the composition root passes the queues, the clock and the output sinks.

import type { ClaimedEntry, InjectionRecord, SettledEvent } from "../adapters/claude-queue.ts";
import type { Clock } from "../ports/runtime.ts";
import type { HookInput } from "./hook.ts";

/** The read side of the injection queue, as `hook rewake` uses it. */
export interface WakeSource {
  list(): { name: string; value: InjectionRecord }[];
  /** Takes an entry exclusively; undefined when another reader (the other Stop hook) has it. */
  claim(name: string): ClaimedEntry | undefined;
  release(entry: ClaimedEntry, outcome: "delivered" | "restore"): void;
}

/**
 * Claims every queued entry, prints their texts joined by a blank line, then deletes them. Of two
 * readers racing for an entry one claims it, so a text is printed once; a failed print restores the
 * claims (at-least-once for a print failure) and rethrows. A claim that cannot be deleted after a
 * successful print is reported through `err`. Returns whether anything was printed.
 */
function deliverQueued(
  source: WakeSource,
  print: (text: string) => void,
  err: (text: string) => void,
  entries: { name: string; value: InjectionRecord }[],
  scope: "hook rewake" | "hook stop",
  format: (text: string) => string = (t) => t,
): boolean {
  const taken: { claim: ClaimedEntry; text: string }[] = [];
  const restoreTaken = () => {
    for (const { claim } of taken) {
      try {
        source.release(claim, "restore");
      } catch (restoreError) {
        err(
          `pelegate ${scope}: could not put back the undelivered message ${claim.name}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)} Action: ask the owner to steer or re-ask; the text is in ${claim.claimed}.`,
        );
      }
    }
  };
  try {
    for (const { name, value } of entries) {
      const claim = source.claim(name);
      if (claim !== undefined) taken.push({ claim, text: value.text });
    }
  } catch (error) {
    // A claim that fails midway must not strand the entries already taken in `.claimed-*` files.
    restoreTaken();
    throw error;
  }
  if (taken.length === 0) return false;
  try {
    print(format(taken.map((e) => e.text).join("\n\n")));
  } catch (error) {
    restoreTaken();
    throw error;
  }
  for (const { claim } of taken) {
    try {
      source.release(claim, "delivered");
    } catch (error) {
      err(
        `pelegate ${scope}: could not remove the delivered message ${claim.name}: ${error instanceof Error ? error.message : String(error)} Action: none needed unless it appears again; then ignore the repeat.`,
      );
    }
  }
  return true;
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
  /** Where a removal failure after a successful print is reported; `print` when absent. */
  err?(text: string): void;
}

/**
 * Waits for queued injections and prints all that are queued at once, joined by a blank line, then
 * removes them. The text is printed before any entry is removed, so a failure in between repeats a
 * message (at-least-once) instead of losing one. A removal that fails after the print is reported
 * through `err`, since the delivery itself succeeded. Returns "delivered" (the
 * caller exits 2) or "timeout" (exit 0).
 */
export async function waitForInjection(o: WaitForInjection): Promise<"delivered" | "timeout"> {
  const deadline = o.clock.now() + o.timeoutMs;
  for (;;) {
    const entries = o.source.list();
    if (
      entries.length > 0 &&
      deliverQueued(o.source, o.print, o.err ?? o.print, entries, "hook rewake")
    )
      return "delivered";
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

/**
 * Most consecutive Stop blocks this hook issues. Claude Code applies an 8-consecutive-continuation
 * cap (hooks reference: "after stop hooks have continued the turn eight times in a row, Claude Code
 * overrides the next block and ends the turn"; the count resets when Claude calls a tool), and a
 * text printed into an overridden block would be removed yet ignored. Seven leaves one spare.
 */
export const STOP_BLOCK_LIMIT = 7; // pelegate-protocol: Claude Code's Stop continuation cap is 8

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
 * will. Entries are claimed exclusively and printed before they are deleted, so the parallel
 * `hook rewake` cannot deliver the same text. Returns whether it blocked. The caller bounds
 * consecutive blocks (`STOP_BLOCK_LIMIT`), because Claude Code overrides the ninth.
 */
export function blockStopOnInjections(o: DecideStop): boolean {
  const entries = o.source.list();
  if (entries.length === 0) return false;
  return deliverQueued(o.source, o.out, o.err, entries, "hook stop", (text) =>
    JSON.stringify({ decision: "block", reason: text }),
  );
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
