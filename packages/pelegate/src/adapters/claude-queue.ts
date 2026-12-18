// The two file queues that carry a delegated Claude Code child across its process boundaries
// (docs/cli.md, "Claude Code as a delegated child"). Claude Code runs the pelegate MCP server and
// each hook as separate processes, so what the child runtime hands to the session and what the
// session reports back travel as files under the child's own mailbox directory:
//
// - `claude-injections/`: written by the MCP server (the ChildSession adapter) when the runtime
//   injects a request, steer or reply; read and removed by `pelegate hook rewake`.
// - `claude-settled/`: written by `pelegate hook stop` when a turn ends; read and removed by the
//   adapter, which reports it to the runtime as a settle.
//
// Decisions:
// - Files are `<seq>-<uuid>.json` at mode 0600 in 0700 directories. The uuid is random, so a name
//   is never reused over the life of a queue directory and consumers may use it as identity (the
//   adapter's seen set, a claim by a listed name). The sequence orders entries; it is unique among
//   the entries present and each writer's are increasing (#126). More than one process can write
//   a queue: the injections get the MCP server's appends and the hooks' restored claims, each Stop
//   hook is a process of its own, and the owner wake queue (claude-owner-notifier.ts) can have two
//   owner MCP servers for a while (across a restart, or two sessions in one terminal). Consumers
//   must not use the number as a watermark: when two writers overlap, N+1 can appear before N.
//   So a writer publishes in three steps, without a lock: stage the whole entry in a temp file
//   (fsync); take the number N, one past the highest in the directory (entries, claimed entries
//   and reservations) and past this writer's last, by linking a reservation `.reserve-<N>`, which
//   fails with EEXIST while another writer holds N; then, holding it, list again and give N up if
//   any entry numbered N or higher is present (a writer that held N before and has finished), and
//   otherwise link the staged file to `<N>-<uuid>.json` and drop the reservation. A reader never
//   sees a partly written entry. A crash while holding a reservation leaves it (and the staged
//   temp file) behind; it only counts toward the highest number, so it costs a gap, not a stall.
// - The queues live inside the mailbox, so `stop_agent` removing the mailbox removes them. The
//   mailbox path comes from the environment, so it is checked before use: a direct child of the
//   mailbox root by real path, an existing directory, and not a symlink.
// - A file that cannot be read or does not parse is renamed `<name>.rejected` and reported, never
//   retried forever and never silently dropped.

import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { InjectMode } from "../ports/runtime.ts";
import {
  fsyncDirectory,
  makeDirectoryDurable,
  readBoundedRegularFile,
  realpathAllowingMissing,
  stageFileDurably,
} from "../store/fs-atomic.ts";

/** A request, steer or reply the runtime injected, waiting for `hook rewake` to print it. */
export interface InjectionRecord {
  text: string;
  mode: InjectMode;
  /** `Clock.now()` when it was queued. */
  at: number;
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
}

/** The largest file a queue reads or writes; a settled event with a longer text is cut by the hook. */
export const QUEUE_MAX_BYTES = 16 * 1024 * 1024; // pelegate-protocol: queue file cap, above any inline result text
/** Digits of the sequence prefix, so names sort in write order. */
const SEQUENCE_DIGITS = 10; // pelegate-protocol: queue file name format

/**
 * How many sequence numbers one append tries before it gives up. Each failed attempt is another
 * writer holding that number or having published under it since this writer's scan, and the writer
 * scans again after each, so reaching the bound takes that many entries from other writers landing
 * inside one append's scan-to-publish windows (a handful of processes write a queue).
 */
const PUBLISH_ATTEMPTS = 64; // pelegate-protocol: loop guard; each failed attempt is another writer's entry
const NAME = new RegExp(`^[0-9]{${SEQUENCE_DIGITS}}-[0-9a-f-]{36}\\.json$`);
const REJECTED = ".rejected";
// TODO(#72): a claim left by a hard kill between claim and print is never restored. Current behavior: that message is lost.
const CLAIMED = ".claimed-";
const RESERVE = ".reserve-";
/** A queue entry or a claimed one (`entry`), or a reservation (`reserved`): each holds a number. */
const NUMBERED = new RegExp(
  `^(?:(?<entry>[0-9]{${SEQUENCE_DIGITS}})-[0-9a-f-]{36}\\.json(?:${CLAIMED}[0-9a-f-]{36})?|\\.reserve-(?<reserved>[0-9]{${SEQUENCE_DIGITS}}))$`,
);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseInjection(raw: unknown): InjectionRecord | undefined {
  if (!isObject(raw)) return undefined;
  const { text, mode, at } = raw;
  if (typeof text !== "string" || (mode !== "prompt" && mode !== "steer")) return undefined;
  if (typeof at !== "number") return undefined;
  return { text, mode, at };
}

export function parseSettled(raw: unknown): SettledEvent | undefined {
  if (!isObject(raw)) return undefined;
  const { finalText, sessionId, transcriptPath, stopHookActive, at } = raw;
  if (typeof sessionId !== "string" || typeof stopHookActive !== "boolean") return undefined;
  if (typeof at !== "number") return undefined;
  if (finalText !== undefined && typeof finalText !== "string") return undefined;
  if (transcriptPath !== undefined && typeof transcriptPath !== "string") return undefined;
  return {
    sessionId,
    stopHookActive,
    at,
    ...(finalText !== undefined ? { finalText } : {}),
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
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

export interface FileQueueOptions<T> {
  directory: string;
  /** Returns the value for a parsed JSON document, or undefined when it has the wrong shape. */
  parse(raw: unknown): T | undefined;
  /** Reports an entry that was set aside (cause and action included). */
  warn?(message: string): void;
  /** The anchor `makeDirectoryDurable` syncs up to: the mailbox directory. */
  anchor: string;
}

export class FileQueue<T> {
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
   * Links the fully written file `source` into the queue under the next free sequence number,
   * makes the link durable and returns the name; the caller removes `source`.
   */
  #publish(source: string): string {
    const directory = this.#o.directory;
    let sequence = this.#last;
    for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
      sequence = Math.max(sequence, this.#highest().all) + 1;
      const number = String(sequence).padStart(SEQUENCE_DIGITS, "0");
      const reservation = join(directory, `${RESERVE}${number}`);
      try {
        linkSync(source, reservation);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      try {
        // A writer that held this number before us has published under it (or higher) already.
        if (this.#highest().entries >= sequence) continue;
        const name = `${number}-${randomUUID()}.json`;
        linkSync(source, join(directory, name));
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
      try {
        value = this.#o.parse(
          JSON.parse(readBoundedRegularFile(path, QUEUE_MAX_BYTES).bytes.toString("utf8")),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // consumed meanwhile
        cause = error instanceof Error ? error.message : String(error);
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
    try {
      unlinkSync(join(this.#o.directory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  /**
   * Takes one entry for delivery by renaming it out of the queue: of two readers (the Stop and
   * rewake hooks run in parallel) exactly one wins. Returns undefined when the entry is already
   * gone (another reader has it). The caller then calls `release`.
   */
  claim(name: string): ClaimedEntry | undefined {
    if (!NAME.test(name)) throw new Error(`"${name}" is not a queue entry name of this build.`);
    const from = join(this.#o.directory, name);
    const to = `${from}${CLAIMED}${randomUUID()}`;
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
    if (outcome === "delivered") {
      unlinkSync(entry.claimed);
      return;
    }
    // Never overwrite. Names are not reused, so the old name is free unless something other than
    // this queue wrote it; then the entry goes back under a new number, at the end.
    try {
      linkSync(entry.claimed, entry.from);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      this.#publish(entry.claimed);
    }
    // The entry is back in the queue: a failure from here on leaves only a stray file, so it must
    // not be reported as a message that could not be put back.
    try {
      unlinkSync(entry.claimed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.#o.warn?.(
          `pelegate: ${entry.name} is back in the queue, but its claimed copy ${entry.claimed} could not be removed: ${error instanceof Error ? error.message : String(error)}. Action: delete that file by hand; it is never read.`,
        );
    }
  }

  /** Removes every entry; used when a new runtime takes the queue over. */
  clear(): void {
    for (const name of this.#names()) this.remove(name);
  }

  #names(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.#o.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return names.filter((name) => NAME.test(name)).sort();
  }

  /**
   * The highest number in the directory: `entries` counts entries and claimed entries (which may
   * come back), `all` reservations as well.
   */
  #highest(): { entries: number; all: number } {
    let names: string[];
    try {
      names = readdirSync(this.#o.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: 0, all: 0 };
      throw error;
    }
    let entries = 0;
    let all = 0;
    for (const name of names) {
      const groups = NUMBERED.exec(name)?.groups;
      if (groups === undefined) continue;
      const value = Number(groups.entry ?? groups.reserved);
      if (groups.entry !== undefined) entries = Math.max(entries, value);
      all = Math.max(all, value);
    }
    return { entries, all };
  }

  #reject(name: string, path: string, cause: string): void {
    this.#o.warn?.(
      `pelegate: the queue entry ${path} was set aside as ${name}${REJECTED}: ${cause}. Action: none needed unless a message or a finished turn went missing; then ask the owner to steer or re-ask.`,
    );
    try {
      renameSync(path, `${path}${REJECTED}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.#o.warn?.(
          `pelegate: could not set aside ${path}: ${error instanceof Error ? error.message : String(error)}. Action: delete that file by hand; until then it is skipped on every read.`,
        );
    }
  }
}

export interface ClaudeQueues {
  injections: FileQueue<InjectionRecord>;
  settled: FileQueue<SettledEvent>;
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
      directory: join(real, "claude-injections"),
      parse: parseInjection,
      anchor: real,
      ...(warn ? { warn } : {}),
    }),
    settled: new FileQueue({
      directory: join(real, "claude-settled"),
      parse: parseSettled,
      anchor: real,
      ...(warn ? { warn } : {}),
    }),
  };
}
