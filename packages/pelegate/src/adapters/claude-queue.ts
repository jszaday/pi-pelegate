// The two file queues that carry a delegated Claude Code child across its process boundaries
// (docs/cli.md, "Claude Code as a delegated child"). Claude Code runs the pelegate MCP server and
// each hook as separate processes, so what the child runtime hands to the session and what the
// session reports back travel as files under the child's own mailbox directory:
//
// - `claude-injections/`: written by the MCP server (the ChildSession adapter) when the runtime
//   injects a request, steer or reply; read and removed by `pelegate hook rewake`.
// - `claude-settled/`: written by `pelegate hook stop` when a turn ends; read and removed by the
//   adapter, which reports it to the runtime as a settle.
// - `claude-reports/`: the reports of this child's own children (#76), written by the MCP server's
//   owner side through ClaudeOwnerNotifier; read and removed by `hook rewake` and `hook stop`.
//
// A text `hook rewake` prints is *in flight* until `hook prompt` (Claude Code's UserPromptSubmit)
// shows that it entered the conversation: only then is its entry deleted, so a hook that dies, or
// Claude Code never taking the text in, repeats it instead of losing it. A text `hook stop` prints
// as its block decision is in flight too, until the next Stop of the continued turn. An entry is queued
// (`<name>`), claimed by a hook that is printing it, or in flight under a delivery id.
//
// Marker files stand beside the queues: `claude-watch` names the newest rewake watch, the only one
// that reads; `claude-turn-started` and `claude-turn-ended` hold when the
// last turn began and was recorded as ended, `claude-interrupted` holds the end an interrupt
// recorded (nothing has shown that turn to stop), `claude-stop-printed` holds which Stop block
// was last printed, `claude-backlog` exists while a delivery's size left texts behind, and
// `claude-waiting` exists while the child is idle with its result held for its children.
//
// Decisions:
// - Files are `<seq>-<uuid>.json` at mode 0600 in 0700 directories. The uuid is random, so a name is
//   never reused and consumers may use it as identity. The sequence orders entries; it is unique
//   among the entries present and each writer's are increasing (#126). Several processes can write a
//   queue (the MCP server and the hooks of a child; two owner MCP servers across a restart or with two
//   sessions in one terminal), so a writer publishes without a lock: it stages the whole entry in a
//   temp file (fsync); takes the number N, one past the highest in the directory (entries in any
//   state and reservations) and past its own last, by creating `.reserve-<N>` exclusively, which fails while
//   another writer holds N; then lists again, gives N up if an entry numbered N or higher is there,
//   and otherwise renames the staged file to its name. A reader never sees a partly written entry. A
//   crash while holding a reservation leaves it and the temp file: that costs a number, not a stall.
//   Consumers must not keep the number as a watermark: with overlapping writers, N+1 can appear
//   before N.
// - The queues live inside the mailbox, so `stop_agent` removing the mailbox removes them. The
//   mailbox path comes from the environment, so it is checked before use: a direct child of the
//   mailbox root by real path, an existing directory, and not a symlink.
// - A file that does not parse, has the wrong shape, or is not a regular file within the size limit
//   is renamed `<name>.rejected` and reported. In a child's queues a file that only cannot be read
//   (EACCES, EIO) is kept, reported and counted as pending. A top-level owner's queue sets it aside.

import { randomUUID } from "node:crypto";
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Clock, InjectMode } from "../ports/runtime.ts";
import { claudeFile } from "../store/paths.ts";
import {
  fsyncDirectory,
  makeDirectoryDurable,
  readBoundedRegularFile,
  realpathAllowingMissing,
  stageFileDurably,
  writeFileAtomically,
} from "../store/fs-atomic.ts";

/** A request, steer or reply the runtime injected, waiting for `hook rewake` to print it. */
export interface InjectionRecord {
  text: string;
  mode: InjectMode;
  /** `Clock.now()` when it was queued. */
  at: number;
  /** The mailbox record the text comes from; absent when the writer named none. */
  id?: string;
}

/** A turn that ended, recorded by `hook stop` from Claude Code's Stop payload. */
export interface SettledEvent {
  /** `last_assistant_message`; absent when the payload had none. */
  finalText?: string;
  /** The `session_id` of the Stop payload (it changes on `/clear`; the child's own id does not). */
  sessionId: string;
  transcriptPath?: string;
  /** `stop_hook_active`: Claude was already continuing because a Stop hook asked it to. */
  stopHookActive: boolean;
  /** `Clock.now()` when the hook ran. */
  at: number;
  /** The request open when the turn ended, else the last finished one; absent when unknown. */
  requestId?: string;
}

/** One owner notice waiting for a hook to print it. */
export interface OwnerWakeRecord {
  /** The model-visible text of the notice. */
  text: string;
  /** False for a notice that must not wake an idle owner on its own. */
  wake: boolean;
  /** The notice kind (`result`, `ask`, ...), kept for diagnosis. */
  kind: string;
  /** `Clock.now()` when it was queued. */
  at: number;
}

/** The largest file a queue reads or writes; a settled event with a longer text is cut by the hook. */
export const QUEUE_MAX_BYTES = 16 * 1024 * 1024; // pelegate-protocol: queue file cap, above any inline result text
/** Digits of the sequence prefix, so names sort in write order. */
const SEQUENCE_DIGITS = 10; // pelegate-protocol: queue file name format

const NAME = new RegExp(`^[0-9]{${SEQUENCE_DIGITS}}-[0-9a-f-]{36}\\.json$`);
/**
 * How many sequence numbers one append tries before it gives up. Each failed attempt is another
 * writer holding that number or having published under it since this writer's scan, and the writer
 * scans again after each, so reaching the bound takes that many entries from other writers landing
 * inside one append's scan-to-publish windows (a handful of processes write a queue).
 */
const PUBLISH_ATTEMPTS = 64; // pelegate-protocol: loop guard; each failed attempt is another writer's entry
const RESERVATION_MODE = 0o600; // pelegate-protocol: owner-only file mode
/** A writer's hold on a number while it publishes (#126). */
const RESERVED = new RegExp(`^\\.reserve-([0-9]{${SEQUENCE_DIGITS}})$`);
const REJECTED = ".rejected";
const CLAIMED = ".claimed-";
const IN_FLIGHT = ".flight-";
/** `<entry>.claimed-<reader's pid>-<uuid>` or `<entry>.flight-<delivery id>-<since>`. */
const HELD_NAME = /^(.+)\.(?:claimed-([0-9]+)-[0-9a-f-]{36}|flight-([0-9a-z]+)-([0-9]+))$/;
/** Scans of a queue whose files move while they are read, before `holds` assumes the worst. */
const SCAN_ATTEMPTS = 3; // pelegate-protocol: bound on rescans of a moving queue

/** False only when no process has this pid; a reused pid reads as alive, which keeps the claim. */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseInjection(raw: unknown): InjectionRecord | undefined {
  if (!isObject(raw)) return undefined;
  const { text, mode, at, id } = raw;
  if (typeof text !== "string" || (mode !== "prompt" && mode !== "steer")) return undefined;
  if (typeof at !== "number") return undefined;
  return { text, mode, at, ...(typeof id === "string" ? { id } : {}) };
}

export function parseOwnerWake(raw: unknown): OwnerWakeRecord | undefined {
  if (!isObject(raw)) return undefined;
  const { text, wake, kind, at } = raw;
  if (typeof text !== "string" || typeof wake !== "boolean") return undefined;
  if (typeof kind !== "string" || typeof at !== "number") return undefined;
  return { text, wake, kind, at };
}

export function parseSettled(raw: unknown): SettledEvent | undefined {
  if (!isObject(raw)) return undefined;
  const { finalText, sessionId, transcriptPath, stopHookActive, at, requestId } = raw;
  if (typeof sessionId !== "string" || typeof stopHookActive !== "boolean") return undefined;
  if (typeof at !== "number") return undefined;
  if (finalText !== undefined && typeof finalText !== "string") return undefined;
  if (transcriptPath !== undefined && typeof transcriptPath !== "string") return undefined;
  if (requestId !== undefined && typeof requestId !== "string") return undefined;
  return {
    sessionId,
    stopHookActive,
    at,
    ...(finalText !== undefined ? { finalText } : {}),
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
  };
}

export interface QueueEntry<T> {
  name: string;
  value: T;
}

/** An entry taken by `FileQueue.claim`, not yet delivered or restored. */
export interface ClaimedEntry {
  name: string;
  from: string;
  claimed: string;
}

/** A file of the queue that is an entry, in any state. */
interface EntryFile {
  file: string;
  name: string;
  /** The reader of a claimed entry. */
  pid?: number;
  /** The delivery id and start of an entry in flight. */
  id?: string;
  since?: number;
}

export interface FileQueueOptions<T> {
  directory: string;
  /** Returns the value for a parsed JSON document, or undefined when it has the wrong shape. */
  parse(raw: unknown): T | undefined;
  /** Reports an entry that was set aside (cause and action included). */
  warn?(message: string): void;
  /** The anchor `makeDirectoryDurable` syncs up to: the mailbox directory. */
  anchor: string;
  /** Keep an entry that cannot be read and count it as pending; a child's queues set this. */
  keepUnreadable?: boolean;
  /** Called before a writer reserves `sequence`; a test lets another writer in there. */
  reserving?(sequence: number): void;
}

export class FileQueue<T> {
  /** The unreadable files already reported, so that a poll does not repeat the report. */
  readonly #unreadable = new Set<string>();
  readonly #o: FileQueueOptions<T>;
  #last = 0;

  constructor(options: FileQueueOptions<T>) {
    this.#o = options;
  }

  get directory(): string {
    return this.#o.directory;
  }

  /** Writes `value` durably and returns its file name. Throws, with cause and action, on failure. */
  append(value: T): string {
    const content = JSON.stringify(value);
    if (Buffer.byteLength(content, "utf8") > QUEUE_MAX_BYTES)
      throw new Error(
        `A record for ${this.#o.directory} is larger than ${QUEUE_MAX_BYTES} bytes and cannot be queued. Action: send a shorter text, or attach the material as a file.`,
      );
    makeDirectoryDurable(this.#o.directory, this.#o.anchor);
    const staged = stageFileDurably(this.#o.directory, "entry", content);
    let name: string | undefined;
    try {
      name = this.#publish(staged);
      return name;
    } finally {
      this.#removeStaged(staged, name);
    }
  }

  /**
   * Removes the temp file of an append. Once the entry is published a failure here is only
   * reported: failing the append would make the caller queue the same entry again.
   */
  #removeStaged(staged: string, published: string | undefined): void {
    try {
      unlinkSync(staged);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.#o.warn?.(
        `pelegate: could not remove the temp file ${staged}${published === undefined ? "" : ` (its entry ${published} is queued)`}: ${error instanceof Error ? error.message : String(error)}. Action: delete that file by hand; it is never read.`,
      );
    }
  }

  /**
   * Moves the fully written file `source` into the queue under the next free sequence number, makes
   * that durable and returns the name. The number is held by an exclusively created file, and the
   * move is a rename to a name that is never reused, so no file system needs hard links.
   */
  #publish(source: string): string {
    const directory = this.#o.directory;
    let sequence = this.#last;
    for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
      sequence = Math.max(sequence, this.#highest().all) + 1;
      const number = String(sequence).padStart(SEQUENCE_DIGITS, "0");
      const reservation = join(directory, `.reserve-${number}`);
      this.#o.reserving?.(sequence);
      try {
        closeSync(openSync(reservation, "wx", RESERVATION_MODE));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      try {
        // A writer that held this number before us has published under it (or higher) already.
        if (this.#highest().entries >= sequence) continue;
        const name = `${number}-${randomUUID()}.json`;
        renameSync(source, join(directory, name));
        this.#last = sequence;
        fsyncDirectory(directory);
        return name;
      } finally {
        this.#dropReservation(reservation);
      }
    }
    throw new Error(
      `Every sequence number tried for an entry in ${directory} was taken (${PUBLISH_ATTEMPTS} attempts), so it was not queued. Action: check that the directory holds only pelegate queue files, then send it again.`,
    );
  }

  /** A reservation that cannot be removed only skips its number (it counts toward the highest). */
  #dropReservation(path: string): void {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.#o.warn?.(
          `pelegate: could not remove the queue reservation ${path}: ${error instanceof Error ? error.message : String(error)}. Action: none needed; it only skips one sequence number, and it may be deleted by hand.`,
        );
    }
  }

  /** The queued entries in write order; a missing directory is an empty queue. */
  list(): QueueEntry<T>[] {
    const entries: QueueEntry<T>[] = [];
    for (const name of this.#names()) {
      const path = join(this.#o.directory, name);
      let value: T | undefined;
      let cause = "it does not have the expected fields";
      let text: string | undefined;
      try {
        text = readBoundedRegularFile(path, QUEUE_MAX_BYTES).bytes.toString("utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // consumed meanwhile
        if (this.#keeps(path, error)) continue;
        cause = error instanceof Error ? error.message : String(error);
      }
      if (text !== undefined) {
        try {
          value = this.#o.parse(JSON.parse(text));
        } catch (error) {
          cause = error instanceof Error ? error.message : String(error);
        }
      }
      if (value === undefined) {
        this.#reject(name, path, cause);
        continue;
      }
      entries.push({ name, value });
    }
    return entries;
  }

  /** Removes one entry; an entry that is already gone is not an error. */
  remove(name: string): void {
    if (!NAME.test(name)) throw new Error(`"${name}" is not a queue entry name of this build.`);
    this.#unlink(name);
  }

  /**
   * Takes one entry for delivery by renaming it out of the queue: of two readers (the Stop and
   * rewake hooks run in parallel) exactly one wins. Returns undefined when the entry is already
   * gone (another reader has it). The caller then calls `release`.
   */
  claim(name: string): ClaimedEntry | undefined {
    if (!NAME.test(name)) throw new Error(`"${name}" is not a queue entry name of this build.`);
    const from = join(this.#o.directory, name);
    const to = `${from}${CLAIMED}${process.pid}-${randomUUID()}`;
    try {
      renameSync(from, to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return { name, from, claimed: to };
  }

  /** Finishes a claim: `delivered` deletes the entry, `restore` puts it back for the next reader. */
  release(entry: ClaimedEntry, outcome: "delivered" | "restore"): void {
    if (outcome === "restore") renameSync(entry.claimed, entry.from);
    else unlinkSync(entry.claimed);
  }

  /** Moves a claimed entry in flight; `release` of the result puts it back or deletes it. */
  launch(entry: ClaimedEntry, id: string, since: number): ClaimedEntry {
    const to = `${entry.from}${IN_FLIGHT}${id}-${since}`;
    renameSync(entry.claimed, to);
    return { ...entry, claimed: to };
  }

  /** Deletes the entries in flight under a delivery id that `arrived`. */
  acknowledge(arrived: (id: string, since: number) => boolean): void {
    for (const { file, id, since } of this.#entryFiles()) {
      if (id !== undefined && arrived(id, since!)) this.#unlink(file);
    }
  }

  /** The values and delivery ids of the entries in flight under a delivery id that is `wanted`. */
  inFlight(wanted: (id: string) => boolean): { id: string; value: T }[] {
    const values: { id: string; value: T }[] = [];
    for (const { file, id } of this.#entryFiles()) {
      if (id === undefined || !wanted(id)) continue;
      try {
        const text = readBoundedRegularFile(
          join(this.#o.directory, file),
          QUEUE_MAX_BYTES,
        ).bytes.toString("utf8");
        const value = this.#o.parse(JSON.parse(text));
        if (value !== undefined) values.push({ id, value });
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      }
    }
    return values;
  }

  /** Puts back the entries in flight that are `overdue`; their text may arrive yet (repeat). */
  requeue(overdue: (since: number, id: string) => boolean): void {
    for (const { file, name, id, since } of this.#entryFiles()) {
      if (since !== undefined && overdue(since, id!)) this.#putBack(file, name);
    }
  }

  /** Puts back the entries whose reader died holding them; they may have been printed (repeat). */
  recoverClaims(): void {
    for (const { file, name, pid } of this.#entryFiles()) {
      if (pid !== undefined && !processExists(pid)) this.#putBack(file, name);
    }
  }

  /**
   * Whether an entry that `matches` is queued, claimed or in flight. A file that moves during the
   * scan causes a rescan; a queue that keeps moving counts as holding one. So does an entry that is
   * kept because it cannot be read, which `unreadable` is told of.
   */
  has(matches: (value: T) => boolean, unreadable?: () => void): boolean {
    for (let attempt = 0; attempt < SCAN_ATTEMPTS; attempt++) {
      let moved = false;
      let kept = false;
      for (const { file } of this.#entryFiles()) {
        const path = join(this.#o.directory, file);
        try {
          const text = readBoundedRegularFile(path, QUEUE_MAX_BYTES).bytes.toString("utf8");
          const value = this.#o.parse(JSON.parse(text));
          if (value !== undefined && matches(value)) return true;
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException;
          if (code === "ENOENT") moved = true;
          // Bad content is left to `list`, which sets it aside and says so.
          else if (!(error instanceof SyntaxError) && this.#keeps(path, error)) {
            kept = true;
            unreadable?.();
          }
        }
      }
      if (kept) return true;
      if (!moved) return false;
    }
    return true;
  }

  /** Whether a failed read leaves the file where it is, after saying so once. */
  #keeps(path: string, error: unknown): boolean {
    if (!this.#o.keepUnreadable) return false;
    try {
      const info = lstatSync(path);
      // Not a readable queue file at all: that is its shape, not a passing failure.
      if (!info.isFile() || info.size > QUEUE_MAX_BYTES) return false;
    } catch {
      // Not even its metadata can be read: keep it.
    }
    if (!this.#unreadable.has(path)) {
      this.#unreadable.add(path);
      this.#o.warn?.(
        `pelegate: could not read the queue entry ${path}: ${JSON.stringify(error instanceof Error ? error.message : String(error))}. It is kept and counts as pending. Action: make the file readable (check its owner and mode); it is then read as usual.`,
      );
    }
    return true;
  }

  #entryFiles(): EntryFile[] {
    return this.#files().flatMap((file): EntryFile[] => {
      if (NAME.test(file)) return [{ file, name: file }];
      const [, name, pid, id, since] = HELD_NAME.exec(file) ?? [];
      if (name === undefined || !NAME.test(name)) return [];
      return [
        pid !== undefined
          ? { file, name, pid: Number(pid) }
          : { file, name, id: id!, since: Number(since) },
      ];
    });
  }

  #putBack(file: string, name: string): void {
    try {
      renameSync(join(this.#o.directory, file), join(this.#o.directory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; // another hook did
    }
  }

  #unlink(file: string): void {
    try {
      unlinkSync(join(this.#o.directory, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /** Removes every entry; used when a new runtime takes the queue over. */
  clear(): void {
    for (const name of this.#names()) this.remove(name);
  }

  #names(): string[] {
    return this.#files()
      .filter((name) => NAME.test(name))
      .sort();
  }

  #files(): string[] {
    try {
      return readdirSync(this.#o.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  /**
   * The highest number in the directory: `entries` counts entries in every state, since a claimed
   * one and one in flight may come back, and `all` reservations as well.
   */
  #highest(): { entries: number; all: number } {
    const entries = this.#entryFiles().reduce(
      (most, { name }) => Math.max(most, Number(name.slice(0, SEQUENCE_DIGITS))),
      0,
    );
    const all = this.#files().reduce(
      (most, file) => Math.max(most, Number(RESERVED.exec(file)?.[1] ?? 0)),
      entries,
    );
    return { entries, all };
  }

  #reject(name: string, path: string, cause: string): void {
    this.#o.warn?.(
      `pelegate: the queue entry ${path} was set aside as ${name}${REJECTED}: ${JSON.stringify(cause)}. Action: none needed unless a message or a finished turn went missing; then ask the owner to steer or re-ask.`,
    );
    try {
      renameSync(path, `${path}${REJECTED}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.#o.warn?.(
          `pelegate: could not set aside ${path}: ${JSON.stringify(error instanceof Error ? error.message : String(error))}. Action: delete that file by hand; until then it is skipped on every read.`,
        );
    }
  }
}

/** What shows that entries or marks came, went or were replaced in a directory. */
function directoryStamp(directory: string): string | undefined {
  try {
    const info = statSync(directory, { throwIfNoEntry: false });
    return info === undefined ? "none" : `${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
  } catch {
    return undefined; // unknown: the read that follows reports what is wrong
  }
}

/**
 * The coarsest step a file system in use keeps its times in (FAT 2 s, HFS+ and NFSv3 1 s): within
 * it a second change can leave a directory's times as the first set them.
 */
const DIRECTORY_TIME_TICK_MS = 2000; // pelegate-protocol: a property of file systems, not a tunable

/**
 * Tells a waiting watch whether to read its queues and marks, so that an idle poll costs one `stat`
 * for each directory. True after a directory changed and for `DIRECTORY_TIME_TICK_MS` after that
 * (by this process's clock, so that a file server's skew does not count), and `backstopMs` after
 * the last read, for what no directory time shows: a text that became overdue, the claim of a dead
 * reader, a file rewritten in place, a change a network mount shows late. Without `backstopMs`
 * every poll reads.
 */
export function watchGate(
  directories: readonly string[],
  clock: Pick<Clock, "now">,
  backstopMs: number | undefined,
): () => boolean {
  if (backstopMs === undefined) return () => true;
  let seen: string | undefined;
  let changedAt = Number.NEGATIVE_INFINITY;
  let readAt = Number.NEGATIVE_INFINITY;
  return () => {
    // Taken before the read it allows, so that a change during that read is seen by the next poll.
    const stamps = directories.map(directoryStamp);
    const stamp = stamps.includes(undefined) ? undefined : stamps.join(" ");
    const now = clock.now();
    // A clock set back counts as a change: the times kept here would else lie ahead of it.
    if (stamp === undefined || stamp !== seen || now < readAt) changedAt = now;
    seen = stamp;
    if (now - changedAt > DIRECTORY_TIME_TICK_MS && now - readAt < backstopMs) return false;
    readAt = now;
    return true;
  };
}

export interface ClaudeQueues {
  injections: FileQueue<InjectionRecord>;
  settled: FileQueue<SettledEvent>;
  reports: FileQueue<OwnerWakeRecord>;
  marks: ChildMarks;
}

/** The marker files of a child's mailbox (see the top of this file). */
export interface ChildMarks {
  noteTurnStarted(at: number): void;
  turnStartedAt(): number | undefined;
  noteTurnEnded(at: number): void;
  turnEndedAt(): number | undefined;
  /** The last recorded start is later than the last recorded end. */
  turnRunning(): boolean;
  /** `at` of an end that an interrupt records; said before that end is. */
  noteInterrupted(at: number): void;
  /** The last recorded end is an interrupt's: Claude Code may still be running that turn (#484). */
  endUnseen(): boolean;
  /** `at` of the last Stop block whose print returned. */
  noteBlockPrinted(at: number): void;
  blockPrintedAt(): number | undefined;
  /** A delivery left entries behind for its size (cli/child-hook.ts). */
  backlog(): boolean;
  setBacklog(left: boolean): void;
  waiting(): boolean;
  setWaiting(waiting: boolean): void;
  /** Takes the watch over: an older one finds another id and stops. */
  armWatch(id: string): void;
  watch(): string | undefined;
  /**
   * The request the mailbox state names as open, else as last finished; undefined when it names
   * none or there is no state. Throws when the state cannot be read.
   */
  currentRequest(): string | undefined;
}

function childMarks(mailbox: string): ChildMarks {
  const started = join(mailbox, claudeFile("turn-started"));
  const ended = join(mailbox, claudeFile("turn-ended"));
  const waiting = join(mailbox, claudeFile("waiting"));
  const watch = join(mailbox, claudeFile("watch"));
  const printed = join(mailbox, claudeFile("stop-printed"));
  const interrupted = join(mailbox, claudeFile("interrupted"));
  const backlog = join(mailbox, claudeFile("backlog"));
  const read = (path: string): string | undefined => {
    try {
      return readBoundedRegularFile(path, QUEUE_MAX_BYTES).bytes.toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const time = (path: string): number | undefined => {
    const at = Number(read(path) ?? Number.NaN);
    return Number.isFinite(at) ? at : undefined;
  };
  return {
    noteTurnStarted: (at) => writeFileAtomically(started, String(at)),
    turnStartedAt: () => time(started),
    noteTurnEnded: (at) => writeFileAtomically(ended, String(at)),
    turnEndedAt: () => time(ended),
    turnRunning() {
      const start = time(started);
      return start !== undefined && start > (time(ended) ?? Number.NEGATIVE_INFINITY);
    },
    noteInterrupted: (at) => writeFileAtomically(interrupted, String(at)),
    endUnseen() {
      const at = time(interrupted);
      return at !== undefined && at === time(ended);
    },
    noteBlockPrinted: (at) => writeFileAtomically(printed, String(at)),
    blockPrintedAt: () => time(printed),
    backlog: () => read(backlog) !== undefined,
    setBacklog(left) {
      if (left) writeFileAtomically(backlog, "");
      else rmSync(backlog, { force: true });
    },
    waiting: () => read(waiting) !== undefined,
    setWaiting(on) {
      if (on) writeFileAtomically(waiting, "");
      else rmSync(waiting, { force: true });
    },
    armWatch: (id) => writeFileAtomically(watch, id),
    watch: () => read(watch),
    currentRequest() {
      const text = read(join(mailbox, "state.json"));
      if (text === undefined) return undefined;
      const state = JSON.parse(text) as { activeRequestId?: unknown; completedRequestId?: unknown };
      const id = state.activeRequestId ?? state.completedRequestId;
      return typeof id === "string" ? id : undefined;
    },
  };
}

/**
 * Opens the queues of the mailbox in `mailbox` (PELEGATE_MAILBOX), after checking that it is a real
 * directory directly under `mailboxRoot`. The queue directories are created on first write.
 */
export function openClaudeQueues(
  mailboxRoot: string,
  mailbox: string,
  warn?: (message: string) => void,
): ClaudeQueues {
  const path = resolve(mailbox);
  const root = realpathAllowingMissing(mailboxRoot);
  if (realpathAllowingMissing(dirname(path)) !== root)
    throw new Error(
      `The mailbox ${path} is not a directory directly under ${root}, so the delegated child's queues are not opened there. Action: do not run pelegate children by hand or with an edited PELEGATE_MAILBOX; start them with delegate_agent or resume_agent.`,
    );
  let isDirectory = false;
  try {
    const info = lstatSync(path);
    isDirectory = info.isDirectory() && !info.isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!isDirectory)
    throw new Error(
      `The mailbox ${path} does not exist or is not a plain directory; the owner may have stopped this agent. Action: ask the owner to start the agent again with delegate_agent or resume_agent.`,
    );
  const real = join(realpathAllowingMissing(dirname(path)), basename(path));
  return {
    injections: new FileQueue({
      directory: join(real, claudeFile("injections")),
      parse: parseInjection,
      anchor: real,
      keepUnreadable: true,
      ...(warn ? { warn } : {}),
    }),
    settled: new FileQueue({
      directory: join(real, claudeFile("settled")),
      parse: parseSettled,
      anchor: real,
      keepUnreadable: true,
      ...(warn ? { warn } : {}),
    }),
    reports: new FileQueue({
      directory: join(real, claudeFile("reports")),
      parse: parseOwnerWake,
      anchor: real,
      keepUnreadable: true,
      ...(warn ? { warn } : {}),
    }),
    marks: childMarks(real),
  };
}
