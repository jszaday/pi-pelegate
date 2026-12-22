// The two hooks of a delegated Claude Code child (docs/cli.md, "Claude Code as a delegated child"),
// kept out of main.ts so they can be tested with fake dependencies. main.ts, the only file that
// reads `process.env`, calls in here when the PELEGATE_* contract is in the environment:
//
// - `hook rewake` prints the queued requests, steers and replies and exits 2;
// - `hook stop` records the finished turn for the runtime in the child's MCP server (child-mcp.ts).
//
// Each hook is a fresh process, and the armed rewake watch stays resident, so this module imports
// only what the queues need: no settings, record schemas or hc client, and so no typebox (#149;
// test/cli-modules.test.ts pins the list).

import { existsSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parseChildIdentity } from "../adapters/env-reader.ts";
import { openClaudeQueues, QUEUE_MAX_BYTES, type ClaudeQueues } from "../adapters/claude-queue.ts";
import type { Clock, Env, SelfIdentity } from "../ports/runtime.ts";
import {
  STOP_BLOCK_LIMIT,
  blockStopOnInjections,
  waitForInjection,
  waitForTools,
  recordSettle,
} from "./child-hook.ts";
import type { HookInput } from "./hook.ts";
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
export const toolsListedMarker = (mailbox: string) => join(mailbox, "claude-tools-listed");

function queuesOf(ctx: ChildContext, warn?: (m: string) => void): ClaudeQueues {
  const identity = childIdentityOf(ctx);
  return openClaudeQueues(join(ctx.dataRoot, "mailboxes"), identity.child.mailbox, warn);
}

export interface ChildRewake {
  ctx: ChildContext;
  timeoutMs: number;
  /**
   * The single-instance guard of this child's rewake watch, keyed on its mailbox (not the session
   * id, which changes after `/clear` and would let two watches read one queue); undefined means
   * another holds it.
   */
  claimGuard(key: string): (() => void) | undefined;
  /** stderr: warnings and one-line failures, which pass through as they happen. */
  err(text: string): void;
  /** Where the wake text goes (`hook rewake` holds it to lead it with the notice); `err` when absent. */
  deliver?(text: string): void;
  /** Overrides how long the first wake waits for the tool list (tests); the defaults above otherwise. */
  toolsWait?: { maxMs: number; settleMs: number };
}

/** `hook rewake` in a child: exit 2 with the queued text on stderr, else 0. */
export async function childRewake(o: ChildRewake): Promise<number> {
  const release = o.claimGuard(childIdentityOf(o.ctx).child.mailbox);
  if (release === undefined) return EXIT_OK; // another watch is armed for this child
  try {
    const queues = queuesOf(o.ctx);
    const marker = toolsListedMarker(childIdentityOf(o.ctx).child.mailbox);
    const started = o.ctx.clock.now();
    await waitForTools({
      listed: () => existsSync(marker),
      clock: o.ctx.clock,
      maxMs: Math.min(o.toolsWait?.maxMs ?? TOOLS_WAIT_MS, o.timeoutMs),
      pollMs: REWAKE_POLL_MS,
      settleMs: o.toolsWait?.settleMs ?? TOOLS_SETTLE_MS,
    });
    const outcome = await waitForInjection({
      source: queues.injections,
      clock: o.ctx.clock,
      timeoutMs: Math.max(0, o.timeoutMs - (o.ctx.clock.now() - started)),
      pollMs: REWAKE_POLL_MS,
      print: o.deliver ?? o.err,
      err: o.err,
    });
    return outcome === "delivered" ? EXIT_REWAKE : EXIT_OK;
  } finally {
    release();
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
const stopBlocksFile = (mailbox: string) => join(mailbox, "claude-stop-blocks");

function readStopBlocks(file: string): number {
  try {
    const n = Number(readFileSync(file, "utf8"));
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0; // missing or unreadable: no earlier block is known
  }
}

/**
 * `hook stop` in a child. With injections queued (a steer or reply that arrived mid-turn) it blocks
 * the stop with their text and records nothing; otherwise it records the finished turn where the
 * MCP server's runtime reads it. After `STOP_BLOCK_LIMIT` blocks in a row (`stop_hook_active` says
 * Claude is continuing because of a Stop hook) it records the settle instead and leaves the queue
 * for the next `hook rewake`, because Claude Code would override a further block. The text goes to
 * stdout with a synchronous write, so a closed pipe throws before any entry is deleted.
 */
export function childStop(o: ChildStop): void {
  const queues = queuesOf(o.ctx);
  const counter = stopBlocksFile(childIdentityOf(o.ctx).child.mailbox);
  const inARow = o.input.stopHookActive === true ? readStopBlocks(counter) : 0;
  if (inARow >= STOP_BLOCK_LIMIT) {
    o.err(
      `pelegate hook stop: Claude Code allows ${STOP_BLOCK_LIMIT + 1} stop blocks in a row, so this turn is recorded as finished and the queued message waits for the next wake. Action: none needed; steer again if it is not acted on.`,
    );
  } else if (
    blockStopOnInjections({
      source: queues.injections,
      out: o.out ?? ((text) => void writeSync(1, text)),
      err: o.err,
    })
  ) {
    writeFileSync(counter, String(inARow + 1), { mode: 0o600 }); // pelegate-protocol: owner-only file mode
    return;
  }
  rmSync(counter, { force: true });
  recordSettle({
    input: o.input,
    fallbackSessionId: o.ctx.sessionId,
    sink: queues.settled,
    clock: o.ctx.clock,
    maxTextBytes: Math.min(MAX_FINAL_TEXT_BYTES, QUEUE_MAX_BYTES),
    err: o.err,
  });
}
