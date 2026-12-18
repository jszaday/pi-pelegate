// The composition of a delegated Claude Code child (docs/cli.md, "Claude Code as a delegated
// child"), kept out of main.ts so it can be tested with fake dependencies. main.ts, the only file
// that reads `process.env`, builds the real ones and calls in here when the PELEGATE_* contract is
// in the environment. It mirrors runtime/child-root.ts without pi:
//
// - the MCP server process runs the same `ChildRuntime` as a pi child, over a `ClaudeChildSession`
//   whose two directions are the file queues in adapters/claude-queue.ts;
// - `hook rewake` prints the queued requests, steers and replies and exits 2;
// - `hook stop` records the finished turn for the runtime.
// A child at any depth gets the child tools and `whoami` only: no owner tools, so it cannot delegate
// onward (TODO(#76)).

import { existsSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parseChildIdentity } from "../adapters/env-reader.ts";
import { ClaudeChildSession } from "../adapters/claude-child-session.ts";
import { openClaudeQueues, QUEUE_MAX_BYTES, type ClaudeQueues } from "../adapters/claude-queue.ts";
import { KINDS } from "../kinds/registry.ts";
import type { Clock, Env, IdGen, Logger, SelfIdentity } from "../ports/runtime.ts";
import type { ChildStartup } from "../ports/services.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { MailboxChangeSink } from "../ports/store.ts";
import type { Settings } from "../settings/schema.ts";
import { ChildRuntime } from "../services/child-runtime.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { resolveResultRef } from "../store/result-refs.ts";
import {
  STOP_BLOCK_LIMIT,
  blockStopOnInjections,
  waitForInjection,
  waitForTools,
  recordSettle,
} from "./child-hook.ts";
import type { HookInput } from "./hook.ts";
import type { McpTool } from "./mcp.ts";
import { mcpTools } from "./mcp-tools.ts";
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
  /** hc's trusted `HC_TERMINAL_ID`; absent when the endpoint resolver did not trust it. */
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
const toolsListedMarker = (mailbox: string) => join(mailbox, "claude-tools-listed");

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

/** The slice of an event emitter the shutdown wiring needs (`process` and `process.stdout` fit). */
export interface Emitter {
  on(event: string, listener: (...args: any[]) => void): unknown; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/**
 * Shuts a child's MCP process down cleanly: SIGTERM and SIGINT, and an async error on stdout (EPIPE
 * when Claude Code closed the pipe), run `close` (runtime stop, session dispose) once and then exit.
 * A stdout error says its cause and action on stderr first.
 */
export function watchChildShutdown(o: {
  signals: Emitter;
  stdout: Emitter;
  close(): Promise<void>;
  log(text: string): void;
  exit(code: number): void;
}): void {
  let closing = false;
  const shutdown = (code: number) => {
    if (closing) return;
    closing = true;
    void o
      .close()
      .catch((error: unknown) =>
        o.log(
          `pelegate mcp: shutdown failed: ${error instanceof Error ? error.message : String(error)}. Action: none needed unless the owner reports this agent stuck; then stop and restart it.`,
        ),
      )
      .finally(() => o.exit(code));
  };
  for (const signal of ["SIGTERM", "SIGINT"]) o.signals.on(signal, () => shutdown(EXIT_OK));
  o.stdout.on("error", (error: unknown) => {
    o.log(
      `pelegate mcp: cannot write to stdout (${error instanceof Error ? error.message : String(error)}). Action: Claude Code closed the connection; restart the MCP server from the client.`,
    );
    shutdown(EXIT_OK);
  });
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

export interface ChildMcpDeps {
  ctx: ChildContext;
  ids: IdGen;
  logger: Logger;
  pelegateVersion: string;
  /** The local settings; the runtime replaces all but `ui` with the owner's snapshot. */
  settings: Settings;
  hc: Pick<HcBackend, "get">;
  /** The canonical real path of the working directory, echoed to the owner. */
  realCwd(): string | undefined;
  /**
   * Builds the change-journal notifier over the child's effective settings (the owner's snapshot
   * once the bootstrap is read), so a `scan` owner's child writes no journal file. The child
   * closes it. Absent: the child announces nothing.
   */
  notices?: (settings: () => Settings) => MailboxChangeSink & { close(): void };
}

export interface ChildMcp {
  tools: McpTool[];
  runtime: ChildRuntime;
  session: ClaudeChildSession;
  /** Resolves when startup has finished; a refusal is logged, never thrown. */
  started: Promise<ChildStartup | undefined>;
  /** Records that `tools/list` was answered, which releases a waiting `hook rewake`. */
  markToolsListed(): void;
  close(): Promise<void>;
}

/** Builds the child runtime and its tools, and starts the runtime in the background. */
export function openChildMcp(deps: ChildMcpDeps): ChildMcp {
  const { ctx, logger } = deps;
  const identity = childIdentityOf(ctx);
  const { dataRoot } = ctx;
  let runtime: ChildRuntime | undefined;
  const effective = (): Settings => runtime?.effectiveSettings() ?? deps.settings;
  const notices = deps.notices?.(effective);
  const store = new FileMailboxStore({
    mailboxRoot: join(dataRoot, "mailboxes"),
    peersRoot: join(dataRoot, "peers"),
    locksDir: join(dataRoot, "locks"),
    kinds: KINDS,
    settings: effective,
    clock: ctx.clock,
    logger,
    ...(notices ? { notices } : {}),
  });
  const evidence = new FileEvidenceStore({
    root: join(dataRoot, "evidence"),
    settings: effective,
    clock: ctx.clock,
    ids: deps.ids,
    logger,
    resultText: (ref) => {
      const found = resolveResultRef(store, identity.scopeId, ref);
      return found
        ? { text: found.record.text ?? "", createdAt: found.record.createdAt }
        : undefined;
    },
  });
  const queues = openClaudeQueues(join(dataRoot, "mailboxes"), identity.child.mailbox, (m) =>
    logger.warn(m),
  );
  const session = new ClaudeChildSession({
    sessionId: ctx.sessionId,
    queues,
    clock: ctx.clock,
    logger,
  });
  const marker = toolsListedMarker(identity.child.mailbox);
  rmSync(marker, { force: true }); // an earlier process's answer is not this one's
  session.open(); // before start(): it empties the queues the request is about to enter
  const rt = new ChildRuntime({
    clock: ctx.clock,
    ids: deps.ids,
    logger,
    trace: { emit() {} },
    settings: deps.settings,
    identity,
    pelegateVersion: deps.pelegateVersion,
    store,
    evidence,
    hc: deps.hc,
    session,
    realCwd: deps.realCwd,
    ownTools: () => tools.map((t) => t.name),
  });
  runtime = rt;
  const tools = mcpTools({
    settings: deps.settings,
    currentSettings: effective,
    identity,
    clock: ctx.clock,
    insideHc: identity.terminalId !== undefined,
    log: (m) => logger.warn(m),
    child: rt,
  });
  const abort = new AbortController();
  let closed: Promise<void> | undefined;
  const started = rt
    .start(abort.signal)
    .then((startup) => {
      if (startup.status === "failed")
        logger.error(`pelegate child did not start: ${startup.message} ${startup.action}`);
      return startup;
    })
    .catch((error: unknown) => {
      if (!abort.signal.aborted)
        logger.error(
          `pelegate could not start this agent's runtime: ${error instanceof Error ? error.message : String(error)}. Ask the owner to stop this agent and start it again.`,
        );
      return undefined;
    });
  return {
    tools,
    runtime: rt,
    session,
    started,
    markToolsListed() {
      writeFileSync(marker, "", { mode: 0o600 }); // pelegate-protocol: owner-only file mode
    },
    close() {
      closed ??= (async () => {
        try {
          abort.abort();
          await started;
          await rt.stop();
          session.dispose();
        } finally {
          notices?.close();
        }
      })();
      return closed; // once: a signal and the end of input can both ask
    },
  };
}
