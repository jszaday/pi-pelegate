// The MCP server of a delegated Claude Code child (docs/cli.md, "Claude Code as a delegated child"),
// with injected dependencies like the hooks in child-main.ts. It mirrors runtime/child-root.ts
// without pi: the server process runs the same `ChildRuntime` as a pi child, over a
// `ClaudeChildSession` whose two directions are the file queues in adapters/claude-queue.ts.
// With the `owner` factory, a child whose bootstrap depth is below `delegation.maxAgentDepth` also
// gets the owner services, and its result is held while its own children have not been heard. It is
// offered the owner tools when its definition lists agents or it already owns some. Without the
// owner side it gets the child tools and `whoami` only. Either way a result is held while a
// text is still on its way into the conversation, and the owner is told once (per server process)
// about one that stays there while no turn runs (the server cannot start a hook in an idle session).

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  openChildWake,
  type ChildWake,
  type OpenChildWake,
} from "../adapters/claude-owner-notifier.ts";
import { ClaudeChildSession } from "../adapters/claude-child-session.ts";
import { openClaudeQueues } from "../adapters/claude-queue.ts";
import { KINDS } from "../kinds/registry.ts";
import { envelope, inlineText } from "../kinds/sender-envelope.ts";
import type { IdGen, Logger, TimerHandle } from "../ports/runtime.ts";
import type { ChildStartup } from "../ports/services.ts";
import type { HcBackend } from "../ports/hc.ts";
import type { MailboxChangeSink } from "../ports/store.ts";
import type { TraceSink } from "../ports/trace.ts";
import { settingsFromSnapshot } from "../settings/resolve.ts";
import type { Settings } from "../settings/schema.ts";
import { ChildRuntime } from "../services/child-runtime.ts";
import { NO_TRACE } from "../services/shared/trace.ts";
import { FileEvidenceStore } from "../store/evidence.ts";
import { FileMailboxStore } from "../store/mailbox.ts";
import { resolveResultRef } from "../store/result-refs.ts";
import {
  childIdentityOf,
  endInterruptedTurn,
  otherRun,
  toolsListedMarker,
  type ChildContext,
} from "./child-main.ts";
import type { McpTool } from "./mcp.ts";
import {
  MCP_CHILD_TOOL_DEFS,
  mcpTools,
  type ChildOwner,
  type OpenChildOwner,
} from "./mcp-tools.ts";
import { EXIT_OK } from "./run.ts";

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

export interface ChildMcpDeps {
  ctx: ChildContext;
  ids: IdGen;
  logger: Logger;
  pelegateVersion: string;
  /** The local settings; the runtime replaces all but `ui` with the owner's snapshot. */
  settings: Settings;
  hc: Pick<HcBackend, "get">;
  /** The process's recorder, which the hc client has too. Absent: nothing is recorded. */
  trace?: TraceSink;
  /** Builds the owner side (cli/owner-main.ts). Absent: this child cannot delegate. */
  owner?: OpenChildOwner;
  /** The queues and marks behind this child's wake path (default: `openChildWake`). */
  openWake?: OpenChildWake;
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
  // Before anything is opened: a server left from an earlier run of this label serves nothing.
  const stale = otherRun(ctx);
  if (stale !== undefined) throw new Error(stale);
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
  let opened: ChildWake | undefined;
  const openWake = (): ChildWake =>
    (opened ??= (deps.openWake ?? openChildWake)({
      queues,
      dataRoot,
      mailbox: identity.child.mailbox,
      clock: ctx.clock,
      logger,
      alert: (text, level) => logger[level === "warning" ? "warn" : level](text),
    }));
  let owner: ChildOwner | undefined;
  let ownerSettings: Settings | undefined;
  if (deps.owner) {
    let bootstrap: ReturnType<typeof store.readBootstrap>;
    try {
      bootstrap = store.readBootstrap(identity.child.mailbox);
    } catch (error) {
      logger.warn(
        `pelegate could not read the owner's bootstrap record: ${JSON.stringify(error instanceof Error ? error.message : String(error))}. Ask the owner to stop this agent and start it again.`,
      );
    }
    // Read now because `tools/list` is answered before the runtime has applied the snapshot. An
    // invalid snapshot fails startup in the runtime; it grants no owner tools here either.
    const snapshot = bootstrap ? settingsFromSnapshot(bootstrap.settings) : undefined;
    const invalid = snapshot !== undefined && snapshot.issues.length > 0;
    if (invalid)
      logger.error(
        `pelegate: the settings snapshot in the owner's bootstrap record is invalid, so this agent may not delegate. Action: check that the owner and this agent run the same pelegate version, then ask the owner to stop this agent and start it again. Cause: ${JSON.stringify(snapshot.issues.map((issue) => issue.message).join("; "))}`,
      );
    else if (snapshot) ownerSettings = { ...snapshot.settings, ui: deps.settings.ui };
    const built = invalid
      ? {}
      : deps.owner({
          identity,
          settings: ownerSettings ?? deps.settings,
          bootstrap,
          clock: ctx.clock,
          ids: deps.ids,
          logger,
          pelegateVersion: deps.pelegateVersion,
          notifier: () => openWake().notifier,
          // A Claude child has no approval hook (#236), so it may approve nothing alone (#403).
          ownAuthority: {
            mayRun: () => false,
            granted: (tool) => rt.granted(tool),
            passUp: (call, signal) => rt.passUp(call, signal),
          },
        });
    owner = built.owner;
    if (built.problem !== undefined) logger.error(built.problem);
  }
  /** Why the owner services did not start; this agent's own agents then cannot report to it. */
  let ownerFailure: string | undefined;
  // Every child needs it: without an owner side too, a late owner message holds the result.
  const wake = openWake();
  /** Startup is done, so the runtime hears settles and knows about this agent's own agents. */
  let listening = false;
  const session = new ClaudeChildSession({
    sessionId: ctx.sessionId,
    queues,
    clock: ctx.clock,
    logger,
    takeOver: () => wake.takeOver(),
    // Not before the runtime listens: an event only the listener below heard would be lost.
    ready: () => listening && closed === undefined,
    // As long as a result write is tried: a late turn's message has no other retry.
    retry: () => ({
      delayMs: effective().mailbox.childRetryMs,
      attempts: effective().mailbox.resultWriteMaxAttempts,
    }),
    turnRunning: () => wake.turnRunning(),
    endTurn: () => {
      const turn = queues.marks.turnStartedAt();
      try {
        endInterruptedTurn(queues, ctx.clock.now(), (m) => logger.warn(m));
      } catch (error) {
        unrecordedEnd = { turn };
        throw error;
      }
    },
  });
  /** The interrupted turn whose end could not be recorded: it still reads as running. */
  let unrecordedEnd: { turn: number | undefined } | undefined;
  // `hook stop` sets the waiting mark with each settle. It is cleared here once that settle is
  // resolved: the request is finished, however it finished, or none is open at all.
  const writeState = store.writeState.bind(store);
  store.writeState = (mailbox, state) => {
    writeState(mailbox, state);
    if (mailbox === identity.child.mailbox && state.activeRequestId === undefined)
      wake.noteWaiting(false);
  };
  try {
    if (store.readState(identity.child.mailbox)?.activeRequestId === undefined)
      wake.noteWaiting(false);
  } catch (error) {
    logger.warn(
      `pelegate could not read this agent's state: ${JSON.stringify(error instanceof Error ? error.message : String(error))} Action: check that the mailbox directory is readable; until then an idle agent may be woken once for nothing.`,
    );
  }
  // A settle read with no request open (a turn after the result) writes no state, so clear here.
  session.onSettled(() => {
    if (store.readState(identity.child.mailbox)?.activeRequestId === undefined)
      wake.noteWaiting(false);
  });
  const marker = toolsListedMarker(identity.child.mailbox);
  rmSync(marker, { force: true }); // an earlier process's answer is not this one's
  session.open(); // before start(): the request is about to enter the queue
  const rt = new ChildRuntime({
    clock: ctx.clock,
    ids: deps.ids,
    logger,
    trace: deps.trace ?? NO_TRACE,
    settings: deps.settings,
    identity,
    pelegateVersion: deps.pelegateVersion,
    store,
    evidence,
    hc: deps.hc,
    session,
    realCwd: deps.realCwd,
    ownTools: () => tools.map((t) => t.name),
    // The result of a turn waits for this agent's children, and for a text on its way to it.
    shouldDeferSettle: () =>
      (ownerFailure === undefined && (owner?.holdsResult() ?? false)) ||
      wake.mustHold(session.settledAt()),
    ...(owner
      ? {
          // Named in a result that ends as interrupted, which is not held for them.
          runningDelegations: () => owner.runningAgents(),
          onRevoked: (tool: string) => owner.revokeBelow(tool),
        }
      : {}),
  });
  runtime = rt;
  // Why the owner tools refuse to run: they are listed from the bootstrap before startup has
  // verified this process, and only a verified child may start or steer agents.
  let refusal: string | undefined =
    "pelegate has not finished starting this agent, so it cannot use its own agents yet. Action: call the tool again in a moment.";
  const served = mcpTools({
    settings: owner ? ownerSettings! : deps.settings,
    currentSettings: effective,
    identity,
    clock: ctx.clock,
    insideHc: identity.terminalId !== undefined,
    log: (m) => logger.warn(m),
    child: rt,
    ...(owner?.offersTools
      ? {
          owner: {
            ...owner.services,
            delegation: rt.gateDelegation(owner.services.delegation),
          },
        }
      : {}),
  });
  const childTools = new Set(MCP_CHILD_TOOL_DEFS.map((def) => def.name));
  const tools = served.map((tool) =>
    childTools.has(tool.name)
      ? tool
      : {
          ...tool,
          call: async (args: Parameters<typeof tool.call>[0]) => {
            const why = refusal ?? ownerFailure;
            return why === undefined ? tool.call(args) : { isError: true, text: why };
          },
        },
  );
  const abort = new AbortController();
  let closed: Promise<void> | undefined;
  const started = rt
    .start(abort.signal)
    .then(async (startup) => {
      if (startup.status === "failed") {
        refusal = `pelegate refused this agent's startup, so it cannot use its own agents. ${startup.action} Cause: ${JSON.stringify(startup.message)}`;
        logger.error(`pelegate child did not start: ${startup.message} ${startup.action}`);
      } else {
        refusal = undefined;
        if (owner && !abort.signal.aborted) await startOwner(owner);
        listening = true;
      }
      return startup;
    })
    .catch((error: unknown) => {
      refusal = `pelegate could not start this agent, so it cannot use its own agents: ${JSON.stringify(error instanceof Error ? error.message : String(error))}. Action: ask the owner to stop this agent and start it again.`;
      if (!abort.signal.aborted)
        logger.error(
          `pelegate could not start this agent's runtime: ${error instanceof Error ? error.message : String(error)}. Ask the owner to stop this agent and start it again.`,
        );
      return undefined;
    });
  async function startOwner(o: ChildOwner): Promise<void> {
    try {
      await o.start(abort.signal);
    } catch (error) {
      if (!abort.signal.aborted) await giveUpOwnAgents(o, error);
    }
  }
  /**
   * Without its owner services this agent hears nothing from its own agents. Delegation is refused,
   * its result no longer waits for them, and its owner is told. Agents it already had are not
   * stopped here; close on result of this agent stops them like any other descendant.
   */
  async function giveUpOwnAgents(o: ChildOwner, error: unknown): Promise<void> {
    const cause = JSON.stringify(error instanceof Error ? error.message : String(error));
    let held = false;
    let working = "";
    try {
      held = o.holdsResult();
      working = o.runningAgents().map(inlineText).join(", ");
    } catch (failure) {
      logger.warn(
        `pelegate could not list this agent's own agents. Action: check that the mailbox directory is readable. Cause: ${JSON.stringify(failure instanceof Error ? failure.message : String(failure))}`,
      );
    }
    ownerFailure = `pelegate could not start the services behind this agent's own agents, so it cannot use them and their reports do not reach it. Action: finish without them; the owner can stop this agent and start it again. Cause: ${cause}`;
    logger.error(ownerFailure);
    // Set first: the wake below can fail, and the warning must not depend on it.
    untold = `Warning: this agent could not start the services behind its own agents. It cannot delegate, and its result does not wait for agents it already had.${working === "" ? "" : ` Still working and not stopped: ${working}. stop_agent on this agent, and close on result when it is on, stop them, and their results are then not read.`} Start a new agent if the work needs delegation. Cause: ${cause}`;
    // A turn may have ended already with its result held for them, and no other turn is coming.
    if (held)
      try {
        session.sendUserMessage(
          envelope({
            from: { role: "pelegate" },
            kind: "attention",
            body: "Reports from your agents cannot reach you. Do not wait for them: finish your assignment and end your turn.",
          }),
          "prompt",
        );
      } catch (failure) {
        logger.error(
          `pelegate could not tell this agent that its agents' reports cannot reach it. Action: ask the owner to stop this agent and start it again. Cause: ${JSON.stringify(failure instanceof Error ? failure.message : String(failure))}`,
        );
      }
    await tellFailure();
  }
  /** The warning about that failure, until the owner has been sent it. */
  let untold: string | undefined;
  let telling = false;
  async function tellFailure(): Promise<void> {
    if (untold === undefined || telling) return;
    telling = true;
    try {
      if (await tellOwner(untold)) untold = undefined;
    } finally {
      telling = false;
    }
  }
  /**
   * Writes a message to the owner under the open request, or else the finished one. False when
   * there is neither yet, or the write was refused; the caller then tries again at a later scan.
   */
  async function tellOwner(text: string): Promise<boolean> {
    const state = store.readState(identity.child.mailbox);
    const open = state?.activeRequestId;
    const requestId = open ?? state?.completedRequestId;
    if (!state || requestId === undefined) return false;
    if (open !== undefined) {
      const sent = await rt.notifyOwner({ text });
      if (!sent.ok)
        logger.warn(
          `pelegate could not send the owner a warning about this agent. ${sent.error.action} Cause: ${JSON.stringify(sent.error.message)}`,
        );
      return sent.ok;
    }
    // ChildRuntime.notifyOwner needs an open request; after it closed (an interrupt) the same
    // record is written here, under the finished request.
    await store.append(identity.child.mailbox, "ownerMessage", {
      version: state.version,
      id: deps.ids.uuid(),
      runId: state.runId,
      ownerSessionId: state.ownerSessionId,
      scopeId: state.scopeId,
      label: state.label,
      ...(identity.terminalId !== undefined ? { terminalId: identity.terminalId } : {}),
      createdAt: ctx.clock.now(),
      kind: "ownerMessage",
      requestId,
      piSessionId: session.sessionId(),
      text,
    });
    return true;
  }
  /**
   * The first scan at which hc reported the session idle while the hooks said a turn ran.
   */
  let idleSeen: { at: number; turn: number | undefined } | undefined;
  /**
   * A turn that ends without a Stop hook (Esc in the terminal) stays recorded as running, so no
   * hook queues an unseen text again. When hc reports the session idle at two scans in a row (the
   * words a stop's grace wait trusts, services/shared/terminate.ts), record the turn as ended at the
   * first of them: a turn started after that one stays running. No result is sent or changed.
   */
  async function correctTurnMark(): Promise<void> {
    const terminalId = identity.terminalId;
    if (terminalId === undefined || !wake.turnRunning()) {
      idleSeen = undefined;
      return;
    }
    const at = ctx.clock.now(); // before the question: a turn that starts meanwhile is later
    const turn = queues.marks.turnStartedAt();
    let word: string | undefined;
    try {
      word = (await deps.hc.get(terminalId))?.status?.state;
    } catch (error) {
      logger.debug(
        `pelegate could not ask hc whether this agent is idle: ${JSON.stringify(error instanceof Error ? error.message : String(error))} Action: none; it asks again at the next scan.`,
      );
    }
    if (word !== "idle" && word !== "done") idleSeen = undefined;
    else if (idleSeen === undefined || idleSeen.turn !== turn) idleSeen = { at, turn };
    else {
      queues.marks.noteTurnEnded(idleSeen.at);
      idleSeen = undefined;
    }
  }
  /** The queue time of the stuck text the owner was last told about. */
  let toldSince: number | undefined;
  /** Tells the owner, once per stuck text, that this agent has one and is not waking. */
  async function watchStuck(): Promise<void> {
    const since = wake.pendingSince();
    if (since === undefined || since === toldSince) return;
    const interrupted = unrecordedEnd && unrecordedEnd.turn === queues.marks.turnStartedAt();
    if (wake.turnRunning() && !interrupted) return;
    const quietFrom = Math.max(since, queues.marks.turnEndedAt() ?? since);
    if (ctx.clock.now() - quietFrom <= effective().health.blockedAttentionMs) return;
    const text = `This agent has ${wake.pendingCount()} message(s) it has not read, and it is not waking to read them. Nothing was stopped or dropped. Check it with inspect_agent; typing any prompt in its terminal lets it continue, or stop it and start a new one.`;
    if (!(await tellOwner(text))) return;
    toldSince = since;
  }
  // As often as the other attention checks; re-armed so the owner's snapshot of the interval applies.
  let stuckTimer: TimerHandle;
  let scanning = false;
  const scan = () => {
    stuckTimer = ctx.clock.setTimeout(() => {
      scan();
      // Not before startup verified this process, and one scan at a time.
      if (refusal !== undefined || scanning) return;
      scanning = true;
      correctTurnMark()
        .then(watchStuck)
        .then(tellFailure)
        .catch((error: unknown) =>
          logger.warn(
            `pelegate could not check for undelivered text: ${JSON.stringify(error instanceof Error ? error.message : String(error))} Action: check that the mailbox directory is readable; if the agent stays idle, stop it and start a new one.`,
          ),
        )
        .finally(() => (scanning = false));
    }, effective().health.staleScanMs);
  };
  scan();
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
          stuckTimer.cancel();
          if (owner) await owner.close(started, () => rt.stop());
          else {
            await started;
            await rt.stop();
          }
          wake.dispose();
          session.dispose();
        } finally {
          notices?.close();
        }
      })();
      return closed; // once: a signal and the end of input can both ask
    },
  };
}
