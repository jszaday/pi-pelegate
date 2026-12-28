// Runtime ports: time, ids, logging, the process environment, and the two pi seams
// (Notifier on the owner, ChildSession in a child). Types only; implementations live in adapters/
// (node-clock.ts, pi-notifier.ts, pi-child-session.ts, the Env reader) and test/support/.

import type { UsageTotals } from "./records.ts";

/** Removes a listener or cancels a subscription. Idempotent. */
export type Unsubscribe = () => void;

/** A scheduled timer. `cancel` is idempotent and safe after the timer fired. */
export interface TimerHandle {
  cancel(): void;
}

/**
 * Wall-clock time and timers. Every delay in pelegate goes through this port, so tests drive time
 * with the fake in test/support/fake-clock.ts and never sleep.
 *
 * Decision: timers return a handle with `cancel()` instead of exposing clearTimeout/clearInterval,
 * so callers cannot pass a handle to the wrong clear function. The node adapter unrefs its timers
 * so a pending pelegate timer never keeps a pi process alive.
 */
export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /** Runs `fn` once after `delayMs`. */
  setTimeout(fn: () => void, delayMs: number): TimerHandle;
  /** Runs `fn` every `intervalMs` until cancelled. */
  setInterval(fn: () => void, intervalMs: number): TimerHandle;
  /**
   * Resolves after `delayMs`. Rejects with the signal's reason (an `AbortError` when none was given)
   * if `signal` aborts first, and cancels the timer.
   */
  sleep(delayMs: number, signal?: AbortSignal): Promise<void>;
}

/** Identifier source, injected so tests get deterministic ids. */
export interface IdGen {
  /** A random RFC 4122 version-4 UUID in lowercase canonical form. Used for every record id. */
  uuid(): string;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

/** Structured fields attached to a log line. Values must be JSON-serializable. */
export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

/**
 * The process environment as an immutable record. Only adapters/ and the composition roots read
 * `process.env`; everything else receives this record (design section 2.1).
 */
export type Env = Readonly<Record<string, string | undefined>>;

/** Names of the variables in the owner-to-child launch contract (design section 4.3). */
export type PelegateEnvName =
  | "PELEGATE_CHILD"
  | "PELEGATE_MAILBOX"
  | "PELEGATE_RUN_ID"
  | "PELEGATE_OWNER_SESSION_ID"
  | "PELEGATE_SCOPE"
  | "PELEGATE_LABEL"
  | "PELEGATE_DEPTH"
  | "PELEGATE_DEFINITION"
  | "PELEGATE_ALLOWED_DEFINITIONS";

/** The child half of the launch contract, parsed from `PELEGATE_*` by the Env adapter. */
export interface ChildContract {
  /** Absolute mailbox directory (PELEGATE_MAILBOX). */
  mailbox: string;
  runId: string;
  ownerSessionId: string;
  label: string;
  definition: string;
  /**
   * Definitions this child may start, as the environment says (PELEGATE_ALLOWED_DEFINITIONS,
   * comma-separated). The owner side checks the bootstrap's list instead (`withOwnerLimits`).
   */
  allowedDefinitions: readonly string[];
}

/**
 * Who this pi process is. Built by the composition root in `session_start`, because the pi session
 * id is not known in the extension factory.
 */
export interface SelfIdentity {
  role: "owner" | "child";
  /** This process's pi session id. */
  sessionId: string;
  /** This process's persisted pi session file, when pi has one. */
  sessionFile?: string;
  cwd: string;
  /** pi's agent directory (PI_CODING_AGENT_DIR or its default): pi sessions and `PI_CODING_AGENT_DIR` for pi children. */
  agentDir: string;
  /**
   * Root of pelegate's shared state: `mailboxes`, `peers`, `evidence` and `locks`. Resolved by the
   * composition root (`resolveDataRoot`): `PELEGATE_DATA_DIR`, else `<agentDir>/pelegate`.
   */
  dataRoot: string;
  /**
   * Root owner's pi session id. Equals `sessionId` for a top-level owner; children inherit it
   * through PELEGATE_SCOPE.
   */
  scopeId: string;
  /** 0 for a top-level owner, parent depth + 1 for a child (PELEGATE_DEPTH). */
  depth: number;
  /**
   * This process's own hc terminal (HC_TERMINAL_ID), present only when the endpoint resolver
   * trusted it, i.e. its HC_TERMINAL_SOCKET equals the resolved socket (design section 4.1).
   * Absent for an owner running outside hc.
   */
  terminalId?: string;
  /** Present exactly when `role` is `child`. */
  child?: ChildContract;
}

/** Category of an owner-side notice; the pi adapter maps it to a `pelegate-<kind>` customType. */
export type NoticeKind =
  | "result"
  | "ask"
  | "approval"
  | "ownerMessage"
  | "peerMessage"
  | "attention";

/**
 * A message delivered into the owner's own pi context. Content is model-visible text already
 * formatted by the caller; `details` is kept for renderers.
 */
export interface OwnerNotice {
  kind: NoticeKind;
  /** Model-visible text. */
  content: string;
  /** Agent label or peer name the notice concerns. */
  from?: string;
  /** Whether the notice triggers a turn on an idle owner. Absent means true; false delivers without waking. */
  wake?: boolean;
  details?: Readonly<Record<string, unknown>>;
}

/**
 * Delivery into the owner's own pi session (design section 3 step 6). The adapter uses
 * `pi.sendMessage` with `triggerTurn: true` so an idle owner wakes, and sets `deliverAs` when the
 * session is streaming.
 */
export interface Notifier {
  /**
   * Inject `notice` into the conversation. Throws only if pi rejects the message.
   *
   * `onDelivered` is the delivery receipt: called at most once, only once the message is in the
   * owner's session, which may be before `deliver` returns or much later (a notice held for an open
   * dialog or a coalescing window, or queued by the host for a running turn). A message the host
   * only queued in memory, where the user can clear it, is not delivered yet; if the host drops it,
   * that is reported through `onFailed`. It is never called for a notice that is dropped or still
   * held when the notifier shuts down. A caller that must not lose the notice (the owner watcher marking a
   * mailbox record processed) waits for it; an implementer that has no later stage may call it
   * before returning, and callers that pass no receipt are unaffected.
   *
   * `onFailed` reports a rejection that comes after `deliver` returned (pi accepted the call and
   * later rejected the message, or a held notice was rejected when released). Exactly one of
   * `onDelivered` and `onFailed` is called per notice, at most once; a throw from `deliver` itself
   * is a failure that calls neither. A caller that waits for the receipt uses it to retry.
   */
  deliver(notice: OwnerNotice, onDelivered?: () => void, onFailed?: (error: unknown) => void): void;
  /** A user-visible toast that is not part of the conversation (settings issues, failed cleanup). */
  alert(text: string, level: "info" | "warning" | "error"): void;
}

/** How a message enters a child's pi session. */
export type InjectMode =
  /** A new user turn; queued as a follow-up when the session is streaming. */
  | "prompt"
  /** Steering: delivered into the running turn (deliverAs `steer`), or a new turn when idle. */
  | "steer";

/** A settle the host keeps until it is handled, and may hand out again. */
export interface KeptSettle {
  /**
   * A UUID that stays the same each time the settle is handed out, also after a restart; records
   * written for the settle take it as theirs.
   */
  id: string;
  /** The request open when the turn ended, else the last finished one; absent when unknown. */
  requestId?: string;
}

/** What the child's last run produced, reported on pi's `agent_settled`. */
export interface SettledInfo {
  aborted: boolean;
  /** Text of the final assistant message of the run, when there is one. */
  finalText?: string;
  /** Error message when the run ended with an error. */
  error?: string;
  contextUsage?: ContextUsage;
}

export interface ContextUsage {
  /** null when pi could not count. */
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

/**
 * The child's own pi session, as the child runtime needs it. The adapter captures the latest
 * ExtensionContext from pi events (design F3).
 */
export interface ChildSession {
  /**
   * Inject `text` as a user message using `mode`. `id` names the record the text comes from, for a
   * host that has to tell a record injected again from another record with the same text.
   *
   * A host that can lose the text after it takes it returns "queued", for every send with a
   * `receipt`, and later calls that: true once the text is in the model's context, false when it was
   * removed unseen, undefined when the host cannot tell. It calls false or undefined before it hands
   * out the settle of the aborted run. Any other return means the host has the text for good, and
   * `receipt` is not called.
   */
  sendUserMessage(
    text: string,
    mode: InjectMode,
    id?: string,
    receipt?: (taken: boolean | undefined) => void,
  ): "queued" | void;
  /**
   * False while the host is busy with something that is not a run (pi compacting on request) and
   * would refuse `sendUserMessage` without telling the caller (#385): keep the record and ask again
   * later. Optional; a host without it takes a message at any time.
   */
  canTakeMessage?(): boolean;
  /**
   * True while an aborted run has not ended: a text sent now would be read by that run, ahead of an
   * interrupt's text that waits for its end. Optional; absent for a host where it cannot.
   */
  aborting?(): boolean;
  /** Abort the current agent operation; no-op when idle. */
  abort(): void;
  isIdle(): boolean;
  /**
   * Called on every pi `agent_settled`. A listener may return a promise that resolves once what it
   * does with the settle is durable, `false` when that failed and the settle should be handed out
   * again. A host that keeps no settle events ignores the return value. The promise never rejects.
   * `kept` is absent when the host cannot repeat a settle.
   */
  onSettled(listener: (info: SettledInfo, kept?: KeptSettle) => unknown): Unsubscribe;
  /**
   * Whether a settle of `requestId`'s turn, or of a turn whose request is unknown, is still to be
   * handed out. Optional; absent for a host that keeps no settle events.
   */
  keptSettle?(requestId: string): boolean;
  /**
   * Called when pi is about to settle a run (`agent_before_settle`, not fired for an aborted run).
   * A listener returning text asks pi for one more turn that starts with that text as a visible
   * custom message; it is asked only when the run completed (not on error or abort); returning undefined lets the run settle. Optional so sessions without the
   * boundary never continue.
   */
  onBeforeSettle?(listener: () => string | undefined): Unsubscribe;
  sessionId(): string;
  sessionFile(): string | undefined;
  contextUsage(): ContextUsage | undefined;
  /**
   * Cumulative usage of the whole session file, summed like pi's footer. Optional so that
   * sessions without it publish no usage; undefined when pi has no context yet.
   */
  sessionUsage?(): UsageTotals | undefined;
  /** The session's current model, when pi has one. */
  model(): { id: string; thinking?: string } | undefined;
  /** Appends a custom entry to the child's own pi session (used for the context-retired marker). */
  appendEntry(customType: string, data: unknown): void;
  /**
   * Optional (#367): the host starts this session's first turn itself, once it can report that turn,
   * and takes its text from `turn`. Returns true when the host will call `turn` (see
   * `LaunchTurn`); false when no such turn comes in this session, so every record is injected with
   * `sendUserMessage`. A host without it is treated as returning false.
   */
  onLaunchTurn?(turn: LaunchTurn): boolean;
}

/**
 * The runtime's side of a host's launch turn (#367). After `take` resolved with text, the host calls
 * `started` once that text's own run started, or `decline` to hand the text back unused. The taken
 * record is accepted only on `started`: without it by the time the session is idle after
 * `launch.startupTimeoutMs`, it is injected as usual, so a launch turn the host's agent refused
 * costs a redelivery, never the record.
 */
export interface LaunchTurn {
  /**
   * The host is idle and ready to start the launch turn: resolves with the text of the first owner
   * record to inject, or undefined when there is none (the host then starts no turn). Never rejects.
   */
  take(): Promise<string | undefined>;
  /**
   * No launch turn will come (the host was busy, or another run started first), or the text taken
   * will not start one: inject as usual. Ignored after `started`.
   */
  decline(): void;
  /** The run of the launch turn's own text started: its record is accepted, later ones may follow. */
  started(): void;
}

/** A background task running in this process, as the child runtime reports it (pi-bg, if present). */
export interface BackgroundTask {
  id: string;
  command: string;
  /** The task's label, when it has one. */
  description?: string;
}

/**
 * What is still running in this pi process outside the model's turn. The pi-bg adapter answers
 * from pi's event bus; an empty list means nothing is running or no provider is present.
 */
export interface BackgroundTasks {
  /** Never throws. */
  running(): readonly BackgroundTask[];
}

/** `sent: false` carries why the pid was not signalled (nothing was). */
export type SignalOutcome = { sent: true } | { sent: false; reason: string };

/**
 * Sends a signal to a child's process after proving the pid belongs to the run (the adapter checks
 * the process's own environment); may also throw. Absent from a build or test world that cannot.
 */
export type SignalProcess = (pid: number, signal: "SIGTERM", runId: string) => SignalOutcome;
