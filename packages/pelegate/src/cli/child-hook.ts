// The two hooks of a delegated Claude Code child (docs/cli.md, "Claude Code as a delegated
// child"), as functions over injected queue handles so they test without Claude Code. No I/O of
// their own: the composition root passes the queues, the clock and the output sinks.

import type {
  ClaimedEntry,
  InjectionRecord,
  OwnerWakeRecord,
  SettledEvent,
} from "../adapters/claude-queue.ts";
import type { Clock } from "../ports/runtime.ts";
import { wakeNotice, type HookInput } from "./hook.ts";

/** The read side of a queue, as the hooks use it. */
export interface QueueSource<T> {
  list(): { name: string; value: T }[];
  /** Takes an entry exclusively; undefined when another reader (the other Stop hook) has it. */
  claim(name: string): ClaimedEntry | undefined;
  release(entry: ClaimedEntry, outcome: "delivered" | "restore"): void;
}

/** A child's queue as its hooks read it: what they print goes in flight, to be deleted later. */
export interface FlightSource<T> extends QueueSource<T> {
  launch(entry: ClaimedEntry, id: string, since: number): ClaimedEntry;
}

interface Queued {
  source: Pick<FlightSource<unknown>, "claim" | "release" | "launch">;
  name: string;
  text: string;
  wakes: boolean;
}

/** The owner's texts, then the reports of this child's own children (#76). */
function queuedEntries(
  source: FlightSource<InjectionRecord>,
  reports?: FlightSource<OwnerWakeRecord>,
): Queued[] {
  return [
    ...source.list().map(({ name, value }) => ({
      source,
      name,
      text: value.text,
      wakes: true,
    })),
    ...(reports?.list() ?? []).map(({ name, value }) => ({
      source: reports!,
      name,
      text: value.text,
      wakes: value.wake,
    })),
  ];
}

/**
 * Starts the delivery id of a Stop block: `hook rewake`'s ids are hex, and no prompt is shown this
 * one, so only the next `hook stop` confirms these entries.
 */
export const BLOCK_DELIVERY_PREFIX = "stop";

/**
 * The longest joined text of one delivery, in characters; the notice and the JSON around it come on
 * top.
 */
export const DELIVERY_MAX_CHARS = 40_000; // pelegate-protocol: Claude Code (2.1.332) shortens a hook's text over about 50,000 characters, and a cut text would be deleted as delivered

const SEPARATOR = "\n\n";

/**
 * Whether a delivery left queued entries behind for its size. Until the queues are empty again, what
 * is queued goes out without waiting for a text that wakes: it was already due.
 */
export interface Backlog {
  left(): boolean;
  note(): void;
}

/** How many of `entries`, from the first, one delivery takes: at least one. */
function fitting(entries: readonly Queued[]): number {
  let size = 0;
  for (const [i, { text }] of entries.entries()) {
    size += (i === 0 ? 0 : SEPARATOR.length) + text.length;
    if (i > 0 && size > DELIVERY_MAX_CHARS) return i;
  }
  return entries.length;
}

/**
 * Claims the queued entries, in order up to `DELIVERY_MAX_CHARS`, and prints their texts joined by a
 * blank line; the rest stays queued for the next delivery. Nothing is printed unless a queued entry
 * wakes (a report with `wake: false` waits for one that does) or one was left behind before. A
 * waking entry behind the bound gets the ones ahead of it delivered. Of two readers racing for an
 * entry one claims it; a failed print puts the entries back and rethrows. Nothing is deleted: the
 * entries go in flight before the print. `delivery` runs once something is sure to be printed.
 * Returns whether anything was printed.
 */
function deliverQueued(o: {
  source: FlightSource<InjectionRecord>;
  reports: FlightSource<OwnerWakeRecord> | undefined;
  print(text: string): void;
  err(text: string): void;
  scope: "hook rewake" | "hook stop";
  delivery(): { id: string; since: number };
  format(text: string): string;
  backlog: Backlog | undefined;
}): boolean {
  const { err, scope } = o;
  const entries = queuedEntries(o.source, o.reports);
  const due = o.backlog?.left() === true;
  if (!due && !entries.some((e) => e.wakes)) return false;
  const count = fitting(entries);
  const rest = entries.slice(count);
  const taken: (Queued & { claim: ClaimedEntry })[] = [];
  const restoreTaken = () => {
    for (const { claim, source } of taken) {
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
    for (const entry of entries.slice(0, count)) {
      const claim = entry.source.claim(entry.name);
      if (claim !== undefined) taken.push({ ...entry, claim });
    }
    // The other hook may hold everything that wakes; what is left waits with its queue.
    if (taken.length === 0 || (!due && ![...taken, ...rest].some((e) => e.wakes))) {
      restoreTaken();
      return false;
    }
    const { id, since } = o.delivery();
    // Before the print: a reader killed after it must not leave the rest waiting for a wake.
    if (rest.length > 0) o.backlog?.note();
    // The entry's own queue renames it.
    for (const entry of taken) entry.claim = entry.source.launch(entry.claim, id, since);
    o.print(o.format(taken.map((e) => e.text).join(SEPARATOR)));
  } catch (error) {
    // Nothing may stay claimed or in flight that was not printed.
    restoreTaken();
    throw error;
  }
  return true;
}

/** The write side of the settled queue, as `hook stop` uses it. */
export interface SettleSink {
  append(event: SettledEvent): string;
}

export interface WaitForInjection {
  source: FlightSource<InjectionRecord>;
  reports?: FlightSource<OwnerWakeRecord>;
  backlog?: Backlog;
  /** A short unique id of plain letters and digits, new for each delivery. */
  deliveryId(): string;
  /** Whether a newer watch has taken over; checked before each read of the queues. */
  superseded?(): boolean;
  /**
   * Whether this poll has to read the queues and marks (`watchGate`); every poll does when absent.
   * The poll at the deadline reads whatever this says.
   */
  due?(): boolean;
  /** Run before each read of the queues, to put back what is owed to them. */
  recover?(): void;
  clock: Clock;
  timeoutMs: number;
  /** How often the queue is read. */
  pollMs: number;
  /** Writes the wake text to stderr; must throw if it could not. `noticed`: it leads with a notice. */
  print(text: string, noticed?: boolean): void;
  /** Where a removal failure after a successful print is reported; `print` when absent. */
  err?(text: string): void;
}

/**
 * Waits for queued texts and prints what one delivery takes (`deliverQueued`) under one delivery id.
 * Nothing is deleted: the entries stay in flight until `hook prompt` sees the id in the conversation
 * (at-least-once). Returns "delivered" (the caller exits 2), "superseded" (exit 0, nothing read) or
 * "timeout", which is returned only if no newer watch existed at the last read.
 */
export async function waitForInjection(
  o: WaitForInjection,
): Promise<"delivered" | "superseded" | "timeout"> {
  const deadline = o.clock.now() + o.timeoutMs;
  const read = (): "delivered" | "superseded" | undefined => {
    if (o.superseded?.()) return "superseded";
    o.recover?.();
    const id = o.deliveryId();
    const delivered = deliverQueued({
      source: o.source,
      reports: o.reports,
      print: (text) => o.print(text, true),
      err: o.err ?? o.print,
      scope: "hook rewake",
      backlog: o.backlog,
      delivery: () => ({ id, since: o.clock.now() }),
      format: (text) => `${wakeNotice(id)}\n${text}`,
    });
    return delivered ? "delivered" : undefined;
  };
  for (;;) {
    const outcome = o.clock.now() >= deadline || (o.due?.() ?? true) ? read() : undefined;
    if (outcome !== undefined) return outcome;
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
  source: FlightSource<InjectionRecord>;
  reports?: FlightSource<OwnerWakeRecord>;
  backlog?: Backlog;
  /** Letters and digits, new for each block. */
  deliveryId: string;
  /** When the turn is recorded as ended; the entries in flight carry it. */
  at: number;
  /** Records the turn as ended, before anything goes in flight. */
  recordTurnEnded(): void;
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
 * will. A killed hook's output is ignored, so nothing is deleted here: the turn is recorded as
 * ended, the entries go in flight, and then they are printed. The caller records the turn as started
 * again once the print returned, and the next `hook stop` of the continued turn deletes them; until
 * then a kill leaves an ended turn with entries in flight, which are queued again when overdue.
 * Entries are claimed exclusively, so the parallel `hook rewake` cannot deliver the same text.
 * Returns whether it blocked. The caller bounds
 * consecutive blocks (`STOP_BLOCK_LIMIT`), because Claude Code overrides the ninth.
 */
export function blockStopOnInjections(o: DecideStop): boolean {
  return deliverQueued({
    source: o.source,
    reports: o.reports,
    print: o.out,
    err: o.err,
    scope: "hook stop",
    backlog: o.backlog,
    delivery: () => {
      o.recordTurnEnded();
      return { id: `${BLOCK_DELIVERY_PREFIX}${o.deliveryId}`, since: o.at };
    },
    format: (text) => JSON.stringify({ decision: "block", reason: text }),
  });
}

export interface RecordSettle {
  input: HookInput;
  /** The session id to record when the payload has none. */
  fallbackSessionId: string;
  sink: SettleSink;
  /** When the turn ended. */
  at: number;
  /** The request the turn belongs to (`SettledEvent.requestId`). */
  requestId?: string;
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
    ...(o.requestId !== undefined ? { requestId: o.requestId } : {}),
    sessionId: input.sessionId ?? o.fallbackSessionId,
    stopHookActive: input.stopHookActive === true,
    at: o.at,
    finalText: capText(input.lastAssistantMessage ?? "", o.maxTextBytes),
    ...(input.transcriptPath !== undefined ? { transcriptPath: input.transcriptPath } : {}),
  });
}
