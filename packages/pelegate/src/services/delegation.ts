// DelegationService: delegate, resume and stop (design sections 3, 4.3, 4.5, 4.6; amendments A9,
// R2, R6, R8, R11, R12, R13, R17, R19).
//
// Flow of a launch (delegate and resume share it):
//   1. cheap checks that touch nothing: request shape, override gates, hc reachable, depth,
//      definition, files (snapshotted into evidence), launch plan, pi path and cwd.
//   2. one serialized section: live agents and the scope-wide count are read from the mailboxes and
//      hc, capacity is checked, the label is chosen, the mailbox is claimed and the bootstrap, the
//      initial `starting` state and the request are written. Serializing makes two parallel tool
//      calls see each other's reservation.
//   3. `terminal.run` with the labels, then a wait for the child's startup outcome that races hc
//      `finished`/`removed` (fail fast, R6) and `launch.startupTimeoutMs`.
//   4. any failure, abort or timeout rolls back through the shared `terminate` (no interrupt) and
//      restores the mailbox, so nothing is left behind (A9). A cut-off `terminal.run` with no
//      terminal to stop (hc may still create it, #158) revokes the launch: the mailbox is restored
//      only under the startup claim, so a late child finds nothing to start from. No rollback
//      deletes what a child wrote for the owner.
//
// Decisions:
// - Not a Lifecycle (R1 does not apply), but every wait goes through Clock and an AbortSignal, and
//   `dispose()` aborts launches in flight (they roll back), so /reload cannot leave a half launch.
// - After the child holds its claim only the child writes AgentState. The owner writes it again
//   only when the child is proven dead: stop marks `exited` after hc reports the terminal removed
//   or gone, never after an unconfirmed kill (FM-20).
// - A label stays reserved while its mailbox exists (stop keeps the mailbox so `resume_agent` can
//   read its results); an explicit label that is taken fails with `label_taken`, and omitting the
//   label picks a free one.
// - Resume reuses the mailbox of the agent that ran the session, so result numbers continue; on a
//   failed resume the previous state and bootstrap are restored and the new request deleted.
// - Resume starts an agent, so a child may resume only an agent whose definition it may start now:
//   its owner may have started it again with a shorter list since it launched that agent.
// - The resumed agent's definition comes from its mailbox state; a session without a retained
//   mailbox cannot be resumed (`not_found`), because pelegate cannot tell which definition ran it.
// - Preflight of the pi path and the cwd (FM-13, FM-56) uses the `LaunchHost` port: services have
//   no filesystem access.
// - Rollback runs without the caller's signal (an aborted signal would skip it); its waits are
//   bounded by `delegation.stopVerifyTimeoutMs` and hc's own call timeout.

import { resumeAdvice } from "../kinds/resume-advice.ts";
import { checkCapacity, checkScopeCapacity, occupiesSlot } from "../core/capacity.ts";
import { deriveLabel, isValidLabel, parseResultRef } from "../core/correlation.ts";
import { finishedAt } from "../core/agent-state.ts";
import { checkDepth } from "../core/depth.ts";
import { launchModel } from "../core/launch-args.ts";
import { UUID_PATTERN } from "../kinds/patterns.ts";
import type {
  AgentDefinition,
  DefinitionCatalog,
  Harness,
  LaunchPlan,
  TierChoice,
  Translation,
} from "../ports/definitions.ts";
import type { HcBackend, HcReadResult, HcTerminal, TerminalId } from "../ports/hc.ts";
import type {
  AgentState,
  BootstrapRecord,
  RequestRecord,
  StartupEcho,
  StartupOutcome,
} from "../ports/records.ts";
import type { Env, SignalProcess } from "../ports/runtime.ts";
import type {
  DelegateRequest,
  DelegateResult,
  ModelSource,
  DelegationService,
  Liveness,
  Outcome,
  ResumeRequest,
  StopResult,
} from "../ports/services.ts";
import type {
  EvidenceStore,
  MailboxEntry,
  MailboxId,
  MailboxStore,
  Release,
  SessionFileInfo,
  SessionReader,
} from "../ports/store.ts";
import { serializeSettings } from "../settings/resolve.ts";
// TODO(#82): P3. Imports Claude Code launch code into the neutral services (see services/launch.ts).
import {
  isClaudeTrustStatus,
  looksLikeClaudeTrustPrompt,
  type ClaudeRuntimePaths,
} from "../core/claude-launch.ts";
import { refusedClaudeFlag } from "../kinds/claude-plugins.ts";
import { claudePlugins, type ClaudePlugins } from "./claude-plugins.ts";
import { buildLaunch, childEnv, claudeProviderProblem, type LaunchHost } from "./launch.ts";
import { isAbortError } from "./shared/abort.ts";
import { ranOnClaude } from "./shared/claude-child.ts";
import {
  isSizeLimitError,
  prepareAttachments,
  type AttachmentOptions,
  type PreparedMessage,
} from "./shared/attachments.ts";
import type { CommonDeps } from "./shared/deps.ts";
import { isHcError, isHcUnreachableKind } from "./shared/hc-errors.ts";
import { LABEL_RUN, LABEL_SCOPE } from "./shared/hc-labels.ts";
import { LifecycleGuard } from "./shared/lifecycle-guard.ts";
import { findOwnedAgent } from "./shared/owned-agents.ts";
import { fail, ok, type Failure } from "./shared/outcome.ts";
import { isTerminated, terminate } from "./shared/terminate.ts";
import { traced } from "./shared/trace.ts";
import { isFenced } from "./shared/stop-fence.ts";
import {
  readScopeWorld,
  reapDepsOf,
  reapSubtree,
  targetOf,
  walkSubtree,
  type ReapDeps,
} from "./shared/reap.ts";
import { readMailboxView } from "./status-facts.ts";

/** Request files: only this session's results, always the snapshot reference, abort rethrown. */
const REQUEST_ATTACHMENTS: AttachmentOptions = {
  results: "session",
  embedded: "reference",
  abort: "throw",
};

/**
 * Everything the composition root wires. `settings` is the owner's resolved settings, which are
 * also serialized into every bootstrap (A8).
 */
export interface DelegationDeps extends CommonDeps {
  hc: HcBackend;
  store: MailboxStore;
  evidence: EvidenceStore;
  sessions: SessionReader;
  /** Built with pi's frontmatter parser, `requiredTools`, `extraGlobalRoots` and `loadContextFiles` (D2). */
  catalog: DefinitionCatalog;
  /** Absolute pi path and directory checks, implemented in adapters/. */
  host: LaunchHost;
  /** The owner's environment (the Env adapter); filtered by `launch.envPassthrough`. */
  ownerEnv: Env;
  /** Whether this owner trusts the project in `cwd`, which its child there then does too. */
  trustsProject(cwd: string): boolean;
  /** Absolute path of the pi extension entry, passed to pi children as `--extension` (see `LaunchInput`). */
  extensionPath?: string;
  /** The node and `src/cli/main.ts` paths a Claude child's hooks and MCP server run; required to launch `harness: claude`. */
  claudeRuntime?: ClaudeRuntimePaths;
  /** definitions/ `translateNeutral`: `harness: any` becomes `harness` before any limit or launch. */
  translate(
    definition: AgentDefinition,
    harness: Harness,
    namePrefix?: string,
    choice?: TierChoice,
  ): Translation;
  /** definitions/ `asLeaf`: the definition as it must run at the depth limit (D2). */
  asLeaf(definition: AgentDefinition): AgentDefinition;
  /** definitions/ `definitionDelegationEnabled`: it lists agents and keeps delegate_agent. */
  delegationEnabled(definition: AgentDefinition): boolean;
  /** The owner's current model as `provider/id`, inherited by fresh children without a model (D1). */
  ownerModel?(): string | undefined;
  /**
   * Canonical real path of an existing directory, or `undefined` when it cannot be resolved.
   * Absent: the child's echoed working directory is not verified (services have no fs access).
   */
  realpath?(path: string, signal?: AbortSignal): Promise<string | undefined>;
  /**
   * Signals a child's process after proving the pid is its pi, so stop and close can let it shut
   * down gracefully (and its pi-bg tasks with it). Absent: the child is killed through hc.
   */
  signalProcess?: SignalProcess;
}

interface LaunchTarget {
  mode: "fresh" | "resume";
  definition: AgentDefinition;
  cwd: string;
  explicitLabel?: string;
  task: PreparedMessage;
  model?: string;
  thinking?: string;
  /**
   * Resume: the model and thinking level the agent last reported. They relaunch it as it ran,
   * without the override gate, because a resume is not a new choice.
   */
  keepModel?: string;
  keepThinking?: string;
  /** Resume: the model the agent last reported, used only to name what pi restores from the session. */
  reportedModel?: string;
  /** Resume: where the run record says the model came from (absent in older records). */
  storedSource?: ModelSource;
  /** Warnings the launch adds to its result (resume: stored values that were ignored). */
  notes?: string[];
  /** The child's depth. */
  depth: number;
  coreId: string;
  /** Resume: the session being continued and the retained agent whose mailbox is reused. */
  session?: SessionFileInfo;
  entry?: MailboxEntry;
}

/** What showed that a child of a failed launch ran, and whether it left a result. */
interface StartSign {
  found: string;
  result: boolean;
  /** The files could not be read: it may have run. */
  unsure?: boolean;
}

/**
 * What the failure says about a kept mailbox. Rollback removed the terminal, so inspect_agent
 * cannot read it, and list_agents hides an agent whose result was delivered unless asked. A Claude
 * Code child has no session file for read_agent_transcript (#74).
 */
function keptNotice(r: Reserved, started: StartSign): string {
  const { label, runId } = r;
  if (started.unsure)
    return ` The agent may have run before this failure: ${started.found}. The launch was not withdrawn and its mailbox is kept. Run id ${runId}.`;
  const transcript =
    r.target.definition.frontmatter.harness === "claude"
      ? ""
      : `read_agent_transcript ${label} shows what it did if a session file was saved.`;
  const left = started.result
    ? [`Its result is kept and reaches you as a result:${label} message.`, transcript]
    : [
        "It left no result.",
        transcript,
        `If list_agents with include_finished: true shows it as still working, run stop_agent for ${label}.`,
      ];
  return ` The agent ran before this failure: a child of this run had already started (${started.found}), so the launch was not withdrawn and its mailbox is kept. ${left.filter(Boolean).join(" ")} Run id ${runId}.`;
}

/** What a launch has reserved, for the wait and for rollback. */
interface Reserved {
  target: LaunchTarget;
  mailbox: MailboxId;
  release: Release;
  label: string;
  runId: string;
  requestId: string;
  sessionId: string;
  plan: LaunchPlan;
  /** A Claude child's plugin choice. */
  enabledPlugins?: Record<string, boolean>;
  /** The owner's model, injected as `--model` into a fresh launch whose plan names none. */
  ownerModel?: string;
  /** Where the model came from; persisted in the run record. */
  modelSource: ModelSource;
  /** The model the launch argv fixes (owner model, definition args, `launch.extraArgs`; last wins). */
  launchedModel?: string;
  /** The startup echo disagreed with the request; the failure's action is completed after rollback. */
  echoMismatch?: boolean;
  /** Resume only: what the mailbox held before this launch. */
  prior?: { state: AgentState; bootstrap?: BootstrapRecord };
}

/** hc and mailbox facts that admission and stop read together. */
interface World {
  coreId: string;
  /** Every terminal of this scope, finished ones included. */
  terminals: HcTerminal[];
  /** Every mailbox of this scope, whatever its owner. */
  scope: MailboxEntry[];
  /** The mailboxes of this owner session (R13). */
  owned: MailboxEntry[];
}

/** Lifecycles of an agent whose child process may be running. */
const LIVE_LIFECYCLES: readonly AgentState["lifecycle"][] = [
  "starting",
  "accepted",
  "running",
  "awaiting-owner",
];

type HcLikeError = Error & { kind?: string; method?: string; hint?: string };

/** The harness of a translated definition. */
const harnessOf = (definition: AgentDefinition): Harness =>
  definition.frontmatter.harness === "claude" ? "claude" : "pi";

/** A session that resume_agent cannot continue. */
const resumeRefusal = (name: string, message: string): Failure =>
  fail("launch_failed", message, "Start a fresh agent and attach the earlier work as files.", {
    definition: name,
  });

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const UUID = new RegExp(UUID_PATTERN);

/** Cause text for an hc failure: the method, the kind, hc's message and its hint. */
function describeHc(error: HcLikeError): string {
  const hint = error.hint ? ` (hc hint: ${error.hint})` : "";
  return `hc ${error.method ?? "request"} failed (${error.kind ?? "error"}): ${error.message}${hint}`;
}

function describeFinish(terminal: HcTerminal): string {
  const how =
    terminal.reason === "killed" || terminal.signal != null
      ? `was killed (${terminal.reason ?? `signal ${terminal.signal}`})`
      : `exited${terminal.exit_code == null ? "" : ` with code ${terminal.exit_code}`}`;
  return how;
}

export class Delegation implements DelegationService {
  readonly #d: DelegationDeps;
  readonly #guard: LifecycleGuard;
  /** Run ids reserved by this process whose terminal may not exist yet. */
  readonly #inFlight = new Set<string>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(deps: DelegationDeps) {
    this.#d = deps;
    this.#guard = new LifecycleGuard("delegation", deps.clock, deps.logger);
  }

  /** Aborts launches in flight (they roll back) and refuses new ones. Idempotent. */
  dispose(): void {
    this.#guard.dispose();
  }

  delegate(request: DelegateRequest, signal?: AbortSignal): Promise<Outcome<DelegateResult>> {
    return traced(
      this.#d,
      "delegation",
      "delegate",
      () => this.#guarded(signal, (sig) => this.#delegate(request, sig)),
      request.label === undefined ? {} : { label: request.label },
    );
  }

  resume(request: ResumeRequest, signal?: AbortSignal): Promise<Outcome<DelegateResult>> {
    return traced(this.#d, "delegation", "resume", () =>
      this.#guarded(signal, (sig) => this.#resume(request, sig)),
    );
  }

  stop(label: string, signal?: AbortSignal): Promise<Outcome<StopResult>> {
    return traced(
      this.#d,
      "delegation",
      "stop",
      () => this.#guarded(signal, (sig) => this.#stop(label, sig)),
      { label },
    );
  }

  /**
   * close on result (`delegation.closeOnResult`): stops the terminal of run `runId` of agent
   * `label` once it is finished (core `finishedAt`: settled or exited, result consumed by the
   * owner, nothing active, asked or unacknowledged), and of every descendant still live, with
   * stop_agent's walk and sequence. Unlike stop_agent it re-checks that the agent is still that
   * run and still finished first (`not_live` otherwise), and a settled state stays settled: only
   * agents whose assignment was cut short are marked exited. Not on the DelegationService port:
   * only the owner's close-on-settle timer calls it.
   */
  closeAfterResult(
    label: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<Outcome<StopResult>> {
    return traced(
      this.#d,
      "delegation",
      "closeAfterResult",
      () => this.#guarded(signal, (sig) => this.#stop(label, sig, { runId })),
      { label },
    );
  }

  // ---- shared plumbing ------------------------------------------------------------------------

  /** Combines the caller's signal with shutdown and turns aborts and hc errors into outcomes. */
  async #guarded<T>(
    signal: AbortSignal | undefined,
    fn: (signal: AbortSignal) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    const sig = signal ? AbortSignal.any([signal, this.#guard.signal]) : this.#guard.signal;
    if (this.#guard.disposed) return this.#aborted();
    try {
      return await fn(sig);
    } catch (error) {
      if (isAbortError(error) || sig.aborted) return this.#aborted();
      if (isHcError(error)) return this.#hcFailure(error);
      throw error;
    }
  }

  #aborted(): Failure {
    return fail(
      "aborted",
      this.#guard.disposed
        ? "The session is shutting down or reloading, so the operation was cancelled and any partial launch rolled back."
        : "The operation was cancelled and any partial launch rolled back.",
      "Nothing was left running; call the tool again if you still want it.",
    );
  }

  #hcFailure(error: HcLikeError): Failure {
    return isHcUnreachableKind(error.kind)
      ? fail(
          "hc_unavailable",
          describeHc(error),
          "Start the core with `hc server start` (or fix hc.socketPath), then retry.",
        )
      : fail(
          "io",
          describeHc(error),
          "Check the core with `hc server status`, then retry; if it persists, restart the core.",
        );
  }

  /** Runs `fn` after every earlier serialized section finished. */
  #serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /**
   * The visible screen, or undefined when it cannot be read. No history: hc reads it from a
   * full-screen program by scrolling, which can take tens of seconds, and the launch would wait for
   * it (#483).
   */
  async #screenText(terminal: TerminalId): Promise<string | undefined> {
    try {
      return (await this.#d.hc.read(terminal, { lines: 0 })).text;
    } catch {
      return undefined;
    }
  }

  /** A Claude child stuck on its folder-trust dialog fails fast; no flag pre-answers it. */
  async #trustPromptFailure(r: Reserved, terminal: TerminalId): Promise<Outcome<true> | undefined> {
    if (r.target.definition.frontmatter.harness !== "claude") return undefined;
    const text = await this.#screenText(terminal);
    const shown = text !== undefined && looksLikeClaudeTrustPrompt(text);
    const status = async () => (await this.#d.hc.get(terminal).catch(() => undefined))?.status;
    if (!shown && !isClaudeTrustStatus(await status())) return undefined;
    return fail(
      "launch_failed",
      `The Claude Code child ${JSON.stringify(r.label)} (terminal ${terminal}) is waiting for a person at its folder-trust prompt for ${r.target.cwd}. pelegate never answers it, so the launch was ended.${await this.#screenExcerpt(terminal)}`,
      `Run \`claude\` once in ${r.target.cwd} and accept the trust prompt, then start the agent again.`,
      { label: r.label, terminalId: terminal, cwd: r.target.cwd },
    );
  }

  /**
   * History only for a finished terminal, which hc cannot scroll (see #screenText). The state is
   * asked again after a screen-only read, so that a program that exited meanwhile keeps its history.
   */
  async #excerptRead(terminal: TerminalId): Promise<HcReadResult> {
    const { hc, settings } = this.#d;
    // An unknown state reads as live; the read itself reports what is wrong.
    const finished = async () =>
      (await hc.get(terminal).catch(() => undefined))?.state === "finished";
    if (!(await finished())) {
      const screen = await hc.read(terminal, { lines: 0 });
      if (!(await finished())) return screen;
    }
    return hc.read(terminal, { lines: settings.inspect.lines });
  }

  async #screenExcerpt(terminal: TerminalId): Promise<string> {
    const { inspect, launch } = this.#d.settings;
    try {
      const read = await this.#excerptRead(terminal);
      const text = read.text.trimEnd();
      const limit = Math.min(inspect.maxBytes, launch.diagnosticBytes);
      const encoded = new TextEncoder().encode(text);
      const tail =
        encoded.length > limit
          ? new TextDecoder().decode(encoded.slice(encoded.length - limit)).replace(/^�+/, "")
          : text;
      return tail ? `\nLast screen output:\n${tail}` : "\nThe terminal screen was empty.";
    } catch (error) {
      return `\nThe terminal screen could not be read (${errorText(error)}).`;
    }
  }

  #liveness(state: AgentState, terminals: readonly HcTerminal[]): Liveness {
    const found = terminals.find((t) => t.labels[LABEL_RUN] === state.runId);
    if (found) return found.state === "live" ? "live" : "finished";
    if (this.#inFlight.has(state.runId)) return "unknown";
    // A `starting` state another owner process wrote before its terminal.run returned (or that a
    // crashed owner left): it counts until the startup window has passed.
    if (
      state.lifecycle === "starting" &&
      this.#d.clock.now() - state.updatedAt < this.#d.settings.launch.startupTimeoutMs
    )
      return "unknown";
    return "removed";
  }

  async #world(signal: AbortSignal): Promise<World> {
    const { hc, identity, store } = this.#d;
    const hello = await hc.hello(signal);
    const listed = await hc.list(
      { all: true, labels: { [LABEL_SCOPE]: identity.scopeId } },
      signal,
    );
    signal.throwIfAborted();
    const scan = store.scan(identity.scopeId);
    for (const issue of scan.issues) this.#d.logger.warn(issue.message, { mailbox: issue.mailbox });
    return {
      coreId: hello.core.id,
      terminals: listed.terminals,
      scope: scan.entries,
      owned: scan.entries.filter((e) => e.state.ownerSessionId === identity.sessionId),
    };
  }

  /** Capacity of this owner and of the whole scope (R8). */
  #checkCapacities(world: World): Failure | undefined {
    const { settings } = this.#d;
    const own = checkCapacity(
      world.owned.map((e) => ({
        label: e.state.label,
        lifecycle: e.state.lifecycle,
        liveness: this.#liveness(e.state, world.terminals),
      })),
      settings.delegation,
    );
    if (!own.ok) return own;
    const known = new Set(world.scope.map((e) => e.state.runId));
    const inMailboxes = world.scope.filter((e) =>
      occupiesSlot({
        lifecycle: e.state.lifecycle,
        liveness: this.#liveness(e.state, world.terminals),
      }),
    ).length;
    // A live terminal with this scope's label but no mailbox is still a live agent (fail closed).
    const unknown = world.terminals.filter(
      (t) => t.state === "live" && !known.has(t.labels[LABEL_RUN] ?? ""),
    ).length;
    const wide = checkScopeCapacity(inMailboxes + unknown, settings.delegation);
    return wide.ok ? undefined : wide;
  }

  async #checkDirectory(
    path: string,
    what: string,
    action: string,
    signal: AbortSignal,
  ): Promise<Failure | undefined> {
    const kind = await this.#d.host.pathKind(path, signal);
    signal.throwIfAborted();
    if (kind === "directory") return undefined;
    return fail(
      kind === "missing" ? "not_found" : "invalid_request",
      kind === "missing"
        ? `The ${what} ${path} does not exist.`
        : `The ${what} ${path} is not a directory.`,
      action,
      { path },
    );
  }

  /**
   * The definition as it launches: found, translated, then made a leaf at the depth limit (D2). A
   * definition of one harness keeps it and refuses another in `requested`. A neutral one takes
   * `stored` (resume), else `requested`, else `delegation.defaultHarness`; the owner's own harness
   * is never a source.
   */
  async #definition(
    name: string,
    cwd: string,
    depth: number,
    requested: Harness | undefined,
    signal: AbortSignal,
    choice: TierChoice,
    stored?: Harness,
  ): Promise<Outcome<AgentDefinition>> {
    const { catalog, settings } = this.#d;
    const refused = await catalog.refusal?.(name, cwd);
    signal.throwIfAborted();
    if (refused) return fail("not_allowed", refused.cause, refused.action, { definition: name });
    const found = await catalog.get(name, cwd, signal);
    signal.throwIfAborted();
    if (!found) {
      const listing = await catalog.list(cwd, signal);
      const why = listing.refused?.get(name);
      if (why) return fail("not_allowed", why.cause, why.action, { definition: name });
      const names = listing.definitions
        .filter((d) => d.frontmatter.enabled !== false)
        .map((d) => d.name);
      return fail(
        "not_found",
        `No enabled agent definition is named ${JSON.stringify(name)}.`,
        names.length
          ? `Use one of: ${names.join(", ")}.`
          : "No definitions are available; add one to the agents directory of your pi agent dir.",
        { definition: name },
      );
    }
    const declared = found.frontmatter.harness ?? "pi";
    if (declared !== "any" && requested !== undefined && requested !== declared)
      return fail(
        "not_allowed",
        `Agent ${name} runs only on ${declared}, so harness ${requested} was refused.`,
        "Omit `harness`, or set `harness: any` in the definition file to allow both.",
        { definition: name, harness: requested },
      );
    const harness =
      declared === "any" ? (stored ?? requested ?? settings.delegation.defaultHarness) : declared;
    const translation = this.#d.translate(found, harness, settings.tools.namePrefix, {
      ...choice,
      tiers: settings.delegation.piModelTiers,
    });
    if ("problems" in translation)
      return fail(
        "launch_failed",
        `Agent ${name} cannot be launched: ${translation.problems.join("\n")}`,
        "Fix the definition as described, then retry.",
        { definition: name },
      );
    const { definition } = translation;
    return ok(depth >= settings.delegation.maxAgentDepth ? this.#d.asLeaf(definition) : definition);
  }

  // ---- delegate -------------------------------------------------------------------------------

  async #delegate(request: DelegateRequest, signal: AbortSignal): Promise<Outcome<DelegateResult>> {
    const { settings, identity, hc } = this.#d;
    const stopping = this.#stopFence();
    if (stopping) return stopping;
    if (!request.definition?.trim())
      return fail(
        "invalid_request",
        "No agent definition was named.",
        "Pass `definition` with a name from list_agents.",
      );
    if (!request.task?.trim())
      return fail(
        "invalid_request",
        "The task is empty.",
        "Write the assignment in `task`; files alone are not an assignment.",
      );
    if (request.label !== undefined && !isValidLabel(request.label))
      return fail(
        "invalid_request",
        `Label ${JSON.stringify(request.label)} is not valid.`,
        "Use 1 to 32 characters: a lowercase letter first, then lowercase letters, digits, `_` or `-`; or omit the label.",
        { label: request.label },
      );
    if (request.model !== undefined && !settings.delegation.allowAgentModelOverrides)
      return fail(
        "not_allowed",
        `Model override ${JSON.stringify(request.model)} was refused: delegation.allowAgentModelOverrides is false.`,
        "Omit `model` to use the definition's model, or ask the user to set delegation.allowAgentModelOverrides to true in their global (not project) pelegate settings.",
        { model: request.model },
      );
    if (
      request.cwd !== undefined &&
      request.cwd !== identity.cwd &&
      !settings.delegation.allowAgentCwdOverride
    )
      return fail(
        "not_allowed",
        `Working directory override ${JSON.stringify(request.cwd)} was refused: delegation.allowAgentCwdOverride is false.`,
        "Omit `cwd` to work in this session's directory, or ask the user to enable delegation.allowAgentCwdOverride in their global pelegate settings.",
        { cwd: request.cwd },
      );
    const cwd = request.cwd ?? identity.cwd;
    const depth = checkDepth(identity.depth, settings.delegation);
    if (!depth.ok) return depth;
    const allowed = identity.child?.allowedDefinitions;
    if (allowed && !allowed.includes(request.definition))
      return fail(
        "not_allowed",
        `This agent may only delegate to: ${allowed.join(", ") || "(nothing)"}; ${JSON.stringify(request.definition)} is not in that list.`,
        "Choose one of the allowed definitions, or do the work directly.",
        { definition: request.definition, allowed: [...allowed] },
      );
    const hello = await hc.hello(signal);
    signal.throwIfAborted();
    const badCwd = await this.#checkDirectory(
      cwd,
      "working directory",
      "Pass an existing absolute directory as `cwd`, or omit it.",
      signal,
    );
    if (badCwd) return badCwd;
    const definition = await this.#definition(
      request.definition,
      cwd,
      depth.value,
      request.harness,
      signal,
      { chosen: request.model !== undefined },
    );
    if (!definition.ok) return definition;
    const files = await prepareAttachments(
      this.#d,
      REQUEST_ATTACHMENTS,
      "Task",
      request.task,
      request.files ?? [],
      cwd,
      signal,
    );
    if (!files.ok) return files;
    return this.#launch(
      {
        mode: "fresh",
        definition: definition.value,
        cwd,
        ...(request.label === undefined ? {} : { explicitLabel: request.label }),
        task: files.value,
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(request.thinking === undefined ? {} : { thinking: request.thinking }),
        depth: depth.value,
        coreId: hello.core.id,
      },
      signal,
    );
  }

  // ---- resume ---------------------------------------------------------------------------------

  async #resume(request: ResumeRequest, signal: AbortSignal): Promise<Outcome<DelegateResult>> {
    const { settings, identity, hc, store } = this.#d;
    const stopping = this.#stopFence();
    if (stopping) return stopping;
    if (!request.task?.trim())
      return fail(
        "invalid_request",
        "The task is empty.",
        "Write what the agent should do next in `task`.",
      );
    const depth = checkDepth(identity.depth, settings.delegation);
    if (!depth.ok) return depth;
    const hello = await hc.hello(signal);
    signal.throwIfAborted();
    // Before the session lookup: Claude Code writes no pi session, so it would not be found.
    const claude = this.#claudeChild(request.session);
    if (claude)
      return resumeRefusal(
        claude.definition,
        `Agent ${JSON.stringify(claude.label)} ran on Claude Code, and resuming a Claude Code child is not supported yet.`,
      ); // TODO(#67)
    const located = await this.#locateSession(request.session, signal);
    if (!located.ok) return located;
    const info = located.value;
    if (info.retired && settings.delegation.contextRetirement)
      return fail(
        "retired",
        `Session ${info.sessionId} was retired because its context is exhausted (delegation.contextRetirement is on).`,
        "Start a fresh agent with delegate_agent and pass the earlier result in `files`.",
        { sessionId: info.sessionId },
      );
    const scan = store.scan(identity.scopeId);
    const matches = scan.entries.filter(
      (e) => e.state.piSessionId === info.sessionId || e.state.piSessionFile === info.path,
    );
    const mine = matches.filter((e) => e.state.ownerSessionId === identity.sessionId);
    if (mine.length === 0)
      return fail(
        "not_found",
        matches.length
          ? `Session ${info.sessionId} was started by another session, so this session may not resume it.`
          : `No retained mailbox records which agent ran session ${info.sessionId}, so its definition is unknown.`,
        "Resume agents this session started (use a result ref from list_agents), or start a fresh agent and attach the old work as files.",
        { sessionId: info.sessionId },
      );
    if (mine.length > 1)
      return fail(
        "invalid_request",
        `Session ${info.sessionId} appears in several mailboxes (${mine.map((e) => e.state.label).join(", ")}).`,
        "Resume it by `result:<label>#<n>` for the agent you mean.",
        { sessionId: info.sessionId },
      );
    const entry = mine[0]!;
    const { label, definition: name } = entry.state;
    const allowed = identity.child?.allowedDefinitions;
    if (allowed && !allowed.includes(name))
      return fail(
        "not_allowed",
        `This agent may only start: ${allowed.join(", ") || "(nothing)"}; agent ${JSON.stringify(label)} runs ${JSON.stringify(name)}, which is not in that list, so it was not resumed.`,
        `Do the work directly${allowed.length ? ", or give it with the earlier result in `files` to a definition you may start" : ""}. To allow it, the user must add ${JSON.stringify(name)} to the agents list of ${JSON.stringify(identity.child!.definition)}${allowed.length ? "" : " and leave it delegate_agent (excludeTools, noTools and tools: [] can take it away)"}, and your owner must then ${resumeAdvice(store.hasClaudeFiles(identity.child!.mailbox as MailboxId), "resume you with resume_agent", "start a new agent in your place, since a Claude Code agent cannot be resumed")}.`,
        { label, definition: name, allowed: [...allowed] },
      );
    const badCwd = await this.#checkDirectory(
      info.cwd,
      "working directory recorded in the session",
      "A session must resume in its original directory (pi keys sessions by it); recreate the directory or start a fresh agent.",
      signal,
    );
    if (badCwd) return badCwd;
    // The session is pi's, whatever the setting says now. That only chooses for a neutral
    // definition: one that has since been pinned to Claude Code is refused.
    const stored = resumeChoice(entry.state);
    const found = await this.#definition(
      name,
      info.cwd,
      depth.value,
      undefined,
      signal,
      tierChoice(entry.state, stored),
      "pi",
    );
    if (!found.ok) return found;
    if (harnessOf(found.value) === "claude")
      return resumeRefusal(
        name,
        `Agent ${JSON.stringify(label)} ran on pi, but its definition ${name} now runs only on Claude Code, so its session cannot be continued.`,
      );
    const files = await prepareAttachments(
      this.#d,
      REQUEST_ATTACHMENTS,
      "Task",
      request.task,
      request.files ?? [],
      info.cwd,
      signal,
    );
    if (!files.ok) return files;
    return this.#launch(
      {
        mode: "resume",
        definition: found.value,
        cwd: info.cwd,
        task: files.value,
        depth: depth.value,
        coreId: hello.core.id,
        session: info,
        entry,
        ...stored,
      },
      signal,
    );
  }

  /**
   * The state of this owner's Claude Code child that `ref` names: its result ref, its session id or
   * its transcript path.
   */
  #claudeChild(ref: string): AgentState | undefined {
    const { identity, store } = this.#d;
    const input = ref?.trim() ?? "";
    const result = parseResultRef(input);
    return store
      .scan(identity.scopeId)
      .entries.find(
        ({ mailbox, state }) =>
          state.ownerSessionId === identity.sessionId &&
          (result
            ? state.label === result.label
            : input === state.piSessionId || input.endsWith(`/${state.piSessionId}.jsonl`)) &&
          ranOnClaude(store, mailbox, state),
      )?.state;
  }

  /** `result:<label>#<n>` of this owner's agents, an exact session file path, or a UUID. */
  async #locateSession(ref: string, signal: AbortSignal): Promise<Outcome<SessionFileInfo>> {
    const { identity, store, sessions } = this.#d;
    const input = ref?.trim() ?? "";
    let info: SessionFileInfo | undefined;
    const result = parseResultRef(input);
    if (result) {
      const entry = findOwnedAgent(store, identity, result.label);
      if (!entry.ok) return entry;
      const stored = store
        .list(entry.value.mailbox, ["result"], { afterSeq: result.index - 1 })
        .find((s) => s.seq === result.index);
      if (!stored)
        return fail(
          "not_found",
          `Agent ${result.label} has no result number ${result.index}.`,
          "Use a result ref from a result notice or list_agents.",
          { ref: input },
        );
      info = await sessions.locate({ sessionId: stored.record.piSessionId }, signal);
    } else if (UUID.test(input)) {
      info = await sessions.locate({ sessionId: input }, signal);
    } else if (input.startsWith("/") || input.endsWith(".jsonl")) {
      info = await sessions.locate({ path: input }, signal);
    } else {
      return fail(
        "invalid_request",
        `${JSON.stringify(input)} is not a result ref, a session file path or a session id.`,
        "Pass `result:<label>#<n>`, the exact absolute path of a pi session file, or a session UUID.",
        { session: input },
      );
    }
    signal.throwIfAborted();
    return info
      ? ok(info)
      : fail(
          "not_found",
          `The pi session ${JSON.stringify(input)} was not found, or its file is missing or unreadable.`,
          "Check the path or id, or start a fresh agent and attach the earlier work as files.",
          { session: input },
        );
  }

  // ---- the shared launch ----------------------------------------------------------------------

  async #launch(target: LaunchTarget, signal: AbortSignal): Promise<Outcome<DelegateResult>> {
    const { host, catalog, settings } = this.#d;
    const claude = target.definition.frontmatter.harness === "claude";
    if (claude && !this.#d.claudeRuntime)
      return fail(
        "launch_failed",
        `Agent ${target.definition.name} runs on Claude Code, but this runtime has no path to pelegate's CLI.`,
        "Report this as a bug: the owner root must supply claudeRuntime.",
        { definition: target.definition.name },
      );
    const command = claude ? settings.launch.claudeCommand : settings.launch.piCommand;
    const piPath = await host.resolveCommand(command, signal);
    signal.throwIfAborted();
    if (!piPath)
      return fail(
        "launch_failed",
        `The ${claude ? "claude" : "pi"} executable ${JSON.stringify(command)} was not found or is not executable.`,
        claude
          ? "Install Claude Code, or set launch.claudeCommand in your global pelegate settings to its absolute path."
          : "Install pi, or set launch.piCommand in your global pelegate settings to its absolute path.",
        { command },
      );
    const provider = claude ? claudeProviderProblem(this.#d.ownerEnv) : undefined;
    if (provider)
      return fail(
        "launch_failed",
        `Agent ${target.definition.name} was not started: ${provider.message}`,
        provider.action,
        { definition: target.definition.name },
      );
    const flag = claude ? refusedClaudeFlag(settings.launch.extraArgs) : undefined;
    if (flag !== undefined)
      return fail(
        "launch_failed",
        `Agent ${target.definition.name} was not started: launch.extraArgs has ${flag}, which pelegate does not pass to a Claude Code child, because it would change the settings and plugins the child gets.`,
        `Remove ${flag} from launch.extraArgs in your global pelegate settings.${
          flag === "--add-dir"
            ? " To give the child another folder, list it under permissions.additionalDirectories in your Claude Code user settings."
            : ""
        }`,
        { definition: target.definition.name },
      );
    // Listed beside the planning, and awaited after it, so that a bad definition is named first.
    const unplanned = new AbortController();
    const listing = claude
      ? this.#listPlugins(target, piPath, AbortSignal.any([signal, unplanned.signal]))
      : undefined;
    listing?.catch(() => {});
    let plan: LaunchPlan;
    try {
      const planWith = (thinking: string | undefined) =>
        catalog.plan(target.definition, {
          cwd: target.cwd,
          ...(target.model === undefined ? {} : { model: target.model }),
          ...(thinking === undefined ? {} : { thinking }),
        });
      try {
        plan = await planWith(target.thinking ?? target.keepThinking);
      } catch (error) {
        // A stored thinking value pi no longer accepts must not block the resume: the catalog's
        // own level check rejects it, so retry without it and say so.
        if (
          target.thinking !== undefined ||
          target.keepThinking === undefined ||
          !errorText(error).startsWith(THINKING_REFUSAL_PREFIX)
        )
          throw error;
        (target.notes ??= []).push(
          `The stored thinking level ${JSON.stringify(target.keepThinking)} is not valid, so it was ignored and the agent resumes with its default thinking level.`,
        );
        plan = await planWith(undefined);
      }
    } catch (error) {
      unplanned.abort();
      if (isAbortError(error) || signal.aborted) throw error;
      const message = errorText(error);
      return message.startsWith("Model override")
        ? fail(
            "not_allowed",
            message,
            "Add a matching pattern to delegation.allowedAgentModels in the global (not project) pelegate settings, or omit `model` to use the default.",
            { model: target.model },
          )
        : fail(
            "launch_failed",
            `Agent ${target.definition.name} cannot be launched: ${message}`,
            "Fix the definition or the request as described, then retry.",
            { definition: target.definition.name },
          );
    }
    // The plan gates only a requested model, so a stored override is appended here: the last
    // --model wins in pi and outranks the definition's own. Other stored models are not pinned:
    // pi restores a session's model when it reopens the file, so a definition edit takes effect.
    if (target.keepModel !== undefined)
      plan = { ...plan, args: [...plan.args, "--model", target.keepModel] };
    let enabledPlugins: Record<string, boolean> | undefined;
    if (listing) {
      let plugins: ClaudePlugins;
      try {
        plugins = await listing;
      } catch (error) {
        await this.#disposePlan(plan);
        throw error;
      }
      if (!plugins.ok) {
        await this.#disposePlan(plan);
        return fail("launch_failed", plugins.message, plugins.action, {
          definition: target.definition.name,
        });
      }
      enabledPlugins = plugins.enabledPlugins;
    }
    let reservation: Outcome<Reserved>;
    try {
      signal.throwIfAborted();
      reservation = await this.#serialize(() => this.#reserve(target, plan, signal));
    } catch (error) {
      await this.#disposePlan(plan);
      throw error;
    }
    if (!reservation.ok) {
      await this.#disposePlan(plan);
      return reservation;
    }
    if (enabledPlugins) reservation.value.enabledPlugins = enabledPlugins;
    return this.#runAndWait(reservation.value, piPath, signal);
  }

  /** The Claude Code plugins of a child about to start, asked with its executable, folder and env. */
  #listPlugins(target: LaunchTarget, command: string, signal: AbortSignal): Promise<ClaudePlugins> {
    const { settings, ownerEnv, identity, host } = this.#d;
    const { env } = childEnv({
      settings,
      harness: "claude",
      ownerEnv,
      dataRoot: identity.dataRoot,
      agentDir: identity.agentDir,
    });
    const { plugins } = target.definition.frontmatter;
    return claudePlugins(
      host,
      {
        definition: target.definition.name,
        ...(plugins === undefined ? {} : { wanted: plugins }),
        command,
        cwd: target.cwd,
        // Without launch.cleanEnv the child also has what the owner and the hc core have.
        env: settings.launch.cleanEnv ? env : { ...ownerEnv, ...env },
        timeoutMs: settings.launch.pluginListTimeoutMs,
      },
      signal,
    );
  }

  async #disposePlan(plan: LaunchPlan): Promise<void> {
    try {
      await plan.dispose();
    } catch (error) {
      this.#d.logger.warn(`Could not remove the launch plan's private files: ${errorText(error)}`);
    }
  }

  /** The serialized section: admission checks, label, claim, bootstrap, state and request. */
  async #reserve(
    target: LaunchTarget,
    plan: LaunchPlan,
    signal: AbortSignal,
  ): Promise<Outcome<Reserved>> {
    const { store, identity, ids, clock, settings, logger } = this.#d;
    let world = await this.#world(signal);
    if (target.mode === "resume") {
      // R11: one live terminal per session. Any agent of this scope on the session blocks it,
      // except a settled one whose terminal is still open (inside closeOnResultDelayMs, or with
      // closeOnResult off): its assignment is over, so it is closed now, then the session resumes.
      const session = target.session!;
      let closed = false;
      for (const other of world.scope) {
        if (
          other.state.piSessionId !== session.sessionId &&
          other.state.piSessionFile !== session.path
        )
          continue;
        const liveness = this.#liveness(other.state, world.terminals);
        if (other.state.lifecycle === "exited" || liveness === "finished" || liveness === "removed")
          continue;
        if (other.state.lifecycle === "settled" && liveness === "live") {
          const refused = await this.#closeForResume(world, other, signal);
          if (refused) return refused;
          closed = true;
          continue;
        }
        const terminal = world.terminals.find((t) => t.labels[LABEL_RUN] === other.state.runId);
        return fail(
          "label_taken",
          `Agent ${JSON.stringify(other.state.label)} is still running this session (${other.state.lifecycle}${terminal ? `, terminal ${terminal.address}` : ""}).`,
          "It is live: use steer_agent to give it more work or wait for its result; stop_agent it first only if you want to restart it.",
          {
            label: other.state.label,
            lifecycle: other.state.lifecycle,
            ...(terminal ? { terminalId: terminal.address } : {}),
          },
        );
      }
      if (closed) world = await this.#world(signal);
    }
    const blocked = this.#checkCapacities(world);
    if (blocked) return blocked;
    const taken = new Set(world.scope.map((e) => e.state.label));
    let label: string;
    let ghost = false;
    if (target.mode === "resume") {
      label = target.entry!.state.label;
    } else if (target.explicitLabel !== undefined) {
      label = target.explicitLabel;
      const held = world.scope.find((e) => e.state.label === label);
      const holder = held?.state;
      // A launch whose rollback a crash cut short leaves an exited mailbox that never started:
      // nothing to resume or read, so the label is freed (an unprocessed result keeps it).
      // Only noted here: the mailbox is cleared under the claim below, after a re-check, because
      // another owner process may have taken the label since this world was read.
      if (held && this.#isNeverStarted(held)) ghost = true;
      else if (holder)
        return fail(
          "label_taken",
          `Label ${JSON.stringify(label)} belongs to an existing agent (${holder.lifecycle}, definition ${holder.definition}).`,
          resumeAdvice(
            ranOnClaude(this.#d.store, held!.mailbox, holder),
            "Omit `label` to get a free one, pick another label, or use resume_agent to continue that agent.",
            "Omit `label` to get a free one, or pick another label. That agent ran on Claude Code, which cannot be resumed.",
          ),
          { label },
        );
    } else {
      label = deriveLabel(target.definition.name, taken);
    }
    const mailbox = store.locate(identity.scopeId, label);
    signal.throwIfAborted();
    let release: Release;
    try {
      release = store.claim(mailbox);
    } catch (error) {
      return (error as { code?: string }).code === "MAILBOX_CLAIM_OCCUPIED"
        ? fail(
            "label_taken",
            `Label ${JSON.stringify(label)} is being started or resumed by another process right now.`,
            "Wait for it to finish starting, or choose another label.",
            { label },
          )
        : fail(
            "io",
            `Cannot claim the mailbox for ${JSON.stringify(label)}: ${errorText(error)}.`,
            "Check that the pelegate data directory is writable, then retry.",
            { label },
          );
    }
    if (ghost) {
      const state = store.readState(mailbox);
      if (state && this.#isNeverStarted({ mailbox, state })) {
        try {
          store.reset(mailbox);
        } catch (error) {
          release();
          return fail(
            "io",
            `Cannot free the label ${JSON.stringify(label)} held by an earlier launch that never started: ${errorText(error)}.`,
            "Check that the pelegate data directory is writable, or remove that agent's mailbox by hand, then retry.",
            { label },
          );
        }
        logger.info("freed the label of a launch that never started", { label });
      }
      // Otherwise another owner took the label first: the leftovers check below refuses it.
    }
    const runId = ids.uuid();
    const requestId = ids.uuid();
    const sessionId = target.mode === "fresh" ? ids.uuid() : target.session!.sessionId;
    const inherited = target.mode === "fresh" ? this.#d.ownerModel?.() : undefined;
    const ownerModel =
      inherited !== undefined && plan.inheritedModel ? plan.inheritedModel(inherited) : inherited;
    const reserved: Reserved = {
      target,
      mailbox,
      release,
      label,
      runId,
      requestId,
      sessionId,
      plan,
      ...(ownerModel === undefined ? {} : { ownerModel }),
      modelSource: sourceOf(target, plan, ownerModel),
    };
    this.#inFlight.add(runId);
    try {
      if (target.mode === "resume") {
        const state = store.readState(mailbox);
        if (!state) throw new Error(`mailbox ${mailbox} has no readable state.json`);
        // The claim is released before launch, so another owner process may have started this
        // agent since the world was read above: a live state is never overwritten (R11).
        if (LIVE_LIFECYCLES.includes(state.lifecycle)) {
          release();
          this.#inFlight.delete(runId);
          return fail(
            "label_taken",
            `Agent ${JSON.stringify(label)} is still running this session (${state.lifecycle}); another process started it a moment ago.`,
            "It is live: use steer_agent to give it more work or wait for its result; stop_agent it first only if you want to restart it.",
            { label, lifecycle: state.lifecycle },
          );
        }
        const bootstrap = store.readBootstrap(mailbox);
        reserved.prior = { state, ...(bootstrap ? { bootstrap } : {}) };
      } else if (
        store.readState(mailbox) !== undefined ||
        store.list(mailbox, ["request", "result"]).length > 0
      ) {
        // Leftovers of an earlier agent reserve the label (request-only remnants too).
        release();
        this.#inFlight.delete(runId);
        return fail(
          "label_taken",
          `The mailbox for ${JSON.stringify(label)} still holds records of an earlier agent.`,
          "Choose another label or omit it; the leftover mailbox is collected after mailbox.retentionMs.",
          { label },
        );
      }
      signal.throwIfAborted();
      const now = clock.now();
      const { definition } = target;
      const bootstrap: BootstrapRecord = {
        version: 1,
        pelegateVersion: this.#d.pelegateVersion,
        runId,
        ownerSessionId: identity.sessionId,
        scopeId: identity.scopeId,
        label,
        depth: target.depth,
        definition: definition.name,
        allowedDefinitions: this.#startable(definition),
        ...(target.mode === "fresh" ? { childSessionId: sessionId } : {}),
        settings: serializeSettings(settings),
      };
      const state: AgentState = {
        version: 1,
        runId,
        ownerSessionId: identity.sessionId,
        scopeId: identity.scopeId,
        label,
        coreId: target.coreId,
        piSessionId: sessionId,
        ...(target.mode === "resume" ? { piSessionFile: target.session!.path } : {}),
        ...(harnessOf(definition) === "claude" ? { childHarness: "claude" as const } : {}),
        definition: definition.name,
        cwd: target.cwd,
        depth: target.depth,
        lifecycle: "starting",
        modelSource: reserved.modelSource,
        // What a resume needs to keep the model of a tier word, also before the child reports it.
        ...(definition.modelTier !== undefined && reserved.modelSource !== "override"
          ? { modelTier: definition.modelTier, model: definition.frontmatter.model! }
          : {}),
        activeRequestId: requestId,
        lastActivityAt: now,
        updatedAt: now,
        // A resumed session's usage is cumulative over its file: keep the last published total
        // until the child's first pulse, so its row and the tree totals do not drop meanwhile.
        ...(reserved.prior?.state.usage !== undefined &&
        reserved.prior.state.piSessionId === sessionId
          ? { usage: reserved.prior.state.usage }
          : {}),
        // Not yet sent to the owner (#479): the resumed child sends it.
        ...(reserved.prior?.state.owedOutcome
          ? { owedOutcome: reserved.prior.state.owedOutcome }
          : {}),
      };
      const record: RequestRecord = {
        version: 1,
        kind: "request",
        id: requestId,
        runId,
        ownerSessionId: identity.sessionId,
        scopeId: identity.scopeId,
        label,
        createdAt: now,
        text: target.task.text,
        ...(target.task.attachments.length ? { attachments: target.task.attachments } : {}),
      };
      store.writeBootstrap(mailbox, bootstrap);
      signal.throwIfAborted();
      store.writeState(mailbox, state);
      signal.throwIfAborted();
      await store.append(mailbox, "request", record);
      signal.throwIfAborted();
      return ok(reserved);
    } catch (error) {
      this.#restoreMailbox(reserved);
      this.#finishReservation(reserved);
      if (isAbortError(error) || signal.aborted) throw error;
      return isSizeLimitError(error)
        ? fail(
            "too_large",
            `The request does not fit the mailbox limits: ${errorText(error)}.`,
            "Shorten the task, attach fewer or smaller files, or ask the user to raise the mailbox limits.",
            { label },
          )
        : fail(
            "io",
            `Cannot write the mailbox for ${JSON.stringify(label)}: ${errorText(error)}.`,
            "Check that the pelegate data directory is writable and has space, then retry.",
            { label },
          );
    }
  }

  /**
   * An exited mailbox of a launch that never reported startup and has no session file, whose
   * results the owner has all processed (recovery's synthetic failure included).
   */
  #isNeverStarted(entry: MailboxEntry): boolean {
    const { store } = this.#d;
    const { state, mailbox } = entry;
    if (state.lifecycle !== "exited" || state.piSessionFile !== undefined) return false;
    try {
      if (store.readStartup(mailbox)?.runId === state.runId) return false;
    } catch {
      // An unreadable startup file counts as no outcome.
    }
    // The owner was told: recovery's synthetic failure exists and has been processed.
    const results = store.list(mailbox, ["result"]);
    return (
      results.length > 0 && results.every((r) => store.isProcessed(mailbox, "owner", r.record.id))
    );
  }

  /**
   * Undoes the mailbox writes of a launch: remove a fresh mailbox, restore a resumed one. A failure
   * is logged and returned as its cause.
   */
  #restoreMailbox(r: Reserved): string | undefined {
    const { store, logger } = this.#d;
    try {
      if (r.target.mode === "fresh") {
        store.remove(r.mailbox);
        return undefined;
      }
      if (!r.prior) return undefined;
      store.delete(r.mailbox, "request", r.requestId);
      // A result for the rolled-back request (a synthetic one written when the kill reported
      // `finished`) answers nothing the owner asked for.
      for (const stored of store.list(r.mailbox, ["result"]))
        if (stored.record.requestId === r.requestId)
          store.delete(r.mailbox, "result", stored.record.id);
      if (r.prior.bootstrap) store.writeBootstrap(r.mailbox, r.prior.bootstrap);
      store.writeState(r.mailbox, r.prior.state);
      return undefined;
    } catch (error) {
      logger.warn(
        `Could not restore mailbox ${r.mailbox} after a failed launch of ${r.label}: ${errorText(error)}. Remove it by hand if it blocks the label.`,
        { label: r.label },
      );
      return errorText(error);
    }
  }

  /** Idempotent: the claim is released before launch and again when the reservation ends. */
  #releaseClaim(r: Reserved): void {
    try {
      r.release();
    } catch (error) {
      this.#d.logger.warn(`Could not release the mailbox claim of ${r.label}: ${errorText(error)}`);
    }
  }

  #finishReservation(r: Reserved): void {
    this.#releaseClaim(r);
    this.#inFlight.delete(r.runId);
  }

  // ---- run, wait, roll back -------------------------------------------------------------------

  /** The model of a launch (named when known) and where it came from. */
  #modelFacts(r: Reserved): { model?: string; modelSource: ModelSource } {
    const { target } = r;
    const model = r.launchedModel ?? target.model ?? target.reportedModel;
    return { ...(model === undefined ? {} : { model }), modelSource: r.modelSource };
  }

  /**
   * What the child may start: the definition's `agents`, or nothing when the definition takes
   * delegate_agent away, so that resume_agent cannot start what delegate_agent may not.
   */
  #startable(definition: AgentDefinition): string[] {
    return this.#d.delegationEnabled(definition) ? [...definition.frontmatter.agents!] : [];
  }

  async #runAndWait(
    r: Reserved,
    piPath: string,
    signal: AbortSignal,
  ): Promise<Outcome<DelegateResult>> {
    const { hc, identity, settings, ownerEnv, extensionPath } = this.#d;
    const { target } = r;
    let failure: Failure | undefined;
    let aborted = false;
    let unexpected: { error: unknown } | undefined;
    let terminal: HcTerminal | undefined;
    let warnings: string[] = [];
    let uncertain = false;
    try {
      const { ownerModel } = r;
      const built = buildLaunch({
        settings,
        piPath,
        ...(target.definition.frontmatter.harness === "claude"
          ? {
              harness: "claude" as const,
              claudeRuntime: this.#d.claudeRuntime!,
              ...(r.enabledPlugins ? { claudePlugins: r.enabledPlugins } : {}),
            }
          : {}),
        ...(extensionPath === undefined ? {} : { extensionPath }),
        session:
          target.mode === "fresh"
            ? { mode: "fresh", sessionId: r.sessionId }
            : { mode: "resume", file: target.session!.path },
        definitionArgs: r.plan.args,
        ...(ownerModel === undefined ? {} : { ownerModel }),
        cwd: target.cwd,
        projectTrusted: this.#d.trustsProject(target.cwd),
        contract: {
          mailbox: r.mailbox,
          runId: r.runId,
          ownerSessionId: identity.sessionId,
          scopeId: identity.scopeId,
          label: r.label,
          depth: target.depth,
          definition: target.definition.name,
          allowedDefinitions: this.#startable(target.definition),
          ...(r.plan.approvalTools === undefined ? {} : { approvalTools: r.plan.approvalTools }),
          ...(r.plan.extraTools === undefined ? {} : { extraTools: r.plan.extraTools }),
        },
        agentDir: identity.agentDir,
        dataRoot: identity.dataRoot,
        ownerEnv,
        ...(identity.terminalId === undefined ? {} : { parentTerminalId: identity.terminalId }),
        outliveParent: settings.delegation.childrenOutliveOwner,
      });
      const launched = launchModel(built.params.argv);
      if (launched !== undefined) r.launchedModel = launched;
      warnings = [
        ...target.task.warnings,
        ...(target.notes ?? []),
        ...(r.plan.warnings ?? []),
        ...built.warnings,
      ];
      // The child claims the mailbox as its first act (child-runtime), so the owner's startup
      // claim must be gone before the terminal exists. The state and request are already written,
      // so another owner process sees the label as taken; #inFlight covers this process.
      this.#releaseClaim(r);
      try {
        terminal = await hc.run(built.params, signal);
      } catch (error) {
        // hc may have created the terminal before the call failed or was cut off.
        uncertain =
          isAbortError(error) ||
          signal.aborted ||
          (isHcError(error) && ["timeout", "aborted", "closed", "protocol"].includes(error.kind));
        throw error;
      }
      signal.throwIfAborted();
      const waited = await this.#awaitStartup(r, terminal.address, signal);
      if (!waited.ok) failure = waited;
    } catch (error) {
      if (isAbortError(error) || signal.aborted) aborted = true;
      else if (isHcError(error)) failure = await this.#runFailure(error);
      else unexpected = { error };
    }
    if (!failure && !aborted && !unexpected) {
      this.#finishReservation(r);
      await this.#disposePlan(r.plan);
      const address = terminal!.address;
      return ok({
        label: r.label,
        runId: r.runId,
        requestId: r.requestId,
        terminalId: address,
        definition: target.definition.name,
        ...(target.definition.origin === "project"
          ? { projectDefinition: target.definition.path }
          : {}),
        harness: harnessOf(target.definition),
        cwd: target.cwd,
        sessionId: r.sessionId,
        attachCommand: `hc attach ${address}`,
        ...this.#modelFacts(r),
        ...(r.plan.approvalExpansion === undefined
          ? {}
          : { approvalExpansion: r.plan.approvalExpansion }),
        warnings,
      });
    }
    const rolled = await this.#rollback(r, uncertain);
    if (unexpected) throw unexpected.error;
    const revoked = rolled.revoked
      ? ` If hc still creates this run's terminal, the child refuses to start and runs no task, but the terminal stays open: once hc answers, look for it with \`hc list\` (label pelegate.run=${r.runId}) and close it.`
      : "";
    const suffix = rolled.notes.length
      ? ` Cleanup is incomplete and the mailbox was kept: ${rolled.notes.join(" ")} Run stop_agent for ${r.label} to retry; run id ${r.runId}.`
      : "";
    const base = failure ?? this.#aborted();
    // The echo mismatch says what to check; whether the launch is gone is known only now.
    let action = base.error.action;
    const ran = rolled.started ? keptNotice(r, rolled.started) : "";
    if (ran) {
      const check =
        "Call list_agents with include_finished: true before you give this task to anyone again.";
      action = r.echoMismatch ? `${action} ${check}` : check;
    } else if (r.echoMismatch && !rolled.notes.length)
      action = `${action} The launch was rolled back and nothing is left running.`;
    // An abort's own action says nothing was left, which neither notes nor a late terminal allow.
    else if (aborted && rolled.notes.length)
      action = "Follow the cleanup steps in the message before you call the tool again.";
    else if (aborted && rolled.revoked) action = "Call the tool again if you still want it.";
    // An abort's own message says the launch was rolled back, which a kept mailbox was not.
    const message = aborted && ran ? "The operation was cancelled." : base.error.message;
    return {
      ok: false,
      error: { ...base.error, message: message + revoked + ran + suffix, action },
    };
  }

  /** `terminal.run` itself failed: the terminal may or may not exist, rollback checks by label. */
  async #runFailure(error: HcLikeError): Promise<Failure> {
    if (isHcUnreachableKind(error.kind)) return this.#hcFailure(error);
    let live = "";
    try {
      const status = await this.#d.hc.serverStatus();
      live = ` hc reports ${status.live} live terminals.`;
    } catch {
      // The count is a hint; the failure below is the point.
    }
    const timeout = error.kind === "timeout";
    return fail(
      "launch_failed",
      `${describeHc(error)}${live}${timeout ? " The terminal may exist anyway; pelegate rolled back what it could." : ""}`,
      timeout
        ? "Check that the core is responsive with `hc server status`, then retry."
        : "Fix the cause hc names (for example a missing program or a full core), then retry.",
    );
  }

  /**
   * Kills and removes whatever carries this run's label, then restores the mailbox. Runs without
   * the startup claim, so the invariant is: the mailbox is restored or removed only after
   * `terminate` proved every terminal dead (notes stay empty), or, when a cut-off run left no
   * terminal to stop, under the claim; and never over what a child wrote for the owner
   * (`#startSign`). A free claim or a finished terminal proves only that no child is running now.
   * `revoked`: the mailbox was restored with no terminal seen, so a terminal hc creates late
   * starts nothing (#158). `started`: what showed that a child had run; the mailbox is then kept.
   */
  async #rollback(
    r: Reserved,
    uncertain: boolean,
  ): Promise<{ notes: string[]; revoked: boolean; started?: StartSign }> {
    const { hc, clock, logger, settings } = this.#d;
    const notes: string[] = [];
    let listed = true;
    let terminals: HcTerminal[] = [];
    const list = async () => {
      try {
        terminals = (await hc.list({ all: true, labels: { [LABEL_RUN]: r.runId } })).terminals;
      } catch (error) {
        listed = false;
        logger.warn(
          `Rollback of ${r.label} could not list terminals by run label: ${errorText(error)}`,
          { label: r.label },
        );
      }
    };
    await list();
    if (listed && uncertain && terminals.length === 0) {
      // terminal.run was cut off: hc may still create the terminal, so look once more.
      await clock.sleep(settings.launch.statusPollMs);
      await list();
      if (listed && terminals.length === 0)
        logger.warn(
          `terminal.run for ${r.label} did not complete and no terminal carries pelegate.run=${r.runId}; if one appears later, close it from \`hc list\`.`,
          { label: r.label, runId: r.runId },
        );
    }
    for (const terminal of terminals) {
      const done = await terminate(
        { hc, clock, logger, settings },
        {
          terminal: terminal.address,
          runId: r.runId,
          expectedCoreId: r.target.coreId,
          interrupt: false,
          ...(harnessOf(r.target.definition) === "claude" ? { claude: true } : {}),
        },
      );
      if (isTerminated(done)) continue;
      const t = terminal.address;
      notes.push(
        done.status === "unverified"
          ? `Terminal ${t}: kill sent, exit unconfirmed.`
          : done.status === "refused"
            ? `Terminal ${t} was left running because its run label or hc core did not match.`
            : `Terminal ${t} could not be stopped (${done.status}) and may still be running.`,
      );
    }
    const unseen = uncertain && terminals.length === 0;
    if (!listed && !unseen)
      notes.push("hc could not be listed, so a terminal of this run may still exist.");
    if (unseen) {
      try {
        // A child holds this for as long as it runs, so claiming it proves none is running.
        r.release = this.#d.store.claim(r.mailbox);
      } catch (error) {
        notes.push(
          (error as { code?: string }).code === "MAILBOX_CLAIM_OCCUPIED"
            ? "A process already holds the mailbox, so the child may be running."
            : `The launch could not be revoked because the mailbox could not be claimed (${errorText(error)}); check that the pelegate data directory is writable, or a late child may run the task.`,
        );
      }
    }
    // A cut-off run whose terminals, if it left any, had all ended before this rollback: nothing
    // here stopped the child, so any trace of its start counts, not only what it wrote for us.
    const ended = uncertain && terminals.every((t) => t.state === "finished");
    const started = notes.length === 0 ? this.#startSign(r, ended) : undefined;
    if (notes.length === 0 && started === undefined) {
      const failed = this.#restoreMailbox(r);
      if (unseen && failed !== undefined)
        notes.push(
          `The launch could not be revoked (${failed}); check that the pelegate data directory is writable, or a late child may run the task.`,
        );
    }
    this.#finishReservation(r);
    await this.#disposePlan(r.plan);
    if (started) return { notes, revoked: false, started };
    return { notes, revoked: unseen && notes.length === 0 };
  }

  /**
   * What shows that a child of this run ran, or undefined. A child writes, in its mailbox:
   * - `ask`, `ownerMessage`, `approvalRequest` and `result` records, which carry the run id and are
   *   meant for the owner, so they always count. A result with outcome `exited` is the owner's own
   *   stand-in for a missing one, so it is no sign.
   * - `startup.json`, this run's outcome (`ready` before the first delivery, or `failed`), and its
   *   terminal id in `state.json` (an owner records one too, but only as it marks it `exited`).
   *   These count only for a child that `ended` by itself: one this rollback stopped had
   *   started by design, and rolling that back is what was asked. A `failed` outcome is written
   *   before any delivery, so with no record it shows that no task ran, whatever the state says.
   * - processed marks, Claude Code queue files and evidence snapshots, which name no run or lie
   *   outside the mailbox: each is written only after a delivery, so after `startup.json`.
   * - its claim, which is gone once it exits. Grandchildren likewise follow a delivery.
   * Anything unreadable counts as a sign: keeping a mailbox loses nothing.
   */
  #startSign(r: Reserved, ended: boolean): StartSign | undefined {
    const { store } = this.#d;
    try {
      const records = store
        .list(r.mailbox, ["result", "ownerMessage", "ask", "approvalRequest"])
        .map((stored) => stored.record)
        .filter((x) => x.runId === r.runId && !("outcome" in x && x.outcome === "exited"));
      const result = records.some((x) => x.kind === "result");
      if (records[0]) return { found: `it wrote a record of kind ${records[0].kind}`, result };
      if (!ended) return undefined;
      const startup = store.readStartup(r.mailbox);
      // A child whose startup failed delivered nothing: it ran no task.
      if (startup?.runId === r.runId)
        return startup.status === "ready"
          ? { found: "it reported startup ready", result }
          : undefined;
      const state = store.readState(r.mailbox);
      if (
        state?.runId === r.runId &&
        state.lifecycle !== "exited" &&
        state.terminalId !== undefined
      )
        return { found: `it recorded terminal ${state.terminalId}`, result };
      return undefined;
    } catch (error) {
      return {
        found: `its mailbox could not be read to rule that out: ${errorText(error)}; check the pelegate data directory`,
        result: false,
        unsure: true,
      };
    }
  }

  // ---- the startup wait -----------------------------------------------------------------------

  #readStartup(r: Reserved): StartupOutcome | undefined {
    try {
      const outcome = this.#d.store.readStartup(r.mailbox);
      // An outcome of an earlier run (a resumed mailbox) is not ours.
      return outcome?.runId === r.runId ? outcome : undefined;
    } catch (error) {
      this.#d.logger.warn(`startup.json of ${r.label} is unreadable: ${errorText(error)}`, {
        label: r.label,
      });
      return undefined;
    }
  }

  /**
   * Checks what the child says it started with against the request. The directory is always
   * checked; the model against the one the launch argv fixes, whether from the definition, an
   * inherited owner model or `launch.extraArgs` (the same argv ChildRuntime checks). A field the child did not echo is not verified, which keeps older records valid.
   */
  async #verifyEcho(echo: StartupEcho | undefined, r: Reserved): Promise<Outcome<true>> {
    const mismatch = (what: "model" | "working directory", expected: string, actual: string) => {
      r.echoMismatch = true;
      return fail(
        "launch_failed",
        `The child ${JSON.stringify(r.label)} started with the wrong ${what}: expected ${JSON.stringify(expected)} but it reported ${JSON.stringify(actual)}.`,
        `Check ${what === "model" ? "pi's model list and settings in this environment" : "that the directory exists and is not remapped by a link or mount"}, then delegate again.`,
        { label: r.label, expected, actual },
      );
    };
    const model = r.launchedModel;
    if (
      model !== undefined &&
      echo?.model !== undefined &&
      echo.model.toLowerCase() !== model.toLowerCase()
    )
      return mismatch("model", model, echo.model);
    if (echo?.cwd !== undefined && this.#d.realpath) {
      const expected = await this.#d.realpath(r.target.cwd);
      if (expected !== undefined && expected !== echo.cwd)
        return mismatch("working directory", expected, echo.cwd);
    }
    return ok(true);
  }

  async #startupOutcome(
    outcome: StartupOutcome,
    r: Reserved,
    terminal: TerminalId,
  ): Promise<Outcome<true>> {
    if (outcome.status === "ready") return this.#verifyEcho(outcome.echo, r);
    return fail(
      "launch_failed",
      `The child ${JSON.stringify(r.label)} failed to start at stage "${outcome.stage}": ${outcome.error}${await this.#screenExcerpt(terminal)}`,
      "Fix the cause named above (the stage says which step failed) and retry.",
      { label: r.label, stage: outcome.stage },
    );
  }

  /**
   * Waits for `ready` or `failed` in startup.json. Fails fast when hc reports the terminal
   * finished or removed (R6) and with `startup_timeout` after `launch.startupTimeoutMs`. hc events
   * are the primary signal; when the event connection is down the terminal is polled instead.
   */
  async #awaitStartup(
    r: Reserved,
    terminal: TerminalId,
    signal: AbortSignal,
  ): Promise<Outcome<true>> {
    const { hc, clock, settings } = this.#d;
    const startedAt = clock.now();
    const claude = r.target.definition.frontmatter.harness === "claude";
    let gone: string | undefined;
    let eventsDown = false;
    let diagnosed = false;
    let nextTrustCheck = startedAt + settings.launch.startDiagnosticTimeoutMs;
    const subscription = hc.subscribe(
      { terminal },
      this.#guard.callback((item: Parameters<Parameters<HcBackend["subscribe"]>[1]>[0]) => {
        if (item.kind === "disconnected") {
          eventsDown = true;
        } else if (item.kind === "snapshot") {
          eventsDown = false;
          const mine = item.terminals.find((t) => t.address === terminal);
          if (!mine) gone ??= "is no longer known to hc";
          else if (mine.state === "finished") gone ??= describeFinish(mine);
        } else if (item.event.type === "finished") {
          const data = item.event.data as {
            reason?: string | null;
            exit_code?: number | null;
          };
          gone ??=
            data.reason === "killed"
              ? "was killed"
              : `exited${data.exit_code == null ? "" : ` with code ${data.exit_code}`}`;
        } else if (item.event.type === "removed") {
          gone ??= "was removed";
        }
      }),
    );
    try {
      for (;;) {
        signal.throwIfAborted();
        const outcome = this.#readStartup(r);
        if (outcome) return await this.#startupOutcome(outcome, r, terminal);
        if (eventsDown) {
          const current = await hc.get(terminal, signal);
          signal.throwIfAborted();
          if (!current) gone ??= "is no longer known to hc";
          else if (current.state === "finished") gone ??= describeFinish(current);
        }
        if (gone !== undefined) {
          const excerpt = await this.#screenExcerpt(terminal);
          signal.throwIfAborted();
          const late = this.#readStartup(r);
          if (late) return await this.#startupOutcome(late, r, terminal);
          return fail(
            "launch_failed",
            `The child ${JSON.stringify(r.label)} (terminal ${terminal}) ${gone} before it reported startup.${excerpt}`,
            `Read the screen output above for the cause, fix it (a missing program, a bad flag or a crash ${claude ? "while Claude Code started" : "in pi's startup"}), then retry.`,
            { label: r.label, terminalId: terminal },
          );
        }
        if (clock.now() >= nextTrustCheck) {
          nextTrustCheck = clock.now() + settings.launch.startDiagnosticTimeoutMs;
          const trust = await this.#trustPromptFailure(r, terminal);
          signal.throwIfAborted();
          if (trust) {
            const late = this.#readStartup(r);
            if (late) return await this.#startupOutcome(late, r, terminal);
            return trust;
          }
        }
        if (!diagnosed && clock.now() - startedAt >= settings.launch.startDiagnosticTimeoutMs) {
          diagnosed = true;
          const excerpt = await this.#screenExcerpt(terminal);
          signal.throwIfAborted();
          this.#d.logger.info(
            `Child ${r.label} (terminal ${terminal}) has not reported startup after ${settings.launch.startDiagnosticTimeoutMs} ms.${excerpt}`,
            { label: r.label, terminalId: terminal },
          );
        }
        if (clock.now() - startedAt >= settings.launch.startupTimeoutMs) {
          const excerpt = await this.#screenExcerpt(terminal);
          signal.throwIfAborted();
          // One more look: the child may have reported while the screen was being read.
          const late = this.#readStartup(r);
          if (late) return await this.#startupOutcome(late, r, terminal);
          return fail(
            "startup_timeout",
            `The child ${JSON.stringify(r.label)} (terminal ${terminal}) did not report startup within ${settings.launch.startupTimeoutMs} ms.${excerpt}`,
            claude
              ? `Run \`claude\` once in ${r.target.cwd} and answer whatever it asks there (folder trust, a login), or raise launch.startupTimeoutMs, then start the agent again.`
              : "Check the screen output above (a trust prompt or a login can block pi), or raise launch.startupTimeoutMs, then retry.",
            {
              label: r.label,
              terminalId: terminal,
              timeoutMs: settings.launch.startupTimeoutMs,
            },
          );
        }
        await clock.sleep(settings.launch.statusPollMs, signal);
      }
    } finally {
      subscription.close();
    }
  }

  // ---- stop -----------------------------------------------------------------------------------

  async #stop(
    label: string,
    signal: AbortSignal,
    close?: { runId: string },
  ): Promise<Outcome<StopResult>> {
    const { identity, store, sessions } = this.#d;
    const root = findOwnedAgent(store, identity, label);
    if (!root.ok) return root;
    if (close) {
      const refused = this.#closeRefusal(root.value, close.runId);
      if (refused) return refused;
    }
    for (const run of this.#inFlight) {
      if (run === root.value.state.runId)
        return fail(
          "not_live",
          `Agent ${JSON.stringify(label)} is still starting: its launch has not returned yet, so there is nothing to stop safely.`,
          "Retry stop_agent after delegate_agent or resume_agent returns, or cancel that call.",
          { label },
        );
    }
    const reap = this.#reapDeps();
    const world = await readScopeWorld(reap, signal);
    const rootTarget = targetOf(world, root.value);
    // No terminal carries the run label: "gone" is only proof on the core the agent was launched
    // under. After an hc core change every list is empty, and marking live children exited would
    // let them overwrite it later and deliver a duplicate result (R17).
    const foreign = walkSubtree(world, [rootTarget])
      .flat()
      .filter(
        (t) => !t.terminal && t.state?.coreId !== undefined && t.state.coreId !== world.coreId,
      );
    if (foreign.length > 0)
      return fail(
        "hc_unavailable",
        `hc is now core ${world.coreId}, but ${foreign.map((t) => JSON.stringify(t.label)).join(", ")} ran under another core, so their terminals cannot be found and nothing was stopped or marked exited.`,
        "Reconnect to the original core (hc server status shows the core id), then call stop_agent again; the agents may still be running there.",
        { labels: foreign.map((t) => t.label), coreId: world.coreId },
      );
    const { stopped, removed, tasks, warnings } = await reapSubtree(reap, world, [rootTarget], {
      keepSettled: close !== undefined,
      signal,
    });
    let sessionFile = root.value.state.piSessionFile;
    if (!sessionFile) {
      try {
        sessionFile = (await sessions.locate({ sessionId: root.value.state.piSessionId }, signal))
          ?.path;
      } catch {
        // The session file is a convenience in the result; a missing one is not a stop failure.
      }
    }
    return ok({
      label,
      stopped,
      removed,
      tasks,
      ...(sessionFile ? { sessionFile } : {}),
      ...(ranOnClaude(store, root.value.mailbox, root.value.state) ? { claude: true } : {}),
      warnings,
    });
  }

  #reapDeps(): ReapDeps {
    return reapDepsOf(this.#d, this.#d.identity.scopeId);
  }

  /**
   * Closes a settled run whose terminal is still open before its session is resumed (one live
   * terminal per session, R11), reaping any descendant still live. A settled state stays settled.
   * Returns the refusal when the old terminal could not be closed.
   */
  async #closeForResume(
    world: World,
    entry: MailboxEntry,
    signal: AbortSignal,
  ): Promise<Failure | undefined> {
    const reap = this.#reapDeps();
    const out = await reapSubtree(reap, world, [targetOf(world, entry)], {
      keepSettled: true,
      signal,
    });
    if (!out.unconfirmed.includes(entry.state.label)) return undefined;
    return fail(
      "label_taken",
      `Agent ${JSON.stringify(entry.state.label)} finished, but its terminal could not be closed (${out.warnings.join(" ")}), so the session was not resumed: it would run in two terminals.`,
      `Check the terminal with hc list, stop it with stop_agent "${entry.state.label}", then retry resume_agent.`,
      { label: entry.state.label },
    );
  }

  /**
   * A child whose own state carries the stop fence starts nothing: its owner is stopping it and
   * its subtree (shared/reap.ts), and a new agent would outlive that stop.
   */
  #stopFence(): Failure | undefined {
    const { identity, store } = this.#d;
    if (!isFenced(store, identity)) return undefined;
    return fail(
      "owner_stopping",
      "Your owner is stopping you and every agent you started, so no new agent can be started.",
      `Do not retry. Finish your turn with what you have; ${resumeAdvice(store.hasClaudeFiles(identity.child!.mailbox as MailboxId), "your owner can resume your session later", "your owner can start a new agent from it later")}.`,
      { label: identity.child!.label },
    );
  }

  /** close on result runs only for the same run, still finished; otherwise the reason. */
  #closeRefusal(entry: MailboxEntry, runId: string): Failure | undefined {
    const { store, settings } = this.#d;
    const { state } = entry;
    if (state.runId !== runId)
      return fail(
        "not_live",
        `Agent ${JSON.stringify(state.label)} was relaunched (run ${state.runId}, not ${runId}), so the settled run's terminal is not closed.`,
        "Nothing to do: the new run has its own close on result.",
        { label: state.label },
      );
    let finished: number | undefined;
    try {
      finished = finishedAt(readMailboxView(store, settings, entry.mailbox, state).facts);
    } catch (error) {
      return fail(
        "io",
        `Agent ${JSON.stringify(state.label)}'s mailbox could not be read (${errorText(error)}), so its terminal was left open.`,
        `Fix the mailbox file named above, or close it with stop_agent "${state.label}".`,
        { label: state.label },
      );
    }
    if (finished === undefined)
      return fail(
        "not_live",
        `Agent ${JSON.stringify(state.label)} is no longer finished (lifecycle ${state.lifecycle}; a resume reached it, or its result is not consumed yet), so its terminal stays open.`,
        "Nothing to do: it closes on its next settle.",
        { label: state.label },
      );
    return undefined;
  }
}

/** Start of the catalog's message for an unknown thinking level; definitions/catalog-thinking.test.ts pins it. */
const THINKING_REFUSAL_PREFIX = "Thinking level";

/**
 * Where a launch's model comes from, by what decides the final argv: a per-call model, then a
 * model in the plan (the definition's), then the owner's injected model, else the host's default.
 * A resume keeps the source its run record stored; a record without one is labelled by the
 * definition alone and never claims an override.
 */
function sourceOf(
  target: LaunchTarget,
  plan: LaunchPlan,
  ownerModel: string | undefined,
): ModelSource {
  if (target.model !== undefined) return "override";
  if (target.mode === "resume") {
    if (target.keepModel !== undefined) return "override";
    if (target.storedSource !== undefined) return target.storedSource;
  }
  if (plan.args.includes("--model")) return "definition";
  return ownerModel !== undefined ? "owner" : "host default";
}

/**
 * What the tier word of a resumed definition stands for: the model the agent ran, so that a changed
 * delegation.piModelTiers leaves it alone. A definition edited to another word follows the setting.
 */
function tierChoice(state: AgentState, stored: Partial<LaunchTarget>): TierChoice {
  const model = state.model?.trim();
  return {
    chosen: stored.keepModel !== undefined,
    ...(state.modelTier !== undefined && model ? { kept: { tier: state.modelTier, model } } : {}),
  };
}

/**
 * What a resume carries over from the run record. Only a model chosen as an override is pinned
 * (with the thinking level that came with it): pi restores the session's own model when it
 * reopens the file, so any other model follows the definition as edited since. A blank pinned
 * model is skipped with a warning.
 */
function resumeChoice(state: AgentState): Partial<LaunchTarget> {
  const out: Partial<LaunchTarget> = {};
  const reported = state.model?.trim();
  if (reported) out.reportedModel = reported;
  if (state.modelSource !== undefined) out.storedSource = state.modelSource;
  if (state.modelSource !== "override") return out;
  if (reported) out.keepModel = reported;
  else if (state.model !== undefined)
    out.notes = [
      `The stored model ${JSON.stringify(state.model)} is blank, so it was ignored and the agent resumes with its default model.`,
    ];
  if (state.thinking !== undefined) out.keepThinking = state.thinking;
  return out;
}
