// One place every service test builds its world: the fake hc, a fake clock and ids, the real
// mailbox and evidence stores on a temp directory, identity factories, a recording Notifier, a
// scripted child session, a capturing logger and trace sink, and the owner-side services'
// discovery (`journal`: a follower the store announces to and a reconcile scheduler). Workers
// extend what they need locally (wrap or subclass); keep this file to what two or more services
// share.
//
//   const world = serviceWorld();
//   t.after(world.cleanup);
//   world.hc.run(...); world.clock.advance(1000); world.notifier.delivered; ...
//
// Hook: the definition catalog needs a DefinitionSource and pi's frontmatter parser, so it is not
// built here; a test that needs one assigns `world.catalog`.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KINDS } from "../../src/kinds/registry.ts";
import type { DefinitionCatalog } from "../../src/ports/definitions.ts";
import type {
  ChildContract,
  BackgroundTask,
  BackgroundTasks,
  ChildSession,
  ContextUsage,
  InjectMode,
  LogFields,
  LogLevel,
  Logger,
  Notifier,
  OwnerNotice,
  SelfIdentity,
  SettledInfo,
  Unsubscribe,
} from "../../src/ports/runtime.ts";
import type {
  TraceFacts,
  TraceOp,
  TraceOutcome,
  TraceSink,
  TraceSpan,
} from "../../src/ports/trace.ts";
import type { Settings } from "../../src/settings/schema.ts";
import type { ReconcileScheduler } from "../../src/ports/journal-reconcile.ts";
import type { MailboxChangeSink } from "../../src/ports/store.ts";
import { createReconcileScheduler } from "../../src/services/journal-reconcile.ts";
import type { CommonDeps } from "../../src/services/shared/deps.ts";
import { FileEvidenceStore } from "../../src/store/evidence.ts";
import { FileMailboxStore } from "../../src/store/mailbox.ts";
import { AnnouncingFollower } from "./announcing-follower.ts";
import { FakeClock } from "./fake-clock.ts";
import { FakeHc } from "./fake-hc.ts";
import { FakeIds } from "./fake-ids.ts";
import { settingsWith } from "./store-fixtures.ts";

export const OWNER_SESSION_ID = "owner-session";
export const SCOPE_ID = "owner-session";
export const TEST_VERSION = "0.0.0-test";

export interface LogLine {
  level: LogLevel;
  message: string;
  fields?: LogFields;
}

/** Logger that keeps every line. */
export class CapturingLogger implements Logger {
  readonly lines: LogLine[] = [];
  debug = (message: string, fields?: LogFields) => this.#add("debug", message, fields);
  info = (message: string, fields?: LogFields) => this.#add("info", message, fields);
  warn = (message: string, fields?: LogFields) => this.#add("warn", message, fields);
  error = (message: string, fields?: LogFields) => this.#add("error", message, fields);

  at(level: LogLevel): LogLine[] {
    return this.lines.filter((l) => l.level === level);
  }

  #add(level: LogLevel, message: string, fields?: LogFields): void {
    this.lines.push({ level, message, ...(fields === undefined ? {} : { fields }) });
  }
}

/** A span as CapturingTrace saw it. The `...At` times are readings of the trace's clock. */
export class CapturedSpan implements TraceSpan {
  readonly op: TraceOp;
  readonly facts: TraceFacts;
  readonly startedAt: number;
  /** The methods called, in order. */
  readonly calls: ("add" | "sent" | "answered" | "end")[] = [];
  connection?: number;
  sentAt?: number;
  answeredAt?: number;
  endedAt?: number;
  outcome?: TraceOutcome;
  code?: string;
  readonly #now: () => number;

  constructor(op: TraceOp, facts: TraceFacts, now: () => number) {
    this.op = op;
    this.facts = { ...facts };
    this.#now = now;
    this.startedAt = now();
  }
  add(facts: TraceFacts): void {
    this.calls.push("add");
    Object.assign(this.facts, facts);
  }
  sent(connection: number): void {
    this.calls.push("sent");
    this.connection = connection;
    this.sentAt = this.#now();
  }
  answered(): void {
    this.calls.push("answered");
    this.answeredAt = this.#now();
  }
  end(outcome: TraceOutcome, code?: string): void {
    this.calls.push("end");
    this.endedAt = this.#now();
    this.outcome = outcome;
    if (code !== undefined) this.code = code;
  }
}

/** TraceSink that keeps every span, in the order of their starts. */
export class CapturingTrace implements TraceSink {
  readonly spans: CapturedSpan[] = [];
  readonly #now: () => number;

  constructor(now: () => number = () => 0) {
    this.#now = now;
  }
  start(op: TraceOp, facts: TraceFacts = {}): CapturedSpan {
    const span = new CapturedSpan(op, facts, this.#now);
    this.spans.push(span);
    return span;
  }
  of(op: TraceOp): CapturedSpan[] {
    return this.spans.filter((s) => s.op === op);
  }
}

/** Notifier that records deliveries and alerts. */
export class RecordingNotifier implements Notifier {
  readonly delivered: OwnerNotice[] = [];
  readonly alerts: { text: string; level: "info" | "warning" | "error" }[] = [];
  /** Set to make `deliver` throw, as pi does when it rejects a message. */
  failDeliveryWith?: Error;

  /** Receipts held back by `holdReceipts`, fired by `releaseReceipts`. */
  holdReceipts = false;
  readonly heldReceipts: (() => void)[] = [];
  /** Failure callbacks of the notices whose receipts are held, in the same order. */
  readonly heldFailures: ((error: unknown) => void)[] = [];

  deliver(
    notice: OwnerNotice,
    onDelivered?: () => void,
    onFailed?: (error: unknown) => void,
  ): void {
    if (this.failDeliveryWith) throw this.failDeliveryWith;
    this.delivered.push(notice);
    if (!onDelivered) return;
    if (this.holdReceipts) {
      this.heldReceipts.push(onDelivered);
      this.heldFailures.push(onFailed ?? (() => undefined));
    } else onDelivered();
  }

  /** Reject the held notices after the fact, as pi does when it accepts a call and then fails. */
  failHeld(error: Error): void {
    this.heldReceipts.splice(0);
    for (const failed of this.heldFailures.splice(0)) failed(error);
  }

  /** Fire every held receipt in order, as pi accepting held notices would. */
  releaseReceipts(): void {
    this.heldFailures.splice(0);
    for (const receipt of this.heldReceipts.splice(0)) receipt();
  }

  alert(text: string, level: "info" | "warning" | "error"): void {
    this.alerts.push({ text, level });
  }
}

/** A ChildSession whose idleness, model and settles the test scripts. */
export class ScriptedChildSession implements ChildSession {
  /** Every injection, in order. */
  readonly injections: { text: string; mode: InjectMode }[] = [];
  /** Every `appendEntry` call, in order. */
  readonly entries: { customType: string; data: unknown }[] = [];
  aborts = 0;
  idle = true;
  /** False: the host is compacting (#385). */
  takesMessages = true;
  modelInfo: { id: string; thinking?: string } | undefined = { id: "test-model" };
  usage: ContextUsage | undefined;
  readonly #listeners = new Set<(info: SettledInfo) => void>();
  readonly #beforeSettle = new Set<() => string | undefined>();

  readonly #id: string;
  readonly #file: string | undefined;

  constructor(id = "child-session", file?: string) {
    this.#id = id;
    this.#file = file;
  }

  sendUserMessage(text: string, mode: InjectMode): void {
    this.injections.push({ text, mode });
  }
  canTakeMessage(): boolean {
    return this.takesMessages;
  }
  abort(): void {
    this.aborts += 1;
  }
  isIdle(): boolean {
    return this.idle;
  }
  onSettled(listener: (info: SettledInfo) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  onBeforeSettle(listener: () => string | undefined): Unsubscribe {
    this.#beforeSettle.add(listener);
    return () => this.#beforeSettle.delete(listener);
  }
  sessionId(): string {
    return this.#id;
  }
  sessionFile(): string | undefined {
    return this.#file;
  }
  contextUsage(): ContextUsage | undefined {
    return this.usage;
  }
  model(): { id: string; thinking?: string } | undefined {
    return this.modelInfo;
  }
  appendEntry(customType: string, data: unknown): void {
    this.entries.push({ customType, data });
  }

  /** Fires `onSettled` listeners and leaves the session idle. */
  settle(info: SettledInfo = { aborted: false }): void {
    this.idle = true;
    for (const listener of this.#listeners) listener(info);
  }

  /**
   * Fires the before-settle listeners as pi's `agent_before_settle` does: the first nudge text
   * returned is injected as the continuation's opening message and returned; undefined settles.
   */
  beforeSettle(): string | undefined {
    for (const listener of this.#beforeSettle) {
      const nudge = listener();
      if (nudge) {
        this.nudges.push(nudge);
        return nudge;
      }
    }
    return undefined;
  }

  /** Every nudge `beforeSettle` returned, in order. */
  readonly nudges: string[] = [];

  get listenerCount(): number {
    return this.#listeners.size;
  }
}

export function ownerIdentity(patch: Partial<SelfIdentity> = {}): SelfIdentity {
  return {
    role: "owner",
    sessionId: OWNER_SESSION_ID,
    cwd: "/work",
    agentDir: "/agent",
    dataRoot: join(patch.agentDir ?? "/agent", "pelegate"),
    scopeId: SCOPE_ID,
    depth: 0,
    ...patch,
  };
}

export function childIdentity(
  patch: Partial<SelfIdentity> = {},
  contract: Partial<ChildContract> = {},
): SelfIdentity {
  const child: ChildContract = {
    mailbox: "/agent/pelegate/mailboxes/child",
    runId: "11111111-1111-4111-8111-111111111111",
    ownerSessionId: OWNER_SESSION_ID,
    label: "worker",
    definition: "scout",
    allowedDefinitions: ["scout"],
    ...contract,
  };
  return {
    role: "child",
    sessionId: "child-session",
    cwd: "/work",
    agentDir: "/agent",
    dataRoot: join(patch.agentDir ?? "/agent", "pelegate"),
    scopeId: SCOPE_ID,
    depth: 1,
    child,
    ...patch,
  };
}

export interface ServiceWorld {
  dir: string;
  hc: FakeHc;
  clock: FakeClock;
  ids: FakeIds;
  logger: CapturingLogger;
  trace: CapturingTrace;
  notifier: RecordingNotifier;
  settings: Settings;
  identity: SelfIdentity;
  store: FileMailboxStore;
  evidence: FileEvidenceStore;
  /** CommonDeps over the fakes above. */
  deps: CommonDeps;
  /** Hook for tests that build a definition catalog (see the header). */
  catalog?: DefinitionCatalog;
  /**
   * The world's discovery, the `journal` an owner-side service takes: a follower the store announces
   * to (unless `notices` replaced it as the sink) and a reconcile scheduler over the store, not
   * started (test/support/journal-drive.ts's `drivenWorld` starts it).
   */
  journal: JournalDrive;
  /** A new scripted child session. */
  childSession(id?: string, file?: string): ScriptedChildSession;
  cleanup(): void;
}

export interface ServiceWorldOptions {
  settings?: Settings;
  identity?: SelfIdentity;
  coreId?: string;
  startTime?: number;
  /** The store's change sink, in place of the world's follower (`journal.follower`). */
  notices?: MailboxChangeSink;
}

/** What an owner-side service's `journal` dep takes, and the parts a test may look at. */
export interface JournalDrive {
  follower: AnnouncingFollower;
  reconcile: ReconcileScheduler;
}

/** Directories of every world built, removed again when the process exits (see `serviceWorld`). */
const liveDirs = new Set<string>();
let exitHooked = false;

function removeLiveDirs(): void {
  for (const dir of liveDirs) rmSync(dir, { recursive: true, force: true });
  liveDirs.clear();
}

/**
 * Builds the world. The caller registers `world.cleanup` (for example `t.after(world.cleanup)`). A
 * world whose cleanup is never called is removed when the process exits, so a test run leaves no
 * `pelegate-service-*` directory in the system temp dir (#225); a killed process cannot run that.
 */
export function serviceWorld(options: ServiceWorldOptions = {}): ServiceWorld {
  const dir = mkdtempSync(join(tmpdir(), "pelegate-service-"));
  liveDirs.add(dir);
  if (!exitHooked) {
    exitHooked = true;
    process.once("exit", removeLiveDirs);
  }
  const clock = new FakeClock(options.startTime ?? 1700000000000);
  const ids = new FakeIds();
  const logger = new CapturingLogger();
  const trace = new CapturingTrace(() => clock.now());
  const settings = options.settings ?? settingsWith();
  const identity = options.identity ?? ownerIdentity({ agentDir: dir });
  const hc = new FakeHc({ now: () => clock.now(), coreId: options.coreId });
  const follower = new AnnouncingFollower();
  const store = new FileMailboxStore({
    mailboxRoot: join(dir, "mailboxes"),
    peersRoot: join(dir, "peers"),
    locksDir: join(dir, "locks"),
    kinds: KINDS,
    settings: () => settings,
    clock,
    logger,
    notices: options.notices ?? follower.sink,
  });
  const evidence = new FileEvidenceStore({
    root: join(dir, "evidence"),
    settings: () => settings,
    clock,
    ids,
  });
  return {
    dir,
    hc,
    clock,
    ids,
    logger,
    trace,
    notifier: new RecordingNotifier(),
    settings,
    identity,
    store,
    evidence,
    deps: { clock, ids, logger, trace, settings, identity, pelegateVersion: TEST_VERSION },
    journal: {
      follower,
      reconcile: createReconcileScheduler({
        clock,
        logger,
        settings,
        store,
        scopeId: identity.scopeId,
        follower,
      }),
    },
    childSession: (id, file) => new ScriptedChildSession(id, file),
    // The directory stays in liveDirs: a write still in flight when the test ends can recreate it
    // after this runs, and the exit sweep removes that too.
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A BackgroundTasks whose running list the test scripts. */
export class ScriptedBackgroundTasks implements BackgroundTasks {
  tasks: BackgroundTask[] = [];
  queries = 0;
  running(): readonly BackgroundTask[] {
    this.queries += 1;
    return this.tasks.map((t) => ({ ...t }));
  }
}
