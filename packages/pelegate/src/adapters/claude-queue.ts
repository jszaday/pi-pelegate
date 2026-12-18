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
// - Files are `<seq>-<uuid>.json` at mode 0600 in 0700 directories. A writer stages the whole
//   record in a temp file (fsync), then publishes it with link(2) under the next sequence number:
//   one past the highest number in the directory (claimed entries included) and past this
//   writer's last. link fails with EEXIST when another process took that number first, so the
//   writer scans again and tries the next one (#126). A number is therefore never shared, a reader
//   never sees a partly written entry, and each writer's entries list in its write order. The
//   uuid part is a fixed value (`SLOT`): the number alone must decide the name, or two writers
//   could both publish it. Older builds wrote a random uuid there; the reader accepts both.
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
 * How many sequence numbers one append tries before it gives up. Each EEXIST is another writer's
 * entry published between this writer's scan and its link, and the writer scans again after it, so
 * reaching the bound takes that many entries from other writers landing inside one append's
 * scan-to-link windows (a handful of processes write a queue), or a file system that reports EEXIST
 * for a name its listing does not show.
 */
const PUBLISH_ATTEMPTS = 64; // pelegate-protocol: loop guard; each failed attempt is another writer's published entry
/** The uuid part of the names this build writes: fixed, so a sequence number has one name. */
const SLOT = "00000000-0000-4000-8000-000000000000";

const NAME = new RegExp(`^[0-9]{${SEQUENCE_DIGITS}}-[0-9a-f-]{36}\\.json$`);
const REJECTED = ".rejected";
// TODO(#72): a claim left by a hard kill between claim and print is never restored. Current behavior: that message is lost.
const CLAIMED = ".claimed-";
/** A queue entry or a claimed one: both hold their sequence number. */
const NUMBERED = new RegExp(
  `^([0-9]{${SEQUENCE_DIGITS}})-[0-9a-f-]{36}\\.json(?:${CLAIMED}[0-9a-f-]{36})?$`,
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
    let sequence = this.#last;
    for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
      sequence = Math.max(sequence, this.#highest()) + 1;
      const name = `${String(sequence).padStart(SEQUENCE_DIGITS, "0")}-${SLOT}.json`;
      try {
        linkSync(source, join(this.#o.directory, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      this.#last = sequence;
      fsyncDirectory(this.#o.directory);
      return name;
    }
    throw new Error(
      `Every sequence number tried for an entry in ${this.#o.directory} was taken (${PUBLISH_ATTEMPTS} attempts), so it was not queued. Action: check that the directory holds only pelegate queue files, then send it again.`,
    );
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
    if (outcome === "restore") {
      // Never overwrite: a writer may have published the same number meanwhile (only if a scan
      // missed the claimed file). Then the entry goes back under a new number, at the end.
      try {
        linkSync(entry.claimed, entry.from);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        this.#publish(entry.claimed);
      }
    }
    unlinkSync(entry.claimed);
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

  /** The highest sequence number in the directory, counting claimed entries, which may come back. */
  #highest(): number {
    let names: string[];
    try {
      names = readdirSync(this.#o.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
    let highest = 0;
    for (const name of names) {
      const match = NUMBERED.exec(name);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    return highest;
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
