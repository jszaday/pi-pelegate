// The two hooks of a delegated Claude Code child (docs/cli.md, "Claude Code as a delegated child"),
// kept out of main.ts so they can be tested with fake dependencies. main.ts, the only file that
// reads `process.env`, calls in here when the PELEGATE_* contract is in the environment:
//
// - `hook rewake` prints the queued requests, steers, replies and reports and exits 2;
// - `hook prompt` records that a turn started and deletes what of those entered the conversation;
// - `hook stop` records the finished turn for the runtime in the child's MCP server (child-mcp.ts).
//
// Each hook is a fresh process, and the armed rewake watch stays resident, so this module imports
// only what the queues need: no settings, record schemas or hc client, and so no typebox (#149;
// test/cli-modules.test.ts pins the list).

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parseChildIdentity } from "../adapters/env-reader.ts";
import {
  openClaudeQueues,
  QUEUE_MAX_BYTES,
  watchGate,
  type ClaudeQueues,
} from "../adapters/claude-queue.ts";
import { readBoundedRegularFile } from "../store/fs-atomic.ts";
import { claudeFile } from "../store/paths.ts";
import type { Clock, Env, SelfIdentity } from "../ports/runtime.ts";
import {
  BLOCK_DELIVERY_PREFIX,
  STOP_BLOCK_LIMIT,
  blockStopOnInjections,
  waitForInjection,
  waitForTools,
  recordSettle,
} from "./child-hook.ts";
import { CHILD_TURN_HOOKS_ENV, WATCH_BACKSTOP_ENV, type HookInput } from "./hook.ts";
import { EXIT_OK, EXIT_REWAKE } from "./run.ts";

/** How often `hook rewake` reads the injection queue. */
const REWAKE_POLL_MS = 250; // pelegate-protocol: wake latency bound, not a setting
/** The final text a Stop hook records; JSON escaping at worst sextuples it, which stays under the queue cap. */
const MAX_FINAL_TEXT_BYTES = 2 * 1024 * 1024; // pelegate-protocol: bounded so the settled file fits QUEUE_MAX_BYTES

/** The longest `hook rewake` holds the first wake for the tool list; then it wakes regardless. */
const TOOLS_WAIT_MS = 20_000; // pelegate-protocol: bound on a client that never lists tools
/** Extra hold once the tools are listed, for Claude Code to register them before its next request. */
// TODO(#73): P3. Kept at 500 ms: one live first-turn run at 0 worked (n=1), too few to drop it.
const TOOLS_SETTLE_MS = 500; // pelegate-protocol: client registration delay, only one sample at 0
/** How long a printed text may stay unseen with no turn running before it is queued again. */
const REQUEUE_AFTER_MS = 30_000; // pelegate-protocol: bound on Claude Code taking a printed text in
/** Characters of a delivery id. */
const DELIVERY_ID_LENGTH = 12; // pelegate-protocol: enough to be unique among the entries in flight

export interface ChildContext {
  env: Env;
  agentDir: string;
  /** Root of pelegate's state (`resolveDataRoot`). */
  dataRoot: string;
  cwd: string;
  clock: Clock;
  /** The session id of the process: the hook payload's, else CLAUDE_CODE_SESSION_ID. */
  sessionId: string;
  /**
   * hc's trusted `HC_TERMINAL_ID`; absent when the endpoint resolver did not trust it, and in a
   * hook, which does not resolve the endpoint because it never talks to hc.
   */
  terminalId?: string;
}

/** The child's identity from the contract in the environment; throws one error naming every problem. */
export function childIdentityOf(
  ctx: ChildContext,
): SelfIdentity & { child: NonNullable<SelfIdentity["child"]> } {
  const parsed = parseChildIdentity(ctx.env, {
    sessionId: ctx.sessionId,
    cwd: ctx.cwd,
    agentDir: ctx.agentDir,
    dataRoot: ctx.dataRoot,
    ...(ctx.terminalId !== undefined ? { terminalId: ctx.terminalId } : {}),
  });
  if (!parsed.ok) throw new Error(`${parsed.error.message} ${parsed.error.action}`);
  return parsed.value;
}

/** The file the MCP server writes once it has answered `tools/list`; it lives in the mailbox. */
export const toolsListedMarker = (mailbox: string) => join(mailbox, claudeFile("tools-listed"));

const newDeliveryId = () => randomUUID().replaceAll("-", "").slice(0, DELIVERY_ID_LENGTH);

/**
 * Why this process must leave its mailbox alone: the bootstrap record there names another run than
 * this process's PELEGATE_RUN_ID, because the label was started again at the same path. Only a
 * record that says so does: with none, or one that cannot be read (reported through `warn`), the
 * process goes on as before, so that no queued text is stranded. A label started again between this
 * check and a later write is not caught.
 */
export function otherRun(ctx: ChildContext, warn?: (m: string) => void): string | undefined {
  const { mailbox, runId } = childIdentityOf(ctx).child;
  const file = join(mailbox, "bootstrap.json"); // the store's name; a hook does not load the store
  let found: unknown;
  try {
    const text = readBoundedRegularFile(file, QUEUE_MAX_BYTES).bytes.toString("utf8");
    found = (JSON.parse(text) as { runId?: unknown } | null)?.runId;
    if (typeof found !== "string") throw new Error("it has no runId");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      warn?.(
        `cannot tell which run this mailbox belongs to, so it is used as this agent's. Action: check that ${JSON.stringify(file)} is readable; else ask the owner to stop this agent and start it again. Cause: ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    return undefined;
  }
  if (found === runId) return undefined;
  return `this session is run ${runId}, but its mailbox now belongs to run ${JSON.stringify(found)} because the label was started again, so the mailbox is left alone. Action: close this old session; the new agent needs nothing.`;
}

/** The child's queues, or undefined, with the reason on `err`, when the mailbox is another run's. */
function queuesOf(
  ctx: ChildContext,
  err: (m: string) => void,
  hook: "rewake" | "prompt" | "stop",
): ClaudeQueues | undefined {
  const { mailbox } = childIdentityOf(ctx).child;
  const queues = openClaudeQueues(join(ctx.dataRoot, "mailboxes"), mailbox, err);
  const stale = otherRun(ctx, (m) => err(`pelegate hook ${hook}: ${m}`));
  if (stale === undefined) return queues;
  err(`pelegate hook ${hook}: ${stale}`);
  return undefined;
}

/**
 * Whether this child's launch registered `hook prompt`. A child that 0.5.0 started keeps the old
 * registration after an upgrade: nothing would ever confirm a text there, and it
 * would be repeated after every turn. So such a child's texts are deleted once printed.
 */
const confirms = (ctx: ChildContext) => ctx.env[CHILD_TURN_HOOKS_ENV] === "1";

/** The launch's `WATCH_BACKSTOP_ENV`; a registration without it reads at every poll. */
function backstopOf({ env }: ChildContext): number | undefined {
  const ms = Number(env[WATCH_BACKSTOP_ENV]);
  return ms > 0 ? ms : undefined;
}

/** Deletes what was printed under `id`. */
function acknowledge({ injections, reports }: ClaudeQueues, id: string): void {
  for (const queue of [injections, reports]) queue.acknowledge((other) => other === id);
}

/** The record of a delivery that left texts behind; dropped once both queues are empty. */
const backlogOf = ({ marks, injections, reports }: ClaudeQueues) => ({
  left() {
    if (!marks.backlog()) return false;
    // Emptied, not only delivered: an entry in flight may still be queued again.
    if (injections.has(() => true) || reports.has(() => true)) return true;
    marks.setBacklog(false);
    return false;
  },
  note: () => marks.setBacklog(true),
});

/**
 * Puts back the claims of dead hooks and, with no turn running, the texts Claude Code never took in.
 * The wait counts from the last turn end too: a text printed while the final message is written
 * enters only after that turn's Stop. An end that only an interrupt recorded does not count: the
 * turn may go on and take the text in late, so it stays in flight until a prompt or a Stop.
 */
function recover(queues: ClaudeQueues, now: number): void {
  const idle = !queues.marks.turnRunning() && !queues.marks.endUnseen();
  const endedAt = queues.marks.turnEndedAt() ?? 0;
  for (const queue of [queues.injections, queues.reports]) {
    queue.recoverClaims();
    if (idle) queue.requeue((since) => now - Math.max(since, endedAt) >= REQUEUE_AFTER_MS);
  }
}

/** What a watch that reached its timeout says to a child whose result is held for its agents. */
const STILL_WAITING =
  "pelegate: your result has not been sent yet, because a message or an agent of yours is still outstanding. End your turn to keep waiting; you will be woken.";

export interface ChildRewake {
  ctx: ChildContext;
  timeoutMs: number;
  /** stderr: warnings and one-line failures, which pass through as they happen. */
  err(text: string): void;
  /** Where the wake text goes (`hook rewake` holds it to lead it with the notice); `err` when absent. */
  deliver?(text: string, noticed?: boolean, written?: () => void): void;
  /** Overrides how long the first wake waits for the tool list (tests); the defaults above otherwise. */
  toolsWait?: { maxMs: number; settleMs: number };
}

/**
 * `hook rewake` in a child: exit 2 with the queued text on stderr, else 0. The newest watch takes
 * over: it names itself in the mailbox, and an older one stops at its next read. Two that overlap
 * for one poll are safe, since entries are claimed exclusively.
 */
export async function childRewake(o: ChildRewake): Promise<number> {
  const queues = queuesOf(o.ctx, o.err, "rewake");
  if (!queues) return EXIT_OK;
  const id = randomUUID();
  queues.marks.armWatch(id);
  const marker = toolsListedMarker(childIdentityOf(o.ctx).child.mailbox);
  const started = o.ctx.clock.now();
  await waitForTools({
    listed: () => existsSync(marker),
    clock: o.ctx.clock,
    maxMs: Math.min(o.toolsWait?.maxMs ?? TOOLS_WAIT_MS, o.timeoutMs),
    pollMs: REWAKE_POLL_MS,
    settleMs: o.toolsWait?.settleMs ?? TOOLS_SETTLE_MS,
  });
  const print = o.deliver ?? o.err;
  let delivery = "";
  /** Prints a delivery; with no `hook prompt` to confirm it, it goes once it is written. */
  const printDelivery = (text: string, noticed?: boolean) => {
    if (confirms(o.ctx)) return print(text, noticed);
    const id = delivery;
    const written = () => acknowledge(queues, id);
    if (o.deliver) return o.deliver(text, noticed, written);
    o.err(text);
    written();
  };
  // This watch can outlive its run, so each read of the queues asks again.
  let stale: string | undefined;
  const outcome = await waitForInjection({
    source: queues.injections,
    reports: queues.reports,
    backlog: backlogOf(queues),
    deliveryId: () => (delivery = newDeliveryId()),
    superseded: () => (stale = otherRun(o.ctx)) !== undefined || queues.marks.watch() !== id,
    due: watchGate(
      [childIdentityOf(o.ctx).child.mailbox, queues.injections.directory, queues.reports.directory],
      o.ctx.clock,
      backstopOf(o.ctx),
    ),
    recover: () => recover(queues, o.ctx.clock.now()),
    clock: o.ctx.clock,
    timeoutMs: Math.max(0, o.timeoutMs - (o.ctx.clock.now() - started)),
    pollMs: REWAKE_POLL_MS,
    print: printDelivery,
    err: o.err,
  });
  if (stale !== undefined) o.err(`pelegate hook rewake: ${stale}`);
  if (outcome === "delivered") return EXIT_REWAKE;
  // Only a hook arms the next watch, so a child whose result is held is woken for a turn, whose
  // Stop arms one.
  // A server that 0.5.0 started never clears the mark, and its child has no agents to wait for.
  if (outcome === "superseded" || !confirms(o.ctx) || !queues.marks.waiting()) return EXIT_OK;
  print(STILL_WAITING);
  return EXIT_REWAKE;
}

export interface ChildPrompt {
  ctx: ChildContext;
  /** The UserPromptSubmit payload. */
  input: HookInput;
  err(text: string): void;
}

/**
 * `hook prompt` in a child, for a person's prompts as much as a delivered text: records that a turn
 * is running, then deletes the entries in flight whose delivery id the prompt holds. It prints
 * nothing on stdout and never throws, so it cannot hold up a prompt.
 */
export function childPrompt(o: ChildPrompt): void {
  try {
    const queues = queuesOf(o.ctx, o.err, "prompt");
    if (!queues) return;
    // The start first: whoever no longer sees an entry must see that a turn took it.
    queues.marks.noteTurnStarted(o.ctx.clock.now());
    const prompt = o.input.prompt ?? "";
    for (const queue of [queues.injections, queues.reports])
      queue.acknowledge((id) => prompt.includes(id));
  } catch (error) {
    o.err(
      `pelegate hook prompt: could not record that the turn started: ${error instanceof Error ? error.message : String(error)} Action: check that the mailbox directory is writable; a delivered message may be repeated, and the owner can steer if this agent stays idle.`,
    );
  }
}

export interface ChildStop {
  ctx: ChildContext;
  input: HookInput;
  err(text: string): void;
  /** stdout, where Claude Code reads the Stop decision; defaults to the process's. */
  out?(text: string): void;
}

/** The consecutive-block counter of `hook stop`; a file in the mailbox, since each hook is a process. */
const stopBlocksFile = (mailbox: string) => join(mailbox, claudeFile("stop-blocks"));

function readStopBlocks(file: string): number {
  try {
    const n = Number(readFileSync(file, "utf8"));
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0; // missing or unreadable: no earlier block is known
  }
}

/**
 * Deletes what the Stop block before this one printed. That block's turn is still the recorded one
 * only if the hook got as far as recording it as started again and nobody recorded an end since;
 * otherwise its output may have been ignored, and the entries are queued again when overdue.
 */
function confirmBlocked(queues: ClaudeQueues, err: (text: string) => void): void {
  if (!queues.marks.turnRunning()) return;
  const blockedAt = queues.marks.turnEndedAt();
  for (const queue of [queues.injections, queues.reports]) {
    try {
      queue.acknowledge((id, since) => id.startsWith(BLOCK_DELIVERY_PREFIX) && since === blockedAt);
    } catch (error) {
      err(
        `pelegate hook stop: could not remove a delivered message from ${queue.directory}: ${error instanceof Error ? error.message : String(error)} Action: none needed unless it appears again; then ignore the repeat.`,
      );
    }
  }
}

/**
 * Records an interrupted turn as ended, for the server. No Stop hook will confirm a block of that
 * turn, so it is settled here: what `hook stop` recorded as printed counts as taken in, and any
 * other block entry, whose print may not have happened, is queued again (a repeat, not a loss).
 */
export function endInterruptedTurn(
  queues: ClaudeQueues,
  at: number,
  err: (text: string) => void,
): void {
  for (const queue of [queues.injections, queues.reports]) {
    try {
      const printedAt = queues.marks.blockPrintedAt();
      const blocked = (id: string) => id.startsWith(BLOCK_DELIVERY_PREFIX);
      queue.acknowledge((id, since) => blocked(id) && since === printedAt);
      queue.requeue((_since, id) => blocked(id));
    } catch (error) {
      err(
        `pelegate could not settle the messages of an interrupted turn in ${queue.directory}. Action: check that the mailbox directory is writable; a message may arrive twice. Cause: ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }
  // Before the end: a server killed in between must not leave an end that reads as seen.
  queues.marks.noteInterrupted(at);
  queues.marks.noteTurnEnded(at);
}

/**
 * `hook stop` in a child. With injections queued (a steer or reply that arrived mid-turn) it blocks
 * the stop with their text and records no settle; otherwise it records the finished turn where the
 * MCP server's runtime reads it. After `STOP_BLOCK_LIMIT` blocks in a row (`stop_hook_active` says
 * Claude is continuing because of a Stop hook) it records the settle instead and leaves the queue
 * for the next `hook rewake`, because Claude Code would override a further block. The text goes to
 * stdout with a synchronous write, so a closed pipe throws before the turn is recorded as going on.
 *
 * The order of the writes is what a kill at any point depends on. A block: turn ended, entries in
 * flight, print, printed mark, turn started. A settle: waiting mark, settle, turn ended, so that no end is
 * recorded without its result.
 */
export function childStop(o: ChildStop): void {
  const queues = queuesOf(o.ctx, o.err, "stop");
  if (!queues) return;
  queues.injections.recoverClaims();
  queues.reports.recoverClaims();
  if (o.input.stopHookActive === true) confirmBlocked(queues, o.err);
  const counter = stopBlocksFile(childIdentityOf(o.ctx).child.mailbox);
  const inARow = o.input.stopHookActive === true ? readStopBlocks(counter) : 0;
  const at = o.ctx.clock.now();
  const blockId = newDeliveryId();
  if (inARow >= STOP_BLOCK_LIMIT) {
    o.err(
      `pelegate hook stop: Claude Code allows ${STOP_BLOCK_LIMIT + 1} stop blocks in a row, so this turn is recorded as finished and the queued message waits for the next wake. Action: none needed; steer again if it is not acted on.`,
    );
  } else if (
    blockStopOnInjections({
      source: queues.injections,
      reports: queues.reports,
      backlog: backlogOf(queues),
      deliveryId: blockId,
      at,
      recordTurnEnded: () => queues.marks.noteTurnEnded(at),
      out: o.out ?? ((text) => void writeSync(1, text)),
      err: o.err,
    })
  ) {
    queues.marks.noteBlockPrinted(at); // the write returned: an interrupt may count it as taken in
    if (!confirms(o.ctx)) {
      try {
        acknowledge(queues, `${BLOCK_DELIVERY_PREFIX}${blockId}`);
      } catch (error) {
        o.err(
          `pelegate hook stop: could not remove a delivered message: ${error instanceof Error ? error.message : String(error)} Action: check that the mailbox directory is writable; the message may be repeated once.`,
        );
      }
    }
    // The turn goes on. Later than the end even within one clock tick, so that it reads as running.
    queues.marks.noteTurnStarted(Math.max(o.ctx.clock.now(), at + 1));
    writeFileSync(counter, String(inARow + 1), { mode: 0o600 }); // pelegate-protocol: owner-only file mode
    return;
  }
  rmSync(counter, { force: true });
  // Not before the last start, which a block may have put a tick ahead of the clock.
  const endedAt = Math.max(at, queues.marks.turnStartedAt() ?? at);
  // Read before the settle is queued: what the server writes for it must not count.
  let requestId: string | undefined;
  try {
    requestId = queues.marks.currentRequest();
  } catch (error) {
    o.err(
      `pelegate hook stop: could not read which request this turn belongs to: ${error instanceof Error ? error.message : String(error)} Action: check that the mailbox state file is readable; if the MCP server restarts before handling this turn, it may be taken for a newer request's.`,
    );
  }
  // Every settle may be held. Set first, so the server's clearing it cannot come before.
  queues.marks.setWaiting(true);
  recordSettle({
    at: endedAt,
    ...(requestId !== undefined ? { requestId } : {}),
    input: o.input,
    fallbackSessionId: o.ctx.sessionId,
    sink: queues.settled,
    maxTextBytes: Math.min(MAX_FINAL_TEXT_BYTES, QUEUE_MAX_BYTES),
    err: o.err,
  });
  // After the settle: a hook killed in between leaves the turn recorded as running, which the server
  // corrects, and never an ended turn without its result.
  queues.marks.noteTurnEnded(endedAt);
}
