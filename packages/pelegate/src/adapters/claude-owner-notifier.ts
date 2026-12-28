// The Notifier a Claude Code owner's MCP server hands to the owner services in place of pi's. An
// MCP server cannot start a turn, so each OwnerNotice becomes a file in the owner's wake queue and
// `pelegate hook rewake` (an asyncRewake hook, docs/cli.md, "Claude Code as an owner") prints the
// queued text to stderr and exits 2, which is what wakes Claude Code.
//
// A delegated child that has children of its own uses the same notifier over a second queue in its
// mailbox (`openChildWake`, #76).
//
// Decisions:
// - The queue is `<dataRoot>/owner-wake/<sha256 of the queue key>/`, written with the same atomic
//   queue primitive as a child's injections. The key (`ownerWakeKey`) is the hc terminal id when
//   the owner runs inside one, else the session id: Claude Code's `/clear` gives the hook a new
//   session id while the MCP server keeps the one it was spawned with, and only the terminal is
//   common to both. The key is hashed because it comes from the environment and must not be able to
//   name a path; the directory is checked to sit directly under the real `owner-wake` root.
// - `onDelivered` is called only after the file is durable (written, fsynced, renamed, directory
//   synced), so the owner watcher marks a mailbox record processed only once the text cannot be
//   lost. A failed write calls `onFailed` (the watcher keeps the record and retries); with no
//   `onFailed` to call it throws, as the Notifier contract says a rejected call does.
// - A notice with `wake: false` is queued like any other and carries `wake: false`; the reader
//   delivers it with the next waking notice but does not wake Claude for it alone (a Claude turn
//   costs more than a pi follow-up, and pi shows such a notice only when the owner next runs too).
//   A delegated child differs while a delivery's size bound has left a backlog (`claude-backlog`,
//   cli/child-hook.ts): such a report is then delivered, and holds the result, without a waking one.
//   A text is "due" when it wakes or a backlog is left; every injection wakes.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { UUID_PATTERN } from "../kinds/patterns.ts";
import type { Clock, Logger, Notifier, OwnerNotice } from "../ports/runtime.ts";
import {
  readBoundedRegularFile,
  realpathAllowingMissing,
  writeFileAtomically,
} from "../store/fs-atomic.ts";
import {
  FileQueue,
  parseInjection,
  parseOwnerWake,
  QUEUE_MAX_BYTES,
  type ClaudeQueues,
  type InjectionRecord,
  type OwnerWakeRecord,
  type ClaimedEntry,
  watchGate,
} from "./claude-queue.ts";

export { parseOwnerWake, type OwnerWakeRecord };

// TODO(#78): the queue directory of a key that never returns (a session outside hc, or a
// terminal that is gone; any undelivered entries in it) stays under `owner-wake/`. Current behavior: nothing collects it.
const WAKE_ROOT = "owner-wake";

/**
 * The key naming an owner's wake queue, shared by the MCP server (writer) and `hook rewake`
 * (reader). Inside an hc terminal it is the terminal, which survives `/clear`; outside one it is
 * the session id, so a `/clear` there still strands notices (documented in docs/cli.md).
 */
export function ownerWakeKey(who: {
  sessionId: string;
  terminalId?: string;
  /** The hc endpoint (socket path): terminal ids repeat across cores sharing a data root. */
  hcEndpoint?: string;
}): string {
  return who.terminalId !== undefined
    ? `terminal:${who.hcEndpoint ?? ""}:${who.terminalId}`
    : `session:${who.sessionId}`;
}

/** The wake queue named by `key` (see `ownerWakeKey`) under `dataRoot`; created on first write. */
export function openOwnerWakeQueue(
  dataRoot: string,
  key: string,
  warn?: (message: string) => void,
): FileQueue<OwnerWakeRecord> {
  const root = join(dataRoot, WAKE_ROOT);
  const directory = join(root, createHash("sha256").update(key).digest("hex"));
  const expected = join(realpathAllowingMissing(dataRoot), WAKE_ROOT);
  if (realpathAllowingMissing(root) !== expected)
    throw new Error(
      `The owner wake root ${root} resolves outside the data root (${expected}), so no owner wake queue is opened there. Action: remove the link or directory at ${root}, then restart the pelegate MCP server.`,
    );
  return new FileQueue({
    directory,
    parse: parseOwnerWake,
    anchor: dataRoot,
    ...(warn ? { warn } : {}),
  });
}

export interface ClaudeOwnerNotifierOptions {
  queue: Pick<FileQueue<OwnerWakeRecord>, "append">;
  now(): number;
  /** The queue's directory as a failure message names it. */
  where?: string;
  /** Where `alert` goes (stderr in the CLI). */
  alert(text: string, level: "info" | "warning" | "error"): void;
}

// What an owner's hooks share about one session, under `<dataRoot>/owner-sessions/<tag>/` (#452):
//
// - `peer/`: a queue of the peer messages this session's `hook rewake` took over from the inbox. They
//   are printed, confirmed and put back exactly like the owner's notices.
// - `turn-started`, `turn-ended`: when `hook prompt` and `hook stop` last ran. Both together show
//   that the session's settings register the two hooks, so a printed text can be kept until a
//   prompt confirms it. Without them it is deleted once it is written, as before those hooks.
// - `turn-hooks`, `requeued`: the running watch's registration says it has both hooks, so texts are
//   kept from the first turn on; a text that was queued again cancels that until both marks exist.
// - `wake-dir`: which wake queue this session reads, for `hook prompt`, which resolves no hc. Only a
//   watch inside hc writes it, and without it the two hooks write nothing.
// - `done-<record id>`: a peer message that needs only its processed mark, and the delivery id that
//   took it, so that what a killed hook left in flight under it is dropped.
//
// Beside the session directories, `session-start-<wake queue>` holds when a session last started on
// that queue: a turn of an earlier session that started before it has ended, whatever its marks say.
//
// The marks are written without fsync, because every turn writes them; a lost one only means that
// the next text is deleted once written.

// TODO(#78): nothing here is collected. Current behavior: every session keeps its directory (marks,
// `wake-dir`, `done-` records, and the `peer/` entries that a `/clear` left behind) and every wake
// queue its `session-start-` file, until removed by hand; so does the
// `claude-backlog` record in a queue directory, and the `granted/` markers of cut texts, which are
// pruned only when a later long text is stored in the same queue. No hook lists the sessions.
const SESSIONS_ROOT = "owner-sessions";
const SESSION_START = "session-start-";
/** Hex digits of a session's tag, which names its directory and starts its delivery ids. */
const TAG_DIGITS = 16; // pelegate-protocol: owner session directory and delivery id format
const ID_RANDOM_DIGITS = 12; // pelegate-protocol: enough to be unique among the entries in flight
/** How long a printed text may stay unconfirmed, with no turn running, before it is queued again. */
export const OWNER_REQUEUE_AFTER_MS = 30_000; // pelegate-protocol: bound on Claude Code taking a printed text in
const RECORD_ID = /^[0-9A-Za-z-]+$/;
const QUEUE_DIRECTORY = /^[0-9a-f]{64}$/;
const DONE = "done-";
const TURN_HOOKS = "turn-hooks";
const REQUEUED = "requeued";
const HIGH_SURROGATE_FIRST = 0xd800; // pelegate-protocol: UTF-16 high surrogate range
const HIGH_SURROGATE_LAST = 0xdbff; // pelegate-protocol: UTF-16 high surrogate range

// The whole of a text that one delivery has to cut (#487) is an evidence snapshot, which the owner
// reads in pages with `read_evidence`. No mailbox record names it, so a marker in the wake queue's
// directory, named by the evidence id and holding the text's hash, is what lets that queue's MCP
// server read it. The queue is what the hook and the server share: the session id changes with
// `/clear`. Retention removes the snapshot as any that no record names.
//
// The snapshot is bounded by what bounds a queued text (`QUEUE_MAX_BYTES`), not by
// `evidence.snapshotMaxBytes`, so that nothing a queue held is lost to the cut. A marker also holds
// when its snapshot was stored: one is reused only while young, so an id just printed is not about
// to be collected, and it outlives its snapshot for a while, so `read_evidence` can say that cleanup
// removed it.
const GRANTS = "granted";
const REUSE_SHARE = 0.5; // pelegate-protocol: a reused id keeps at least the other half of the retention time
const MARKER_LIFETIMES = 2; // pelegate-protocol: a marker is pruned after this many retention times
const NUL_SHOWN = "␀";
const EVIDENCE_ID = new RegExp(UUID_PATTERN);

/** What keeping a cut text needs of the evidence store. */
export interface WholeTextStore {
  storeText(name: string, content: string, maxBytes: number): { id: string };
  has(id: string): boolean;
}

export interface WholeTextAge {
  now(): number;
  /** `mailbox.retentionMs`: how long a snapshot that no record names is kept. */
  retentionMs: number;
}

/** Whether the owner reading `wakeDirectory` was told to read evidence `id` for a text it got cut. */
export function holdsWholeText(wakeDirectory: string, id: string): boolean {
  return EVIDENCE_ID.test(id) && existsSync(join(wakeDirectory, GRANTS, id));
}

/** Stores `text` once for the owner reading `wakeDirectory`, and says how to read it, or why not. */
export function keepWholeText(
  store: WholeTextStore,
  wakeDirectory: string,
  age: WholeTextAge,
): (text: string) => string {
  return (text) => {
    try {
      const id = grantedSnapshot(store, join(wakeDirectory, GRANTS), text, age);
      // Evidence is text, so it holds no NUL byte.
      const nuls = text.split("\0").length - 1;
      const shown =
        nuls > 0 ? ` Its NUL characters (${nuls}) are shown there as ${NUL_SHOWN}.` : "";
      return `The whole text is stored as evidence ${id}: read it in pages with the pelegate tool read_evidence, ref "${id}".${shown} In a session without the pelegate tools, ask the sender to send it again in shorter parts.`;
    } catch (error) {
      const cause = (error instanceof Error ? error.message : String(error)).replaceAll("\n", " ");
      return `The rest could not be stored to be read later: ${cause.replace(/\.?$/, ".")} Action: inspect the agent or ask the sender to send it again in shorter parts; if this repeats, check that pelegate's data directory is writable and has space.`;
    }
  };
}

/** The id of the snapshot of `text` that `directory` marks, storing and marking one if none is young. */
function grantedSnapshot(
  store: WholeTextStore,
  directory: string,
  text: string,
  { now, retentionMs }: WholeTextAge,
): string {
  const digest = createHash("sha256").update(text).digest("hex");
  const spent: string[] = [];
  for (const id of filesIn(directory).filter((name) => EVIDENCE_ID.test(name))) {
    const [marked, storedAt] = (readText(join(directory, id)) ?? "").split(" ");
    const old = now() - Number(storedAt);
    if (!store.has(id)) {
      // Also a marker whose time cannot be read.
      if (!(old < retentionMs * MARKER_LIFETIMES)) spent.push(id);
    } else if (marked === digest && old < retentionMs * REUSE_SHARE) return id;
  }
  const { id } = store.storeText("notice.txt", text.replaceAll("\0", NUL_SHOWN), QUEUE_MAX_BYTES);
  mkdirSync(directory, { recursive: true, mode: 0o700 }); // pelegate-protocol: owner-only directory mode
  writeFileAtomically(join(directory, id), `${digest} ${now()}`);
  for (const gone of spent) rmSync(join(directory, gone), { force: true });
  return id;
}

/** The start of a text that is over `max`, and where the rest is; `max` characters at most. */
export function shortened(text: string, max: number, whole: string): string {
  const note = `\n\n[pelegate: this text is ${text.length} characters, over the ${max} that one delivery carries, so it was cut here. ${whole}]`;
  const close = "\n</pelegate>";
  let end = Math.max(0, max - note.length - close.length);
  const last = text.charCodeAt(end - 1);
  if (last >= HIGH_SURROGATE_FIRST && last <= HIGH_SURROGATE_LAST) end -= 1;
  const start = text.slice(0, end);
  // Relayed bodies have their tags escaped, so these are the envelope's own.
  const open = start.split("<pelegate ").length > start.split("</pelegate>").length;
  return `${start}${open ? close : ""}${note}`;
}

function readText(path: string): string | undefined {
  try {
    return readBoundedRegularFile(path, QUEUE_MAX_BYTES).bytes.toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function filesIn(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** A queue of one session or terminal, as recovery and confirmation use it. */
type OwnerQueue = Pick<
  FileQueue<OwnerWakeRecord>,
  "acknowledge" | "requeue" | "recoverClaims" | "has" | "directory"
>;

export class OwnerSession {
  readonly tag: string;
  readonly directory: string;
  readonly peer: FileQueue<InjectionRecord>;
  readonly #root: string;

  constructor(dataRoot: string, sessionId: string, warn?: (message: string) => void) {
    this.tag = createHash("sha256").update(sessionId).digest("hex").slice(0, TAG_DIGITS);
    this.#root = join(dataRoot, SESSIONS_ROOT);
    this.directory = join(this.#root, this.tag);
    const expected = join(realpathAllowingMissing(dataRoot), SESSIONS_ROOT);
    if (realpathAllowingMissing(this.#root) !== expected)
      throw new Error(
        `The owner session root ${this.#root} resolves outside the data root (${expected}), so it is not used. Action: remove the link or directory at ${this.#root}; the next hook creates it again.`,
      );
    this.peer = new FileQueue({
      directory: join(this.directory, "peer"),
      parse: parseInjection,
      anchor: dataRoot,
      ...(warn ? { warn } : {}),
    });
  }

  newDeliveryId(): string {
    return this.tag + randomUUID().replaceAll("-", "").slice(0, ID_RANDOM_DIGITS);
  }

  /**
   * Called by `hook rewake` inside hc before it waits. A SessionStart (`source`, except `compact`)
   * is a new Claude process or conversation: what earlier hooks proved about this session no longer
   * holds, and the turns of the others on this wake queue no longer count as running.
   * `registered`: the registration that started this watch also has the two turn hooks.
   */
  begin(wakeDirectory: string, source: string | undefined, now: number, registered = false): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 }); // pelegate-protocol: owner-only directory mode
    const name = basename(wakeDirectory);
    this.#write(join(this.directory, "wake-dir"), name);
    if (registered) this.#write(join(this.directory, TURN_HOOKS), "1");
    else rmSync(join(this.directory, TURN_HOOKS), { force: true });
    if (source === undefined || source === "compact") return;
    this.#forgetHooks(this.tag);
    rmSync(join(this.directory, REQUEUED), { force: true });
    this.#write(join(this.#root, SESSION_START + name), String(now));
  }

  /** The name of the wake queue directory this session's `hook rewake` last read. */
  wakeQueueName(): string | undefined {
    return this.#wakeName(this.tag);
  }

  /** `hook prompt` and `hook stop`: nothing is written for a session no watch served inside hc. */
  noteTurn(edge: "started" | "ended", at: number): void {
    if (this.wakeQueueName() === undefined) return;
    this.#write(join(this.directory, `turn-${edge}`), String(at));
  }

  /** `watchGate` over what a watch of this session reads: its records and the two queues. */
  watchGate(wake: OwnerQueue, clock: Pick<Clock, "now">, backstopMs: number | undefined) {
    return watchGate([this.directory, this.peer.directory, wake.directory], clock, backstopMs);
  }

  /** Whether both confirming hooks have run since this session started, or are registered. */
  confirms(): boolean {
    return (
      (this.#time(this.tag, "started") !== undefined &&
        this.#time(this.tag, "ended") !== undefined) ||
      this.#registered(this.tag)
    );
  }

  /**
   * Puts back what dead hooks had claimed, and the texts no prompt confirmed within
   * `OWNER_REQUEUE_AFTER_MS` of their print and of the printing session's last turn end. A text put
   * back withdraws that session's marks and registration, so it is deleted once written and repeats
   * only once, whichever of the two hooks is missing.
   */
  recover(now: number, wake: OwnerQueue | undefined): void {
    for (const record of this.delivered()) this.#dropConfirmed(record, wake);
    const overdue = (since: number, id: string): boolean => {
      const tag = id.slice(0, TAG_DIGITS);
      const started = this.#time(tag, "started");
      const ended = this.#time(tag, "ended");
      // Before the first turn end, only the registration says that one will be recorded.
      const running =
        started !== undefined && (ended === undefined ? this.#registered(tag) : started > ended);
      // Another session's turn is over if a session has started on its wake queue since.
      if (running && (tag === this.tag || started > this.#sessionStart(tag))) return false;
      if (now - Math.max(since, ended ?? 0) < OWNER_REQUEUE_AFTER_MS) return false;
      this.#forgetHooks(tag);
      if (existsSync(join(this.#root, tag, TURN_HOOKS)))
        this.#write(join(this.#root, tag, REQUEUED), "1");
      return true;
    };
    for (const queue of [this.peer, wake]) {
      queue?.recoverClaims();
      queue?.requeue(overdue);
    }
  }

  /**
   * `queue` as one delivery of at most `max` characters reads it (#480): a longer text is cut to
   * its start and says what `keep` answers, which is how to read the whole text or why it could
   * not be kept (`keepWholeText`). Never a reason to hold back the delivery: what waits behind it
   * would wait with it.
   */
  bounded<T extends { text: string }>(
    queue: FileQueue<T>,
    max: number,
    keep: (text: string) => string,
  ) {
    // By entry name, so that a waiting entry is hashed and stored once, not at every poll.
    const cuts = new Map<string, string>();
    return {
      list: () =>
        queue.list().map(({ name, value }) => {
          if (value.text.length <= max) return { name, value };
          let text = cuts.get(name);
          if (text === undefined) {
            cuts.set(name, (text = shortened(value.text, max, keep(value.text))));
          }
          return { name, value: { ...value, text } };
        }),
      claim: (name: string) => queue.claim(name),
      release: (entry: ClaimedEntry, outcome: "delivered" | "restore") =>
        queue.release(entry, outcome),
      launch: (entry: ClaimedEntry, id: string, since: number) => queue.launch(entry, id, since),
    };
  }

  /**
   * Whether a delivery left texts behind for its size; they then go out without a waking one. The
   * record stands in the wake queue's directory, so that a watch outside hc keeps nothing here.
   */
  backlog(wake: OwnerQueue) {
    const marker = join(wake.directory, "claude-backlog");
    return {
      left: () => {
        if (readText(marker) === undefined) return false;
        if (this.peer.has(() => true) || wake.has(() => true)) return true;
        rmSync(marker, { force: true });
        return false;
      },
      note: () => {
        mkdirSync(wake.directory, { recursive: true, mode: 0o700 }); // pelegate-protocol: owner-only directory mode
        this.#write(marker, "1");
      },
    };
  }

  /** Deletes what is in flight under the delivery ids that are `arrived`. */
  confirm(arrived: (id: string) => boolean, wake: OwnerQueue | undefined): void {
    // The records of what is left to mark first: after a kill between the two, `recover` or
    // `marked` drops what they name.
    for (const { id, value } of this.peer.inFlight(arrived))
      if (value.id !== undefined && RECORD_ID.test(value.id))
        this.#write(join(this.directory, DONE + value.id), id);
    this.peer.acknowledge(arrived);
    wake?.acknowledge(arrived);
  }

  /** The peer messages that were delivered and still need their processed mark. */
  delivered(): string[] {
    return filesIn(this.directory)
      .filter((name) => name.startsWith(DONE))
      .map((name) => name.slice(DONE.length));
  }

  /** Whether the peer message `id` is already on its way or through. */
  holds(id: string): boolean {
    return this.delivered().includes(id) || this.peer.has((value) => value.id === id);
  }

  /** The processed mark of `id` is saved, so its record goes. */
  marked(id: string, wake: OwnerQueue | undefined): void {
    this.#dropConfirmed(id, wake);
    rmSync(join(this.directory, DONE + id), { force: true });
  }

  #dropConfirmed(record: string, wake: OwnerQueue | undefined): void {
    const delivery = readText(join(this.directory, DONE + record));
    if (delivery === undefined || delivery === "") return;
    const confirmed = (id: string) => id === delivery;
    this.peer.acknowledge(confirmed);
    wake?.acknowledge(confirmed);
  }

  #wakeName(tag: string): string | undefined {
    const name = readText(join(this.#root, tag, "wake-dir"));
    return name !== undefined && QUEUE_DIRECTORY.test(name) ? name : undefined;
  }

  /** When a session last started on the wake queue of `tag`'s session. */
  #sessionStart(tag: string): number {
    const name = this.#wakeName(tag);
    const at = name === undefined ? undefined : readText(join(this.#root, SESSION_START + name));
    return Number(at ?? Number.NEGATIVE_INFINITY);
  }

  #write(path: string, content: string): void {
    writeFileSync(path, content, { mode: 0o600 }); // pelegate-protocol: owner-only file mode
  }

  #time(tag: string, edge: "started" | "ended"): number | undefined {
    const at = Number(readText(join(this.#root, tag, `turn-${edge}`)) || Number.NaN);
    return Number.isFinite(at) ? at : undefined;
  }

  #registered(tag: string): boolean {
    const directory = join(this.#root, tag);
    return existsSync(join(directory, TURN_HOOKS)) && !existsSync(join(directory, REQUEUED));
  }

  #forgetHooks(tag: string): void {
    for (const edge of ["started", "ended"])
      rmSync(join(this.#root, tag, `turn-${edge}`), { force: true });
  }
}

/**
 * An owner's `hook prompt`: records that a turn started, then deletes the texts in flight whose
 * delivery id the prompt holds. It does nothing for a session no watch ever served.
 */
export function ownerPrompt(o: {
  dataRoot: string;
  sessionId: string;
  prompt: string;
  now: number;
  warn(message: string): void;
}): void {
  const session = new OwnerSession(o.dataRoot, o.sessionId, o.warn);
  try {
    session.noteTurn("started", o.now);
  } finally {
    // The text is in the conversation whether or not the turn could be marked.
    const name = session.wakeQueueName();
    const wake =
      name === undefined
        ? undefined
        : new FileQueue({
            directory: join(o.dataRoot, WAKE_ROOT, name),
            parse: parseOwnerWake,
            anchor: o.dataRoot,
            warn: o.warn,
          });
    session.confirm((id) => o.prompt.includes(id), wake);
  }
}

/** An owner's `hook stop`: records that the turn ended. */
export function ownerStop(o: { dataRoot: string; sessionId: string; now: number }): void {
  new OwnerSession(o.dataRoot, o.sessionId).noteTurn("ended", o.now);
}

export class ClaudeOwnerNotifier implements Notifier {
  readonly #o: ClaudeOwnerNotifierOptions;

  constructor(options: ClaudeOwnerNotifierOptions) {
    this.#o = options;
  }

  deliver(
    notice: OwnerNotice,
    onDelivered?: () => void,
    onFailed?: (error: unknown) => void,
  ): void {
    try {
      this.#o.queue.append({
        text: notice.content,
        wake: notice.wake !== false,
        kind: notice.kind,
        at: this.#o.now(),
      });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      const failure = new Error(
        `pelegate could not queue an owner notice for the wake hook: ${cause} Action: check that ${this.#o.where ?? "the data root's owner-wake directory"} is writable and has space; the notice stays in its mailbox and is retried.`,
        { cause: error },
      );
      if (onFailed === undefined) throw failure;
      onFailed(failure);
      return;
    }
    onDelivered?.();
  }

  alert(text: string, level: "info" | "warning" | "error"): void {
    this.#o.alert(text, level);
  }
}

/** The wake side of a delegated child that has children of its own. */
export interface ChildWake {
  /** Receives the notices of this child's own children; OwnerSide wraps it in its CoalescingNotifier. */
  notifier: Notifier;
  /** Called once when a new MCP server process takes the queues over: nothing is cleared. */
  takeOver(): void;
  /** True while a turn that ended at settledAt must not become this child's result: a due text is queued, claimed or in flight, or a later turn has started. */
  mustHold(settledAt: number | undefined): boolean;
  /** When the oldest due text still pending was queued; undefined when none is. */
  pendingSince(): number | undefined;
  /** How many texts are pending, counted as for `pendingSince`. */
  pendingCount(): number;
  /** Tells the hooks, through a file, whether this child is idle with its result held for its children. */
  noteWaiting(waiting: boolean): void;
  /** True from a recorded turn start until the turn is recorded as ended. */
  turnRunning(): boolean;
  dispose(): void;
}

export interface ChildWakeInput {
  queues: ClaudeQueues;
  dataRoot: string;
  mailbox: string;
  clock: Clock;
  logger: Logger;
  alert(text: string, level: "info" | "warning" | "error"): void;
}

export type OpenChildWake = (input: ChildWakeInput) => ChildWake;

export const openChildWake: OpenChildWake = ({ queues, clock, logger, alert }) => {
  /** A report the child is still owed: one that wakes, or any one a full delivery left behind. */
  const owed = (report: { wake: boolean }) => report.wake || queues.marks.backlog();
  const pending = () => {
    let oldest: number | undefined;
    // A queue that moves is scanned again, so an entry may be seen twice: keyed, not counted.
    const texts = new Set<string>();
    // Never a match, so that the scan visits every entry.
    const note = (at: number, key: string) => {
      oldest = Math.min(oldest ?? at, at);
      texts.add(key);
      return false;
    };
    // An entry that cannot be read is as old as anything: its queue time is unknown.
    let unread = 0;
    const unreadable = () => void note(0, `unreadable ${unread++}`);
    queues.reports.has(
      (report) => owed(report) && note(report.at, `${report.at} ${report.text}`),
      unreadable,
    );
    queues.injections.has(
      (injection) => note(injection.at, `${injection.at} ${injection.text}`),
      unreadable,
    );
    return { oldest, count: texts.size };
  };
  return {
    notifier: new ClaudeOwnerNotifier({
      queue: queues.reports,
      now: () => clock.now(),
      where: `this agent's mailbox directory ${queues.reports.directory}`,
      alert,
    }),
    takeOver() {
      queues.injections.recoverClaims();
      queues.reports.recoverClaims();
    },
    mustHold(settledAt) {
      // The queues first: `hook prompt` records the turn start before it deletes an entry.
      if (queues.reports.has(owed) || queues.injections.has(() => true)) return true;
      const startedAt = queues.marks.turnStartedAt();
      return settledAt !== undefined && startedAt !== undefined && startedAt > settledAt;
    },
    pendingSince: () => pending().oldest,
    pendingCount: () => pending().count,
    turnRunning: () => queues.marks.turnRunning(),
    noteWaiting(waiting) {
      try {
        queues.marks.setWaiting(waiting);
      } catch (error) {
        logger.warn(
          `pelegate could not record whether this agent is waiting for its agents: ${error instanceof Error ? error.message : String(error)} Action: check that the mailbox directory is writable; if the agent stays idle after its agents finish, ask the owner to steer it.`,
        );
      }
    },
    dispose() {}, // nothing is held open, and the files outlive this process for the hooks
  };
};
