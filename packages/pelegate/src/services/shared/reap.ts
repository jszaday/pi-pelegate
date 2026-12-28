// Stopping a subtree of agents: "fence, then reap top-down to a fixpoint" (design section 4.5).
// Shared by stop_agent, close on result and recovery's orphan sweep.
//
// 1. Fence: before anything is killed, every member of the subtree known from the mailbox states
//    and the `pelegate.owner` labels gets `stoppingAt` in its state. A fenced agent starts no
//    agents (`owner_stopping`) and gets no notices about its children, so the stop cannot wake it
//    into respawning what is being stopped.
// 2. Reap top-down: the roots first (interrupt, grace, kill, remove), then their children, and so
//    on. After each level the terminal list and the mailbox states are read again, and every
//    descendant of what was reaped so far that is not yet reaped joins the next level (and is
//    fenced first), so an agent started after the first walk is reaped too.
// 3. The loop ends when a re-read finds nothing new, or after `delegation.stopMaxRounds` levels,
//    when what is still pending is reported instead of looping.
// 4. An abort or a throw cancels the stop: the fence is lifted from every member not yet reaped,
//    so a live agent is never left fenced (it would hold its children's results and refuse to
//    delegate for good). A crash mid-stop leaves the fence; owner start finishes that stop
//    (RecoveryService). The lift reads only the store: after an abort hc may be unreachable, and
//    lifting the fence of an agent that did die is harmless.
//
// Descendants are found by the ownerSessionId chain of mailbox states and by pelegate.owner
// labels, never by `parent`: outlive_parent children keep a stale pointer (design 4.6).

import type { HcBackend, HcTerminal, TerminalId } from "../../ports/hc.ts";
import type { AgentState } from "../../ports/records.ts";
import type { Clock, Logger } from "../../ports/runtime.ts";
import type { MailboxEntry, MailboxId, MailboxStore } from "../../ports/store.ts";
import type { Settings } from "../../settings/schema.ts";
import { ranOnClaude } from "./claude-child.ts";
import { LABEL_LABEL, LABEL_OWNER, LABEL_RUN, LABEL_SCOPE } from "./hc-labels.ts";
import { terminate, type TerminateDeps } from "./terminate.ts";
import type { StoppedTasks } from "../../ports/services.ts";

export interface ReapDeps {
  hc: Pick<HcBackend, "hello" | "list" | "get" | "interrupt" | "kill" | "rm">;
  store: Pick<MailboxStore, "scan" | "readState" | "writeState" | "hasClaudeFiles">;
  clock: Clock;
  logger: Logger;
  settings: Pick<Settings, "delegation" | "launch">;
  scopeId: string;
  /** Lets `terminate` signal a child's process so its background tasks shut down gracefully. */
  signalProcess?: TerminateDeps["signalProcess"];
}

/** The reap dependencies of a service, so every caller gives `terminate` the same signaller. */
export function reapDepsOf(
  d: Pick<ReapDeps, "hc" | "store" | "clock" | "logger" | "settings" | "signalProcess">,
  scopeId: string,
): ReapDeps {
  const { hc, store, clock, logger, settings, signalProcess } = d;
  return {
    hc,
    store,
    clock,
    logger,
    settings,
    scopeId,
    ...(signalProcess ? { signalProcess } : {}),
  };
}

/** One agent to reap: from a mailbox state, or only from a terminal's labels. */
export interface ReapTarget {
  label: string;
  runId: string;
  state?: AgentState;
  mailbox?: MailboxId;
  terminal?: HcTerminal;
}

/** hc terminals and mailbox states of the scope, read together. */
export interface ScopeWorld {
  coreId: string;
  /** Every terminal of this scope, finished ones included. */
  terminals: HcTerminal[];
  /** Every mailbox of this scope, whatever its owner. */
  scope: MailboxEntry[];
}

export interface ReapOptions {
  /** Close on result: a settled state stays settled; only cut-short agents are marked exited. */
  keepSettled: boolean;
  signal: AbortSignal;
}

export interface ReapReport {
  /** Labels of agents now stopped, roots first, then by level. */
  stopped: string[];
  removed: TerminalId[];
  /** Stopped agents that last reported background tasks, with how their shutdown went. */
  tasks: StoppedTasks[];
  /** Labels whose kill could not be confirmed or that were not stopped. */
  unconfirmed: string[];
  warnings: string[];
  /** Run ids in the order their terminals were reaped (for tests and traces). */
  order: string[];
  /** `delegation.stopMaxRounds` was reached with agents still pending. */
  boundHit: boolean;
}

export async function readScopeWorld(deps: ReapDeps, signal: AbortSignal): Promise<ScopeWorld> {
  return readWorld(deps, signal, () => deps.store.scan(deps.scopeId));
}

/**
 * `readScopeWorld` for the retention pass: the scope's mailboxes are scanned in steps of
 * `batchSize`, with a turn for the event loop (`clock.sleep(0)`) between steps, so a scan over a
 * slow file system does not hold the main thread. Stop and delegation paths keep the one-pass read.
 */
export async function readScopeWorldStepped(
  deps: ReapDeps & { store: Pick<MailboxStore, "scanBatches"> },
  signal: AbortSignal,
  batchSize: number,
): Promise<ScopeWorld> {
  return readWorld(deps, signal, async () => {
    const steps = deps.store.scanBatches(batchSize, deps.scopeId);
    for (;;) {
      signal.throwIfAborted();
      const step = steps.next();
      if (step.done) return step.value;
      await deps.clock.sleep(0, signal);
    }
  });
}

async function readWorld(
  deps: ReapDeps,
  signal: AbortSignal,
  scanScope: () => ReturnType<MailboxStore["scan"]> | Promise<ReturnType<MailboxStore["scan"]>>,
): Promise<ScopeWorld> {
  const hello = await deps.hc.hello(signal);
  const listed = await deps.hc.list({ all: true, labels: { [LABEL_SCOPE]: deps.scopeId } }, signal);
  signal.throwIfAborted();
  const scan = await scanScope();
  for (const issue of scan.issues) deps.logger.warn(issue.message, { mailbox: issue.mailbox });
  return { coreId: hello.core.id, terminals: listed.terminals, scope: scan.entries };
}

export function targetOf(world: ScopeWorld, entry: MailboxEntry): ReapTarget {
  const terminal = world.terminals.find((t) => t.labels[LABEL_RUN] === entry.state.runId);
  return {
    label: entry.state.label,
    runId: entry.state.runId,
    state: entry.state,
    mailbox: entry.mailbox,
    ...(terminal ? { terminal } : {}),
  };
}

/** The pi session ids whose children belong to the given targets. */
function ownersOf(targets: readonly ReapTarget[]): Set<string> {
  return new Set(
    targets.flatMap((t) => {
      const ids: string[] = [];
      if (t.state?.piSessionId) ids.push(t.state.piSessionId);
      return ids;
    }),
  );
}

/** Direct children of `owners` in `world` whose run is not in `seen` (which this adds them to). */
export function childrenIn(
  world: ScopeWorld,
  owners: ReadonlySet<string>,
  seen: Set<string>,
): ReapTarget[] {
  const next: ReapTarget[] = [];
  for (const entry of world.scope) {
    if (seen.has(entry.state.runId) || !owners.has(entry.state.ownerSessionId)) continue;
    seen.add(entry.state.runId);
    next.push(targetOf(world, entry));
  }
  for (const terminal of world.terminals) {
    const run = terminal.labels[LABEL_RUN];
    if (!run || seen.has(run) || !owners.has(terminal.labels[LABEL_OWNER] ?? "")) continue;
    seen.add(run);
    next.push({ label: terminal.labels[LABEL_LABEL] ?? terminal.address, runId: run, terminal });
  }
  return next;
}

/** The whole subtree under `roots` (roots included) as one snapshot walk, by level. */
export function walkSubtree(world: ScopeWorld, roots: readonly ReapTarget[]): ReapTarget[][] {
  const seen = new Set(roots.map((r) => r.runId));
  const levels: ReapTarget[][] = [[...roots]];
  for (let frontier: ReapTarget[] = [...roots]; frontier.length > 0;) {
    const next = childrenIn(world, ownersOf(frontier), seen);
    if (next.length > 0) levels.push(next);
    frontier = next;
  }
  return levels;
}

/**
 * Sets the stop fence on each target's mailbox state (same run only). The state is otherwise
 * written by the child; re-reading it immediately before the write keeps the overlap to one
 * synchronous step.
 * TODO(#43) P3: a child write between this read and write is lost; closing it needs
 * a compare-and-swap or a lock in the MailboxStore port.
 */
export function fence(deps: ReapDeps, targets: readonly ReapTarget[]): void {
  for (const target of targets) {
    if (!target.mailbox) continue;
    try {
      const state = deps.store.readState(target.mailbox);
      if (!state || state.runId !== target.runId || state.stoppingAt !== undefined) continue;
      // An exited agent is already dead, so there is nothing to fence; and the fence marks an
      // exit as a stop (agent-state reads it as done), which would turn a crash into "done".
      if (state.lifecycle === "exited") continue;
      deps.store.writeState(target.mailbox, { ...state, stoppingAt: deps.clock.now() });
    } catch (error) {
      deps.logger.warn(`Could not fence ${target.label} before stopping it: ${errorText(error)}`, {
        label: target.label,
      });
    }
  }
}

/** Cancels the fence of `targets` (same run only): the stop that set it did not finish. */
export function unfence(deps: ReapDeps, targets: readonly ReapTarget[]): void {
  for (const target of targets) {
    if (!target.mailbox) continue;
    try {
      const state = deps.store.readState(target.mailbox);
      if (!state || state.runId !== target.runId || state.stoppingAt === undefined) continue;
      const next = { ...state };
      delete next.stoppingAt;
      deps.store.writeState(target.mailbox, next);
    } catch (error) {
      deps.logger.warn(
        `Could not lift the stop fence of ${target.label} after the stop was cancelled: ${errorText(error)}. It cannot delegate until it is stopped or, for a pi agent, resumed.`,
        { label: target.label },
      );
    }
  }
}

/** The child is proven dead: record it. Never called after an unconfirmed kill. */
function markExited(deps: ReapDeps, target: ReapTarget, keepSettled: boolean): void {
  const { mailbox, state: seen } = target;
  if (!mailbox || !seen) return;
  try {
    const state = deps.store.readState(mailbox) ?? seen;
    if (state.runId !== seen.runId || state.lifecycle === "exited") return;
    if (keepSettled && state.lifecycle === "settled") return;
    deps.store.writeState(mailbox, { ...state, lifecycle: "exited", updatedAt: deps.clock.now() });
  } catch (error) {
    deps.logger.warn(`Could not mark ${seen.label} exited: ${errorText(error)}`, {
      label: seen.label,
    });
  }
}

/**
 * Fences and reaps `roots` and everything below them, top-down, to a fixpoint (see the header).
 * `world` is the snapshot the caller already read; it is read again after each level.
 */
export async function reapSubtree(
  deps: ReapDeps,
  world: ScopeWorld,
  roots: readonly ReapTarget[],
  options: ReapOptions,
): Promise<ReapReport> {
  const report: ReapReport = {
    stopped: [],
    removed: [],
    tasks: [],
    unconfirmed: [],
    warnings: [],
    order: [],
    boundHit: false,
  };
  const fenced = walkSubtree(world, roots).flat();
  const stoppedRuns = new Set<string>();
  try {
    await reapLevels(deps, world, roots, options, report, fenced, stoppedRuns);
  } catch (error) {
    unfence(
      deps,
      fenced.filter((t) => !stoppedRuns.has(t.runId)),
    );
    throw error;
  }
  return report;
}

async function reapLevels(
  deps: ReapDeps,
  world: ScopeWorld,
  roots: readonly ReapTarget[],
  options: ReapOptions,
  report: ReapReport,
  fenced: ReapTarget[],
  stoppedRuns: Set<string>,
): Promise<void> {
  const { hc, clock, logger, settings, signalProcess } = deps;
  const { signal } = options;
  fence(deps, fenced);
  const seen = new Set(roots.map((r) => r.runId));
  const reaped: ReapTarget[] = [];
  let level: ReapTarget[] = [...roots];
  for (let round = 0; level.length > 0; round++) {
    if (round >= settings.delegation.stopMaxRounds) {
      report.boundHit = true;
      const pending = level.map((t) => t.label);
      report.unconfirmed.push(...pending);
      report.warnings.push(
        `Stopping reached delegation.stopMaxRounds (${settings.delegation.stopMaxRounds} levels) with agents still pending: ${pending.join(", ")}. They are fenced but may still run; call stop_agent again, or raise delegation.stopMaxRounds if the tree is that deep.`,
      );
      break;
    }
    fenced.push(...level.filter((t) => !fenced.some((f) => f.runId === t.runId)));
    fence(deps, level);
    const live = level.filter((t) => t.terminal);
    report.order.push(...live.map((t) => t.runId));
    const results = await Promise.all(
      level.map(async (target) => {
        if (!target.terminal)
          return { target, status: "gone" as const, notes: [] as string[], killed: false };
        const drainMs = settings.delegation.stopTasksGraceMs;
        const done = await terminate(
          { hc, clock, logger, settings, ...(signalProcess ? { signalProcess } : {}) },
          {
            terminal: target.terminal.address,
            runId: target.runId,
            ...(target.state?.coreId === undefined ? {} : { expectedCoreId: target.state.coreId }),
            interrupt: true,
            ...(drainMs > 0 ? { drainMs } : {}),
            ...(target.mailbox &&
            target.state &&
            ranOnClaude(deps.store, target.mailbox, target.state)
              ? { claude: true }
              : {}),
            signal,
          },
        );
        return { target, status: done.status, notes: done.warnings, killed: done.killed };
      }),
    );
    for (const { target, status, notes, killed } of results) {
      report.warnings.push(...notes);
      const address = target.terminal?.address;
      if (status === "aborted") throw new DOMException("stop aborted", "AbortError");
      if (status === "removed" || status === "gone") {
        report.stopped.push(target.label);
        stoppedRuns.add(target.runId);
        if (status === "removed" && address) report.removed.push(address);
        noteTasks(report, target, killed ? "killed" : "exited");
        markExited(deps, target, options.keepSettled);
      } else if (status === "unverified") {
        noteTasks(report, target, "unconfirmed");
        report.unconfirmed.push(target.label);
        report.warnings.push(
          `${target.label}: kill sent, exit unconfirmed (terminal ${address}); it is not marked exited. Check it with hc and retry stop_agent.`,
        );
      } else {
        noteTasks(report, target, "unconfirmed");
        report.unconfirmed.push(target.label);
        report.warnings.push(
          `${target.label}: not stopped (terminal ${address}); see the notes above for why.`,
        );
      }
    }
    reaped.push(...level);
    // Re-read: anything started under a reaped agent since the last walk joins the next level.
    const fresh = await readScopeWorld(deps, signal);
    level = childrenIn(fresh, ownersOf(reaped), seen);
  }
}

/** Records what happened to the tasks a live agent last reported (none reported: nothing to say). */
function noteTasks(report: ReapReport, target: ReapTarget, outcome: StoppedTasks["outcome"]): void {
  const held = target.state?.backgroundTasks;
  if (!held || !target.terminal) return;
  report.tasks.push({ label: target.label, count: held.count, ids: held.ids, outcome });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
